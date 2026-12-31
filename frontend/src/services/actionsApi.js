import { API_URL } from "../config/api.js";

export const ACTION_STATUS_META = Object.freeze({
  requested: { label: "REQUESTED", tone: "pending" },
  validated: { label: "VALIDATED", tone: "pending" },
  awaiting_confirmation: { label: "AWAITING CONFIRMATION", tone: "awaiting" },
  confirmed: { label: "CONFIRMED · PREPARING", tone: "executing" },
  executing: { label: "EXECUTING ACTION", tone: "executing" },
  succeeded: { label: "COMPLETED", tone: "succeeded" },
  failed: { label: "FAILED", tone: "failed" },
  cancelled: { label: "CANCELLED", tone: "muted" },
  expired: { label: "EXPIRED", tone: "warn" },
  rejected: { label: "REJECTED", tone: "failed" },
  timed_out: { label: "TIMED OUT", tone: "failed" },
});

export function isActionExpiredClient(action, nowMs = Date.now()) {
  if (!action) return false;
  if (action.state === "expired") return true;
  if (action.state !== "awaiting_confirmation") return false;
  if (!action.expiresAt) return false;
  const expMs = new Date(action.expiresAt).getTime();
  return Number.isFinite(expMs) && expMs <= nowMs;
}

export function getEffectiveActionState(action, nowMs = Date.now()) {
  if (!action || !action.state) return "requested";
  if (isActionExpiredClient(action, nowMs)) return "expired";
  return action.state;
}

export function getActionStatusMeta(action, nowMs = Date.now()) {
  const effectiveState = getEffectiveActionState(action, nowMs);
  const base = ACTION_STATUS_META[effectiveState] || {
    label: String(effectiveState || "UNKNOWN").toUpperCase(),
    tone: "muted",
  };
  return {
    ...base,
    state: effectiveState,
    isPending: effectiveState === "awaiting_confirmation",
    isExecuting: effectiveState === "confirmed" || effectiveState === "executing",
    isExpired: effectiveState === "expired",
    isTerminal: ["succeeded", "failed", "cancelled", "expired", "rejected", "timed_out"].includes(
      effectiveState
    ),
  };
}

export function formatActionCountdown(expiresAt, nowMs = Date.now()) {
  if (!expiresAt) return "";
  const expMs = new Date(expiresAt).getTime();
  if (!Number.isFinite(expMs)) return "";
  const remainingSec = Math.max(0, Math.floor((expMs - nowMs) / 1000));
  if (remainingSec <= 0) return "Expired";
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return mins > 0 ? `${mins}m ${String(secs).padStart(2, "0")}s left` : `${secs}s left`;
}

const TERMINAL_STATES_SET = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "expired",
  "rejected",
  "timed_out",
]);

export function mergeActionsById(existingList = [], incomingList = [], { order = "asc" } = {}) {
  const byId = new Map();
  for (const item of Array.isArray(existingList) ? existingList : []) {
    if (item && typeof item.actionId === "string" && item.actionId) {
      byId.set(item.actionId, item);
    }
  }
  for (const item of Array.isArray(incomingList) ? incomingList : []) {
    if (item && typeof item.actionId === "string" && item.actionId) {
      const prev = byId.get(item.actionId);
      if (prev && TERMINAL_STATES_SET.has(prev.state) && !TERMINAL_STATES_SET.has(item.state)) {
        continue;
      }
      byId.set(item.actionId, item);
    }
  }
  const merged = [...byId.values()];
  merged.sort((a, b) => {
    const tA = new Date(a.createdAt || 0).getTime() || 0;
    const tB = new Date(b.createdAt || 0).getTime() || 0;
    return order === "desc" ? tB - tA : tA - tB;
  });
  return merged;
}

export function shouldMergeSessionAction(action, activeSessionId) {
  if (!action || typeof action.actionId !== "string" || !activeSessionId) return false;
  return String(action.conversationId || "") === String(activeSessionId);
}

export function getRenderableTranscriptActions(messages = [], actionByIdMap = new Map()) {
  const seenActionIds = new Set();
  const perMessageActions = new Map();
  for (const msg of Array.isArray(messages) ? messages : []) {
    const matched = [];
    for (const aid of msg?.actionIds || []) {
      if (!aid || seenActionIds.has(aid)) continue;
      const act = actionByIdMap.get(aid);
      if (act) {
        seenActionIds.add(aid);
        matched.push(act);
      }
    }
    if (msg?.id) perMessageActions.set(msg.id, matched);
  }
  return { perMessageActions, seenActionIds };
}

export function createClientActionRequestId(prefix = "conf") {
  const rand =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 16)
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}`.slice(0, 64);
}

async function parseJsonSafe(res) {
  try {
    return await res.json();
  } catch {
    return {};
  }
}

export async function fetchUserActionsRequest({
  token,
  conversationId = "",
  state = "",
  page = 1,
  limit = 20,
  baseUrl = API_URL,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!token) {
    const err = new Error("Authentication required.");
    err.code = "UNAUTHENTICATED";
    err.status = 401;
    throw err;
  }
  const params = new URLSearchParams();
  if (conversationId) params.set("conversationId", conversationId);
  if (state) params.set("state", state);
  params.set("page", String(page));
  params.set("limit", String(limit));

  const res = await fetchImpl(`${baseUrl}/api/actions?${params.toString()}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  const data = await parseJsonSafe(res);
  if (!res.ok) {
    const err = new Error(data.error || "Could not load action requests.");
    err.code = data.code || "ACTION_LOAD_FAILED";
    err.status = res.status;
    throw err;
  }
  return data;
}

export async function getActionStatusRequest({
  token,
  actionId,
  baseUrl = API_URL,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!token || !actionId) {
    const err = new Error("Valid authentication and actionId are required.");
    err.code = "INVALID_REQUEST";
    err.status = 400;
    throw err;
  }

  const res = await fetchImpl(`${baseUrl}/api/actions/${encodeURIComponent(actionId)}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  const data = await parseJsonSafe(res);
  if (!res.ok) {
    const err = new Error(data.error || "Could not load action status.");
    err.code = data.code || "ACTION_LOAD_FAILED";
    err.status = res.status;
    throw err;
  }
  return data;
}

export async function confirmActionRequest({
  token,
  actionId,
  clientRequestId = createClientActionRequestId("confirm"),
  baseUrl = API_URL,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!token || !actionId) {
    const err = new Error("Valid authentication and actionId are required.");
    err.code = "INVALID_REQUEST";
    err.status = 400;
    throw err;
  }

  const res = await fetchImpl(`${baseUrl}/api/actions/${encodeURIComponent(actionId)}/confirm`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-Idempotency-Key": clientRequestId,
    },
    body: JSON.stringify({ clientRequestId }),
  });
  const data = await parseJsonSafe(res);
  if (!res.ok) {
    const err = new Error(data.error || "Action confirmation failed.");
    err.code = data.code || "ACTION_CONFIRM_FAILED";
    err.status = res.status;
    err.action = data.action || null;
    err.outcomeMessage = data.outcomeMessage || null;
    err.session = data.session || null;
    throw err;
  }
  return data;
}

export async function cancelActionRequest({
  token,
  actionId,
  reason = "Cancelled by user.",
  baseUrl = API_URL,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!token || !actionId) {
    const err = new Error("Valid authentication and actionId are required.");
    err.code = "INVALID_REQUEST";
    err.status = 400;
    throw err;
  }

  const res = await fetchImpl(`${baseUrl}/api/actions/${encodeURIComponent(actionId)}/cancel`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ reason }),
  });
  const data = await parseJsonSafe(res);
  if (!res.ok) {
    const err = new Error(data.error || "Could not cancel action.");
    err.code = data.code || "ACTION_CANCEL_FAILED";
    err.status = res.status;
    err.action = data.action || null;
    throw err;
  }
  return data;
}
