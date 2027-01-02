import { createOneToOneCallRtcClient } from "./oneToOneCallRtc.js";
import {
  clearDeviceRegisteredLocally,
  createTagSearchManager,
  fetchPendingIncomingCalls,
  postCallNotificationActionRequest,
  registerWebBrowserDevice,
} from "./callDiscoveryService.js";
import { createRingtoneManager } from "./ringtoneManager.js";
import { createIncomingCallTitleManager } from "./titleAlertManager.js";
import {
  CALL_STATES,
  TERMINAL_STATUS_TO_MESSAGE,
  VALID_PRESENCE_STATUSES,
  formatCallDuration,
  generateClientRequestId,
  getAvailabilityStatus,
  getOrCreateWebDeviceId,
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
  notificationAdapter = null,
  nowFn = () => Date.now(),
  setTimeoutFn = (...args) => globalThis.setTimeout(...args),
  clearTimeoutFn = (...args) => globalThis.clearTimeout(...args),
  doc = typeof document !== "undefined" ? document : null,
  getDocumentVisibility = null,
  socketDisconnectGraceMs = 8000,
  initialInAppAlertsEnabled = true,
  onStateChange = () => {},
} = {}) {
  const tabSessionId = (() => {
    try {
      const ss = globalThis.sessionStorage;
      if (ss && typeof ss.getItem === "function") {
        let existing = ss.getItem("callbuddy:tab-session-id");
        if (!existing) {
          existing = generateClientRequestId();
          ss.setItem("callbuddy:tab-session-id", existing);
        }
        return existing;
      }
    } catch {
      // Fallback cleanly when sessionStorage is unavailable
    }
    return generateClientRequestId();
  })();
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
    connectedAt: null,
    durationSeconds: 0,
    isMuted: false,
    callError: "",
    notice: "",
    remoteStream: null,
    aiCallState: null,
    ringtoneState: resolvedRingtoneManager.getState(),
  };

  let activeEndpointCallId = null;
  let recoveryKey = null;
  let verifyingMedia = false;
  let reconcileEpoch = 0;
  let pendingInviteClientRequestId = null;
  let inFlightInviteCallTargetId = null;
  let inFlightAcceptCallId = null;
  let mediaConnectConfirmInFlightCallId = null;
  let pendingCancelRequested = false;
  let pendingCancelResolvers = [];
  const seenIncomingCallIds = new Set();

  let pendingPresenceDeviceId = null;
  let registeredSocketDeviceId = null;
  let deviceRegistrationPromise = null;
  let mediaConnectRetryTimer = null;
  let disconnectGraceTimer = null;
  let hasDisconnectedBefore = false;
  let trackedVisibility =
    typeof getDocumentVisibility === "function"
      ? Boolean(getDocumentVisibility())
      : doc && typeof doc.visibilityState === "string"
      ? doc.visibilityState !== "hidden"
      : true;
  const pendingColdStartCallIds = new Set();
  let inAppAlertsEnabled = initialInAppAlertsEnabled !== false;
  let durationTimer = null;
  let connectedAtMs = null;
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

  function resolveCurrentVisibility() {
    if (typeof getDocumentVisibility === "function") {
      return Boolean(getDocumentVisibility());
    }
    if (doc && typeof doc.visibilityState === "string") {
      return doc.visibilityState !== "hidden";
    }
    return trackedVisibility;
  }

  function updateSocketAuthActivityHint(visible) {
    if (socket?.auth && typeof socket.auth === "object") {
      socket.auth.activity = visible ? "active" : "away";
    }
  }

  updateSocketAuthActivityHint(resolveCurrentVisibility());

  function triggerIncomingAlertsForCall(call) {
    if (destroyed || !call?.id || !inAppAlertsEnabled) return;
    const callerType = call.callerType === "ai" ? "ai" : "human";
    resolvedTitleManager.start?.({ callerType });
    notificationAdapter?.notifyIncomingCall?.(call);
    void resolvedRingtoneManager.startIncoming?.({
      callId: call.id,
      callerType,
      expiresAt: call.expiresAt || null,
    });
  }

  function stopIncomingAlerts({ reason = "resolved", callId = null } = {}) {
    stopIncomingWatchdog();
    resolvedRingtoneManager.stop?.({ reason });
    resolvedTitleManager.stop?.();
    const targetCallId = callId || state.activeCall?.id;
    if (targetCallId) {
      notificationAdapter?.closeIncomingNotification?.(targetCallId);
    }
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
    connectedAtMs = null;
  }

  function computeElapsedSeconds(anchorMs) {
    if (!Number.isFinite(anchorMs)) return 0;
    return Math.max(0, Math.floor((nowFn() - anchorMs) / 1000));
  }

  function startDurationTimer(authoritativeConnectedAt = null) {
    const parsedMs = authoritativeConnectedAt ? Date.parse(authoritativeConnectedAt) : NaN;
    const anchorMs = Number.isFinite(parsedMs) ? Math.min(parsedMs, nowFn()) : nowFn();
    connectedAtMs = anchorMs;
    if (durationTimer !== null) {
      globalThis.clearInterval(durationTimer);
      durationTimer = null;
    }
    durationTimer = globalThis.setInterval(() => {
      if (destroyed || state.callState !== CALL_STATES.CONNECTED) {
        stopDurationTimer();
        return;
      }
      const elapsed = computeElapsedSeconds(connectedAtMs);
      if (elapsed !== state.durationSeconds) {
        updateState({ durationSeconds: elapsed });
      }
    }, 500);
    return computeElapsedSeconds(connectedAtMs);
  }

  function confirmConnectedSession({ callId, connectedAt = null, call = null }) {
    if (destroyed || !callId || state.activeCall?.id !== callId) return;
    if (
      state.callState !== CALL_STATES.CONNECTING &&
      state.callState !== CALL_STATES.CONNECTED
    ) {
      return;
    }
    if (verifyingMedia) return;
    const isoConnectedAt = connectedAt || call?.connectedAt || null;
    if (!isoConnectedAt) return;
    mediaConnectConfirmInFlightCallId = null;

    if (state.callState === CALL_STATES.CONNECTED && connectedAtMs !== null) {
      if (call || state.connectionStatus !== "connected" || state.callError) {
        updateState({
          ...(call ? { activeCall: call } : {}),
          connectedAt: isoConnectedAt,
          connectionStatus: "connected",
          callError: "",
        });
      }
      return;
    }

    const initialDuration = startDurationTimer(isoConnectedAt);
    updateState({
      callState: CALL_STATES.CONNECTED,
      connectionStatus: "connected",
      connectedAt: isoConnectedAt,
      durationSeconds: initialDuration,
      ...(call ? { activeCall: call } : {}),
      callError: "",
    });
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

  function canBindPreAcceptOrCalleeDevice(targetDeviceId) {
    if (
      state.callState === CALL_STATES.INCOMING &&
      !inFlightAcceptCallId &&
      !activeEndpointCallId &&
      !pendingInviteClientRequestId &&
      !pendingCancelRequested
    ) {
      return true;
    }
    return (
      state.callState === CALL_STATES.CONNECTING &&
      !state.isCaller &&
      Boolean(activeEndpointCallId) &&
      state.activeCall?.id === activeEndpointCallId &&
      (!state.activeCall?.calleeDeviceId || state.activeCall.calleeDeviceId === targetDeviceId)
    );
  }

  function flushPendingPresenceRegister() {
    if (
      destroyed ||
      !socket?.connected ||
      !pendingPresenceDeviceId ||
      registeredSocketDeviceId === pendingPresenceDeviceId ||
      (isCallBusyOrStarting() && !canBindPreAcceptOrCalleeDevice(pendingPresenceDeviceId))
    ) {
      return Promise.resolve(registeredSocketDeviceId);
    }
    const targetDeviceId = pendingPresenceDeviceId;
    const activityAtEmit = resolveCurrentVisibility() ? "active" : "away";
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeoutFn(() => {
        if (!settled) {
          settled = true;
          resolve(registeredSocketDeviceId);
        }
      }, 1500);
      socket.emit(
        "presence:register",
        { deviceId: targetDeviceId, activity: activityAtEmit },
        (ack) => {
          clearTimeoutFn(timer);
          if (!destroyed && ack?.ok && ack.deviceId === targetDeviceId) {
            registeredSocketDeviceId = targetDeviceId;
            const latestActivity = resolveCurrentVisibility() ? "active" : "away";
            if (latestActivity !== activityAtEmit && socket?.connected) {
              socket.emit("presence:activity", { state: latestActivity }, () => {});
            }
          }
          if (!settled) {
            settled = true;
            resolve(registeredSocketDeviceId);
          }
        }
      );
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
    if (mediaConnectRetryTimer !== null) {
      clearTimeoutFn(mediaConnectRetryTimer);
      mediaConnectRetryTimer = null;
    }
    activeEndpointCallId = null;
    recoveryKey = null;
    verifyingMedia = false;
    clearDisconnectGraceTimer();
    pendingInviteClientRequestId = null;
    inFlightInviteCallTargetId = null;
    inFlightAcceptCallId = null;
    pendingCancelRequested = false;
    mediaConnectConfirmInFlightCallId = null;
  }

  function resetToIdle(extraPatch = {}) {
    presenceRequest++;
    presenceRevisions.clear();
    if (!destroyed) updateState({ presenceByUserId: {} });
    if (state.activeCall?.id) {
      pendingColdStartCallIds.delete(String(state.activeCall.id).toLowerCase());
    }
    stopIncomingAlerts({ reason: "resolved" });
    stopDurationTimer();
    clearEndpointOwnership();
    updateState({
      callState: CALL_STATES.IDLE,
      activeCall: null,
      remoteParticipant: null,
      isCaller: false,
      connectionStatus: "idle",
      connectedAt: null,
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
      if (destroyed) return;
      updateState(patch);
      if (Array.isArray(patch?.searchResults) && patch.searchResults.length > 0) {
        queryUserPresence(patch.searchResults.map((u) => u?.id).filter(Boolean));
      }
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
        if (verifyingMedia) return;
        const knownConnectedAt = state.connectedAt || state.activeCall?.connectedAt;
        if (knownConnectedAt) {
          confirmConnectedSession({ callId, connectedAt: knownConnectedAt });
          return;
        }
        if (state.activeCall?.callerType === "ai") {
          // Server aiMediaExecutor emits authoritative call:connected for AI calls
          updateState({ connectionStatus: "connecting" });
          return;
        }
        if (socket?.connected && mediaConnectConfirmInFlightCallId !== callId) {
          const emitMediaConnectedAttempt = (retriesRemaining) => {
            if (
              destroyed ||
              !socket?.connected ||
              state.activeCall?.id !== callId ||
              state.callState !== CALL_STATES.CONNECTING
            ) {
              return;
            }
            mediaConnectConfirmInFlightCallId = callId;
            socket.emit("call:media-connected", { callId }, (ack) => {
              if (destroyed || state.activeCall?.id !== callId) return;
              mediaConnectConfirmInFlightCallId = null;
              if (ack?.ok && ack.connectedAt) {
                confirmConnectedSession({
                  callId,
                  connectedAt: ack.connectedAt,
                  call: ack.call || null,
                });
                return;
              }
              if (
                retriesRemaining > 0 &&
                ack?.code === "INVALID_CALL_STATE" &&
                state.callState === CALL_STATES.CONNECTING &&
                socket?.connected
              ) {
                mediaConnectRetryTimer = setTimeoutFn(() => {
                  mediaConnectRetryTimer = null;
                  emitMediaConnectedAttempt(retriesRemaining - 1);
                }, 250);
              }
            });
          };
          emitMediaConnectedAttempt(2);
        }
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
    if (destroyed || !socket?.connected || !storage) return null;
    if (deviceRegistrationPromise) {
      return deviceRegistrationPromise;
    }
    deviceRegistrationPromise = (async () => {
      try {
        const deviceId = await registerWebBrowserDevice({
          apiBaseUrl,
          fetchFn,
          token: getAuthToken?.(),
          userId: getCurrentUser?.()?.id,
          storage,
        });
        if (!deviceId || destroyed || !socket?.connected) return null;
        pendingPresenceDeviceId = deviceId;
        if (socket?.auth && typeof socket.auth === "object") {
          socket.auth.deviceId = deviceId;
        }
        await flushPendingPresenceRegister();
        return deviceId;
      } finally {
        deviceRegistrationPromise = null;
      }
    })();
    return deviceRegistrationPromise;
  }

  async function waitForRealtimeReady(timeoutMs = 3000) {
    if (destroyed || !socket) return false;
    if (!socket.connected && socket.active !== true) {
      return false;
    }
    if (!socket.connected) {
      await new Promise((resolve) => {
        let settled = false;
        const finish = (ok) => {
          if (settled) return;
          settled = true;
          socket.off("connect", onConn);
          clearTimeoutFn(timer);
          resolve(ok);
        };
        const onConn = () => finish(true);
        const timer = setTimeoutFn(() => finish(Boolean(socket.connected)), timeoutMs);
        socket.on("connect", onConn);
      });
    }
    if (!socket.connected || destroyed) return false;
    await syncDeviceRegistration();
    return Boolean(socket.connected);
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

  const presenceRevisions = new Map();
  let presenceRequest = 0;
  function queryUserPresence(userIds = []) {
    if (destroyed || !socket?.connected) return;
    const uniqueIds = Array.from(
      new Set((Array.isArray(userIds) ? userIds : []).map((id) => String(id || "").trim()).filter(Boolean))
    ).slice(0, 50);
    if (uniqueIds.length === 0) return;

    const request = ++presenceRequest;
    socket.emit("presence:query", { userIds: uniqueIds }, (ack) => {
      if (destroyed || !ack?.ok || !ack.presenceByUserId || typeof ack.presenceByUserId !== "object") {
        return;
      }
      if (request !== presenceRequest) return;
      const nextPresence = { ...state.presenceByUserId };
      let changed = false;
      for (const uid of uniqueIds) {
        const revision = presenceRevisions.get(uid);
        if (revision !== undefined && (!Number.isSafeInteger(ack.revision) || ack.revision < revision)) continue;
        const status = ack.presenceByUserId[uid];
        if (VALID_PRESENCE_STATUSES.includes(status)) {
          if (Number.isSafeInteger(ack.revision)) presenceRevisions.set(uid, ack.revision);
          if (nextPresence[uid] === status) continue;
          nextPresence[uid] = status;
        } else {
          if (!Object.hasOwn(nextPresence, uid)) continue;
          delete nextPresence[uid];
          if (Number.isSafeInteger(ack.revision)) presenceRevisions.set(uid, ack.revision);
        }
        changed = true;
      }
      if (changed) updateState({ presenceByUserId: nextPresence });
    });
  }

  function handlePresenceUpdated(payload) {
    if (destroyed || !payload?.userId) return;
    if (!VALID_PRESENCE_STATUSES.includes(payload.status)) return;
    if (Number.isSafeInteger(payload.revision)) {
      const uid = String(payload.userId);
      if (payload.revision <= (presenceRevisions.get(uid) ?? -1)) return;
      presenceRevisions.set(uid, payload.revision);
    }
    if (state.presenceByUserId[payload.userId] === payload.status) return;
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

    startIncomingWatchdog(call);
    const normalizedCallKey = String(call.id).toLowerCase();
    if (!pendingColdStartCallIds.has(normalizedCallKey)) {
      triggerIncomingAlertsForCall(call);
    }
  }

  function beginColdStartResolution(callId) {
    if (destroyed || !callId) return;
    pendingColdStartCallIds.add(String(callId).trim().toLowerCase());
  }

  function resolveColdStartAction({ callId, action = "focus" } = {}) {
    if (destroyed || !callId) return Promise.resolve({ ok: false });
    const cleanId = String(callId).trim();
    const normalizedKey = cleanId.toLowerCase();
    const wasPending = pendingColdStartCallIds.delete(normalizedKey);
    const safeAction =
      action === "accept" || action === "reject" || action === "focus" ? action : "focus";

    if (safeAction === "accept" || safeAction === "reject") {
      return handleNotificationAction({ callId: cleanId, action: safeAction });
    }

    if (
      state.callState === CALL_STATES.INCOMING &&
      state.activeCall?.id &&
      String(state.activeCall.id).toLowerCase() === normalizedKey
    ) {
      if (wasPending) {
        triggerIncomingAlertsForCall(state.activeCall);
      }
      return Promise.resolve({ ok: true, startedAlerts: Boolean(wasPending) });
    }

    return handleNotificationAction({ callId: cleanId, action: "focus" });
  }

  async function reconcilePendingCalls() {
    if (destroyed) return [];
    const token = getAuthToken?.();
    if (!token) return [];
    const pending = await fetchPendingIncomingCalls({ apiBaseUrl, fetchFn, token });
    if (destroyed || !pending.length) return [];
    if (
      state.callState === CALL_STATES.IDLE ||
      state.callState === CALL_STATES.ERROR ||
      state.callState === CALL_STATES.ENDED
    ) {
      handleCallIncoming({ call: pending[0] });
    }
    return pending;
  }

  async function handleNotificationAction({ callId, action = "focus" } = {}) {
    if (destroyed || !callId) return { ok: false };
    const normalizedId = String(callId).trim();
    notificationAdapter?.closeIncomingNotification?.(normalizedId);

    if (action === "reject") {
      if (state.callState === CALL_STATES.INCOMING && state.activeCall?.id === normalizedId) {
        return rejectIncomingCall("declined");
      }
      const token = getAuthToken?.();
      if (!token) return { ok: false, code: "UNAUTHENTICATED" };
      const res = await postCallNotificationActionRequest({
        apiBaseUrl,
        fetchFn,
        token,
        callId: normalizedId,
        action: "reject",
      });
      if (!res.ok) {
        updateState({
          callError: translateCallError(res.code, res.error),
        });
      } else if (state.activeCall?.id === normalizedId) {
        resetToIdle({ notice: "Call was declined." });
      }
      return res;
    }

    if (state.callState === CALL_STATES.IDLE || state.callState === CALL_STATES.ERROR) {
      const pending = await fetchPendingIncomingCalls({
        apiBaseUrl,
        fetchFn,
        token: getAuthToken?.(),
      });
      const matched = pending.find((c) => String(c.id) === normalizedId);
      if (matched) {
        handleCallIncoming({ call: matched });
      } else if (action === "accept") {
        updateState({
          callState: CALL_STATES.ERROR,
          callError: "This call invitation has expired or is no longer active.",
        });
        return { ok: false, code: "CALL_EXPIRED" };
      }
    }

    if (
      action === "accept" &&
      state.callState === CALL_STATES.INCOMING &&
      state.activeCall?.id === normalizedId
    ) {
      const realtimeReady = await waitForRealtimeReady(3000);
      if (destroyed) return { ok: false };
      if (realtimeReady && socket?.connected) {
        return acceptIncomingCall();
      }
      if (inFlightAcceptCallId) return { ok: false };
      const token = getAuthToken?.();
      const userId = getCurrentUser?.()?.id;
      inFlightAcceptCallId = normalizedId;
      let res;
      try {
        const registeredDeviceId =
          pendingPresenceDeviceId ||
          (userId && storage
            ? (await registerWebBrowserDevice({
                apiBaseUrl,
                fetchFn,
                token,
                userId,
                storage,
              })) || getOrCreateWebDeviceId(userId, storage)
            : "");
        if (destroyed) return { ok: false };
        res = await postCallNotificationActionRequest({
          apiBaseUrl,
          fetchFn,
          token,
          callId: normalizedId,
          action: "accept",
          deviceId: registeredDeviceId || "",
        });
      } finally {
        if (inFlightAcceptCallId === normalizedId) {
          inFlightAcceptCallId = null;
        }
      }
      if (destroyed) return { ok: false };
      if (!res.ok || !res.call) {
        const msg = translateCallError(res.code, res.error);
        resetToIdle({ callState: CALL_STATES.ERROR, callError: msg });
        return { ok: false, code: res.code, error: msg };
      }
      stopIncomingAlerts({ reason: "resolved", callId: normalizedId });
      recoveryKey = res.recoveryKey || null;
      activeEndpointCallId = res.call.id;
      updateState({
        callState: CALL_STATES.CONNECTING,
        activeCall: res.call,
        remoteParticipant: getRemoteParticipantFromCall(res.call, getCurrentUser?.()?.id),
        isCaller: false,
        connectionStatus: "connecting",
        callError: "",
        notice: "",
      });
      if (socket?.connected) {
        if (res.call.callerType === "ai") {
          await flushPendingPresenceRegister();
          startWebRtcSession({ call: res.call, isCaller: false });
        } else {
          handleSocketConnect();
        }
      }
      return { ok: true, call: res.call };
    }

    return { ok: true };
  }

  function handleCallAccepted(payload) {
    const call = payload?.call;
    if (destroyed || !call?.id) return;
    const currentUserId = String(getCurrentUser?.()?.id || "");
    const isCallerSide = Boolean(currentUserId) && Boolean(call.callerId) && String(call.callerId) === currentUserId;
    const isCalleeSide = Boolean(currentUserId) && Boolean(call.calleeId) && String(call.calleeId) === currentUserId;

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
      pendingColdStartCallIds.delete(String(call.id).toLowerCase());
      notificationAdapter?.closeIncomingNotification?.(call.id);
      if (state.activeCall?.id === call.id) {
        resetToIdle({ notice: "Call answered on another device.", callError: "" });
      }
    }
  }

  function handleCallConnected(payload) {
    const callId = payload?.call?.id || payload?.callId || state.activeCall?.id;
    const connectedAt = payload?.connectedAt || payload?.call?.connectedAt;
    if (destroyed || !callId || !connectedAt) return;
    confirmConnectedSession({
      callId,
      connectedAt,
      call: payload?.call || null,
    });
  }

  function handleCallTerminated(payload, terminalType) {
    const call = payload?.call;
    const callId = call?.id || payload?.callId;
    if (destroyed || !callId) return;
    const currentUserId = String(getCurrentUser?.()?.id || "");
    if (
      currentUserId &&
      call?.calleeId &&
      String(call.calleeId) !== currentUserId &&
      String(call.callerId || "") !== currentUserId
    ) {
      return;
    }
    pendingColdStartCallIds.delete(String(callId).toLowerCase());
    notificationAdapter?.closeIncomingNotification?.(callId);
    if (state.activeCall?.id !== callId) return;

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

  function clearDisconnectGraceTimer() {
    if (disconnectGraceTimer !== null) {
      clearTimeoutFn(disconnectGraceTimer);
      disconnectGraceTimer = null;
    }
  }

  function finalizeSocketDisconnectLoss() {
    if (destroyed) return;
    clearDisconnectGraceTimer();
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

  function handleSocketConnect() {
    if (destroyed) return;
    clearDisconnectGraceTimer();
    registeredSocketDeviceId = null;
    const epoch = ++reconcileEpoch;
    const wasReconnecting = hasDisconnectedBefore;
    hasDisconnectedBefore = false;
    const visibleNow = resolveCurrentVisibility();
    const targetActivity = visibleNow ? "active" : "away";
    updateSocketAuthActivityHint(visibleNow);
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
    if (targetActivity === "away" || wasReconnecting) {
      socket?.emit?.("presence:activity", { state: targetActivity }, () => {});
    }
    if (Array.isArray(state.searchResults) && state.searchResults.length > 0) {
      queryUserPresence(state.searchResults.map((u) => u?.id).filter(Boolean));
    }
    if (visibleNow && Array.isArray(state.searchResults) && state.searchResults.length === 0) {
      // Visibility-only no-op; active search query uses search results above
    }
    const callId = activeEndpointCallId;
    const recovering = callId && recoveryKey && state.activeCall?.callerType !== "ai" &&
      [CALL_STATES.OUTGOING, CALL_STATES.CONNECTED, CALL_STATES.CONNECTING].includes(state.callState);
    const current = () => !destroyed && socket?.connected && epoch === reconcileEpoch && activeEndpointCallId === callId;
    function failRecovery() {
      if (!current()) return;
      if (rtcClient.getState()?.activeCallId === callId) rtcClient.hangup("media_error");
      else socket.emit("call:hangup", { callId, reason: "media_error" }, () => {});
      resetToIdle({ callError: "Call recovery failed. Please call again." });
    }
    if (recovering) {
      verifyingMedia = true;
      if (state.callState !== CALL_STATES.OUTGOING) {
        updateState({ callState: CALL_STATES.CONNECTING, connectionStatus: "reconnecting" });
      }
      clearDisconnectGraceTimer();
      disconnectGraceTimer = setTimeoutFn(failRecovery, 8000);
    }
    const recoveryDeadlineMs = nowFn() + 8000;
    void Promise.resolve(syncDeviceRegistration()).catch(() => null).then(() => {
      if (destroyed || !socket?.connected || epoch !== reconcileEpoch || (recovering && !current())) return;
      socket.emit(
        "call:reconcile",
        {
          activeOutgoingCallId:
            state.callState === CALL_STATES.OUTGOING ? state.activeCall?.id || null : null,
          activeCallId: state.activeCall?.id || null,
          tabId: tabSessionId,
          recoveryKey,
        },
        async (ack) => {
          if (destroyed || epoch !== reconcileEpoch) return;
          if (recovering) {
            if (!current()) return;
            const active = ack?.activeCallState;
            if (!ack?.ok || active?.id !== callId) return failRecovery();
            if (active.status === "accepted") {
              if (!active.recoveryKey) return failRecovery();
              recoveryKey = active.recoveryKey;
              if (state.callState === CALL_STATES.OUTGOING) {
                updateState({ callState: CALL_STATES.CONNECTING, connectionStatus: "connecting" });
              }
              if (!active.mediaRequired) {
                verifyingMedia = false;
                clearDisconnectGraceTimer();
                if (state.connectionStatus === "reconnecting") {
                  updateState({ connectionStatus: "connecting" });
                }
                if (!rtcClient.getState()?.activeCallId) {
                  await startWebRtcSession({ call: state.activeCall, isCaller: state.isCaller });
                }
                return;
              }
              let flowing = await rtcClient.hasInboundAudio?.(callId);
              if (!current()) return;
              if (!flowing && typeof rtcClient.restartIce === "function") {
                const remainingMs = Math.max(1000, recoveryDeadlineMs - nowFn() - 500);
                const restartRes = await rtcClient.restartIce(callId, {
                  postRestartConnectTimeoutMs: remainingMs,
                });
                if (!current()) return;
                flowing = Boolean(restartRes?.ok);
              }
              if (!flowing) return failRecovery();
              const emitRecoveryMediaConnected = (retriesLeft) => {
                if (!current()) return;
                socket.emit("call:media-connected", { callId }, (result) => {
                  if (!current()) return;
                  if (result?.ok && result.connectedAt) {
                    clearDisconnectGraceTimer();
                    verifyingMedia = false;
                    confirmConnectedSession({ callId, connectedAt: result.connectedAt, call: result.call });
                    return;
                  }
                  if (
                    retriesLeft > 0 &&
                    result?.code === "INVALID_CALL_STATE" &&
                    recoveryDeadlineMs - nowFn() > 250
                  ) {
                    if (mediaConnectRetryTimer !== null) {
                      clearTimeoutFn(mediaConnectRetryTimer);
                    }
                    mediaConnectRetryTimer = setTimeoutFn(() => {
                      mediaConnectRetryTimer = null;
                      emitRecoveryMediaConnected(retriesLeft - 1);
                    }, 150);
                    return;
                  }
                  failRecovery();
                });
              };
              emitRecoveryMediaConnected(2);
              return;
            }
            verifyingMedia = false;
            clearDisconnectGraceTimer();
          }
          if (!ack?.ok) return;
          const pendingList = Array.isArray(ack.pendingCalls) ? ack.pendingCalls : [];
          if (
            state.callState === CALL_STATES.INCOMING &&
            state.activeCall?.id &&
            !pendingList.some((c) => String(c.id) === String(state.activeCall.id)) &&
            ack.activeCallState?.id === state.activeCall.id
          ) {
            const st = ack.activeCallState.status;
            if (st !== "ringing") {
              resetToIdle({
                notice: TERMINAL_STATUS_TO_MESSAGE[st] || "Call invitation is no longer active.",
                callError: "",
              });
            }
          } else if (
            (state.callState === CALL_STATES.OUTGOING ||
              state.callState === CALL_STATES.CONNECTING ||
              state.callState === CALL_STATES.CONNECTED) &&
            state.activeCall?.id &&
            ack.activeCallState?.id === state.activeCall.id &&
            ["ended", "cancelled", "rejected", "missed", "expired"].includes(ack.activeCallState.status)
          ) {
            handleCallTerminated(
              {
                call: {
                  id: state.activeCall.id,
                  status: ack.activeCallState.status,
                  endReason: ack.activeCallState.endReason || "",
                },
              },
              ack.activeCallState.status
            );
          }

          if (
            pendingList.length > 0 &&
            (state.callState === CALL_STATES.IDLE || state.callState === CALL_STATES.ERROR)
          ) {
            handleCallIncoming({ call: pendingList[0] });
          }
        }
      );
    });
  }

  function handleSocketDisconnect(reason) {
    reconcileEpoch++;
    presenceRequest++;
    presenceRevisions.clear();
    if (destroyed) return;
    hasDisconnectedBefore = true;
    registeredSocketDeviceId = null;
    if (state.callState === CALL_STATES.INCOMING && state.activeCall?.id) {
      // Allow reconnect-sync to re-deliver still-active invitations after brief socket drops
      seenIncomingCallIds.delete(state.activeCall.id);
    }

    const transientReasons = new Set(["transport close", "ping timeout", "transport error"]);
    const isTransientReconnect =
      Boolean(socketDisconnectGraceMs > 0) &&
      (socket?.active === true || transientReasons.has(reason));

    if (isTransientReconnect) {
      verifyingMedia = Boolean(recoveryKey && state.activeCall?.callerType !== "ai" &&
        [CALL_STATES.CONNECTING, CALL_STATES.CONNECTED].includes(state.callState));
      updateState({ socketConnected: false, ...(recoveryKey && state.callState === CALL_STATES.CONNECTED &&
        state.activeCall?.callerType !== "ai" ? { callState: CALL_STATES.CONNECTING, connectionStatus: "reconnecting" } : {}) });
      clearDisconnectGraceTimer();
      disconnectGraceTimer = setTimeoutFn(() => {
        disconnectGraceTimer = null;
        if (!destroyed && !socket?.connected) {
          finalizeSocketDisconnectLoss();
        }
      }, socketDisconnectGraceMs);
      return;
    }

    finalizeSocketDisconnectLoss();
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

  function handleSocketConnectError(err) {
    if (destroyed) return;
    hasDisconnectedBefore = true;
    if (err?.data?.code === "DEVICE_NOT_REGISTERED" && socket?.auth?.deviceId) {
      const uid = getCurrentUser?.()?.id;
      const staleDeviceId =
        (socket?.auth && typeof socket.auth === "object" && socket.auth.deviceId) ||
        getOrCreateWebDeviceId(uid, storage);
      if (uid && staleDeviceId && storage) {
        clearDeviceRegisteredLocally(uid, staleDeviceId, storage);
      }
      if (socket?.auth?.deviceId) {
        delete socket.auth.deviceId;
        if (!socket.connected && !socket.active) socket.connect?.();
      }
    }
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
    socket.on("call:connected", handleCallConnected);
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
    socket.off("call:connected", handleCallConnected);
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
        { targetUserId: targetUser.id, callType: "audio", clientRequestId, tabId: tabSessionId },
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

          recoveryKey = ack.recoveryKey || null;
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

        recoveryKey = ack.recoveryKey || null;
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
    notificationAdapter?.clearAll?.();
    clearDisconnectGraceTimer();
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
    pendingColdStartCallIds.clear();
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

  function reportVisibilityActivity(isVisible) {
    if (destroyed) return;
    trackedVisibility = Boolean(isVisible);
    const activityState = trackedVisibility ? "active" : "away";
    updateSocketAuthActivityHint(trackedVisibility);
    if (socket?.connected) {
      socket.emit("presence:activity", { state: activityState }, () => {});
      if (trackedVisibility && Array.isArray(state.searchResults) && state.searchResults.length > 0) {
        queryUserPresence(state.searchResults.map((u) => u?.id).filter(Boolean));
      }
    }
    if (trackedVisibility && (state.callState === CALL_STATES.IDLE || state.callState === CALL_STATES.ERROR)) {
      void reconcilePendingCalls();
    }
  }

  function setInAppAlertsEnabled(enabled) {
    inAppAlertsEnabled = enabled !== false;
    if (!inAppAlertsEnabled && state.callState === CALL_STATES.INCOMING) {
      resolvedRingtoneManager.stop?.({ reason: "resolved" });
      resolvedTitleManager.stop?.();
      if (state.activeCall?.id) {
        notificationAdapter?.closeIncomingNotification?.(state.activeCall.id);
      }
    }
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
    reconcilePendingCalls,
    beginColdStartResolution,
    resolveColdStartAction,
    handleNotificationAction,
    reportVisibilityActivity,
    queryUserPresence,
    setInAppAlertsEnabled,
    unlockRingtoneAudio: () => resolvedRingtoneManager.primeFromUserGesture?.(),
    destroy,
    getState,
  };
}
