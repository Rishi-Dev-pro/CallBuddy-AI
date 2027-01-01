export const CALL_STATES = Object.freeze({
  IDLE: "idle",
  OUTGOING: "outgoing",
  INCOMING: "incoming",
  CONNECTING: "connecting",
  CONNECTED: "connected",
  ENDING: "ending",
  ENDED: "ended",
  ERROR: "error",
});

export const TERMINAL_STATUS_TO_MESSAGE = Object.freeze({
  rejected: "Call was declined.",
  cancelled: "Call invitation was cancelled.",
  missed: "No answer. The call invitation timed out.",
  ended: "Call ended.",
});

export const CALL_ERROR_MESSAGES = Object.freeze({
  USER_OFFLINE: "This CallBuddy user is currently offline.",
  INVALID_TARGET: "Please select a valid CallBuddy user to call.",
  SELF_CALL: "You cannot call your own CallBuddy account.",
  RATE_LIMITED: "Too many call requests right now. Please wait a moment.",
  DUPLICATE_INVITATION: "A call invitation for this user is already active.",
  CALL_NOT_FOUND: "This call session could not be found or has expired.",
  NOT_CALL_PARTICIPANT: "You are not a participant in this call.",
  INVALID_CALL_STATE: "This call could not complete that action in its current state.",
  CALL_EXPIRED: "The call invitation expired with no answer.",
  NOT_ACTIVE_ENDPOINT: "Another logged-in device owns the active audio endpoint for this call.",
  GUEST_NOT_ALLOWED: "Guest sessions cannot place or answer direct calls.",
  UNAUTHENTICATED: "Your session is not authenticated. Please log in again.",
  MIC_PERMISSION_DENIED: "Microphone permission was denied. Allow mic access in browser settings to join the call.",
  MIC_NOT_FOUND: "No microphone device was detected on this device.",
  MIC_ERROR: "Could not access your microphone.",
  ICE_CONFIG_ERROR: "Could not load WebRTC server configuration.",
  PEER_CONNECTION_FAILED: "Could not establish an audio connection. Please try again.",
  PEER_DISCONNECTED: "Audio connection was interrupted and could not recover.",
  SOCKET_DISCONNECTED: "Realtime connection was lost.",
});

export function normalizeTagSearchInput(rawQuery) {
  if (typeof rawQuery !== "string") return "";
  let value = rawQuery.trim().toLowerCase();
  while (value.startsWith("@")) {
    value = value.slice(1);
  }
  return value.trim();
}

export function validateClientSearchQuery(rawQuery) {
  const trimmed = typeof rawQuery === "string" ? rawQuery.trim() : "";
  if (!trimmed || trimmed === "@") {
    return { ready: false, normalized: "", hint: "" };
  }

  const normalized = normalizeTagSearchInput(trimmed);
  if (normalized.length < 2) {
    return {
      ready: false,
      normalized,
      hint: "Enter at least 2 characters to search by @tag.",
    };
  }

  if (normalized.length > 24) {
    return {
      ready: false,
      normalized,
      hint: "CallBuddy tags are 24 characters or fewer.",
    };
  }

  if (!/^[a-z0-9_]+$/.test(normalized) || /^_+$/.test(normalized)) {
    return {
      ready: false,
      normalized,
      hint: "Use only letters, numbers, and underscores in @tag search.",
    };
  }

  return { ready: true, normalized, hint: "" };
}

export function formatCallDuration(totalSeconds) {
  const safeSeconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const seconds = safeSeconds % 60;
  const pad = (n) => String(n).padStart(2, "0");
  if (hours > 0) {
    return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${pad(minutes)}:${pad(seconds)}`;
}

export function translateCallError(code, fallbackMessage = "") {
  if (code && CALL_ERROR_MESSAGES[code]) {
    return CALL_ERROR_MESSAGES[code];
  }
  if (typeof fallbackMessage === "string" && fallbackMessage.trim() && fallbackMessage.length < 180) {
    return fallbackMessage.trim();
  }
  return "Call action could not be completed. Please try again.";
}

export const VALID_PRESENCE_STATUSES = Object.freeze([
  "online",
  "away",
  "in_call",
  "reconnecting",
  "offline",
]);

export function getAvailabilityStatus(presenceByUserId, userId) {
  if (!userId || !presenceByUserId) return "unknown";
  const entry = presenceByUserId[String(userId)];
  if (typeof entry === "string" && VALID_PRESENCE_STATUSES.includes(entry)) {
    return entry;
  }
  return "unknown";
}

export function generateClientRequestId() {
  if (globalThis.crypto?.randomUUID) {
    return `web_${globalThis.crypto.randomUUID()}`;
  }
  return `web_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function getOrCreateWebDeviceId(userId, storage) {
  if (!userId) return null;
  const key = `callbuddy_device_id_${String(userId)}`;
  try {
    const existing = storage?.getItem?.(key);
    if (existing && /^[a-zA-Z0-9._:-]{6,128}$/.test(existing) && !existing.startsWith("web_default:")) {
      return existing;
    }
    const suffix = globalThis.crypto?.randomUUID
      ? globalThis.crypto.randomUUID().replace(/-/g, "")
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    const nextId = `web_${suffix}`.slice(0, 64);
    storage?.setItem?.(key, nextId);
    return nextId;
  } catch {
    return null;
  }
}

export function getRemoteParticipantFromCall(call, currentUserId) {
  if (!call) return null;
  if (call.callerType === "ai") {
    return {
      id: null,
      tag: call.caller?.tag || "callbuddy",
      displayTag: call.caller?.displayTag || "@callbuddy",
      name: call.caller?.name || "CallBuddy AI",
      type: "ai",
      onBehalfOf: call.onBehalfOf || null,
    };
  }
  const me = String(currentUserId || "");
  if (call.callerId && String(call.callerId) === me) {
    return call.callee || { id: call.calleeId, name: null, displayTag: null };
  }
  if (call.calleeId && String(call.calleeId) === me) {
    return call.caller || { id: call.callerId, name: null, displayTag: null };
  }
  return call.callee || call.caller || null;
}

export function getAiStateLabel(aiCallState) {
  if (aiCallState === "speaking") return "AI SPEAKING";
  if (aiCallState === "thinking") return "AI THINKING...";
  if (aiCallState === "listening") return "AI LISTENING";
  if (aiCallState === "ended") return "AI ENDED";
  return "";
}
