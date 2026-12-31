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
