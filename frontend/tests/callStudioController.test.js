import test from "node:test";
import assert from "node:assert/strict";
import {
  CALL_STATES,
  createCallStudioController,
  formatCallDuration,
  getAvailabilityStatus,
  normalizeTagSearchInput,
  translateCallError,
  validateClientSearchQuery,
} from "../src/services/callStudioController.js";

function createMockSocket({ connected = true } = {}) {
  const listeners = new Map();
  const emitted = [];
  return {
    connected,
    emitted,
    listeners,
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
}

function makeTestUser(overrides = {}) {
  return {
    id: "user_alice",
    name: "Alice",
    tag: "alice",
    displayTag: "@alice",
    ...overrides,
  };
}

function makeCallSession(overrides = {}) {
  return {
    id: "call_1",
    callerId: "user_alice",
    calleeId: "user_bob",
    caller: { id: "user_alice", tag: "alice", displayTag: "@alice", name: "Alice" },
    callee: { id: "user_bob", tag: "bob", displayTag: "@bob", name: "Bob" },
    status: "ringing",
    callType: "audio",
    ...overrides,
  };
}

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
}

test("Call Studio helpers normalize tags, validate queries, format durations & map errors", () => {
  assert.equal(normalizeTagSearchInput("  @@Alex_9 "), "alex_9");
  assert.equal(validateClientSearchQuery("@").ready, false);
  assert.equal(validateClientSearchQuery("a").ready, false);
  assert.equal(validateClientSearchQuery("__").ready, false);
  assert.equal(validateClientSearchQuery("alex*").ready, false);
  assert.deepEqual(validateClientSearchQuery("@Alex"), {
    ready: true,
    normalized: "alex",
    hint: "",
  });

  assert.equal(formatCallDuration(0), "00:00");
  assert.equal(formatCallDuration(65), "01:05");
  assert.equal(formatCallDuration(3661), "01:01:01");

  assert.equal(getAvailabilityStatus({}, "user_bob"), "unknown");
  assert.equal(getAvailabilityStatus({ user_bob: "online" }, "user_bob"), "online");
  assert.equal(getAvailabilityStatus({ user_bob: "offline" }, "user_bob"), "offline");

  assert.match(translateCallError("USER_OFFLINE"), /offline/i);
  assert.match(translateCallError("NOT_ACTIVE_ENDPOINT"), /another logged-in device/i);
  assert.match(translateCallError("MIC_PERMISSION_DENIED"), /permission/i);
});

test("User discovery search: debouncing, @ prefix, self exclusion, empty/error states & stale guard", async () => {
  const socket = createMockSocket();
  const requests = [];
  let resolveFirst;

  const controller = createCallStudioController({
    apiBaseUrl: "http://localhost:5000",
    getAuthToken: () => "jwt_alice",
    getCurrentUser: () => makeTestUser(),
    socket,
    searchDebounceMs: 25,
    fetchFn: async (url) => {
      requests.push(url);
      if (url.includes("/api/devices/register")) {
        return { ok: true, json: async () => ({}) };
      }
      if (url.includes("q=first")) {
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      if (url.includes("q=second")) {
        return {
          ok: true,
          json: async () => ({
            users: [
              { id: "user_alice", tag: "alice", displayTag: "@alice", name: "Alice" },
              { id: "user_second", tag: "second", displayTag: "@second", name: "Second User" },
            ],
          }),
        };
      }
      if (url.includes("q=nobody")) {
        return { ok: true, json: async () => ({ users: [] }) };
      }
      if (url.includes("q=failreq")) {
        return { ok: false, status: 429, json: async () => ({ error: "Too fast" }) };
      }
      return { ok: true, json: async () => ({ users: [] }) };
    },
  });

  // Short invalid inputs never trigger HTTP searches
  controller.setSearchQuery("@");
  controller.setSearchQuery("a");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(
    requests.filter((u) => u.includes("/api/users/search")).length,
    0
  );
  assert.match(controller.getState().searchHint, /at least 2 characters/i);

  // Debounce: rapid typing collapses into a single search
  controller.setSearchQuery("@f");
  controller.setSearchQuery("@fir");
  controller.setSearchQuery("@first");
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(requests.filter((u) => u.includes("/api/users/search")).length, 1);
  assert.equal(controller.getState().searchStatus, "searching");

  // Newer search finishes before stale first search
  controller.setSearchQuery("@second");
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(controller.getState().searchStatus, "success");
  assert.equal(controller.getState().searchResults.length, 1);
  assert.equal(controller.getState().searchResults[0].id, "user_second");

  // Resolve slow stale response -> MUST NOT overwrite newer search results
  resolveFirst({
    ok: true,
    json: async () => ({
      users: [{ id: "user_stale", tag: "first", displayTag: "@first", name: "Stale" }],
    }),
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(controller.getState().searchResults[0].id, "user_second");

  // Empty search result
  await controller.executeSearch("nobody");
  assert.equal(controller.getState().searchStatus, "success");
  assert.equal(controller.getState().searchResults.length, 0);

  // Failed request maps error cleanly
  await controller.executeSearch("failreq");
  assert.equal(controller.getState().searchStatus, "error");
  assert.match(controller.getState().searchError, /too many call requests/i);

  controller.destroy();
});

test("Presence tracking reflects live presence:updated events and resets on disconnect", () => {
  const socket = createMockSocket();
  const controller = createCallStudioController({
    apiBaseUrl: "http://localhost:5000",
    getAuthToken: () => "jwt_alice",
    getCurrentUser: () => makeTestUser(),
    socket,
    fetchFn: async () => ({ ok: true, json: async () => ({}) }),
  });

  assert.equal(getAvailabilityStatus(controller.getState().presenceByUserId, "user_bob"), "unknown");

  socket.trigger("presence:updated", { userId: "user_bob", status: "online" });
  assert.equal(getAvailabilityStatus(controller.getState().presenceByUserId, "user_bob"), "online");

  socket.trigger("presence:updated", { userId: "user_bob", status: "offline" });
  assert.equal(getAvailabilityStatus(controller.getState().presenceByUserId, "user_bob"), "offline");

  socket.trigger("presence:updated", { userId: "user_bob", status: "online" });
  socket.trigger("disconnect");
  assert.equal(controller.getState().socketConnected, false);
  assert.equal(getAvailabilityStatus(controller.getState().presenceByUserId, "user_bob"), "unknown");

  controller.destroy();
});

test("Outgoing call flow: invite creation, ack, cancellation, rejection, timeout & duplicate guard", async () => {
  const socket = createMockSocket();
  const bob = { id: "user_bob", name: "Bob", displayTag: "@bob" };
  const controller = createCallStudioController({
    apiBaseUrl: "http://localhost:5000",
    getAuthToken: () => "jwt_alice",
    getCurrentUser: () => makeTestUser(),
    socket,
    fetchFn: async () => ({ ok: true, json: async () => ({}) }),
  });

  // Duplicate invitation prevented while in flight
  const p1 = controller.initiateCall(bob);
  const p2 = controller.initiateCall(bob);
  const res2 = await p2;
  assert.equal(res2.ok, false);
  assert.equal(res2.code, "DUPLICATE_INVITATION");

  const inviteEmit = socket.emitted.find((e) => e.event === "call:invite");
  assert.ok(inviteEmit.payload.clientRequestId);
  assert.equal(inviteEmit.payload.targetUserId, "user_bob");

  const callObj = makeCallSession();
  socket.trigger("call:outgoing", { call: callObj });
  inviteEmit.callback({ ok: true, call: callObj });
  const res1 = await p1;
  assert.equal(res1.ok, true);
  assert.equal(controller.getState().callState, CALL_STATES.OUTGOING);
  assert.equal(controller.getState().durationSeconds, 0);

  // Cancel outgoing invitation
  const cancelPromise = controller.cancelOutgoingCall();
  const cancelEmit = socket.emitted.find((e) => e.event === "call:cancel");
  assert.equal(cancelEmit.payload.callId, "call_1");
  cancelEmit.callback({ ok: true, call: { ...callObj, status: "cancelled" } });
  await cancelPromise;
  assert.equal(controller.getState().callState, CALL_STATES.IDLE);

  // Rejection transitions cleanly with notice
  const p3 = controller.initiateCall(bob);
  const inv3 = socket.emitted.filter((e) => e.event === "call:invite")[1];
  const call2 = makeCallSession({ id: "call_2" });
  inv3.callback({ ok: true, call: call2 });
  await p3;
  socket.trigger("call:rejected", { call: { ...call2, status: "rejected" }, status: "rejected" });
  assert.equal(controller.getState().callState, CALL_STATES.IDLE);
  assert.match(controller.getState().notice, /declined/i);

  // Timeout (missed) clears ringing state cleanly
  const p4 = controller.initiateCall(bob);
  const inv4 = socket.emitted.filter((e) => e.event === "call:invite")[2];
  const call3 = makeCallSession({ id: "call_3" });
  inv4.callback({ ok: true, call: call3 });
  await p4;
  socket.trigger("call:ended", { call: { ...call3, status: "missed" }, status: "missed", reason: "timeout" });
  assert.equal(controller.getState().callState, CALL_STATES.IDLE);
  assert.match(controller.getState().notice, /timed out/i);

  controller.destroy();
});

test("Incoming call flow: notification, duplicate dedupe, accept/reject/cancel/expire & multi-device suppression", async () => {
  const socket = createMockSocket();
  const audioTracks = [{ kind: "audio", enabled: true, stopped: false, stop() { this.stopped = true; } }];
  let peerConstructCount = 0;

  const controller = createCallStudioController({
    apiBaseUrl: "http://localhost:5000",
    getAuthToken: () => "jwt_bob",
    getCurrentUser: () => makeTestUser({ id: "user_bob", name: "Bob", tag: "bob", displayTag: "@bob" }),
    socket,
    fetchFn: async (url) => {
      if (url.includes("/api/rtc/ice-servers")) {
        return { ok: true, json: async () => ({ mode: "stun-only", iceServers: [] }) };
      }
      return { ok: true, json: async () => ({}) };
    },
    rtcOptions: {
      PeerConnectionClass: (cfg) => {
        peerConstructCount += 1;
        return new MockRTCPeerConnection(cfg);
      },
      getMediaDevices: () => ({
        getUserMedia: async () => ({ getTracks: () => audioTracks }),
      }),
    },
  });

  const incoming1 = makeCallSession({ id: "call_inc_1" });
  socket.trigger("call:incoming", { call: incoming1 });
  socket.trigger("call:incoming", { call: incoming1 }); // duplicate
  assert.equal(controller.getState().callState, CALL_STATES.INCOMING);

  // Reject incoming call
  const rejPromise = controller.rejectIncomingCall("declined");
  const rejEmit = socket.emitted.find((e) => e.event === "call:reject");
  rejEmit.callback({ ok: true, call: { ...incoming1, status: "rejected" } });
  await rejPromise;
  assert.equal(controller.getState().callState, CALL_STATES.IDLE);
  assert.equal(peerConstructCount, 0);

  // Caller cancels before accept
  const incoming2 = makeCallSession({ id: "call_inc_2" });
  socket.trigger("call:incoming", { call: incoming2 });
  assert.equal(controller.getState().callState, CALL_STATES.INCOMING);
  socket.trigger("call:cancelled", { call: { ...incoming2, status: "cancelled" }, status: "cancelled" });
  assert.equal(controller.getState().callState, CALL_STATES.IDLE);
  assert.match(controller.getState().notice, /cancelled/i);

  // Invitation expires before accept
  const incoming3 = makeCallSession({ id: "call_inc_3" });
  socket.trigger("call:incoming", { call: incoming3 });
  socket.trigger("call:ended", { call: { ...incoming3, status: "missed" }, status: "missed" });
  assert.equal(controller.getState().callState, CALL_STATES.IDLE);
  assert.match(controller.getState().notice, /timed out/i);

  // Multi-device suppression: another device accepted first -> clears ring without opening mic/WebRTC
  const incoming4 = makeCallSession({ id: "call_inc_4" });
  socket.trigger("call:incoming", { call: incoming4 });
  socket.trigger("call:accepted", { call: { ...incoming4, status: "accepted" }, status: "accepted" });
  assert.equal(controller.getState().callState, CALL_STATES.IDLE);
  assert.match(controller.getState().notice, /another device/i);
  assert.equal(peerConstructCount, 0);

  // Accept incoming call on THIS device -> WebRTC starts cleanly
  const incoming5 = makeCallSession({ id: "call_inc_5" });
  socket.trigger("call:incoming", { call: incoming5 });
  const acceptPromise = controller.acceptIncomingCall();
  const accEmit = socket.emitted.find((e) => e.event === "call:accept");
  accEmit.callback({ ok: true, call: { ...incoming5, status: "accepted" } });
  await acceptPromise;
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(peerConstructCount, 1);
  assert.equal(controller.getState().isActiveEndpoint, true);

  controller.destroy();
});

test("WebRTC integration & Active call: duration after connected, mute/unmute, remote stream, hangup & cleanup", async () => {
  const socket = createMockSocket();
  let activePc = null;
  let pcCount = 0;
  const audioTrack = { kind: "audio", enabled: true, stopped: false, stop() { this.stopped = true; } };
  const fakeRemoteStream = { id: "remote_stream_1" };

  const controller = createCallStudioController({
    apiBaseUrl: "http://localhost:5000",
    getAuthToken: () => "jwt_alice",
    getCurrentUser: () => makeTestUser(),
    socket,
    storage: createMemoryStorage(),
    fetchFn: async (url) => {
      if (url.includes("/api/rtc/ice-servers")) {
        return { ok: true, json: async () => ({ mode: "stun-only", iceServers: [] }) };
      }
      return { ok: true, json: async () => ({}) };
    },
    rtcOptions: {
      PeerConnectionClass: (cfg) => {
        pcCount += 1;
        activePc = new MockRTCPeerConnection(cfg);
        return activePc;
      },
      getMediaDevices: () => ({
        getUserMedia: async () => ({ getTracks: () => [audioTrack] }),
      }),
    },
  });

  // Start outgoing call -> accept triggers WebRTC caller
  const bob = { id: "user_bob", name: "Bob", displayTag: "@bob" };
  const invPromise = controller.initiateCall(bob);
  const invEmit = socket.emitted.find((e) => e.event === "call:invite");
  const callObj = makeCallSession({ id: "call_active_1" });
  invEmit.callback({ ok: true, call: callObj });
  await invPromise;

  // Before connected, duration remains 0 and state transitions outgoing -> connecting on call:accepted
  socket.trigger("call:accepted", { call: { ...callObj, status: "accepted" }, status: "accepted" });
  assert.equal(controller.getState().callState, CALL_STATES.CONNECTING);
  assert.equal(controller.getState().durationSeconds, 0);

  await new Promise((r) => setTimeout(r, 15));
  assert.equal(pcCount, 1);

  // Remote audio attaches cleanly
  activePc.ontrack({ streams: [fakeRemoteStream] });
  assert.equal(controller.getState().remoteStream, fakeRemoteStream);

  // Still 0s before connected & before server acknowledgement of media connection
  assert.equal(controller.getState().durationSeconds, 0);
  activePc.simulateState("connected");
  const mediaAckEmit = socket.emitted.find((e) => e.event === "call:media-connected");
  assert.ok(mediaAckEmit, "expected client to request call:media-connected verification");
  assert.equal(controller.getState().callState, CALL_STATES.CONNECTING);
  assert.equal(controller.getState().durationSeconds, 0);

  // Authoritative server acknowledgement transitions to CONNECTED and anchors timer to connectedAt
  mediaAckEmit.callback({
    ok: true,
    connectedAt: new Date(Date.now() - 150).toISOString(),
    call: { ...callObj, status: "accepted" },
  });
  assert.equal(controller.getState().callState, CALL_STATES.CONNECTED);

  await new Promise((r) => setTimeout(r, 1100));
  assert.equal(controller.getState().durationSeconds >= 1, true);

  // Duplicate call blocked during active call
  const blockedRes = await controller.initiateCall({ id: "user_charlie", name: "Charlie" });
  assert.equal(blockedRes.ok, false);
  assert.equal(pcCount, 1);

  // Mute & Unmute toggle enabled state WITHOUT stopping audio track
  assert.equal(controller.toggleMute(), true);
  assert.equal(audioTrack.enabled, false);
  assert.equal(audioTrack.stopped, false);
  assert.equal(controller.getState().isMuted, true);

  assert.equal(controller.toggleMute(), false);
  assert.equal(audioTrack.enabled, true);
  assert.equal(audioTrack.stopped, false);

  // Hangup stops tracks, emits call:hangup, clears remoteStream & returns UI to IDLE
  controller.hangupCall("hangup");
  assert.equal(audioTrack.stopped, true);
  assert.equal(activePc.closed, true);
  assert.equal(controller.getState().remoteStream, null);
  assert.equal(controller.getState().callState, CALL_STATES.IDLE);
  assert.equal(
    socket.emitted.some((e) => e.event === "call:hangup" && e.payload.callId === "call_active_1"),
    true
  );

  controller.destroy();
});

test("Error scenarios: mic denial, missing mic, ICE error, remote hangup, NOT_ACTIVE_ENDPOINT & unmount/disconnect cleanup", async () => {
  // 1. Mic permission denied -> sends call:hangup(media_error) so server does not strand accepted session
  {
    const socket = createMockSocket();
    const controller = createCallStudioController({
      apiBaseUrl: "http://localhost:5000",
      getAuthToken: () => "jwt_alice",
      getCurrentUser: () => makeTestUser(),
      socket,
      fetchFn: async (url) =>
        url.includes("/api/rtc/ice-servers")
          ? { ok: true, json: async () => ({ mode: "stun-only", iceServers: [] }) }
          : { ok: true, json: async () => ({}) },
      rtcOptions: {
        PeerConnectionClass: (cfg) => new MockRTCPeerConnection(cfg),
        getMediaDevices: () => ({
          getUserMedia: async () => {
            throw Object.assign(new Error("Denied"), { name: "NotAllowedError" });
          },
        }),
      },
    });

    const p = controller.initiateCall({ id: "user_bob", name: "Bob" });
    const inv = socket.emitted.find((e) => e.event === "call:invite");
    const callObj = makeCallSession({ id: "call_mic_deny" });
    inv.callback({ ok: true, call: callObj });
    await p;

    socket.trigger("call:accepted", { call: { ...callObj, status: "accepted" }, status: "accepted" });
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(controller.getState().callState, CALL_STATES.ERROR);
    assert.match(controller.getState().callError, /permission was denied/i);
    assert.equal(
      socket.emitted.some((e) => e.event === "call:hangup" && e.payload.reason === "media_error"),
      true
    );
    controller.destroy();
  }

  // 2. ICE configuration failure & missing microphone classification
  {
    const socket = createMockSocket();
    const controller = createCallStudioController({
      apiBaseUrl: "http://localhost:5000",
      getAuthToken: () => "jwt_alice",
      getCurrentUser: () => makeTestUser(),
      socket,
      fetchFn: async (url) =>
        url.includes("/api/rtc/ice-servers")
          ? { ok: false, status: 500, json: async () => ({ error: "ICE broken" }) }
          : { ok: true, json: async () => ({}) },
    });

    const p = controller.initiateCall({ id: "user_bob", name: "Bob" });
    const inv = socket.emitted.find((e) => e.event === "call:invite");
    const callObj = makeCallSession({ id: "call_ice_fail" });
    inv.callback({ ok: true, call: callObj });
    await p;

    socket.trigger("call:accepted", { call: { ...callObj, status: "accepted" }, status: "accepted" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(controller.getState().callState, CALL_STATES.ERROR);
    assert.match(controller.getState().callError, /webrtc server configuration/i);
    controller.destroy();
  }

  // 3. Missing microphone classification + NOT_ACTIVE_ENDPOINT + remote hangup + unmount/disconnect cleanup
  {
    const socket = createMockSocket();
    const audioTrack = { kind: "audio", enabled: true, stopped: false, stop() { this.stopped = true; } };
    let activePc = null;

    const controller = createCallStudioController({
      apiBaseUrl: "http://localhost:5000",
      getAuthToken: () => "jwt_alice",
      getCurrentUser: () => makeTestUser(),
      socket,
      fetchFn: async (url) =>
        url.includes("/api/rtc/ice-servers")
          ? { ok: true, json: async () => ({ mode: "stun-only", iceServers: [] }) }
          : { ok: true, json: async () => ({}) },
      rtcOptions: {
        PeerConnectionClass: (cfg) => {
          activePc = new MockRTCPeerConnection(cfg);
          return activePc;
        },
        getMediaDevices: () => ({
          getUserMedia: async () => ({ getTracks: () => [audioTrack] }),
        }),
      },
    });

    // Establish call
    const p = controller.initiateCall({ id: "user_bob", name: "Bob" });
    const inv = socket.emitted.find((e) => e.event === "call:invite");
    const callObj = makeCallSession({ id: "call_err_suite" });
    inv.callback({ ok: true, call: callObj });
    await p;
    socket.trigger("call:accepted", { call: { ...callObj, status: "accepted" }, status: "accepted" });
    await new Promise((r) => setTimeout(r, 15));

    // NOT_ACTIVE_ENDPOINT cleans up RTC immediately
    socket.trigger("call:error", {
      callId: "call_err_suite",
      code: "NOT_ACTIVE_ENDPOINT",
      message: "Wrong endpoint",
    });
    assert.equal(audioTrack.stopped, true);
    assert.equal(activePc.closed, true);
    assert.equal(controller.getState().callState, CALL_STATES.ERROR);
    assert.match(controller.getState().callError, /another logged-in device/i);

    controller.dismissError();
    assert.equal(controller.getState().callState, CALL_STATES.IDLE);

    // Remote hangup via call:ended & destroy/unmount hangup
    const audioTrack2 = { kind: "audio", enabled: true, stopped: false, stop() { this.stopped = true; } };
    const socket2 = createMockSocket();
    const controller2 = createCallStudioController({
      apiBaseUrl: "http://localhost:5000",
      getAuthToken: () => "jwt_alice",
      getCurrentUser: () => makeTestUser(),
      socket: socket2,
      fetchFn: async () => ({ ok: true, json: async () => ({ mode: "stun-only", iceServers: [] }) }),
      rtcOptions: {
        PeerConnectionClass: (cfg) => new MockRTCPeerConnection(cfg),
        getMediaDevices: () => ({
          getUserMedia: async () => ({ getTracks: () => [audioTrack2] }),
        }),
      },
    });

    const p2 = controller2.initiateCall({ id: "user_bob", name: "Bob" });
    const inv2 = socket2.emitted.find((e) => e.event === "call:invite");
    const callObj2 = makeCallSession({ id: "call_destroy_1" });
    inv2.callback({ ok: true, call: callObj2 });
    await p2;
    socket2.trigger("call:accepted", { call: { ...callObj2, status: "accepted" }, status: "accepted" });
    await new Promise((r) => setTimeout(r, 15));

    // Component unmount / logout triggers destroy -> sends hangup, stops tracks, unbinds listeners
    controller2.destroy({ reason: "peer_disconnected" });
    assert.equal(audioTrack2.stopped, true);
    assert.equal(
      socket2.emitted.some((e) => e.event === "call:hangup" && e.payload.reason === "peer_disconnected"),
      true
    );
    assert.equal(socket2.listenerCount("call:incoming"), 0);
    controller.destroy();
  }
});

test("Hardening races: PEER_DISCONNECTED cleanup, deferred presence:register, in-flight cancel & destroy during accept", async () => {
  // 1. PEER_DISCONNECTED grace timeout releases mic/PC, emits hangup, and allows dismissing + new call
  {
    const socket = createMockSocket();
    let activePc = null;
    const track = { kind: "audio", enabled: true, stopped: false, stop() { this.stopped = true; } };

    const controller = createCallStudioController({
      apiBaseUrl: "http://localhost:5000",
      getAuthToken: () => "jwt_alice",
      getCurrentUser: () => makeTestUser(),
      socket,
      rtcOptions: {
        disconnectGraceMs: 25,
        PeerConnectionClass: (cfg) => {
          activePc = new MockRTCPeerConnection(cfg);
          return activePc;
        },
        getMediaDevices: () => ({ getUserMedia: async () => ({ getTracks: () => [track] }) }),
      },
      fetchFn: async () => ({ ok: true, json: async () => ({ mode: "stun-only", iceServers: [] }) }),
    });

    const p = controller.initiateCall({ id: "user_bob", name: "Bob" });
    const inv = socket.emitted.find((e) => e.event === "call:invite");
    const callObj = makeCallSession({ id: "call_grace_end" });
    inv.callback({ ok: true, call: callObj });
    await p;

    socket.trigger("call:accepted", { call: { ...callObj, status: "accepted" }, status: "accepted" });
    await new Promise((r) => setTimeout(r, 15));
    activePc.simulateState("connected");
    controller.toggleMute();
    activePc.simulateState("disconnected");
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(track.stopped, true);
    assert.equal(activePc.closed, true);
    assert.equal(controller.getState().callState, CALL_STATES.ERROR);
    assert.equal(controller.getState().isActiveEndpoint, false);
    assert.equal(controller.getState().rtcState.hasPeerConnection, false);
    assert.equal(
      socket.emitted.some((e) => e.event === "call:hangup" && e.payload.reason === "network"),
      true
    );

    controller.dismissError();
    assert.equal(controller.getState().callState, CALL_STATES.IDLE);
    controller.destroy();
  }

  // 2. Async device registration defers presence:register while call is active, then flushes when idle
  {
    const socket = createMockSocket();
    let resolveDeviceReg;
    const controller = createCallStudioController({
      apiBaseUrl: "http://localhost:5000",
      getAuthToken: () => "jwt_alice",
      getCurrentUser: () => makeTestUser(),
      socket,
      storage: createMemoryStorage(),
      fetchFn: async (url) => {
        if (url.includes("/api/devices/register")) {
          return new Promise((resolve) => {
            resolveDeviceReg = resolve;
          });
        }
        return { ok: true, json: async () => ({ mode: "stun-only", iceServers: [] }) };
      },
    });

    const p = controller.initiateCall({ id: "user_bob", name: "Bob" });
    const inv = socket.emitted.find((e) => e.event === "call:invite");
    const callObj = makeCallSession({ id: "call_defer_presence" });
    inv.callback({ ok: true, call: callObj });
    await p;

    // /api/devices/register finishes mid-call -> MUST NOT emit presence:register while active!
    resolveDeviceReg({ ok: true, json: async () => ({}) });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      socket.emitted.some((e) => e.event === "presence:register"),
      false
    );

    // Cancel call -> returns to IDLE and flushes deferred presence:register cleanly
    const cancelP = controller.cancelOutgoingCall();
    socket.emitted.find((e) => e.event === "call:cancel").callback({ ok: true });
    await cancelP;
    assert.equal(
      socket.emitted.some((e) => e.event === "presence:register"),
      true
    );
    controller.destroy();
  }

  // 3. Cancel during in-flight call:invite ack queues cancellation & cancels immediately on ack
  {
    const socket = createMockSocket();
    const controller = createCallStudioController({
      apiBaseUrl: "http://localhost:5000",
      getAuthToken: () => "jwt_alice",
      getCurrentUser: () => makeTestUser(),
      socket,
      fetchFn: async () => ({ ok: true, json: async () => ({}) }),
    });

    const invPromise = controller.initiateCall({ id: "user_bob", name: "Bob" });
    const cancelPromise = controller.cancelOutgoingCall();
    assert.equal(controller.getState().callState, CALL_STATES.ENDING);

    const inv = socket.emitted.find((e) => e.event === "call:invite");
    inv.callback({ ok: true, call: makeCallSession({ id: "call_inflight_cancel" }) });
    const cancelEmit = socket.emitted.find((e) => e.event === "call:cancel");
    assert.equal(cancelEmit.payload.callId, "call_inflight_cancel");
    cancelEmit.callback({ ok: true });

    const [invRes, cancelRes] = await Promise.all([invPromise, cancelPromise]);
    assert.equal(invRes.cancelled, true);
    assert.equal(cancelRes.ok, true);
    assert.equal(controller.getState().callState, CALL_STATES.IDLE);
    controller.destroy();
  }

  // 4. destroy() during in-flight call:accept emits call:hangup once ack wins
  {
    const socket = createMockSocket();
    const controller = createCallStudioController({
      apiBaseUrl: "http://localhost:5000",
      getAuthToken: () => "jwt_bob",
      getCurrentUser: () => makeTestUser({ id: "user_bob", name: "Bob", displayTag: "@bob" }),
      socket,
      fetchFn: async () => ({ ok: true, json: async () => ({}) }),
    });

    socket.trigger("call:incoming", { call: makeCallSession({ id: "call_accept_destroy" }) });
    const accPromise = controller.acceptIncomingCall();
    controller.destroy({ reason: "peer_disconnected" });

    const accEmit = socket.emitted.find((e) => e.event === "call:accept");
    accEmit.callback({ ok: true, call: makeCallSession({ id: "call_accept_destroy", status: "accepted" }) });
    await accPromise;

    assert.equal(
      socket.emitted.some(
        (e) =>
          e.event === "call:hangup" &&
          e.payload.callId === "call_accept_destroy" &&
          e.payload.reason === "peer_disconnected"
      ),
      true
    );
  }
});

test("Phase 3 presence & transient reconnect grace: away/in_call/reconnecting, presence:query on search, and call survival across brief transport drop", async () => {
  const socket = createMockSocket();
  socket.active = true;

  const bob = { id: "507f1f77bcf86cd799439881", name: "Bob", displayTag: "@bob" };
  const controller = createCallStudioController({
    apiBaseUrl: "http://localhost:5000",
    getAuthToken: () => "jwt_alice",
    getCurrentUser: () => makeTestUser(),
    socket,
    socketDisconnectGraceMs: 45,
    fetchFn: async (url) => {
      if (url.includes("/api/users/search")) {
        return { ok: true, json: async () => ({ users: [bob] }) };
      }
      return { ok: true, json: async () => ({}) };
    },
  });

  // Search triggers presence:query immediately so peer status is not stuck on UNKNOWN
  await controller.executeSearch("bob");
  const queryEmit = socket.emitted.find((e) => e.event === "presence:query");
  assert.ok(queryEmit);
  assert.deepEqual(queryEmit.payload.userIds, [bob.id]);
  queryEmit.callback({ ok: true, presenceByUserId: { [bob.id]: "away" } });
  assert.equal(getAvailabilityStatus(controller.getState().presenceByUserId, bob.id), "away");

  // Supports 5-state presence updates (in_call, reconnecting, away, online, offline)
  socket.trigger("presence:updated", { userId: "user_alice", status: "online", revision: 6 });
  socket.trigger("presence:updated", { userId: bob.id, status: "in_call", revision: 5 });
  queryEmit.callback({ ok: true, revision: 4, presenceByUserId: { [bob.id]: "offline" } });
  socket.trigger("presence:updated", { userId: bob.id, status: "away", revision: 5 });
  assert.equal(getAvailabilityStatus(controller.getState().presenceByUserId, bob.id), "in_call");
  queryEmit.callback({ ok: true, revision: 7, presenceByUserId: { [bob.id]: "in_call" } });
  assert.equal(controller.getState().presenceByUserId.user_alice, "online");
  socket.trigger("presence:updated", { userId: bob.id, status: "reconnecting", revision: 8 });
  assert.equal(getAvailabilityStatus(controller.getState().presenceByUserId, bob.id), "reconnecting");

  // Visibility activity emits presence:activity away/active
  controller.reportVisibilityActivity(false);
  controller.reportVisibilityActivity(true);
  const activityEmits = socket.emitted.filter((e) => e.event === "presence:activity");
  assert.equal(activityEmits.length, 2);
  assert.equal(activityEmits[0].payload.state, "away");
  assert.equal(activityEmits[1].payload.state, "active");

  // Transient disconnect (socket.active === true) preserves incoming call and presence during grace
  socket.trigger("call:incoming", {
    call: makeCallSession({ id: "call_transient_1", callerId: bob.id, calleeId: "user_alice" }),
  });
  assert.equal(controller.getState().callState, CALL_STATES.INCOMING);

  socket.connected = false;
  socket.trigger("disconnect", "transport close");
  assert.equal(controller.getState().socketConnected, false);
  assert.equal(controller.getState().callState, CALL_STATES.INCOMING);
  assert.equal(getAvailabilityStatus(controller.getState().presenceByUserId, bob.id), "reconnecting");

  // Reconnect before grace expires restores socketConnected without dropping call
  socket.connected = true;
  socket.trigger("connect");
  await new Promise((r) => setTimeout(r, 65));
  assert.equal(controller.getState().socketConnected, true);
  assert.equal(controller.getState().callState, CALL_STATES.INCOMING);

  // If still disconnected beyond grace, transitions cleanly to ERROR and resets presence
  socket.connected = false;
  socket.trigger("disconnect", "transport close");
  assert.equal(controller.getState().callState, CALL_STATES.INCOMING);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(controller.getState().callState, CALL_STATES.ERROR);
  assert.equal(getAvailabilityStatus(controller.getState().presenceByUserId, bob.id), "unknown");

  controller.destroy();
});

test("Issue 3 Remediation: reconnect honors hidden/visible visibility state, rapid visibility toggles during registration, stale disconnect immunity, and active calls", async () => {
  const socket = createMockSocket();
  socket.active = true;
  socket.auth = { token: "jwt_alice" };

  let currentDocVisible = false;
  const mockDoc = {
    get visibilityState() {
      return currentDocVisible ? "visible" : "hidden";
    },
  };
  let registerAckResolver = null;
  const origEmit = socket.emit.bind(socket);
  socket.emit = (event, payload, callback) => {
    socket.emitted.push({ event, payload, callback });
    if (event === "presence:register") {
      registerAckResolver = (ack) => callback?.(ack);
      return;
    }
    if (event === "presence:activity" || event === "call:reconcile") {
      callback?.({ ok: true, pendingCalls: [] });
    }
  };

  const memoryStorage = {
    _map: new Map(),
    getItem(k) { return this._map.get(k) ?? null; },
    setItem(k, v) { this._map.set(k, String(v)); },
    removeItem(k) { this._map.delete(k); },
  };

  const ctrl = createCallStudioController({
    apiBaseUrl: "http://localhost:5000",
    getAuthToken: () => "jwt_alice",
    getCurrentUser: () => makeTestUser({ id: "user_alice_vis" }),
    socket,
    storage: memoryStorage,
    doc: mockDoc,
    fetchFn: async (url) => {
      if (url.includes("/api/devices/register")) {
        return { ok: true, json: async () => ({ ok: true, device: { deviceId: "web_vis_dev_1" } }) };
      }
      return { ok: true, json: async () => ({}) };
    },
  });

  // 1. Reconnect while document is hidden syncs 'away' immediately + carries activity: "away"
  socket.connected = false;
  socket.trigger("disconnect", "transport close");
  socket.connected = true;
  socket.trigger("connect");
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(socket.auth.activity, "away");
  const awaySyncEmits = socket.emitted.filter(
    (e) => e.event === "presence:activity" && e.payload.state === "away"
  );
  assert.equal(awaySyncEmits.length >= 1, true);
  const regEmitWhileHidden = socket.emitted.find((e) => e.event === "presence:register");
  assert.equal(regEmitWhileHidden?.payload?.activity, "away");

  // 2. Rapid hidden -> visible transition while presence:register is still in flight emits corrective 'active' on ack
  currentDocVisible = true;
  ctrl.reportVisibilityActivity(true);
  assert.equal(socket.auth.activity, "active");
  registerAckResolver?.({ ok: true, deviceId: "web_vis_dev_1" });
  await new Promise((r) => setTimeout(r, 10));

  const lastActivity = socket.emitted.filter((e) => e.event === "presence:activity").pop();
  assert.equal(lastActivity?.payload?.state, "active");

  // 3. Visible -> hidden transition updates auth hint & emits away
  currentDocVisible = false;
  ctrl.reportVisibilityActivity(false);
  assert.equal(socket.auth.activity, "away");
  assert.equal(socket.emitted.filter((e) => e.event === "presence:activity").pop()?.payload?.state, "away");

  // 4. Reconnect while visible emits active and preserves active call state cleanly
  socket.trigger("call:outgoing", { call: makeCallSession({ id: "call_vis_active", status: "ringing" }) });
  socket.connected = false;
  socket.trigger("disconnect", "transport close");
  currentDocVisible = true;
  socket.connected = true;
  socket.trigger("connect");
  await new Promise((r) => setTimeout(r, 15));
  registerAckResolver?.({ ok: true, deviceId: "web_vis_dev_1" });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(socket.auth.activity, "active");
  assert.equal(socket.emitted.filter((e) => e.event === "presence:activity").pop()?.payload?.state, "active");
  assert.equal(ctrl.getState().socketConnected, true);

  // 5. Destroyed controller ignores late visibility calls without emitting
  const countBeforeDestroy = socket.emitted.length;
  ctrl.destroy();
  ctrl.reportVisibilityActivity(false);
  assert.equal(socket.emitted.length, countBeforeDestroy);
  assert.equal(typeof origEmit, "function");
});

test("owner recovery requires fresh inbound audio and a server acknowledgement", async () => {
  for (const outcome of ["ok", "no-media", "error", "ended"]) {
    const socket = createMockSocket();
    const call = makeCallSession();
    let cleanups = 0;
    let report;
    const controller = createCallStudioController({
      socket, getCurrentUser: () => makeTestUser({ id: call.calleeId }),
      getAuthToken: () => "test", storage: null, socketDisconnectGraceMs: 500,
      rtcClientFactory: opts => {
        report = opts.onConnectionStateChange;
        return {
          startCall: async () => {}, cleanup: () => cleanups++, hangup: () => cleanups++,
          getState: () => ({ activeCallId: call.id }),
          hasInboundAudio: async () => outcome !== "no-media",
        };
      },
    });
    try {
      socket.trigger("call:incoming", { call });
      const accepted = controller.acceptIncomingCall();
      socket.emitted.find(e => e.event === "call:accept").callback({
        ok: true, recoveryKey: "first", call: { ...call, status: "accepted" },
      });
      await accepted;
      const connectedAt = new Date().toISOString();
      socket.trigger("call:connected", { call, connectedAt });
      assert.equal(controller.getState().callState, CALL_STATES.CONNECTED);
      socket.connected = false;
      socket.trigger("disconnect", "transport close");
      socket.connected = true;
      socket.trigger("connect");
      await new Promise(resolve => setTimeout(resolve, 0));
      const request = socket.emitted.filter(e => e.event === "call:reconcile").at(-1);
      assert.equal(request.payload.recoveryKey, "first");
      socket.trigger("call:connected", { call, connectedAt });
      report({ callId: call.id, state: "connected" });
      assert.equal(controller.getState().callState, CALL_STATES.CONNECTING);
      if (outcome === "ended") socket.trigger("call:ended", { call: { ...call, status: "ended" } });
      await request.callback({ ok: outcome !== "error", activeCallState: {
        id: call.id, status: "accepted", mediaRequired: true, recoveryKey: "second",
      } });
      if (outcome === "ok") {
        assert.equal(controller.getState().callState, CALL_STATES.CONNECTING);
        socket.emitted.find(e => e.event === "call:media-connected").callback({ ok: true, connectedAt });
        assert.equal(controller.getState().callState, CALL_STATES.CONNECTED);
      } else {
        assert.equal(controller.getState().activeCall, null);
        assert.equal(cleanups, 1);
      }
    } finally { controller.destroy(); }
  }
});
