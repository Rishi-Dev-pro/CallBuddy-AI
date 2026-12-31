import test from "node:test";
import assert from "node:assert/strict";
import { CALL_STATES, createCallStudioController } from "../src/services/callStudioController.js";
import {
  getAiStateLabel,
  getRemoteParticipantFromCall,
} from "../src/services/callStudioHelpers.js";

function createMockSocket() {
  const listeners = new Map();
  const emitted = [];
  return {
    connected: true,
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

import { buildPreferencesPatchPayload } from "../src/services/aiCallsApi.js";

test("AI call helpers extract distinct CallBuddy AI identity, sponsor tag, and live status labels", () => {
  const prefPatch = buildPreferencesPatchPayload({ aiCallsEnabled: true, recordSummary: true });
  assert.equal(prefPatch.recordSummary, true);
  assert.equal(buildPreferencesPatchPayload({ aiCallsEnabled: true }).recordSummary, false);
  const participant = getRemoteParticipantFromCall(
    {
      callerType: "ai",
      callerId: null,
      calleeId: "user_alex",
      caller: { id: null, tag: "callbuddy", displayTag: "@callbuddy", name: "CallBuddy AI", type: "ai" },
      onBehalfOf: { id: "user_rishi", tag: "rishi", displayTag: "@rishi", name: "Rishi" },
    },
    "user_alex"
  );

  assert.equal(participant.type, "ai");
  assert.equal(participant.displayTag, "@callbuddy");
  assert.equal(participant.name, "CallBuddy AI");
  assert.equal(participant.onBehalfOf.displayTag, "@rishi");

  assert.equal(getAiStateLabel("thinking"), "AI THINKING...");
  assert.equal(getAiStateLabel("speaking"), "AI SPEAKING");
  assert.equal(getAiStateLabel("listening"), "AI LISTENING");
  assert.equal(getAiStateLabel("unknown"), "");
});

test("callStudioController handles incoming CallBuddy AI call, live call:ai-state updates, and clean teardown", async () => {
  const socket = createMockSocket();
  let rtcHandlers = null;
  const fakeRtcClient = {
    async startCall({ callId }) {
      assert.equal(callId, "call_ai_ui_1");
      rtcHandlers.onConnectionStateChange({ callId, state: "connected", transient: false });
    },
    setMuted: () => false,
    hangup: () => {},
    cleanup: () => {},
    getState: () => ({ activeCallId: "call_ai_ui_1" }),
  };

  let latestState = null;
  const controller = createCallStudioController({
    socket,
    getAuthToken: () => "tok_alex",
    getCurrentUser: () => ({ id: "user_alex", displayTag: "@alex" }),
    onStateChange: (next) => {
      latestState = next;
    },
    rtcClientFactory: (opts) => {
      rtcHandlers = opts;
      return fakeRtcClient;
    },
  });

  const aiCall = {
    id: "call_ai_ui_1",
    callerType: "ai",
    callerId: null,
    calleeId: "user_alex",
    caller: { id: null, tag: "callbuddy", displayTag: "@callbuddy", name: "CallBuddy AI", type: "ai" },
    onBehalfOf: { id: "user_rishi", tag: "rishi", displayTag: "@rishi", name: "Rishi" },
    status: "ringing",
  };

  socket.trigger("call:incoming", { call: aiCall });
  assert.equal(latestState.callState, CALL_STATES.INCOMING);
  assert.equal(latestState.remoteParticipant.type, "ai");
  assert.equal(latestState.remoteParticipant.onBehalfOf.displayTag, "@rishi");

  const acceptPromise = controller.acceptIncomingCall();
  const acceptEmit = socket.emitted.find((e) => e.event === "call:accept");
  assert.ok(acceptEmit);
  acceptEmit.callback({ ok: true, call: { ...aiCall, status: "accepted" } });
  await acceptPromise;
  assert.equal(latestState.callState, CALL_STATES.CONNECTING);
  assert.equal(latestState.durationSeconds, 0);

  socket.trigger("call:connected", {
    call: { ...aiCall, status: "accepted" },
    connectedAt: new Date().toISOString(),
  });
  assert.equal(latestState.callState, CALL_STATES.CONNECTED);

  socket.trigger("call:ai-state", { callId: "call_ai_ui_1", state: "speaking" });
  assert.equal(latestState.aiCallState, "speaking");

  socket.trigger("call:ai-state", { callId: "call_ai_ui_1", state: "listening" });
  assert.equal(latestState.aiCallState, "listening");

  // Ignore events for other call IDs
  socket.trigger("call:ai-state", { callId: "other_call", state: "thinking" });
  assert.equal(latestState.aiCallState, "listening");

  socket.trigger("call:ended", {
    call: { ...aiCall, status: "ended" },
    status: "ended",
    reason: "ai_completed",
  });
  assert.equal(latestState.callState, CALL_STATES.IDLE);
  assert.equal(latestState.aiCallState, null);

  controller.destroy();
  assert.equal(socket.listenerCount("call:ai-state"), 0);
});
