import test from "node:test";
import assert from "node:assert/strict";
import { createOneToOneCallRtcClient } from "../src/services/oneToOneCallRtc.js";
import { CALL_STATES, createCallStudioController } from "../src/services/callStudioController.js";

function createMockSocket() {
  const listeners = new Map();
  const emitted = [];
  return {
    connected: true,
    active: true,
    emitted,
    listeners,
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
    },
    off(event, fn) {
      listeners.get(event)?.delete(fn);
    },
    emit(event, payload, ack) {
      emitted.push({ event, payload, ack });
    },
    trigger(event, payload) {
      for (const fn of listeners.get(event) || []) {
        fn(payload);
      }
    },
  };
}

function makeFakeStream() {
  const track = { kind: "audio", enabled: true, stopped: false, stop() { this.stopped = true; } };
  return { getTracks: () => [track] };
}

class IceRestartMockPeerConnection {
  constructor() {
    this.connectionState = "new";
    this.iceConnectionState = "new";
    this.signalingState = "stable";
    this.localDescription = null;
    this.remoteDescription = null;
    this.offerArgs = [];
    this.rollbacks = 0;
    this.addedCandidates = [];
    this.statsPackets = 0;
    this.onicecandidate = null;
    this.ontrack = null;
    this.onconnectionstatechange = null;
    this.oniceconnectionstatechange = null;
  }

  addTrack() {}

  async createOffer(opts = {}) {
    this.offerArgs.push(opts);
    return {
      type: "offer",
      sdp: opts?.iceRestart
        ? "v=0\r\no=- 1 3 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=ice-ufrag:newUfrag\r\na=ice-pwd:newPwd123\r\n"
        : "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=ice-ufrag:initUfrag\r\na=ice-pwd:initPwd123\r\n",
    };
  }

  async createAnswer() {
    return {
      type: "answer",
      sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=ice-ufrag:ansUfrag\r\na=ice-pwd:ansPwd123\r\n",
    };
  }

  async setLocalDescription(desc) {
    if (desc?.type === "rollback") {
      this.rollbacks += 1;
      this.signalingState = "stable";
      this.localDescription = null;
      return;
    }
    this.localDescription = desc;
    this.signalingState = desc?.type === "offer" ? "have-local-offer" : "stable";
  }

  async setRemoteDescription(desc) {
    this.remoteDescription = desc;
    this.signalingState = desc?.type === "offer" ? "have-remote-offer" : "stable";
  }

  async addIceCandidate(cand) {
    this.addedCandidates.push(cand);
  }

  async getStats() {
    return new Map([
      ["rtp1", { type: "inbound-rtp", kind: "audio", packetsReceived: this.statsPackets }],
    ]);
  }

  close() {
    this.connectionState = "closed";
  }
}

test("oneToOneCallRtc restartIce sends { iceRestart: true, sdpEpoch }, enforces post-restart answer/RTP sequencing, and ignores stale epoch answers", async () => {
  const pcs = [];
  const socket = createMockSocket();
  const errors = [];
  const rtc = createOneToOneCallRtcClient({
    apiBaseUrl: "http://127.0.0.1",
    getAuthToken: () => "tok",
    socket,
    fetchFn: async () => ({
      ok: true,
      async json() {
        return { mode: "stun-only", iceServers: [{ urls: "stun:127.0.0.1:3478" }] };
      },
    }),
    getMediaDevices: () => ({ getUserMedia: async () => makeFakeStream() }),
    PeerConnectionClass: class extends IceRestartMockPeerConnection {
      constructor() {
        super();
        pcs.push(this);
      }
    },
    disconnectGraceMs: 60,
    onError: (e) => errors.push(e),
  });

  const callId = "507f1f77bcf86cd799439901";
  let pktTimer = null;
  try {
    await rtc.startCall({ callId, isCaller: true });
    const pc = pcs[0];
    socket.trigger("call:signal:answer", { callId, description: { type: "answer", sdp: "v=0\r\n" } });
    await new Promise((r) => setTimeout(r, 15));
    // Directly drive connected + pre-restart packets (e.g., 10)
    pc.connectionState = "connected";
    pc.statsPackets = 10;
    pc.onconnectionstatechange?.();

    // Trigger ICE restart & emit local candidate before offerAck arrives -> must buffer & flush with sdpEpoch: 1
    const restartPromise = rtc.restartIce(callId, { postRestartConnectTimeoutMs: 1200 });

    await new Promise((r) => setTimeout(r, 15));
    const restartEmit = socket.emitted.find((e) => e.event === "call:signal:offer" && e.payload?.iceRestart === true);
    assert.ok(restartEmit, "Expected call:signal:offer with iceRestart: true");
    assert.equal(restartEmit.payload.sdpEpoch, 0);
    assert.deepEqual(pc.offerArgs.at(-1), { iceRestart: true });

    // Early candidate during awaitingRestartAckEpoch must wait and carry targetEpoch = 1 once ack arrives
    pc.onicecandidate?.({
      candidate: { candidate: "candidate:early 1 UDP 1 127.0.0.1 9000 typ host", sdpMid: "0", sdpMLineIndex: 0, usernameFragment: "newUfrag" },
    });
    assert.equal(socket.emitted.some((e) => e.event === "call:signal:ice-candidate"), false);

    // Even while pc was previously connected and received tail packets (15), must NOT resolve before post-restart answer!
    pc.statsPackets = 15;
    restartEmit.ack?.({ ok: true, callId, sdpEpoch: 1 });
    await new Promise((r) => setTimeout(r, 15));
    const flushedCand = socket.emitted.find((e) => e.event === "call:signal:ice-candidate");
    assert.equal(flushedCand?.payload?.sdpEpoch, 1);

    // Stale epoch 0 answer & stale candidate must be ignored cleanly
    socket.trigger("call:signal:answer", {
      callId,
      sdpEpoch: 0,
      description: { type: "answer", sdp: "v=0\r\n" },
    });
    socket.trigger("call:signal:ice-candidate", {
      callId,
      sdpEpoch: 0,
      candidate: { candidate: "candidate:stale0" },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(pc.remoteDescription.sdp, "v=0\r\n");
    assert.equal(pc.addedCandidates.length, 0);

    // During restart, transient disconnected + failed do not falsely trigger hangup
    pc.connectionState = "disconnected";
    pc.onconnectionstatechange?.();
    await new Promise((r) => setTimeout(r, 80));
    pc.connectionState = "failed";
    pc.onconnectionstatechange?.();
    assert.equal(socket.emitted.some((e) => e.event === "call:hangup"), false);

    // Deliver epoch 1 post-restart answer, then advance connection & inbound RTP packets
    socket.trigger("call:signal:answer", {
      callId,
      sdpEpoch: 1,
      description: { type: "answer", sdp: "v=0\r\no=- 9 9 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=ice-ufrag:ans1\r\na=ice-pwd:pwd1\r\n" },
    });
    await new Promise((r) => setTimeout(r, 15));
    pc.connectionState = "connected";
    pc.onconnectionstatechange?.();
    pktTimer = setTimeout(() => {
      pc.statsPackets = 25;
    }, 50);

    const res = await restartPromise;
    assert.equal(res.ok, true);
    assert.equal(res.sdpEpoch, 1);
    assert.equal(errors.length, 0);
  } finally {
    if (pktTimer) clearTimeout(pktTimer);
    rtc.cleanup();
  }
});

test("oneToOneCallRtc handles glare cleanly (polite rollback, impolite ignore, and authoritative server CAS handoff without fatal failure)", async () => {
  const pcs = [];
  const calleeSocket = createMockSocket();
  const calleeRtc = createOneToOneCallRtcClient({
    apiBaseUrl: "http://127.0.0.1",
    getAuthToken: () => "tok",
    socket: calleeSocket,
    fetchFn: async () => ({
      ok: true,
      async json() {
        return { mode: "stun-only", iceServers: [] };
      },
    }),
    getMediaDevices: () => ({ getUserMedia: async () => makeFakeStream() }),
    PeerConnectionClass: class extends IceRestartMockPeerConnection {
      constructor() {
        super();
        pcs.push(this);
      }
    },
  });

  try {
    const callId = "507f1f77bcf86cd799439902";
    await calleeRtc.startCall({ callId, isCaller: false });
    const calleePc = pcs[0];
    await calleePc.setLocalDescription(await calleePc.createOffer());
    assert.equal(calleePc.signalingState, "have-local-offer");

    calleeSocket.trigger("call:signal:offer", {
      callId,
      sdpEpoch: 1,
      iceRestart: true,
      description: { type: "offer", sdp: "v=0\r\no=- 3 3 IN IP4 127.0.0.1\r\n" },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calleePc.rollbacks, 1);
    const ansEmit = calleeSocket.emitted.find((e) => e.event === "call:signal:answer");
    assert.equal(ansEmit?.payload?.sdpEpoch, 1);
  } finally {
    calleeRtc.cleanup();
  }

  // Impolite caller ignores same-epoch collision, BUT accepts authoritative server higher-epoch CAS offer during restartIce() & succeeds via supersededByRemoteOffer!
  const callerPcs = [];
  const callerSocket = createMockSocket();
  const callerRtc = createOneToOneCallRtcClient({
    apiBaseUrl: "http://127.0.0.1",
    getAuthToken: () => "tok",
    socket: callerSocket,
    fetchFn: async () => ({
      ok: true,
      async json() {
        return { mode: "stun-only", iceServers: [] };
      },
    }),
    getMediaDevices: () => ({ getUserMedia: async () => makeFakeStream() }),
    PeerConnectionClass: class extends IceRestartMockPeerConnection {
      constructor() {
        super();
        callerPcs.push(this);
      }
    },
  });

  let pktTimer2 = null;
  try {
    const cId2 = "507f1f77bcf86cd799439903";
    await callerRtc.startCall({ callId: cId2, isCaller: true });
    const cPc = callerPcs[0];
    callerSocket.trigger("call:signal:answer", { callId: cId2, description: { type: "answer", sdp: "v=0\r\n" } });
    await new Promise((r) => setTimeout(r, 15));
    cPc.connectionState = "connected";
    cPc.statsPackets = 5;

    // Same-epoch (0) offer during local offer is ignored by impolite caller
    await cPc.setLocalDescription(await cPc.createOffer());
    callerSocket.trigger("call:signal:offer", {
      callId: cId2,
      sdpEpoch: 0,
      description: { type: "offer", sdp: "v=0\r\no=- 4 4 IN IP4 127.0.0.1\r\n" },
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(cPc.rollbacks, 0);
    await cPc.setLocalDescription({ type: "rollback" });

    // Start local restartIce() at baseEpoch 0 -> while waiting on ack, peer's authoritative CAS epoch-1 offer arrives -> ack returns STALE_NEGOTIATION -> caller answers & succeeds cleanly!
    const restartPromise = callerRtc.restartIce(cId2, { postRestartConnectTimeoutMs: 1200 });
    await new Promise((r) => setTimeout(r, 15));
    const localRestartEmit = callerSocket.emitted.find(
      (e) => e.event === "call:signal:offer" && e.payload?.iceRestart === true
    );
    assert.ok(localRestartEmit);

    callerSocket.trigger("call:signal:offer", {
      callId: cId2,
      sdpEpoch: 1,
      iceRestart: true,
      description: { type: "offer", sdp: "v=0\r\no=- 5 5 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=ice-ufrag:win1\r\na=ice-pwd:winPwd1\r\n" },
    });
    await new Promise((r) => setTimeout(r, 20));
    localRestartEmit.ack?.({ ok: false, code: "STALE_NEGOTIATION" });
    cPc.connectionState = "connected";
    cPc.onconnectionstatechange?.();
    pktTimer2 = setTimeout(() => {
      cPc.statsPackets = 12;
    }, 40);

    const glareRes = await restartPromise;
    assert.equal(glareRes.ok, true);
    assert.equal(glareRes.supersededByRemoteOffer, true);
    assert.equal(glareRes.sdpEpoch, 1);

    // Also verify ack-before-offer race + next-epoch remote candidate buffering + winning answer candidate NOT wiped:
    // Bump to epoch 1 settled first; start restart 2 at baseEpoch 1 -> peer's candidate for epoch 2 arrives early (buffered!) ->
    // STALE_NEGOTIATION ack arrives BEFORE peer's epoch-2 offer (`currentSdpEpoch: 2`) -> peer's offer arrives, buffered cand flushed, local answer emitted with sdpEpoch: 2 & local candidate emitted with sdpEpoch: 2!
    cPc.statsPackets = 20;
    const restartAckFirst = callerRtc.restartIce(cId2, { postRestartConnectTimeoutMs: 1200 });
    await new Promise((r) => setTimeout(r, 15));
    const localRestart2 = callerSocket.emitted.filter(
      (e) => e.event === "call:signal:offer" && e.payload?.iceRestart === true
    ).at(-1);
    assert.equal(localRestart2?.payload?.sdpEpoch, 1);

    // Next-epoch (2) remote candidate arrives BEFORE winning offer advances currentSdpEpoch
    callerSocket.trigger("call:signal:ice-candidate", {
      callId: cId2,
      sdpEpoch: 2,
      candidate: { candidate: "candidate:nextEpoch2 1 UDP 1 127.0.0.1 9111 typ host", usernameFragment: "win2" },
    });

    // Losing ack arrives FIRST with server's currentSdpEpoch: 2
    localRestart2.ack?.({ ok: false, code: "STALE_NEGOTIATION", currentSdpEpoch: 2 });
    await new Promise((r) => setTimeout(r, 15));

    // Peer's winning epoch-2 offer now arrives -> flushes buffered nextEpoch2 candidate -> gathers winning answer candidate -> succeeds!
    callerSocket.trigger("call:signal:offer", {
      callId: cId2,
      sdpEpoch: 2,
      iceRestart: true,
      description: { type: "offer", sdp: "v=0\r\no=- 6 6 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=ice-ufrag:win2\r\na=ice-pwd:winPwd2\r\n" },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(cPc.addedCandidates.some((c) => c.candidate.includes("nextEpoch2")), "Next-epoch candidate must be buffered, not dropped");
    cPc.onicecandidate?.({
      candidate: { candidate: "candidate:ans2cand 1 UDP 1 127.0.0.1 9222 typ host", sdpMid: "0", sdpMLineIndex: 0, usernameFragment: "ansU2" },
    });
    const ans2CandEmit = callerSocket.emitted.find(
      (e) => e.event === "call:signal:ice-candidate" && e.payload?.candidate?.candidate?.includes("ans2cand")
    );
    assert.equal(ans2CandEmit?.payload?.sdpEpoch, 2);

    cPc.connectionState = "connected";
    cPc.onconnectionstatechange?.();
    const pktTimer3 = setTimeout(() => {
      cPc.statsPackets = 30;
    }, 40);
    let ackFirstRes;
    try {
      ackFirstRes = await restartAckFirst;
    } finally {
      clearTimeout(pktTimer3);
    }
    assert.equal(ackFirstRes.ok, true);
    assert.equal(ackFirstRes.supersededByRemoteOffer, true);
    assert.equal(ackFirstRes.sdpEpoch, 2);

    // Verify abort + immediate second restart: Restart #1's delayed finally must NOT clobber Restart #2's queued candidates/flags!
    const restartAbort1 = callerRtc.restartIce(cId2, { postRestartConnectTimeoutMs: 5000 });
    await new Promise((r) => setTimeout(r, 15));
    callerSocket.trigger("disconnect", "transport close");
    callerSocket.connected = true;
    // Start Restart #2 immediately while Restart #1 promise unwinds!
    const restartImmediate2 = callerRtc.restartIce(cId2, { postRestartConnectTimeoutMs: 800 });
    await new Promise((r) => setTimeout(r, 15));
    cPc.onicecandidate?.({
      candidate: { candidate: "candidate:r2cand 1 UDP 1 127.0.0.1 9333 typ host", sdpMid: "0", sdpMLineIndex: 0, usernameFragment: "r2u" },
    });
    const abortRes = await restartAbort1;
    assert.equal(abortRes.ok, false);
    assert.equal(abortRes.code, "SOCKET_DISCONNECTED");
    // Restart #2 MUST still be active with iceRestartInFlight === true!
    assert.equal(callerRtc.getState().iceRestartInFlight, true);
    const localRestart3 = callerSocket.emitted.filter(
      (e) => e.event === "call:signal:offer" && e.payload?.iceRestart === true
    ).at(-1);
    localRestart3.ack?.({ ok: true, callId: cId2, sdpEpoch: 3 });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(
      callerSocket.emitted.some(
        (e) => e.event === "call:signal:ice-candidate" && e.payload?.sdpEpoch === 3 && e.payload?.candidate?.candidate?.includes("r2cand")
      ),
      "Restart #1 finally must not wipe Restart #2 buffered local candidates"
    );
    callerRtc.cleanup();
    await restartImmediate2;
    assert.equal(callerRtc.getState().iceRestartInFlight, false);
  } finally {
    if (pktTimer2) clearTimeout(pktTimer2);
    callerRtc.cleanup();
  }
});

test("callStudioController invokes restartIce during recovery when inbound audio stalls and enters CONNECTED only after restart + media-connected ack", async () => {
  const socket = createMockSocket();
  let restartCalls = 0;
  let restartShouldSucceed = true;
  const hangupReasons = [];
  const ctrl = createCallStudioController({
    apiBaseUrl: "http://127.0.0.1",
    getAuthToken: () => "tok",
    getCurrentUser: () => ({ id: "bob", name: "Bob", tag: "bob" }),
    socket,
    fetchFn: async () => ({
      ok: true,
      async json() {
        return {
          call: { id: "c_rec_1", callerId: "alice", calleeId: "bob", status: "accepted", callerType: "human" },
          recoveryKey: "rk1",
        };
      },
    }),
    rtcClientFactory: () => ({
      startCall: async () => ({ callId: "c_rec_1" }),
      hangup: (reason) => {
        hangupReasons.push(reason);
      },
      cleanup: () => {},
      setMuted: () => false,
      getState: () => ({ activeCallId: "c_rec_1" }),
      hasInboundAudio: async () => false,
      restartIce: async () => {
        restartCalls += 1;
        return restartShouldSucceed ? { ok: true, sdpEpoch: 1 } : { ok: false, code: "STALE_NEGOTIATION" };
      },
    }),
    notificationAdapter: { supportsNotifications: () => false, closeIncomingNotification: () => {} },
    ringtoneManager: { startIncoming: async () => {}, stop: () => {}, getState: () => ({ status: "idle" }), onStateChange: () => () => {} },
  });

  try {
    // Trigger incoming + accept -> connected
    socket.trigger("call:incoming", {
      call: { id: "c_rec_1", callerId: "alice", calleeId: "bob", status: "ringing", callerType: "human" },
    });
    const acceptPromise = ctrl.acceptIncomingCall();
    const acc = socket.emitted.find((e) => e.event === "call:accept");
    assert.ok(acc);
    acc.ack({
      ok: true,
      call: { id: "c_rec_1", callerId: "alice", calleeId: "bob", status: "accepted", callerType: "human" },
      recoveryKey: "rk1",
    });
    await acceptPromise;
    socket.trigger("call:connected", { call: { id: "c_rec_1", status: "accepted", connectedAt: new Date().toISOString() }, connectedAt: new Date().toISOString() });
    assert.equal(ctrl.getState().callState, CALL_STATES.CONNECTED);

    // Drop and reconnect: mock respond to call:reconcile and call:media-connected
    socket.connected = false;
    socket.trigger("disconnect", "transport close");
    socket.connected = true;
    socket.trigger("connect");

    await new Promise((r) => setTimeout(r, 20));
    const rec = socket.emitted.find((e) => e.event === "call:reconcile");
    assert.ok(rec);
    rec.ack({
      ok: true,
      pendingCalls: [],
      activeCallState: { id: "c_rec_1", status: "accepted", recoveryKey: "rk2", mediaRequired: true },
    });

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(restartCalls, 1);
    const mc = socket.emitted.find((e) => e.event === "call:media-connected");
    assert.ok(mc);
    // Simulate transient INVALID_CALL_STATE race on first call:media-connected attempt -> verifies retry!
    mc.ack({ ok: false, code: "INVALID_CALL_STATE", error: "ICE restart negotiation must complete before confirming media." });
    await new Promise((r) => setTimeout(r, 180));
    const mcRetry = socket.emitted.filter((e) => e.event === "call:media-connected").at(1);
    assert.ok(mcRetry, "Expected recovery call:media-connected retry on transient INVALID_CALL_STATE");
    mcRetry.ack({ ok: true, connectedAt: new Date().toISOString(), call: { id: "c_rec_1", status: "accepted" } });
    assert.equal(ctrl.getState().callState, CALL_STATES.CONNECTED);

    // Failed ICE restart must fail recovery, emit call:hangup(media_error), NOT emit call:media-connected, & never stay CONNECTED
    restartShouldSucceed = false;
    socket.emitted.length = 0;
    socket.connected = false;
    socket.trigger("disconnect", "transport close");
    socket.connected = true;
    socket.trigger("connect");
    await new Promise((r) => setTimeout(r, 20));
    const rec2 = socket.emitted.find((e) => e.event === "call:reconcile");
    rec2.ack({
      ok: true,
      pendingCalls: [],
      activeCallState: { id: "c_rec_1", status: "accepted", recoveryKey: "rk3", mediaRequired: true },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(restartCalls, 2);
    assert.equal(ctrl.getState().callState, CALL_STATES.IDLE);
    assert.equal(socket.emitted.some((e) => e.event === "call:media-connected"), false);
    assert.equal(hangupReasons.includes("media_error"), true);
  } finally {
    ctrl.destroy();
  }
});
