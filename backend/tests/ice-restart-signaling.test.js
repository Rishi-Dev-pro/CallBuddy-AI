process.env.JWT_SECRET =
  process.env.JWT_SECRET || "test_jwt_secret_for_ice_restart_32_chars!";

const test = require("node:test");
const assert = require("node:assert/strict");

const CallSession = require("../models/CallSession");
const Device = require("../models/Device");
const {
  validateSdpSignalPayload,
  validateIceCandidatePayload,
} = require("../services/webrtcSignaling");
const {
  bindEndpoints,
  canConfirmMediaConnected,
  prepareSdpSignalEpoch,
  commitSdpSignalState,
  validateIceCandidateFence,
} = require("../services/callEndpoints");
const {
  io,
  createToken,
  presenceRegistry,
  ownedAcceptedCallSessions,
  callSignalRateLimits,
  callLifecycleRuntime,
  socketAuthMiddleware,
  handleSocketConnection,
} = require("../server");

function stubMethods(target, overrides) {
  const originals = [];
  for (const [key, fn] of Object.entries(overrides)) {
    if (typeof fn !== "function") continue;
    const hadOwn = Object.prototype.hasOwnProperty.call(target, key);
    originals.push({ key, hadOwn, value: target[key] });
    target[key] = fn;
  }
  return () => {
    for (const entry of originals) {
      if (entry.hadOwn) {
        target[entry.key] = entry.value;
      } else {
        delete target[entry.key];
      }
    }
  };
}

function makeSdp({ ufrag = "ufragA", pwd = "pwdSecretLongEnough1234", type = "offer" } = {}) {
  return [
    "v=0",
    "o=- 123456 2 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    `m=audio 9 UDP/TLS/RTP/SAVPF 111`,
    `a=ice-ufrag:${ufrag}`,
    `a=ice-pwd:${pwd}`,
    `a=mid:0`,
    `a=sendrecv`,
    `c=IN IP4 127.0.0.1`,
    `a=rtcp-mux`,
    type === "offer" ? "a=setup:actpass" : "a=setup:active",
    "",
  ].join("\r\n");
}

function createFakeSocket({ id, token, deviceId } = {}) {
  const handlers = new Map();
  const joinedRooms = new Set();
  const emitted = [];
  return {
    id,
    handshake: {
      auth: { token, ...(deviceId ? { deviceId } : {}) },
      headers: {},
    },
    data: {},
    rooms: joinedRooms,
    disconnected: false,
    emitted,
    disconnect(force) {
      this.disconnected = Boolean(force);
    },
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

test("ICE restart signaling schema validation enforces strict bounds & SDP credentials", () => {
  const callId = "507f1f77bcf86cd799439801";
  const sdp = makeSdp({ ufrag: "ufrag1", type: "offer" });

  // Valid ICE restart offer
  const okOffer = validateSdpSignalPayload(
    {
      callId,
      iceRestart: true,
      sdpEpoch: 0,
      extraSpoof: "drop_me",
      description: { type: "offer", sdp },
    },
    "offer"
  );
  assert.equal(okOffer.valid, true);
  assert.equal(okOffer.value.iceRestart, true);
  assert.equal(okOffer.value.sdpEpoch, 0);
  assert.equal("extraSpoof" in okOffer.value, false);

  // Reject malformed iceRestart or sdpEpoch
  for (const bad of [
    { callId, iceRestart: "true", sdpEpoch: 0, description: { type: "offer", sdp } },
    { callId, iceRestart: true, sdpEpoch: -1, description: { type: "offer", sdp } },
    { callId, iceRestart: true, sdpEpoch: 1.5, description: { type: "offer", sdp } },
    { callId, iceRestart: true, sdpEpoch: 1001, description: { type: "offer", sdp } },
    { callId, iceRestart: true, sdpEpoch: Number.NaN, description: { type: "offer", sdp } },
    { callId, iceRestart: true, sdpEpoch: "0", description: { type: "offer", sdp } },
    {
      callId,
      iceRestart: true,
      sdpEpoch: 0,
      description: { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n" },
    },
  ]) {
    const res = validateSdpSignalPayload(bad, "offer");
    assert.equal(res.valid, false, `Expected rejection for ${JSON.stringify(bad).slice(0, 90)}`);
  }

  // Forbid iceRestart: true on answers
  const answerWithRestart = validateSdpSignalPayload(
    {
      callId,
      iceRestart: true,
      sdpEpoch: 1,
      description: { type: "answer", sdp: makeSdp({ ufrag: "ufragAns", type: "answer" }) },
    },
    "answer"
  );
  assert.equal(answerWithRestart.valid, false);

  const candOk = validateIceCandidatePayload({
    callId,
    sdpEpoch: 1,
    spoofExtra: "remove_me",
    candidate: { candidate: "candidate:1 1 UDP 1 127.0.0.1 1000 typ host", usernameFragment: "ufrag1" },
  });
  assert.equal(candOk.valid, true);
  assert.equal("spoofExtra" in candOk.value, false);

  // Reject multi-m-line SDP missing per-section credentials & control-char candidate
  const badMultiSectionSdp = [
    "v=0",
    "o=- 1 1 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "m=audio 9 UDP/TLS/RTP/SAVPF 111",
    "a=ice-ufrag:ufrag1",
    "a=ice-pwd:pwdSecretLongEnough1234",
    "m=video 9 UDP/TLS/RTP/SAVPF 96",
    "a=ice-ufrag:ufrag2",
    "",
  ].join("\r\n");
  assert.equal(
    validateSdpSignalPayload(
      { callId, iceRestart: true, sdpEpoch: 0, description: { type: "offer", sdp: badMultiSectionSdp } },
      "offer"
    ).valid,
    false
  );
  // Reject duplicate a=ice-ufrag / a=ice-pwd parser differential and >8 m= section stuffing
  const dupAttrSdp = [
    "v=0",
    "o=- 1 1 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "m=audio 9 UDP/TLS/RTP/SAVPF 111",
    "a=ice-ufrag:u0A",
    "a=ice-ufrag:u1A",
    "a=ice-pwd:pwdSecretLongEnough1234",
    "",
  ].join("\r\n");
  assert.equal(
    validateSdpSignalPayload(
      { callId, iceRestart: true, sdpEpoch: 0, description: { type: "offer", sdp: dupAttrSdp } },
      "offer"
    ).valid,
    false
  );
  const nineSections = ["v=0", "o=- 1 1 IN IP4 127.0.0.1", "s=-", "t=0 0"];
  for (let i = 0; i < 9; i += 1) {
    nineSections.push(`m=audio ${9000 + i} UDP/TLS/RTP/SAVPF 111`, `a=ice-ufrag:uM${i}`, `a=ice-pwd:pwdM${i}longenough123`);
  }
  assert.equal(
    validateSdpSignalPayload(
      { callId, iceRestart: true, sdpEpoch: 0, description: { type: "offer", sdp: `${nineSections.join("\r\n")}\r\n` } },
      "offer"
    ).valid,
    false
  );
  for (const badCand of [
    { callId, sdpEpoch: -1, candidate: { candidate: "candidate:1" } },
    { callId, sdpEpoch: 1001, candidate: { candidate: "candidate:1" } },
    { callId, sdpEpoch: "1", candidate: { candidate: "candidate:1" } },
    { callId, sdpEpoch: 1, candidate: { candidate: "candidate:1\r\na=bad" } },
  ]) {
    assert.equal(validateIceCandidatePayload(badCand).valid, false);
  }
});

test("callEndpoints CAS epoch rules prevent glare deadlocks, stale replays, cooldown abuse, and premature media confirmation", () => {
  const socket = (id, userId, deviceId) => ({ id, disconnected: false, data: { userId, deviceId } });
  const caller = socket("s1", "alice", "devA1");
  const callee = socket("s2", "bob", "devB1");
  const meta = {
    endpoints: bindEndpoints(
      { callerId: "alice", callerDeviceId: "devA1", calleeId: "bob", calleeDeviceId: "devB1" },
      { socket: caller, recoveryKey: "rkA" },
      callee
    ),
    leaseUntil: Date.now() + 60000,
    callerType: "human",
    sdpEpoch: 0,
    lastAnsweredEpoch: 0,
    pendingOfferFromUserId: null,
    iceRestartCount: 0,
    lastIceRestartAt: 0,
    lastOfferUfragByUser: {},
    activeUfragByUser: {},
  };

  // Initial offer & answer at epoch 0
  const initOffer = prepareSdpSignalEpoch({
    meta,
    senderUserId: "alice",
    expectedType: "offer",
    sdpText: makeSdp({ ufrag: "u0A" }),
    hasActiveLease: true,
    isAiCall: false,
  });
  assert.equal(initOffer.ok, true);
  commitSdpSignalState({
    meta,
    senderUserId: "alice",
    expectedType: "offer",
    sdpText: makeSdp({ ufrag: "u0A" }),
    ...initOffer,
  });

  const initAnswer = prepareSdpSignalEpoch({
    meta,
    senderUserId: "bob",
    expectedType: "answer",
    sdpText: makeSdp({ ufrag: "u0B", type: "answer" }),
    hasActiveLease: true,
    isAiCall: false,
  });
  assert.equal(initAnswer.ok, true);
  commitSdpSignalState({
    meta,
    senderUserId: "bob",
    expectedType: "answer",
    sdpText: makeSdp({ ufrag: "u0B", type: "answer" }),
    ...initAnswer,
  });
  assert.equal(canConfirmMediaConnected(meta), true);

  // Restart with unchanged ufrag rejected
  const sameUfrag = prepareSdpSignalEpoch({
    meta,
    senderUserId: "alice",
    expectedType: "offer",
    sdpText: makeSdp({ ufrag: "u0A" }),
    iceRestart: true,
    sdpEpoch: 0,
    hasActiveLease: true,
    isAiCall: false,
    now: 1000,
  });
  assert.equal(sameUfrag.ok, false);
  assert.equal(sameUfrag.code, "INVALID_SDP");

  // Simultaneous restart offers: winner CAS advances epoch 0 -> 1, loser fails STALE_NEGOTIATION
  const winnerOffer = prepareSdpSignalEpoch({
    meta,
    senderUserId: "alice",
    expectedType: "offer",
    sdpText: makeSdp({ ufrag: "u1A" }),
    iceRestart: true,
    sdpEpoch: 0,
    hasActiveLease: true,
    isAiCall: false,
    now: 1000,
  });
  assert.equal(winnerOffer.ok, true);
  assert.equal(winnerOffer.nextEpoch, 1);
  commitSdpSignalState({
    meta,
    senderUserId: "alice",
    expectedType: "offer",
    sdpText: makeSdp({ ufrag: "u1A" }),
    ...winnerOffer,
    now: 1000,
  });

  const losingOffer = prepareSdpSignalEpoch({
    meta,
    senderUserId: "bob",
    expectedType: "offer",
    sdpText: makeSdp({ ufrag: "u1B" }),
    iceRestart: true,
    sdpEpoch: 0,
    hasActiveLease: true,
    isAiCall: false,
    now: 1001,
  });
  assert.equal(losingOffer.ok, false);
  assert.equal(losingOffer.code, "STALE_NEGOTIATION");
  assert.equal(meta.sdpEpoch, 1);

  // Premature media confirmation blocked until epoch 1 answered
  assert.equal(canConfirmMediaConnected(meta), false);

  // Caller cannot answer own offer, missing/wrong epoch rejected, duplicate answer rejected
  assert.equal(
    prepareSdpSignalEpoch({
      meta,
      senderUserId: "alice",
      expectedType: "answer",
      sdpText: makeSdp({ ufrag: "u1A", type: "answer" }),
      sdpEpoch: 1,
      hasActiveLease: true,
      isAiCall: false,
    }).code,
    "STALE_NEGOTIATION"
  );
  assert.equal(
    prepareSdpSignalEpoch({
      meta,
      senderUserId: "bob",
      expectedType: "answer",
      sdpText: makeSdp({ ufrag: "u1B", type: "answer" }),
      sdpEpoch: 0,
      hasActiveLease: true,
      isAiCall: false,
    }).code,
    "STALE_NEGOTIATION"
  );

  // Valid epoch 1 answer unblocks confirmation and sets epoch 1 ufrag
  const ans1 = prepareSdpSignalEpoch({
    meta,
    senderUserId: "bob",
    expectedType: "answer",
    sdpText: makeSdp({ ufrag: "u1B", type: "answer" }),
    sdpEpoch: 1,
    hasActiveLease: true,
    isAiCall: false,
  });
  assert.equal(ans1.ok, true);
  commitSdpSignalState({
    meta,
    senderUserId: "bob",
    expectedType: "answer",
    sdpText: makeSdp({ ufrag: "u1B", type: "answer" }),
    ...ans1,
  });
  assert.equal(canConfirmMediaConnected(meta), true);

  // Duplicate answer replay blocked
  assert.equal(
    prepareSdpSignalEpoch({
      meta,
      senderUserId: "bob",
      expectedType: "answer",
      sdpText: makeSdp({ ufrag: "u1B", type: "answer" }),
      sdpEpoch: 1,
      hasActiveLease: true,
      isAiCall: false,
    }).code,
    "STALE_NEGOTIATION"
  );

  // Candidate fencing: epoch 0 candidate & stale ufrag rejected; epoch 1 matching ufrag allowed
  assert.equal(
    validateIceCandidateFence({
      meta,
      senderUserId: "alice",
      candidate: { candidate: "cand1", usernameFragment: "u0A" },
      sdpEpoch: 1,
      isAiCall: false,
    }).code,
    "STALE_NEGOTIATION"
  );
  assert.equal(
    validateIceCandidateFence({
      meta,
      senderUserId: "alice",
      candidate: { candidate: "cand1", usernameFragment: "u1A" },
      sdpEpoch: 0,
      isAiCall: false,
    }).code,
    "STALE_NEGOTIATION"
  );
  assert.equal(
    validateIceCandidateFence({
      meta,
      senderUserId: "alice",
      candidate: { candidate: "cand1", usernameFragment: "u1A" },
      sdpEpoch: 1,
      isAiCall: false,
    }).ok,
    true
  );

  // Cooldown (< 2000ms) and max attempts (3)
  assert.equal(
    prepareSdpSignalEpoch({
      meta,
      senderUserId: "alice",
      expectedType: "offer",
      sdpText: makeSdp({ ufrag: "u2A" }),
      iceRestart: true,
      sdpEpoch: 1,
      hasActiveLease: true,
      isAiCall: false,
      now: 1500,
    }).code,
    "RATE_LIMITED"
  );
  // Reject u0A reuse on restart 2 (`u0A -> u1A -> u0A`), reject NaN leaseUntil, and enforce per-sender ufrag & end-of-candidates fence
  assert.equal(
    prepareSdpSignalEpoch({
      meta,
      senderUserId: "alice",
      expectedType: "offer",
      sdpText: makeSdp({ ufrag: "u0A" }),
      iceRestart: true,
      sdpEpoch: 1,
      hasActiveLease: true,
      isAiCall: false,
      now: 12000,
    }).code,
    "INVALID_SDP"
  );
  assert.equal(
    validateIceCandidateFence({
      meta: null,
      senderUserId: "alice",
      candidate: { candidate: "cand1", usernameFragment: "u1A" },
      sdpEpoch: 1,
      isAiCall: false,
    }).code,
    "STALE_NEGOTIATION"
  );

  const nanLeaseMeta = { ...meta, leaseUntil: Number.NaN };
  assert.equal(
    Boolean(require("../services/callEndpoints").ownsEndpoint(nanLeaseMeta, caller, 1000)),
    false
  );

  for (let n = 2; n <= 3; n += 1) {
    const r = prepareSdpSignalEpoch({
      meta,
      senderUserId: "alice",
      expectedType: "offer",
      sdpText: makeSdp({ ufrag: `u${n}A` }),
      iceRestart: true,
      sdpEpoch: n - 1,
      hasActiveLease: true,
      isAiCall: false,
      now: n * 5000,
    });
    assert.equal(r.ok, true);
    commitSdpSignalState({ meta, senderUserId: "alice", expectedType: "offer", sdpText: makeSdp({ ufrag: `u${n}A` }), ...r, now: n * 5000 });
  }
  // Right after restart 3 offer, activeUfragsByUser["bob"] is empty until Bob answers -> pre-answer epoch-3 candidate from Bob fails closed!
  assert.equal(
    validateIceCandidateFence({
      meta,
      senderUserId: "bob",
      candidate: { candidate: "candPre", usernameFragment: "u1B" },
      sdpEpoch: 3,
      isAiCall: false,
    }).code,
    "STALE_NEGOTIATION"
  );
  // End-of-candidates without ufrag OR media binding fails closed; with matching ufrag or sdpMid succeeds
  assert.equal(
    validateIceCandidateFence({
      meta,
      senderUserId: "alice",
      candidate: { candidate: "" },
      sdpEpoch: 3,
      isAiCall: false,
    }).code,
    "STALE_NEGOTIATION"
  );
  assert.equal(
    validateIceCandidateFence({
      meta,
      senderUserId: "alice",
      candidate: { candidate: "", sdpMid: "0", usernameFragment: "u3A" },
      sdpEpoch: 3,
      isAiCall: false,
    }).ok,
    true
  );
  assert.equal(
    prepareSdpSignalEpoch({
      meta,
      senderUserId: "alice",
      expectedType: "offer",
      sdpText: makeSdp({ ufrag: "u4A" }),
      iceRestart: true,
      sdpEpoch: 3,
      hasActiveLease: true,
      isAiCall: false,
      now: 25000,
    }).code,
    "ICE_RESTART_LIMIT_EXCEEDED"
  );
  // Bob retains independent per-endpoint restart allowance when Bob's network switches
  const bobRestart = prepareSdpSignalEpoch({
    meta,
    senderUserId: "bob",
    expectedType: "offer",
    sdpText: makeSdp({ ufrag: "uBobSwitch1" }),
    iceRestart: true,
    sdpEpoch: 3,
    hasActiveLease: true,
    isAiCall: false,
    now: 26000,
  });
  assert.equal(bobRestart.ok, true);
});

test("Socket.IO ICE restart authorization, sibling isolation, device revocation, atomic rollback & media gate", async () => {
  const aliceId = "507f1f77bcf86cd799439811";
  const bobId = "507f1f77bcf86cd799439812";
  const callId = "507f1f77bcf86cd799439821";
  const aiCallId = "507f1f77bcf86cd799439822";

  const sessionMap = new Map([
    [
      callId,
      {
        _id: callId,
        callerId: aliceId,
        calleeId: bobId,
        callerDeviceId: "dev_alice_1",
        calleeDeviceId: "dev_bob_1",
        callerType: "human",
        status: "accepted",
        activeOwnerId: "inst_1",
        activeLeaseExpiresAt: new Date(Date.now() + 60000),
      },
    ],
    [
      aiCallId,
      {
        _id: aiCallId,
        callerId: null,
        calleeId: bobId,
        calleeDeviceId: "dev_bob_1",
        callerType: "ai",
        status: "accepted",
      },
    ],
  ]);

  const deviceDocs = new Map([
    ["dev_alice_1", { _id: "d1", userId: aliceId, deviceId: "dev_alice_1", isActive: true }],
    ["dev_bob_1", { _id: "d2", userId: bobId, deviceId: "dev_bob_1", isActive: true }],
    ["dev_bob_sib", { _id: "d3", userId: bobId, deviceId: "dev_bob_sib", isActive: true }],
  ]);

  const emitted = [];
  presenceRegistry.clear();
  ownedAcceptedCallSessions.clear();
  callSignalRateLimits.clear();

  const restoreCall = stubMethods(CallSession, {
    async findById(id) {
      return sessionMap.get(String(id)) || null;
    },
    async findOneAndUpdate(filter, update) {
      const doc = sessionMap.get(String(filter._id));
      if (!doc) return null;
      Object.assign(doc, update.$set || {});
      return doc;
    },
  });
  const restoreDevice = stubMethods(Device, {
    async findOne(filter) {
      return deviceDocs.get(String(filter?.deviceId || "")) || null;
    },
    async updateOne() {
      return { matchedCount: 1, modifiedCount: 1 };
    },
  });
  const restoreIo = stubMethods(io, {
    to(room) {
      return {
        emit(event, payload) {
          emitted.push({ room, event, payload });
        },
      };
    },
  });

  try {
    const aliceSock = createFakeSocket({ id: "s_alice", token: createToken(aliceId), deviceId: "dev_alice_1" });
    const bobSock = createFakeSocket({ id: "s_bob", token: createToken(bobId), deviceId: "dev_bob_1" });
    const bobSib = createFakeSocket({ id: "s_bob_sib", token: createToken(bobId), deviceId: "dev_bob_sib" });
    for (const s of [aliceSock, bobSock, bobSib]) {
      await runIoAuth(s);
      handleSocketConnection(s);
    }

    ownedAcceptedCallSessions.set(callId, {
      endpoints: bindEndpoints(sessionMap.get(callId), { socket: aliceSock, recoveryKey: "rk_a" }, bobSock),
      leaseUntil: Date.now() + 60000,
      id: callId,
      callerType: "human",
      callerId: aliceId,
      calleeId: bobId,
      mediaEstablished: true,
      sdpEpoch: 0,
      lastAnsweredEpoch: 0,
      pendingOfferFromUserId: null,
      iceRestartCount: 0,
      lastIceRestartAt: 0,
      lastOfferUfragByUser: {},
      activeUfragByUser: {},
    });
    callLifecycleRuntime.recordSdpSignal(callId, "offer", aliceId);
    callLifecycleRuntime.recordSdpSignal(callId, "answer", bobId);

    // 1. Atomic check: peer disconnected ->Peer reconnecting -> epoch MUST stay 0 & count 0
    bobSock.disconnected = true;
    const peerOfflineOffer = await new Promise((r) =>
      aliceSock.trigger(
        "call:signal:offer",
        { callId, iceRestart: true, sdpEpoch: 0, description: { type: "offer", sdp: makeSdp({ ufrag: "u_atom" }) } },
        r
      )
    );
    assert.equal(peerOfflineOffer.ok, false);
    assert.equal(peerOfflineOffer.code, "NOT_ACTIVE_ENDPOINT");
    assert.equal(ownedAcceptedCallSessions.get(callId).sdpEpoch, 0);
    assert.equal(ownedAcceptedCallSessions.get(callId).iceRestartCount, 0);
    bobSock.disconnected = false;

    // 2. Sibling cannot initiate ICE restart
    const sibRestart = await new Promise((r) =>
      bobSib.trigger(
        "call:signal:offer",
        { callId, iceRestart: true, sdpEpoch: 0, description: { type: "offer", sdp: makeSdp({ ufrag: "u_sib" }) } },
        r
      )
    );
    assert.equal(sibRestart.ok, false);
    assert.equal(sibRestart.code, "NOT_ACTIVE_ENDPOINT");

    // 3. AI calls forbid ICE restart
    const aiRestart = await new Promise((r) =>
      bobSock.trigger(
        "call:signal:offer",
        { callId: aiCallId, iceRestart: true, sdpEpoch: 0, description: { type: "offer", sdp: makeSdp({ ufrag: "u_ai" }) } },
        r
      )
    );
    assert.equal(aiRestart.ok, false);

    // 4. Valid owner restart offer bumps epoch 0 -> 1 & blocks premature call:media-connected
    const offerAck = await new Promise((r) =>
      aliceSock.trigger(
        "call:signal:offer",
        { callId, iceRestart: true, sdpEpoch: 0, description: { type: "offer", sdp: makeSdp({ ufrag: "u_newA" }) } },
        r
      )
    );
    assert.equal(offerAck.ok, true);
    assert.equal(offerAck.sdpEpoch, 1);
    const relayedOffer = emitted.find((e) => e.event === "call:signal:offer");
    assert.equal(relayedOffer.payload.sdpEpoch, 1);
    assert.equal(relayedOffer.payload.iceRestart, true);

    // Stale call:media-connected must reject while epoch 1 is unanswered!
    const prematureConfirm = await new Promise((r) =>
      aliceSock.trigger("call:media-connected", { callId }, r)
    );
    assert.equal(prematureConfirm.ok, false);
    assert.equal(prematureConfirm.code, "INVALID_CALL_STATE");

    // Stale candidate (epoch 0) rejected; epoch 1 new ufrag relayed
    const staleCand = await new Promise((r) =>
      aliceSock.trigger(
        "call:signal:ice-candidate",
        { callId, sdpEpoch: 0, candidate: { candidate: "c0", usernameFragment: "u_newA" } },
        r
      )
    );
    assert.equal(staleCand.ok, false);
    assert.equal(staleCand.code, "STALE_NEGOTIATION");

    const okCand = await new Promise((r) =>
      aliceSock.trigger(
        "call:signal:ice-candidate",
        { callId, sdpEpoch: 1, candidate: { candidate: "c1", usernameFragment: "u_newA" } },
        r
      )
    );
    assert.equal(okCand.ok, true);
    const relayedCand = emitted.find((e) => e.event === "call:signal:ice-candidate");
    assert.equal(relayedCand?.payload?.sdpEpoch, 1);
    assert.equal(relayedCand?.payload?.candidate?.usernameFragment, "u_newA");

    // Pre-answer epoch-1 candidate from Bob rejected fail-closed before Bob sends epoch-1 answer
    const preAnsBobCand = await new Promise((r) =>
      bobSock.trigger(
        "call:signal:ice-candidate",
        { callId, sdpEpoch: 1, candidate: { candidate: "cBobPre", usernameFragment: "u_oldB" } },
        r
      )
    );
    assert.equal(preAnsBobCand.ok, false);
    assert.equal(preAnsBobCand.code, "STALE_NEGOTIATION");

    // 5. Revoked device rejected on answer / restart signaling
    deviceDocs.get("dev_bob_1").isActive = false;
    const revokedAns = await new Promise((r) =>
      bobSock.trigger(
        "call:signal:answer",
        { callId, sdpEpoch: 1, description: { type: "answer", sdp: makeSdp({ ufrag: "u_newB", type: "answer" }) } },
        r
      )
    );
    assert.equal(revokedAns.ok, false);
    deviceDocs.get("dev_bob_1").isActive = true;
    bobSock.disconnected = false;

    // 6. Active owner answers epoch 1 -> call:media-connected now succeeds
    const ansAck = await new Promise((r) =>
      bobSock.trigger(
        "call:signal:answer",
        { callId, sdpEpoch: 1, description: { type: "answer", sdp: makeSdp({ ufrag: "u_newB", type: "answer" }) } },
        r
      )
    );
    assert.equal(ansAck.ok, true);
    assert.equal(ansAck.sdpEpoch, 1);

    const okConfirm = await new Promise((r) =>
      aliceSock.trigger("call:media-connected", { callId }, r)
    );
    assert.equal(okConfirm.ok, true);

    // 6b. Restart answer reusing epoch-0 answer ufrag rejected fail-closed
    const preReuseOffer = await new Promise((r) =>
      aliceSock.trigger(
        "call:signal:offer",
        { callId, iceRestart: true, sdpEpoch: 1, description: { type: "offer", sdp: makeSdp({ ufrag: "u_newA2" }) } },
        r
      )
    );
    // Immediate cooldown hit -> check cooldown payload; wait? Test direct helper for answer ufrag reuse cleanly:
    assert.equal(preReuseOffer.ok, false);
    assert.equal(preReuseOffer.code, "RATE_LIMITED");
    const {
      initIceRestartState,
    } = require("../services/callEndpoints");
    const freshMeta = {
      ...initIceRestartState(),
      endpoints: ownedAcceptedCallSessions.get(callId).endpoints,
      leaseUntil: Date.now() + 60000,
    };
    const e0O = prepareSdpSignalEpoch({ meta: freshMeta, senderUserId: aliceId, expectedType: "offer", sdpText: makeSdp({ ufrag: "u0A_ansTest" }), hasActiveLease: true, isAiCall: false });
    commitSdpSignalState({ meta: freshMeta, senderUserId: aliceId, expectedType: "offer", sdpText: makeSdp({ ufrag: "u0A_ansTest" }), ...e0O });
    const e0A = prepareSdpSignalEpoch({ meta: freshMeta, senderUserId: bobId, expectedType: "answer", sdpText: makeSdp({ ufrag: "u0B_ansTest", type: "answer" }), hasActiveLease: true, isAiCall: false });
    commitSdpSignalState({ meta: freshMeta, senderUserId: bobId, expectedType: "answer", sdpText: makeSdp({ ufrag: "u0B_ansTest", type: "answer" }), ...e0A });
    const e1O = prepareSdpSignalEpoch({ meta: freshMeta, senderUserId: aliceId, expectedType: "offer", sdpText: makeSdp({ ufrag: "u1A_ansTest" }), iceRestart: true, sdpEpoch: 0, hasActiveLease: true, isAiCall: false, now: 1000 });
    commitSdpSignalState({ meta: freshMeta, senderUserId: aliceId, expectedType: "offer", sdpText: makeSdp({ ufrag: "u1A_ansTest" }), ...e1O, now: 1000 });
    const reusedAns = prepareSdpSignalEpoch({ meta: freshMeta, senderUserId: bobId, expectedType: "answer", sdpText: makeSdp({ ufrag: "u0B_ansTest", type: "answer" }), sdpEpoch: 1, hasActiveLease: true, isAiCall: false });
    assert.equal(reusedAns.ok, false);
    assert.equal(reusedAns.code, "INVALID_SDP");

    // Stale offer carries authoritative currentSdpEpoch on STALE_NEGOTIATION ack
    const staleWithEpochAck = await new Promise((r) =>
      aliceSock.trigger(
        "call:signal:offer",
        { callId, iceRestart: true, sdpEpoch: 0, description: { type: "offer", sdp: makeSdp({ ufrag: "u_stale_epoch" }) } },
        r
      )
    );
    assert.equal(staleWithEpochAck.ok, false);
    assert.equal(staleWithEpochAck.code, "STALE_NEGOTIATION");
    assert.equal(staleWithEpochAck.currentSdpEpoch, 1);

    // 7. Revoked device rejected on call:media-connected and expired DB lease rejected on ICE candidates
    deviceDocs.get("dev_bob_1").isActive = false;
    const revokedMediaConfirm = await new Promise((r) =>
      bobSock.trigger("call:media-connected", { callId }, r)
    );
    assert.equal(revokedMediaConfirm.ok, false);
    assert.equal(revokedMediaConfirm.code, "DEVICE_NOT_REGISTERED");
    deviceDocs.get("dev_bob_1").isActive = true;
    bobSock.disconnected = false;

    const savedLease = sessionMap.get(callId).activeLeaseExpiresAt;
    sessionMap.get(callId).activeLeaseExpiresAt = new Date(Date.now() - 1000);
    const expiredCand = await new Promise((r) =>
      aliceSock.trigger(
        "call:signal:ice-candidate",
        { callId, sdpEpoch: 1, candidate: { candidate: "cExp", usernameFragment: "u_newA" } },
        r
      )
    );
    assert.equal(expiredCand.ok, false);
    assert.equal(expiredCand.code, "CALL_EXPIRED");
    sessionMap.get(callId).activeLeaseExpiresAt = savedLease;

    // 8. Pre-mark & post-await TOCTOU on call:media-connected:
    // Verify call:media-connected refuses to stamp connectedAt in DB if restart is active BEFORE markCallSessionConnected
    const tMetaPre = ownedAcceptedCallSessions.get(callId);
    tMetaPre.sdpEpoch = 2;
    tMetaPre.lastAnsweredEpoch = 1;
    tMetaPre.pendingOfferFromUserId = bobId;
    let dbWriteCalled = false;
    const origFindOneAndUpdate = CallSession.findOneAndUpdate;
    CallSession.findOneAndUpdate = async (filter, update) => {
      dbWriteCalled = true;
      return origFindOneAndUpdate(filter, update);
    };
    const preWriteBlocked = await new Promise((r) =>
      aliceSock.trigger("call:media-connected", { callId }, r)
    );
    assert.equal(preWriteBlocked.ok, false);
    assert.equal(dbWriteCalled, false);

    // Reset to epoch 1 answered, then simulate epoch 2 commit mid-await!
    tMetaPre.sdpEpoch = 1;
    tMetaPre.lastAnsweredEpoch = 1;
    tMetaPre.pendingOfferFromUserId = null;
    CallSession.findOneAndUpdate = async (filter, update) => {
      await new Promise((r) => setTimeout(r, 15));
      const tMeta = ownedAcceptedCallSessions.get(callId);
      tMeta.sdpEpoch = 2;
      tMeta.lastAnsweredEpoch = 1;
      tMeta.pendingOfferFromUserId = bobId;
      return origFindOneAndUpdate(filter, update);
    };
    const toctouConfirm = await new Promise((r) =>
      aliceSock.trigger("call:media-connected", { callId }, r)
    );
    CallSession.findOneAndUpdate = origFindOneAndUpdate;
    assert.equal(toctouConfirm.ok, false);
    assert.equal(toctouConfirm.code, "INVALID_CALL_STATE");
  } finally {
    presenceRegistry.clear();
    ownedAcceptedCallSessions.clear();
    callSignalRateLimits.clear();
    callLifecycleRuntime.clearCallRuntime(callId);
    restoreIo();
    restoreDevice();
    restoreCall();
  }
});
