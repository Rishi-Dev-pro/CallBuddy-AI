import { createOneToOneCallRtcClient } from "./oneToOneCallRtc.js";
import { createTagSearchManager, registerWebBrowserDevice } from "./callDiscoveryService.js";
import { createRingtoneManager } from "./ringtoneManager.js";
import { createIncomingCallTitleManager } from "./titleAlertManager.js";
import {
  CALL_STATES,
  TERMINAL_STATUS_TO_MESSAGE,
  formatCallDuration,
  generateClientRequestId,
  getAvailabilityStatus,
  getRemoteParticipantFromCall,
  normalizeTagSearchInput,
  translateCallError,
  validateClientSearchQuery,
} from "./callStudioHelpers.js";

export {
  CALL_STATES,
  formatCallDuration,
  getAvailabilityStatus,
  normalizeTagSearchInput,
  translateCallError,
  validateClientSearchQuery,
};

export const INCOMING_WATCHDOG_MIN_MS = 5000;
export const INCOMING_WATCHDOG_MAX_MS = 120000;
export const INCOMING_WATCHDOG_FALLBACK_MS = 35000;

export function computeIncomingWatchdogDelayMs(expiresAt, nowMs = Date.now()) {
  if (!expiresAt) return INCOMING_WATCHDOG_FALLBACK_MS;
  const parsedMs = typeof expiresAt === "number" ? expiresAt : Date.parse(expiresAt);
  if (!Number.isFinite(parsedMs)) {
    return INCOMING_WATCHDOG_FALLBACK_MS;
  }
  const remainingMs = parsedMs - nowMs;
  return Math.min(INCOMING_WATCHDOG_MAX_MS, Math.max(INCOMING_WATCHDOG_MIN_MS, remainingMs));
}

/**
 * Coordinates 1-to-1 CallBuddy @tag calling, presence updates, endpoint ownership,
 * and WebRTC media lifecycle inside Call Studio.
 */
export function createCallStudioController({
  apiBaseUrl = "",
  getAuthToken,
  getCurrentUser,
  socket,
  fetchFn = (...args) => globalThis.fetch(...args),
  storage = null,
  searchDebounceMs = 250,
  rtcClientFactory = createOneToOneCallRtcClient,
  rtcOptions = {},
  ringtoneManager = null,
  titleManager = null,
  nowFn = () => Date.now(),
  setTimeoutFn = (...args) => globalThis.setTimeout(...args),
  clearTimeoutFn = (...args) => globalThis.clearTimeout(...args),
  onStateChange = () => {},
} = {}) {
  const ownsRingtoneManager = !ringtoneManager;
  const resolvedRingtoneManager =
    ringtoneManager ||
    createRingtoneManager({
      userId: getCurrentUser?.()?.id || null,
      storage,
    });
  const ownsTitleManager = !titleManager;
  const resolvedTitleManager = titleManager || createIncomingCallTitleManager();

  let state = {
    callState: CALL_STATES.IDLE,
    socketConnected: Boolean(socket?.connected),
    searchQuery: "",
    searchStatus: "idle",
    searchResults: [],
    searchError: "",
    searchHint: "",
    presenceByUserId: {},
    activeCall: null,
    remoteParticipant: null,
    isCaller: false,
    connectionStatus: "idle",
    durationSeconds: 0,
    isMuted: false,
    callError: "",
    notice: "",
    remoteStream: null,
    aiCallState: null,
    ringtoneState: resolvedRingtoneManager.getState(),
  };

  let activeEndpointCallId = null;
  let pendingInviteClientRequestId = null;
  let inFlightInviteCallTargetId = null;
  let inFlightAcceptCallId = null;
  let pendingCancelRequested = false;
  let pendingCancelResolvers = [];
  const seenIncomingCallIds = new Set();

  let pendingPresenceDeviceId = null;
  let registeredSocketDeviceId = null;
  let hasDisconnectedBefore = false;
  let durationTimer = null;
  let destroyed = false;
  let listenersBound = false;

  let incomingWatchdogTimer = null;

  function emitState() {
    const ringtoneSnapshot = resolvedRingtoneManager.getState();
    onStateChange({
      ...state,
      ringtoneState: ringtoneSnapshot,
      searchResults: [...state.searchResults],
      presenceByUserId: { ...state.presenceByUserId },
    });
  }

  function updateState(patch) {
    state = { ...state, ...patch };
    emitState();
  }

  const ringtoneUnsubscribe =
    typeof resolvedRingtoneManager.subscribe === "function"
      ? resolvedRingtoneManager.subscribe((nextRingtoneState) => {
          if (destroyed) return;
          state = { ...state, ringtoneState: nextRingtoneState };
          emitState();
        })
      : () => {};

  function stopIncomingWatchdog() {
    if (incomingWatchdogTimer !== null) {
      clearTimeoutFn(incomingWatchdogTimer);
      incomingWatchdogTimer = null;
    }
  }

  function stopIncomingAlerts({ reason = "resolved" } = {}) {
    stopIncomingWatchdog();
    resolvedRingtoneManager.stop?.({ reason });
    resolvedTitleManager.stop?.();
  }

  function startIncomingWatchdog(call) {
    stopIncomingWatchdog();
    if (destroyed || !call?.id) return;
    const delayMs = computeIncomingWatchdogDelayMs(call.expiresAt, nowFn());
    incomingWatchdogTimer = setTimeoutFn(() => {
      incomingWatchdogTimer = null;
      if (destroyed) return;
      if (state.callState !== CALL_STATES.INCOMING || state.activeCall?.id !== call.id) {
        return;
      }
      resetToIdle({
        notice: TERMINAL_STATUS_TO_MESSAGE.missed,
        callError: "",
      });
    }, delayMs);
  }

  function stopDurationTimer() {
    if (durationTimer !== null) {
      globalThis.clearInterval(durationTimer);
      durationTimer = null;
    }
  }

  function startDurationTimer() {
    if (durationTimer !== null) return;
    durationTimer = globalThis.setInterval(() => {
      if (destroyed || state.callState !== CALL_STATES.CONNECTED) {
        stopDurationTimer();
        return;
      }
      updateState({ durationSeconds: state.durationSeconds + 1 });
    }, 1000);
  }

  function isCallBusyOrStarting() {
    return Boolean(
      pendingInviteClientRequestId ||
        inFlightAcceptCallId ||
        activeEndpointCallId ||
        pendingCancelRequested ||
        (state.callState !== CALL_STATES.IDLE && state.callState !== CALL_STATES.ERROR)
    );
  }

  function flushPendingPresenceRegister() {
    if (
      destroyed ||
      !socket?.connected ||
      !pendingPresenceDeviceId ||
      registeredSocketDeviceId === pendingPresenceDeviceId ||
      isCallBusyOrStarting()
    ) {
      return;
    }
    const targetDeviceId = pendingPresenceDeviceId;
    socket.emit("presence:register", { deviceId: targetDeviceId }, (ack) => {
      if (!destroyed && ack?.ok && ack.deviceId === targetDeviceId) {
        registeredSocketDeviceId = targetDeviceId;
      }
    });
  }

  function resolvePendingCancelWaiters(result) {
    const waiters = pendingCancelResolvers;
    pendingCancelResolvers = [];
    for (const resolveFn of waiters) {
      resolveFn(result);
    }
  }

  function clearEndpointOwnership() {
    activeEndpointCallId = null;
    pendingInviteClientRequestId = null;
    inFlightInviteCallTargetId = null;
    inFlightAcceptCallId = null;
    pendingCancelRequested = false;
  }

  function resetToIdle(extraPatch = {}) {
    stopIncomingAlerts({ reason: "resolved" });
    stopDurationTimer();
    clearEndpointOwnership();
    updateState({
      callState: CALL_STATES.IDLE,
      activeCall: null,
      remoteParticipant: null,
      isCaller: false,
      connectionStatus: "idle",
      durationSeconds: 0,
      isMuted: false,
      remoteStream: null,
      aiCallState: null,
      ...extraPatch,
    });
    flushPendingPresenceRegister();
  }

  const searchManager = createTagSearchManager({
    apiBaseUrl,
    getAuthToken,
    getCurrentUser,
    fetchFn,
    debounceMs: searchDebounceMs,
    onSearchState: (patch) => {
      if (!destroyed) updateState(patch);
    },
  });

  const rtcClient = rtcClientFactory({
    apiBaseUrl,
    getAuthToken,
    socket,
    fetchFn,
    ...rtcOptions,
    onRemoteStream(stream) {
      if (!destroyed) updateState({ remoteStream: stream });
    },
    onConnectionStateChange({ callId, state: pcState, transient }) {
      if (destroyed || !state.activeCall || state.activeCall.id !== callId) return;
      if (pcState === "connected") {
        startDurationTimer();
        updateState({
          callState: CALL_STATES.CONNECTED,
          connectionStatus: "connected",
          callError: "",
        });
      } else if (pcState === "disconnected" && transient) {
        updateState({ connectionStatus: "reconnecting" });
      } else if (
        (pcState === "connecting" || pcState === "new") &&
        state.callState === CALL_STATES.CONNECTING
      ) {
        updateState({ connectionStatus: "connecting" });
      }
    },
    onEnded() {},
    onError(errPayload) {
      if (destroyed) return;
      const code = errPayload?.code || "RTC_START_ERROR";
      const message = translateCallError(code, errPayload?.message);

      if (
        code === "NOT_ACTIVE_ENDPOINT" ||
        code === "PEER_CONNECTION_FAILED" ||
        code === "PEER_DISCONNECTED"
      ) {
        stopDurationTimer();
        clearEndpointOwnership();
        rtcClient.cleanup();
        updateState({
          callState: CALL_STATES.ERROR,
          activeCall: null,
          remoteParticipant: null,
          isCaller: false,
          connectionStatus: "error",
          durationSeconds: 0,
          isMuted: false,
          remoteStream: null,
          aiCallState: null,
          callError: message,
        });
        return;
      }

      if (
        code === "MIC_PERMISSION_DENIED" ||
        code === "MIC_NOT_FOUND" ||
        code === "MIC_ERROR" ||
        code === "ICE_CONFIG_ERROR"
      ) {
        stopDurationTimer();
        updateState({
          callState: CALL_STATES.ERROR,
          connectionStatus: "error",
          callError: message,
          isMuted: false,
          remoteStream: null,
        });
      } else {
        updateState({ callError: message });
      }
    },
  });

  async function syncDeviceRegistration() {
    if (destroyed || !socket?.connected || !storage) return;
    const deviceId = await registerWebBrowserDevice({
      apiBaseUrl,
      fetchFn,
      token: getAuthToken?.(),
      userId: getCurrentUser?.()?.id,
      storage,
    });
    if (!deviceId || destroyed || !socket?.connected) return;
    pendingPresenceDeviceId = deviceId;
    flushPendingPresenceRegister();
  }

  async function startWebRtcSession({ call, isCaller }) {
    try {
      await rtcClient.startCall({ callId: call.id, isCaller });
    } catch {
      if (socket?.connected && call?.id) {
        socket.emit("call:hangup", { callId: call.id, reason: "media_error" }, () => {});
      }
      clearEndpointOwnership();
    }
  }

  function handlePresenceUpdated(payload) {
    if (destroyed || !payload?.userId) return;
    if (payload.status !== "online" && payload.status !== "offline") return;
    updateState({
      presenceByUserId: {
        ...state.presenceByUserId,
        [String(payload.userId)]: payload.status,
      },
    });
  }

  function handleCallOutgoing(payload) {
    const call = payload?.call;
    if (destroyed || !call?.id) return;
    const currentUserId = String(getCurrentUser?.()?.id || "");
    if (!call.callerId || String(call.callerId) !== currentUserId) return;

    if (
      pendingCancelRequested ||
      (!pendingInviteClientRequestId &&
        activeEndpointCallId !== call.id &&
        inFlightInviteCallTargetId !== String(call.calleeId))
    ) {
      return;
    }

    if (
      state.callState === CALL_STATES.OUTGOING ||
      state.callState === CALL_STATES.IDLE ||
      state.callState === CALL_STATES.ERROR
    ) {
      activeEndpointCallId = call.id;
      updateState({
        callState: CALL_STATES.OUTGOING,
        activeCall: call,
        remoteParticipant: getRemoteParticipantFromCall(call, currentUserId),
        isCaller: true,
        connectionStatus: "ringing",
        aiCallState: null,
        callError: "",
        notice: "",
      });
    }
  }

  function handleCallIncoming(payload) {
    const call = payload?.call;
    if (destroyed || !call?.id) return;
    const currentUserId = String(getCurrentUser?.()?.id || "");
    if (String(call.calleeId) !== currentUserId) return;
    if (call.status && call.status !== "ringing") return;
    if (seenIncomingCallIds.has(call.id)) return;

    if (
      state.callState !== CALL_STATES.IDLE &&
      state.callState !== CALL_STATES.ERROR &&
      state.callState !== CALL_STATES.ENDED
    ) {
      return;
    }

    seenIncomingCallIds.add(call.id);
    if (seenIncomingCallIds.size > 50) {
      seenIncomingCallIds.delete(seenIncomingCallIds.values().next().value);
    }

    updateState({
      callState: CALL_STATES.INCOMING,
      activeCall: call,
      remoteParticipant: getRemoteParticipantFromCall(call, currentUserId),
      isCaller: false,
      connectionStatus: "ringing",
      durationSeconds: 0,
      isMuted: false,
      aiCallState: null,
      callError: "",
      notice: "",
    });

    const callerType = call.callerType === "ai" ? "ai" : "human";
    resolvedTitleManager.start?.({ callerType });
    startIncomingWatchdog(call);
    void resolvedRingtoneManager.startIncoming?.({
      callId: call.id,
      callerType,
      expiresAt: call.expiresAt || null,
    });
  }

  function handleCallAccepted(payload) {
    const call = payload?.call;
    if (destroyed || !call?.id) return;
    const currentUserId = String(getCurrentUser?.()?.id || "");
    const isCallerSide = Boolean(call.callerId) && String(call.callerId) === currentUserId;
    const isCalleeSide = String(call.calleeId) === currentUserId;

    if (isCallerSide) {
      if (activeEndpointCallId !== call.id || pendingCancelRequested) return;
      if (state.callState === CALL_STATES.CONNECTING || state.callState === CALL_STATES.CONNECTED) {
        return;
      }
      updateState({
        callState: CALL_STATES.CONNECTING,
        activeCall: call,
        remoteParticipant: getRemoteParticipantFromCall(call, currentUserId),
        isCaller: true,
        connectionStatus: "connecting",
        callError: "",
        notice: "",
      });
      startWebRtcSession({ call, isCaller: true });
      return;
    }

    if (isCalleeSide && inFlightAcceptCallId !== call.id && activeEndpointCallId !== call.id) {
      if (state.activeCall?.id === call.id) {
        resetToIdle({ notice: "Call answered on another device.", callError: "" });
      }
    }
  }

  function handleCallTerminated(payload, terminalType) {
    const call = payload?.call;
    const callId = call?.id || payload?.callId;
    if (destroyed || !callId || state.activeCall?.id !== callId) return;

    const durationAtEnd = state.durationSeconds;
    const wasConnected = state.callState === CALL_STATES.CONNECTED;
    rtcClient.cleanup();
    stopDurationTimer();
    clearEndpointOwnership();

    const statusKey = call?.status || payload?.status || terminalType;
    const endReason = payload?.reason || call?.endReason || "";
    const preservedError =
      state.callError ||
      (endReason === "media_error"
        ? "Call ended due to an audio device error."
        : endReason === "network"
        ? "Call ended because the audio connection failed."
        : "");

    if (preservedError) {
      resetToIdle({ callState: CALL_STATES.ERROR, callError: preservedError, notice: "" });
      return;
    }

    let summaryNotice = TERMINAL_STATUS_TO_MESSAGE[statusKey] || "Call ended.";
    if (statusKey === "ended" && wasConnected && durationAtEnd > 0) {
      summaryNotice = `Call ended (${formatCallDuration(durationAtEnd)}).`;
    }
    resetToIdle({ notice: summaryNotice, callError: "" });
  }

  function handleSocketCallError(payload) {
    if (destroyed || !payload?.code) return;
    if (payload.callId && state.activeCall?.id && payload.callId !== state.activeCall.id) return;

    const translated = translateCallError(payload.code, payload.message);
    if (payload.code === "NOT_ACTIVE_ENDPOINT") {
      rtcClient.cleanup();
      resetToIdle({ callState: CALL_STATES.ERROR, callError: translated });
      return;
    }
    if (payload.code === "CALL_EXPIRED" && state.activeCall?.id) {
      rtcClient.cleanup();
      resetToIdle({ notice: translated, callError: "" });
      return;
    }
    updateState({ callError: translated });
  }

  const REALTIME_DISCONNECT_ERROR = "Realtime connection lost. The call was disconnected.";

  function handleSocketConnect() {
    if (destroyed) return;
    registeredSocketDeviceId = null;
    const wasReconnecting = hasDisconnectedBefore;
    hasDisconnectedBefore = false;
    const hadDisconnectBanner =
      state.callState === CALL_STATES.ERROR &&
      state.callError === REALTIME_DISCONNECT_ERROR;
    updateState({
      socketConnected: true,
      ...(hadDisconnectBanner
        ? {
            callState: CALL_STATES.IDLE,
            connectionStatus: "idle",
            callError: "",
            notice: "Realtime connection restored.",
          }
        : wasReconnecting
        ? { notice: "Realtime connection restored." }
        : {}),
    });
    syncDeviceRegistration();
  }

  function handleSocketDisconnect() {
    if (destroyed) return;
    hasDisconnectedBefore = true;
    registeredSocketDeviceId = null;
    if (state.callState === CALL_STATES.INCOMING && state.activeCall?.id) {
      // Allow reconnect-sync to re-deliver still-active invitations after brief socket drops
      seenIncomingCallIds.delete(state.activeCall.id);
    }
    stopIncomingAlerts({ reason: "resolved" });
    const hadActive = state.callState !== CALL_STATES.IDLE && state.callState !== CALL_STATES.ERROR;
    rtcClient.cleanup();
    stopDurationTimer();
    clearEndpointOwnership();
    resolvePendingCancelWaiters({ ok: true });
    updateState({
      socketConnected: false,
      presenceByUserId: {},
      ...(hadActive
        ? {
            callState: CALL_STATES.ERROR,
            activeCall: null,
            remoteParticipant: null,
            isCaller: false,
            connectionStatus: "disconnected",
            durationSeconds: 0,
            isMuted: false,
            remoteStream: null,
            aiCallState: null,
            callError: REALTIME_DISCONNECT_ERROR,
          }
        : {}),
    });
  }

  const onRejected = (p) => handleCallTerminated(p, "rejected");
  const onCancelled = (p) => handleCallTerminated(p, "cancelled");
  const onEnded = (p) => handleCallTerminated(p, "ended");

  function handleAiCallState(payload) {
    if (
      destroyed ||
      !payload?.callId ||
      state.activeCall?.callerType !== "ai" ||
      state.activeCall?.id !== payload.callId
    ) {
      return;
    }
    updateState({ aiCallState: payload.state || null });
  }

  function handleSocketConnectError() {
    if (destroyed) return;
    hasDisconnectedBefore = true;
    if (state.socketConnected) {
      updateState({ socketConnected: false });
    }
  }

  function bindSocketListeners() {
    if (!socket || listenersBound) return;
    socket.on("connect", handleSocketConnect);
    socket.on("disconnect", handleSocketDisconnect);
    socket.on("connect_error", handleSocketConnectError);
    socket.on("presence:updated", handlePresenceUpdated);
    socket.on("call:outgoing", handleCallOutgoing);
    socket.on("call:incoming", handleCallIncoming);
    socket.on("call:accepted", handleCallAccepted);
    socket.on("call:rejected", onRejected);
    socket.on("call:cancelled", onCancelled);
    socket.on("call:ended", onEnded);
    socket.on("call:error", handleSocketCallError);
    socket.on("call:ai-state", handleAiCallState);
    listenersBound = true;
  }

  function unbindSocketListeners() {
    if (!socket || !listenersBound) return;
    socket.off("connect", handleSocketConnect);
    socket.off("disconnect", handleSocketDisconnect);
    socket.off("connect_error", handleSocketConnectError);
    socket.off("presence:updated", handlePresenceUpdated);
    socket.off("call:outgoing", handleCallOutgoing);
    socket.off("call:incoming", handleCallIncoming);
    socket.off("call:accepted", handleCallAccepted);
    socket.off("call:rejected", onRejected);
    socket.off("call:cancelled", onCancelled);
    socket.off("call:ended", onEnded);
    socket.off("call:error", handleSocketCallError);
    socket.off("call:ai-state", handleAiCallState);
    listenersBound = false;
  }

  if (socket) {
    bindSocketListeners();
    if (socket.connected) syncDeviceRegistration();
  }

  function initiateCall(targetUser) {
    if (destroyed) return Promise.resolve({ ok: false });
    const currentUser = getCurrentUser?.();
    if (!getAuthToken?.() || !currentUser?.id) {
      const msg = translateCallError("UNAUTHENTICATED");
      updateState({ callState: CALL_STATES.ERROR, callError: msg });
      return Promise.resolve({ ok: false, code: "UNAUTHENTICATED", error: msg });
    }
    if (!targetUser?.id) {
      const msg = translateCallError("INVALID_TARGET");
      updateState({ callState: CALL_STATES.ERROR, callError: msg });
      return Promise.resolve({ ok: false, code: "INVALID_TARGET", error: msg });
    }
    if (String(targetUser.id) === String(currentUser.id)) {
      const msg = translateCallError("SELF_CALL");
      updateState({ callState: CALL_STATES.ERROR, callError: msg });
      return Promise.resolve({ ok: false, code: "SELF_CALL", error: msg });
    }
    if (
      pendingInviteClientRequestId ||
      (state.callState !== CALL_STATES.IDLE && state.callState !== CALL_STATES.ERROR)
    ) {
      const msg = translateCallError("DUPLICATE_INVITATION");
      updateState({ callError: msg });
      return Promise.resolve({ ok: false, code: "DUPLICATE_INVITATION", error: msg });
    }
    if (!socket?.connected) {
      const msg = "Realtime connection is not ready yet. Please wait a moment.";
      updateState({ callState: CALL_STATES.ERROR, callError: msg });
      return Promise.resolve({ ok: false, code: "SOCKET_DISCONNECTED", error: msg });
    }

    const clientRequestId = generateClientRequestId();
    pendingInviteClientRequestId = clientRequestId;
    inFlightInviteCallTargetId = String(targetUser.id);
    pendingCancelRequested = false;

    updateState({
      callState: CALL_STATES.OUTGOING,
      activeCall: null,
      remoteParticipant: targetUser,
      isCaller: true,
      connectionStatus: "ringing",
      durationSeconds: 0,
      isMuted: false,
      callError: "",
      notice: "",
    });

    return new Promise((resolve) => {
      socket.emit(
        "call:invite",
        { targetUserId: targetUser.id, callType: "audio", clientRequestId },
        (ack) => {
          if (destroyed) {
            if (ack?.ok && ack.call?.id && socket?.connected) {
              socket.emit("call:cancel", { callId: ack.call.id }, () => {});
            }
            resolvePendingCancelWaiters({ ok: false });
            resolve({ ok: false });
            return;
          }
          const shouldCancelNow = pendingCancelRequested;
          pendingInviteClientRequestId = null;
          inFlightInviteCallTargetId = null;

          if (!ack?.ok) {
            activeEndpointCallId = null;
            pendingCancelRequested = false;
            const code = ack?.code || "INVALID_CALL_STATE";
            const msg = translateCallError(code, ack?.error);
            const presencePatch =
              code === "USER_OFFLINE"
                ? {
                    presenceByUserId: {
                      ...state.presenceByUserId,
                      [String(targetUser.id)]: "offline",
                    },
                  }
                : {};
            resetToIdle({ callState: CALL_STATES.ERROR, callError: msg, ...presencePatch });
            resolvePendingCancelWaiters({ ok: false, code, error: msg });
            resolve({ ok: false, code, error: msg });
            return;
          }

          if (shouldCancelNow) {
            pendingCancelRequested = false;
            if (socket?.connected) {
              socket.emit("call:cancel", { callId: ack.call.id }, (cancelAck) => {
                if (destroyed) {
                  resolvePendingCancelWaiters({ ok: false });
                  return;
                }
                resetToIdle({ notice: "Call invitation cancelled." });
                resolvePendingCancelWaiters({ ok: Boolean(cancelAck?.ok ?? true) });
              });
            } else {
              resetToIdle({ notice: "Call invitation cancelled." });
              resolvePendingCancelWaiters({ ok: true });
            }
            resolve({ ok: false, cancelled: true });
            return;
          }

          activeEndpointCallId = ack.call.id;
          if (state.callState === CALL_STATES.OUTGOING) {
            updateState({
              activeCall: ack.call,
              remoteParticipant: getRemoteParticipantFromCall(ack.call, currentUser.id) || targetUser,
            });
          }
          resolve({ ok: true, call: ack.call });
        }
      );
    });
  }

  function cancelOutgoingCall() {
    if (destroyed || state.callState !== CALL_STATES.OUTGOING) {
      return Promise.resolve({ ok: false });
    }
    if (!state.activeCall?.id) {
      if (!pendingInviteClientRequestId) return Promise.resolve({ ok: false });
      pendingCancelRequested = true;
      updateState({ callState: CALL_STATES.ENDING, connectionStatus: "cancelling" });
      return new Promise((resolve) => pendingCancelResolvers.push(resolve));
    }

    const callId = state.activeCall.id;
    updateState({ callState: CALL_STATES.ENDING, connectionStatus: "cancelling" });
    return new Promise((resolve) => {
      if (!socket?.connected) {
        resetToIdle({ notice: "Call invitation cancelled." });
        resolve({ ok: true });
        return;
      }
      socket.emit("call:cancel", { callId }, (ack) => {
        if (destroyed) return resolve({ ok: false });
        if (ack?.ok) {
          resetToIdle({ notice: "Call invitation cancelled." });
          resolve({ ok: true });
        } else {
          const code = ack?.code || "INVALID_CALL_STATE";
          const msg = translateCallError(code, ack?.error);
          resetToIdle({ callState: CALL_STATES.ERROR, callError: msg });
          resolve({ ok: false, code, error: msg });
        }
      });
    });
  }

  function acceptIncomingCall() {
    if (destroyed || state.callState !== CALL_STATES.INCOMING || !state.activeCall?.id || inFlightAcceptCallId) {
      return Promise.resolve({ ok: false });
    }
    if (!socket?.connected) {
      const msg = "Realtime connection lost. Cannot accept call.";
      resetToIdle({ callState: CALL_STATES.ERROR, callError: msg });
      return Promise.resolve({ ok: false, code: "SOCKET_DISCONNECTED", error: msg });
    }

    const callId = state.activeCall.id;
    inFlightAcceptCallId = callId;
    stopIncomingAlerts({ reason: "resolved" });
    updateState({
      callState: CALL_STATES.CONNECTING,
      connectionStatus: "connecting",
      callError: "",
      notice: "",
    });

    return new Promise((resolve) => {
      socket.emit("call:accept", { callId }, (ack) => {
        if (destroyed) {
          if (ack?.ok && ack.call?.id && socket?.connected) {
            socket.emit("call:hangup", { callId: ack.call.id, reason: "peer_disconnected" }, () => {});
          }
          resolve({ ok: false });
          return;
        }
        inFlightAcceptCallId = null;

        if (!ack?.ok) {
          activeEndpointCallId = null;
          const code = ack?.code || "INVALID_CALL_STATE";
          const msg = translateCallError(code, ack?.error);
          resetToIdle({ callState: CALL_STATES.ERROR, callError: msg });
          resolve({ ok: false, code, error: msg });
          return;
        }
        if (state.callState !== CALL_STATES.CONNECTING) {
          if (socket?.connected) {
            socket.emit("call:hangup", { callId: ack.call.id, reason: "hangup" }, () => {});
          }
          resolve({ ok: false });
          return;
        }

        activeEndpointCallId = ack.call.id;
        updateState({ activeCall: ack.call });
        startWebRtcSession({ call: ack.call, isCaller: false });
        resolve({ ok: true, call: ack.call });
      });
    });
  }

  function rejectIncomingCall(reason = "declined") {
    if (destroyed || state.callState !== CALL_STATES.INCOMING || !state.activeCall?.id) {
      return Promise.resolve({ ok: false });
    }
    const callId = state.activeCall.id;
    stopIncomingAlerts({ reason: "resolved" });
    updateState({ callState: CALL_STATES.ENDING, connectionStatus: "declining" });

    return new Promise((resolve) => {
      if (!socket?.connected) {
        resetToIdle({ notice: "Call was declined." });
        resolve({ ok: true });
        return;
      }
      socket.emit("call:reject", { callId, reason }, (ack) => {
        if (destroyed) return resolve({ ok: false });
        if (ack?.ok) {
          resetToIdle({ notice: "Call was declined." });
          resolve({ ok: true });
        } else {
          const code = ack?.code || "INVALID_CALL_STATE";
          const msg = translateCallError(code, ack?.error);
          resetToIdle({ callState: CALL_STATES.ERROR, callError: msg });
          resolve({ ok: false, code, error: msg });
        }
      });
    });
  }

  function toggleMute() {
    if (
      destroyed ||
      (state.callState !== CALL_STATES.CONNECTED && state.callState !== CALL_STATES.CONNECTING)
    ) {
      return state.isMuted;
    }
    const nextMuted = rtcClient.setMuted(!state.isMuted);
    updateState({ isMuted: nextMuted });
    return nextMuted;
  }

  function hangupCall(reason = "hangup") {
    if (destroyed) return;
    if (state.callState === CALL_STATES.OUTGOING) {
      cancelOutgoingCall();
      return;
    }

    const callId = state.activeCall?.id;
    const durationAtEnd = state.durationSeconds;
    const wasConnected = state.callState === CALL_STATES.CONNECTED;
    const hadRtcActive = Boolean(rtcClient.getState()?.activeCallId);

    rtcClient.hangup(reason);
    stopDurationTimer();
    clearEndpointOwnership();
    if (callId && socket?.connected && !hadRtcActive) {
      socket.emit("call:hangup", { callId, reason }, () => {});
    }

    resetToIdle({
      notice:
        wasConnected && durationAtEnd > 0
          ? `Call ended (${formatCallDuration(durationAtEnd)}).`
          : "Call ended.",
      callError: "",
    });
  }

  function dismissError() {
    if (destroyed) return;
    if (state.callState === CALL_STATES.ERROR) {
      resetToIdle({ callError: "", notice: "" });
    } else {
      updateState({ callError: "", notice: "" });
    }
  }

  function destroy({ reason = "peer_disconnected" } = {}) {
    if (destroyed) return;
    destroyed = true;
    ringtoneUnsubscribe();
    stopIncomingWatchdog();
    if (ownsRingtoneManager) {
      resolvedRingtoneManager.destroy?.();
    } else {
      resolvedRingtoneManager.stop?.({ reason: "resolved", immediate: true });
    }
    if (ownsTitleManager) {
      resolvedTitleManager.destroy?.();
    } else {
      resolvedTitleManager.stop?.();
    }
    searchManager.destroy();
    stopDurationTimer();
    resolvePendingCancelWaiters({ ok: false });

    const activeId = state.activeCall?.id;
    if (activeId && socket?.connected) {
      if (state.callState === CALL_STATES.OUTGOING) {
        socket.emit("call:cancel", { callId: activeId }, () => {});
      } else if (state.callState === CALL_STATES.CONNECTING || state.callState === CALL_STATES.CONNECTED) {
        rtcClient.hangup(reason);
      }
    }

    rtcClient.cleanup();
    clearEndpointOwnership();
    unbindSocketListeners();
    seenIncomingCallIds.clear();
  }

  function getState() {
    return {
      ...state,
      ringtoneState: resolvedRingtoneManager.getState(),
      searchResults: [...state.searchResults],
      presenceByUserId: { ...state.presenceByUserId },
      rtcState: rtcClient.getState(),
      isActiveEndpoint: Boolean(activeEndpointCallId && activeEndpointCallId === state.activeCall?.id),
    };
  }

  return {
    setSearchQuery: searchManager.setSearchQuery,
    executeSearch: searchManager.executeSearch,
    initiateCall,
    cancelOutgoingCall,
    acceptIncomingCall,
    rejectIncomingCall,
    toggleMute,
    hangupCall,
    dismissError,
    unlockRingtoneAudio: () => resolvedRingtoneManager.primeFromUserGesture?.(),
    destroy,
    getState,
  };
}
