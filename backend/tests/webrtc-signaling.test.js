process.env.JWT_SECRET =
  process.env.JWT_SECRET || "test_jwt_secret_for_webrtc_signaling_32!";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const CallSession = require("../models/CallSession");
const {
  getIceServerConfig,
  validateSdpSignalPayload,
  validateIceCandidatePayload,
  MAX_SDP_LENGTH,
  MAX_ICE_CANDIDATE_LENGTH,
} = require("../services/webrtcSignaling");
const {
  hangupCallSession,
  authorizeCallSignaling,
} = require("../services/callSessions");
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

function createFakeSocket({ id, token = null, roomToken = null, deviceId = undefined } = {}) {
  const handlers = new Map();
  const emitted = [];
  const joinedRooms = new Set();

  return {
    id,
    handshake: {
      auth: {
        ...(token ? { token } : {}),
        ...(roomToken ? { roomToken } : {}),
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

function createMockSessionStore(sessions = []) {
  const map = new Map();
  for (const s of sessions) {
    map.set(String(s._id), { ...s });
  }

  return {
    map,
    async findById(id) {
      return map.get(String(id)) || null;
    },
    async findOneAndUpdate(filter, update) {
      const doc = map.get(String(filter._id));
      if (!doc) return null;
      if (filter.status && doc.status !== filter.status) return null;
      if (filter.$or) {
        const matchedOr = filter.$or.some(
          (cond) =>
            (cond.callerId && String(doc.callerId) === String(cond.callerId)) ||
            (cond.calleeId && String(doc.calleeId) === String(cond.calleeId))
        );
        if (!matchedOr) return null;
      }
      Object.assign(doc, update.$set || {});
      map.set(String(doc._id), doc);
      return doc;
    },
  };
}

test("SDP, ICE candidate, and ICE server configuration validation", async (t) => {
  const validCallId = "507f1f77bcf86cd799439081";
  const sampleSdp = "v=0\r\no=- 123456 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n";

  await t.test("validateSdpSignalPayload accepts valid offer/answer and strips extra/sender spoofing", () => {
    const offerOk = validateSdpSignalPayload(
      {
        callId: validCallId,
        targetUserId: "507f1f77bcf86cd799439099",
        description: { type: "offer", sdp: sampleSdp },
      },
      "offer"
    );
    assert.equal(offerOk.valid, true);
    assert.deepEqual(offerOk.value, {
      callId: validCallId,
      description: { type: "offer", sdp: sampleSdp },
    });

    const answerOk = validateSdpSignalPayload(
      {
        callId: validCallId,
        description: { type: "answer", sdp: sampleSdp },
      },
      "answer"
    );
    assert.equal(answerOk.valid, true);
  });

  await t.test("validateSdpSignalPayload rejects wrong type, missing, malformed, and oversized SDP", () => {
    for (const bad of [
      null,
      [],
      { callId: "bad", description: { type: "offer", sdp: sampleSdp } },
      { callId: validCallId },
      { callId: validCallId, description: null },
      { callId: validCallId, description: { type: "answer", sdp: sampleSdp } },
      { callId: validCallId, description: { type: "offer", sdp: "short" } },
      { callId: validCallId, description: { type: "offer", sdp: "no_version_header\r\nm=audio 9" } },
      { callId: validCallId, description: { type: "offer", sdp: `${sampleSdp}${"a".repeat(MAX_SDP_LENGTH)}` } },
      { callId: validCallId, description: { type: "offer", sdp: `${sampleSdp}\u0000` } },
    ]) {
      const res = validateSdpSignalPayload(bad, "offer");
      assert.equal(res.valid, false, `Expected invalid SDP for ${JSON.stringify(bad).slice(0, 80)}`);
    }
  });

  await t.test("validateIceCandidatePayload accepts browser trickled & end-of-candidates and rejects malformed inputs", () => {
    const goodTrickle = validateIceCandidatePayload({
      callId: validCallId,
      candidate: {
        candidate: "candidate:842163049 1 udp 1677729535 192.0.2.1 54321 typ srflx raddr 10.0.0.2 rport 54321",
        sdpMid: "0",
        sdpMLineIndex: 0,
        usernameFragment: "ufrag123",
      },
    });
    assert.equal(goodTrickle.valid, true);
    assert.equal(goodTrickle.value.candidate.sdpMid, "0");

    const endOfCandidates = validateIceCandidatePayload({
      callId: validCallId,
      candidate: {
        candidate: "",
        sdpMid: "0",
        sdpMLineIndex: 0,
      },
    });
    assert.equal(endOfCandidates.valid, true);

    for (const bad of [
      null,
      { callId: "not_id", candidate: { candidate: "" } },
      { callId: validCallId, candidate: null },
      { callId: validCallId, candidate: { candidate: 123 } },
      { callId: validCallId, candidate: { candidate: "c".repeat(MAX_ICE_CANDIDATE_LENGTH + 1) } },
      { callId: validCallId, candidate: { candidate: "cand", sdpMLineIndex: -1 } },
      { callId: validCallId, candidate: { candidate: "cand", sdpMLineIndex: 1.5 } },
      { callId: validCallId, candidate: { candidate: "cand", sdpMid: "bad\nline" } },
      { callId: validCallId, candidate: { candidate: "cand", usernameFragment: { nested: true } } },
    ]) {
      const res = validateIceCandidatePayload(bad);
      assert.equal(res.valid, false, `Expected invalid ICE candidate rejection`);
    }
  });

  await t.test("getIceServerConfig handles STUN-only, STUN+TURN, missing creds, and invalid URLs without leaking secrets", () => {
    const stunOnly = getIceServerConfig({});
    assert.equal(stunOnly.valid, true);
    assert.equal(stunOnly.config.mode, "stun-only");
    assert.equal(stunOnly.config.iceServers.length, 2);

    const stunTurn = getIceServerConfig({
      RTC_STUN_URLS: "stun:stun.example.org:3478",
      RTC_TURN_URLS: "turn:turn.example.org:3478?transport=udp,turns:turn.example.org:5349?transport=tcp",
      RTC_TURN_USERNAME: "turn_user",
      RTC_TURN_CREDENTIAL: "super_secret_turn_cred",
    });
    assert.equal(stunTurn.valid, true);
    assert.equal(stunTurn.config.mode, "stun-turn");
    assert.equal(stunTurn.config.iceServers.length, 2);
    assert.deepEqual(stunTurn.config.iceServers[1].urls, [
      "turn:turn.example.org:3478?transport=udp",
      "turns:turn.example.org:5349?transport=tcp",
    ]);

    const incompleteTurn = getIceServerConfig({
      RTC_TURN_URLS: "turn:turn.example.org:3478",
      RTC_TURN_USERNAME: "turn_user",
    });
    assert.equal(incompleteTurn.valid, false);
    assert.match(incompleteTurn.error, /incomplete/i);

    const badStun = getIceServerConfig({
      RTC_STUN_URLS: "http://not-stun.example.com",
    });
    assert.equal(badStun.valid, false);
  });
});

test("GET /api/rtc/ice-servers endpoint security & config delivery", async (t) => {
  const aliceToken = createToken("507f1f77bcf86cd799439011");
  const guestToken = createRoomToken({
    participantId: "part_guest",
    roomId: "507f1f77bcf86cd799439055",
    role: "guest",
  });

  await t.test("rejects unauthenticated and guest access cleanly", async () => {
    await withServer(async (baseUrl) => {
      const unauth = await fetch(`${baseUrl}/api/rtc/ice-servers`);
      assert.equal(unauth.status, 401);

      const guest = await fetch(`${baseUrl}/api/rtc/ice-servers`, {
        headers: { Authorization: `Bearer ${guestToken}` },
      });
      assert.equal(guest.status, 401);
    });
  });

  await t.test("returns STUN-only config by default, STUN+TURN when configured, and 500 on broken TURN config without leaking credential", async () => {
    const prevEnv = {
      RTC_STUN_URLS: process.env.RTC_STUN_URLS,
      RTC_TURN_URLS: process.env.RTC_TURN_URLS,
      RTC_TURN_USERNAME: process.env.RTC_TURN_USERNAME,
      RTC_TURN_CREDENTIAL: process.env.RTC_TURN_CREDENTIAL,
    };

    try {
      delete process.env.RTC_STUN_URLS;
      delete process.env.RTC_TURN_URLS;
      delete process.env.RTC_TURN_USERNAME;
      delete process.env.RTC_TURN_CREDENTIAL;

      await withServer(async (baseUrl) => {
        const stunRes = await fetch(`${baseUrl}/api/rtc/ice-servers`, {
          headers: { Authorization: `Bearer ${aliceToken}` },
        });
        const stunData = await stunRes.json();
        assert.equal(stunRes.status, 200);
        assert.equal(stunData.mode, "stun-only");

        process.env.RTC_TURN_URLS = "turn:turn.example.com:3478";
        process.env.RTC_TURN_USERNAME = "demo";
        process.env.RTC_TURN_CREDENTIAL = "ephemeral_secret";

        const turnRes = await fetch(`${baseUrl}/api/rtc/ice-servers`, {
          headers: { Authorization: `Bearer ${aliceToken}` },
        });
        const turnData = await turnRes.json();
        assert.equal(turnRes.status, 200);
        assert.equal(turnData.mode, "stun-turn");
        const turnEntry = turnData.iceServers.find((s) => s.username === "demo");
        assert.ok(turnEntry);
        assert.equal(turnEntry.credential, "ephemeral_secret");

        delete process.env.RTC_TURN_CREDENTIAL;
        const badRes = await fetch(`${baseUrl}/api/rtc/ice-servers`, {
          headers: { Authorization: `Bearer ${aliceToken}` },
        });
        assert.equal(badRes.status, 500);
      });
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

test("1-to-1 WebRTC signaling authorization, active endpoint lock, and call:hangup lifecycle", async (t) => {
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

  const sampleSdp = "v=0\r\no=- 123456 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n";

  await t.test("rejects signaling across invalid call states, unrelated users, and secondary inactive device endpoints", async () => {
    const store = createMockSessionStore([
      {
        _id: "507f1f77bcf86cd799439201",
        callerId: aliceId,
        calleeId: bobId,
        callerDeviceId: `web_default:${aliceId}`,
        calleeDeviceId: `web_default:${bobId}`,
        status: "accepted",
        callType: "audio",
      },
      {
        _id: "507f1f77bcf86cd799439202",
        callerId: aliceId,
        calleeId: bobId,
        status: "ringing",
      },
      {
        _id: "507f1f77bcf86cd799439203",
        callerId: aliceId,
        calleeId: bobId,
        status: "ended",
      },
      {
        _id: "507f1f77bcf86cd799439204",
        callerId: aliceId,
        calleeId: bobId,
        status: "missed",
      },
      {
        _id: "507f1f77bcf86cd799439205",
        callerId: aliceId,
        calleeId: bobId,
        status: "rejected",
      },
    ]);
    const restoreCall = stubMethods(CallSession, store);

    try {
      // Unrelated user denied
      const unrelated = await authorizeCallSignaling({
        callId: "507f1f77bcf86cd799439201",
        userId: charlieId,
        socketDeviceId: `web_default:${charlieId}`,
      });
      assert.equal(unrelated.code, "NOT_CALL_PARTICIPANT");

      // Non-bound secondary device denied
      const secondDevice = await authorizeCallSignaling({
        callId: "507f1f77bcf86cd799439201",
        userId: bobId,
        socketDeviceId: "bob_other_laptop",
      });
      assert.equal(secondDevice.code, "NOT_ACTIVE_ENDPOINT");

      // Ringing, ended, missed, and rejected states cannot exchange signaling
      assert.equal(
        (await authorizeCallSignaling({ callId: "507f1f77bcf86cd799439202", userId: aliceId })).code,
        "INVALID_CALL_STATE"
      );
      assert.equal(
        (await authorizeCallSignaling({ callId: "507f1f77bcf86cd799439203", userId: aliceId })).code,
        "INVALID_CALL_STATE"
      );
      assert.equal(
        (await authorizeCallSignaling({ callId: "507f1f77bcf86cd799439204", userId: aliceId })).code,
        "CALL_EXPIRED"
      );
      assert.equal(
        (await authorizeCallSignaling({ callId: "507f1f77bcf86cd799439205", userId: aliceId })).code,
        "INVALID_CALL_STATE"
      );

      // Simultaneous hangup produces single transition + second call is idempotent without timestamp change
      const callId = "507f1f77bcf86cd799439201";
      const t1 = new Date("2026-12-11T12:00:00Z");
      const t2 = new Date("2026-12-11T12:00:05Z");
      const [hA, hB] = await Promise.all([
        hangupCallSession({ callId, userId: aliceId, now: t1 }),
        hangupCallSession({ callId, userId: bobId, now: t2 }),
      ]);
      assert.equal([hA.idempotent === false, hB.idempotent === false].filter(Boolean).length, 1);
      assert.equal([hA.idempotent === true, hB.idempotent === true].filter(Boolean).length, 1);
      assert.equal(store.map.get(callId).endedAt.toISOString(), t1.toISOString());

      // Unrelated cannot hang up; ringing call cannot be hung up via active hangup
      assert.equal(
        (await hangupCallSession({ callId, userId: charlieId })).code,
        "NOT_CALL_PARTICIPANT"
      );
      assert.equal(
        (await hangupCallSession({ callId: "507f1f77bcf86cd799439202", userId: aliceId })).code,
        "INVALID_CALL_STATE"
      );
    } finally {
      restoreCall();
    }
  });

  await t.test("Socket.IO signaling relays offer/answer/ice cleanly, blocks redirects & post-hangup, and enforces guest/rate checks", async () => {
    const activeCallId = "507f1f77bcf86cd799439301";
    const store = createMockSessionStore([
      {
        _id: activeCallId,
        callerId: aliceId,
        calleeId: bobId,
        callerDeviceId: `web_default:${aliceId}`,
        calleeDeviceId: `web_default:${bobId}`,
        status: "accepted",
        callType: "audio",
        initiatedAt: new Date(),
        expiresAt: new Date(Date.now() + 30000),
      },
    ]);
    const roomEvents = [];
    presenceRegistry.clear();
    callSignalRateLimits.clear();
    const restoreCall = stubMethods(CallSession, store);
    const restoreIo = stubMethods(io, {
      to: (room) => ({
        emit(event, payload) {
          roomEvents.push({ room, event, payload });
        },
      }),
    });

    try {
      const aliceSock = createFakeSocket({ id: "s_sig_alice", token: aliceToken });
      await runIoAuth(aliceSock);
      handleSocketConnection(aliceSock);

      const bobSock = createFakeSocket({ id: "s_sig_bob", token: bobToken });
      await runIoAuth(bobSock);
      handleSocketConnection(bobSock);

      const charlieSock = createFakeSocket({ id: "s_sig_charlie", token: charlieToken });
      await runIoAuth(charlieSock);
      handleSocketConnection(charlieSock);

      const guestSock = createFakeSocket({ id: "s_sig_guest", roomToken: guestToken });
      await runIoAuth(guestSock);
      handleSocketConnection(guestSock);

      const unauthSock = createFakeSocket({ id: "s_sig_unauth" });
      handleSocketConnection(unauthSock);

      // Guest and unauthenticated blocked on all signaling + hangup
      for (const evt of ["call:signal:offer", "call:signal:answer", "call:signal:ice-candidate", "call:hangup"]) {
        const gAck = await new Promise((r) => guestSock.trigger(evt, { callId: activeCallId }, r));
        assert.equal(gAck.code, "GUEST_NOT_ALLOWED");

        const uAck = await new Promise((r) => unauthSock.trigger(evt, { callId: activeCallId }, r));
        assert.equal(uAck.code, "UNAUTHENTICATED");
      }

      // Client-supplied targetUserId cannot redirect Alice's offer to Charlie
      const offerAck = await new Promise((r) =>
        aliceSock.trigger(
          "call:signal:offer",
          {
            callId: activeCallId,
            targetUserId: charlieId,
            description: { type: "offer", sdp: sampleSdp },
          },
          r
        )
      );
      assert.equal(offerAck.ok, true);
      assert.equal(
        roomEvents.some(
          (e) =>
            e.room === `user:${bobId}` &&
            e.event === "call:signal:offer" &&
            e.payload.fromUserId === aliceId &&
            e.payload.socketId === undefined
        ),
        true
      );
      assert.equal(
        roomEvents.some((e) => e.room === `user:${charlieId}` && e.event.startsWith("call:signal:")),
        false
      );

      // Bob sends answer -> delivered only to Alice
      const answerAck = await new Promise((r) =>
        bobSock.trigger(
          "call:signal:answer",
          {
            callId: activeCallId,
            description: { type: "answer", sdp: sampleSdp },
          },
          r
        )
      );
      assert.equal(answerAck.ok, true);
      assert.equal(
        roomEvents.some((e) => e.room === `user:${aliceId}` && e.event === "call:signal:answer"),
        true
      );

      // Both exchange ICE candidates cleanly
      const iceAck = await new Promise((r) =>
        aliceSock.trigger(
          "call:signal:ice-candidate",
          {
            callId: activeCallId,
            candidate: { candidate: "candidate:1 1 udp 2130706431 192.168.1.2 50000 typ host", sdpMid: "0", sdpMLineIndex: 0 },
          },
          r
        )
      );
      assert.equal(iceAck.ok, true);
      assert.equal(
        roomEvents.some((e) => e.room === `user:${bobId}` && e.event === "call:signal:ice-candidate"),
        true
      );

      // Charlie (unrelated) rejected on signal and hangup
      const charlieHang = await new Promise((r) =>
        charlieSock.trigger("call:hangup", { callId: activeCallId }, r)
      );
      assert.equal(charlieHang.code, "NOT_CALL_PARTICIPANT");

      // Alice hangs up -> transitions ended & notifies both; repeat hangup is idempotent
      const hang1 = await new Promise((r) =>
        aliceSock.trigger("call:hangup", { callId: activeCallId, reason: "hangup" }, r)
      );
      assert.equal(hang1.ok, true);
      assert.equal(hang1.idempotent, false);
      assert.equal(hang1.call.status, "ended");

      const endedEventsBeforeRepeat = roomEvents.filter((e) => e.event === "call:ended").length;
      const hang2 = await new Promise((r) =>
        bobSock.trigger("call:hangup", { callId: activeCallId }, r)
      );
      assert.equal(hang2.ok, true);
      assert.equal(hang2.idempotent, true);
      assert.equal(roomEvents.filter((e) => e.event === "call:ended").length, endedEventsBeforeRepeat);

      // Post-hangup signaling & ICE strictly rejected
      const lateIce = await new Promise((r) =>
        aliceSock.trigger(
          "call:signal:ice-candidate",
          { callId: activeCallId, candidate: { candidate: "candidate:late" } },
          r
        )
      );
      assert.equal(lateIce.ok, false);
      assert.equal(lateIce.code, "INVALID_CALL_STATE");

      // Per-user signaling rate limit blocks signal flood while still allowing call:hangup
      const rateCallId = "507f1f77bcf86cd799439302";
      store.map.set(rateCallId, {
        _id: rateCallId,
        callerId: aliceId,
        calleeId: bobId,
        callerDeviceId: `web_default:${aliceId}`,
        calleeDeviceId: `web_default:${bobId}`,
        status: "accepted",
        callType: "audio",
      });
      const prevMax = process.env.CALL_SIGNAL_RATE_MAX;
      process.env.CALL_SIGNAL_RATE_MAX = "3";
      callSignalRateLimits.clear();
      try {
        for (let i = 0; i < 3; i += 1) {
          const okIce = await new Promise((r) =>
            aliceSock.trigger(
              "call:signal:ice-candidate",
              { callId: rateCallId, candidate: { candidate: `cand_${i}` } },
              r
            )
          );
          assert.equal(okIce.ok, true);
        }
        const limitedAck = await new Promise((r) =>
          aliceSock.trigger(
            "call:signal:ice-candidate",
            { callId: rateCallId, candidate: { candidate: "cand_overflow" } },
            r
          )
        );
        assert.equal(limitedAck.code, "RATE_LIMITED");

        // Hangup remains unblocked during ICE signaling burst
        const hangDuringBurst = await new Promise((r) =>
          aliceSock.trigger("call:hangup", { callId: rateCallId, reason: "hangup" }, r)
        );
        assert.equal(hangDuringBurst.ok, true);
        assert.equal(hangDuringBurst.call.status, "ended");
      } finally {
        if (prevMax === undefined) delete process.env.CALL_SIGNAL_RATE_MAX;
        else process.env.CALL_SIGNAL_RATE_MAX = prevMax;
      }
    } finally {
      presenceRegistry.clear();
      callSignalRateLimits.clear();
      restoreIo();
      restoreCall();
    }
  });
});
