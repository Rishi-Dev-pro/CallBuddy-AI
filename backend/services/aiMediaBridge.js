/**
 * In-process bridge routing Socket.IO call lifecycle & WebRTC signaling events
 * between human recipients and active server-side AI media sessions.
 */
function createAiMediaBridge() {
  const sessions = new Map(); // callId -> handler object

  function registerSession(callId, handler) {
    if (!callId || !handler || typeof handler !== "object") return;
    sessions.set(String(callId), handler);
  }

  function unregisterSession(callId) {
    if (!callId) return;
    sessions.delete(String(callId));
  }

  function getSession(callId) {
    return callId ? sessions.get(String(callId)) || null : null;
  }

  function dispatchLifecycle(callId, hookName, payload) {
    const handler = getSession(callId);
    if (!handler || typeof handler[hookName] !== "function") {
      return false;
    }
    Promise.resolve(handler[hookName](payload)).catch((err) => {
      console.error(`AI media bridge ${hookName} error for call ${callId}:`, err?.message || err);
    });
    return true;
  }

  function dispatchSignal(callId, signalPayload) {
    const handler = getSession(callId);
    if (!handler || typeof handler.onSignal !== "function") {
      return false;
    }
    Promise.resolve(handler.onSignal(signalPayload)).catch((err) => {
      console.error(`AI media bridge onSignal error for call ${callId}:`, err?.message || err);
    });
    return true;
  }

  function clear() {
    sessions.clear();
  }

  return {
    registerSession,
    unregisterSession,
    getSession,
    hasSession: (callId) => Boolean(getSession(callId)),
    notifyAccepted: (payload) => dispatchLifecycle(payload?.call?.id, "onAccepted", payload),
    notifyRejected: (payload) => dispatchLifecycle(payload?.call?.id, "onRejected", payload),
    notifyCancelled: (payload) => dispatchLifecycle(payload?.call?.id, "onCancelled", payload),
    notifyEnded: (payload) => dispatchLifecycle(payload?.call?.id, "onEnded", payload),
    dispatchSignal,
    clear,
    size: () => sessions.size,
  };
}

module.exports = {
  createAiMediaBridge,
};
