import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
import assert from "node:assert/strict";

test("delayed expired push closes stale alert without presenting an invitation", async () => {
  let shown = 0;
  let closed = 0;
  const context = vm.createContext({
    Date, URL,
    self: {
      addEventListener() {},
      registration: {
        async getNotifications() { return [{ close() { closed += 1; } }]; },
        async showNotification() { shown += 1; },
      },
    },
  });
  vm.runInContext(fs.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"), context);
  const payload = { type: "incoming_call", callId: "a".repeat(24), expiresAt: new Date(Date.now() - 1000).toISOString() };
  context.event = { data: { json: () => payload } };
  await vm.runInContext("handlePushEvent(event)", context);
  assert.equal(shown, 0);
  assert.equal(closed, 1);
});

test("focused Voice Room tab does not suppress incoming call Web Push while focused Call Studio tab does", async () => {
  const swCode = fs.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");

  async function runWithClients(clientsList) {
    let shown = 0;
    const context = vm.createContext({
      Date,
      URL,
      String,
      Object,
      Map,
      Promise,
      encodeURIComponent,
      self: {
        location: { origin: "https://call-buddy-ai.vercel.app" },
        addEventListener() {},
        clients: {
          async matchAll() {
            return clientsList;
          },
        },
        registration: {
          async getNotifications() {
            return [];
          },
          async showNotification() {
            shown += 1;
          },
        },
      },
    });
    vm.runInContext(swCode, context);
    context.event = {
      data: {
        json: () => ({
          type: "incoming_call",
          callId: "b".repeat(24),
          expiresAt: new Date(Date.now() + 25_000).toISOString(),
        }),
      },
    };
    await vm.runInContext("handlePushEvent(event)", context);
    return shown;
  }

  const voiceRoomOnly = await runWithClients([
    {
      url: "https://call-buddy-ai.vercel.app/voice-room/room_123",
      focused: true,
      visibilityState: "visible",
    },
  ]);
  assert.equal(voiceRoomOnly, 1);

  const callStudioFocused = await runWithClients([
    {
      url: "https://call-buddy-ai.vercel.app/?view=calls&incomingCallId=" + "b".repeat(24),
      focused: true,
      visibilityState: "visible",
    },
  ]);
  assert.equal(callStudioFocused, 0);

  // Malformed present expiresAt fails closed
  let malformedShown = 0;
  let malformedClosed = 0;
  const malformedCtx = vm.createContext({
    Date,
    URL,
    String,
    Object,
    Map,
    Promise,
    encodeURIComponent,
    self: {
      location: { origin: "https://call-buddy-ai.vercel.app" },
      addEventListener() {},
      clients: { async matchAll() { return []; } },
      registration: {
        async getNotifications() { return [{ close() { malformedClosed += 1; } }]; },
        async showNotification() { malformedShown += 1; },
      },
    },
  });
  vm.runInContext(swCode, malformedCtx);
  malformedCtx.event = {
    data: {
      json: () => ({ type: "incoming_call", callId: "c".repeat(24), expiresAt: "not-a-timestamp" }),
    },
  };
  await vm.runInContext("handlePushEvent(event)", malformedCtx);
  assert.equal(malformedShown, 0);
  assert.equal(malformedClosed, 1);
});

test("sibling dismissal closes notifications even when activeCall differs and HTTP accept binds via reconcile without premature media failure", async () => {
  const { CALL_STATES, createCallStudioController } = await import(
    "../src/services/callStudioController.js"
  );

  const closedNotifIds = [];
  const emitted = [];
  const listeners = new Map();
  let startCallCount = 0;
  let hangupCount = 0;

  const socket = {
    connected: false,
    active: false,
    auth: { token: "tok_bob" },
    on(e, fn) {
      if (!listeners.has(e)) listeners.set(e, new Set());
      listeners.get(e).add(fn);
    },
    off(e, fn) {
      listeners.get(e)?.delete(fn);
    },
    emit(event, payload, cb) {
      emitted.push({ event, payload, cb });
      if (event === "presence:register" && typeof cb === "function") {
        cb({ ok: true, deviceId: payload?.deviceId || "web_bob_1" });
      }
      if (event === "call:reconcile" && typeof cb === "function") {
        cb({
          ok: true,
          pendingCalls: [],
          activeCallState: {
            id: payload.activeCallId,
            status: "accepted",
            mediaRequired: false,
            recoveryKey: "rk_rotated_2",
          },
        });
      }
    },
    trigger(event, payload) {
      for (const fn of listeners.get(event) || []) fn(payload);
    },
  };

  const storageMap = new Map();
  const storage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
  };

  const targetCallId = "507f1f77bcf86cd799439c11";
  const otherNotifCallId = "507f1f77bcf86cd799439c22";

  const controller = createCallStudioController({
    apiBaseUrl: "https://callbuddy-ai.duckdns.org",
    getAuthToken: () => "tok_bob",
    getCurrentUser: () => ({ id: "u_bob", displayTag: "@bob" }),
    socket,
    storage,
    notificationAdapter: {
      notifyIncomingCall() {},
      closeIncomingNotification(id) {
        closedNotifIds.push(id);
      },
      clearAll() {},
    },
    rtcClientFactory: () => ({
      async startCall() {
        startCallCount += 1;
      },
      async hasInboundAudio() {
        return false;
      },
      cleanup() {},
      hangup() {
        hangupCount += 1;
      },
      setMuted: (m) => m,
      getState: () => ({ activeCallId: startCallCount > 0 ? targetCallId : null }),
    }),
    fetchFn: async (url) => {
      if (url.endsWith("/api/calls/pending")) {
        return {
          ok: true,
          json: async () => ({
            calls: [
              {
                id: targetCallId,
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
      if (url.endsWith("/api/devices/register")) {
        return { ok: true, json: async () => ({ ok: true, device: { deviceId: "web_bob_1" } }) };
      }
      if (url.endsWith(`/api/calls/${targetCallId}/accept`)) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            recoveryKey: "rk_http_1",
            call: {
              id: targetCallId,
              callerType: "human",
              callerId: "u_alice",
              calleeId: "u_bob",
              calleeDeviceId: "web_bob_1",
              status: "accepted",
            },
          }),
        };
      }
      return { ok: true, json: async () => ({}) };
    },
  });

  // 1. Accept via HTTP fallback while socket is offline -> connect -> call:reconcile binds socket & starts WebRTC cleanly without hangup
  const res = await controller.handleNotificationAction({ callId: targetCallId, action: "accept" });
  assert.equal(res.ok, true);
  assert.equal(controller.getState().callState, CALL_STATES.CONNECTING);

  socket.connected = true;
  socket.trigger("connect");
  await new Promise((r) => setTimeout(r, 20));

  const reconcileReq = emitted.find((e) => e.event === "call:reconcile");
  assert.ok(reconcileReq);
  assert.equal(reconcileReq.payload.recoveryKey, "rk_http_1");
  assert.equal(controller.getState().callState, CALL_STATES.CONNECTING);
  assert.equal(controller.getState().connectionStatus, "connecting");
  assert.equal(startCallCount, 1);
  assert.equal(hangupCount, 0);

  // 2. Sibling tab termination & answered-elsewhere events dismiss notifications even when activeCall !== otherNotifCallId
  socket.trigger("call:cancelled", {
    call: { id: otherNotifCallId, callerId: "u_alice", calleeId: "u_bob", status: "cancelled" },
    status: "cancelled",
  });
  assert.equal(closedNotifIds.includes(otherNotifCallId), true);

  const thirdCallId = "507f1f77bcf86cd799439c33";
  socket.trigger("call:accepted", {
    call: { id: thirdCallId, callerId: "u_alice", calleeId: "u_bob", status: "accepted" },
    status: "accepted",
  });
  assert.equal(closedNotifIds.includes(thirdCallId), true);
  assert.equal(controller.getState().activeCall.id, targetCallId);

  controller.destroy();
});

test("HTTP notification accept when socket is already connected binds via call:reconcile before starting WebRTC", async () => {
  const { CALL_STATES, createCallStudioController } = await import(
    "../src/services/callStudioController.js"
  );
  const events = [];
  const listeners = new Map();
  let startCallCount = 0;

  const socket = {
    connected: false,
    active: false,
    auth: { token: "tok_bob" },
    on(e, fn) {
      if (!listeners.has(e)) listeners.set(e, new Set());
      listeners.get(e).add(fn);
    },
    off(e, fn) {
      listeners.get(e)?.delete(fn);
    },
    emit(event, payload, cb) {
      events.push({ event, payload });
      if (event === "presence:register" && typeof cb === "function") {
        cb({ ok: true, deviceId: payload?.deviceId || "web_bob_1" });
      }
      if (event === "call:reconcile" && typeof cb === "function") {
        assert.equal(startCallCount, 0, "WebRTC must wait for server call:reconcile socket binding");
        cb({
          ok: true,
          pendingCalls: [],
          activeCallState: {
            id: payload.activeCallId,
            status: "accepted",
            mediaRequired: false,
            recoveryKey: "rk_bound_now",
          },
        });
      }
    },
    trigger(event, payload) {
      for (const fn of listeners.get(event) || []) fn(payload);
    },
  };

  const targetCallId = "507f1f77bcf86cd799439c44";
  const storageMap = new Map();
  const controller = createCallStudioController({
    apiBaseUrl: "https://callbuddy-ai.duckdns.org",
    getAuthToken: () => "tok_bob",
    getCurrentUser: () => ({ id: "u_bob", displayTag: "@bob" }),
    socket,
    storage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k),
    },
    rtcClientFactory: () => ({
      async startCall() {
        startCallCount += 1;
      },
      async hasInboundAudio() {
        return false;
      },
      cleanup() {},
      hangup() {},
      setMuted: (m) => m,
      getState: () => ({ activeCallId: startCallCount > 0 ? targetCallId : null }),
    }),
    fetchFn: async (url) => {
      if (url.endsWith("/api/calls/pending")) {
        return {
          ok: true,
          json: async () => ({
            calls: [
              {
                id: targetCallId,
                callerType: "human",
                callerId: "u_alice",
                calleeId: "u_bob",
                status: "ringing",
              },
            ],
          }),
        };
      }
      if (url.endsWith("/api/devices/register")) {
        return { ok: true, json: async () => ({ ok: true, device: { deviceId: "web_bob_1" } }) };
      }
      if (url.endsWith(`/api/calls/${targetCallId}/accept`)) {
        // Simulate socket finishing connect + server call:accepted broadcast firing before HTTP response returns
        socket.connected = true;
        socket.trigger("call:accepted", {
          call: {
            id: targetCallId,
            callerType: "human",
            callerId: "u_alice",
            calleeId: "u_bob",
            status: "accepted",
          },
        });
        return {
          ok: true,
          json: async () => ({
            ok: true,
            recoveryKey: "rk_http_mid",
            call: {
              id: targetCallId,
              callerType: "human",
              callerId: "u_alice",
              calleeId: "u_bob",
              caller: { id: "u_alice", displayTag: "@alice", name: "Alice" },
              status: "accepted",
            },
          }),
        };
      }
      return { ok: true, json: async () => ({}) };
    },
  });

  const res = await controller.handleNotificationAction({ callId: targetCallId, action: "accept" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(res.ok, true);
  assert.equal(controller.getState().callState, CALL_STATES.CONNECTING);
  assert.equal(controller.getState().connectionStatus, "connecting");
  assert.equal(controller.getState().notice, "");
  assert.equal(controller.getState().remoteParticipant?.displayTag, "@alice");
  assert.equal(events.some((e) => e.event === "call:reconcile" && e.payload.recoveryKey === "rk_http_mid"), true);
  assert.equal(startCallCount, 1);

  controller.destroy();
});

test("HTTP notification accept for AI call starts WebRTC directly without stalling in CONNECTING when socket connects mid-request", async () => {
  const { CALL_STATES, createCallStudioController } = await import(
    "../src/services/callStudioController.js"
  );
  const events = [];
  let startCallCount = 0;

  const socket = {
    connected: false,
    active: false,
    auth: { token: "tok_bob" },
    on() {},
    off() {},
    emit(event, payload, cb) {
      events.push({ event, payload });
      if (event === "presence:register" && typeof cb === "function") {
        cb({ ok: true, deviceId: payload?.deviceId || "web_bob_1" });
      }
    },
  };

  const aiCallId = "507f1f77bcf86cd799439c55";
  const storageMap = new Map();
  const controller = createCallStudioController({
    apiBaseUrl: "https://callbuddy-ai.duckdns.org",
    getAuthToken: () => "tok_bob",
    getCurrentUser: () => ({ id: "u_bob", displayTag: "@bob" }),
    socket,
    storage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k),
    },
    rtcClientFactory: () => ({
      async startCall() {
        startCallCount += 1;
      },
      cleanup() {},
      hangup() {},
      setMuted: (m) => m,
      getState: () => ({ activeCallId: startCallCount > 0 ? aiCallId : null }),
    }),
    fetchFn: async (url) => {
      if (url.endsWith("/api/calls/pending")) {
        return {
          ok: true,
          json: async () => ({
            calls: [
              {
                id: aiCallId,
                callerType: "ai",
                callerId: null,
                calleeId: "u_bob",
                status: "ringing",
              },
            ],
          }),
        };
      }
      if (url.endsWith("/api/devices/register")) {
        return { ok: true, json: async () => ({ ok: true, device: { deviceId: "web_bob_1" } }) };
      }
      if (url.endsWith(`/api/calls/${aiCallId}/accept`)) {
        socket.connected = true;
        return {
          ok: true,
          json: async () => ({
            ok: true,
            recoveryKey: "rk_ai_http",
            call: {
              id: aiCallId,
              callerType: "ai",
              callerId: null,
              calleeId: "u_bob",
              status: "accepted",
            },
          }),
        };
      }
      return { ok: true, json: async () => ({}) };
    },
  });

  const res = await controller.handleNotificationAction({ callId: aiCallId, action: "accept" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(res.ok, true);
  assert.equal(controller.getState().callState, CALL_STATES.CONNECTING);
  assert.equal(startCallCount, 1);

  controller.destroy();
});
