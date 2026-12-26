process.env.JWT_SECRET =
  process.env.JWT_SECRET || "test_jwt_secret_for_ai_call_session_32!";

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const User = require("../models/User");
const Device = require("../models/Device");
const CallSession = require("../models/CallSession");
const {
  getSafeCallSession,
  createAiCallInvitation,
  acceptCallInvitation,
  rejectCallInvitation,
  cancelCallInvitation,
  hangupCallSession,
  terminateAiCallSession,
  authorizeCallSignaling,
} = require("../services/callSessions");
const {
  io,
  createToken,
  presenceRegistry,
  aiMediaBridge,
  socketAuthMiddleware,
  handleSocketConnection,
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
      if (fn) return fn(...args);
      return undefined;
    },
  };
}

test("CallSession supports callerType: 'ai' non-human participants without violating human validation or TTL invariants", async () => {
  const sponsorId = new mongoose.Types.ObjectId();
  const recipientId = new mongoose.Types.ObjectId();
  const schedId = new mongoose.Types.ObjectId();
  const now = new Date();

  const validAiSession = new CallSession({
    callerType: "ai",
    callerId: null,
    calleeId: recipientId,
    onBehalfOfUserId: sponsorId,
    scheduledAiCallId: schedId,
    aiAgent: {
      agentKey: "callbuddy_ai",
      displayName: "CallBuddy AI",
      mode: "conversational",
      voiceId: "warm",
    },
    initiatedAt: now,
    expiresAt: new Date(now.getTime() + 30_000),
    metadata: {
      callerTag: "callbuddy",
      callerName: "CallBuddy AI",
      sponsoredByTag: "rishi",
      sponsoredByName: "Rishi",
      calleeTag: "alex",
      calleeName: "Alex",
    },
  });
  await validAiSession.validate();

  const safe = getSafeCallSession(validAiSession);
  assert.equal(safe.callerType, "ai");
  assert.equal(safe.callerId, null);
  assert.equal(safe.caller.displayTag, "@callbuddy");
  assert.equal(safe.caller.name, "CallBuddy AI");
  assert.equal(safe.onBehalfOf.displayTag, "@rishi");
  assert.equal(safe.scheduledAiCallId, String(schedId));

  // Self-sponsor rejected
  const selfAi = new CallSession({
    callerType: "ai",
    callerId: null,
    calleeId: recipientId,
    onBehalfOfUserId: recipientId,
    initiatedAt: now,
    expiresAt: new Date(now.getTime() + 30_000),
  });
  await assert.rejects(() => selfAi.validate(), /Sponsor and callee must be different users/);

  // Human CallSession still requires callerId
  const missingHumanCaller = new CallSession({
    callerType: "human",
    calleeId: recipientId,
    initiatedAt: now,
    expiresAt: new Date(now.getTime() + 30_000),
  });
  await assert.rejects(() => missingHumanCaller.validate(), /callerId.*required/i);

  const indexes = CallSession.schema.indexes();
  assert.equal(indexes.some(([, opts]) => opts.expireAfterSeconds !== undefined), false);
  assert.ok(
    indexes.some(
      ([fields, opts]) =>
        fields.scheduledAiCallId === 1 &&
        opts.unique === true &&
        opts.partialFilterExpression?.scheduledAiCallId?.$type === "objectId"
    )
  );
});

test("AI CallSession concurrency allows independent recipients simultaneously and bridges Socket.IO signaling safely", async () => {
  const sponsorId = new mongoose.Types.ObjectId();
  const aliceId = new mongoose.Types.ObjectId();
  const bobId = new mongoose.Types.ObjectId();
  const schedAlice = new mongoose.Types.ObjectId();
  const schedBob = new mongoose.Types.ObjectId();

  const docs = new Map();
  const users = new Map([
    [String(sponsorId), { _id: sponsorId, tag: "rishi", name: "Rishi" }],
    [String(aliceId), { _id: aliceId, tag: "alice", name: "Alice" }],
    [String(bobId), { _id: bobId, tag: "bob", name: "Bob" }],
  ]);

  const restoreUser = stubMethods(User, {
    findById(id) {
      return {
        select() {
          return {
            async lean() {
              return users.get(String(id)) || null;
            },
          };
        },
      };
    },
  });

  function matchesFilter(doc, filter) {
    if (!filter) return true;
    for (const [key, val] of Object.entries(filter)) {
      if (key === "$ne" || key === "$or") continue;
      if (key === "_id") {
        if (val && typeof val === "object" && val.$ne !== undefined) {
          if (String(doc._id) === String(val.$ne)) return false;
        } else if (String(doc._id) !== String(val)) {
          return false;
        }
      } else if (key === "status") {
        if (val && typeof val === "object" && Array.isArray(val.$in)) {
          if (!val.$in.includes(doc.status)) return false;
        } else if (doc.status !== val) {
          return false;
        }
      } else if (key === "expiresAt" && val && typeof val === "object") {
        if (val.$gt && !(doc.expiresAt > val.$gt)) return false;
        if (val.$lte && !(doc.expiresAt <= val.$lte)) return false;
      } else if (val === null) {
        if (doc[key] !== null && doc[key] !== undefined) return false;
      } else if (String(doc[key] ?? "") !== String(val)) {
        return false;
      }
    }
    if (Array.isArray(filter.$or)) {
      const anyMatch = filter.$or.some((clause) => matchesFilter(doc, clause));
      if (!anyMatch) return false;
    }
    return true;
  }

  const restoreCallSession = stubMethods(CallSession, {
    async create(payload) {
      const doc = {
        _id: new mongoose.Types.ObjectId(),
        ...payload,
        endedAt: null,
        endedBy: null,
        endReason: "",
      };
      docs.set(String(doc._id), doc);
      return doc;
    },
    async findById(id) {
      return docs.get(String(id)) || null;
    },
    async findOne(filter) {
      for (const doc of docs.values()) {
        if (matchesFilter(doc, filter)) return doc;
      }
      return null;
    },
    async find(filter) {
      const out = [];
      for (const doc of docs.values()) {
        if (matchesFilter(doc, filter)) out.push(doc);
      }
      return out;
    },
    async findOneAndUpdate(filter, update) {
      for (const doc of docs.values()) {
        if (matchesFilter(doc, filter)) {
          Object.assign(doc, update.$set || {});
          return doc;
        }
      }
      return null;
    },
  });

  const restoreDevice = stubMethods(Device, {
    async findOne({ deviceId }) {
      if (deviceId === "device-alice-0001") {
        return {
          deviceId: "device-alice-0001",
          userId: aliceId,
          isActive: true,
          platform: "web",
        };
      }
      return null;
    },
  });

  const emittedRooms = [];
  const restoreIo = stubMethods(io, {
    to(room) {
      return {
        emit(event, payload) {
          emittedRooms.push({ room, event, payload });
        },
      };
    },
  });

  presenceRegistry.registerConnection({
    userId: String(aliceId),
    deviceId: "device-alice-0001",
    socketId: "sock_alice",
  });
  presenceRegistry.registerConnection({
    userId: String(bobId),
    deviceId: "device-bob-0001",
    socketId: "sock_bob",
  });

  try {
    // 1. Concurrent AI invitations to Alice and Bob both succeed without callerId: null collisions
    const invA = await createAiCallInvitation({
      scheduledAiCallId: schedAlice,
      onBehalfOfUserId: sponsorId,
      recipientUserId: aliceId,
      aiAgent: { mode: "conversational", voiceId: "warm" },
      presenceRegistry,
    });
    const invB = await createAiCallInvitation({
      scheduledAiCallId: schedBob,
      onBehalfOfUserId: sponsorId,
      recipientUserId: bobId,
      aiAgent: { mode: "scripted_reminder", voiceId: "default" },
      presenceRegistry,
    });
    assert.equal(invA.ok, true);
    assert.equal(invB.ok, true);

    const callIdA = String(invA.session._id);
    const callIdB = String(invB.session._id);

    // Register Socket.IO AI media bridge session for Alice's call
    const bridgeEvents = [];
    aiMediaBridge.registerSession(callIdA, {
      onAccepted: (p) => bridgeEvents.push({ type: "accepted", p }),
      onRejected: (p) => bridgeEvents.push({ type: "rejected", p }),
      onEnded: (p) => bridgeEvents.push({ type: "ended", p }),
      onSignal: (s) => bridgeEvents.push({ type: "signal", s }),
    });

    // Callee cannot cancel using call:cancel
    const cancelAttempt = await cancelCallInvitation({
      callId: callIdA,
      userId: String(aliceId),
    });
    assert.equal(cancelAttempt.ok, false);
    assert.equal(cancelAttempt.code, "NOT_CALL_PARTICIPANT");

    // 2. Connect Alice via Socket.IO handlers and accept + signal + hangup
    const aliceSocket = createFakeSocket({
      id: "sock_alice_live",
      token: createToken(String(aliceId)),
      deviceId: "device-alice-0001",
    });
    await new Promise((resolve, reject) => {
      socketAuthMiddleware(aliceSocket, (err) => (err ? reject(err) : resolve()));
    });
    handleSocketConnection(aliceSocket);

    await new Promise((resolve) => {
      aliceSocket.trigger("call:accept", { callId: callIdA }, (ack) => resolve(ack));
    });

    // Bob can also accept concurrently without colliding on callerId: null!
    const bobAccept = await acceptCallInvitation({
      callId: callIdB,
      userId: String(bobId),
      calleeDeviceId: "device-bob-0001",
    });
    assert.equal(bobAccept.ok, true);

    // Relay answer & ICE candidate from Alice -> aiMediaBridge (never to user:null)
    await new Promise((resolve) => {
      aliceSocket.trigger(
        "call:signal:answer",
        {
          callId: callIdA,
          description: { type: "answer", sdp: "v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n" },
        },
        (ack) => {
          assert.equal(ack.ok, true);
          resolve();
        }
      );
    });
    await new Promise((resolve) => {
      aliceSocket.trigger(
        "call:signal:ice-candidate",
        {
          callId: callIdA,
          candidate: { candidate: "candidate:1 1 udp 2122260223 127.0.0.1 50000 typ host", sdpMid: "0" },
        },
        (ack) => {
          assert.equal(ack.ok, true);
          resolve();
        }
      );
    });

    assert.equal(emittedRooms.some((e) => e.room === "user:null"), false);
    assert.ok(bridgeEvents.some((e) => e.type === "accepted"));
    assert.ok(bridgeEvents.some((e) => e.type === "signal" && e.s.type === "answer"));
    assert.ok(bridgeEvents.some((e) => e.type === "signal" && e.s.type === "ice-candidate"));

    // Authorize signaling directly returns targetIsAi: true and null recipientUserId
    const sigAuth = await authorizeCallSignaling({
      callId: callIdA,
      userId: String(aliceId),
      socketDeviceId: "device-alice-0001",
    });
    assert.equal(sigAuth.ok, true);
    assert.equal(sigAuth.targetIsAi, true);
    assert.equal(sigAuth.recipientUserId, null);

    // Human hangup ends AI session and notifies bridge
    await new Promise((resolve) => {
      aliceSocket.trigger("call:hangup", { callId: callIdA, reason: "hangup" }, (ack) => {
        assert.equal(ack.ok, true);
        resolve();
      });
    });
    assert.ok(bridgeEvents.some((e) => e.type === "ended"));

    // Server-initiated termination on Bob's call works cleanly
    const termBob = await terminateAiCallSession({
      callId: callIdB,
      targetStatus: "ended",
      endReason: "ai_completed",
    });
    assert.equal(termBob.ok, true);
    assert.equal(termBob.session.status, "ended");
    assert.equal(termBob.session.endedBy, null);

    // Re-rejecting or re-hanging up terminal session fails / stays idempotent
    const rejectAfterEnd = await rejectCallInvitation({
      callId: callIdB,
      userId: String(bobId),
    });
    assert.equal(rejectAfterEnd.ok, false);

    // Human hangup on non-participant fails
    const alienHangup = await hangupCallSession({
      callId: callIdA,
      userId: String(sponsorId),
      reason: "hangup",
    });
    assert.equal(alienHangup.ok, false);
    assert.equal(alienHangup.code, "NOT_CALL_PARTICIPANT");
  } finally {
    aiMediaBridge.clear();
    presenceRegistry.unregisterConnection("sock_alice");
    presenceRegistry.unregisterConnection("sock_bob");
    presenceRegistry.unregisterConnection("sock_alice_live");
    restoreIo();
    restoreCallSession();
    restoreDevice();
    restoreUser();
  }
});
