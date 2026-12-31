import test from "node:test";
import assert from "node:assert/strict";
import { createOneToOneCallRtcClient } from "../src/services/oneToOneCallRtc.js";

function createMockSocket() {
  const listeners = new Map();
  const emitted = [];
  return {
    connected: true,
    emitted,
    listeners,
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
    },
    off(event, fn) {
      listeners.get(event)?.delete(fn);
    },
    emit(event, payload) {
      emitted.push({ event, payload });
    },
    trigger(event, payload) {
      for (const fn of listeners.get(event) || []) {
        fn(payload);
      }
    },
    listenerCount(event) {
      return listeners.get(event)?.size || 0;
    },
  };
}

class MockRTCPeerConnection {
  constructor(config) {
    this.config = config;
    this.connectionState = "new";
    this.remoteDescription = null;
    this.localDescription = null;
    this.addedTracks = [];
    this.addedCandidates = [];
    this.closed = false;
    this.ontrack = null;
    this.onicecandidate = null;
    this.onconnectionstatechange = null;
  }

  addTrack(track, stream) {
    this.addedTracks.push({ track, stream });
  }

  async createOffer() {
    return { type: "offer", sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n" };
  }

  async createAnswer() {
    return { type: "answer", sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n" };
  }

  async setLocalDescription(desc) {
    this.localDescription = desc;
  }

  async setRemoteDescription(desc) {
    this.remoteDescription = desc;
  }

  async addIceCandidate(candidate) {
    this.addedCandidates.push(candidate);
  }

  close() {
    this.closed = true;
    this.connectionState = "closed";
  }

  simulateState(state) {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }

  simulateIceState(iceState) {
    this.iceConnectionState = iceState;
    this.oniceconnectionstatechange?.();
  }
}

test("oneToOneCallRtcClient handles mic permission, duplicate prevention, ICE buffering, and cleanup", async (t) => {
  await t.test("starts caller session, exchanges offer/ICE/answer, delivers remote audio, and cleans up on hangup", async () => {
    const socket = createMockSocket();
    let activePc = null;
    const remoteStreams = [];
    const states = [];
    const stoppedTracks = [];

    const mockStream = {
      getTracks: () => [
        {
          kind: "audio",
          stop: () => stoppedTracks.push("audio_1"),
        },
      ],
    };

    const client = createOneToOneCallRtcClient({
      apiBaseUrl: "http://localhost:5000",
      getAuthToken: () => "jwt_token_123",
      socket,
      fetchFn: async (url) => {
        assert.equal(url, "http://localhost:5000/api/rtc/ice-servers");
        return {
          ok: true,
          json: async () => ({
            mode: "stun-only",
            iceTransportPolicy: "all",
            iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
          }),
        };
      },
      PeerConnectionClass: (cfg) => {
        activePc = new MockRTCPeerConnection(cfg);
        return activePc;
      },
      getMediaDevices: () => ({
        getUserMedia: async () => mockStream,
      }),
      onRemoteStream: (s) => remoteStreams.push(s),
      onConnectionStateChange: (s) => states.push(s),
    });

    const startRes = await client.startCall({ callId: "call_1", isCaller: true });
    assert.equal(startRes.iceMode, "stun-only");
    assert.equal(activePc.addedTracks.length, 1);
    assert.equal(socket.emitted[0].event, "call:signal:offer");

    // Prevent creating a second parallel RTCPeerConnection
    await assert.rejects(
      () => client.startCall({ callId: "call_1", isCaller: true }),
      /already active/i
    );

    // Buffered ICE arriving before remote answer is queued, then flushed upon answer
    await socket.trigger("call:signal:ice-candidate", {
      callId: "call_1",
      candidate: { candidate: "cand_before_answer" },
    });
    assert.equal(activePc.addedCandidates.length, 0);

    await socket.trigger("call:signal:answer", {
      callId: "call_1",
      description: { type: "answer", sdp: "v=0\r\n" },
    });
    assert.equal(activePc.addedCandidates.length, 1);

    // Remote track received
    const fakeRemoteStream = { id: "remote_audio" };
    activePc.ontrack?.({ streams: [fakeRemoteStream] });
    assert.equal(remoteStreams[0], fakeRemoteStream);

    // Transient disconnected does NOT end call prematurely
    activePc.simulateState("disconnected");
    assert.equal(client.getState().hasPeerConnection, true);
    activePc.simulateState("connected");

    // Hangup emits call:hangup, stops mic, clears listeners, detaches remote stream, and is idempotent
    client.hangup("hangup");
    client.cleanup();
    assert.equal(stoppedTracks.length, 1);
    assert.equal(activePc.closed, true);
    assert.equal(client.getState().hasPeerConnection, false);
    assert.equal(client.getState().listenersBound, false);
    assert.equal(remoteStreams[remoteStreams.length - 1], null);
    assert.equal(socket.listenerCount("call:signal:offer"), 0);
    assert.equal(
      socket.emitted.filter((e) => e.event === "call:hangup").length,
      1
    );
  });

  await t.test("handles microphone permission denial and missing microphone without leaking connections", async () => {
    for (const [errName, expectedCode] of [
      ["NotAllowedError", "MIC_PERMISSION_DENIED"],
      ["NotFoundError", "MIC_NOT_FOUND"],
    ]) {
      const socket = createMockSocket();
      const errors = [];
      let pcConstructed = false;

      const client = createOneToOneCallRtcClient({
        apiBaseUrl: "http://localhost:5000",
        getAuthToken: () => "jwt_token_123",
        socket,
        fetchFn: async () => ({
          ok: true,
          json: async () => ({ mode: "stun-only", iceServers: [] }),
        }),
        PeerConnectionClass: () => {
          pcConstructed = true;
          return new MockRTCPeerConnection({});
        },
        getMediaDevices: () => ({
          getUserMedia: async () => {
            throw Object.assign(new Error(errName), { name: errName });
          },
        }),
        onError: (e) => errors.push(e),
      });

      await assert.rejects(
        () => client.startCall({ callId: "call_denied", isCaller: false }),
        (err) => err.code === expectedCode
      );
      assert.equal(pcConstructed, false);
      assert.equal(errors[0].code, expectedCode);
      assert.equal(client.getState().hasPeerConnection, false);
      assert.equal(client.getState().listenersBound, false);
    }
  });

  await t.test("buffers early callee offer during pending getUserMedia and flushes answer cleanly once mic resolves", async () => {
    const socket = createMockSocket();
    let resolveMic = null;
    let activePc = null;

    const client = createOneToOneCallRtcClient({
      apiBaseUrl: "http://localhost:5000",
      getAuthToken: () => "jwt_token_123",
      socket,
      fetchFn: async () => ({
        ok: true,
        json: async () => ({ mode: "stun-only", iceServers: [] }),
      }),
      PeerConnectionClass: (cfg) => {
        activePc = new MockRTCPeerConnection(cfg);
        return activePc;
      },
      getMediaDevices: () => ({
        getUserMedia: () =>
          new Promise((resolve) => {
            resolveMic = resolve;
          }),
      }),
    });

    const startPromise = client.startCall({ callId: "call_callee_early", isCaller: false });
    // Yield so fetchIceServers finishes and startCall pauses on getUserMedia
    await new Promise((r) => setTimeout(r, 10));

    // Caller sends offer & early ICE while callee is still answering mic permission prompt
    socket.trigger("call:signal:offer", {
      callId: "call_callee_early",
      description: { type: "offer", sdp: "v=0\r\no=- 9 2 IN IP4 127.0.0.1\r\n" },
    });
    socket.trigger("call:signal:ice-candidate", {
      callId: "call_callee_early",
      candidate: { candidate: "cand_during_prompt" },
    });
    assert.equal(client.getState().hasPendingOffer, true);

    resolveMic({
      getTracks: () => [{ kind: "audio", stop: () => {} }],
    });
    await startPromise;

    assert.equal(activePc.addedCandidates.length, 1);
    assert.equal(socket.emitted.some((e) => e.event === "call:signal:answer"), true);
    client.cleanup();
  });

  await t.test("stops delayed getUserMedia tracks without creating zombie PeerConnection if hangup occurs mid-prompt", async () => {
    const socket = createMockSocket();
    let resolveMic = null;
    let pcConstructed = false;
    const stoppedTracks = [];

    const client = createOneToOneCallRtcClient({
      apiBaseUrl: "http://localhost:5000",
      getAuthToken: () => "jwt_token_123",
      socket,
      fetchFn: async () => ({
        ok: true,
        json: async () => ({ mode: "stun-only", iceServers: [] }),
      }),
      PeerConnectionClass: () => {
        pcConstructed = true;
        return new MockRTCPeerConnection({});
      },
      getMediaDevices: () => ({
        getUserMedia: () =>
          new Promise((resolve) => {
            resolveMic = resolve;
          }),
      }),
    });

    const startPromise = client.startCall({ callId: "call_abort_mid_prompt", isCaller: true });
    await new Promise((r) => setTimeout(r, 10));

    client.hangup("hangup");
    assert.equal(socket.emitted[0].event, "call:hangup");

    resolveMic({
      getTracks: () => [{ kind: "audio", stop: () => stoppedTracks.push("stopped") }],
    });
    const res = await startPromise;

    assert.equal(res.cancelled, true);
    assert.equal(stoppedTracks.length, 1);
    assert.equal(pcConstructed, false);
    assert.equal(client.getState().hasPeerConnection, false);
    assert.equal(client.getState().listenersBound, false);
  });

  await t.test("handles remote call:ended teardown and signals network hangup on PEER_CONNECTION_FAILED", async () => {
    const socket = createMockSocket();
    let activePc = null;
    const endedPayloads = [];
    const errors = [];

    const client = createOneToOneCallRtcClient({
      apiBaseUrl: "http://localhost:5000",
      getAuthToken: () => "jwt_token_123",
      socket,
      fetchFn: async () => ({
        ok: true,
        json: async () => ({ mode: "stun-only", iceServers: [] }),
      }),
      PeerConnectionClass: (cfg) => {
        activePc = new MockRTCPeerConnection(cfg);
        return activePc;
      },
      getMediaDevices: () => ({
        getUserMedia: async () => ({ getTracks: () => [{ kind: "audio", stop: () => {} }] }),
      }),
      onEnded: (p) => endedPayloads.push(p),
      onError: (e) => errors.push(e),
    });

    await client.startCall({ callId: "call_net_fail", isCaller: true });
    activePc.simulateState("failed");

    assert.equal(errors[0].code, "PEER_CONNECTION_FAILED");
    assert.equal(
      socket.emitted.some((e) => e.event === "call:hangup" && e.payload.reason === "network"),
      true
    );
    assert.equal(client.getState().hasPeerConnection, false);

    // Remote call:ended clears active state cleanly
    await client.startCall({ callId: "call_remote_end", isCaller: false });
    socket.trigger("call:ended", { call: { id: "call_remote_end" }, status: "ended" });
    assert.equal(endedPayloads.length, 1);
    assert.equal(client.getState().hasPeerConnection, false);
    assert.equal(client.getState().listenersBound, false);
  });

  await t.test("setMuted toggles track.enabled without stopping tracks and resets on cleanup", async () => {
    const socket = createMockSocket();
    const audioTrack = { kind: "audio", enabled: true, stopped: false, stop() { this.stopped = true; } };

    const client = createOneToOneCallRtcClient({
      apiBaseUrl: "http://localhost:5000",
      getAuthToken: () => "jwt_token_123",
      socket,
      fetchFn: async () => ({
        ok: true,
        json: async () => ({ mode: "stun-only", iceServers: [] }),
      }),
      PeerConnectionClass: (cfg) => new MockRTCPeerConnection(cfg),
      getMediaDevices: () => ({
        getUserMedia: async () => ({ getTracks: () => [audioTrack] }),
      }),
    });

    await client.startCall({ callId: "call_mute_test", isCaller: true });
    assert.equal(audioTrack.enabled, true);
    assert.equal(client.getState().isMuted, false);

    assert.equal(client.setMuted(true), true);
    assert.equal(audioTrack.enabled, false);
    assert.equal(audioTrack.stopped, false);
    assert.equal(client.getState().isMuted, true);

    assert.equal(client.setMuted(false), false);
    assert.equal(audioTrack.enabled, true);
    assert.equal(audioTrack.stopped, false);

    client.setMuted(true);
    client.hangup("hangup");
    assert.equal(audioTrack.stopped, true);
    assert.equal(client.getState().isMuted, false);
  });

  await t.test("PEER_DISCONNECTED grace timeout stops tracks, closes PC, and emits call:hangup(network)", async () => {
    const socket = createMockSocket();
    let activePc = null;
    const errors = [];
    const audioTrack = { kind: "audio", enabled: true, stopped: false, stop() { this.stopped = true; } };

    const client = createOneToOneCallRtcClient({
      apiBaseUrl: "http://localhost:5000",
      getAuthToken: () => "jwt_token_123",
      socket,
      disconnectGraceMs: 25,
      fetchFn: async () => ({
        ok: true,
        json: async () => ({ mode: "stun-only", iceServers: [] }),
      }),
      PeerConnectionClass: (cfg) => {
        activePc = new MockRTCPeerConnection(cfg);
        return activePc;
      },
      getMediaDevices: () => ({
        getUserMedia: async () => ({ getTracks: () => [audioTrack] }),
      }),
      onError: (err) => errors.push(err),
    });

    await client.startCall({ callId: "call_disc_timeout", isCaller: true });
    activePc.simulateState("connected");
    activePc.simulateState("disconnected");

    await new Promise((r) => setTimeout(r, 45));

    assert.equal(errors.some((e) => e.code === "PEER_DISCONNECTED"), true);
    assert.equal(audioTrack.stopped, true);
    assert.equal(activePc.closed, true);
    assert.equal(client.getState().hasPeerConnection, false);
    assert.equal(client.getState().activeCallId, null);
    assert.equal(
      socket.emitted.some(
        (e) =>
          e.event === "call:hangup" &&
          e.payload.callId === "call_disc_timeout" &&
          e.payload.reason === "network"
      ),
      true
    );
  });

  await t.test("iceConnectionState 'completed' fallback notifies connected once without duplicate emits, and failed state never reports connected", async () => {
    const socket = createMockSocket();
    let activePc = null;
    const states = [];

    const client = createOneToOneCallRtcClient({
      apiBaseUrl: "http://localhost:5000",
      getAuthToken: () => "jwt_token_123",
      socket,
      fetchFn: async () => ({
        ok: true,
        json: async () => ({ mode: "stun-only", iceServers: [] }),
      }),
      PeerConnectionClass: (cfg) => {
        activePc = new MockRTCPeerConnection(cfg);
        return activePc;
      },
      getMediaDevices: () => ({
        getUserMedia: async () => ({ getTracks: () => [{ kind: "audio", stop: () => {} }] }),
      }),
      onConnectionStateChange: ({ state }) => states.push(state),
    });

    await client.startCall({ callId: "call_ice_completed", isCaller: true });
    socket.trigger("call:signal:answer", {
      callId: "call_ice_completed",
      description: { type: "answer", sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n" },
    });
    await new Promise((r) => setTimeout(r, 10));
    activePc.simulateIceState("completed");
    activePc.simulateState("connected");
    assert.deepEqual(
      states.filter((s) => s === "connected"),
      ["connected"]
    );
    client.cleanup();

    const failSocket = createMockSocket();
    let failPc = null;
    const failStates = [];
    const failClient = createOneToOneCallRtcClient({
      apiBaseUrl: "http://localhost:5000",
      getAuthToken: () => "jwt_token_123",
      socket: failSocket,
      fetchFn: async () => ({
        ok: true,
        json: async () => ({ mode: "stun-only", iceServers: [] }),
      }),
      PeerConnectionClass: (cfg) => {
        failPc = new MockRTCPeerConnection(cfg);
        return failPc;
      },
      getMediaDevices: () => ({
        getUserMedia: async () => ({ getTracks: () => [{ kind: "audio", stop: () => {} }] }),
      }),
      onConnectionStateChange: ({ state }) => failStates.push(state),
    });

    await failClient.startCall({ callId: "call_ice_failed_no_timer", isCaller: true });
    failPc.simulateIceState("failed");
    assert.equal(failStates.includes("connected"), false);
    assert.equal(failStates.includes("failed"), true);
    failClient.cleanup();
  });
});
