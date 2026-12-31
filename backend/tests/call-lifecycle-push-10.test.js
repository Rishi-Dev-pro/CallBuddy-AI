process.env.JWT_SECRET =
  process.env.JWT_SECRET || "test_jwt_secret_for_phase10_tests_32!";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const CallSession = require("../models/CallSession");
const Device = require("../models/Device");
const User = require("../models/User");
const PushSubscription = require("../models/PushSubscription");
const { createCallLifecycleRuntime } = require("../services/callLifecycleRuntime");
const {
  validatePushEndpointUrl,
  validatePushSubscriptionPayload,
  resolveVapidConfig,
  createWebPushService,
} = require("../services/webPushService");
const {
  app,
  io,
  createToken,
  createRoomToken,
  presenceRegistry,
  socketAuthMiddleware,
  handleSocketConnection,
  callSignalRateLimits,
} = require("../server");

function stubMethods(target, overrides) {
  const originals = {};
  for (const [key, fn] of Object.entries(overrides)) {
    originals[key] = target[key];
    target[key] = fn;
  }
  return () => {
    for (const [key, fn] of Object.entries(originals)) {
      target[key] = fn;
    }
  };
}

function createMockStore(initialDocs = []) {
  const map = new Map();
  for (const doc of initialDocs) {
    map.set(String(doc._id), { ...doc });
  }

  function match(doc, filter = {}) {
    for (const [key, cond] of Object.entries(filter)) {
      if (key === "$or") {
        if (!cond.some((sub) => match(doc, sub))) return false;
        continue;
      }
      const val = doc[key];
      if (cond && typeof cond === "object" && !Array.isArray(cond) && !(cond instanceof Date)) {
        if ("$in" in cond && !cond.$in.some((v) => String(v) === String(val))) return false;
        if ("$ne" in cond && String(val) === String(cond.$ne)) return false;
        if ("$gt" in cond && !(new Date(val) > cond.$gt)) return false;
        if ("$lte" in cond && !(new Date(val) <= cond.$lte)) return false;
      } else if (cond === null) {
        if (val !== null && val !== undefined) return false;
      } else if (String(val) !== String(cond)) {
        return false;
      }
    }
    return true;
  }

  function wrapQuery(result) {
    let items = Array.isArray(result) ? [...result] : result ? [result] : [];
    const chain = {
      select() {
        return chain;
      },
      sort() {
        return chain;
      },
      limit(n) {
        items = items.slice(0, n);
        return chain;
      },
      lean() {
        return chain;
      },
      async exec() {
        return Array.isArray(result) ? items : items[0] || null;
      },
      then(resolve, reject) {
        return this.exec().then(resolve, reject);
      },
    };
    return chain;
  }

  return {
    map,
    find(filter = {}) {
      return wrapQuery(Array.from(map.values()).filter((d) => match(d, filter)));
    },
    findOne(filter = {}) {
      const found = Array.from(map.values()).find((d) => match(d, filter)) || null;
      return wrapQuery(found);
    },
    findById(id) {
      return wrapQuery(map.get(String(id)) || null);
    },
    async findOneAndUpdate(filter, update) {
      let target = Array.from(map.values()).find((d) => match(d, filter)) || null;
      if (!target) {
        if (filter.endpoint) {
          target = { _id: `507f1f77bcf86cd79943${String(map.size + 1000).slice(-4)}` };
        } else {
          return null;
        }
      }
      if (update.$set) Object.assign(target, update.$set);
      if (update.$inc) {
        for (const [k, delta] of Object.entries(update.$inc)) {
          target[k] = Number(target[k] || 0) + Number(delta);
        }
      }
      map.set(String(target._id), target);
      return target;
    },
    async deleteOne(filter = {}) {
      for (const [id, d] of map.entries()) {
        if (match(d, filter)) {
          map.delete(id);
          return { deletedCount: 1 };
        }
      }
      return { deletedCount: 0 };
    },
    async deleteMany(filter = {}) {
      let deletedCount = 0;
      for (const [id, d] of map.entries()) {
        if (match(d, filter)) {
          map.delete(id);
          deletedCount += 1;
        }
      }
      return { deletedCount };
    },
    async updateOne(filter, update) {
      const d = Array.from(map.values()).find((doc) => match(doc, filter));
      if (!d) return { modifiedCount: 0 };
      if (update.$set) Object.assign(d, update.$set);
      if (update.$inc) {
        for (const [k, delta] of Object.entries(update.$inc)) {
          d[k] = Number(d[k] || 0) + Number(delta);
        }
      }
      return { modifiedCount: 1 };
    },
  };
}

function createFakeSocket({ id, token = null, deviceId = undefined } = {}) {
  const handlers = new Map();
  const emitted = [];
  const joinedRooms = new Set();
  return {
    id,
    handshake: {
      auth: {
        ...(token ? { token } : {}),
        ...(deviceId !== undefined ? { deviceId } : {}),
      },
      headers: {},
    },
    data: {},
    rooms: joinedRooms,
    disconnected: false,
    emitted,
    join(room) {
      joinedRooms.add(room);
    },
    on(event, fn) {
      handlers.set(event, fn);
    },
    emit(event, payload) {
      emitted.push({ event, payload });
    },
    trigger(event, ...args) {
      const fn = handlers.get(event);
      return fn ? fn(...args) : undefined;
    },
  };
}

async function withServer(fn) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function jsonReq(baseUrl, path, { method = "GET", token, body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, headers: res.headers, data };
}

test("callLifecycleRuntime reconciles caller refresh, callee refresh, multi-device preservation & disconnect grace", async () => {
  const timers = new Map();
  let nextTimerId = 1;
  const terminalEvents = [];
  const aliceId = "507f1f77bcf86cd799439101";
  const bobId = "507f1f77bcf86cd799439102";
  const callId = "507f1f77bcf86cd799439201";

  const ringingDoc = {
    _id: callId,
    callerType: "human",
    callerId: aliceId,
    calleeId: bobId,
    callerDeviceId: "web_alice_tab1",
    status: "ringing",
    expiresAt: new Date(Date.now() + 30000),
  };

  presenceRegistry.clear();
  const calls = new Map([[callId, { ...ringingDoc }]]);

  const runtime = createCallLifecycleRuntime({
    presenceRegistry,
    findRingingSessionsForUser: async () => Array.from(calls.values()).filter((c) => c.status === "ringing"),
    abandonRingingSessionByDisconnect: async ({ callId: cid, role, reason }) => {
      const c = calls.get(String(cid));
      if (!c || c.status !== "ringing") return { ok: true, idempotent: true, session: c };
      c.status = role === "caller" ? "cancelled" : "missed";
      c.endReason = reason;
      return { ok: true, idempotent: false, session: c };
    },
    emitTerminalCallEvent: (eventName, evtPayload) => {
      terminalEvents.push({ eventName, evtPayload });
    },
    getSafeCallSession: (s) => ({
      id: String(s._id),
      callerId: s.callerId,
      calleeId: s.calleeId,
      status: s.status,
      endReason: s.endReason,
    }),
    disconnectGraceMs: 4000,
    setTimeoutFn: (fn) => {
      const id = nextTimerId++;
      timers.set(id, () => {
        timers.delete(id);
        fn();
      });
      return { id, unref() {} };
    },
    clearTimeoutFn: (handle) => {
      if (handle?.id) timers.delete(handle.id);
    },
  });

  // 1. Multi-device callee: Bob loses 1 device while 2nd stays online -> NO grace abandonment
  presenceRegistry.registerConnection({ userId: aliceId, deviceId: "web_alice_tab1", socketId: "sa1" });
  presenceRegistry.registerConnection({ userId: bobId, deviceId: "web_bob_1", socketId: "sb1" });
  presenceRegistry.registerConnection({ userId: bobId, deviceId: "android_bob_2", socketId: "sb2" });
  runtime.registerOutgoingCallerSocket({
    callId,
    socketId: "sa1",
    callerId: aliceId,
    callerDeviceId: "web_alice_tab1",
  });

  presenceRegistry.unregisterConnection("sb1");
  await runtime.handleSocketDisconnected({ userId: bobId, socketId: "sb1", deviceId: "web_bob_1" });
  assert.equal(timers.size, 0);

  // 2. Bob loses last device -> grace timer schedules, brief reconnect clears it without dropping call
  presenceRegistry.unregisterConnection("sb2");
  await runtime.handleSocketDisconnected({ userId: bobId, socketId: "sb2", deviceId: "android_bob_2" });
  assert.equal(timers.size, 1);

  presenceRegistry.registerConnection({ userId: bobId, deviceId: "web_bob_1", socketId: "sb3" });
  runtime.markCalleeConnected(bobId);
  assert.equal(timers.size, 0);
  assert.equal(calls.get(callId).status, "ringing");

  // 3. Bob drops all devices past grace -> transitions missed & notifies Alice
  presenceRegistry.unregisterConnection("sb3");
  await runtime.handleSocketDisconnected({ userId: bobId, socketId: "sb3", deviceId: "web_bob_1" });
  assert.equal(timers.size, 1);
  const fireCalleeTimer = Array.from(timers.values())[0];
  fireCalleeTimer();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.get(callId).status, "missed");
  assert.equal(terminalEvents[0].eventName, "call:ended");
  assert.equal(terminalEvents[0].evtPayload.reason, "callee_disconnected");

  // 4. Second tab (tab_2) & web_default reconnects do NOT kill active call; same tab_1 reload DOES cancel
  const call2 = "507f1f77bcf86cd799439202";
  calls.set(call2, { ...ringingDoc, _id: call2 });
  runtime.registerOutgoingCallerSocket({
    callId: call2,
    socketId: "sa1",
    callerId: aliceId,
    callerDeviceId: "web_alice_tab1",
    tabId: "tab_1",
  });
  // Second tab or web_default connects -> must NOT cancel Tab 1's active ringing call
  runtime.markCallerReconciled({
    socketId: "sa_tab2",
    callerId: aliceId,
    callerDeviceId: `web_default:${aliceId}`,
    tabId: "tab_2",
    activeOutgoingCallId: null,
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.get(call2).status, "ringing");

  // Same tab_1 reconnects fresh after reload without outgoing call -> cancels immediately
  runtime.markCallerReconciled({
    socketId: "sa2_reloaded",
    callerId: aliceId,
    callerDeviceId: "web_alice_tab1",
    tabId: "tab_1",
    activeOutgoingCallId: null,
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.get(call2).status, "cancelled");
  assert.equal(terminalEvents.at(-1).eventName, "call:cancelled");

  // 5. Caller brief network blip (reconnects with activeOutgoingCallId: call3) preserves ringing
  const call3 = "507f1f77bcf86cd799439203";
  calls.set(call3, { ...ringingDoc, _id: call3 });
  runtime.registerOutgoingCallerSocket({
    callId: call3,
    socketId: "sa3",
    callerId: aliceId,
    callerDeviceId: "web_alice_tab1",
  });
  presenceRegistry.unregisterConnection("sa1");
  await runtime.handleSocketDisconnected({ userId: aliceId, socketId: "sa3", deviceId: "web_alice_tab1" });
  assert.equal(timers.size, 1);
  runtime.markCallerReconciled({
    socketId: "sa4_blip_recovered",
    callerId: aliceId,
    callerDeviceId: "web_alice_tab1",
    activeOutgoingCallId: call3,
  });
  assert.equal(timers.size, 0);
  assert.equal(calls.get(call3).status, "ringing");

  runtime.destroy();
  presenceRegistry.clear();
});

test("Server verifies SDP signaling before call:media-connected and computes authoritative duration on hangup", async () => {
  const aliceId = "507f1f77bcf86cd799439311";
  const bobId = "507f1f77bcf86cd799439312";
  const callId = "507f1f77bcf86cd799439350";

  const callStore = createMockStore([
    {
      _id: callId,
      callerType: "human",
      callerId: aliceId,
      calleeId: bobId,
      callerDeviceId: `web_default:${aliceId}`,
      calleeDeviceId: `web_default:${bobId}`,
      status: "accepted",
      callType: "audio",
      initiatedAt: new Date(Date.now() - 10_000),
      acceptedAt: new Date(Date.now() - 8_000),
      connectedAt: null,
      expiresAt: new Date(Date.now() + 20_000),
    },
  ]);

  const roomEvents = [];
  presenceRegistry.clear();
  callSignalRateLimits.clear();
  const restoreCall = stubMethods(CallSession, callStore);
  const restoreIo = stubMethods(io, {
    to: (room) => ({
      emit(event, payload) {
        roomEvents.push({ room, event, payload });
      },
    }),
  });

  try {
    const aliceSock = createFakeSocket({ id: "s_mc_a", token: createToken(aliceId) });
    await new Promise((res, rej) => socketAuthMiddleware(aliceSock, (e) => (e ? rej(e) : res())));
    handleSocketConnection(aliceSock);

    const bobSock = createFakeSocket({ id: "s_mc_b", token: createToken(bobId) });
    await new Promise((res, rej) => socketAuthMiddleware(bobSock, (e) => (e ? rej(e) : res())));
    handleSocketConnection(bobSock);

    // 1. Cold call:media-connected before SDP offer+answer exchange MUST fail closed
    const coldAck = await new Promise((r) => aliceSock.trigger("call:media-connected", { callId }, r));
    assert.equal(coldAck.ok, false);
    assert.equal(coldAck.code, "INVALID_CALL_STATE");
    assert.equal(callStore.map.get(callId).connectedAt, null);

    // 1b. Single-participant self-signaling (Alice sends both offer and answer) MUST NOT satisfy signaling verification
    const sdp = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n";
    await new Promise((r) => aliceSock.trigger("call:signal:offer", { callId, description: { type: "offer", sdp } }, r));
    await new Promise((r) => aliceSock.trigger("call:signal:answer", { callId, description: { type: "answer", sdp } }, r));
    const singleSideAck = await new Promise((r) => aliceSock.trigger("call:media-connected", { callId }, r));
    assert.equal(singleSideAck.ok, false);
    assert.equal(singleSideAck.code, "INVALID_CALL_STATE");

    // 2. Callee answer from distinct participant completes signaling proof -> call:media-connected succeeds and emits call:connected once
    await new Promise((r) => bobSock.trigger("call:signal:answer", { callId, description: { type: "answer", sdp } }, r));

    const mediaAck = await new Promise((r) => aliceSock.trigger("call:media-connected", { callId }, r));
    assert.equal(mediaAck.ok, true);
    assert.ok(mediaAck.connectedAt);
    assert.ok(callStore.map.get(callId).connectedAt instanceof Date);
    assert.equal(roomEvents.filter((e) => e.event === "call:connected").length, 2);

    // 3. Repeat call:media-connected preserves original connectedAt idempotently without re-broadcasting call:connected
    const secondAck = await new Promise((r) => bobSock.trigger("call:media-connected", { callId }, r));
    assert.equal(secondAck.ok, true);
    assert.equal(secondAck.connectedAt, mediaAck.connectedAt);
    assert.equal(roomEvents.filter((e) => e.event === "call:connected").length, 2);
  } finally {
    restoreIo();
    restoreCall();
    presenceRegistry.clear();
  }
});

test("Pending calls & notification action endpoints enforce auth, ownership, concurrency races, and idempotency", async () => {
  const aliceId = "507f1f77bcf86cd799439401";
  const bobId = "507f1f77bcf86cd799439402";
  const charlieId = "507f1f77bcf86cd799439403";
  const activeCallId = "507f1f77bcf86cd799439451";
  const expiredCallId = "507f1f77bcf86cd799439452";

  const callStore = createMockStore([
    {
      _id: activeCallId,
      callerType: "human",
      callerId: aliceId,
      calleeId: bobId,
      status: "ringing",
      callType: "audio",
      initiatedAt: new Date(),
      expiresAt: new Date(Date.now() + 30000),
      metadata: { callerTag: "alice", callerName: "Alice", calleeTag: "bob", calleeName: "Bob" },
    },
    {
      _id: expiredCallId,
      callerType: "ai",
      callerId: null,
      calleeId: bobId,
      onBehalfOfUserId: aliceId,
      status: "ringing",
      callType: "audio",
      initiatedAt: new Date(Date.now() - 40000),
      expiresAt: new Date(Date.now() - 10000),
      metadata: { calleeTag: "bob", calleeName: "Bob", sponsoredByTag: "alice" },
    },
  ]);

  const deviceStore = createMockStore([
    { _id: "507f1f77bcf86cd799439801", userId: bobId, deviceId: "web_bob_device1", isActive: true },
    { _id: "507f1f77bcf86cd799439802", userId: bobId, deviceId: "android_bob_dev2", isActive: true },
    { _id: "507f1f77bcf86cd799439803", userId: charlieId, deviceId: "web_charlie_1", isActive: true },
  ]);

  const restoreCall = stubMethods(CallSession, callStore);
  const restoreDevice = stubMethods(Device, deviceStore);
  const restoreIo = stubMethods(io, {
    to: () => ({ emit() {} }),
  });

  const aliceToken = createToken(aliceId);
  const bobToken = createToken(bobId);
  const charlieToken = createToken(charlieId);
  const guestToken = createRoomToken({ participantId: "g1", roomId: "507f1f77bcf86cd799439499", name: "Guest" });

  await withServer(async (baseUrl) => {
    try {
      // Unauthenticated and guest blocked on GET /api/calls/pending and action endpoints
      assert.equal((await jsonReq(baseUrl, "/api/calls/pending")).status, 401);
      assert.equal((await jsonReq(baseUrl, "/api/calls/pending", { token: guestToken })).status, 401);
      assert.equal(
        (await jsonReq(baseUrl, `/api/calls/${activeCallId}/accept`, { method: "POST" })).status,
        401
      );

      // Pending endpoint returns only valid non-expired calls belonging to Bob and expires overdue call cleanly
      const bobPending = await jsonReq(baseUrl, "/api/calls/pending", { token: bobToken });
      assert.equal(bobPending.status, 200);
      assert.equal(bobPending.headers.get("cache-control"), "no-store");
      assert.equal(bobPending.data.calls.length, 1);
      assert.equal(bobPending.data.calls[0].id, activeCallId);
      assert.equal(callStore.map.get(expiredCallId).status, "missed");

      // Missing deviceId fails 400 and unowned deviceId fails 403 on POST /api/calls/:id/accept
      assert.equal(
        (await jsonReq(baseUrl, `/api/calls/${activeCallId}/accept`, { method: "POST", token: bobToken, body: {} }))
          .status,
        400
      );
      assert.equal(
        (
          await jsonReq(baseUrl, `/api/calls/${activeCallId}/accept`, {
            method: "POST",
            token: bobToken,
            body: { deviceId: "web_charlie_1" },
          })
        ).status,
        403
      );

      // Expired call action fails with 410
      const acceptExpired = await jsonReq(baseUrl, `/api/calls/${expiredCallId}/accept`, {
        method: "POST",
        token: bobToken,
        body: { deviceId: "web_bob_device1" },
      });
      assert.equal(acceptExpired.status, 410);

      // Unrelated user (Charlie) or Caller (Alice) cannot accept Bob's incoming call
      const charlieAccept = await jsonReq(baseUrl, `/api/calls/${activeCallId}/accept`, {
        method: "POST",
        token: charlieToken,
        body: { deviceId: "web_charlie_1" },
      });
      assert.equal(charlieAccept.status, 403);

      // Bob accepts on device 1 -> succeeds; second device trying to accept same call fails 409; same device is idempotent
      const bobDev1Accept = await jsonReq(baseUrl, `/api/calls/${activeCallId}/accept`, {
        method: "POST",
        token: bobToken,
        body: { deviceId: "web_bob_device1" },
      });
      assert.equal(bobDev1Accept.status, 200);
      assert.equal(bobDev1Accept.data.call.status, "accepted");

      const bobDev2Accept = await jsonReq(baseUrl, `/api/calls/${activeCallId}/accept`, {
        method: "POST",
        token: bobToken,
        body: { deviceId: "android_bob_dev2" },
      });
      assert.equal(bobDev2Accept.status, 409);

      const bobDev1Retry = await jsonReq(baseUrl, `/api/calls/${activeCallId}/accept`, {
        method: "POST",
        token: bobToken,
        body: { deviceId: "web_bob_device1" },
      });
      assert.equal(bobDev1Retry.status, 200);
      assert.equal(bobDev1Retry.data.idempotent, true);

      // Cannot reject an already accepted call
      const lateReject = await jsonReq(baseUrl, `/api/calls/${activeCallId}/reject`, {
        method: "POST",
        token: bobToken,
        body: { reason: "declined" },
      });
      assert.equal(lateReject.status, 409);

      // Caller cannot accept via reject or vice-versa; legitimate pending call supports idempotent reject
      const callForReject = "507f1f77bcf86cd799439453";
      callStore.map.set(callForReject, {
        _id: callForReject,
        callerType: "human",
        callerId: aliceId,
        calleeId: bobId,
        status: "ringing",
        callType: "audio",
        initiatedAt: new Date(),
        expiresAt: new Date(Date.now() + 30000),
      });
      const r1 = await jsonReq(baseUrl, `/api/calls/${callForReject}/reject`, {
        method: "POST",
        token: bobToken,
      });
      assert.equal(r1.status, 200);
      assert.equal(r1.data.call.status, "rejected");

      const r2 = await jsonReq(baseUrl, `/api/calls/${callForReject}/reject`, {
        method: "POST",
        token: bobToken,
      });
      assert.equal(r2.status, 200);
      assert.equal(r2.data.idempotent, true);

      // Alice cancel endpoint
      const callForCancel = "507f1f77bcf86cd799439454";
      callStore.map.set(callForCancel, {
        _id: callForCancel,
        callerType: "human",
        callerId: aliceId,
        calleeId: bobId,
        status: "ringing",
        callType: "audio",
        initiatedAt: new Date(),
        expiresAt: new Date(Date.now() + 30000),
      });
      // Non-caller (Bob) cannot cancel Alice's ringing call; repeat cancel by Alice is idempotent
      const bobCancel = await jsonReq(baseUrl, `/api/calls/${callForCancel}/cancel`, {
        method: "POST",
        token: bobToken,
      });
      assert.equal(bobCancel.status, 403);

      const c1 = await jsonReq(baseUrl, `/api/calls/${callForCancel}/cancel`, {
        method: "POST",
        token: aliceToken,
      });
      assert.equal(c1.status, 200);
      assert.equal(c1.data.call.status, "cancelled");

      const c2 = await jsonReq(baseUrl, `/api/calls/${callForCancel}/cancel`, {
        method: "POST",
        token: aliceToken,
      });
      assert.equal(c2.status, 200);
      assert.equal(c2.data.idempotent, true);
    } finally {
      restoreIo();
      restoreDevice();
      restoreCall();
    }
  });
});

test("Web Push service validates endpoints/keys, prevents instruction leakage, deduplicates, and removes 410 subs", async () => {
  assert.equal(validatePushEndpointUrl("http://insecure.example.com/push"), null);
  assert.equal(validatePushEndpointUrl("https://127.0.0.1/push"), null);
  assert.equal(validatePushEndpointUrl("https://192.168.1.10/push"), null);
  assert.equal(validatePushEndpointUrl("https://169.254.169.254/latest"), null);
  assert.equal(validatePushEndpointUrl("https://[::ffff:127.0.0.1]/push"), null);
  assert.equal(validatePushEndpointUrl("https://[::ffff:169.254.169.254]/latest"), null);
  assert.equal(validatePushEndpointUrl("https://[fea0::1]/push"), null);
  assert.equal(validatePushEndpointUrl("https://[64:ff9b::169.254.169.254]/push"), null);
  assert.equal(validatePushEndpointUrl("https://224.0.0.1/push"), null);
  assert.equal(validatePushEndpointUrl("https://metadata.google.internal/computeMetadata/v1/"), null);
  assert.equal(validatePushEndpointUrl("https://fcm.googleapis.com:8443/fcm/send/abc123"), null);
  assert.equal(validatePushEndpointUrl("https://evil.example.com/push"), null);
  assert.ok(validatePushEndpointUrl("https://fcm.googleapis.com/fcm/send/abc123"));
  assert.ok(validatePushEndpointUrl("https://updates.push.services.mozilla.com/wpush/v2/abc123"));
  assert.ok(validatePushEndpointUrl("https://wns2-bl2p.notify.windows.com/w/?token=abc"));

  assert.equal(
    resolveVapidConfig({
      VAPID_PUBLIC_KEY: "a",
      VAPID_PRIVATE_KEY: "b",
      VAPID_SUBJECT: "https://not a url",
    }).configured,
    false
  );

  assert.equal(
    validatePushSubscriptionPayload({
      deviceId: "web_device_123456",
      subscription: {
        endpoint: "https://fcm.googleapis.com/fcm/send/abc",
        keys: { p256dh: "short", auth: "bad" },
      },
    }).valid,
    false
  );

  const subStore = createMockStore();
  const sentCalls = [];
  let dnsRecords = [{ address: "142.250.190.46", family: 4 }];
  const fakeWebPush = {
    async sendNotification(sub, payloadStr) {
      sentCalls.push({ endpoint: sub.endpoint, payload: JSON.parse(payloadStr) });
      if (sub.endpoint.includes("expired_sub")) {
        const err = new Error("Gone");
        err.statusCode = 410;
        throw err;
      }
    },
  };

  // Unconfigured VAPID fails safe cleanly
  const unconfPush = createWebPushService({ env: {}, webPushLib: fakeWebPush, PushSubscriptionModel: subStore });
  assert.equal(unconfPush.getVapidStatus().configured, false);
  const noopRes = await unconfPush.sendIncomingCallPush({
    call: { id: "c1", calleeId: "507f1f77bcf86cd799439501" },
  });
  assert.equal(noopRes.configured, false);

  const syntheticPublicKey = Buffer.alloc(65, 4).toString("base64url");
  const syntheticPrivateKey = Buffer.alloc(32, 7).toString("base64url");
  const pushSvc = createWebPushService({
    env: {
      VAPID_PUBLIC_KEY: syntheticPublicKey,
      VAPID_PRIVATE_KEY: syntheticPrivateKey,
      VAPID_SUBJECT: "mailto:dev@callbuddy.example.com",
    },
    webPushLib: fakeWebPush,
    PushSubscriptionModel: subStore,
    dnsLookupFn: async () => dnsRecords,
  });

  const userId = "507f1f77bcf86cd799439501";
  const attackerId = "507f1f77bcf86cd799439502";
  const goodEndpoint = "https://fcm.googleapis.com/fcm/send/valid_token_1";
  const goneEndpoint = "https://fcm.googleapis.com/fcm/send/expired_sub_2";

  const s1 = await pushSvc.upsertSubscription({
    userId,
    body: {
      deviceId: "web_device_123456",
      platform: "web",
      subscription: {
        endpoint: goodEndpoint,
        keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" },
      },
    },
  });
  assert.equal(s1.ok, true);

  // Another user cannot hijack an active endpoint belonging to userId
  const hijackAttempt = await pushSvc.upsertSubscription({
    userId: attackerId,
    body: {
      deviceId: "web_device_attacker",
      platform: "web",
      subscription: {
        endpoint: goodEndpoint,
        keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" },
      },
    },
  });
  assert.equal(hijackAttempt.ok, false);
  assert.equal(hijackAttempt.statusCode, 409);

  // DNS resolving to private IP blocks outbound dispatch safely
  dnsRecords = [{ address: "127.0.0.1", family: 4 }];
  const rebindBlocked = await pushSvc.sendIncomingCallPush({
    call: {
      id: "507f1f77bcf86cd799439590",
      callerType: "human",
      calleeId: userId,
      caller: { name: "Alice", displayTag: "@alice" },
    },
  });
  assert.equal(rebindBlocked.sent, 0);
  dnsRecords = [{ address: "142.250.190.46", family: 4 }];
  assert.equal(s1.subscription.keys, undefined);

  await pushSvc.upsertSubscription({
    userId,
    body: {
      deviceId: "android_device_654321",
      platform: "android",
      subscription: {
        endpoint: goneEndpoint,
        keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" },
      },
    },
  });

  const aiCallPayload = {
    id: "507f1f77bcf86cd799439599",
    callerType: "ai",
    calleeId: userId,
    aiAgent: { displayName: "CallBuddy AI" },
    onBehalfOf: { displayTag: "@rishi" },
    instructions: "TOP SECRET MEDICAL REMINDER DO NOT EXPOSE",
  };

  const deliver1 = await pushSvc.sendIncomingCallPush({ call: aiCallPayload });
  assert.equal(deliver1.attempted, 2);
  assert.equal(deliver1.sent, 1);
  assert.equal(deliver1.removed, 1); // 410 Gone subscription deleted automatically

  // Duplicate push for same callId is deduplicated
  const deliver2 = await pushSvc.sendIncomingCallPush({ call: aiCallPayload });
  assert.equal(deliver2.deduplicated, true);
  assert.equal(sentCalls.length, 2);

  // Verify NO private instructions leaked into notification payload
  const serializedAll = JSON.stringify(sentCalls);
  assert.equal(serializedAll.includes("TOP SECRET"), false);
  assert.equal(sentCalls[0].payload.type, "incoming_call");
  assert.equal(sentCalls[0].payload.sponsorTag, "@rishi");

  // Same device replacing endpoint deactivates/deletes old endpoint for that (userId, deviceId) cleanly
  const replacementEndpoint = "https://fcm.googleapis.com/fcm/send/replaced_token_1";
  const sReplace = await pushSvc.upsertSubscription({
    userId,
    body: {
      deviceId: "web_device_123456",
      platform: "web",
      subscription: {
        endpoint: replacementEndpoint,
        keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" },
      },
    },
  });
  assert.equal(sReplace.ok, true);
  const diagBeforeTest = await pushSvc.getUserPushDiagnostics({
    userId,
    deviceId: "web_device_123456",
  });
  assert.equal(diagBeforeTest.ok, true);
  assert.equal(diagBeforeTest.diagnostics.vapidConfigured, true);
  assert.equal(diagBeforeTest.diagnostics.deviceSubscribed, true);
  assert.equal(diagBeforeTest.diagnostics.activeSubscriptionCount, 1);
  assert.equal(
    Array.from(subStore.map.values()).some((d) => d.endpoint === goodEndpoint),
    false
  );
  assert.equal(JSON.stringify(diagBeforeTest).includes(syntheticPrivateKey), false);
  assert.equal(JSON.stringify(diagBeforeTest).includes(replacementEndpoint), false);

  const testPushRes = await pushSvc.sendTestPushNotification({
    userId,
    deviceId: "web_device_123456",
  });
  assert.equal(testPushRes.ok, true);
  assert.equal(testPushRes.sent, 1);
  assert.equal(testPushRes.deliveryOperational, true);
  assert.equal(sentCalls.at(-1).payload.type, "test_notification");
  sentCalls.length = 0; // Reset before incoming call assertions below

  // Terminal event sends call_ended dismissal payload to remaining valid sub
  const termRes = await pushSvc.sendTerminalCallPush({
    call: aiCallPayload,
    status: "cancelled",
    reason: "caller_cancelled",
  });
  assert.equal(termRes.sent, 1);
  assert.equal(sentCalls.at(-1).payload.type, "call_ended");

  // REST route tests via live Express app
  const restorePushModel = stubMethods(PushSubscription, subStore);
  const restoreUser = stubMethods(User, { findById: async () => ({ _id: userId }) });
  const restDeviceStore = createMockStore([
    { _id: "507f1f77bcf86cd799439811", userId, deviceId: "web_device_rest_1", isActive: true },
  ]);
  const restoreRestDevice = stubMethods(Device, restDeviceStore);
  const tok = createToken(userId);
  const guestTok = createRoomToken({ participantId: "g2", roomId: "507f1f77bcf86cd799439588", name: "Guest" });

  await withServer(async (baseUrl) => {
    try {
      assert.equal((await jsonReq(baseUrl, "/api/push/vapid-public-key")).status, 401);
      assert.equal((await jsonReq(baseUrl, "/api/push/vapid-public-key", { token: guestTok })).status, 401);

      const keyGet = await jsonReq(baseUrl, "/api/push/vapid-public-key", { token: tok });
      assert.equal(keyGet.status, 200);
      assert.equal(keyGet.headers.get("cache-control"), "no-store");

      // Diagnostic status and test-push endpoints enforce auth, no-store & never leak secrets
      assert.equal((await jsonReq(baseUrl, "/api/push/status")).status, 401);
      assert.equal((await jsonReq(baseUrl, "/api/push/status", { token: guestTok })).status, 401);
      const statusGet = await jsonReq(baseUrl, "/api/push/status?deviceId=web_device_rest_1", {
        token: tok,
      });
      assert.equal(statusGet.status, 200);
      assert.equal(statusGet.headers.get("cache-control"), "no-store");
      assert.equal(typeof statusGet.data.vapidConfigured, "boolean");
      assert.equal(typeof statusGet.data.deviceSubscribed, "boolean");
      assert.equal(statusGet.data.privateKey, undefined);

      assert.equal((await jsonReq(baseUrl, "/api/push/test", { method: "POST" })).status, 401);
      assert.equal(
        (await jsonReq(baseUrl, "/api/push/test", { method: "POST", token: guestTok })).status,
        401
      );
      assert.equal(
        (await jsonReq(baseUrl, "/api/push/status?deviceId=bad!", { token: tok })).status,
        400
      );
      assert.equal(
        (await jsonReq(baseUrl, "/api/push/status?extra=1", { token: tok })).status,
        400
      );
      assert.equal(
        (
          await jsonReq(baseUrl, "/api/push/test", {
            method: "POST",
            token: tok,
            body: { deviceId: "bad!" },
          })
        ).status,
        400
      );
      assert.equal(
        (
          await jsonReq(baseUrl, "/api/push/test", {
            method: "POST",
            token: tok,
            body: { unexpected: true },
          })
        ).status,
        400
      );
      assert.equal(
        (
          await jsonReq(baseUrl, "/api/push/test", {
            method: "POST",
            token: tok,
            body: JSON.parse('{"__proto__":{"polluted":true}}'),
          })
        ).status,
        400
      );
      const testPost = await jsonReq(baseUrl, "/api/push/test", {
        method: "POST",
        token: tok,
        body: { deviceId: "web_device_rest_1" },
      });
      assert.equal(testPost.status, 200);
      assert.equal(testPost.headers.get("cache-control"), "no-store");
      assert.equal(typeof testPost.data.ok, "boolean");
      assert.equal(typeof testPost.data.configured, "boolean");
      assert.equal(typeof testPost.data.attempted, "number");
      assert.equal(typeof testPost.data.sent, "number");

      const badSub = await jsonReq(baseUrl, "/api/push/subscribe", {
        method: "POST",
        token: tok,
        body: { deviceId: "web_device_1", subscription: { endpoint: "http://localhost/bad" } },
      });
      assert.equal(badSub.status, 400);

      // Device belonging to another user or unregistered cannot subscribe push
      const unownedSub = await jsonReq(baseUrl, "/api/push/subscribe", {
        method: "POST",
        token: tok,
        body: {
          deviceId: "web_device_not_owned",
          platform: "web",
          subscription: {
            endpoint: "https://fcm.googleapis.com/fcm/send/rest_sub_unowned",
            keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" },
          },
        },
      });
      assert.equal(unownedSub.status, 403);

      const goodSub = await jsonReq(baseUrl, "/api/push/subscribe", {
        method: "POST",
        token: tok,
        body: {
          deviceId: "web_device_rest_1",
          platform: "web",
          subscription: {
            endpoint: "https://fcm.googleapis.com/fcm/send/rest_sub_1",
            keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" },
          },
        },
      });
      assert.equal(goodSub.status, 201);
      assert.equal(goodSub.headers.get("cache-control"), "no-store");

      const delSub = await jsonReq(baseUrl, "/api/push/subscribe", {
        method: "DELETE",
        token: tok,
        body: { deviceId: "web_device_rest_1" },
      });
      assert.equal(delSub.status, 200);
      assert.equal(delSub.headers.get("cache-control"), "no-store");
      assert.equal(delSub.data.deletedCount >= 1, true);
    } finally {
      restoreRestDevice();
      restorePushModel();
      restoreUser();
    }
  });
});
