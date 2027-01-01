import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import {
  buildSafeIncomingNotificationContent,
  createNotificationAdapter,
  detectNotificationCapabilities,
} from "../src/services/notificationAdapter.js";
import {
  createPushSubscriptionManager,
  detectDevicePlatform,
  urlBase64ToUint8Array,
} from "../src/services/pushSubscriptionManager.js";
import { CALL_STATES, createCallStudioController } from "../src/services/callStudioController.js";
import { createRingtoneManager } from "../src/services/ringtoneManager.js";
import { loadRingtonePreferences } from "../src/services/ringtonePreferences.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SW_PATH = path.resolve(__dirname, "../public/sw.js");

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function createSwHarness({ focusedVisibleClient = false } = {}) {
  const code = fs.readFileSync(SW_PATH, "utf8");
  const swListeners = new Map();
  const shownNotifications = [];
  const postedMessages = [];
  const openedUrls = [];
  const activeNotifs = [];

  const mockClients = {
    async claim() {},
    async matchAll() {
      return focusedVisibleClient
        ? [
            {
              url: "https://call-buddy-ai.vercel.app/",
              focused: true,
              visibilityState: "visible",
              async focus() {
                return this;
              },
              postMessage(msg) {
                postedMessages.push(msg);
              },
            },
          ]
        : [
            {
              url: "https://call-buddy-ai.vercel.app/",
              focused: false,
              visibilityState: "hidden",
              async focus() {
                return this;
              },
              postMessage(msg) {
                postedMessages.push(msg);
              },
            },
          ];
    },
    async openWindow(url) {
      openedUrls.push(url);
      return null;
    },
  };

  const selfObj = {
    location: { origin: "https://call-buddy-ai.vercel.app" },
    clients: mockClients,
    skipWaiting() {},
    registration: {
      async getNotifications({ tag } = {}) {
        return tag ? activeNotifs.filter((n) => n.tag === tag && !n.closed) : activeNotifs.filter((n) => !n.closed);
      },
      async showNotification(title, options) {
        const entry = {
          title,
          ...options,
          closed: false,
          close() {
            entry.closed = true;
          },
        };
        activeNotifs.push(entry);
        shownNotifications.push(entry);
      },
    },
    addEventListener(type, fn) {
      swListeners.set(type, fn);
    },
  };

  vm.runInNewContext(code, {
    self: selfObj,
    encodeURIComponent,
    URL,
    String,
    Object,
  });

  return {
    shownNotifications,
    postedMessages,
    openedUrls,
    activeNotifs,
    hasFetchListener: swListeners.has("fetch"),
    async dispatch(type, eventPatch = {}) {
      const handler = swListeners.get(type);
      const promises = [];
      const evt = {
        ...eventPatch,
        waitUntil(p) {
          promises.push(Promise.resolve(p));
        },
      };
      handler?.(evt);
      await Promise.all(promises);
    },
  };
}

test("notificationAdapter detects capabilities, requires explicit gesture, deduplicates, omits instructions & cleans up", async () => {
  let perm = "default";
  const created = [];

  class FakeNotification {
    static get permission() {
      return perm;
    }
    static async requestPermission() {
      perm = "granted";
      return perm;
    }
    constructor(title, options) {
      this.title = title;
      this.options = options;
      this.closed = false;
      created.push(this);
    }
    close() {
      this.closed = true;
    }
  }

  const fakeWin = {
    Notification: FakeNotification,
    PushManager: function PushManager() {},
    isSecureContext: true,
    focus() {},
  };
  const fakeDoc = { hidden: true, visibilityState: "hidden", hasFocus: () => false };
  const fakeNav = { serviceWorker: {} };

  const caps = detectNotificationCapabilities({ win: fakeWin, nav: fakeNav });
  assert.equal(caps.notificationSupported, true);
  assert.equal(caps.permission, "default");

  const adapter = createNotificationAdapter({ win: fakeWin, doc: fakeDoc, nav: fakeNav });
  const callObj = {
    id: "call_notif_1",
    callerType: "ai",
    aiAgent: { displayName: "CallBuddy AI" },
    onBehalfOf: { displayTag: "@rishi" },
    instructions: "SECRET PROMPT SHOULD NEVER APPEAR",
  };

  // Denied/ungranted cannot show notification silently before explicit gesture
  assert.equal(adapter.notifyIncomingCall(callObj).shown, false);
  assert.equal(created.length, 0);

  // Explicit gesture grants permission
  const req = await adapter.requestPermissionFromGesture();
  assert.equal(req.ok, true);

  // Safe content omits private instructions
  const safeContent = buildSafeIncomingNotificationContent(callObj);
  assert.equal(JSON.stringify(safeContent).includes("SECRET PROMPT"), false);

  // Shows once and deduplicates duplicate callId
  assert.equal(adapter.notifyIncomingCall(callObj).shown, true);
  assert.equal(adapter.notifyIncomingCall(callObj).reason, "deduplicated");
  assert.equal(created.length, 1);

  // Terminal / cleanup closes active OS notifications
  adapter.clearAll();
  assert.equal(created[0].closed, true);
  adapter.destroy();
});

test("Service Worker sw.js safely validates payloads, deduplicates, closes ended calls, routes actions & caches nothing", async () => {
  const sw = createSwHarness({ focusedVisibleClient: false });
  assert.equal(sw.hasFetchListener, false, "Service worker must not intercept or cache private API fetch responses");
  const swSource = fs.readFileSync(SW_PATH, "utf8");
  assert.equal(swSource.includes("localStorage") || swSource.includes("JWT_SECRET"), false);

  // Malformed payloads are ignored safely
  await sw.dispatch("push", { data: { json: () => null } });
  await sw.dispatch("push", { data: { json: () => ({ type: "incoming_call" }) } });
  assert.equal(sw.shownNotifications.length, 0);

  // Valid incoming push displays notification once & deduplicates repeat push
  const pushPayload = {
    type: "incoming_call",
    callId: "507f1f77bcf86cd799439601",
    callerType: "human",
    callerName: "Alice",
    callerTag: "@alice",
    url: "/?view=calls&incomingCallId=507f1f77bcf86cd799439601",
  };
  await sw.dispatch("push", { data: { json: () => pushPayload } });
  await sw.dispatch("push", { data: { json: () => pushPayload } });
  assert.equal(sw.shownNotifications.length, 1);
  assert.equal(sw.shownNotifications[0].tag, "callbuddy-call-507f1f77bcf86cd799439601");

  // Accept button posts authenticated message to open window client cleanly
  await sw.dispatch("notificationclick", {
    action: "accept",
    notification: sw.shownNotifications[0],
  });
  assert.equal(sw.shownNotifications[0].closed, true);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(sw.postedMessages[0])), {
    type: "callbuddy:notification-action",
    callId: "507f1f77bcf86cd799439601",
    action: "accept",
  });

  // call_ended push closes any remaining matching notification automatically
  const payload2 = { ...pushPayload, callId: "507f1f77bcf86cd799439602" };
  await sw.dispatch("push", { data: { json: () => payload2 } });
  assert.equal(sw.activeNotifs.at(-1).closed, false);
  await sw.dispatch("push", {
    data: {
      json: () => ({ type: "call_ended", callId: "507f1f77bcf86cd799439602", status: "cancelled" }),
    },
  });
  assert.equal(sw.activeNotifs.at(-1).closed, true);
});

test("pushSubscriptionManager subscribes cleanly, handles unset VAPID gracefully, and cleans up on disable/logout", async () => {
  const converted = urlBase64ToUint8Array("AQAB");
  assert.deepEqual(Array.from(converted), [1, 0, 1]);
  assert.equal(detectDevicePlatform({ userAgent: "Mozilla/5.0 (Linux; Android 14)" }), "android");
  assert.equal(detectDevicePlatform({ userAgent: "Mozilla/5.0 (Windows NT 10.0)" }), "windows");

  let unsubscribed = false;
  const fakeSub = {
    endpoint: "https://fcm.googleapis.com/fcm/send/sub_abc",
    toJSON: () => ({
      endpoint: "https://fcm.googleapis.com/fcm/send/sub_abc",
      keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" },
    }),
    async unsubscribe() {
      unsubscribed = true;
    },
  };
  let storedSub = null;
  const fakeNav = {
    userAgent: "Windows NT 10.0",
    serviceWorker: {
      async register() {
        return {
          pushManager: {
            async getSubscription() {
              return storedSub;
            },
            async subscribe() {
              storedSub = fakeSub;
              return fakeSub;
            },
          },
        };
      },
    },
  };

  const requests = [];
  let vapidConfigured = false;
  const mgr = createPushSubscriptionManager({
    apiBaseUrl: "http://localhost:5000",
    getAuthToken: () => "tok_1",
    getCurrentUser: () => ({ id: "u_push_1" }),
    storage: createMemoryStorage(),
    nav: fakeNav,
    win: { PushManager: function PushManager() {} },
    fetchFn: async (url, opts) => {
      requests.push({ url, method: opts.method, body: opts.body });
      if (url.endsWith("/api/push/vapid-public-key")) {
        return {
          ok: true,
          json: async () =>
            vapidConfigured ? { configured: true, publicKey: "AQAB" } : { configured: false, publicKey: null },
        };
      }
      if (url.endsWith("/api/push/subscribe") && opts.method === "POST") {
        return { ok: true, json: async () => ({ ok: true, subscription: { deviceId: "dev1" } }) };
      }
      return { ok: true, json: async () => ({ ok: true, deletedCount: 1 }) };
    },
  });

  // Unconfigured server VAPID fails gracefully without throwing
  const noVapid = await mgr.enablePushNotifications();
  assert.equal(noVapid.ok, false);

  // Configured VAPID subscribes cleanly
  vapidConfigured = true;
  const okSub = await mgr.enablePushNotifications();
  assert.equal(okSub.ok, true);
  assert.equal(mgr.getState().subscribed, true);

  // Logout / disable clears subscription cleanly
  await mgr.disablePushNotifications({ unsubscribeBrowser: true });
  assert.equal(unsubscribed, true);
  assert.equal(mgr.getState().subscribed, false);
  assert.equal(requests.some((r) => r.method === "DELETE" && r.url.endsWith("/api/push/subscribe")), true);
});

test("callStudioController reconciles pending calls on reconnect and handles notification accept/reject/expired actions", async () => {
  const closedNotifs = [];
  const fetchCalls = [];
  const listeners = new Map();
  const socket = {
    connected: true,
    on(e, fn) {
      if (!listeners.has(e)) listeners.set(e, new Set());
      listeners.get(e).add(fn);
    },
    off(e, fn) {
      listeners.get(e)?.delete(fn);
    },
    emit() {},
  };

  let serverPending = [
    {
      id: "call_pend_1",
      callerType: "human",
      callerId: "u_alice",
      calleeId: "u_bob",
      status: "ringing",
      caller: { id: "u_alice", tag: "alice", displayTag: "@alice", name: "Alice" },
    },
  ];

  const controller = createCallStudioController({
    apiBaseUrl: "http://localhost:5000",
    getAuthToken: () => "tok_bob",
    getCurrentUser: () => ({ id: "u_bob", displayTag: "@bob" }),
    socket,
    storage: createMemoryStorage(),
    notificationAdapter: {
      notifyIncomingCall() {},
      closeIncomingNotification(id) {
        closedNotifs.push(id);
      },
      clearAll() {},
    },
    rtcClientFactory: () => ({
      async startCall() {},
      cleanup() {},
      hangup() {},
      setMuted: (m) => m,
      getState: () => ({ activeCallId: null }),
    }),
    fetchFn: async (url, opts) => {
      fetchCalls.push({ url, method: opts?.method || "GET" });
      if (url.endsWith("/api/calls/pending")) {
        return { ok: true, json: async () => ({ calls: serverPending }) };
      }
      if (url.endsWith("/reject")) {
        return { ok: true, json: async () => ({ ok: true, call: { id: "call_pend_1", status: "rejected" } }) };
      }
      return { ok: true, json: async () => ({}) };
    },
  });

  // 1. Reconcile pending incoming calls brings active ring UI up safely once
  await controller.reconcilePendingCalls();
  assert.equal(controller.getState().callState, CALL_STATES.INCOMING);
  assert.equal(controller.getState().activeCall.id, "call_pend_1");

  // 2. Notification reject action when offline/disconnected calls authenticated HTTP POST reject
  socket.connected = false;
  const rejectRes = await controller.handleNotificationAction({ callId: "call_pend_1", action: "reject" });
  assert.equal(rejectRes.ok, true);
  assert.equal(controller.getState().callState, CALL_STATES.IDLE);
  assert.ok(closedNotifs.includes("call_pend_1"));

  // 3. Stale/expired notification accept fails honestly without putting user into broken active call
  serverPending = [];
  const staleRes = await controller.handleNotificationAction({ callId: "call_expired_9", action: "accept" });
  assert.equal(staleRes.ok, false);
  assert.equal(controller.getState().callState, CALL_STATES.ERROR);

  controller.destroy();
});

test("Failed media negotiation keeps durationSeconds at 0 and never transitions to CONNECTED", async () => {
  const listeners = new Map();
  let fakeRtcCallbacks = null;
  const socket = {
    connected: true,
    on(e, fn) {
      if (!listeners.has(e)) listeners.set(e, new Set());
      listeners.get(e).add(fn);
    },
    off(e, fn) {
      listeners.get(e)?.delete(fn);
    },
    emit(event, payload, cb) {
      if (event === "call:accept" && typeof cb === "function") {
        cb({
          ok: true,
          call: { id: payload.callId, status: "accepted", callerType: "human", callerId: "u_alice", calleeId: "u_bob" },
        });
      }
    },
    trigger(event, payload) {
      for (const fn of listeners.get(event) || []) fn(payload);
    },
  };

  const controller = createCallStudioController({
    apiBaseUrl: "http://localhost:5000",
    getAuthToken: () => "tok_bob",
    getCurrentUser: () => ({ id: "u_bob", displayTag: "@bob" }),
    socket,
    storage: createMemoryStorage(),
    rtcClientFactory: (opts) => {
      fakeRtcCallbacks = opts;
      return {
        async startCall() {},
        cleanup() {},
        hangup() {},
        setMuted: (m) => m,
        getState: () => ({ activeCallId: "call_fail_media" }),
      };
    },
  });

  socket.trigger("call:incoming", {
    call: {
      id: "call_fail_media",
      callerType: "human",
      callerId: "u_alice",
      calleeId: "u_bob",
      status: "ringing",
      caller: { id: "u_alice", displayTag: "@alice", name: "Alice" },
    },
  });
  await controller.acceptIncomingCall();
  assert.equal(controller.getState().callState, CALL_STATES.CONNECTING);
  assert.equal(controller.getState().durationSeconds, 0);

  // ICE fails before media is verified
  fakeRtcCallbacks.onConnectionStateChange({ callId: "call_fail_media", state: "failed" });
  fakeRtcCallbacks.onError({ code: "PEER_CONNECTION_FAILED", message: "ICE connection failed." });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(controller.getState().durationSeconds, 0);
  assert.notEqual(controller.getState().callState, CALL_STATES.CONNECTED);

  controller.destroy();
});

test("Account switch and logout clear OS notifications, isolate ringtone preferences, and disable push safely", async () => {
  const storage = createMemoryStorage();
  const closed = [];
  class FakeNotification {
    static permission = "granted";
    constructor(title, options) {
      this.title = title;
      this.tag = options?.tag || "";
    }
    close() {
      closed.push(this.tag);
    }
  }

  const notifAdapter = createNotificationAdapter({
    win: { Notification: FakeNotification, isSecureContext: true, focus() {} },
    doc: { visibilityState: "hidden", hasFocus: () => false },
    nav: {},
  });
  notifAdapter.notifyIncomingCall({
    id: "call_acct_switch_1",
    callerType: "human",
    caller: { name: "Alice", displayTag: "@alice" },
  });

  const ringtoneMgr = createRingtoneManager({
    userId: "user_a",
    storage,
    win: { AudioContext: null, addEventListener() {}, removeEventListener() {} },
  });
  // Returning user A explicitly turns ringtone off
  ringtoneMgr.updatePreferences({ enabled: false, volume: 0.4 });
  assert.equal(loadRingtonePreferences("user_a", storage).enabled, false);

  // Switch to fresh user B -> gets default enabled=true without touching user A's stored prefs
  ringtoneMgr.setUserId("user_b");
  assert.equal(loadRingtonePreferences("user_b", storage).enabled, true);
  assert.equal(loadRingtonePreferences("user_b", storage).volume, 0.7);
  assert.equal(loadRingtonePreferences("user_a", storage).enabled, false);

  // Logout clears notifications and resets ringtone user
  notifAdapter.clearAll();
  ringtoneMgr.setUserId(null);
  assert.equal(closed.includes("callbuddy-call-call_acct_switch_1"), true);
  ringtoneMgr.destroy();
});

test("Phase 10 remediation regressions: cold-start notification accept registers device, reconnecting recovers connected, media-connected retries", async () => {
  // 1. Cold-start socket (connected:false, active:true) waits for connect + presence:register then accepts via socket without NOT_ACTIVE_ENDPOINT
  const listeners = new Map();
  const emitted = [];
  let pcCallbacks = null;
  const socket = {
    connected: false,
    active: true,
    on(e, fn) {
      if (!listeners.has(e)) listeners.set(e, new Set());
      listeners.get(e).add(fn);
    },
    off(e, fn) {
      listeners.get(e)?.delete(fn);
    },
    emit(e, p, cb) {
      emitted.push({ e, p, cb });
      if (e === "presence:register" && typeof cb === "function") {
        cb({ ok: true, deviceId: p.deviceId });
      }
      if (e === "call:accept" && typeof cb === "function") {
        cb({
          ok: true,
          call: {
            id: p.callId,
            callerType: "human",
            callerId: "u_alice",
            calleeId: "u_bob",
            calleeDeviceId: "web_cold_1",
            status: "accepted",
          },
        });
      }
    },
    trigger(e, p) {
      for (const fn of listeners.get(e) || []) fn(p);
    },
  };

  let mediaAttempts = 0;
  const baseEmit = socket.emit;
  socket.emit = (e, p, cb) => {
    if (e === "call:media-connected" && typeof cb === "function") {
      mediaAttempts += 1;
      if (mediaAttempts === 1) {
        cb({ ok: false, code: "INVALID_CALL_STATE", error: "Signaling still in progress" });
        return;
      }
      cb({ ok: true, connectedAt: new Date(Date.now() - 1000).toISOString() });
      return;
    }
    baseEmit(e, p, cb);
  };

  const controller = createCallStudioController({
    apiBaseUrl: "http://localhost:5000",
    getAuthToken: () => "tok_bob",
    getCurrentUser: () => ({ id: "u_bob", displayTag: "@bob" }),
    socket,
    storage: createMemoryStorage(),
    rtcClientFactory: (opts) => {
      pcCallbacks = opts;
      return {
        async startCall() {},
        cleanup() {},
        hangup() {},
        setMuted: (m) => m,
        getState: () => ({ activeCallId: "507f1f77bcf86cd799439671" }),
      };
    },
    fetchFn: async (url) => {
      if (url.endsWith("/api/devices/register")) {
        return { ok: true, json: async () => ({ ok: true, device: { deviceId: "web_cold_1" } }) };
      }
      if (url.endsWith("/api/calls/pending")) {
        return {
          ok: true,
          json: async () => ({
            calls: [
              {
                id: "507f1f77bcf86cd799439671",
                callerType: "human",
                callerId: "u_alice",
                calleeId: "u_bob",
                status: "ringing",
                caller: { id: "u_alice", displayTag: "@alice", name: "Alice" },
              },
            ],
          }),
        };
      }
      return { ok: true, json: async () => ({}) };
    },
  });

  const actionPromise = controller.handleNotificationAction({
    callId: "507f1f77bcf86cd799439671",
    action: "accept",
  });
  await new Promise((r) => setTimeout(r, 20));
  socket.connected = true;
  socket.trigger("connect");

  const actionRes = await actionPromise;
  assert.equal(actionRes.ok, true);
  assert.equal(emitted.some((x) => x.e === "presence:register"), true);
  assert.equal(emitted.some((x) => x.e === "call:accept"), true);

  // 2. Retrying call:media-connected after pre-signaling INVALID_CALL_STATE enters CONNECTED cleanly
  pcCallbacks.onConnectionStateChange({ callId: "507f1f77bcf86cd799439671", state: "connected" });
  await new Promise((r) => setTimeout(r, 310));
  assert.equal(controller.getState().callState, CALL_STATES.CONNECTED);
  assert.equal(controller.getState().connectionStatus, "connected");
  assert.equal(mediaAttempts, 2);

  // 3. Recovering from transient reconnecting restores connectionStatus back to "connected"
  pcCallbacks.onConnectionStateChange({
    callId: "507f1f77bcf86cd799439671",
    state: "disconnected",
    transient: true,
  });
  assert.equal(controller.getState().connectionStatus, "reconnecting");
  pcCallbacks.onConnectionStateChange({ callId: "507f1f77bcf86cd799439671", state: "connected" });
  assert.equal(controller.getState().connectionStatus, "connected");

  controller.destroy();
});

test("sw.js handles test_notification safely without callId and strips unsafe URLs", async () => {
  const harness = createSwHarness({ focusedVisibleClient: true });
  await harness.dispatch("push", {
    data: {
      json: () => ({
        type: "test_notification",
        sentAt: "2026-12-31T12:00:00Z",
        url: "//evil.example.com/phish",
      }),
    },
  });
  assert.equal(harness.shownNotifications.length, 1);
  assert.equal(harness.shownNotifications[0].title, "CallBuddy — Background Alerts Ready");
  assert.equal(harness.shownNotifications[0].tag, "callbuddy-push-test");
  assert.equal(harness.shownNotifications[0].data.url, "/");

  await harness.dispatch("notificationclick", {
    notification: harness.shownNotifications[0],
    action: "",
  });
  assert.equal(harness.shownNotifications[0].closed, true);
});

test("pushSubscriptionManager distinguishes 404 backend skew, unset VAPID, active status, and test push", async () => {
  const storage = createMemoryStorage();
  let mode = "outdated_404";

  const mockReg = {
    pushManager: {
      async getSubscription() {
        return null;
      },
      async subscribe() {
        return {
          endpoint: "https://fcm.googleapis.com/fcm/send/test-sub-1",
          toJSON() {
            return {
              endpoint: "https://fcm.googleapis.com/fcm/send/test-sub-1",
              keys: { p256dh: "p256dh_val", auth: "auth_val" },
            };
          },
        };
      },
    },
    async update() {},
  };

  const mgr = createPushSubscriptionManager({
    apiBaseUrl: "http://localhost:5000",
    getAuthToken: () => "tok_diag",
    getCurrentUser: () => ({ id: "507f1f77bcf86cd799439011" }),
    storage,
    nav: {
      userAgent: "Mozilla/5.0 Chrome/130",
      serviceWorker: {
        async register() {
          return mockReg;
        },
      },
    },
    win: { PushManager: function PushManager() {} },
    fetchFn: async (url, init = {}) => {
      if (url.includes("/api/push/status")) {
        if (mode === "outdated_404") {
          return { ok: false, status: 404, json: async () => ({ error: "Not found" }) };
        }
        if (mode === "vapid_unset") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              vapidConfigured: false,
              vapidReason: "missing_vapid_keys",
              activeSubscriptionCount: 0,
              deviceSubscribed: false,
              deliveryOperational: false,
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            vapidConfigured: true,
            vapidReason: null,
            activeSubscriptionCount: 1,
            deviceSubscribed: true,
            deliveryOperational: true,
          }),
        };
      }
      if (url.endsWith("/api/push/vapid-public-key")) {
        if (mode === "outdated_404") {
          return { ok: false, status: 404, json: async () => ({}) };
        }
        if (mode === "vapid_unset") {
          return { ok: true, status: 200, json: async () => ({ configured: false, publicKey: null }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ configured: true, publicKey: "BEl6testKey" }),
        };
      }
      if (url.endsWith("/api/push/test") && init.method === "POST") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, configured: true, attempted: 1, sent: 1, failed: 0 }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });

  const diag404 = await mgr.fetchPushDiagnostics();
  assert.equal(diag404.backendOutdated, true);
  assert.equal(mgr.getState().backendOutdated, true);
  assert.match(mgr.getState().error, /missing \/api\/push routes/i);

  const enable404 = await mgr.enablePushNotifications();
  assert.equal(enable404.ok, false);
  assert.equal(enable404.backendOutdated, true);
  assert.match(mgr.getState().error, /needs to be updated/i);

  mode = "vapid_unset";
  const diagUnset = await mgr.fetchPushDiagnostics();
  assert.equal(diagUnset.ok, true);
  assert.equal(mgr.getState().backendOutdated, false);
  assert.equal(mgr.getState().vapidConfigured, false);
  assert.match(mgr.getState().error, /VAPID_PUBLIC_KEY/);

  mode = "ready";
  const diagReady = await mgr.fetchPushDiagnostics();
  assert.equal(diagReady.ok, true);
  assert.equal(mgr.getState().deliveryOperational, true);
  assert.equal(mgr.getState().error, "");

  const testRes = await mgr.sendTestPush();
  assert.equal(testRes.ok, true);
  assert.match(mgr.getState().testStatus, /Test notification dispatched/i);

  // syncExistingSubscription must NOT overwrite vapidConfigured=false or wipe 404 skew
  const activeSub = {
    endpoint: "https://fcm.googleapis.com/fcm/send/existing-sub",
    toJSON() {
      return {
        endpoint: "https://fcm.googleapis.com/fcm/send/existing-sub",
        keys: { p256dh: "p256dh_val", auth: "auth_val" },
      };
    },
  };
  const regWithSub = {
    pushManager: {
      async getSubscription() {
        return activeSub;
      },
      async subscribe() {
        return activeSub;
      },
    },
    async update() {},
  };
  let syncMode = "vapid_unset";
  const syncMgr = createPushSubscriptionManager({
    apiBaseUrl: "http://localhost:5000",
    getAuthToken: () => "tok_sync",
    getCurrentUser: () => ({ id: "507f1f77bcf86cd799439022" }),
    storage,
    nav: {
      userAgent: "Mozilla/5.0 Chrome/130",
      serviceWorker: {
        async register() {
          return regWithSub;
        },
      },
    },
    win: { PushManager: function PushManager() {} },
    fetchFn: async (url) => {
      if (url.endsWith("/api/push/subscribe")) {
        if (syncMode === "skew_404") {
          return { ok: false, status: 404, json: async () => ({}) };
        }
        return { ok: true, status: 201, json: async () => ({ ok: true }) };
      }
      if (url.includes("/api/push/status")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, vapidConfigured: false, activeSubscriptionCount: 1 }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  const syncUnset = await syncMgr.syncExistingSubscription();
  assert.equal(syncUnset.ok, true);
  assert.equal(syncMgr.getState().vapidConfigured, false);
  assert.match(syncMgr.getState().error, /VAPID_PUBLIC_KEY/);

  syncMode = "skew_404";
  const sync404 = await syncMgr.syncExistingSubscription();
  assert.equal(sync404.ok, false);
  assert.equal(syncMgr.getState().backendOutdated, true);
  assert.match(syncMgr.getState().error, /missing \/api\/push routes/i);
});

function createLifecycleTestFixtures({
  publicKeyBase64Url = "BEl6testKey",
  origin = "https://call-buddy-ai.vercel.app",
  swPath = "/sw.js",
  swReadyTimeoutMs = 150,
  setupNav,
  setupSaveResponse,
  logs = [],
} = {}) {
  const storage = createMemoryStorage();
  const requests = [];

  const mockNav = setupNav({ origin, swPath });
  const mgr = createPushSubscriptionManager({
    apiBaseUrl: "https://callbuddy-ai.duckdns.org",
    getAuthToken: () => "tok_chrome_remediation",
    getCurrentUser: () => ({ id: "507f1f77bcf86cd799439099" }),
    storage,
    nav: mockNav,
    win: {
      location: { origin },
      PushManager: function PushManager() {},
    },
    swPath,
    swReadyTimeoutMs,
    logger: {
      warn: (...args) => logs.push(args),
    },
    fetchFn: async (url, init = {}) => {
      requests.push({ url, method: init.method || "GET", body: init.body });
      if (url.endsWith("/api/push/vapid-public-key")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ configured: true, publicKey: publicKeyBase64Url }),
        };
      }
      if (url.endsWith("/api/push/subscribe") && init.method === "POST") {
        if (setupSaveResponse) return setupSaveResponse(init);
        return {
          ok: true,
          status: 201,
          json: async () => ({ ok: true, subscription: { deviceId: "dev_chrome" } }),
        };
      }
      if (url.includes("/api/push/status")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            vapidConfigured: true,
            activeSubscriptionCount: 1,
            deviceSubscribed: true,
            deliveryOperational: true,
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });

  return { mgr, requests, mockNav };
}

test("Chrome Push Remediation 1: waits for first-visit SW ready + activated before subscribing and deduplicates concurrent enable calls", async () => {
  const events = [];
  let subscribeCalls = 0;
  let stateChangeHandler = null;
  const pubKeyBytes = urlBase64ToUint8Array("AQAB");

  const activatingWorker = {
    state: "activating",
    scriptURL: "https://call-buddy-ai.vercel.app/sw.js",
    addEventListener(ev, fn) {
      if (ev === "statechange") stateChangeHandler = fn;
    },
    removeEventListener(ev, fn) {
      if (ev === "statechange" && stateChangeHandler === fn) stateChangeHandler = null;
    },
  };

  let resolveReady;
  const readyPromise = new Promise((r) => {
    resolveReady = r;
  });

  const activeReg = {
    scope: "https://call-buddy-ai.vercel.app/",
    installing: null,
    waiting: null,
    active: activatingWorker,
    pushManager: {
      async getSubscription() {
        events.push(`getSubscription:${activatingWorker.state}`);
        return null;
      },
      async subscribe({ applicationServerKey }) {
        subscribeCalls += 1;
        events.push(`subscribe:${activatingWorker.state}`);
        assert.deepEqual(Array.from(applicationServerKey), Array.from(pubKeyBytes));
        return {
          endpoint: "https://fcm.googleapis.com/fcm/send/first-visit-sub",
          options: { applicationServerKey: pubKeyBytes.buffer },
          toJSON: () => ({
            endpoint: "https://fcm.googleapis.com/fcm/send/first-visit-sub",
            keys: { p256dh: "p256dh_val_1", auth: "auth_val_1" },
          }),
        };
      },
    },
    async update() {},
  };

  const { mgr, requests } = createLifecycleTestFixtures({
    publicKeyBase64Url: "AQAB",
    setupNav: () => ({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/134.0.0.0 Safari/537.36",
      serviceWorker: {
        async register() {
          events.push("register:installing");
          return {
            scope: "https://call-buddy-ai.vercel.app/",
            installing: { state: "installing", scriptURL: "https://call-buddy-ai.vercel.app/sw.js" },
            waiting: null,
            active: null,
            pushManager: {
              async getSubscription() {
                throw new Error("Must not subscribe while installing");
              },
              async subscribe() {
                throw new Error("Subscription failed - no active Service Worker");
              },
            },
          };
        },
        get ready() {
          return readyPromise;
        },
      },
    }),
  });

  const enableA = mgr.enablePushNotifications();
  const enableB = mgr.enablePushNotifications();

  await new Promise((r) => setTimeout(r, 15));
  assert.equal(subscribeCalls, 0);
  resolveReady(activeReg);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(subscribeCalls, 0, "must wait for activating -> activated transition before subscribing");

  activatingWorker.state = "activated";
  stateChangeHandler?.();

  const [resA, resB] = await Promise.all([enableA, enableB]);
  assert.equal(resA.ok, true);
  assert.equal(resB.ok, true);
  assert.equal(subscribeCalls, 1, "concurrent enable calls must coalesce to one PushManager.subscribe()");
  assert.equal(stateChangeHandler, null, "statechange listener must be removed after activation");
  assert.deepEqual(events, ["register:installing", "getSubscription:activated", "subscribe:activated"]);
  assert.equal(mgr.getState().subscribed, true);
  assert.equal(requests.filter((r) => r.url.endsWith("/api/push/subscribe")).length, 1);
});

test("Chrome Push Remediation 2: reuses existing activated SW immediately when already active", async () => {
  let registerCalls = 0;
  let subscribeCalls = 0;

  const readyReg = {
    scope: "https://call-buddy-ai.vercel.app/",
    installing: null,
    waiting: null,
    active: { state: "activated", scriptURL: "https://call-buddy-ai.vercel.app/sw.js" },
    pushManager: {
      async getSubscription() {
        return null;
      },
      async subscribe() {
        subscribeCalls += 1;
        return {
          endpoint: "https://fcm.googleapis.com/fcm/send/already-active",
          toJSON: () => ({
            endpoint: "https://fcm.googleapis.com/fcm/send/already-active",
            keys: { p256dh: "p256dh_val_2", auth: "auth_val_2" },
          }),
        };
      },
    },
    async update() {},
  };

  const { mgr } = createLifecycleTestFixtures({
    publicKeyBase64Url: "AQAB",
    setupNav: () => ({
      userAgent: "Mozilla/5.0 Chrome/134",
      serviceWorker: {
        async register() {
          registerCalls += 1;
          return readyReg;
        },
        ready: Promise.resolve(readyReg),
      },
    }),
  });

  const res = await mgr.enablePushNotifications();
  assert.equal(res.ok, true);
  assert.equal(registerCalls, 1);
  assert.equal(subscribeCalls, 1);
  assert.equal(mgr.getState().subscribed, true);

  // Subsequent call reuses cached SW registration without calling register() again
  const res2 = await mgr.enablePushNotifications();
  assert.equal(res2.ok, true);
  assert.equal(registerCalls, 1);
});

test("Chrome Push Remediation 3: reuses existing subscription when applicationServerKey matches without re-subscribing", async () => {
  const keyBytes = urlBase64ToUint8Array("AQAB");
  let subscribeCalls = 0;
  let unsubscribeCalls = 0;

  const existingSub = {
    endpoint: "https://fcm.googleapis.com/fcm/send/existing-matching",
    options: { applicationServerKey: keyBytes.buffer },
    toJSON: () => ({
      endpoint: "https://fcm.googleapis.com/fcm/send/existing-matching",
      keys: { p256dh: "p256dh_val_3", auth: "auth_val_3" },
    }),
    async unsubscribe() {
      unsubscribeCalls += 1;
      return true;
    },
  };

  const readyReg = {
    scope: "https://call-buddy-ai.vercel.app/",
    active: { state: "activated", scriptURL: "https://call-buddy-ai.vercel.app/sw.js" },
    pushManager: {
      async getSubscription() {
        return existingSub;
      },
      async subscribe() {
        subscribeCalls += 1;
        throw new Error("Should not subscribe when existing matching subscription exists");
      },
    },
  };

  const { mgr, requests } = createLifecycleTestFixtures({
    publicKeyBase64Url: "AQAB",
    setupNav: () => ({
      userAgent: "Mozilla/5.0 Chrome/134",
      serviceWorker: {
        async register() {
          return readyReg;
        },
        ready: Promise.resolve(readyReg),
      },
    }),
  });

  const res = await mgr.enablePushNotifications();
  assert.equal(res.ok, true);
  assert.equal(subscribeCalls, 0);
  assert.equal(unsubscribeCalls, 0);
  assert.equal(mgr.getState().subscribed, true);
  assert.equal(requests.some((r) => r.method === "POST" && r.url.endsWith("/api/push/subscribe")), true);

  // Existing subscription without options.applicationServerKey must NOT be unnecessarily unsubscribed
  const opaqueSub = {
    endpoint: "https://fcm.googleapis.com/fcm/send/existing-opaque",
    toJSON: () => ({
      endpoint: "https://fcm.googleapis.com/fcm/send/existing-opaque",
      keys: { p256dh: "p256dh_val_3b", auth: "auth_val_3b" },
    }),
    async unsubscribe() {
      unsubscribeCalls += 1;
      return true;
    },
  };
  const opaqueReg = {
    scope: "https://call-buddy-ai.vercel.app/",
    active: { state: "activated", scriptURL: "https://call-buddy-ai.vercel.app/sw.js" },
    pushManager: {
      async getSubscription() {
        return opaqueSub;
      },
      async subscribe() {
        subscribeCalls += 1;
        throw new Error("Should not unsubscribe opaque existing subscription");
      },
    },
  };
  const { mgr: opaqueMgr } = createLifecycleTestFixtures({
    publicKeyBase64Url: "AQAB",
    setupNav: () => ({
      userAgent: "Mozilla/5.0 Chrome/134",
      serviceWorker: {
        async register() {
          return opaqueReg;
        },
        ready: Promise.resolve(opaqueReg),
      },
    }),
  });
  const opaqueRes = await opaqueMgr.enablePushNotifications();
  assert.equal(opaqueRes.ok, true);
  assert.equal(unsubscribeCalls, 0);
  assert.equal(subscribeCalls, 0);
});

test("Chrome Push Remediation 4: unsubscribes and replaces only when existing subscription applicationServerKey is demonstrably mismatched", async () => {
  const oldKey = new Uint8Array([9, 9, 9]);
  const newKey = urlBase64ToUint8Array("AQAB");
  let oldUnsubscribed = false;
  let subscribeCalls = 0;

  const staleSub = {
    endpoint: "https://fcm.googleapis.com/fcm/send/stale-key-sub",
    options: { applicationServerKey: oldKey.buffer },
    async unsubscribe() {
      oldUnsubscribed = true;
      return true;
    },
  };

  const freshSub = {
    endpoint: "https://fcm.googleapis.com/fcm/send/rotated-key-sub",
    options: { applicationServerKey: newKey.buffer },
    toJSON: () => ({
      endpoint: "https://fcm.googleapis.com/fcm/send/rotated-key-sub",
      keys: { p256dh: "p256dh_val_4", auth: "auth_val_4" },
    }),
  };

  const readyReg = {
    scope: "https://call-buddy-ai.vercel.app/",
    active: { state: "activated", scriptURL: "https://call-buddy-ai.vercel.app/sw.js" },
    pushManager: {
      async getSubscription() {
        return staleSub;
      },
      async subscribe({ applicationServerKey }) {
        subscribeCalls += 1;
        assert.deepEqual(Array.from(applicationServerKey), Array.from(newKey));
        return freshSub;
      },
    },
  };

  const { mgr, requests } = createLifecycleTestFixtures({
    publicKeyBase64Url: "AQAB",
    setupNav: () => ({
      userAgent: "Mozilla/5.0 Chrome/134",
      serviceWorker: {
        async register() {
          return readyReg;
        },
        ready: Promise.resolve(readyReg),
      },
    }),
  });

  const res = await mgr.enablePushNotifications();
  assert.equal(res.ok, true);
  assert.equal(oldUnsubscribed, true);
  assert.equal(subscribeCalls, 1);
  assert.equal(mgr.getState().subscribed, true);
  const saveReq = requests.find((r) => r.method === "POST" && r.url.endsWith("/api/push/subscribe"));
  assert.match(saveReq.body, /rotated-key-sub/);
});

test("Chrome Push Remediation 5: maps Chrome push-service AbortError to actionable guidance without leaking secrets", async () => {
  const logs = [];
  const abortErr = new DOMException(
    "Push service error for https://fcm.googleapis.com/fcm/send/secret_ep Bearer superSecretTok eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig " +
      "x".repeat(200),
    "AbortError"
  );
  const readyReg = {
    scope: "https://call-buddy-ai.vercel.app/",
    active: { state: "activated", scriptURL: "https://call-buddy-ai.vercel.app/sw.js" },
    pushManager: {
      async getSubscription() {
        return null;
      },
      async subscribe() {
        throw abortErr;
      },
    },
  };

  const { mgr, requests } = createLifecycleTestFixtures({
    publicKeyBase64Url: "AQAB",
    logs,
    setupNav: () => ({
      userAgent: "Mozilla/5.0 Chrome/134",
      serviceWorker: {
        async register() {
          return readyReg;
        },
        ready: Promise.resolve(readyReg),
      },
    }),
  });

  const res = await mgr.enablePushNotifications();
  assert.equal(res.ok, false);
  assert.equal(mgr.getState().subscribed, false);
  assert.equal(mgr.getState().deviceSubscribed, false);
  assert.equal(mgr.getState().deliveryOperational, false);
  assert.match(mgr.getState().error, /push service \(FCM\)/i);
  assert.match(mgr.getState().error, /fcm\.googleapis\.com/i);
  assert.equal(requests.some((r) => r.url.endsWith("/api/push/subscribe")), false);
  assert.equal(logs.length, 1);
  const serializedLog = JSON.stringify(logs[0]);
  assert.equal(serializedLog.includes("secret_ep"), false);
  assert.equal(serializedLog.includes("superSecretTok"), false);
  assert.equal(serializedLog.includes("eyJhbGci"), false);
  assert.ok(logs[0][1].message.length <= 160);
});

test("Chrome Push Remediation 6: maps NotAllowedError permission denial to Chrome site-settings guidance", async () => {
  const deniedErr = new DOMException("Registration failed - permission denied", "NotAllowedError");
  const readyReg = {
    scope: "https://call-buddy-ai.vercel.app/",
    active: { state: "activated", scriptURL: "https://call-buddy-ai.vercel.app/sw.js" },
    pushManager: {
      async getSubscription() {
        return null;
      },
      async subscribe() {
        throw deniedErr;
      },
    },
  };

  const { mgr, requests } = createLifecycleTestFixtures({
    publicKeyBase64Url: "AQAB",
    setupNav: () => ({
      userAgent: "Mozilla/5.0 Chrome/134",
      serviceWorker: {
        async register() {
          return readyReg;
        },
        ready: Promise.resolve(readyReg),
      },
    }),
  });

  const res = await mgr.enablePushNotifications();
  assert.equal(res.ok, false);
  assert.equal(mgr.getState().subscribed, false);
  assert.match(mgr.getState().error, /notification permission is blocked/i);
  assert.match(mgr.getState().error, /Notifications to Allow/i);
  assert.equal(requests.some((r) => r.url.endsWith("/api/push/subscribe")), false);
});

test("Chrome Push Remediation 7: fails with SW_READY_TIMEOUT on stalled ready promise and clears registrationPromise for retry", async () => {
  let attempt = 0;
  let subscribeCalls = 0;
  const neverResolves = new Promise(() => {});
  const readyReg = {
    scope: "https://call-buddy-ai.vercel.app/",
    active: { state: "activated", scriptURL: "https://call-buddy-ai.vercel.app/sw.js" },
    pushManager: {
      async getSubscription() {
        return null;
      },
      async subscribe() {
        subscribeCalls += 1;
        return {
          endpoint: "https://fcm.googleapis.com/fcm/send/retry-after-timeout",
          toJSON: () => ({
            endpoint: "https://fcm.googleapis.com/fcm/send/retry-after-timeout",
            keys: { p256dh: "p256dh_val_7", auth: "auth_val_7" },
          }),
        };
      },
    },
  };

  const { mgr, requests } = createLifecycleTestFixtures({
    publicKeyBase64Url: "AQAB",
    swReadyTimeoutMs: 25,
    setupNav: () => ({
      userAgent: "Mozilla/5.0 Chrome/134",
      serviceWorker: {
        async register() {
          attempt += 1;
          return attempt === 1
            ? {
                scope: "https://call-buddy-ai.vercel.app/",
                installing: { state: "installing", scriptURL: "https://call-buddy-ai.vercel.app/sw.js" },
                active: null,
                pushManager: readyReg.pushManager,
              }
            : readyReg;
        },
        get ready() {
          return attempt === 1 ? neverResolves : Promise.resolve(readyReg);
        },
      },
    }),
  });

  const timedOut = await mgr.enablePushNotifications();
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.code, "SW_READY_TIMEOUT");
  assert.equal(subscribeCalls, 0);
  assert.equal(mgr.getState().swRegistered, false);
  assert.equal(mgr.getState().subscribed, false);
  assert.match(mgr.getState().error, /timed out while activating/i);
  assert.equal(requests.some((r) => r.url.endsWith("/api/push/subscribe")), false);

  // Retry succeeds because failed registrationPromise was cleared
  const retried = await mgr.enablePushNotifications();
  assert.equal(retried.ok, true);
  assert.equal(attempt, 2);
  assert.equal(subscribeCalls, 1);
  assert.equal(mgr.getState().subscribed, true);
});

test("Chrome Push Remediation 8: never reports PUSH ACTIVE when POST /api/push/subscribe fails", async () => {
  const readyReg = {
    scope: "https://call-buddy-ai.vercel.app/",
    active: { state: "activated", scriptURL: "https://call-buddy-ai.vercel.app/sw.js" },
    pushManager: {
      async getSubscription() {
        return null;
      },
      async subscribe() {
        return {
          endpoint: "https://fcm.googleapis.com/fcm/send/backend-save-fail",
          toJSON: () => ({
            endpoint: "https://fcm.googleapis.com/fcm/send/backend-save-fail",
            keys: { p256dh: "p256dh_val_8", auth: "auth_val_8" },
          }),
        };
      },
    },
  };

  const { mgr } = createLifecycleTestFixtures({
    publicKeyBase64Url: "AQAB",
    setupNav: () => ({
      userAgent: "Mozilla/5.0 Chrome/134",
      serviceWorker: {
        async register() {
          return readyReg;
        },
        ready: Promise.resolve(readyReg),
      },
    }),
    setupSaveResponse: async () => ({
      ok: false,
      status: 500,
      json: async () => ({ error: "Database temporarily unavailable." }),
    }),
  });

  const res = await mgr.enablePushNotifications();
  assert.equal(res.ok, false);
  assert.equal(mgr.getState().busy, false);
  assert.equal(mgr.getState().subscribed, false);
  assert.equal(mgr.getState().deviceSubscribed, false);
  assert.equal(mgr.getState().deliveryOperational, false);
  assert.equal(mgr.getState().error, "Database temporarily unavailable.");
});

test("Chrome Push Remediation 9: rejects mismatched SW scope/scriptURL and handles InvalidStateError recovery cleanly", async () => {
  const wrongScopeReg = {
    scope: "https://call-buddy-ai.vercel.app/other/",
    active: { state: "activated", scriptURL: "https://call-buddy-ai.vercel.app/sw.js" },
    pushManager: {
      async getSubscription() {
        return null;
      },
      async subscribe() {
        throw new Error("Should not subscribe on wrong scope");
      },
    },
  };
  const { mgr: wrongScopeMgr } = createLifecycleTestFixtures({
    publicKeyBase64Url: "AQAB",
    setupNav: () => ({
      userAgent: "Mozilla/5.0 Chrome/134",
      serviceWorker: {
        async register() {
          return wrongScopeReg;
        },
        ready: Promise.resolve(wrongScopeReg),
      },
    }),
  });
  const scopeRes = await wrongScopeMgr.enablePushNotifications();
  assert.equal(scopeRes.ok, false);
  assert.equal(scopeRes.code, "SW_SCOPE_MISMATCH");
  assert.equal(wrongScopeMgr.getState().subscribed, false);
  assert.match(wrongScopeMgr.getState().error, /scope or script mismatch/i);

  const wrongScriptReg = {
    scope: "https://call-buddy-ai.vercel.app/",
    active: { state: "activated", scriptURL: "https://evil.example/sw.js" },
    pushManager: wrongScopeReg.pushManager,
  };
  const { mgr: wrongScriptMgr } = createLifecycleTestFixtures({
    publicKeyBase64Url: "AQAB",
    setupNav: () => ({
      userAgent: "Mozilla/5.0 Chrome/134",
      serviceWorker: {
        async register() {
          return wrongScriptReg;
        },
        ready: Promise.resolve(wrongScriptReg),
      },
    }),
  });
  const scriptRes = await wrongScriptMgr.enablePushNotifications();
  assert.equal(scriptRes.ok, false);
  assert.equal(scriptRes.code, "SW_SCRIPT_MISMATCH");

  let staleLookups = 0;
  let subscribeCalls = 0;
  let staleUnsubscribed = false;
  const staleNoKeySub = {
    endpoint: "https://fcm.googleapis.com/fcm/send/legacy-stale",
    async unsubscribe() {
      staleUnsubscribed = true;
      return true;
    },
  };
  const invalidStateReg = {
    scope: "https://call-buddy-ai.vercel.app/",
    active: { state: "activated", scriptURL: "https://call-buddy-ai.vercel.app/sw.js" },
    pushManager: {
      async getSubscription() {
        staleLookups += 1;
        return staleLookups === 1 ? null : staleNoKeySub;
      },
      async subscribe() {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          throw new DOMException(
            "Registration failed - A subscription with a different applicationServerKey already exists",
            "InvalidStateError"
          );
        }
        return {
          endpoint: "https://fcm.googleapis.com/fcm/send/recovered-after-invalid-state",
          toJSON: () => ({
            endpoint: "https://fcm.googleapis.com/fcm/send/recovered-after-invalid-state",
            keys: { p256dh: "p256dh_val_9", auth: "auth_val_9" },
          }),
        };
      },
    },
  };
  const { mgr: invalidStateMgr } = createLifecycleTestFixtures({
    publicKeyBase64Url: "AQAB",
    setupNav: () => ({
      userAgent: "Mozilla/5.0 Chrome/134",
      serviceWorker: {
        async register() {
          return invalidStateReg;
        },
        ready: Promise.resolve(invalidStateReg),
      },
    }),
  });
  const recovered = await invalidStateMgr.enablePushNotifications();
  assert.equal(recovered.ok, true);
  assert.equal(staleUnsubscribed, true);
  assert.equal(subscribeCalls, 2);
  assert.equal(invalidStateMgr.getState().subscribed, true);

  // Unrecovered InvalidStateError must map to conflicting-key guidance (NOT FCM/VPN guidance)
  // and must NOT unsubscribe when existing subscription key already matches
  const matchedBytes = urlBase64ToUint8Array("AQAB");
  let matchedUnsubCalled = false;
  let unrecoveredSubscribeCalls = 0;
  const matchedSub = {
    endpoint: "https://fcm.googleapis.com/fcm/send/matched-sub",
    options: { applicationServerKey: matchedBytes.buffer },
    async unsubscribe() {
      matchedUnsubCalled = true;
      return true;
    },
  };
  let unrecoveredLookup = 0;
  const unrecoveredReg = {
    scope: "https://call-buddy-ai.vercel.app/",
    active: { state: "activated", scriptURL: "https://call-buddy-ai.vercel.app/sw.js" },
    pushManager: {
      async getSubscription() {
        unrecoveredLookup += 1;
        return unrecoveredLookup === 1 ? null : matchedSub;
      },
      async subscribe() {
        unrecoveredSubscribeCalls += 1;
        throw new DOMException(
          "Registration failed - A subscription with a different applicationServerKey already exists",
          "InvalidStateError"
        );
      },
    },
  };
  const { mgr: unrecoveredMgr } = createLifecycleTestFixtures({
    publicKeyBase64Url: "AQAB",
    setupNav: () => ({
      userAgent: "Mozilla/5.0 Chrome/134",
      serviceWorker: {
        async register() {
          return unrecoveredReg;
        },
        ready: Promise.resolve(unrecoveredReg),
      },
    }),
  });
  const unrecoveredRes = await unrecoveredMgr.enablePushNotifications();
  assert.equal(unrecoveredRes.ok, false);
  assert.equal(unrecoveredSubscribeCalls, 1);
  assert.equal(matchedUnsubCalled, false);
  assert.match(unrecoveredMgr.getState().error, /conflicting push key registration/i);
  assert.doesNotMatch(unrecoveredMgr.getState().error, /VPN|fcm\.googleapis\.com/i);
});

test("Chrome Push Remediation 10: handles stale/redundant SW re-registration, SW_REGISTER_FAILED retry, and diagnostics epoch isolation", async () => {
  let registerAttempt = 0;
  const workerObj = { state: "activated", scriptURL: "https://call-buddy-ai.vercel.app/sw.js" };
  const activeRegA = {
    scope: "https://call-buddy-ai.vercel.app/",
    active: workerObj,
    pushManager: {
      async getSubscription() {
        return null;
      },
      async subscribe() {
        return {
          endpoint: "https://fcm.googleapis.com/fcm/send/sub-a",
          toJSON: () => ({
            endpoint: "https://fcm.googleapis.com/fcm/send/sub-a",
            keys: { p256dh: "p256dh_a", auth: "auth_a" },
          }),
        };
      },
    },
  };
  const freshWorker = { state: "activated", scriptURL: "https://call-buddy-ai.vercel.app/sw.js" };
  const activeRegB = {
    scope: "https://call-buddy-ai.vercel.app/",
    active: freshWorker,
    pushManager: {
      async getSubscription() {
        return null;
      },
      async subscribe() {
        return {
          endpoint: "https://fcm.googleapis.com/fcm/send/sub-b",
          toJSON: () => ({
            endpoint: "https://fcm.googleapis.com/fcm/send/sub-b",
            keys: { p256dh: "p256dh_b", auth: "auth_b" },
          }),
        };
      },
    },
  };

  let resolveDelayedDiag;
  let diagDelayedPromise = new Promise((r) => {
    resolveDelayedDiag = r;
  });
  let saveShouldFail = false;

  const storage = createMemoryStorage();
  const mgr = createPushSubscriptionManager({
    apiBaseUrl: "https://callbuddy-ai.duckdns.org",
    getAuthToken: () => "tok_epoch",
    getCurrentUser: () => ({ id: "507f1f77bcf86cd799439099" }),
    storage,
    win: {
      location: { origin: "https://call-buddy-ai.vercel.app" },
      PushManager: function PushManager() {},
    },
    nav: {
      userAgent: "Mozilla/5.0 Chrome/134",
      serviceWorker: {
        async register() {
          registerAttempt += 1;
          if (registerAttempt === 1) {
            throw new DOMException("Network error loading sw.js", "NetworkError");
          }
          return registerAttempt === 2 ? activeRegA : activeRegB;
        },
        get ready() {
          return Promise.resolve(registerAttempt <= 2 ? activeRegA : activeRegB);
        },
      },
    },
    fetchFn: async (url) => {
      if (url.includes("/api/push/status")) {
        return diagDelayedPromise;
      }
      if (url.endsWith("/api/push/vapid-public-key")) {
        return { ok: true, status: 200, json: async () => ({ configured: true, publicKey: "AQAB" }) };
      }
      if (url.endsWith("/api/push/subscribe")) {
        return saveShouldFail
          ? { ok: false, status: 500, json: async () => ({ error: "Save failed" }) }
          : { ok: true, status: 201, json: async () => ({ ok: true }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });

  // SW_REGISTER_FAILED clears registrationPromise so retry succeeds
  const regFail = await mgr.enablePushNotifications();
  assert.equal(regFail.ok, false);
  assert.equal(regFail.code, "SW_REGISTER_FAILED");
  assert.equal(mgr.getState().swRegistered, false);

  const retryOk = await mgr.enablePushNotifications();
  assert.equal(retryOk.ok, true);
  assert.equal(registerAttempt, 2);

  // Worker later turns redundant: next enable re-registers instead of using stale registration
  workerObj.state = "redundant";
  const staleRedundantOk = await mgr.enablePushNotifications();
  assert.equal(staleRedundantOk.ok, true);
  assert.equal(registerAttempt, 3);

  // In-flight diagnostics started before failed enable cannot overwrite deviceSubscribed/deliveryOperational
  diagDelayedPromise = new Promise((r) => {
    resolveDelayedDiag = r;
  });
  const pendingDiag = mgr.fetchPushDiagnostics();
  saveShouldFail = true;
  const failedSave = await mgr.enablePushNotifications();
  assert.equal(failedSave.ok, false);
  assert.equal(mgr.getState().subscribed, false);

  resolveDelayedDiag({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      vapidConfigured: true,
      activeSubscriptionCount: 1,
      deviceSubscribed: true,
      deliveryOperational: true,
    }),
  });
  const diagRes = await pendingDiag;
  assert.equal(diagRes.reason, "stale");
  assert.equal(mgr.getState().subscribed, false);
  assert.equal(mgr.getState().deviceSubscribed, false);
  assert.equal(mgr.getState().deliveryOperational, false);
});

test("Phase 1 & 2: Android showNotification fallback, SW cold-start claim & tab routing, DEVICE_NOT_REGISTERED retry, and syncAndEnsureSubscription", async () => {
  // 1. Android Chrome TypeError on new Notification(...) falls back safely to ServiceWorkerRegistration.showNotification
  const swShown = [];
  const swClosed = [];
  const swReg = {
    async showNotification(title, options) {
      swShown.push({ title, options });
    },
    async getNotifications({ tag } = {}) {
      return tag ? [{ tag, close: () => swClosed.push(tag) }] : [];
    },
  };
  function AndroidThrowingNotification() {
    throw new TypeError("Illegal constructor. Use ServiceWorkerRegistration.showNotification() instead.");
  }
  AndroidThrowingNotification.permission = "granted";
  AndroidThrowingNotification.requestPermission = async () => "granted";

  const androidAdapter = createNotificationAdapter({
    win: { Notification: AndroidThrowingNotification, PushManager: function PushManager() {}, isSecureContext: true },
    doc: { hidden: true, visibilityState: "hidden", hasFocus: () => false },
    nav: { serviceWorker: { async getRegistration() { return swReg; } } },
  });

  const shownRes = androidAdapter.notifyIncomingCall({
    id: "507f1f77bcf86cd799439701",
    callerType: "human",
    caller: { name: "Bob", displayTag: "@bob" },
  });
  assert.equal(shownRes.reason, "service_worker_fallback");
  // Wait microtask for getRegistration fallback
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(swShown.length, 1);
  assert.equal(swShown[0].options.icon, "/icon-192.png");
  assert.equal(swShown[0].options.badge, "/badge-96.png");
  assert.deepEqual(swShown[0].options.vibrate, [240, 120, 240, 120, 320]);

  // Pre-bound SW registration takes service_worker path directly without touching new Notification
  androidAdapter.setRegistration(swReg);
  const directSwRes = androidAdapter.notifyIncomingCall({
    id: "507f1f77bcf86cd799439709",
    callerType: "human",
    caller: { name: "Carol", displayTag: "@carol" },
  });
  assert.equal(directSwRes.shown, true);
  assert.equal(directSwRes.via, "service_worker");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(swShown.length, 2);

  androidAdapter.closeIncomingNotification("507f1f77bcf86cd799439701");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(swClosed[0], "callbuddy-call-507f1f77bcf86cd799439701");
  androidAdapter.destroy();

  // 2. Service Worker prioritizes Call Studio client over Voice Room tab and supports single-claim cold-start action
  const code = fs.readFileSync(SW_PATH, "utf8");
  const swListeners = new Map();
  const openedUrls = [];
  const postedToStudio = [];
  const postedToVoice = [];
  const clientsList = [
    {
      url: "https://call-buddy-ai.vercel.app/voice-room/room1",
      focused: true,
      visibilityState: "visible",
      async focus() { return this; },
      postMessage(m) { postedToVoice.push(m); },
    },
    {
      url: "https://call-buddy-ai.vercel.app/",
      focused: false,
      visibilityState: "hidden",
      async focus() { return this; },
      postMessage(m) { postedToStudio.push(m); },
    },
  ];
  let customClients = clientsList;
  const selfCustom = {
    location: { origin: "https://call-buddy-ai.vercel.app" },
    clients: {
      async claim() {},
      async matchAll() { return customClients; },
      async openWindow(url) { openedUrls.push(url); return null; },
    },
    skipWaiting() {},
    registration: {
      async getNotifications() { return []; },
      async showNotification() {},
    },
    addEventListener(t, fn) { swListeners.set(t, fn); },
  };
  vm.runInNewContext(code, { self: selfCustom, encodeURIComponent, URL, String, Object, Map, Date, Promise });

  // Clicking when Call Studio client exists routes action to Call Studio client (not /voice-room/ tab)
  const clickWait = [];
  swListeners.get("notificationclick")({
    action: "accept",
    notification: { data: { callId: "507f1f77bcf86cd799439702", url: "/?view=calls" }, close() {} },
    waitUntil(p) { clickWait.push(Promise.resolve(p)); },
  });
  await Promise.all(clickWait);
  assert.equal(postedToStudio.length, 1);
  assert.equal(postedToVoice.length, 0);

  // Cold-start openWindow queues action for secure postMessage claim (without leaking action= in URL)
  customClients = [];
  const coldWait = [];
  swListeners.get("notificationclick")({
    action: "decline",
    notification: { data: { callId: "507f1f77bcf86cd799439703", url: "/?view=calls" }, close() {} },
    waitUntil(p) { coldWait.push(Promise.resolve(p)); },
  });
  await Promise.all(coldWait);
  assert.equal(openedUrls.length, 1);
  assert.equal(openedUrls[0].includes("incomingAction="), false);

  const replies = [];
  // Foreign origin or /voice-room/ claim must be rejected fail-closed
  swListeners.get("message")({
    origin: "https://evil.example.com",
    data: { type: "callbuddy:claim-notification-action", callId: "507f1f77bcf86cd799439703" },
    source: { url: "https://call-buddy-ai.vercel.app/", postMessage: (msg) => replies.push(msg) },
  });
  swListeners.get("message")({
    origin: "https://call-buddy-ai.vercel.app",
    data: { type: "callbuddy:claim-notification-action", callId: "507f1f77bcf86cd799439703" },
    source: { url: "https://call-buddy-ai.vercel.app/voice-room/r1", postMessage: (msg) => replies.push(msg) },
  });
  assert.equal(replies.length, 0);

  swListeners.get("message")({
    origin: "https://call-buddy-ai.vercel.app",
    data: { type: "callbuddy:claim-notification-action", callId: "507f1f77bcf86cd799439703" },
    source: { url: "https://call-buddy-ai.vercel.app/", postMessage: (msg) => replies.push(msg) },
  });
  swListeners.get("message")({
    origin: "https://call-buddy-ai.vercel.app",
    data: { type: "callbuddy:claim-notification-action", callId: "507f1f77bcf86cd799439703" },
    source: { url: "https://call-buddy-ai.vercel.app/", postMessage: (msg) => replies.push(msg) },
  });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].action, "reject");

  // 3. detectDevicePlatform Client Hints + DEVICE_NOT_REGISTERED retry + syncAndEnsureSubscription on granted
  assert.equal(
    detectDevicePlatform({ userAgentData: { platform: "Android" }, userAgent: "Mozilla/5.0" }),
    "android"
  );
  assert.equal(
    detectDevicePlatform({ userAgentData: { platform: "macOS" }, userAgent: "Mozilla/5.0" }),
    "macos"
  );

  let deviceRegAttempts = 0;
  let subscribePostAttempts = 0;
  let deviceRegistered = false;
  let currentSub = null;
  const pubKeyBytes = new Uint8Array(65).fill(3);
  const subKeyB64 = globalThis
    .btoa(String.fromCharCode(...pubKeyBytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
  const retryStorage = createMemoryStorage();
  const retryWorker = {
    state: "activated",
    scriptURL: "https://call-buddy-ai.vercel.app/sw.js",
  };
  const retryReg = {
    active: retryWorker,
    scope: "https://call-buddy-ai.vercel.app/",
    pushManager: {
      async getSubscription() { return currentSub; },
      async subscribe({ applicationServerKey }) {
        currentSub = {
          endpoint: "https://fcm.googleapis.com/fcm/send/retry_ok_1",
          options: { applicationServerKey },
          toJSON: () => ({
            endpoint: "https://fcm.googleapis.com/fcm/send/retry_ok_1",
            keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" },
          }),
          async unsubscribe() { currentSub = null; },
        };
        return currentSub;
      },
    },
  };

  const retryMgr = createPushSubscriptionManager({
    apiBaseUrl: "https://callbuddy-ai.duckdns.org",
    getAuthToken: () => "tok_retry",
    getCurrentUser: () => ({ id: "507f1f77bcf86cd799439710" }),
    storage: retryStorage,
    win: {
      isSecureContext: true,
      location: { origin: "https://call-buddy-ai.vercel.app" },
      PushManager: function PushManager() {},
      Notification: { permission: "granted" },
    },
    nav: {
      userAgentData: { platform: "Android" },
      userAgent: "Mozilla/5.0 (Linux; Android 14)",
      serviceWorker: {
        async register() { return retryReg; },
        get ready() { return Promise.resolve(retryReg); },
      },
    },
    ensureDeviceRegistered: async () => {
      deviceRegAttempts += 1;
      deviceRegistered = true;
      return { deviceId: "web_retry_dev_1" };
    },
    fetchFn: async (url, opts) => {
      if (url.endsWith("/api/push/vapid-public-key")) {
        return { ok: true, status: 200, json: async () => ({ configured: true, publicKey: subKeyB64 }) };
      }
      if (url.endsWith("/api/push/subscribe") && opts?.method === "POST") {
        subscribePostAttempts += 1;
        if (subscribePostAttempts === 1) {
          // Simulate backend race reporting DEVICE_NOT_REGISTERED once even after pre-check
          return {
            ok: false,
            status: 403,
            json: async () => ({ code: "DEVICE_NOT_REGISTERED", error: "Device must be registered first." }),
          };
        }
        assert.equal(deviceRegistered, true);
        return { ok: true, status: 201, json: async () => ({ ok: true, subscription: { deviceId: "web_retry_dev_1" } }) };
      }
      if (url.includes("/api/push/status")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            vapidConfigured: true,
            activeSubscriptionCount: 1,
            deviceSubscribed: true,
            deliveryOperational: true,
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });

  // Granted permission triggers auto-subscribe and recovers cleanly from 403 DEVICE_NOT_REGISTERED retry
  const autoRes = await retryMgr.syncAndEnsureSubscription();
  assert.equal(autoRes.ok, true);
  assert.equal(subscribePostAttempts, 2);
  assert.equal(deviceRegAttempts >= 2, true);
  assert.equal(retryMgr.getState().subscribed, true);
  assert.equal(retryMgr.getState().diagnosticStatus, "active");

  // Cooldown prevents redundant syncs on rapid tab switching
  const cachedRes = await retryMgr.syncAndEnsureSubscription();
  assert.equal(cachedRes.cached, true);
  assert.equal(subscribePostAttempts, 2);

  // Explicit Disable Push persists opt-out so syncAndEnsureSubscription AND syncExistingSubscription
  // do NOT re-enable even if a stale browser subscription remains in PushManager
  await retryMgr.disablePushNotifications({ unsubscribeBrowser: false });
  const optOutSync = await retryMgr.syncAndEnsureSubscription({ force: true });
  assert.equal(optOutSync.subscribed, false);
  assert.equal(optOutSync.optedOut, true);
  assert.equal(subscribePostAttempts, 2);
});

test("Gravitas fixes: inAppAlertsEnabled enforces suppression, stale call:reconcile cleans ended call, and device marker recovers on connect_error", async () => {
  const { hasRegisteredDeviceLocally, markDeviceRegisteredLocally } = await import(
    "../src/services/callDiscoveryService.js"
  );
  const storage = createMemoryStorage();
  markDeviceRegisteredLocally("u_ctrl_1", "web_stale_dev_1", storage);
  assert.equal(hasRegisteredDeviceLocally("u_ctrl_1", "web_stale_dev_1", storage), true);

  let notifyCount = 0;
  let ringCount = 0;
  const listeners = new Map();
  const socket = {
    connected: false,
    auth: { token: "tok", deviceId: "web_stale_dev_1" },
    on(e, fn) {
      if (!listeners.has(e)) listeners.set(e, new Set());
      listeners.get(e).add(fn);
    },
    off(e, fn) {
      listeners.get(e)?.delete(fn);
    },
    emit(e, p, cb) {
      if (e === "presence:register" && typeof cb === "function") {
        cb({ ok: true, deviceId: p?.deviceId || "web_stale_dev_1" });
      }
      if (e === "call:reconcile" && typeof cb === "function") {
        cb({
          ok: true,
          pendingCalls: [],
          activeCallState: { id: "507f1f77bcf86cd799439801", status: "cancelled" },
        });
      }
    },
    trigger(e, p) {
      for (const fn of listeners.get(e) || []) fn(p);
    },
  };

  const ctrl = createCallStudioController({
    apiBaseUrl: "https://callbuddy-ai.duckdns.org",
    getAuthToken: () => "tok",
    getCurrentUser: () => ({ id: "u_ctrl_1", displayTag: "@alice" }),
    socket,
    storage,
    initialInAppAlertsEnabled: false,
    notificationAdapter: {
      notifyIncomingCall() { notifyCount += 1; },
      closeIncomingNotification() {},
      clearAll() {},
    },
    ringtoneManager: {
      getState: () => ({ playbackStatus: "idle" }),
      subscribe: () => () => {},
      startIncoming() { ringCount += 1; },
      stop() {},
      destroy() {},
    },
    fetchFn: async () => ({ ok: true, json: async () => ({ ok: true, device: { deviceId: "web_stale_dev_1" } }) }),
  });

  let reconnects = 0;
  socket.connect = () => { reconnects += 1; };
  socket.trigger("connect_error", new Error("Invalid or expired session token"));
  assert.equal(reconnects, 0);
  // Unregistered handshake connect_error strips stale socket.auth.deviceId & marker automatically
  socket.trigger("connect_error", Object.assign(new Error("Device is not registered for this account"), { data: { code: "DEVICE_NOT_REGISTERED" } }));
  assert.equal("deviceId" in socket.auth, false);
  socket.trigger("connect_error", Object.assign(new Error("Device is not registered for this account"), { data: { code: "DEVICE_NOT_REGISTERED" } }));
  assert.equal(reconnects, 1);
  assert.equal(hasRegisteredDeviceLocally("u_ctrl_1", "web_stale_dev_1", storage), false);

  // Incoming call when inAppAlertsEnabled=false suppresses notification & ringtone while keeping banner state
  socket.connected = true;
  socket.trigger("call:incoming", {
    call: {
      id: "507f1f77bcf86cd799439801",
      callerType: "human",
      callerId: "507f1f77bcf86cd799439802",
      calleeId: "u_ctrl_1",
      status: "ringing",
    },
  });
  assert.equal(ctrl.getState().callState, CALL_STATES.INCOMING);
  assert.equal(notifyCount, 0);
  assert.equal(ringCount, 0);

  // Reconnect call:reconcile sees call was cancelled during drop and resets to IDLE
  socket.trigger("connect");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ctrl.getState().callState, CALL_STATES.IDLE);
  ctrl.destroy();
});

test("Issue 4 Remediation: explicit MessageChannel/requestId cold-start coordination prevents slow-worker ringtone flash across immediate, delayed (>120ms), timeout, multi-call, and call-ended races", async () => {
  const vm = await import("node:vm");
  const { readFileSync } = await import("node:fs");
  const { claimColdStartNotificationAction } = await import("../src/services/notificationAdapter.js");

  // A. Verify sw.js MessageChannel reply returns both stored accept/reject AND explicit focus when unset
  const swCode = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const swListeners = new Map();
  const selfSw = {
    location: { origin: "https://call-buddy-ai.vercel.app" },
    clients: { async matchAll() { return []; }, async openWindow() {} },
    skipWaiting() {},
    registration: { async getNotifications() { return []; }, async showNotification() {} },
    addEventListener(t, fn) { swListeners.set(t, fn); },
  };
  vm.runInNewContext(swCode, { self: selfSw, encodeURIComponent, URL, String, Object, Map, Date, Promise });

  const callA = "507f1f77bcf86cd799439a01";
  const callB = "507f1f77bcf86cd799439a02";
  const waitPromises = [];
  swListeners.get("notificationclick")({
    action: "decline",
    notification: { data: { callId: callA, url: "/?view=calls" }, close() {} },
    waitUntil(p) { waitPromises.push(Promise.resolve(p)); },
  });
  await Promise.all(waitPromises);

  const portRepliesNullSource = [];
  // Missing event.source or non-window source without .url must fail closed without consuming callA
  swListeners.get("message")({
    origin: "https://call-buddy-ai.vercel.app",
    ports: [{ postMessage: (msg) => portRepliesNullSource.push(msg), close() {} }],
    data: { type: "callbuddy:claim-notification-action", requestId: "req_bad_1", callId: callA },
    source: null,
  });
  swListeners.get("message")({
    origin: "https://call-buddy-ai.vercel.app",
    ports: [{ postMessage: (msg) => portRepliesNullSource.push(msg), close() {} }],
    data: { type: "callbuddy:claim-notification-action", requestId: "req_bad_2", callId: callA },
    source: {},
  });
  assert.equal(portRepliesNullSource.length, 0);

  const portRepliesA = [];
  let portAClosed = false;
  swListeners.get("message")({
    origin: "https://call-buddy-ai.vercel.app",
    ports: [{ postMessage: (msg) => portRepliesA.push(msg), close() { portAClosed = true; } }],
    data: { type: "callbuddy:claim-notification-action", requestId: "req_1", callId: callA },
    source: { url: "https://call-buddy-ai.vercel.app/" },
  });
  assert.equal(portRepliesA.length, 1);
  assert.equal(portAClosed, true);
  assert.equal(portRepliesA[0].action, "reject");
  assert.equal(portRepliesA[0].claimed, true);
  assert.equal(portRepliesA[0].requestId, "req_1");

  // Unclaimed call returns explicit action: "focus", claimed: false and closes replyPort in finally
  const portRepliesB = [];
  let portBClosed = false;
  swListeners.get("message")({
    origin: "https://call-buddy-ai.vercel.app",
    ports: [{ postMessage: (msg) => portRepliesB.push(msg), close() { portBClosed = true; } }],
    data: { type: "callbuddy:claim-notification-action", requestId: "req_2", callId: callB },
    source: { url: "https://call-buddy-ai.vercel.app/" },
  });
  assert.equal(portRepliesB.length, 1);
  assert.equal(portBClosed, true);
  assert.equal(portRepliesB[0].action, "focus");
  assert.equal(portRepliesB[0].claimed, false);

  // Thrown postMessage and thrown close() errors are contained and finally still closes replyPort
  let thrownPortClosed = false;
  swListeners.get("message")({
    origin: "https://call-buddy-ai.vercel.app",
    ports: [
      {
        postMessage() {
          throw new Error("Simulated detached port");
        },
        close() {
          thrownPortClosed = true;
          throw new Error("Simulated close failure");
        },
      },
    ],
    data: { type: "callbuddy:claim-notification-action", requestId: "req_throw", callId: callB },
    source: { url: "https://call-buddy-ai.vercel.app/" },
  });
  assert.equal(thrownPortClosed, true);

  function buildCoordController({ pendingServerCalls = [], acceptActionCalls = [] } = {}) {
    const ringEvents = [];
    const notifyEvents = [];
    const listeners = new Map();
    const socket = {
      connected: true,
      on(e, fn) { if (!listeners.has(e)) listeners.set(e, new Set()); listeners.get(e).add(fn); },
      off(e, fn) { listeners.get(e)?.delete(fn); },
      emit(e, p, cb) {
        if (e === "call:reject" && typeof cb === "function") cb({ ok: true });
        if (e === "call:accept" && typeof cb === "function") {
          acceptActionCalls.push(p.callId);
          cb({ ok: true, call: { id: p.callId, status: "accepted", calleeId: "u_cs_1", callerId: "u_cs_2" } });
        }
      },
      trigger(e, p) { for (const fn of listeners.get(e) || []) fn(p); },
    };
    const ctrl = createCallStudioController({
      apiBaseUrl: "https://callbuddy-ai.duckdns.org",
      getAuthToken: () => "tok_cs",
      getCurrentUser: () => ({ id: "u_cs_1", displayTag: "@bob" }),
      socket,
      storage: createMemoryStorage(),
      ringtoneManager: {
        getState: () => ({ playbackStatus: "idle" }),
        subscribe: () => () => {},
        startIncoming({ callId }) { ringEvents.push({ type: "start", callId }); },
        stop({ reason }) { ringEvents.push({ type: "stop", reason }); },
        destroy() {},
      },
      notificationAdapter: {
        notifyIncomingCall(call) { notifyEvents.push(call.id); },
        closeIncomingNotification() {},
        clearAll() {},
      },
      fetchFn: async (url) => {
        if (url.includes("/api/calls/pending")) {
          return { ok: true, status: 200, json: async () => ({ calls: pendingServerCalls }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });
    return { ctrl, socket, ringEvents, notifyEvents };
  }

  // B. Worker responds AFTER 120ms (150ms) with "reject" even after call:incoming arrived early -> ZERO ringtone start!
  {
    const { ctrl, socket, ringEvents, notifyEvents } = buildCoordController();
    const delayCallId = "507f1f77bcf86cd799439a11";
    ctrl.beginColdStartResolution(delayCallId);
    socket.trigger("call:incoming", {
      call: { id: delayCallId, callerType: "human", callerId: "u_cs_2", calleeId: "u_cs_1", status: "ringing" },
    });
    assert.equal(ringEvents.filter((e) => e.type === "start").length, 0);

    const claimPromise = claimColdStartNotificationAction({
      callId: delayCallId,
      timeoutMs: 300,
      swContainer: {
        addEventListener() {},
        removeEventListener() {},
        controller: {
          postMessage(msg, ports) {
            setTimeout(() => {
              ports?.[0]?.postMessage({
                type: "callbuddy:notification-action",
                requestId: msg.requestId,
                callId: delayCallId,
                action: "reject",
                claimed: true,
              });
            }, 140);
          },
        },
      },
    });
    const claimRes = await claimPromise;
    assert.equal(claimRes.action, "reject");
    assert.equal(claimRes.source, "worker");
    await ctrl.resolveColdStartAction({ callId: delayCallId, action: claimRes.action });
    assert.equal(ringEvents.filter((e) => e.type === "start").length, 0, "Zero ringtone flash on delayed reject");
    assert.equal(notifyEvents.length, 0);
    assert.equal(ctrl.getState().callState, CALL_STATES.IDLE);
    ctrl.destroy();
  }

  // C. Delayed cold-start "accept" executes without flashing ringtone
  {
    const accepted = [];
    const { ctrl, socket, ringEvents } = buildCoordController({ acceptActionCalls: accepted });
    const acceptCallId = "507f1f77bcf86cd799439a12";
    ctrl.beginColdStartResolution(acceptCallId);
    socket.trigger("call:incoming", {
      call: { id: acceptCallId, callerType: "human", callerId: "u_cs_2", calleeId: "u_cs_1", status: "ringing" },
    });
    const claimRes = await claimColdStartNotificationAction({
      callId: acceptCallId,
      timeoutMs: 250,
      swContainer: {
        addEventListener() {},
        removeEventListener() {},
        controller: {
          postMessage(msg, ports) {
            setTimeout(() => {
              ports?.[0]?.postMessage({
                type: "callbuddy:notification-action",
                requestId: msg.requestId,
                callId: acceptCallId,
                action: "accept",
                claimed: true,
              });
            }, 30);
          },
        },
      },
    });
    await ctrl.resolveColdStartAction({ callId: acceptCallId, action: claimRes.action });
    assert.equal(ringEvents.filter((e) => e.type === "start").length, 0);
    assert.deepEqual(accepted, [acceptCallId]);
    ctrl.destroy();
  }

  // D. Worker never responds -> bounded timeout expires cleanly -> legitimate incoming call rings ONCE
  {
    const { ctrl, socket, ringEvents, notifyEvents } = buildCoordController();
    const timeoutCallId = "507f1f77bcf86cd799439a13";
    ctrl.beginColdStartResolution(timeoutCallId);
    socket.trigger("call:incoming", {
      call: { id: timeoutCallId, callerType: "human", callerId: "u_cs_2", calleeId: "u_cs_1", status: "ringing" },
    });
    assert.equal(ringEvents.filter((e) => e.type === "start").length, 0);

    const claimRes = await claimColdStartNotificationAction({
      callId: timeoutCallId,
      timeoutMs: 40,
      swContainer: {
        addEventListener() {},
        removeEventListener() {},
        controller: { postMessage() {} },
      },
    });
    assert.equal(claimRes.action, "focus");
    assert.equal(claimRes.timedOut, true);
    await ctrl.resolveColdStartAction({ callId: timeoutCallId, action: claimRes.action });
    assert.equal(ringEvents.filter((e) => e.type === "start" && e.callId === timeoutCallId).length, 1);
    assert.equal(notifyEvents.length, 1);
    ctrl.destroy();
  }

  // E. Worker unavailable resolves immediately without hanging; sequential/second call unaffected; ended call never rings on late response
  {
    const unavailRes = await claimColdStartNotificationAction({
      callId: "507f1f77bcf86cd799439a14",
      swContainer: null,
    });
    assert.equal(unavailRes.action, "focus");
    assert.equal(unavailRes.source, "unavailable");

    const { ctrl, socket, ringEvents } = buildCoordController();
    const endedPendingId = "507f1f77bcf86cd799439a15";
    const nextCallId = "507f1f77bcf86cd799439a16";
    ctrl.beginColdStartResolution(endedPendingId);
    socket.trigger("call:incoming", {
      call: { id: endedPendingId, callerType: "human", callerId: "u_cs_2", calleeId: "u_cs_1", status: "ringing" },
    });
    socket.trigger("call:cancelled", { call: { id: endedPendingId, status: "cancelled" } });
    // Late timeout/focus resolution for ended call must NOT start ringtone
    await ctrl.resolveColdStartAction({ callId: endedPendingId, action: "focus" });
    assert.equal(ringEvents.filter((e) => e.type === "start" && e.callId === endedPendingId).length, 0);

    // Subsequent distinct call rings normally
    socket.trigger("call:incoming", {
      call: { id: nextCallId, callerType: "human", callerId: "u_cs_2", calleeId: "u_cs_1", status: "ringing" },
    });
    assert.equal(ringEvents.filter((e) => e.type === "start" && e.callId === nextCallId).length, 1);
    ctrl.destroy();
  }
});
