import { API_URL } from "../config/api.js";

export const CALL_HISTORY_DEFAULT_LIMIT = 20;
export const CALL_HISTORY_MAX_LIMIT = 50;

export const CALL_TYPE_FILTERS = Object.freeze(["all", "human", "ai"]);
export const CALL_DIRECTION_FILTERS = Object.freeze(["all", "incoming", "outgoing"]);

export const CALL_STATUS_META = Object.freeze({
  ringing: { label: "RINGING", tone: "active" },
  accepted: { label: "IN CALL / ACCEPTED", tone: "active" },
  rejected: { label: "DECLINED", tone: "warn" },
  cancelled: { label: "CANCELLED", tone: "muted" },
  missed: { label: "MISSED", tone: "warn" },
  ended: { label: "ENDED", tone: "done" },
});

export const TRANSCRIPT_DELIVERY_META = Object.freeze({
  received: {
    label: "USER SPEECH",
    shouldRenderAsDelivered: true,
    isPartial: false,
    tone: "user",
  },
  played: {
    label: "PLAYED",
    shouldRenderAsDelivered: true,
    isPartial: false,
    tone: "played",
  },
  playback_submitted: {
    label: "SUBMITTED · UNCONFIRMED",
    shouldRenderAsDelivered: true,
    isPartial: false,
    tone: "submitted",
  },
  playback_interrupted: {
    label: "INTERRUPTED",
    shouldRenderAsDelivered: true,
    isPartial: true,
    tone: "warn",
  },
  failed: {
    label: "DELIVERY FAILED",
    shouldRenderAsDelivered: true,
    isPartial: true,
    tone: "error",
  },
  cancelled_before_playback: {
    label: "CANCELLED BEFORE PLAYBACK",
    shouldRenderAsDelivered: false,
    isPartial: false,
    tone: "muted",
  },
});

export function clampHistoryLimit(limit = CALL_HISTORY_DEFAULT_LIMIT) {
  const num = Number(limit);
  if (!Number.isFinite(num) || num < 1) return CALL_HISTORY_DEFAULT_LIMIT;
  return Math.max(1, Math.min(Math.floor(num), CALL_HISTORY_MAX_LIMIT));
}

export function normalizeCallerTypeFilter(value = "all") {
  const clean = String(value || "all").trim().toLowerCase();
  return CALL_TYPE_FILTERS.includes(clean) ? clean : "all";
}

export function normalizeDirectionFilter(value = "all") {
  const clean = String(value || "all").trim().toLowerCase();
  return CALL_DIRECTION_FILTERS.includes(clean) ? clean : "all";
}

export function getCallDirection(call) {
  const role = String(call?.viewerRole || "").toLowerCase();
  if (role === "caller" || role === "sponsor") return "outgoing";
  if (role === "callee" || role === "recipient") return "incoming";
  return "unknown";
}

export function matchesDirectionFilter(call, direction = "all") {
  const normalized = normalizeDirectionFilter(direction);
  if (normalized === "all") return true;
  return getCallDirection(call) === normalized;
}

/**
 * Returns formatted duration ONLY when server-verified non-negative integer seconds exist.
 * Never fabricates duration from ringing or acceptance timestamps.
 */
export function formatReliableDuration(durationSeconds) {
  if (!Number.isInteger(durationSeconds) || durationSeconds < 0) {
    return null;
  }
  const mins = Math.floor(durationSeconds / 60);
  const secs = durationSeconds % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hrs}h ${String(remMins).padStart(2, "0")}m ${String(secs).padStart(2, "0")}s`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function getInitials(name, fallback = "CB") {
  const clean = String(name || "").trim();
  if (!clean) return fallback;
  const parts = clean.split(/\s+/).filter(Boolean);
  return parts
    .map((part) => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase() || fallback;
}

export function getCallStatusMeta(status) {
  const clean = String(status || "").toLowerCase();
  return (
    CALL_STATUS_META[clean] || {
      label: clean ? clean.toUpperCase() : "UNKNOWN",
      tone: "muted",
    }
  );
}

export function getCallDisplayInfo(call) {
  if (!call || typeof call !== "object") {
    return {
      id: "",
      isAi: false,
      direction: "unknown",
      directionLabel: "CALL",
      title: "CallBuddy Call",
      subtitleTag: "",
      secondaryContext: "",
      initials: "CB",
      statusMeta: getCallStatusMeta(""),
      durationText: null,
      connected: false,
      hasLinkedSchedule: false,
      viewerRole: null,
    };
  }

  const isAi = call.callerType === "ai";
  const direction = getCallDirection(call);
  const directionLabel =
    direction === "incoming" ? "INCOMING" : direction === "outgoing" ? "OUTGOING" : "CALL";
  const statusMeta = getCallStatusMeta(call.status);
  const durationText = formatReliableDuration(call.durationSeconds);

  if (isAi) {
    const aiName = call.aiAgent?.displayName || call.caller?.name || "CallBuddy AI";
    const aiTag = call.caller?.displayTag || "@callbuddy";
    const sponsorTag = call.onBehalfOf?.displayTag || call.scheduledCall?.sender?.displayTag || "";
    const recipientTag = call.callee?.displayTag || call.scheduledCall?.recipient?.displayTag || "";
    const recipientName = call.callee?.name || recipientTag || "Recipient";
    const title =
      direction === "outgoing"
        ? `${aiName} -> ${recipientName}`
        : aiName;
    const secondaryContext =
      direction === "outgoing"
        ? recipientTag
          ? `Recipient: ${recipientTag}`
          : "Sponsored AI Call"
        : sponsorTag
          ? `Requested by ${sponsorTag}`
          : "Incoming AI Call";

    return {
      id: String(call.id || ""),
      isAi: true,
      direction,
      directionLabel,
      title,
      subtitleTag: aiTag,
      secondaryContext,
      initials: "AI",
      statusMeta,
      durationText,
      connected: Boolean(call.connectedAt),
      hasLinkedSchedule: Boolean(call.scheduledAiCallId || call.scheduledCall?.id),
      viewerRole: call.viewerRole || null,
    };
  }

  const counterparty = direction === "outgoing" ? call.callee : call.caller;
  const counterpartyTag = counterparty?.displayTag || (counterparty?.tag ? `@${counterparty.tag}` : "");
  const counterpartyName = counterparty?.name || counterpartyTag || "CallBuddy User";

  return {
    id: String(call.id || ""),
    isAi: false,
    direction,
    directionLabel,
    title: counterpartyName,
    subtitleTag: counterpartyTag,
    secondaryContext:
      direction === "outgoing" ? "Outgoing Direct Audio" : "Incoming Direct Audio",
    initials: getInitials(counterpartyName, "CB"),
    statusMeta,
    durationText,
    connected: Boolean(call.connectedAt),
    hasLinkedSchedule: false,
    viewerRole: call.viewerRole || null,
  };
}

/**
 * Merges cursor pages while preserving server order and deduplicating by canonical CallSession id.
 */
export function mergeCallHistoryPages(existingCalls = [], incomingCalls = []) {
  const seenIds = new Set();
  const merged = [];

  for (const item of [...(Array.isArray(existingCalls) ? existingCalls : []), ...(Array.isArray(incomingCalls) ? incomingCalls : [])]) {
    if (!item || typeof item.id !== "string" || !item.id) continue;
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    merged.push(item);
  }

  return merged;
}

export function getTranscriptTurnMeta(turn) {
  const rawStatus = String(turn?.deliveryStatus || "").toLowerCase();
  const base = TRANSCRIPT_DELIVERY_META[rawStatus] || {
    label: rawStatus ? rawStatus.toUpperCase() : "UNKNOWN",
    shouldRenderAsDelivered: false,
    isPartial: false,
    tone: "muted",
  };

  const framesSent = Number(turn?.framesSent || 0);
  const totalFrames = Number(turn?.totalFrames || 0);
  const frameProgress =
    base.isPartial && totalFrames > 0
      ? `${Math.max(0, framesSent)}/${totalFrames} frames`
      : "";

  return {
    ...base,
    deliveryStatus: rawStatus,
    frameProgress,
  };
}

export function filterDeliveredTranscriptTurns(turns = []) {
  if (!Array.isArray(turns)) return [];
  return turns.filter((turn) => {
    if (!turn || typeof turn !== "object") return false;
    const meta = getTranscriptTurnMeta(turn);
    return meta.shouldRenderAsDelivered;
  });
}

export function isTranscriptExpiredClient(transcript, nowMs = Date.now()) {
  if (!transcript || !transcript.expiresAt) return true;
  const expiresMs = new Date(transcript.expiresAt).getTime();
  if (!Number.isFinite(expiresMs)) return true;
  return expiresMs <= nowMs;
}

export function sanitizeHistoryError(error, fallback = "Request failed.") {
  const status = Number(error?.status || error?.response?.status || 0);
  const code = String(error?.code || error?.payload?.code || "").trim();
  const isAbort = error?.name === "AbortError" || code === "ABORT_ERR";
  const isAuthExpired = status === 401;
  const isForbidden = status === 403;
  const isNotFound = status === 404;
  const isRateLimited = status === 429;

  let message = fallback;
  if (isAuthExpired) {
    message = "Your session expired. Please log in again.";
  } else if (isRateLimited) {
    message = "Too many requests. Please wait a moment and try again.";
  } else if (isNotFound) {
    message = "Requested record was not found or is unavailable.";
  } else if (isForbidden) {
    message = "You do not have permission to access this resource.";
  } else if (typeof error?.message === "string" && error.message.trim() && error.message.length < 220) {
    message = error.message.trim();
  }

  return {
    status,
    code,
    isAbort,
    isAuthExpired,
    isForbidden,
    isNotFound,
    isRateLimited,
    message,
  };
}

async function fetchJsonWithAuth({
  path,
  method = "GET",
  token,
  signal,
  noStore = false,
  baseUrl = API_URL,
  fetchImpl = globalThis.fetch,
}) {
  if (!token) {
    const err = new Error("Authentication required.");
    err.status = 401;
    err.code = "UNAUTHENTICATED";
    throw err;
  }

  const response = await fetchImpl(`${baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
    },
    ...(noStore ? { cache: "no-store" } : {}),
    ...(signal ? { signal } : {}),
  });

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const err = new Error(
      typeof data?.error === "string" && data.error.trim()
        ? data.error.trim()
        : `Request failed (${response.status}).`
    );
    err.status = response.status;
    err.code = typeof data?.code === "string" ? data.code : "";
    err.payload = data;
    throw err;
  }

  return data;
}

export async function fetchCallHistoryRequest({
  token,
  limit = CALL_HISTORY_DEFAULT_LIMIT,
  cursor = null,
  callerType = "all",
  status = "",
  signal,
  baseUrl = API_URL,
  fetchImpl = globalThis.fetch,
} = {}) {
  const safeLimit = clampHistoryLimit(limit);
  const safeCallerType = normalizeCallerTypeFilter(callerType);
  const params = new URLSearchParams({
    limit: String(safeLimit),
    callerType: safeCallerType,
  });

  if (cursor) {
    params.set("cursor", String(cursor));
  }
  if (status) {
    params.set("status", String(status).trim().toLowerCase());
  }

  return fetchJsonWithAuth({
    path: `/api/calls/history?${params.toString()}`,
    method: "GET",
    token,
    signal,
    noStore: true,
    baseUrl,
    fetchImpl,
  });
}

export async function fetchCallDetailRequest({
  token,
  callId,
  signal,
  baseUrl = API_URL,
  fetchImpl = globalThis.fetch,
} = {}) {
  return fetchJsonWithAuth({
    path: `/api/calls/${encodeURIComponent(String(callId || "").trim())}`,
    method: "GET",
    token,
    signal,
    noStore: true,
    baseUrl,
    fetchImpl,
  });
}

export async function fetchAiCallTranscriptRequest({
  token,
  callId,
  signal,
  baseUrl = API_URL,
  fetchImpl = globalThis.fetch,
} = {}) {
  return fetchJsonWithAuth({
    path: `/api/ai-calls/${encodeURIComponent(String(callId || "").trim())}/transcript`,
    method: "GET",
    token,
    signal,
    noStore: true,
    baseUrl,
    fetchImpl,
  });
}

export async function deleteAiCallTranscriptRequest({
  token,
  callId,
  signal,
  baseUrl = API_URL,
  fetchImpl = globalThis.fetch,
} = {}) {
  return fetchJsonWithAuth({
    path: `/api/ai-calls/${encodeURIComponent(String(callId || "").trim())}/transcript`,
    method: "DELETE",
    token,
    signal,
    noStore: true,
    baseUrl,
    fetchImpl,
  });
}
