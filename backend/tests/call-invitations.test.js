process.env.JWT_SECRET =
  process.env.JWT_SECRET || "test_jwt_secret_for_calling_suite_32!";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const User = require("../models/User");
const CallSession = require("../models/CallSession");
const {
  CALL_STATUSES,
  CALL_TYPES,
} = CallSession;
const {
  getCallInviteTimeoutMs,
  getSafeCallSession,
  validateInvitePayload,
  validateCallActionPayload,
  parseCallHistoryQuery,
  expireTimedOutCallSessions,
  createCallInvitation,
  acceptCallInvitation,
  rejectCallInvitation,
  cancelCallInvitation,
} = require("../services/callSessions");
const {
  app,
  io,
  createToken,
  createRoomToken,
  presenceRegistry,
  socketAuthMiddleware,
  handleSocketConnection,
  sweepExpiredCallInvitations,
  callInviteRateLimits,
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

function createFakeSocket({ id, token = null, roomToken = null } = {}) {
  const handlers = new Map();
  const emitted = [];
  const joinedRooms = new Set();

  return {
    id,
    handshake: {
      auth: {
        ...(token ? { token } : {}),
        ...(roomToken ? { roomToken } : {}),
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
      if (fn) return fn(...args);
      return undefined;
    },
  };
}

async function runIoAuth(socket) {
  await new Promise((resolve, reject) => {
    socketAuthMiddleware(socket, (err) => (err ? reject(err) : resolve()));
  });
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

function createInMemoryCallStore(initialDocs = []) {
  const docs = new Map();
  let idCounter = 1;
  for (const d of initialDocs) {
    docs.set(String(d._id), { ...d });
  }

  function nextObjectId() {
    const hex = String(idCounter++).padStart(24, "0");
    return hex;
  }

  function matchesFilter(doc, filter = {}) {
    for (const [key, cond] of Object.entries(filter)) {
      if (key === "$or") {
        if (!cond.some((sub) => matchesFilter(doc, sub))) return false;
        continue;
      }
      const val = doc[key];
      if (cond && typeof cond === "object" && !Array.isArray(cond) && !(cond instanceof Date)) {
        if ("$in" in cond) {
          if (!cond.$in.some((item) => String(item) === String(val))) return false;
        }
        if ("$ne" in cond) {
          if (String(val) === String(cond.$ne)) return false;
        }
        if ("$gt" in cond) {
          if (!(val instanceof Date ? val : new Date(val) > cond.$gt)) return false;
          if (!(new Date(val) > cond.$gt)) return false;
        }
        if ("$lte" in cond) {
          if (!(new Date(val) <= cond.$lte)) return false;
        }
        if ("$lt" in cond) {
          if (!(new Date(val) < cond.$lt)) return false;
        }
      } else if (String(val) !== String(cond)) {
        return false;
      }
    }
    return true;
  }

  function makeQuery(result) {
    let items = Array.isArray(result) ? result : result ? [result] : [];
    const chain = {
      select() {
        return chain;
      },
      sort(sortSpec) {
        if (sortSpec?.initiatedAt === -1) {
          items = [...items].sort(
            (a, b) => new Date(b.initiatedAt) - new Date(a.initiatedAt)
          );
        }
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
    docs,
    find(filter = {}) {
      const matched = Array.from(docs.values()).filter((d) => matchesFilter(d, filter));
      return makeQuery(matched);
    },
    findOne(filter = {}) {
      const matched = Array.from(docs.values()).find((d) => matchesFilter(d, filter)) || null;
      return makeQuery(matched);
    },
    async findById(id) {
      return docs.get(String(id)) || null;
    },
    async create(payload) {
      // Enforce partial unique ringing constraint per (callerId, calleeId)
      if (payload.status === "ringing") {
        const dup = Array.from(docs.values()).find(
          (d) =>
            d.status === "ringing" &&
            String(d.callerId) === String(payload.callerId) &&
            String(d.calleeId) === String(payload.calleeId)
        );
        if (dup) {
          throw Object.assign(new Error("E11000 duplicate key error"), { code: 11000 });
        }
      }
      const doc = {
        _id: nextObjectId(),
        rejectedAt: null,
        acceptedAt: null,
        cancelledAt: null,
        missedAt: null,
        endedAt: null,
        endedBy: null,
        endReason: "",
        calleeDeviceId: "",
        ...payload,
      };
      docs.set(String(doc._id), doc);
      return doc;
    },
    async findOneAndUpdate(filter, update) {
      const matched = Array.from(docs.values()).find((d) => matchesFilter(d, filter));
      if (!matched) return null;
      Object.assign(matched, update.$set || {});
      docs.set(String(matched._id), matched);
      return matched;
    },
  };
}

test("CallSession model validation, indexes, and safe serialization", async (t) => {
  const callerId = "507f1f77bcf86cd799439011";
  const calleeId = "507f1f77bcf86cd799439022";

  await t.test("accepts valid CallSession and rejects self-call, bad status, bad type, and invalid window", async () => {
    const now = new Date("2026-12-11T10:00:00Z");
    const valid = new CallSession({
      callerId,
      calleeId,
      status: "ringing",
      callType: "audio",
      initiatedAt: now,
      expiresAt: new Date(now.getTime() + 30000),
    });
    await valid.validate();

    const selfCall = new CallSession({
      callerId,
      calleeId: callerId,
      expiresAt: new Date(now.getTime() + 30000),
    });
    await assert.rejects(() => selfCall.validate(), /Caller and callee must be different/);

    const badStatus = new CallSession({
      callerId,
      calleeId,
      status: "bogus_status",
      expiresAt: new Date(now.getTime() + 30000),
    });
    await assert.rejects(() => badStatus.validate());

    const badType = new CallSession({
      callerId,
      calleeId,
      callType: "pstn",
      expiresAt: new Date(now.getTime() + 30000),
    });
    await assert.rejects(() => badType.validate());

    const badWindow = new CallSession({
      callerId,
      calleeId,
      initiatedAt: now,
      expiresAt: now,
    });
    await assert.rejects(() => badWindow.validate(), /after initiatedAt/);

    assert.ok(CALL_STATUSES.includes("missed"));
    assert.deepEqual(CALL_TYPES, ["audio"]);
  });

  await t.test("defines required history/active/ringing indexes with NO TTL expiration deletion", () => {
    const indexes = CallSession.schema.indexes();
    assert.ok(indexes.some(([f]) => f.callerId === 1 && f.initiatedAt === -1));
    assert.ok(indexes.some(([f]) => f.calleeId === 1 && f.initiatedAt === -1));
    assert.ok(indexes.some(([f]) => f.status === 1 && f.expiresAt === 1));
    assert.ok(
      indexes.some(
        ([f, o]) =>
          f.callerId === 1 &&
          f.calleeId === 1 &&
          o.unique === true &&
          o.partialFilterExpression?.status === "ringing"
      )
    );
    const hasTtl = indexes.some(([, o]) => o && o.expireAfterSeconds !== undefined);
    assert.equal(hasTtl, false, "CallSession history must never be deleted by TTL indexes");
  });

  await t.test("getSafeCallSession and validators strip sensitive fields and enforce bounds", () => {
    const safe = getSafeCallSession({
      _id: "507f1f77bcf86cd799439081",
      callerId,
      calleeId,
      callerDeviceId: "secret_device_1",
      calleeDeviceId: "secret_device_2",
      status: "ringing",
      callType: "audio",
      initiatedAt: new Date("2026-12-11T10:00:00Z"),
      expiresAt: new Date("2026-12-11T10:00:30Z"),
      metadata: {
        callerTag: "rishi",
        callerName: "Rishi",
        calleeTag: "alex",
        calleeName: "Alex",
      },
      __v: 0,
    });

    assert.equal(safe.callerDeviceId, undefined);
    assert.equal(safe.calleeDeviceId, undefined);
    assert.equal(safe.__v, undefined);
    assert.equal(safe.caller.displayTag, "@rishi");
    assert.equal(safe.callee.displayTag, "@alex");

    assert.equal(validateInvitePayload({ targetUserId: "bad" }).valid, false);
    assert.equal(validateInvitePayload({ targetUserId: calleeId, callType: "pstn" }).valid, false);
    assert.equal(validateInvitePayload({ targetUserId: calleeId }).valid, true);
    assert.equal(validateCallActionPayload({ callId: "bad" }).valid, false);
    assert.equal(parseCallHistoryQuery({ limit: "999" }).limit, 50);
    assert.equal(parseCallHistoryQuery({ before: "not-a-date" }).valid, false);
    assert.ok(getCallInviteTimeoutMs() >= 5000);
  });
});

test("Call invitation lifecycle, transitions, races, and deterministic timeouts", async (t) => {
  const aliceId = "507f1f77bcf86cd799439011";
  const bobId = "507f1f77bcf86cd799439022";
  const charlieId = "507f1f77bcf86cd799439033";

  await t.test("invite rejects offline, self-call, missing user, and duplicate invitations cleanly", async () => {
    const store = createInMemoryCallStore();
    presenceRegistry.clear();
    const restoreCall = stubMethods(CallSession, store);
    const restoreUser = stubMethods(User, {
      findById: async (id) => {
        if (id === aliceId) return { _id: aliceId, name: "Alice", tag: "alice" };
        if (id === bobId) return { _id: bobId, name: "Bob", tag: "bob" };
        if (id === charlieId) return { _id: charlieId, name: "Charlie", tag: "charlie" };
        if (id === "507f1f77bcf86cd799439088") {
          return { _id: "507f1f77bcf86cd799439088", name: "Rate Tester", tag: "ratetester" };
        }
        return null;
      },
    });

    try {
      const t0 = new Date("2026-12-11T10:00:00Z");

      // Self-call
      const selfRes = await createCallInvitation({
        callerId: aliceId,
        targetUserId: aliceId,
        presenceRegistry,
        now: t0,
      });
      assert.equal(selfRes.code, "SELF_CALL");

      // Offline user
      const offlineRes = await createCallInvitation({
        callerId: aliceId,
        targetUserId: bobId,
        presenceRegistry,
        now: t0,
      });
      assert.equal(offlineRes.code, "USER_OFFLINE");

      // Missing target user
      const missingRes = await createCallInvitation({
        callerId: aliceId,
        targetUserId: "507f1f77bcf86cd799439099",
        presenceRegistry,
        now: t0,
      });
      assert.equal(missingRes.code, "INVALID_TARGET");

      // Bring Bob online, invite succeeds
      presenceRegistry.registerConnection({
        userId: bobId,
        deviceId: "bob_win",
        platform: "windows",
        socketId: "sock_bob_win",
      });
      const okRes = await createCallInvitation({
        callerId: aliceId,
        callerDeviceId: "alice_web",
        targetUserId: bobId,
        clientRequestId: "req_abc_1",
        presenceRegistry,
        now: t0,
        timeoutMs: 30000,
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.session.status, "ringing");

      // Idempotent clientRequestId replay returns same session
      const replayRes = await createCallInvitation({
        callerId: aliceId,
        targetUserId: bobId,
        clientRequestId: "req_abc_1",
        presenceRegistry,
        now: t0,
      });
      assert.equal(replayRes.ok, true);
      assert.equal(replayRes.deduplicated, true);
      assert.equal(String(replayRes.session._id), String(okRes.session._id));

      // Second separate invitation while ringing returns DUPLICATE_INVITATION
      const dupRes = await createCallInvitation({
        callerId: aliceId,
        targetUserId: bobId,
        clientRequestId: "req_abc_2",
        presenceRegistry,
        now: t0,
      });
      assert.equal(dupRes.ok, false);
      assert.equal(dupRes.code, "DUPLICATE_INVITATION");
    } finally {
      presenceRegistry.clear();
      restoreUser();
      restoreCall();
    }
  });

  await t.test("authorization & state machine enforce accept/reject/cancel roles and concurrency races", async () => {
    const store = createInMemoryCallStore();
    presenceRegistry.clear();
    const restoreCall = stubMethods(CallSession, store);
    const restoreUser = stubMethods(User, {
      findById: async (id) => {
        if (id === aliceId) return { _id: aliceId, name: "Alice", tag: "alice" };
        if (id === bobId) return { _id: bobId, name: "Bob", tag: "bob" };
        return null;
      },
    });

    try {
      const t0 = new Date("2026-12-11T10:00:00Z");
      presenceRegistry.registerConnection({
        userId: bobId,
        deviceId: "bob_android",
        platform: "android",
        socketId: "s_bob_a",
      });

      // 1. Concurrent dual accept from two callee devices -> exactly one winner
      const inv1 = await createCallInvitation({
        callerId: aliceId,
        targetUserId: bobId,
        presenceRegistry,
        now: t0,
      });
      const callId1 = String(inv1.session._id);

      // Caller cannot accept; unrelated cannot accept
      assert.equal(
        (await acceptCallInvitation({ callId: callId1, userId: aliceId, now: t0 })).code,
        "NOT_CALL_PARTICIPANT"
      );
      assert.equal(
        (await acceptCallInvitation({ callId: callId1, userId: charlieId, now: t0 })).code,
        "NOT_CALL_PARTICIPANT"
      );

      // Callee cannot cancel
      assert.equal(
        (await cancelCallInvitation({ callId: callId1, userId: bobId, now: t0 })).code,
        "NOT_CALL_PARTICIPANT"
      );

      const [winA, winB] = await Promise.all([
        acceptCallInvitation({ callId: callId1, userId: bobId, calleeDeviceId: "bob_win", now: t0 }),
        acceptCallInvitation({ callId: callId1, userId: bobId, calleeDeviceId: "bob_android", now: t0 }),
      ]);
      const okCount = [winA, winB].filter((r) => r.ok).length;
      const failCount = [winA, winB].filter((r) => !r.ok && r.code === "INVALID_CALL_STATE").length;
      assert.equal(okCount, 1);
      assert.equal(failCount, 1);

      // Accepted call CANNOT be cancelled or rejected afterward
      assert.equal(
        (await cancelCallInvitation({ callId: callId1, userId: aliceId, now: t0 })).code,
        "INVALID_CALL_STATE"
      );
      assert.equal(
        (await rejectCallInvitation({ callId: callId1, userId: bobId, now: t0 })).code,
        "INVALID_CALL_STATE"
      );

      // End call1 cleanly for next invites
      store.docs.get(callId1).status = "ended";

      // 2. Reject flow prevents subsequent accept
      const inv2 = await createCallInvitation({
        callerId: aliceId,
        targetUserId: bobId,
        presenceRegistry,
        now: t0,
      });
      const callId2 = String(inv2.session._id);
      assert.equal(
        (await rejectCallInvitation({ callId: callId2, userId: aliceId, now: t0 })).code,
        "NOT_CALL_PARTICIPANT"
      );
      const rejRes = await rejectCallInvitation({
        callId: callId2,
        userId: bobId,
        reason: "busy",
        now: t0,
      });
      assert.equal(rejRes.ok, true);
      assert.equal(rejRes.session.status, "rejected");
      assert.equal(rejRes.session.endReason, "busy");
      assert.equal(
        (await acceptCallInvitation({ callId: callId2, userId: bobId, now: t0 })).code,
        "INVALID_CALL_STATE"
      );

      // 3. Cancel racing accept has exactly one winner
      const inv3 = await createCallInvitation({
        callerId: aliceId,
        targetUserId: bobId,
        presenceRegistry,
        now: t0,
      });
      const callId3 = String(inv3.session._id);
      const [cancelR, acceptR] = await Promise.all([
        cancelCallInvitation({ callId: callId3, userId: aliceId, now: t0 }),
        acceptCallInvitation({ callId: callId3, userId: bobId, now: t0 }),
      ]);
      assert.equal([cancelR.ok, acceptR.ok].filter(Boolean).length, 1);

      // 4. Expiration transitions ringing -> missed, is idempotent, and beats late accept
      if (store.docs.get(callId3).status === "accepted") {
        store.docs.get(callId3).status = "ended";
      }
      const inv4 = await createCallInvitation({
        callerId: aliceId,
        targetUserId: bobId,
        presenceRegistry,
        now: t0,
        timeoutMs: 30000,
      });
      const callId4 = String(inv4.session._id);
      const tExpired = new Date(t0.getTime() + 31000);

      // Accept racing past expiration triggers CALL_EXPIRED and transitions to missed
      const lateAccept = await acceptCallInvitation({
        callId: callId4,
        userId: bobId,
        now: tExpired,
      });
      assert.equal(lateAccept.ok, false);
      assert.equal(lateAccept.code, "CALL_EXPIRED");
      assert.equal(lateAccept.expiredSession.status, "missed");

      // Idempotent second sweep emits zero duplicate transitions
      const secondSweep = await expireTimedOutCallSessions(tExpired);
      assert.equal(secondSweep.length, 0);
    } finally {
      presenceRegistry.clear();
      restoreUser();
      restoreCall();
    }
  });

  await t.test("concurrent cross-pair mutual invites (A->B vs B->A and C->B) resolve with single ringing session", async () => {
    const store = createInMemoryCallStore();
    presenceRegistry.clear();
    const restoreCall = stubMethods(CallSession, store);
    const restoreUser = stubMethods(User, {
      findById: async (id) => {
        if (id === aliceId) return { _id: aliceId, name: "Alice", tag: "alice" };
        if (id === bobId) return { _id: bobId, name: "Bob", tag: "bob" };
        if (id === charlieId) return { _id: charlieId, name: "Charlie", tag: "charlie" };
        return null;
      },
    });

    try {
      const t0 = new Date("2026-12-11T10:00:00Z");
      presenceRegistry.registerConnection({ userId: aliceId, deviceId: "a_web", platform: "web", socketId: "sa" });
      presenceRegistry.registerConnection({ userId: bobId, deviceId: "b_web", platform: "web", socketId: "sb" });
      presenceRegistry.registerConnection({ userId: charlieId, deviceId: "c_web", platform: "web", socketId: "sc" });

      // Simultaneous A->B and B->A mutual glare + C->B overlapping invite
      const [ab, ba, cb] = await Promise.all([
        createCallInvitation({ callerId: aliceId, targetUserId: bobId, presenceRegistry, now: t0 }),
        createCallInvitation({ callerId: bobId, targetUserId: aliceId, presenceRegistry, now: t0 }),
        createCallInvitation({ callerId: charlieId, targetUserId: bobId, presenceRegistry, now: t0 }),
      ]);

      const winners = [ab, ba, cb].filter((r) => r.ok);
      const losers = [ab, ba, cb].filter((r) => !r.ok);
      assert.equal(winners.length, 1);
      assert.equal(losers.length, 2);
      assert.equal(losers.every((r) => r.code === "INVALID_CALL_STATE"), true);
    } finally {
      presenceRegistry.clear();
      restoreUser();
      restoreCall();
    }
  });
});

test("Socket.IO call handlers, multi-device scoping, disconnect persistence, rate limiting & history API", async (t) => {
  const aliceId = "507f1f77bcf86cd799439011";
  const bobId = "507f1f77bcf86cd799439022";
  const charlieId = "507f1f77bcf86cd799439033";

  const aliceToken = createToken(aliceId);
  const bobToken = createToken(bobId);
  const charlieToken = createToken(charlieId);
  const guestToken = createRoomToken({
    participantId: "part_guest",
    roomId: "507f1f77bcf86cd799439055",
    role: "guest",
  });

  await t.test("Socket handlers enforce guest isolation, impersonation blocks, scoped rooms, disconnect persistence & rate limits", async () => {
    const store = createInMemoryCallStore();
    presenceRegistry.clear();
    callInviteRateLimits.clear();
    const roomEvents = [];

    const restoreCall = stubMethods(CallSession, store);
    const restoreUser = stubMethods(User, {
      findById: async (id) => {
        if (id === aliceId) return { _id: aliceId, name: "Alice", tag: "alice" };
        if (id === bobId) return { _id: bobId, name: "Bob", tag: "bob" };
        if (id === charlieId) return { _id: charlieId, name: "Charlie", tag: "charlie" };
        if (id === "507f1f77bcf86cd799439088") {
          return { _id: "507f1f77bcf86cd799439088", name: "Rate Tester", tag: "ratetester" };
        }
        return null;
      },
    });
    const restoreIo = stubMethods(io, {
      to: (room) => ({
        emit(event, payload) {
          roomEvents.push({ room, event, payload });
        },
      }),
    });

    try {
      const guestSock = createFakeSocket({ id: "s_guest", roomToken: guestToken });
      await runIoAuth(guestSock);
      handleSocketConnection(guestSock);

      const unauthSock = createFakeSocket({ id: "s_unauth" });
      handleSocketConnection(unauthSock);

      const aliceSock = createFakeSocket({ id: "s_alice", token: aliceToken });
      await runIoAuth(aliceSock);
      handleSocketConnection(aliceSock);

      const bobSock1 = createFakeSocket({ id: "s_bob_1", token: bobToken });
      await runIoAuth(bobSock1);
      handleSocketConnection(bobSock1);

      const bobSock2 = createFakeSocket({ id: "s_bob_2", token: bobToken });
      await runIoAuth(bobSock2);
      handleSocketConnection(bobSock2);

      // Guest and unauthenticated cannot invite, accept, reject, or cancel
      for (const evt of ["call:invite", "call:accept", "call:reject", "call:cancel"]) {
        const guestAck = await new Promise((resolve) =>
          guestSock.trigger(evt, { targetUserId: bobId, callId: aliceId }, resolve)
        );
        assert.equal(guestAck.code, "GUEST_NOT_ALLOWED");

        const unauthAck = await new Promise((resolve) =>
          unauthSock.trigger(evt, { targetUserId: bobId, callId: aliceId }, resolve)
        );
        assert.equal(unauthAck.code, "UNAUTHENTICATED");
      }

      // Spoofed callerId in payload cannot impersonate Charlie
      const inviteAck = await new Promise((resolve) =>
        aliceSock.trigger(
          "call:invite",
          { callerId: charlieId, userId: charlieId, targetUserId: bobId },
          resolve
        )
      );
      assert.equal(inviteAck.ok, true);
      assert.equal(inviteAck.call.callerId, aliceId);
      assert.equal(inviteAck.call.calleeId, bobId);

      // Scoped delivery: outgoing -> user:alice, incoming -> user:bob, ZERO to charlie or guest
      assert.equal(
        roomEvents.some((e) => e.room === `user:${aliceId}` && e.event === "call:outgoing"),
        true
      );
      assert.equal(
        roomEvents.some((e) => e.room === `user:${bobId}` && e.event === "call:incoming"),
        true
      );
      assert.equal(
        roomEvents.some((e) => e.room === `user:${charlieId}`),
        false
      );

      // Disconnecting Bob's first socket does NOT cancel the invitation; second socket still accepts!
      bobSock1.disconnected = true;
      bobSock1.trigger("disconnect");
      assert.equal(store.docs.get(inviteAck.call.id).status, "ringing");

      const acceptAck = await new Promise((resolve) =>
        bobSock2.trigger("call:accept", { callId: inviteAck.call.id }, resolve)
      );
      assert.equal(acceptAck.ok, true);
      assert.equal(acceptAck.call.status, "accepted");
      assert.equal(
        roomEvents.some((e) => e.room === `user:${bobId}` && e.event === "call:accepted"),
        true
      );

      // Startup recovery test: inject an expired ringing session before calling sweepExpiredCallInvitations
      const pastInitiated = new Date(Date.now() - 40_000);
      const pastExpires = new Date(Date.now() - 10_000);
      await store.create({
        callerId: charlieId,
        calleeId: aliceId,
        status: "ringing",
        callType: "audio",
        initiatedAt: pastInitiated,
        expiresAt: pastExpires,
        metadata: { callerTag: "charlie", callerName: "Charlie", calleeTag: "alice", calleeName: "Alice" },
      });

      const recovered = await sweepExpiredCallInvitations({ force: true });
      assert.equal(recovered.length, 1);
      assert.equal(recovered[0].status, "missed");
      assert.equal(
        roomEvents.some((e) => e.room === `user:${charlieId}` && e.event === "call:ended"),
        true
      );

      // Rate limit check on call:invite (10 invites per minute per user)
      const rateUser = "507f1f77bcf86cd799439088";
      const rateSock = createFakeSocket({ id: "s_rate", token: createToken(rateUser) });
      await runIoAuth(rateSock);
      handleSocketConnection(rateSock);

      // Send 10 failed offline invites (valid format hits invite rate limiter after auth+shape)
      for (let i = 0; i < 10; i += 1) {
        const ack = await new Promise((resolve) =>
          rateSock.trigger("call:invite", { targetUserId: charlieId }, resolve)
        );
        assert.equal(ack.code, "USER_OFFLINE");
      }
      const rateLimitedAck = await new Promise((resolve) =>
        rateSock.trigger("call:invite", { targetUserId: charlieId }, resolve)
      );
      assert.equal(rateLimitedAck.code, "RATE_LIMITED");
    } finally {
      presenceRegistry.clear();
      callInviteRateLimits.clear();
      restoreIo();
      restoreUser();
      restoreCall();
    }
  });

  await t.test("GET /api/calls/history enforces auth, caller/callee ownership, bounds, and sanitization", async () => {
    const store = createInMemoryCallStore([
      {
        _id: "507f1f77bcf86cd799439101",
        callerId: aliceId,
        calleeId: bobId,
        callerDeviceId: "secret_dev",
        status: "ended",
        callType: "audio",
        initiatedAt: new Date("2026-12-11T09:00:00Z"),
        expiresAt: new Date("2026-12-11T09:00:30Z"),
      },
      {
        _id: "507f1f77bcf86cd799439102",
        callerId: bobId,
        calleeId: charlieId,
        status: "missed",
        callType: "audio",
        initiatedAt: new Date("2026-12-11T10:00:00Z"),
        expiresAt: new Date("2026-12-11T10:00:30Z"),
      },
    ]);
    const restoreCall = stubMethods(CallSession, store);

    try {
      await withServer(async (baseUrl) => {
        const unauth = await fetch(`${baseUrl}/api/calls/history`);
        assert.equal(unauth.status, 401);

        const guest = await fetch(`${baseUrl}/api/calls/history`, {
          headers: { Authorization: `Bearer ${guestToken}` },
        });
        assert.equal(guest.status, 401);

        const badLimit = await fetch(`${baseUrl}/api/calls/history?limit=-5`, {
          headers: { Authorization: `Bearer ${aliceToken}` },
        });
        assert.equal(badLimit.status, 400);

        // Alice only sees call 101 (NOT Bob<->Charlie call 102)
        const aliceRes = await fetch(`${baseUrl}/api/calls/history`, {
          headers: { Authorization: `Bearer ${aliceToken}` },
        });
        const aliceData = await aliceRes.json();
        assert.equal(aliceRes.status, 200);
        assert.equal(aliceData.count, 1);
        assert.equal(aliceData.calls[0].id, "507f1f77bcf86cd799439101");
        assert.equal(aliceData.calls[0].callerDeviceId, undefined);

        // Bob sees both 102 then 101 descending
        const bobRes = await fetch(`${baseUrl}/api/calls/history?limit=1`, {
          headers: { Authorization: `Bearer ${bobToken}` },
        });
        const bobData = await bobRes.json();
        assert.equal(bobRes.status, 200);
        assert.equal(bobData.count, 1);
        assert.equal(bobData.calls[0].id, "507f1f77bcf86cd799439102");
      });
    } finally {
      restoreCall();
    }
  });
});
