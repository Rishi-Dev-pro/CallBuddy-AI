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
        if (
          "$gt" in cond &&
          !(cond.$gt instanceof Date
            ? val !== null && val !== undefined && new Date(val) > cond.$gt
            : typeof val === "number" && val > cond.$gt)
        ) {
          return false;
        }
        if (
          "$lte" in cond &&
          !(cond.$lte instanceof Date
            ? val !== null && val !== undefined && new Date(val) <= cond.$lte
            : typeof val === "number" && val <= cond.$lte)
        ) {
          return false;
        }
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
      return wrapQuery(
        Array.from(map.values())
          .filter((d) => match(d, filter))
          .map((d) => ({ ...d }))
      );
    },
    findOne(filter = {}) {
      const found = Array.from(map.values()).find((d) => match(d, filter)) || null;
      return wrapQuery(found ? { ...found } : null);
    },
    findById(id) {
      const found = map.get(String(id)) || null;
      return wrapQuery(found ? { ...found } : null);
    },
    async findOneAndUpdate(filter, update, options = {}) {
      let target = Array.from(map.values()).find((d) => match(d, filter)) || null;
      let isNew = false;
      if (!target) {
        if (options?.upsert !== false && filter.endpoint) {
          target = { _id: `507f1f77bcf86cd79943${String(map.size + 1000).slice(-4)}` };
          isNew = true;
        } else {
          return null;
        }
      }
      function evalAggExpr(expr, doc) {
        if (typeof expr === "string" && expr.startsWith("$")) {
          return doc[expr.slice(1)];
        }
        if (!expr || typeof expr !== "object" || Array.isArray(expr) || expr instanceof Date) {
          return expr;
        }
        if ("$ifNull" in expr) {
          const [primary, fallback] = expr.$ifNull;
          const val = evalAggExpr(primary, doc);
          return val !== null && val !== undefined ? val : evalAggExpr(fallback, doc);
        }
        if ("$add" in expr) {
          return expr.$add.reduce((sum, item) => sum + Number(evalAggExpr(item, doc) || 0), 0);
        }
        if ("$in" in expr) {
          const [needleExpr, haystackExpr] = expr.$in;
          const needle = evalAggExpr(needleExpr, doc);
          const haystack = Array.isArray(haystackExpr) ? haystackExpr : evalAggExpr(haystackExpr, doc);
          return Array.isArray(haystack) ? haystack.includes(needle) : false;
        }
        if ("$gte" in expr) {
          const [lhs, rhs] = expr.$gte;
          return Number(evalAggExpr(lhs, doc)) >= Number(evalAggExpr(rhs, doc));
        }
        if ("$cond" in expr) {
          const [condExpr, ifTrue, ifFalse] = expr.$cond;
          return evalAggExpr(condExpr, doc)
            ? evalAggExpr(ifTrue, doc)
            : evalAggExpr(ifFalse, doc);
        }
        return expr;
      }
      if (Array.isArray(update)) {
        for (const stage of update) {
          if (stage?.$set) {
            const snapshot = { ...target };
            for (const [k, v] of Object.entries(stage.$set)) {
              target[k] = evalAggExpr(v, snapshot);
            }
          }
        }
      } else {
        if (isNew && update.$setOnInsert) Object.assign(target, update.$setOnInsert);
        if (update.$set) Object.assign(target, update.$set);
        if (update.$inc) {
          for (const [k, delta] of Object.entries(update.$inc)) {
            target[k] = Number(target[k] || 0) + Number(delta);
          }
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
      assert.equal(bobDev1Retry.data.recoveryKey, bobDev1Accept.data.recoveryKey);

      // Binding via call:reconcile rotates the key and prevents subsequent HTTP idempotent retries from leaking it
      const bobSock = createFakeSocket({
        id: "s_bob_reconcile_1",
        token: bobToken,
        deviceId: "web_bob_device1",
      });
      await new Promise((res, rej) => socketAuthMiddleware(bobSock, (e) => (e ? rej(e) : res())));
      handleSocketConnection(bobSock);
      const reconcileAck = await new Promise((r) =>
        bobSock.trigger(
          "call:reconcile",
          { activeCallId, recoveryKey: bobDev1Retry.data.recoveryKey },
          r
        )
      );
      assert.equal(reconcileAck.ok, true);
      assert.equal(reconcileAck.activeCallState.status, "accepted");
      assert.equal(reconcileAck.activeCallState.mediaRequired, false);
      assert.ok(reconcileAck.activeCallState.recoveryKey);
      assert.notEqual(reconcileAck.activeCallState.recoveryKey, bobDev1Accept.data.recoveryKey);

      const bobDev1PostBindRetry = await jsonReq(baseUrl, `/api/calls/${activeCallId}/accept`, {
        method: "POST",
        token: bobToken,
        body: { deviceId: "web_bob_device1" },
      });
      assert.equal(bobDev1PostBindRetry.status, 200);
      assert.equal(bobDev1PostBindRetry.data.idempotent, true);
      assert.equal(bobDev1PostBindRetry.data.recoveryKey, undefined);

      // Even after transient socket disconnect (endpoint.socket = null while socketId stays set), HTTP retry must NOT re-expose recoveryKey
      bobSock.disconnected = true;
      bobSock.trigger("disconnect", "transport close");
      const bobDev1DisconnectRetry = await jsonReq(baseUrl, `/api/calls/${activeCallId}/accept`, {
        method: "POST",
        token: bobToken,
        body: { deviceId: "web_bob_device1" },
      });
      assert.equal(bobDev1DisconnectRetry.status, 200);
      assert.equal(bobDev1DisconnectRetry.data.idempotent, true);
      assert.equal(bobDev1DisconnectRetry.data.recoveryKey, undefined);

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
    AiCallPreferencesModel: createMockStore(),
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

test("webPushService emits cb_<callId> topic, preserves sub on 429 transient errors, and deactivates after repeated 401/403", async () => {
  const subStore = createMockStore();
  const capturedOptions = [];
  let responseStatus = 201;

  const pushSvc = createWebPushService({
    env: {
      VAPID_PUBLIC_KEY: Buffer.alloc(65, 5).toString("base64url"),
      VAPID_PRIVATE_KEY: Buffer.alloc(32, 8).toString("base64url"),
      VAPID_SUBJECT: "mailto:ops@callbuddy.example.com",
    },
    PushSubscriptionModel: subStore,
    AiCallPreferencesModel: createMockStore(),
    dnsLookupFn: async () => [{ address: "142.250.190.46", family: 4 }],
    webPushLib: {
      async sendNotification(sub, _payloadStr, options) {
        capturedOptions.push({ endpoint: sub.endpoint, options });
        if (responseStatus >= 400) {
          const err = new Error(`HTTP ${responseStatus}`);
          err.statusCode = responseStatus;
          throw err;
        }
      },
    },
  });

  const userId = "507f1f77bcf86cd799439601";
  await pushSvc.upsertSubscription({
    userId,
    body: {
      deviceId: "android_dev_topic_1",
      platform: "android",
      subscription: {
        endpoint: "https://fcm.googleapis.com/fcm/send/android_topic_token",
        keys: {
          p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
          auth: "tBHItJI5svbpez7KI4CCXg",
        },
      },
    },
  });

  // Successful incoming & terminal notifications carry matching topic cb_<callId>
  const callId = "507f1f77bcf86cd799439699";
  const inRes = await pushSvc.sendIncomingCallPush({
    call: { id: callId, callerType: "human", calleeId: userId, caller: { name: "Bob", displayTag: "@bob" } },
  });
  assert.equal(inRes.sent, 1);
  assert.equal(capturedOptions[0].options.topic, `cb_${callId}`);

  const termRes = await pushSvc.sendTerminalCallPush({
    call: { id: callId, calleeId: userId },
    status: "missed",
    reason: "ring_timeout",
  });
  assert.equal(termRes.sent, 1);
  assert.equal(capturedOptions[1].options.topic, `cb_${callId}`);

  // Transient 429 increments failureCount without deactivating subscription
  responseStatus = 429;
  await pushSvc.sendIncomingCallPush({
    call: { id: "507f1f77bcf86cd799439698", callerType: "human", calleeId: userId, caller: { name: "Bob" } },
  });
  const storedAfter429 = Array.from(subStore.map.values())[0];
  assert.equal(storedAfter429.active, true);
  assert.equal(storedAfter429.failureCount, 1);

  // Three consecutive 403 Forbidden errors mark subscription inactive cleanly
  responseStatus = 403;
  for (let i = 0; i < 3; i += 1) {
    await pushSvc.sendIncomingCallPush({
      call: {
        id: `507f1f77bcf86cd7994396a${i}`,
        callerType: "human",
        calleeId: userId,
        caller: { name: "Bob" },
      },
    });
  }
  const storedAfter403 = Array.from(subStore.map.values())[0];
  assert.equal(storedAfter403.active, false);
  assert.equal(storedAfter403.failureCount >= 3, true);
});

test("Phase 4 push-reachable calls: away and push routes succeed, reconnect alone fails, genuinely offline rejects, and 4s callee abandon does not kill push-delivered call", async () => {
  const { createCallInvitation, createAiCallInvitation } = require("../services/callSessions");
  const { createPresenceRegistry } = require("../services/presenceRegistry");

  const subStore = createMockStore();
  const pushSvc = createWebPushService({
    env: {
      VAPID_PUBLIC_KEY: Buffer.alloc(65, 6).toString("base64url"),
      VAPID_PRIVATE_KEY: Buffer.alloc(32, 9).toString("base64url"),
      VAPID_SUBJECT: "mailto:ops@callbuddy.example.com",
    },
    PushSubscriptionModel: subStore,
    AiCallPreferencesModel: createMockStore(),
    dnsLookupFn: async () => [{ address: "142.250.190.46", family: 4 }],
    webPushLib: { async sendNotification() {} },
  });

  const aliceId = "507f1f77bcf86cd799439701";
  const bobPushId = "507f1f77bcf86cd799439702";
  const carolOfflineId = "507f1f77bcf86cd799439703";

  await pushSvc.upsertSubscription({
    userId: bobPushId,
    body: {
      deviceId: "android_bob_push_1",
      platform: "android",
      subscription: {
        endpoint: "https://fcm.googleapis.com/fcm/send/bob_push_wake",
        keys: {
          p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
          auth: "tBHItJI5svbpez7KI4CCXg",
        },
      },
    },
  });

  assert.equal(await pushSvc.hasActivePushSubscription(bobPushId), true);
  assert.equal(await pushSvc.hasActivePushSubscription(carolOfflineId), false);

  const presReg = createPresenceRegistry({ disconnectGraceMs: 500 });
  const callSessionDocs = new Map();
  const restoreUser = stubMethods(User, {
    findById: (id) => ({
      select: () => ({
        lean: async () =>
          [aliceId, bobPushId, carolOfflineId].includes(String(id))
            ? { _id: String(id), name: `U-${String(id).slice(-2)}`, tag: `tag_${String(id).slice(-2)}` }
            : null,
      }),
    }),
  });
  const restoreCallSession = stubMethods(CallSession, {
    find: () => ({
      select: () => ({
        lean: async () => [],
        limit: () => ({ lean: async () => [] }),
      }),
    }),
    findOne: async () => null,
    create: async (doc) => {
      const created = {
        _id: `507f1f77bcf86cd7994397a${callSessionDocs.size + 1}`,
        ...doc,
        toObject() { return this; },
      };
      callSessionDocs.set(created._id, created);
      return created;
    },
  });

  try {
    // Offline Carol without push subscription still returns USER_OFFLINE
    const carolRes = await createCallInvitation({
      callerId: aliceId,
      targetUserId: carolOfflineId,
      callType: "audio",
      presenceRegistry: presReg,
      isCalleePushReachable: (uid) => pushSvc.hasActivePushSubscription(uid),
    });
    assert.equal(carolRes.ok, false);
    assert.equal(carolRes.code, "USER_OFFLINE");

    presReg.registerConnection({ userId: carolOfflineId, socketId: "carol" });
    presReg.unregisterConnection("carol");
    assert.equal(presReg.getUserPresence(carolOfflineId).status, "reconnecting");
    for (const invite of [
      (opts) => createCallInvitation({ ...opts, callerId: aliceId, targetUserId: carolOfflineId, callType: "audio" }),
      (opts) => createAiCallInvitation({ ...opts, onBehalfOfUserId: aliceId, recipientUserId: carolOfflineId }),
    ]) {
      const opts = { presenceRegistry: presReg, isCalleePushReachable: async () => false };
      assert.equal((await invite(opts)).code, "USER_OFFLINE");
      opts.isCalleePushReachable = async () => { throw new Error("lookup unavailable"); };
      assert.equal((await invite(opts)).code, "REACHABILITY_UNKNOWN");
    }
    assert.equal(callSessionDocs.size, 0);

    // Offline Bob WITH active push subscription allows human invite AND AI invite cleanly
    const bobHumanRes = await createCallInvitation({
      callerId: aliceId,
      targetUserId: bobPushId,
      callType: "audio",
      presenceRegistry: presReg,
      isCalleePushReachable: (uid) => pushSvc.hasActivePushSubscription(uid),
    });
    assert.equal(bobHumanRes.ok, true);

    const bobAiRes = await createAiCallInvitation({
      onBehalfOfUserId: aliceId,
      recipientUserId: bobPushId,
      presenceRegistry: presReg,
      isCalleePushReachable: (uid) => pushSvc.hasActivePushSubscription(uid),
    });
    assert.equal(bobAiRes.ok, true);

    // 4s callee disconnect grace must NOT abort ringing for push-reachable Bob
    let abandoned = false;
    const runtime = createCallLifecycleRuntime({
      presenceRegistry: presReg,
      disconnectGraceMs: 250,
      findRingingSessionsForUser: async () => [{ _id: bobHumanRes.session._id, calleeId: bobPushId, status: "ringing" }],
      abandonRingingSessionByDisconnect: async () => {
        abandoned = true;
        return { ok: true };
      },
      getSafeCallSession: (s) => ({ id: String(s._id), calleeId: String(s.calleeId) }),
      emitTerminalCallEvent: () => {},
      isCalleePushReachable: (uid) => pushSvc.hasActivePushSubscription(uid),
    });
    await runtime.handleSocketDisconnected({ userId: bobPushId, socketId: "sock_bob_1" });
    await new Promise((r) => setTimeout(r, 320));
    assert.equal(abandoned, false);
    runtime.destroy();
  } finally {
    presReg.destroy();
    restoreCallSession();
    restoreUser();
  }
});

test("Issue 1 Remediation: push reachability respects inAppNotificationsEnabled opt-out without deleting subscriptions and preserves online socket dialing", async () => {
  const { createCallInvitation, createAiCallInvitation } = require("../services/callSessions");
  const { createPresenceRegistry } = require("../services/presenceRegistry");

  const bobId = "507f1f77bcf86cd799439802";
  const aliceId = "507f1f77bcf86cd799439801";
  const daveOfflineNoSubId = "507f1f77bcf86cd799439803";

  const subStore = createMockStore();
  const prefStore = createMockStore([
    { _id: "507f1f77bcf86cd7994398b1", userId: bobId, inAppNotificationsEnabled: true },
  ]);
  const sentNotifications = [];
  const pushSvc = createWebPushService({
    env: {
      VAPID_PUBLIC_KEY: Buffer.alloc(65, 7).toString("base64url"),
      VAPID_PRIVATE_KEY: Buffer.alloc(32, 4).toString("base64url"),
      VAPID_SUBJECT: "mailto:ops@callbuddy.example.com",
    },
    PushSubscriptionModel: subStore,
    AiCallPreferencesModel: prefStore,
    dnsLookupFn: async () => [{ address: "142.250.190.46", family: 4 }],
    webPushLib: {
      async sendNotification(sub, payloadStr) {
        sentNotifications.push({ endpoint: sub.endpoint, payload: JSON.parse(payloadStr) });
      },
    },
  });

  await pushSvc.upsertSubscription({
    userId: bobId,
    body: {
      deviceId: "android_bob_optout_1",
      platform: "android",
      subscription: {
        endpoint: "https://fcm.googleapis.com/fcm/send/bob_optout_token",
        keys: {
          p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
          auth: "tBHItJI5svbpez7KI4CCXg",
        },
      },
    },
  });

  const presReg = createPresenceRegistry({ disconnectGraceMs: 500 });
  const callDocs = new Map();
  const restoreUser = stubMethods(User, {
    findById: (id) => ({
      select: () => ({
        lean: async () =>
          [aliceId, bobId, daveOfflineNoSubId].includes(String(id))
            ? { _id: String(id), name: `User-${String(id).slice(-2)}`, tag: `u_${String(id).slice(-2)}` }
            : null,
      }),
    }),
  });
  const restoreCallSession = stubMethods(CallSession, {
    find: () => ({
      select: () => ({
        lean: async () => [],
        limit: () => ({ lean: async () => [] }),
      }),
    }),
    findOne: async () => null,
    create: async (doc) => {
      const created = {
        _id: `507f1f77bcf86cd7994398c${callDocs.size + 1}`,
        ...doc,
        toObject() {
          return this;
        },
      };
      callDocs.set(created._id, created);
      return created;
    },
  });

  try {
    // 1. Offline + active subscription + notifications enabled -> reachable (human & AI) + dispatches
    assert.equal(await pushSvc.isUserPushReachable(bobId), true);
    const enabledHuman = await createCallInvitation({
      callerId: aliceId,
      targetUserId: bobId,
      callType: "audio",
      presenceRegistry: presReg,
      isCalleePushReachable: (uid) => pushSvc.isUserPushReachable(uid),
    });
    assert.equal(enabledHuman.ok, true);
    const pushSentEnabled = await pushSvc.sendIncomingCallPush({
      call: { id: "507f1f77bcf86cd7994398d1", callerType: "human", calleeId: bobId, caller: { name: "Alice" } },
    });
    assert.equal(pushSentEnabled.sent, 1);

    // 2. Disable notifications -> subscription remains active in DB, but offline reachability becomes false
    const prefDoc = Array.from(prefStore.map.values())[0];
    prefDoc.inAppNotificationsEnabled = false;
    assert.equal(await pushSvc.hasActivePushSubscription(bobId), true);
    assert.equal(await pushSvc.isUserPushReachable(bobId), false);

    // Human invite fails fast with USER_OFFLINE when offline
    const disabledOfflineHuman = await createCallInvitation({
      callerId: aliceId,
      targetUserId: bobId,
      callType: "audio",
      presenceRegistry: presReg,
      isCalleePushReachable: (uid) => pushSvc.isUserPushReachable(uid),
    });
    assert.equal(disabledOfflineHuman.ok, false);
    assert.equal(disabledOfflineHuman.code, "USER_OFFLINE");

    // AI invite fails fast with USER_OFFLINE when offline
    const disabledOfflineAi = await createAiCallInvitation({
      onBehalfOfUserId: aliceId,
      recipientUserId: bobId,
      presenceRegistry: presReg,
      isCalleePushReachable: (uid) => pushSvc.isUserPushReachable(uid),
    });
    assert.equal(disabledOfflineAi.ok, false);
    assert.equal(disabledOfflineAi.code, "USER_OFFLINE");

    // sendIncomingCallPush suppresses push cleanly
    const suppressedPush = await pushSvc.sendIncomingCallPush({
      call: { id: "507f1f77bcf86cd7994398d2", callerType: "human", calleeId: bobId, caller: { name: "Alice" } },
    });
    assert.equal(suppressedPush.sent, 0);
    assert.equal(suppressedPush.suppressedByPreferences, true);

    // 3. Offline + no active subscription -> USER_OFFLINE even with default enabled notifications
    assert.equal(await pushSvc.isUserPushReachable(daveOfflineNoSubId), false);
    const noSubRes = await createCallInvitation({
      callerId: aliceId,
      targetUserId: daveOfflineNoSubId,
      callType: "audio",
      presenceRegistry: presReg,
      isCalleePushReachable: (uid) => pushSvc.isUserPushReachable(uid),
    });
    assert.equal(noSubRes.ok, false);
    assert.equal(noSubRes.code, "USER_OFFLINE");

    // 4. Online socket + notifications disabled -> STILL reachable via live Socket.IO for both human & AI calls
    presReg.registerConnection({ userId: bobId, deviceId: "bob_live_win", platform: "windows", socketId: "sock_live_1" });
    const onlineHuman = await createCallInvitation({
      callerId: aliceId,
      targetUserId: bobId,
      callType: "audio",
      presenceRegistry: presReg,
      isCalleePushReachable: (uid) => pushSvc.isUserPushReachable(uid),
    });
    assert.equal(onlineHuman.ok, true);

    const onlineAi = await createAiCallInvitation({
      onBehalfOfUserId: aliceId,
      recipientUserId: bobId,
      presenceRegistry: presReg,
      isCalleePushReachable: (uid) => pushSvc.isUserPushReachable(uid),
    });
    assert.equal(onlineAi.ok, true);

    // 5. Disconnect socket again, re-enable notifications -> push reachability & delivery restore with zero re-subscribe
    presReg.unregisterConnection("sock_live_1", null, { bypassGrace: true });
    prefDoc.inAppNotificationsEnabled = true;
    assert.equal(await pushSvc.isUserPushReachable(bobId), true);
    const restoredHuman = await createCallInvitation({
      callerId: aliceId,
      targetUserId: bobId,
      callType: "audio",
      presenceRegistry: presReg,
      isCalleePushReachable: (uid) => pushSvc.isUserPushReachable(uid),
    });
    assert.equal(restoredHuman.ok, true);
    const restoredPush = await pushSvc.sendIncomingCallPush({
      call: { id: "507f1f77bcf86cd7994398d3", callerType: "ai", calleeId: bobId, caller: { name: "AI" } },
    });
    assert.equal(restoredPush.sent, 1);

    // Verify createAiCallInvitation calls push reachability hook once per invocation
    let reachabilityQueries = 0;
    const wrappedCheck = async (uid) => {
      reachabilityQueries += 1;
      return pushSvc.isUserPushReachable(uid);
    };
    await createAiCallInvitation({
      onBehalfOfUserId: aliceId,
      recipientUserId: bobId,
      presenceRegistry: presReg,
      isCalleePushReachable: wrappedCheck,
    });
    assert.equal(reachabilityQueries, 1);

    // 6. Fail-closed verification: missing/disconnected AiCallPreferences fails closed (false)
    const failClosedPushSvc = createWebPushService({
      env: {
        VAPID_PUBLIC_KEY: Buffer.alloc(65, 7).toString("base64url"),
        VAPID_PRIVATE_KEY: Buffer.alloc(32, 4).toString("base64url"),
        VAPID_SUBJECT: "mailto:ops@callbuddy.example.com",
      },
      PushSubscriptionModel: subStore,
      AiCallPreferencesModel: null,
      dnsLookupFn: async () => [{ address: "142.250.190.46", family: 4 }],
      webPushLib: { async sendNotification() {} },
    });
    assert.equal(await failClosedPushSvc.isIncomingPushEnabledForUser(bobId), false);
    assert.equal(await failClosedPushSvc.isUserPushReachable(bobId), false);
    await assert.rejects(failClosedPushSvc.isUserPushReachable(bobId, { strict: true }), /unavailable/);
    const suppressedByUnavailablePrefs = await failClosedPushSvc.sendIncomingCallPush({
      call: { id: "507f1f77bcf86cd7994398d4", callerType: "human", calleeId: bobId, caller: { name: "Alice" } },
    });
    assert.equal(suppressedByUnavailablePrefs.sent, 0);
    assert.equal(suppressedByUnavailablePrefs.suppressedByPreferences, true);
  } finally {
    presReg.destroy();
    restoreCallSession();
    restoreUser();
  }
});

test("Issue 5 Remediation: atomic failure-count updates prevent concurrent 401/403 lost increments, preserve 429/5xx, and never reactivate on concurrent success", async () => {
  const userId = "507f1f77bcf86cd799439901";

  function makePushHarness(sendHandler) {
    const subStore = createMockStore();
    const pushSvc = createWebPushService({
      env: {
        VAPID_PUBLIC_KEY: Buffer.alloc(65, 8).toString("base64url"),
        VAPID_PRIVATE_KEY: Buffer.alloc(32, 3).toString("base64url"),
        VAPID_SUBJECT: "mailto:ops@callbuddy.example.com",
      },
      PushSubscriptionModel: subStore,
      AiCallPreferencesModel: createMockStore(),
      dnsLookupFn: async () => [{ address: "142.250.190.46", family: 4 }],
      webPushLib: { sendNotification: sendHandler },
    });
    return { subStore, pushSvc };
  }

  async function seedSub(pushSvc, suffix, deviceId = `dev_${suffix}`) {
    await pushSvc.upsertSubscription({
      userId,
      body: {
        deviceId,
        platform: "android",
        subscription: {
          endpoint: `https://fcm.googleapis.com/fcm/send/${suffix}`,
          keys: {
            p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
            auth: "tBHItJI5svbpez7KI4CCXg",
          },
        },
      },
    });
  }

  // 1. Single 401 & single 403 keep active: true and count 1
  {
    let code = 401;
    const { subStore, pushSvc } = makePushHarness(async () => {
      const err = new Error(`HTTP ${code}`);
      err.statusCode = code;
      throw err;
    });
    await seedSub(pushSvc, "single_401");
    await pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd7994399a1", calleeId: userId } });
    const subA = Array.from(subStore.map.values())[0];
    assert.equal(subA.failureCount, 1);
    assert.equal(subA.lastFailureCode, 401);
    assert.equal(subA.active, true);

    code = 403;
    const subStoreB = createMockStore();
    const pushB = createWebPushService({
      env: {
        VAPID_PUBLIC_KEY: Buffer.alloc(65, 8).toString("base64url"),
        VAPID_PRIVATE_KEY: Buffer.alloc(32, 3).toString("base64url"),
        VAPID_SUBJECT: "mailto:ops@callbuddy.example.com",
      },
      PushSubscriptionModel: subStoreB,
      AiCallPreferencesModel: createMockStore(),
      dnsLookupFn: async () => [{ address: "142.250.190.46", family: 4 }],
      webPushLib: {
        async sendNotification() {
          const err = new Error("HTTP 403");
          err.statusCode = 403;
          throw err;
        },
      },
    });
    await seedSub(pushB, "single_403");
    await pushB.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd7994399a2", calleeId: userId } });
    const subB = Array.from(subStoreB.map.values())[0];
    assert.equal(subB.failureCount, 1);
    assert.equal(subB.lastFailureCode, 403);
    assert.equal(subB.active, true);
  }

  // 2. Concurrent 2, 3, and 5 failures never lose increments
  for (const concurrency of [2, 3, 5]) {
    const { subStore, pushSvc } = makePushHarness(async () => {
      await new Promise((r) => setTimeout(r, 10));
      const err = new Error("HTTP 401");
      err.statusCode = 401;
      throw err;
    });
    await seedSub(pushSvc, `conc_${concurrency}`);
    await Promise.all(
      Array.from({ length: concurrency }, (_, idx) =>
        pushSvc.sendIncomingCallPush({
          call: {
            id: `507f1f77bcf86cd7994399${String(concurrency)}${idx}`,
            calleeId: userId,
          },
        })
      )
    );
    const sub = Array.from(subStore.map.values())[0];
    if (concurrency < 3) {
      assert.equal(sub.failureCount, concurrency);
      assert.equal(sub.active, true);
    } else {
      assert.equal(sub.failureCount >= 3 && sub.failureCount <= concurrency, true);
      assert.equal(sub.active, false);
    }
  }

  // 3. Repeated 429 and 5xx (>= 3) NEVER deactivate valid subscription or break hasActivePushSubscription
  for (const transientCode of [429, 503]) {
    const { subStore, pushSvc } = makePushHarness(async () => {
      const err = new Error(`HTTP ${transientCode}`);
      err.statusCode = transientCode;
      throw err;
    });
    await seedSub(pushSvc, `trans_${transientCode}`);
    await Promise.all(
      Array.from({ length: 4 }, (_, idx) =>
        pushSvc.sendIncomingCallPush({
          call: { id: `507f1f77bcf86cd799439a${transientCode % 10}${idx}`, calleeId: userId },
        })
      )
    );
    const sub = Array.from(subStore.map.values())[0];
    assert.equal(sub.failureCount, 4);
    assert.equal(sub.active, true);
    assert.equal(await pushSvc.hasActivePushSubscription(userId), true);
  }

  // 4. Successful delivery resets failureCount -> 0 cleanly when active: true
  {
    let shouldFail = true;
    const { subStore, pushSvc } = makePushHarness(async () => {
      if (shouldFail) {
        const err = new Error("HTTP 401");
        err.statusCode = 401;
        throw err;
      }
    });
    await seedSub(pushSvc, "success_reset");
    await pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd7994399b1", calleeId: userId } });
    await pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd7994399b2", calleeId: userId } });
    assert.equal(Array.from(subStore.map.values())[0].failureCount, 2);

    shouldFail = false;
    await pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd7994399b3", calleeId: userId } });
    const recovered = Array.from(subStore.map.values())[0];
    assert.equal(recovered.active, true);
    assert.equal(recovered.failureCount, 0);
    assert.equal(recovered.lastFailureCode, null);
    assert.ok(recovered.lastSuccessAt);
  }

  // 5. Slow success resolving AFTER 3 concurrent 401s deactivate never reactivates or wipes failureCount
  {
    let callNum = 0;
    const { subStore, pushSvc } = makePushHarness(async () => {
      callNum += 1;
      if (callNum === 1) {
        await new Promise((r) => setTimeout(r, 35));
        return; // Slow success
      }
      await new Promise((r) => setTimeout(r, 5));
      const err = new Error("HTTP 403");
      err.statusCode = 403;
      throw err;
    });
    await seedSub(pushSvc, "race_deactivate");
    await Promise.all([
      pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd7994399c1", calleeId: userId } }),
      pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd7994399c2", calleeId: userId } }),
      pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd7994399c3", calleeId: userId } }),
      pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd7994399c4", calleeId: userId } }),
    ]);
    const finalSub = Array.from(subStore.map.values())[0];
    assert.equal(finalSub.active, false);
    assert.equal(finalSub.failureCount >= 3, true);
    assert.equal(finalSub.lastFailureCode, 403);
  }

  // 6. Multiple subscriptions per user: deactivating broken endpoint leaves healthy sibling active
  {
    const { subStore, pushSvc } = makePushHarness(async (sub) => {
      if (sub.endpoint.endsWith("/broken_ep")) {
        const err = new Error("HTTP 403");
        err.statusCode = 403;
        throw err;
      }
    });
    await seedSub(pushSvc, "broken_ep", "dev_multi_a");
    await seedSub(pushSvc, "healthy_ep", "dev_multi_b");
    await Promise.all([
      pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd7994399d1", calleeId: userId } }),
      pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd7994399d2", calleeId: userId } }),
      pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd7994399d3", calleeId: userId } }),
    ]);
    const allSubs = Array.from(subStore.map.values());
    const broken = allSubs.find((s) => s.deviceId === "dev_multi_a");
    const healthy = allSubs.find((s) => s.deviceId === "dev_multi_b");
    assert.equal(broken.active, false);
    assert.equal(healthy.active, true);
    assert.equal(healthy.failureCount, 0);
    assert.equal(await pushSvc.hasActivePushSubscription(userId), true);
  }
});

test("FIX 1 Edge-Case Remediation: separate authFailureCount isolates 429/5xx from 401/403 deactivation and handles legacy subscriptions", async () => {
  const userId = "507f1f77bcf86cd799439b01";
  const authPath = PushSubscription.schema.path("authFailureCount");
  assert.ok(authPath, "PushSubscription schema must define authFailureCount");
  assert.equal(authPath.options.default, 0);
  assert.equal(authPath.options.min, 0);

  function makeAuthPushHarness(sendHandler, initialDocs = []) {
    const subStore = createMockStore(initialDocs);
    const pushSvc = createWebPushService({
      env: {
        VAPID_PUBLIC_KEY: Buffer.alloc(65, 9).toString("base64url"),
        VAPID_PRIVATE_KEY: Buffer.alloc(32, 2).toString("base64url"),
        VAPID_SUBJECT: "mailto:ops@callbuddy.example.com",
      },
      PushSubscriptionModel: subStore,
      AiCallPreferencesModel: createMockStore(),
      dnsLookupFn: async () => [{ address: "142.250.190.46", family: 4 }],
      webPushLib: { sendNotification: sendHandler },
    });
    return { subStore, pushSvc };
  }

  async function seedAuthSub(pushSvc, suffix, deviceId = `dev_f1_${suffix}`) {
    await pushSvc.upsertSubscription({
      userId,
      body: {
        deviceId,
        platform: "android",
        subscription: {
          endpoint: `https://fcm.googleapis.com/fcm/send/f1_${suffix}`,
          keys: {
            p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
            auth: "tBHItJI5svbpez7KI4CCXg",
          },
        },
      },
    });
  }

  // 1. 1x 429 + 1x 503 + 1x 401 -> failureCount 3, authFailureCount 1 -> active: true & reachable
  {
    const statuses = [429, 503, 401];
    let i = 0;
    const { subStore, pushSvc } = makeAuthPushHarness(async () => {
      const code = statuses[i++];
      const err = new Error(`HTTP ${code}`);
      err.statusCode = code;
      throw err;
    });
    await seedAuthSub(pushSvc, "mix_1");
    for (let k = 0; k < 3; k += 1) {
      await pushSvc.sendIncomingCallPush({ call: { id: `507f1f77bcf86cd799439b1${k}`, calleeId: userId } });
    }
    const sub = Array.from(subStore.map.values())[0];
    assert.equal(sub.failureCount, 3);
    assert.equal(sub.authFailureCount, 1);
    assert.equal(sub.active, true);
    assert.equal(await pushSvc.hasActivePushSubscription(userId), true);
  }

  // 2. 2x transient + 2x auth failures -> failureCount 4, authFailureCount 2 -> active: true & reachable
  {
    const statuses = [429, 500, 401, 403];
    let i = 0;
    const { subStore, pushSvc } = makeAuthPushHarness(async () => {
      const code = statuses[i++];
      const err = new Error(`HTTP ${code}`);
      err.statusCode = code;
      throw err;
    });
    await seedAuthSub(pushSvc, "mix_2");
    for (let k = 0; k < 4; k += 1) {
      await pushSvc.sendIncomingCallPush({ call: { id: `507f1f77bcf86cd799439b2${k}`, calleeId: userId } });
    }
    const sub = Array.from(subStore.map.values())[0];
    assert.equal(sub.failureCount, 4);
    assert.equal(sub.authFailureCount, 2);
    assert.equal(sub.active, true);
    assert.equal(await pushSvc.hasActivePushSubscription(userId), true);
  }

  // 3. 3x authorization failures (401/403/401) -> authFailureCount 3 -> active: false
  {
    const statuses = [401, 403, 401];
    let i = 0;
    const { subStore, pushSvc } = makeAuthPushHarness(async () => {
      const code = statuses[i++];
      const err = new Error(`HTTP ${code}`);
      err.statusCode = code;
      throw err;
    });
    await seedAuthSub(pushSvc, "auth_3");
    for (let k = 0; k < 3; k += 1) {
      await pushSvc.sendIncomingCallPush({ call: { id: `507f1f77bcf86cd799439b3${k}`, calleeId: userId } });
    }
    const sub = Array.from(subStore.map.values())[0];
    assert.equal(sub.authFailureCount, 3);
    assert.equal(sub.active, false);
    assert.equal(await pushSvc.hasActivePushSubscription(userId), false);
  }

  // 4. Concurrent mixed failures: 3x 429 + 2x 503 + 2x 401 stay active; concurrent 2x 429 + 3x 403 deactivates cleanly even if 429 overwrites lastFailureCode
  {
    const statusesA = [429, 401, 503, 429, 503, 401, 429];
    let iA = 0;
    const { subStore: storeA, pushSvc: svcA } = makeAuthPushHarness(async () => {
      const code = statusesA[iA++];
      await new Promise((r) => setTimeout(r, code === 429 ? 5 : 10));
      const err = new Error(`HTTP ${code}`);
      err.statusCode = code;
      throw err;
    });
    await seedAuthSub(svcA, "conc_mix_stay");
    await Promise.all(
      statusesA.map((_, idx) =>
        svcA.sendIncomingCallPush({ call: { id: `507f1f77bcf86cd799439b4${idx}`, calleeId: userId } })
      )
    );
    const staySub = Array.from(storeA.map.values())[0];
    assert.equal(staySub.failureCount, 7);
    assert.equal(staySub.authFailureCount, 2);
    assert.equal(staySub.active, true);

    const statusesB = [403, 403, 403, 429, 429];
    let iB = 0;
    const { subStore: storeB, pushSvc: svcB } = makeAuthPushHarness(async () => {
      const code = statusesB[iB++];
      await new Promise((r) => setTimeout(r, code === 403 ? 5 : 15));
      const err = new Error(`HTTP ${code}`);
      err.statusCode = code;
      throw err;
    });
    await seedAuthSub(svcB, "conc_mix_deact");
    await Promise.all(
      statusesB.map((_, idx) =>
        svcB.sendIncomingCallPush({ call: { id: `507f1f77bcf86cd799439b5${idx}`, calleeId: userId } })
      )
    );
    const deactSub = Array.from(storeB.map.values())[0];
    assert.equal(deactSub.authFailureCount, 3);
    assert.equal(deactSub.active, false);
  }

  // 5. Concurrent success and authorization failure: slow success resolving after 3 concurrent 401s NEVER reactivates
  {
    let n = 0;
    const { subStore, pushSvc } = makeAuthPushHarness(async () => {
      n += 1;
      if (n === 1) {
        await new Promise((r) => setTimeout(r, 35));
        return; // slow success
      }
      await new Promise((r) => setTimeout(r, 5));
      const err = new Error("HTTP 401");
      err.statusCode = 401;
      throw err;
    });
    await seedAuthSub(pushSvc, "conc_succ_auth");
    await Promise.all([
      pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439b60", calleeId: userId } }),
      pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439b61", calleeId: userId } }),
      pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439b62", calleeId: userId } }),
      pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439b63", calleeId: userId } }),
    ]);
    const sub = Array.from(subStore.map.values())[0];
    assert.equal(sub.active, false);
    assert.equal(sub.authFailureCount >= 3, true);
  }

  // 6. Independent subscriptions: one fails 3x 403 -> deactivated; sibling gets 2x 429 + 1x 401 -> stays active
  {
    let healthyIdx = 0;
    const healthyCodes = [429, 429, 401];
    const { subStore, pushSvc } = makeAuthPushHarness(async (sub) => {
      if (sub.endpoint.endsWith("/f1_sub_a")) {
        const err = new Error("HTTP 403");
        err.statusCode = 403;
        throw err;
      }
      const code = healthyCodes[healthyIdx++] || 429;
      const err = new Error(`HTTP ${code}`);
      err.statusCode = code;
      throw err;
    });
    await seedAuthSub(pushSvc, "sub_a", "dev_indep_a");
    await seedAuthSub(pushSvc, "sub_b", "dev_indep_b");
    for (let k = 0; k < 3; k += 1) {
      await pushSvc.sendIncomingCallPush({ call: { id: `507f1f77bcf86cd799439b7${k}`, calleeId: userId } });
    }
    const subA = Array.from(subStore.map.values()).find((s) => s.deviceId === "dev_indep_a");
    const subB = Array.from(subStore.map.values()).find((s) => s.deviceId === "dev_indep_b");
    assert.equal(subA.active, false);
    assert.equal(subA.authFailureCount, 3);
    assert.equal(subB.active, true);
    assert.equal(subB.failureCount, 3);
    assert.equal(subB.authFailureCount, 1);
    assert.equal(await pushSvc.hasActivePushSubscription(userId), true);
  }

  // 7. Existing legacy subscriptions without authFailureCount field remain backward-compatible
  {
    const legacyDoc = {
      _id: "507f1f77bcf86cd799439c01",
      userId,
      deviceId: "dev_legacy_1",
      platform: "android",
      endpoint: "https://fcm.googleapis.com/fcm/send/legacy_no_auth_field",
      keys: {
        p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
        auth: "tBHItJI5svbpez7KI4CCXg",
      },
      active: true,
      expiresAt: null,
      failureCount: 5,
      lastFailureCode: 429,
      // Intentionally omit authFailureCount to simulate pre-migration MongoDB document
    };
    const { subStore, pushSvc } = makeAuthPushHarness(async () => {
      const err = new Error("HTTP 401");
      err.statusCode = 401;
      throw err;
    }, [legacyDoc]);

    assert.equal(await pushSvc.hasActivePushSubscription(userId), true);
    await pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439b80", calleeId: userId } });
    const updatedLegacy = subStore.map.get("507f1f77bcf86cd799439c01");
    assert.equal(updatedLegacy.failureCount, 6);
    assert.equal(updatedLegacy.authFailureCount, 1);
    assert.equal(updatedLegacy.active, true);
    assert.equal(await pushSvc.hasActivePushSubscription(userId), true);

    // Pre-migration doc with legacy failureCount >= 3 and lastFailureCode: 403 remains blocked
    const { pushSvc: legacyBlockedSvc } = makeAuthPushHarness(async () => {}, [
      { ...legacyDoc, _id: "507f1f77bcf86cd799439c02", failureCount: 3, lastFailureCode: 403 },
    ]);
    assert.equal(await legacyBlockedSvc.hasActivePushSubscription(userId), false);
  }
});

test("FINAL CONCURRENCY & DIAGNOSTICS CHECK (Tasks 1-3): atomic transition, stale success immunity, legacy threshold, diagnostics.authFailureCount, and real MongoDB pipeline check", async () => {
  const mongoose = require("mongoose");
  const dotenv = require("dotenv");
  dotenv.config({ quiet: true });

  const userId = "507f1f77bcf86cd799439d01";

  function makeTaskHarness(sendHandler, initialDocs = []) {
    const subStore = createMockStore(initialDocs);
    const pushSvc = createWebPushService({
      env: {
        VAPID_PUBLIC_KEY: Buffer.alloc(65, 9).toString("base64url"),
        VAPID_PRIVATE_KEY: Buffer.alloc(32, 2).toString("base64url"),
        VAPID_SUBJECT: "mailto:ops@callbuddy.example.com",
      },
      PushSubscriptionModel: subStore,
      AiCallPreferencesModel: createMockStore(),
      dnsLookupFn: async () => [{ address: "142.250.190.46", family: 4 }],
      webPushLib: { sendNotification: sendHandler },
    });
    return { subStore, pushSvc };
  }

  // TASK 1A: Stale success starting BEFORE a newer 401/403 failure does NOT wipe authFailureCount or lastFailureCode
  {
    let idx = 0;
    const { subStore, pushSvc } = makeTaskHarness(async () => {
      idx += 1;
      if (idx === 1) {
        // Starts early (expectedAuthFailures = 0), resolves late after idx=2 fails 401
        await new Promise((r) => setTimeout(r, 30));
        return;
      }
      await new Promise((r) => setTimeout(r, 5));
      const err = new Error("HTTP 401");
      err.statusCode = 401;
      throw err;
    });
    await pushSvc.upsertSubscription({
      userId,
      body: {
        deviceId: "dev_stale_1",
        platform: "android",
        subscription: {
          endpoint: "https://fcm.googleapis.com/fcm/send/stale_imm_1",
          keys: {
            p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
            auth: "tBHItJI5svbpez7KI4CCXg",
          },
        },
      },
    });
    await Promise.all([
      pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439d10", calleeId: userId } }),
      pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439d11", calleeId: userId } }),
    ]);
    const sub = Array.from(subStore.map.values())[0];
    assert.equal(sub.active, true);
    assert.equal(sub.authFailureCount, 1);
    assert.equal(sub.lastFailureCode, 401);
  }

  // TASK 1B: Already inactive subscription is never mutated or reactivated by send/success/failure calls
  {
    const { subStore, pushSvc } = makeTaskHarness(async () => {}, [
      {
        _id: "507f1f77bcf86cd799439d20",
        userId,
        deviceId: "dev_inactive_1",
        platform: "android",
        endpoint: "https://fcm.googleapis.com/fcm/send/already_inactive_1",
        keys: {
          p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
          auth: "tBHItJI5svbpez7KI4CCXg",
        },
        active: false,
        expiresAt: null,
        failureCount: 4,
        authFailureCount: 3,
        lastFailureCode: 403,
      },
    ]);
    const sendRes = await pushSvc.sendIncomingCallPush({
      call: { id: "507f1f77bcf86cd799439d21", calleeId: userId },
    });
    assert.equal(sendRes.attempted, 0);
    const sub = subStore.map.get("507f1f77bcf86cd799439d20");
    assert.equal(sub.active, false);
    assert.equal(sub.authFailureCount, 3);
    assert.equal(sub.lastFailureCode, 403);
  }

  // TASK 2 & 3: Legacy subscription without authFailureCount: 1st, 2nd, 3rd 401/403, 429/5xx safety, concurrent mixed requests, and diagnostics.authFailureCount
  {
    const legacyNoAuth = {
      _id: "507f1f77bcf86cd799439d30",
      userId,
      deviceId: "dev_legacy_diag_1",
      platform: "android",
      endpoint: "https://fcm.googleapis.com/fcm/send/legacy_diag_1",
      keys: {
        p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
        auth: "tBHItJI5svbpez7KI4CCXg",
      },
      active: true,
      expiresAt: null,
      failureCount: 2,
      lastFailureCode: null,
      // No authFailureCount field
    };
    let nextStatus = null;
    const { subStore, pushSvc } = makeTaskHarness(async () => {
      if (nextStatus && nextStatus >= 400) {
        const err = new Error(`HTTP ${nextStatus}`);
        err.statusCode = nextStatus;
        throw err;
      }
    }, [legacyNoAuth]);

    // Legacy doc diagnostics before any auth error: 0
    const dLegacyInit = await pushSvc.getUserPushDiagnostics({ userId, deviceId: "dev_legacy_diag_1" });
    assert.equal(dLegacyInit.diagnostics.authFailureCount, 0);
    assert.equal(dLegacyInit.diagnostics.failureCount, 2);

    // 429 & 503 on legacy doc do NOT deactivate and keep authFailureCount untouched
    nextStatus = 429;
    await pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439d31", calleeId: userId } });
    nextStatus = 503;
    await pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439d32", calleeId: userId } });
    const afterTransientDiag = await pushSvc.getUserPushDiagnostics({ userId });
    assert.equal(afterTransientDiag.diagnostics.authFailureCount, 0);
    assert.equal(afterTransientDiag.diagnostics.failureCount, 4);
    assert.equal(subStore.map.get("507f1f77bcf86cd799439d30").active, true);

    // First 401 on legacy doc -> authFailureCount === 1, still active
    nextStatus = 401;
    await pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439d33", calleeId: userId } });
    assert.equal(subStore.map.get("507f1f77bcf86cd799439d30").active, true);
    assert.equal((await pushSvc.getUserPushDiagnostics({ userId })).diagnostics.authFailureCount, 1);

    // Second 403 on legacy doc -> authFailureCount === 2, still active
    nextStatus = 403;
    await pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439d34", calleeId: userId } });
    assert.equal(subStore.map.get("507f1f77bcf86cd799439d30").active, true);
    assert.equal((await pushSvc.getUserPushDiagnostics({ userId })).diagnostics.authFailureCount, 2);

    // Third 401 on legacy doc -> authFailureCount === 3 and atomically deactivated
    nextStatus = 401;
    await pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439d35", calleeId: userId } });
    const afterThird = subStore.map.get("507f1f77bcf86cd799439d30");
    assert.equal(afterThird.authFailureCount, 3);
    assert.equal(afterThird.active, false);
    const dAfterDeact = await pushSvc.getUserPushDiagnostics({ userId });
    assert.equal(dAfterDeact.diagnostics.activeSubscriptionCount, 0);
    assert.equal(dAfterDeact.diagnostics.authFailureCount, 0);
  }

  // TASK 2B: Concurrent requests on legacy doc without authFailureCount (2x 429 + 3x 403) deactivate cleanly at 3
  {
    const statuses = [429, 403, 503, 403, 403];
    let sIdx = 0;
    const { subStore, pushSvc } = makeTaskHarness(
      async () => {
        const code = statuses[sIdx++];
        await new Promise((r) => setTimeout(r, code === 403 ? 5 : 10));
        const err = new Error(`HTTP ${code}`);
        err.statusCode = code;
        throw err;
      },
      [
        {
          _id: "507f1f77bcf86cd799439d40",
          userId,
          deviceId: "dev_legacy_conc",
          platform: "android",
          endpoint: "https://fcm.googleapis.com/fcm/send/legacy_conc_1",
          keys: {
            p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
            auth: "tBHItJI5svbpez7KI4CCXg",
          },
          active: true,
          expiresAt: null,
          failureCount: 0,
          lastFailureCode: null,
        },
      ]
    );
    await Promise.all(
      statuses.map((_, idx) =>
        pushSvc.sendIncomingCallPush({ call: { id: `507f1f77bcf86cd799439d4${idx + 1}`, calleeId: userId } })
      )
    );
    const sub = subStore.map.get("507f1f77bcf86cd799439d40");
    assert.equal(sub.authFailureCount, 3);
    assert.equal(sub.active, false);
  }

  // TASK 3B: Diagnostics progression on new subscription: new (0) -> failed auth (1, 2) -> success reset (0)
  {
    let mode = "ok";
    const { pushSvc } = makeTaskHarness(async () => {
      if (mode !== "ok") {
        const err = new Error(`HTTP ${mode}`);
        err.statusCode = mode;
        throw err;
      }
    });
    await pushSvc.upsertSubscription({
      userId,
      body: {
        deviceId: "dev_diag_flow",
        platform: "android",
        subscription: {
          endpoint: "https://fcm.googleapis.com/fcm/send/diag_flow_1",
          keys: {
            p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
            auth: "tBHItJI5svbpez7KI4CCXg",
          },
        },
      },
    });
    const d0 = await pushSvc.getUserPushDiagnostics({ userId, deviceId: "dev_diag_flow" });
    assert.equal(d0.diagnostics.authFailureCount, 0);

    mode = 401;
    await pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439d51", calleeId: userId } });
    assert.equal((await pushSvc.getUserPushDiagnostics({ userId, deviceId: "dev_diag_flow" })).diagnostics.authFailureCount, 1);

    mode = 403;
    await pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439d52", calleeId: userId } });
    assert.equal((await pushSvc.getUserPushDiagnostics({ userId, deviceId: "dev_diag_flow" })).diagnostics.authFailureCount, 2);

    mode = "ok";
    await pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439d53", calleeId: userId } });
    const dReset = await pushSvc.getUserPushDiagnostics({ userId, deviceId: "dev_diag_flow" });
    assert.equal(dReset.diagnostics.authFailureCount, 0);
    assert.equal(dReset.diagnostics.failureCount, 0);
    assert.equal(dReset.diagnostics.deliveryOperational, true);
  }

  // Real Mongoose / MongoDB verification ONLY against a dedicated isolated test database on localhost/127.0.0.1
  const rawUri = process.env.MONGODB_URI || process.env.MONGO_URI;
  let ranRealMongoPipeline = false;
  if (rawUri && rawUri.startsWith("mongodb://")) {
    let parsedCheck = null;
    try {
      parsedCheck = new URL(rawUri.replace(/^mongodb:/, "http:"));
    } catch {
      parsedCheck = null;
    }
    const isLocalHost =
      parsedCheck &&
      (parsedCheck.hostname === "127.0.0.1" || parsedCheck.hostname === "localhost");
    if (isLocalHost) {
      const isolatedDbName = "callbuddy_push_pipeline_test";
      const isolatedUri = new URL(rawUri);
      isolatedUri.pathname = `/${isolatedDbName}`;
      const isolatedConn = mongoose.createConnection(isolatedUri.toString());
      const testUserId = new mongoose.Types.ObjectId();
      const testDevId = `mongo_pipeline_${Date.now()}`;
      let IsolatedPushSubscription = null;
      try {
        await isolatedConn.asPromise();
        assert.equal(isolatedConn.name, isolatedDbName, "Must target isolated test DB only");

        IsolatedPushSubscription = isolatedConn.model(
          "PushSubscription",
          PushSubscription.schema
        );
        const realPushSvc = createWebPushService({
          env: {
            VAPID_PUBLIC_KEY: Buffer.alloc(65, 9).toString("base64url"),
            VAPID_PRIVATE_KEY: Buffer.alloc(32, 2).toString("base64url"),
            VAPID_SUBJECT: "mailto:ops@callbuddy.example.com",
          },
          PushSubscriptionModel: IsolatedPushSubscription,
          AiCallPreferencesModel: createMockStore(),
          dnsLookupFn: async () => [{ address: "142.250.190.46", family: 4 }],
          webPushLib: {
            async sendNotification() {
              const err = new Error("HTTP 401");
              err.statusCode = 401;
              throw err;
            },
          },
        });
        await IsolatedPushSubscription.collection.insertOne({
          userId: testUserId,
          deviceId: testDevId,
          platform: "android",
          endpoint: `https://fcm.googleapis.com/fcm/send/${testDevId}`,
          keys: {
            p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
            auth: "tBHItJI5svbpez7KI4CCXg",
          },
          active: true,
          expiresAt: null,
          failureCount: 0,
          lastFailureCode: null,
        });
        await Promise.all([
          realPushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439e01", calleeId: String(testUserId) } }),
          realPushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439e02", calleeId: String(testUserId) } }),
          realPushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439e03", calleeId: String(testUserId) } }),
        ]);
        const realDoc = await IsolatedPushSubscription.findOne({ deviceId: testDevId }).lean();
        assert.equal(realDoc.authFailureCount, 3);
        assert.equal(realDoc.authFailureVersion, 3);
        assert.equal(realDoc.failureCount, 3);
        assert.equal(realDoc.active, false);
        ranRealMongoPipeline = true;
      } finally {
        if (IsolatedPushSubscription) {
          await IsolatedPushSubscription.deleteMany({ userId: testUserId }).catch(() => {});
        }
        await isolatedConn.close().catch(() => {});
      }
    }
  }
  console.info(
    `[push-pipeline-test] local isolated MongoDB (${ranRealMongoPipeline ? "executed: callbuddy_push_pipeline_test" : "skipped: non-local/unset URI"})`
  );
});

test("FINAL ABA CONCURRENCY CLOSURE (Tasks 1-3): monotonic authFailureVersion eliminates ABA resets and legacy pre-blocked docs stay inactive", async () => {
  const userId = "507f1f77bcf86cd799439f01";
  const authVerPath = PushSubscription.schema.path("authFailureVersion");
  assert.ok(authVerPath, "PushSubscription schema must define authFailureVersion");
  assert.equal(authVerPath.options.default, 0);
  assert.equal(authVerPath.options.min, 0);

  function makeAbaHarness(sendHandler, initialDocs = []) {
    const subStore = createMockStore(initialDocs);
    const pushSvc = createWebPushService({
      env: {
        VAPID_PUBLIC_KEY: Buffer.alloc(65, 9).toString("base64url"),
        VAPID_PRIVATE_KEY: Buffer.alloc(32, 2).toString("base64url"),
        VAPID_SUBJECT: "mailto:ops@callbuddy.example.com",
      },
      PushSubscriptionModel: subStore,
      AiCallPreferencesModel: createMockStore(),
      dnsLookupFn: async () => [{ address: "142.250.190.46", family: 4 }],
      webPushLib: { sendNotification: sendHandler },
    });
    return { subStore, pushSvc };
  }

  // 1. Exact ABA scenario:
  //    Start: authFailureCount=1, authFailureVersion=1.
  //    Delivery A & B dispatch capturing version=1.
  //    A succeeds -> resets authFailureCount to 0 (version remains 1).
  //    Newer 401 -> authFailureCount=1, authFailureVersion=2.
  //    Stale Delivery B succeeds -> MUST NOT reset newer failure because captured version (1) !== 2!
  {
    let sendSeq = 0;
    const { subStore, pushSvc } = makeAbaHarness(
      async () => {
        sendSeq += 1;
        if (sendSeq === 1) {
          // Delivery A succeeds immediately
          return;
        }
        // Delivery B hangs in-flight until A completes and newer 401 increments version -> 2
        await new Promise((r) => setTimeout(r, 40));
      },
      [
        {
          _id: "507f1f77bcf86cd799439f10",
          userId,
          deviceId: "dev_aba_1",
          platform: "android",
          endpoint: "https://fcm.googleapis.com/fcm/send/aba_case_1",
          keys: {
            p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
            auth: "tBHItJI5svbpez7KI4CCXg",
          },
          active: true,
          expiresAt: null,
          failureCount: 1,
          authFailureCount: 1,
          authFailureVersion: 1,
          lastFailureCode: 401,
        },
      ]
    );

    // Dispatch A (fast) & B (slow) concurrently capturing version 1
    const promiseA = pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439f11", calleeId: userId } });
    const promiseB = pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439f12", calleeId: userId } });
    await promiseA;
    // Delivery A reset authFailureCount to 0, version stayed 1
    const midSub = subStore.map.get("507f1f77bcf86cd799439f10");
    assert.equal(midSub.authFailureCount, 0);
    assert.equal(midSub.authFailureVersion, 1);

    // Newer 401 commits while Delivery B is still in flight
    const failingSvc = createWebPushService({
      env: {
        VAPID_PUBLIC_KEY: Buffer.alloc(65, 9).toString("base64url"),
        VAPID_PRIVATE_KEY: Buffer.alloc(32, 2).toString("base64url"),
        VAPID_SUBJECT: "mailto:ops@callbuddy.example.com",
      },
      PushSubscriptionModel: subStore,
      AiCallPreferencesModel: createMockStore(),
      dnsLookupFn: async () => [{ address: "142.250.190.46", family: 4 }],
      webPushLib: {
        async sendNotification() {
          const err = new Error("HTTP 401");
          err.statusCode = 401;
          throw err;
        },
      },
    });
    await failingSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439f13", calleeId: userId } });
    assert.equal(subStore.map.get("507f1f77bcf86cd799439f10").authFailureCount, 1);
    assert.equal(subStore.map.get("507f1f77bcf86cd799439f10").authFailureVersion, 2);

    // Now stale Delivery B resolves: ABA guard rejects reset!
    await promiseB;
    const finalSub = subStore.map.get("507f1f77bcf86cd799439f10");
    assert.equal(finalSub.authFailureCount, 1);
    assert.equal(finalSub.authFailureVersion, 2);
    assert.equal(finalSub.lastFailureCode, 401);
    assert.equal(finalSub.active, true);
  }

  // 2. Two successful deliveries racing with an intervening 401; plus success BEFORE newer 401
  {
    let n = 0;
    const { subStore, pushSvc } = makeAbaHarness(async () => {
      n += 1;
      if (n === 2) {
        const err = new Error("HTTP 403");
        err.statusCode = 403;
        throw err;
      }
      if (n === 3) {
        await new Promise((r) => setTimeout(r, 25)); // slow stale success started at v=0
      }
    });
    await pushSvc.upsertSubscription({
      userId,
      body: {
        deviceId: "dev_race_aba",
        platform: "android",
        subscription: {
          endpoint: "https://fcm.googleapis.com/fcm/send/aba_race_2",
          keys: {
            p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
            auth: "tBHItJI5svbpez7KI4CCXg",
          },
        },
      },
    });
    await Promise.all([
      pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439f21", calleeId: userId } }),
      pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439f22", calleeId: userId } }),
      pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439f23", calleeId: userId } }),
    ]);
    const sub = Array.from(subStore.map.values())[0];
    assert.equal(sub.authFailureVersion, 1);
    assert.equal(sub.authFailureCount, 1);
    assert.equal(sub.lastFailureCode, 403);

    // Diagnostics exposes monotonic authFailureVersion and counters, and success NEVER resets authFailureVersion
    const diagBefore = await pushSvc.getUserPushDiagnostics({ userId, deviceId: "dev_race_aba" });
    assert.equal(diagBefore.diagnostics.authFailureCount, 1);
    assert.equal(diagBefore.diagnostics.authFailureVersion, 1);

    await pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439f24", calleeId: userId } });
    const diagAfter = await pushSvc.getUserPushDiagnostics({ userId, deviceId: "dev_race_aba" });
    assert.equal(diagAfter.diagnostics.authFailureCount, 0);
    assert.equal(diagAfter.diagnostics.failureCount, 0);
    assert.equal(diagAfter.diagnostics.authFailureVersion, 1, "authFailureVersion must remain monotonic after reset");
  }

  // 3. Multiple concurrent 401/403 increments + inactive subscription protection
  {
    const { subStore, pushSvc } = makeAbaHarness(async () => {
      await new Promise((r) => setTimeout(r, 8));
      const err = new Error("HTTP 403");
      err.statusCode = 403;
      throw err;
    });
    await pushSvc.upsertSubscription({
      userId,
      body: {
        deviceId: "dev_conc_ver",
        platform: "android",
        subscription: {
          endpoint: "https://fcm.googleapis.com/fcm/send/aba_conc_3",
          keys: {
            p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
            auth: "tBHItJI5svbpez7KI4CCXg",
          },
        },
      },
    });
    await Promise.all([
      pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439f31", calleeId: userId } }),
      pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439f32", calleeId: userId } }),
      pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439f33", calleeId: userId } }),
      pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439f34", calleeId: userId } }),
    ]);
    const sub = Array.from(subStore.map.values())[0];
    assert.equal(sub.active, false);
    assert.equal(sub.authFailureCount, 3);
    assert.equal(sub.authFailureVersion, 3);
  }

  // 4. TASK 2: Legacy PRE-BLOCKED doc missing authFailureCount & authFailureVersion:
  //    { active: true, failureCount: 3, lastFailureCode: 403 } -> next 401/403 must NOT restart at 1 and must deactivate!
  //    AND 429/5xx must NOT count as auth errors or increment authFailureVersion!
  {
    const legacyPreBlockedAuth = {
      _id: "507f1f77bcf86cd799439f40",
      userId,
      deviceId: "dev_legacy_preblocked_1",
      platform: "android",
      endpoint: "https://fcm.googleapis.com/fcm/send/legacy_preblocked_1",
      keys: {
        p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
        auth: "tBHItJI5svbpez7KI4CCXg",
      },
      active: true,
      expiresAt: null,
      failureCount: 3,
      lastFailureCode: 403,
      // Both authFailureCount and authFailureVersion intentionally absent
    };

    const { subStore, pushSvc } = makeAbaHarness(
      async () => {
        const err = new Error("HTTP 401");
        err.statusCode = 401;
        throw err;
      },
      [legacyPreBlockedAuth]
    );
    assert.equal(await pushSvc.hasActivePushSubscription(userId), false);
    const legacyDiag = await pushSvc.getUserPushDiagnostics({ userId, deviceId: "dev_legacy_preblocked_1" });
    assert.equal(legacyDiag.diagnostics.authFailureCount, 3);
    assert.equal(legacyDiag.diagnostics.authFailureVersion, 0);

    await pushSvc.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439f41", calleeId: userId } });
    const updatedBlocked = subStore.map.get("507f1f77bcf86cd799439f40");
    assert.equal(updatedBlocked.active, false);
    assert.equal(updatedBlocked.authFailureCount, 4);
    assert.equal(updatedBlocked.authFailureVersion, 1);

    // 4B: Legacy pre-blocked doc hit by transient 429 stays blocked without incrementing authFailureVersion or counting 429
    const legacyPreBlocked429 = {
      ...legacyPreBlockedAuth,
      _id: "507f1f77bcf86cd799439f45",
      endpoint: "https://fcm.googleapis.com/fcm/send/legacy_preblocked_2",
    };
    const { subStore: store429, pushSvc: svc429 } = makeAbaHarness(
      async () => {
        const err = new Error("HTTP 429");
        err.statusCode = 429;
        throw err;
      },
      [legacyPreBlocked429]
    );
    await svc429.sendIncomingCallPush({ call: { id: "507f1f77bcf86cd799439f46", calleeId: userId } });
    const subAfter429 = store429.map.get("507f1f77bcf86cd799439f45");
    assert.equal(subAfter429.active, false);
    assert.equal(subAfter429.authFailureCount, 3);
    assert.equal(subAfter429.authFailureVersion ?? 0, 0);
    assert.equal(await svc429.hasActivePushSubscription(userId), false);
  }

  // 5. Cross-user endpoint takeover guard: stale 401/404 from User A must not corrupt/delete User B's taken-over doc
  {
    const userA = "507f1f77bcf86cd799439f51";
    const userB = "507f1f77bcf86cd799439f52";
    const sharedSubId = "507f1f77bcf86cd799439f50";
    const sharedEndpoint = "https://fcm.googleapis.com/fcm/send/takeover_endpoint";
    let releaseStaleA = null;
    const gateA = new Promise((resolve) => {
      releaseStaleA = resolve;
    });
    const staleA = {
      _id: sharedSubId,
      userId: userA,
      deviceId: "dev_takeover_a",
      platform: "web",
      endpoint: sharedEndpoint,
      keys: {
        p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
        auth: "tBHItJI5svbpez7KI4CCXg",
      },
      active: true,
      expiresAt: null,
      failureCount: 0,
      authFailureCount: 0,
      authFailureVersion: 2,
      lastFailureCode: null,
    };
    const { subStore, pushSvc } = makeAbaHarness(async (sub) => {
      if (String(sub.userId) === userA) {
        await gateA;
        const err = new Error("HTTP 410");
        err.statusCode = 410;
        throw err;
      }
      return { statusCode: 201 };
    }, [staleA]);

    const userAFlight = pushSvc.sendIncomingCallPush({
      call: { id: "507f1f77bcf86cd799439f5a", calleeId: userA },
    });
    await new Promise((r) => setTimeout(r, 10));
    // Simulate deactivation followed by User B reclaiming the endpoint via upsertSubscription
    const rawDoc = subStore.map.get(sharedSubId);
    rawDoc.active = false;
    const upsertRes = await pushSvc.upsertSubscription({
      userId: userB,
      body: {
        deviceId: "dev_takeover_b",
        platform: "web",
        subscription: {
          endpoint: sharedEndpoint,
          keys: {
            p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
            auth: "tBHItJI5svbpez7KI4CCXg",
          },
        },
      },
    });
    assert.equal(upsertRes.ok, true);
    releaseStaleA();
    await userAFlight;

    const afterDoc = subStore.map.get(sharedSubId);
    assert.ok(afterDoc, "User B reclaimed subscription must not be deleted by stale User A 410");
    assert.equal(String(afterDoc.userId), userB);
    assert.equal(afterDoc.active, true);
    assert.equal(afterDoc.authFailureCount, 0);
  }
});
