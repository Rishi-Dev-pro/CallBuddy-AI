import test from "node:test";
import assert from "node:assert/strict";
import {
  isExplicitAuthInvalidation,
  restoreAuthSession,
  TOKEN_STORAGE_KEY,
} from "../src/services/authSession.js";
import { CALL_STATES, createCallStudioController } from "../src/services/callStudioController.js";

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function createMockSocket() {
  const listeners = new Map();
  const emitted = [];
  return {
    connected: false,
    emitted,
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
    },
    off(event, fn) {
      if (!fn) {
        listeners.delete(event);
        return;
      }
      listeners.get(event)?.delete(fn);
    },
    emit(event, payload, callback) {
      emitted.push({ event, payload, callback });
    },
    trigger(event, payload) {
      for (const fn of Array.from(listeners.get(event) || [])) {
        fn(payload);
      }
    },
    listenerCount(event) {
      return listeners.get(event)?.size || 0;
    },
  };
}

test("restoreAuthSession preserves JWT on network/5xx backend outages and clears only on explicit 401/403/404", async () => {
  assert.equal(isExplicitAuthInvalidation({ response: { status: 401 } }), true);
  assert.equal(isExplicitAuthInvalidation({ response: { status: 403 } }), true);
  assert.equal(isExplicitAuthInvalidation({ response: { status: 404 } }), true);
  assert.equal(isExplicitAuthInvalidation({ response: { status: 503 } }), false);
  assert.equal(isExplicitAuthInvalidation({ code: "ERR_NETWORK" }), false);

  // 1. Network failure / backend crash preserves localStorage token
  const storageNetwork = createMemoryStorage({ [TOKEN_STORAGE_KEY]: "jwt_valid_abc" });
  const resNet = await restoreAuthSession({
    apiBaseUrl: "https://localhost:5000",
    storage: storageNetwork,
    getFn: async () => {
      const err = new Error("connect ECONNREFUSED");
      err.code = "ERR_NETWORK";
      throw err;
    },
  });
  assert.equal(resNet.status, "connection_error");
  assert.equal(resNet.token, "jwt_valid_abc");
  assert.equal(storageNetwork.getItem(TOKEN_STORAGE_KEY), "jwt_valid_abc");

  // 2. Temporary HTTP 503 preserves localStorage token
  const res503 = await restoreAuthSession({
    apiBaseUrl: "https://localhost:5000",
    storage: storageNetwork,
    getFn: async () => {
      const err = new Error("Service Unavailable");
      err.response = { status: 503 };
      throw err;
    },
  });
  assert.equal(res503.status, "connection_error");
  assert.equal(storageNetwork.getItem(TOKEN_STORAGE_KEY), "jwt_valid_abc");

  // 3. Recovery on /api/auth/me success restores full authenticated user & session
  const resRecovered = await restoreAuthSession({
    apiBaseUrl: "https://localhost:5000",
    storage: storageNetwork,
    getFn: async () => ({
      data: {
        user: { id: "u1", displayTag: "@alex", name: "Alex" },
        session: { id: "sess1", messages: [] },
      },
    }),
  });
  assert.equal(resRecovered.status, "authenticated");
  assert.equal(resRecovered.user.id, "u1");
  assert.equal(storageNetwork.getItem(TOKEN_STORAGE_KEY), "jwt_valid_abc");

  // 4. Genuine 401/403/404 invalidation clears stored token cleanly; 429 & malformed 200 preserve token
  const res401 = await restoreAuthSession({
    apiBaseUrl: "https://localhost:5000",
    storage: storageNetwork,
    getFn: async () => {
      const err = new Error("Expired JWT");
      err.response = { status: 401 };
      throw err;
    },
  });
  assert.equal(res401.status, "unauthenticated");
  assert.equal(res401.token, null);
  assert.equal(storageNetwork.getItem(TOKEN_STORAGE_KEY), null);

  for (const statusCode of [403, 404]) {
    const s = createMemoryStorage({ [TOKEN_STORAGE_KEY]: "jwt_temp" });
    const r = await restoreAuthSession({
      apiBaseUrl: "https://localhost:5000",
      storage: s,
      getFn: async () => {
        const err = new Error(`HTTP ${statusCode}`);
        err.response = { status: statusCode };
        throw err;
      },
    });
    assert.equal(r.status, "unauthenticated");
    assert.equal(s.getItem(TOKEN_STORAGE_KEY), null);
  }

  for (const mockRes of [
    () => Promise.reject(Object.assign(new Error("Too Many Requests"), { response: { status: 429 } })),
    () => Promise.resolve({ data: {} }),
  ]) {
    const s = createMemoryStorage({ [TOKEN_STORAGE_KEY]: "jwt_keep" });
    const r = await restoreAuthSession({
      apiBaseUrl: "https://localhost:5000",
      storage: s,
      getFn: mockRes,
    });
    assert.equal(r.status, "connection_error");
    assert.equal(s.getItem(TOKEN_STORAGE_KEY), "jwt_keep");
  }
});

test("callStudioController handles Socket.IO disconnect/connect_error -> reconnect cleanly without duplicate listeners", () => {
  const socket = createMockSocket();
  const storage = createMemoryStorage();
  let latestState = null;

  const controller = createCallStudioController({
    apiBaseUrl: "https://localhost:5000",
    getAuthToken: () => "jwt_valid_abc",
    getCurrentUser: () => ({ id: "u_alex", displayTag: "@alex" }),
    socket,
    storage,
    fetchFn: async () => ({
      ok: true,
      json: async () => ({ device: { deviceId: "web_dev_1" } }),
    }),
    onStateChange: (s) => {
      latestState = s;
    },
  });

  // Connect initial
  socket.connected = true;
  socket.trigger("connect");
  assert.equal(latestState.socketConnected, true);

  // Incoming call, then temporary backend disconnect drops connection cleanly
  socket.trigger("call:incoming", {
    call: {
      id: "call_rec_1",
      callerType: "ai",
      callerId: null,
      calleeId: "u_alex",
      caller: { displayTag: "@callbuddy", name: "CallBuddy AI", type: "ai" },
      status: "ringing",
    },
  });
  assert.equal(latestState.callState, CALL_STATES.INCOMING);

  socket.connected = false;
  socket.trigger("disconnect");
  assert.equal(latestState.socketConnected, false);
  assert.equal(latestState.callState, CALL_STATES.ERROR);
  assert.match(latestState.callError, /Realtime connection lost/);

  socket.trigger("connect_error", new Error("ECONNREFUSED"));
  assert.equal(latestState.socketConnected, false);

  // Reconnect recovers clean state without duplicate listeners
  socket.connected = true;
  socket.trigger("connect");
  assert.equal(latestState.socketConnected, true);
  assert.equal(latestState.callState, CALL_STATES.IDLE);
  assert.equal(latestState.callError, "");
  assert.match(latestState.notice, /restored/i);
  assert.equal(socket.listenerCount("connect"), 1);
  assert.equal(socket.listenerCount("call:incoming"), 1);
  assert.equal(socket.listenerCount("connect_error"), 1);

  controller.destroy();
  assert.equal(socket.listenerCount("connect"), 0);
  assert.equal(socket.listenerCount("connect_error"), 0);
});
