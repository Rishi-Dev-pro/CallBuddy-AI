const DEFAULT_DISCONNECT_RING_GRACE_MS = 4000;
const MIN_DISCONNECT_RING_GRACE_MS = 250;
const MAX_DISCONNECT_RING_GRACE_MS = 15000;

function resolveDisconnectRingGraceMs(overrideMs = null) {
  const raw =
    overrideMs !== null && overrideMs !== undefined
      ? Number(overrideMs)
      : Number(process.env.CALL_DISCONNECT_GRACE_MS || DEFAULT_DISCONNECT_RING_GRACE_MS);
  if (!Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_DISCONNECT_RING_GRACE_MS;
  }
  return Math.max(MIN_DISCONNECT_RING_GRACE_MS, Math.min(Math.round(raw), MAX_DISCONNECT_RING_GRACE_MS));
}

/**
 * Coordinates runtime signaling verification, caller/callee socket ownership,
 * and bounded disconnect grace reconciliation for active CallSessions.
 */
function createCallLifecycleRuntime({
  presenceRegistry,
  findRingingSessionsForUser,
  abandonRingingSessionByDisconnect,
  emitTerminalCallEvent,
  getSafeCallSession,
  isSocketConnected = null,
  isCalleePushReachable = null,
  disconnectGraceMs = null,
  setTimeoutFn = (...args) => globalThis.setTimeout(...args),
  clearTimeoutFn = (...args) => globalThis.clearTimeout(...args),
} = {}) {
  const graceTimers = new Map(); // `${callId}:${role}` -> { timer, userId }
  const callerSocketByCallId = new Map(); // callId -> { socketId, callerId, callerDeviceId, tabId }
  const signalingProgressByCallId = new Map(); // callId -> { offerFromUserId, answerFromUserId }
  let destroyed = false;

  function recordSdpSignal(callId, type, fromUserId = "") {
    if (destroyed || !callId || !fromUserId) return;
    const key = String(callId);
    const sender = String(fromUserId);
    const entry = signalingProgressByCallId.get(key) || {
      offerFromUserId: null,
      answerFromUserId: null,
    };
    if (type === "offer") entry.offerFromUserId = sender;
    if (type === "answer") entry.answerFromUserId = sender;
    signalingProgressByCallId.set(key, entry);
  }

  function hasVerifiedSignaling(callId) {
    if (!callId) return false;
    const entry = signalingProgressByCallId.get(String(callId));
    return Boolean(
      entry?.offerFromUserId &&
        entry?.answerFromUserId &&
        entry.offerFromUserId !== entry.answerFromUserId
    );
  }

  function clearCallRuntime(callId) {
    if (!callId) return;
    const key = String(callId);
    signalingProgressByCallId.delete(key);
    callerSocketByCallId.delete(key);
    clearGraceTimer(key, "caller");
    clearGraceTimer(key, "callee");
  }

  function clearGraceTimer(callId, role) {
    const timerKey = `${String(callId)}:${role}`;
    const existing = graceTimers.get(timerKey);
    if (existing !== undefined) {
      clearTimeoutFn(existing.timer);
      graceTimers.delete(timerKey);
    }
  }

  function registerOutgoingCallerSocket({ callId, socketId, callerId, callerDeviceId = "", tabId = "", recoveryKey = "", socket = null }) {
    if (destroyed || !callId || !socketId || !callerId) return;
    const key = String(callId);
    callerSocketByCallId.set(key, {
      recoveryKey, socket,
      socketId: String(socketId),
      callerId: String(callerId),
      callerDeviceId: String(callerDeviceId || ""),
      tabId: typeof tabId === "string" ? tabId.trim() : "",
    });
    clearGraceTimer(key, "caller");
  }

  function markCallerReconciled({
    socketId,
    callerId,
    callerDeviceId = "",
    activeOutgoingCallId = null,
    tabId = "",
    recoveryKey = "",
    socket = null,
  }) {
    if (destroyed) return;
    const userStr = callerId ? String(callerId) : "";
    const devStr = String(callerDeviceId || "");
    const cleanTabId = typeof tabId === "string" ? tabId.trim() : "";

    for (const [callId, meta] of Array.from(callerSocketByCallId.entries())) {
      if (meta.callerId !== userStr) continue;
      if (activeOutgoingCallId && String(activeOutgoingCallId) === callId) {
        if (meta.recoveryKey && (recoveryKey !== meta.recoveryKey || devStr !== meta.callerDeviceId ||
            (meta.socketId !== socketId && isSocketConnected?.(meta.socketId)))) continue;
        meta.socket = socket;
        meta.socketId = String(socketId);
        if (devStr && !devStr.startsWith("web_default:")) {
          meta.callerDeviceId = devStr;
        }
        if (cleanTabId) meta.tabId = cleanTabId;
        clearGraceTimer(callId, "caller");
      } else if (!activeOutgoingCallId && meta.socketId !== String(socketId)) {
        const matchesSameTab = Boolean(meta.tabId && cleanTabId && meta.tabId === cleanTabId);
        const matchesDeadSameDevice =
          !meta.tabId &&
          !cleanTabId &&
          Boolean(devStr) &&
          !devStr.startsWith("web_default:") &&
          meta.callerDeviceId === devStr &&
          (typeof isSocketConnected === "function" ? !isSocketConnected(meta.socketId) : true);
        if (matchesSameTab || matchesDeadSameDevice) {
          // Exact same caller tab (or confirmed-disconnected non-default device) reconnected after reload
          void executeCallerAbandon(callId, meta.callerId, "caller_reloaded").catch(() => {});
        }
      }
    }
  }

  function markCalleeConnected(userId) {
    if (!userId) return;
    const userStr = String(userId);
    for (const [timerKey, entry] of Array.from(graceTimers.entries())) {
      if (timerKey.endsWith(":callee") && entry.userId === userStr) {
        clearGraceTimer(timerKey.slice(0, -":callee".length), "callee");
      }
    }
  }

  async function executeCallerAbandon(callId, callerId, reason = "caller_disconnected") {
    clearGraceTimer(callId, "caller");
    const res = await abandonRingingSessionByDisconnect({
      callId,
      role: "caller",
      actorUserId: callerId,
      reason,
    });
    if (res?.ok && !res.idempotent && res.session) {
      const safeCall = getSafeCallSession(res.session);
      clearCallRuntime(safeCall.id);
      emitTerminalCallEvent?.("call:cancelled", {
        call: safeCall,
        status: "cancelled",
        reason: safeCall.endReason || reason,
      });
    }
  }

  async function executeCalleeAbandon(callId, calleeId, reason = "callee_disconnected") {
    clearGraceTimer(callId, "callee");
    const presence = presenceRegistry?.getUserPresence?.(String(calleeId));
    if (presence && ["online", "away", "in_call"].includes(presence.status)) {
      return;
    }
    if (destroyed) return;
    if (typeof isCalleePushReachable === "function") {
      try {
        const pushReachable = await isCalleePushReachable(String(calleeId));
        if (destroyed) return;
        const latestPresence = presenceRegistry?.getUserPresence?.(String(calleeId));
        if (
          pushReachable ||
          (latestPresence && ["online", "away", "in_call"].includes(latestPresence.status))
        ) {
          // Keep push-delivered ringing session alive until callee accepts or expiresAt sweep triggers
          return;
        }
      } catch {
        // An unknown route cannot invalidate a previously delivered invitation.
        return;
      }
    }
    const res = await abandonRingingSessionByDisconnect({
      callId,
      role: "callee",
      actorUserId: calleeId,
      reason,
    });
    if (res?.ok && !res.idempotent && res.session) {
      const safeCall = getSafeCallSession(res.session);
      clearCallRuntime(safeCall.id);
      emitTerminalCallEvent?.("call:ended", {
        call: safeCall,
        status: "missed",
        reason: safeCall.endReason || reason,
      });
    }
  }

  async function handleSocketDisconnected({ userId, socketId, deviceId = "" }) {
    if (destroyed || !userId || !socketId) return;
    const userStr = String(userId);
    const graceMs = resolveDisconnectRingGraceMs(disconnectGraceMs);

    let ringingCalls = [];
    try {
      ringingCalls = await findRingingSessionsForUser(userStr);
    } catch {
      return;
    }
    if (destroyed) return;

    for (const session of ringingCalls || []) {
      const callId = session?._id ? String(session._id) : "";
      if (!callId) continue;

      if (
        session.callerType !== "ai" &&
        session.callerId &&
        String(session.callerId) === userStr
      ) {
        const tracked = callerSocketByCallId.get(callId);
        const matchesTrackedSocket = tracked ? tracked.socketId === String(socketId) : true;
        const matchesCallerDevice =
          !session.callerDeviceId || !deviceId || session.callerDeviceId === deviceId;

        if (matchesTrackedSocket && matchesCallerDevice) {
          clearGraceTimer(callId, "caller");
          const timer = setTimeoutFn(() => {
            graceTimers.delete(`${callId}:caller`);
            const latestTracked = callerSocketByCallId.get(callId);
            // If the exact caller socket was refreshed/replaced by a reconciled socket, skip
            if (latestTracked && latestTracked.socketId !== String(socketId)) {
              return;
            }
            const callerPresence = presenceRegistry?.getUserPresence?.(userStr);
            const sameDeviceStillConnected =
              callerPresence?.status === "online" &&
              session.callerDeviceId &&
              callerPresence.devices?.some((d) => d.deviceId === session.callerDeviceId);
            if (sameDeviceStillConnected && !latestTracked) {
              return;
            }
            void executeCallerAbandon(callId, userStr, "caller_disconnected").catch(() => {});
          }, graceMs);
          if (typeof timer.unref === "function") timer.unref();
          graceTimers.set(`${callId}:caller`, { timer, userId: userStr });
        }
      }

      if (session.calleeId && String(session.calleeId) === userStr) {
        const calleePresence = presenceRegistry?.getUserPresence?.(userStr);
        if (
          calleePresence &&
          ["online", "away", "in_call"].includes(calleePresence.status)
        ) {
          continue;
        }
        if (typeof isCalleePushReachable === "function") {
          try {
            const pushOk = await isCalleePushReachable(userStr);
            if (destroyed) return;
            if (pushOk) {
              continue;
            }
          } catch {
            if (destroyed) return;
            continue;
          }
        }
        clearGraceTimer(callId, "callee");
        const timer = setTimeoutFn(() => {
          graceTimers.delete(`${callId}:callee`);
          void executeCalleeAbandon(callId, userStr, "callee_disconnected").catch(() => {});
        }, graceMs);
        if (typeof timer.unref === "function") timer.unref();
        graceTimers.set(`${callId}:callee`, { timer, userId: userStr });
      }
    }
  }

  function destroy() {
    destroyed = true;
    for (const entry of graceTimers.values()) {
      clearTimeoutFn(entry.timer);
    }
    graceTimers.clear();
    callerSocketByCallId.clear();
    signalingProgressByCallId.clear();
  }

  return {
    recordSdpSignal,
    hasVerifiedSignaling,
    clearCallRuntime,
    clearGraceTimer,
    getOutgoingEndpoint: id => callerSocketByCallId.get(String(id)),
    registerOutgoingCallerSocket,
    markCallerReconciled,
    markCalleeConnected,
    handleSocketDisconnected,
    destroy,
  };
}

module.exports = {
  DEFAULT_DISCONNECT_RING_GRACE_MS,
  MIN_DISCONNECT_RING_GRACE_MS,
  MAX_DISCONNECT_RING_GRACE_MS,
  resolveDisconnectRingGraceMs,
  createCallLifecycleRuntime,
};
