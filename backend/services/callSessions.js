const mongoose = require("mongoose");
const User = require("../models/User");
const CallSession = require("../models/CallSession");
const ScheduledAiCall = require("../models/ScheduledAiCall");
const { getSafeScheduledAiCall, RECIPIENT_VISIBLE_STATUSES } = require("./aiCallScheduler");
const { hasDangerousKeys } = require("./aiCallLocks");
const { formatPublicTag, isDuplicateKeyError } = require("./identity");

const DEFAULT_CALL_INVITE_TIMEOUT_MS = 30_000;
const MIN_CALL_INVITE_TIMEOUT_MS = 5_000;
const MAX_CALL_INVITE_TIMEOUT_MS = 120_000;
const CALL_HISTORY_DEFAULT_LIMIT = 20;
const CALL_HISTORY_MAX_LIMIT = 50;
const CALL_HISTORY_CURSOR_MAX_LENGTH = 256;
const DEFAULT_ACCEPTED_CALL_LEASE_MS = 60_000;
const MIN_ACCEPTED_CALL_LEASE_MS = 5_000;
const MAX_ACCEPTED_CALL_LEASE_MS = 300_000;
const VALID_HISTORY_CALLER_TYPES = new Set(["all", "human", "ai"]);
const VALID_HISTORY_STATUSES = new Set([
  "ringing",
  "accepted",
  "rejected",
  "cancelled",
  "missed",
  "ended",
]);
const ALLOWED_HISTORY_QUERY_KEYS = new Set([
  "limit",
  "cursor",
  "before",
  "beforeId",
  "callerType",
  "type",
  "status",
]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_REGEX = /[\u0000-\u001F\u007F]/;

function getCallInviteTimeoutMs() {
  const parsed = Number(process.env.CALL_INVITE_TIMEOUT_MS);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_CALL_INVITE_TIMEOUT_MS;
  }
  return Math.max(
    MIN_CALL_INVITE_TIMEOUT_MS,
    Math.min(parsed, MAX_CALL_INVITE_TIMEOUT_MS)
  );
}

function getSafeCallSession(session) {
  const callerType = session.callerType === "ai" ? "ai" : "human";
  const callerId = callerType === "ai" ? null : (session.callerId ? session.callerId.toString() : null);
  const calleeId = session.calleeId ? session.calleeId.toString() : null;
  const callerTag = callerType === "ai" ? "callbuddy" : (session.metadata?.callerTag || null);
  const calleeTag = session.metadata?.calleeTag || null;
  const sponsoredByTag = session.metadata?.sponsoredByTag || null;

  return {
    id: session._id.toString(),
    callerType,
    callerId,
    calleeId,
    caller: {
      id: callerId,
      tag: callerTag,
      displayTag: callerTag ? formatPublicTag(callerTag) : null,
      name:
        callerType === "ai"
          ? session.aiAgent?.displayName || "CallBuddy AI"
          : session.metadata?.callerName || null,
      type: callerType,
    },
    callee: {
      id: calleeId,
      tag: calleeTag,
      displayTag: calleeTag ? formatPublicTag(calleeTag) : null,
      name: session.metadata?.calleeName || null,
    },
    onBehalfOf:
      callerType === "ai"
        ? {
            id: session.onBehalfOfUserId ? session.onBehalfOfUserId.toString() : null,
            tag: sponsoredByTag,
            displayTag: sponsoredByTag ? formatPublicTag(sponsoredByTag) : null,
            name: session.metadata?.sponsoredByName || null,
          }
        : null,
    aiAgent:
      callerType === "ai"
        ? {
            agentKey: session.aiAgent?.agentKey || "callbuddy_ai",
            displayName: session.aiAgent?.displayName || "CallBuddy AI",
            mode: session.aiAgent?.mode || "",
            voiceId: session.aiAgent?.voiceId || "default",
          }
        : null,
    scheduledAiCallId: session.scheduledAiCallId ? session.scheduledAiCallId.toString() : null,
    status: session.status,
    callType: session.callType,
    initiatedAt: session.initiatedAt ? new Date(session.initiatedAt).toISOString() : null,
    acceptedAt: session.acceptedAt ? new Date(session.acceptedAt).toISOString() : null,
    connectedAt: session.connectedAt ? new Date(session.connectedAt).toISOString() : null,
    rejectedAt: session.rejectedAt ? new Date(session.rejectedAt).toISOString() : null,
    cancelledAt: session.cancelledAt ? new Date(session.cancelledAt).toISOString() : null,
    missedAt: session.missedAt ? new Date(session.missedAt).toISOString() : null,
    endedAt: session.endedAt ? new Date(session.endedAt).toISOString() : null,
    durationSeconds:
      Number.isInteger(session.durationSeconds) && session.durationSeconds >= 0
        ? session.durationSeconds
        : null,
    expiresAt: session.expiresAt ? new Date(session.expiresAt).toISOString() : null,
    endedBy: session.endedBy ? session.endedBy.toString() : null,
    endReason: session.endReason || "",
  };
}

function validateObjectId(rawId) {
  if (rawId instanceof mongoose.Types.ObjectId) {
    return rawId.toString();
  }
  if (typeof rawId !== "string") return null;
  const trimmed = rawId.trim();
  return /^[a-f0-9]{24}$/i.test(trimmed) && mongoose.Types.ObjectId.isValid(trimmed)
    ? trimmed.toLowerCase()
    : null;
}

function validateInvitePayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { valid: false, code: "INVALID_TARGET", error: "Invalid call invitation payload." };
  }

  const targetUserId = validateObjectId(payload.targetUserId);
  if (!targetUserId) {
    return {
      valid: false,
      code: "INVALID_TARGET",
      error: "A valid target user ID is required.",
    };
  }

  let callType = "audio";
  if (payload.callType !== undefined && payload.callType !== null) {
    if (typeof payload.callType !== "string" || payload.callType.trim().toLowerCase() !== "audio") {
      return {
        valid: false,
        code: "INVALID_TARGET",
        error: "Only audio call invitations are supported.",
      };
    }
    callType = "audio";
  }

  let clientRequestId;
  if (payload.clientRequestId !== undefined && payload.clientRequestId !== null && payload.clientRequestId !== "") {
    if (typeof payload.clientRequestId !== "string" || CONTROL_CHARS_REGEX.test(payload.clientRequestId)) {
      return {
        valid: false,
        code: "INVALID_TARGET",
        error: "Invalid clientRequestId format.",
      };
    }
    const trimmedReqId = payload.clientRequestId.trim();
    if (trimmedReqId.length > 64) {
      return {
        valid: false,
        code: "INVALID_TARGET",
        error: "clientRequestId must be 64 characters or fewer.",
      };
    }
    clientRequestId = trimmedReqId;
  }

  return {
    valid: true,
    value: {
      targetUserId,
      callType,
      clientRequestId,
    },
  };
}

function validateCallActionPayload(payload, allowReason = false) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { valid: false, code: "CALL_NOT_FOUND", error: "Invalid call payload." };
  }

  const callId = validateObjectId(payload.callId);
  if (!callId) {
    return { valid: false, code: "CALL_NOT_FOUND", error: "A valid callId is required." };
  }

  let reason = "";
  if (allowReason && payload.reason !== undefined && payload.reason !== null) {
    if (typeof payload.reason !== "string" || CONTROL_CHARS_REGEX.test(payload.reason)) {
      return { valid: false, code: "INVALID_CALL_STATE", error: "Invalid rejection reason." };
    }
    const cleaned = payload.reason.trim().toLowerCase();
    if (cleaned && cleaned !== "declined" && cleaned !== "busy") {
      return {
        valid: false,
        code: "INVALID_CALL_STATE",
        error: "Rejection reason must be 'declined' or 'busy'.",
      };
    }
    reason = cleaned || "declined";
  }

  return {
    valid: true,
    value: {
      callId,
      reason: reason || (allowReason ? "declined" : ""),
    },
  };
}

function encodeCallHistoryCursor(initiatedAt, id) {
  if (!initiatedAt) return null;
  const dt = initiatedAt instanceof Date ? initiatedAt : new Date(initiatedAt);
  const cleanId = validateObjectId(id);
  if (Number.isNaN(dt.getTime()) || !cleanId) {
    return null;
  }
  return Buffer.from(
    JSON.stringify({
      t: dt.toISOString(),
      id: cleanId.toLowerCase(),
    }),
    "utf8"
  ).toString("base64url");
}

function decodeCallHistoryCursor(rawCursor) {
  if (typeof rawCursor !== "string") {
    return { valid: false, error: "Invalid call history cursor." };
  }
  const trimmed = rawCursor.trim();
  if (!trimmed || trimmed.length > CALL_HISTORY_CURSOR_MAX_LENGTH || !/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    return { valid: false, error: "Invalid call history cursor." };
  }
  try {
    const jsonText = Buffer.from(trimmed, "base64url").toString("utf8");
    const parsed = JSON.parse(jsonText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { valid: false, error: "Invalid call history cursor." };
    }
    const keys = Object.keys(parsed);
    if (keys.length !== 2 || !keys.includes("t") || !keys.includes("id")) {
      return { valid: false, error: "Invalid call history cursor." };
    }
    if (typeof parsed.t !== "string" || typeof parsed.id !== "string") {
      return { valid: false, error: "Invalid call history cursor." };
    }
    const trimmedDate = parsed.t.trim();
    if (/^\d+$/.test(trimmedDate) || trimmedDate.length > 64) {
      return { valid: false, error: "Invalid call history cursor." };
    }
    const beforeDate = new Date(trimmedDate);
    const beforeId = validateObjectId(parsed.id);
    if (Number.isNaN(beforeDate.getTime()) || !beforeId) {
      return { valid: false, error: "Invalid call history cursor." };
    }
    return {
      valid: true,
      beforeDate,
      beforeId: beforeId.toLowerCase(),
    };
  } catch {
    return { valid: false, error: "Invalid call history cursor." };
  }
}

function clampAcceptedCallLeaseMs(leaseDurationMs) {
  const parsed = Number(leaseDurationMs);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_ACCEPTED_CALL_LEASE_MS;
  }
  return Math.max(
    MIN_ACCEPTED_CALL_LEASE_MS,
    Math.min(Math.round(parsed), MAX_ACCEPTED_CALL_LEASE_MS)
  );
}

function parseCallHistoryQuery(query = {}) {
  if (!query || typeof query !== "object" || Array.isArray(query) || hasDangerousKeys(query)) {
    return { valid: false, error: "Invalid call history query parameters." };
  }
  const queryKeys = Object.keys(query);
  if (queryKeys.some((key) => !ALLOWED_HISTORY_QUERY_KEYS.has(key))) {
    return { valid: false, error: "Unsupported call history query parameter." };
  }

  let limit = CALL_HISTORY_DEFAULT_LIMIT;
  if (query.limit !== undefined && query.limit !== null && query.limit !== "") {
    if (typeof query.limit !== "string" && typeof query.limit !== "number") {
      return { valid: false, error: "Invalid history limit." };
    }
    const text = String(query.limit).trim();
    if (!/^\d+$/.test(text)) {
      return { valid: false, error: "History limit must be a positive integer." };
    }
    const parsed = Number.parseInt(text, 10);
    if (!Number.isFinite(parsed) || parsed < 1) {
      return { valid: false, error: "History limit must be at least 1." };
    }
    limit = Math.min(parsed, CALL_HISTORY_MAX_LIMIT);
  }

  const hasCursor = query.cursor !== undefined && query.cursor !== null && query.cursor !== "";
  const hasBefore = query.before !== undefined && query.before !== null && query.before !== "";
  const hasBeforeId = query.beforeId !== undefined && query.beforeId !== null && query.beforeId !== "";

  if (hasCursor && (hasBefore || hasBeforeId)) {
    return { valid: false, error: "Use either cursor or before/beforeId, not both." };
  }
  if (hasBeforeId && !hasBefore) {
    return { valid: false, error: "before timestamp is required when beforeId is supplied." };
  }

  let beforeDate = null;
  let beforeId = null;

  if (hasCursor) {
    const decoded = decodeCallHistoryCursor(query.cursor);
    if (!decoded.valid) {
      return { valid: false, error: decoded.error };
    }
    beforeDate = decoded.beforeDate;
    beforeId = decoded.beforeId;
  } else if (hasBefore) {
    if (typeof query.before !== "string") {
      return { valid: false, error: "Invalid cursor timestamp." };
    }
    const trimmedBefore = query.before.trim();
    if (/^\d+$/.test(trimmedBefore) || trimmedBefore.length > 64) {
      return { valid: false, error: "Invalid cursor timestamp." };
    }
    const parsedDate = new Date(trimmedBefore);
    if (Number.isNaN(parsedDate.getTime())) {
      return { valid: false, error: "Invalid cursor timestamp." };
    }
    beforeDate = parsedDate;
    if (hasBeforeId) {
      const validBeforeId = validateObjectId(query.beforeId);
      if (!validBeforeId) {
        return { valid: false, error: "Invalid beforeId cursor." };
      }
      beforeId = validBeforeId.toLowerCase();
    }
  }

  const normalizeOptionalString = (val, label) => {
    if (val === undefined || val === null || val === "") return { ok: true, value: "" };
    if (typeof val !== "string") return { ok: false, error: `Invalid ${label} filter.` };
    return { ok: true, value: val.trim().toLowerCase() };
  };

  const callerTypeParam = normalizeOptionalString(query.callerType, "callerType");
  if (!callerTypeParam.ok) return { valid: false, error: callerTypeParam.error };
  const typeAliasParam = normalizeOptionalString(query.type, "type");
  if (!typeAliasParam.ok) return { valid: false, error: typeAliasParam.error };

  if (
    callerTypeParam.value &&
    typeAliasParam.value &&
    callerTypeParam.value !== typeAliasParam.value
  ) {
    return { valid: false, error: "Conflicting callerType and type filters." };
  }

  const callerType = callerTypeParam.value || typeAliasParam.value || "all";
  if (!VALID_HISTORY_CALLER_TYPES.has(callerType)) {
    return { valid: false, error: "Invalid callerType filter. Use all, human, or ai." };
  }

  const statusParam = normalizeOptionalString(query.status, "status");
  if (!statusParam.ok) return { valid: false, error: statusParam.error };
  const status = statusParam.value;
  if (status && !VALID_HISTORY_STATUSES.has(status)) {
    return { valid: false, error: "Invalid call status filter." };
  }

  return {
    valid: true,
    limit,
    beforeDate,
    beforeId,
    callerType,
    status,
  };
}

async function findUserSummary(userId) {
  const queryOrDoc = User.findById(userId);
  if (!queryOrDoc) return null;
  if (typeof queryOrDoc.select === "function") {
    const selected = queryOrDoc.select("_id name tag");
    return typeof selected.lean === "function" ? selected.lean() : selected;
  }
  return queryOrDoc;
}

// Sorted per-user async mutexes eliminate TOCTOU races across concurrent overlapping calls (e.g. A->B vs B->A or C->B)
const participantLockTails = new Map();

async function withSingleUserLock(userKey, fn) {
  const previousTail = participantLockTails.get(userKey) || Promise.resolve();
  let releaseCurrent;
  const currentTail = new Promise((resolve) => {
    releaseCurrent = resolve;
  });
  const chained = previousTail.then(() => currentTail);
  participantLockTails.set(userKey, chained);

  await previousTail;
  try {
    return await fn();
  } finally {
    releaseCurrent();
    if (participantLockTails.get(userKey) === chained) {
      participantLockTails.delete(userKey);
    }
  }
}

async function withParticipantLocks(userIds, fn) {
  const keys = [...new Set(userIds.filter(Boolean).map((id) => String(id)))].sort();
  function acquireAt(index) {
    if (index >= keys.length) {
      return fn();
    }
    return withSingleUserLock(keys[index], () => acquireAt(index + 1));
  }
  return acquireAt(0);
}

async function expireSingleSessionIfDue(callId, now = new Date()) {
  const transitioned = await CallSession.findOneAndUpdate(
    {
      _id: callId,
      status: "ringing",
      expiresAt: { $lte: now },
    },
    {
      $set: {
        status: "missed",
        missedAt: now,
        endedAt: now,
        endReason: "timeout",
      },
    },
    { returnDocument: "after" }
  );

  return transitioned;
}

async function expireTimedOutCallSessions(now = new Date(), batchSize = 100) {
  const dueQuery = CallSession.find({
    status: "ringing",
    expiresAt: { $lte: now },
  });
  const dueDocs =
    dueQuery && typeof dueQuery.select === "function"
      ? await dueQuery.select("_id").limit(batchSize).lean()
      : await dueQuery;

  const expiredSessions = [];
  for (const doc of dueDocs || []) {
    const transitioned = await expireSingleSessionIfDue(doc._id, now);
    if (transitioned) {
      expiredSessions.push(transitioned);
    }
  }

  return expiredSessions;
}

const REACHABLE_PRESENCE_STATUSES = new Set(["online", "away", "in_call"]);

async function isCalleeReachable({ presenceRegistry, targetUserId, isCalleePushReachable = null }) {
  if (presenceRegistry) {
    const presence = presenceRegistry.getUserPresence?.(String(targetUserId));
    if (presence && REACHABLE_PRESENCE_STATUSES.has(presence.status)) {
      return { reachable: true, pushReachable: false };
    }
  }
  if (typeof isCalleePushReachable === "function") {
    try {
      if (await isCalleePushReachable(String(targetUserId))) {
        return { reachable: true, pushReachable: true };
      }
    } catch {
      return { reachable: false, unknown: true };
    }
  }
  return { reachable: false, pushReachable: false };
}

async function createCallInvitation({
  callerId,
  callerDeviceId = "",
  targetUserId,
  callType = "audio",
  clientRequestId,
  presenceRegistry,
  isCalleePushReachable = null,
  now = new Date(),
  timeoutMs = getCallInviteTimeoutMs(),
}) {
  if (!validateObjectId(callerId)) {
    return { ok: false, code: "UNAUTHENTICATED", error: "Authentication required." };
  }

  if (!validateObjectId(targetUserId)) {
    return { ok: false, code: "INVALID_TARGET", error: "A valid target user ID is required." };
  }

  if (String(callerId) === String(targetUserId)) {
    return { ok: false, code: "SELF_CALL", error: "You cannot call yourself." };
  }

  return withParticipantLocks([callerId, targetUserId], async () => {
    // Sweep any expired ringing sessions touching either participant before checking busy/duplicate state
    const dueBetweenQuery = CallSession.find({
      status: "ringing",
      expiresAt: { $lte: now },
      $or: [
        { callerId: { $in: [callerId, targetUserId] } },
        { calleeId: { $in: [callerId, targetUserId] } },
      ],
    });
    const dueBetweenUsers =
      dueBetweenQuery && typeof dueBetweenQuery.select === "function"
        ? await dueBetweenQuery.select("_id").lean()
        : await dueBetweenQuery;

    const expiredTransitions = [];
    for (const doc of dueBetweenUsers || []) {
      const expired = await expireSingleSessionIfDue(doc._id, now);
      if (expired) {
        expiredTransitions.push(expired);
      }
    }

    const [callerUser, calleeUser] = await Promise.all([
      findUserSummary(callerId),
      findUserSummary(targetUserId),
    ]);

    if (!callerUser) {
      return {
        ok: false,
        code: "UNAUTHENTICATED",
        error: "Authenticated account not found.",
        expiredTransitions,
      };
    }

    if (!calleeUser) {
      return {
        ok: false,
        code: "INVALID_TARGET",
        error: "Target user not found.",
        expiredTransitions,
      };
    }

    const reachability = await isCalleeReachable({
      presenceRegistry,
      targetUserId,
      isCalleePushReachable,
    });
    if (reachability.unknown) {
      return { ok: false, code: "REACHABILITY_UNKNOWN", error: "Could not verify call availability. Try again.", expiredTransitions };
    }
    if (!reachability.reachable) {
      return {
        ok: false,
        code: "USER_OFFLINE",
        error: "User is currently offline.",
        expiredTransitions,
      };
    }

    if (clientRequestId) {
      const idempotentMatch = await CallSession.findOne({
        callerId,
        clientRequestId,
      });
      if (idempotentMatch) {
        if (String(idempotentMatch.calleeId) !== String(targetUserId)) {
          return {
            ok: false,
            code: "DUPLICATE_INVITATION",
            error: "Invitation request ID already used for another call.",
            expiredTransitions,
          };
        }
        if (idempotentMatch.status === "ringing" && idempotentMatch.expiresAt > now) {
          return {
            ok: true,
            deduplicated: true,
            session: idempotentMatch,
            expiredTransitions,
          };
        }
        return {
          ok: false,
          code: "DUPLICATE_INVITATION",
          error: "This call invitation has already been processed.",
          expiredTransitions,
        };
      }
    }

    const existingActive = await CallSession.findOne({
      status: { $in: ["ringing", "accepted"] },
      $or: [
        { callerId },
        { calleeId: callerId },
        { callerId: targetUserId },
        { calleeId: targetUserId },
      ],
    });

    if (existingActive) {
      if (
        existingActive.status === "ringing" &&
        String(existingActive.callerId) === String(callerId) &&
        String(existingActive.calleeId) === String(targetUserId)
      ) {
        return {
          ok: false,
          code: "DUPLICATE_INVITATION",
          error: "An invitation to this user is already ringing.",
          expiredTransitions,
        };
      }

      return {
        ok: false,
        code: "INVALID_CALL_STATE",
        error: "Caller or recipient already has an active call session.",
        expiredTransitions,
      };
    }

    const expiresAt = new Date(now.getTime() + timeoutMs);

    try {
      const created = await CallSession.create({
        callerId,
        calleeId: targetUserId,
        callerDeviceId: callerDeviceId || "",
        status: "ringing",
        callType,
        ...(clientRequestId ? { clientRequestId } : {}),
        initiatedAt: now,
        expiresAt,
        metadata: {
          callerTag: callerUser.tag || "",
          callerName: callerUser.name || "",
          calleeTag: calleeUser.tag || "",
          calleeName: calleeUser.name || "",
        },
      });

      return {
        ok: true,
        deduplicated: false,
        session: created,
        expiredTransitions,
      };
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        return {
          ok: false,
          code: "DUPLICATE_INVITATION",
          error: "An active call invitation already exists.",
          expiredTransitions,
        };
      }
      throw error;
    }
  });
}

async function resolveRingingTransition({
  callId,
  actorUserId,
  requiredRole, // "callee" | "caller"
  targetStatus, // "accepted" | "rejected" | "cancelled"
  updateFields,
  wrongRoleMessage,
  now = new Date(),
}) {
  if (!validateObjectId(actorUserId)) {
    return { ok: false, code: "UNAUTHENTICATED", error: "Authenticated user required." };
  }
  if (!validateObjectId(callId)) {
    return { ok: false, code: "CALL_NOT_FOUND", error: "Invalid call session ID." };
  }

  const roleFilter =
    requiredRole === "callee"
      ? { calleeId: actorUserId }
      : { callerId: actorUserId };

  const transitioned = await CallSession.findOneAndUpdate(
    {
      _id: callId,
      ...roleFilter,
      status: "ringing",
      expiresAt: { $gt: now },
    },
    { $set: updateFields },
    { returnDocument: "after" }
  );

  if (transitioned) {
    return { ok: true, session: transitioned };
  }

  const existing = await CallSession.findById(callId);
  if (!existing) {
    return { ok: false, code: "CALL_NOT_FOUND", error: "Call session not found." };
  }

  const isCaller = Boolean(existing.callerId) && String(existing.callerId) === String(actorUserId);
  const isCallee = Boolean(existing.calleeId) && String(existing.calleeId) === String(actorUserId);

  if (!isCaller && !isCallee) {
    return {
      ok: false,
      code: "NOT_CALL_PARTICIPANT",
      error: "You are not a participant in this call.",
    };
  }

  if (
    (requiredRole === "callee" && !isCallee) ||
    (requiredRole === "caller" && !isCaller)
  ) {
    return {
      ok: false,
      code: "NOT_CALL_PARTICIPANT",
      error: wrongRoleMessage,
    };
  }

  if (existing.status === "ringing" && existing.expiresAt <= now) {
    const expiredSession = await expireSingleSessionIfDue(existing._id, now);
    return {
      ok: false,
      code: "CALL_EXPIRED",
      error: "This call invitation has expired.",
      expiredSession,
    };
  }

  return {
    ok: false,
    code: existing.status === "missed" ? "CALL_EXPIRED" : "INVALID_CALL_STATE",
    error: `Call cannot transition to '${targetStatus}' from '${existing.status}' state.`,
  };
}

async function acceptCallInvitation({
  callId,
  userId,
  calleeDeviceId = "",
  ownerId = "",
  leaseDurationMs = DEFAULT_ACCEPTED_CALL_LEASE_MS,
  now = new Date(),
}) {
  if (!validateObjectId(userId)) {
    return { ok: false, code: "UNAUTHENTICATED", error: "Authenticated user required." };
  }
  if (!validateObjectId(callId)) {
    return { ok: false, code: "CALL_NOT_FOUND", error: "Invalid call session ID." };
  }

  const targetSession = await CallSession.findById(callId);
  if (!targetSession) {
    return { ok: false, code: "CALL_NOT_FOUND", error: "Call session not found." };
  }

  const lockParticipants = targetSession.callerId
    ? [targetSession.callerId, targetSession.calleeId]
    : [targetSession.calleeId];

  const busyOrClauses = targetSession.callerId
    ? [
        { callerId: targetSession.callerId },
        { calleeId: targetSession.callerId },
        { callerId: targetSession.calleeId },
        { calleeId: targetSession.calleeId },
      ]
    : [
        { callerId: targetSession.calleeId },
        { calleeId: targetSession.calleeId },
      ];

  const cleanOwnerId = typeof ownerId === "string" ? ownerId.trim().slice(0, 128) : "";
  const leaseFields = cleanOwnerId
    ? {
        activeOwnerId: cleanOwnerId,
        activeLeaseExpiresAt: new Date(now.getTime() + clampAcceptedCallLeaseMs(leaseDurationMs)),
      }
    : {};

  return withParticipantLocks(lockParticipants, async () => {
    const concurrentAccepted = await CallSession.findOne({
      _id: { $ne: targetSession._id },
      status: "accepted",
      $or: busyOrClauses,
    });
    if (concurrentAccepted) {
      return {
        ok: false,
        code: "INVALID_CALL_STATE",
        error: "Caller or recipient already has an active accepted call.",
      };
    }

    return resolveRingingTransition({
      callId,
      actorUserId: userId,
      requiredRole: "callee",
      targetStatus: "accepted",
      updateFields: {
        status: "accepted",
        acceptedAt: now,
        calleeDeviceId: calleeDeviceId || "",
        ...leaseFields,
      },
      wrongRoleMessage: "Only the callee can accept this call.",
      now,
    });
  });
}

async function createAiCallInvitation({
  scheduledAiCallId = null,
  onBehalfOfUserId,
  recipientUserId,
  aiAgent = {},
  presenceRegistry = null,
  isCalleePushReachable = null,
  timeoutMs = getCallInviteTimeoutMs(),
  now = new Date(),
}) {
  if (
    !validateObjectId(onBehalfOfUserId) ||
    !validateObjectId(recipientUserId) ||
    String(onBehalfOfUserId) === String(recipientUserId)
  ) {
    return {
      ok: false,
      code: "INVALID_TARGET",
      error: "Sponsor and recipient must be distinct valid users.",
    };
  }

  return withParticipantLocks([recipientUserId], async () => {
    // Scope expired ringing cleanup strictly to recipientUserId to avoid side effects on unrelated calls
    const dueForRecipientQuery = CallSession.find({
      status: "ringing",
      expiresAt: { $lte: now },
      $or: [{ callerId: recipientUserId }, { calleeId: recipientUserId }],
    });
    const dueDocs =
      dueForRecipientQuery && typeof dueForRecipientQuery.select === "function"
        ? await dueForRecipientQuery.select("_id").limit(20).lean()
        : await dueForRecipientQuery;
    const expiredTransitions = [];
    for (const dueDoc of dueDocs || []) {
      const expired = await expireSingleSessionIfDue(dueDoc._id, now);
      if (expired) {
        expiredTransitions.push(expired);
      }
    }

    if (scheduledAiCallId) {
      const existingForSchedule = await CallSession.findOne({
        scheduledAiCallId,
        status: { $in: ["ringing", "accepted"] },
      });
      if (existingForSchedule) {
        return {
          ok: false,
          code: "DUPLICATE_INVITATION",
          error: "An AI call session is already active or ringing for this schedule.",
          expiredTransitions,
        };
      }
    }

    const [senderUser, recipientUser] = await Promise.all([
      findUserSummary(onBehalfOfUserId),
      findUserSummary(recipientUserId),
    ]);

    if (!senderUser || !recipientUser) {
      return {
        ok: false,
        code: "INVALID_TARGET",
        error: "Recipient or sponsor user no longer exists.",
        expiredTransitions,
      };
    }

    const recipientReachability = await isCalleeReachable({
      presenceRegistry,
      targetUserId: recipientUserId,
      isCalleePushReachable,
    });
    if (recipientReachability.unknown) {
      return { ok: false, code: "REACHABILITY_UNKNOWN", error: "Could not verify call availability. Try again.", expiredTransitions };
    }
    if (!recipientReachability.reachable) {
      return {
        ok: false,
        code: "USER_OFFLINE",
        error: "Recipient has no online CallBuddy devices.",
        expiredTransitions,
      };
    }

    const busySession = await CallSession.findOne({
      status: { $in: ["ringing", "accepted"] },
      $or: [{ callerId: recipientUserId }, { calleeId: recipientUserId }],
    });
    if (busySession) {
      return {
        ok: false,
        code: "CALLEE_BUSY",
        error: "Recipient is currently in another call or ringing.",
        expiredTransitions,
      };
    }

    const expiresAt = new Date(now.getTime() + timeoutMs);

    try {
      const created = await CallSession.create({
        callerType: "ai",
        callerId: null,
        calleeId: recipientUserId,
        onBehalfOfUserId,
        scheduledAiCallId: scheduledAiCallId || null,
        aiAgent: {
          agentKey: aiAgent.agentKey || "callbuddy_ai",
          displayName: aiAgent.displayName || "CallBuddy AI",
          mode: aiAgent.mode || "",
          voiceId: aiAgent.voiceId || "default",
        },
        status: "ringing",
        callType: "audio",
        initiatedAt: now,
        expiresAt,
        metadata: {
          callerTag: "callbuddy",
          callerName: aiAgent.displayName || "CallBuddy AI",
          sponsoredByTag: senderUser.tag || "",
          sponsoredByName: senderUser.name || "",
          calleeTag: recipientUser.tag || "",
          calleeName: recipientUser.name || "",
        },
      });

      return {
        ok: true,
        session: created,
        expiredTransitions,
      };
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        return {
          ok: false,
          code: "DUPLICATE_INVITATION",
          error: "An active AI call invitation already exists.",
          expiredTransitions,
        };
      }
      throw error;
    }
  });
}

function rejectCallInvitation({ callId, userId, reason = "declined", now = new Date() }) {
  return resolveRingingTransition({
    callId,
    actorUserId: userId,
    requiredRole: "callee",
    targetStatus: "rejected",
    updateFields: {
      status: "rejected",
      rejectedAt: now,
      endedAt: now,
      endedBy: userId,
      endReason: reason || "declined",
    },
    wrongRoleMessage: "Only the callee can reject this call.",
    now,
  });
}

function cancelCallInvitation({ callId, userId, now = new Date() }) {
  return resolveRingingTransition({
    callId,
    actorUserId: userId,
    requiredRole: "caller",
    targetStatus: "cancelled",
    updateFields: {
      status: "cancelled",
      cancelledAt: now,
      endedAt: now,
      endedBy: userId,
      endReason: "caller_cancelled",
    },
    wrongRoleMessage: "Only the caller can cancel this invitation.",
    now,
  });
}

async function cancelAiCallInvitation({
  scheduledAiCallId,
  callId = null,
  reason = "caller_cancelled",
  now = new Date(),
}) {
  const filter = callId && validateObjectId(callId)
    ? { _id: callId, callerType: "ai", status: "ringing" }
    : scheduledAiCallId && validateObjectId(scheduledAiCallId)
    ? { scheduledAiCallId, callerType: "ai", status: "ringing" }
    : null;

  if (!filter) {
    return { ok: false, code: "CALL_NOT_FOUND", error: "No matching AI call invitation." };
  }

  const cancelled = await CallSession.findOneAndUpdate(
    filter,
    {
      $set: {
        status: "cancelled",
        cancelledAt: now,
        endedAt: now,
        endedBy: null,
        endReason: String(reason || "caller_cancelled").slice(0, 64),
      },
    },
    { returnDocument: "after" }
  );

  if (!cancelled) {
    return { ok: false, code: "INVALID_CALL_STATE", error: "AI call is no longer ringing." };
  }
  return { ok: true, session: cancelled };
}

const VALID_HANGUP_REASONS = new Set([
  "hangup",
  "network",
  "peer_disconnected",
  "media_error",
]);

function validateHangupPayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || Object.keys(payload).length > 6) {
    return { valid: false, code: "CALL_NOT_FOUND", error: "Invalid hangup payload." };
  }

  const callId = validateObjectId(payload.callId);
  if (!callId) {
    return { valid: false, code: "CALL_NOT_FOUND", error: "A valid callId is required." };
  }

  let reason = "hangup";
  if (payload.reason !== undefined && payload.reason !== null && payload.reason !== "") {
    if (typeof payload.reason !== "string" || CONTROL_CHARS_REGEX.test(payload.reason)) {
      return { valid: false, code: "INVALID_CALL_STATE", error: "Invalid hangup reason." };
    }
    const cleaned = payload.reason.trim().toLowerCase();
    if (!VALID_HANGUP_REASONS.has(cleaned)) {
      return {
        valid: false,
        code: "INVALID_CALL_STATE",
        error: "Unsupported hangup reason.",
      };
    }
    reason = cleaned;
  }

  return {
    valid: true,
    value: {
      callId,
      reason,
    },
  };
}

async function hangupCallSession({
  callId,
  userId,
  socketDeviceId = null,
  endpointAuthorized = null,
  reason = "hangup",
  now = new Date(),
}) {
  if (!validateObjectId(userId)) {
    return { ok: false, code: "UNAUTHENTICATED", error: "Authenticated user required." };
  }
  if (!validateObjectId(callId)) {
    return { ok: false, code: "CALL_NOT_FOUND", error: "Invalid call session ID." };
  }

  const safeReason = VALID_HANGUP_REASONS.has(String(reason || "").toLowerCase())
    ? String(reason).toLowerCase()
    : "hangup";

  const existingBefore = await CallSession.findById(callId);
  if (!existingBefore) {
    return { ok: false, code: "CALL_NOT_FOUND", error: "Call session not found." };
  }

  const isCallerBefore =
    Boolean(existingBefore.callerId) && String(existingBefore.callerId) === String(userId);
  const isCalleeBefore =
    Boolean(existingBefore.calleeId) && String(existingBefore.calleeId) === String(userId);
  if (!isCallerBefore && !isCalleeBefore) {
    return {
      ok: false,
      code: "NOT_CALL_PARTICIPANT",
      error: "You are not a participant in this call.",
    };
  }

  if (existingBefore.status === "accepted" && existingBefore.activeOwnerId && existingBefore.callerType !== "ai" &&
      endpointAuthorized && !endpointAuthorized()) {
    return { ok: false, code: "NOT_ACTIVE_ENDPOINT", error: "Call endpoint changed." };
  }
  if (existingBefore.status === "ended") {
    return { ok: true, idempotent: true, session: existingBefore };
  }

  if (existingBefore.status !== "accepted") {
    return {
      ok: false,
      code: existingBefore.status === "missed" ? "CALL_EXPIRED" : "INVALID_CALL_STATE",
      error: `Cannot hang up call in '${existingBefore.status}' state.`,
    };
  }

  if (socketDeviceId !== null) {
    const expectedDeviceId = isCallerBefore
      ? existingBefore.callerDeviceId || ""
      : existingBefore.calleeDeviceId || "";
    if (expectedDeviceId && socketDeviceId !== expectedDeviceId) {
      return {
        ok: false,
        code: "NOT_ACTIVE_ENDPOINT",
        error: "Only the active call endpoint device may hang up this call.",
      };
    }
  }

  const connectedMs = existingBefore.connectedAt ? new Date(existingBefore.connectedAt).getTime() : NaN;
  const shouldComputeDuration =
    Number.isFinite(connectedMs) &&
    (existingBefore.durationSeconds === null || existingBefore.durationSeconds === undefined);
  const durationPatch = shouldComputeDuration
    ? { durationSeconds: Math.max(0, Math.round((now.getTime() - connectedMs) / 1000)) }
    : {};

  const ended = await CallSession.findOneAndUpdate(
    {
      _id: callId,
      status: "accepted",
      $or: [{ callerId: userId }, { calleeId: userId }],
    },
    {
      $set: {
        status: "ended",
        endedAt: now,
        endedBy: userId,
        endReason: safeReason,
        activeOwnerId: "",
        activeLeaseExpiresAt: null,
        ...durationPatch,
      },
    },
    { returnDocument: "after" }
  );

  if (ended) {
    return { ok: true, idempotent: false, session: ended };
  }

  const existing = await CallSession.findById(callId);
  if (!existing) {
    return { ok: false, code: "CALL_NOT_FOUND", error: "Call session not found." };
  }

  if (existing.status === "ended") {
    return { ok: true, idempotent: true, session: existing };
  }

  return {
    ok: false,
    code: existing.status === "missed" ? "CALL_EXPIRED" : "INVALID_CALL_STATE",
    error: `Cannot hang up call in '${existing.status}' state.`,
  };
}

/**
 * Transitions an AI-initiated CallSession to a terminal status ("ended" or "missed") from the server AI runtime.
 */
async function terminateAiCallSession({
  callId,
  targetStatus = "ended",
  endReason = "ai_completed",
  durationSeconds = null,
  connectedAt = null,
  now = new Date(),
}) {
  if (!validateObjectId(callId)) {
    return { ok: false, code: "CALL_NOT_FOUND", error: "Invalid call session ID." };
  }

  const allowedStatus = targetStatus === "missed" ? "missed" : "ended";
  const hasValidDuration =
    allowedStatus === "ended" &&
    typeof durationSeconds === "number" &&
    Number.isFinite(durationSeconds) &&
    durationSeconds >= 0;
  const hasValidConnectedAt =
    allowedStatus === "ended" &&
    connectedAt instanceof Date &&
    !Number.isNaN(connectedAt.getTime());

  let durationPatch = {};
  if (hasValidDuration || hasValidConnectedAt) {
    const existingBefore = await CallSession.findById(callId);
    if (existingBefore) {
      if (
        hasValidDuration &&
        (existingBefore.durationSeconds === null || existingBefore.durationSeconds === undefined)
      ) {
        durationPatch.durationSeconds = Math.max(0, Math.round(durationSeconds));
      }
      if (hasValidConnectedAt && !existingBefore.connectedAt) {
        durationPatch.connectedAt = connectedAt;
      }
    }
  }

  const updateFields = {
    status: allowedStatus,
    endedAt: now,
    endedBy: null,
    endReason: String(endReason || "ai_completed").slice(0, 64),
    activeOwnerId: "",
    activeLeaseExpiresAt: null,
    ...durationPatch,
    ...(allowedStatus === "missed" ? { missedAt: now } : {}),
  };

  const transitioned = await CallSession.findOneAndUpdate(
    {
      _id: callId,
      callerType: "ai",
      status: { $in: ["ringing", "accepted"] },
    },
    { $set: updateFields },
    { returnDocument: "after" }
  );

  if (transitioned) {
    return { ok: true, idempotent: false, session: transitioned };
  }

  const existing = await CallSession.findById(callId);
  if (!existing) {
    return { ok: false, code: "CALL_NOT_FOUND", error: "Call session not found." };
  }
  if (existing.callerType !== "ai") {
    return { ok: false, code: "INVALID_CALL_STATE", error: "Not an AI call session." };
  }
  if (existing.status === "ended" || existing.status === "missed") {
    return { ok: true, idempotent: true, session: existing };
  }
  return {
    ok: false,
    code: "INVALID_CALL_STATE",
    error: `Cannot terminate AI call in '${existing.status}' state.`,
  };
}

async function markCallSessionConnected({ callId, connectedAt = new Date() }) {
  if (!validateObjectId(callId)) {
    return null;
  }
  return CallSession.findOneAndUpdate(
    {
      _id: callId,
      status: "accepted",
      connectedAt: null,
    },
    {
      $set: {
        connectedAt,
      },
    },
    { returnDocument: "after" }
  );
}

async function confirmCallMediaConnected({
  callId,
  userId,
  socketDeviceId = "",
  signalingVerified = false,
  endpointAuthorized = null,
  canConfirmMedia = null,
  now = new Date(),
}) {
  if (!signalingVerified) {
    return {
      ok: false,
      code: "INVALID_CALL_STATE",
      error: "WebRTC signaling must complete before confirming media connection.",
    };
  }
  const auth = await authorizeCallSignaling({ callId, userId, socketDeviceId });
  if (!auth.ok) {
    return auth;
  }
  if (auth.targetIsAi) {
    return {
      ok: false,
      code: "INVALID_CALL_STATE",
      error: "AI call media connection is server-authoritative.",
    };
  }

  if (
    auth.session.status === "accepted" &&
    auth.session.activeOwnerId &&
    (!auth.session.activeLeaseExpiresAt ||
      new Date(auth.session.activeLeaseExpiresAt).getTime() <= now.getTime())
  ) {
    return { ok: false, code: "CALL_EXPIRED", error: "Call session lease has expired." };
  }
  if (auth.session.status === "accepted" && auth.session.activeOwnerId && auth.session.callerType !== "ai" &&
      endpointAuthorized && !endpointAuthorized()) {
    return { ok: false, code: "NOT_ACTIVE_ENDPOINT", error: "Call endpoint changed." };
  }
  if (canConfirmMedia && !canConfirmMedia()) {
    return {
      ok: false,
      code: "INVALID_CALL_STATE",
      error: "ICE restart negotiation must complete before confirming media.",
    };
  }
  const alreadyConnected = Boolean(auth.session?.connectedAt);
  const updated = await markCallSessionConnected({ callId, connectedAt: now });
  const session = updated || (await CallSession.findById(callId));
  if (!session) {
    return { ok: false, code: "CALL_NOT_FOUND", error: "Call session not found." };
  }
  if (session.status !== "accepted") {
    return {
      ok: false,
      code: session.status === "missed" ? "CALL_EXPIRED" : "INVALID_CALL_STATE",
      error: `Call cannot confirm media in '${session.status}' state.`,
    };
  }
  return {
    ok: true,
    session,
    idempotent: alreadyConnected || !updated,
  };
}

async function findRingingSessionsForUser(userId, now = new Date()) {
  const cleanUserId = validateObjectId(userId);
  if (!cleanUserId) return [];
  const query = CallSession.find({
    status: "ringing",
    expiresAt: { $gt: now },
    $or: [{ callerId: cleanUserId }, { calleeId: cleanUserId }],
  });
  const chained =
    query && typeof query.limit === "function" ? query.limit(10) : query;
  const docs = chained && typeof chained.lean === "function" ? await chained.lean() : await chained;
  return Array.isArray(docs) ? docs : [];
}

async function getPendingIncomingCallsForUser({ userId, now = new Date() }) {
  const cleanUserId = validateObjectId(userId);
  if (!cleanUserId) {
    return {
      ok: false,
      statusCode: 401,
      code: "UNAUTHENTICATED",
      error: "Authenticated user required.",
      calls: [],
      expiredTransitions: [],
    };
  }

  const dueQuery = CallSession.find({
    calleeId: cleanUserId,
    status: "ringing",
    expiresAt: { $lte: now },
  });
  const dueDocs =
    dueQuery && typeof dueQuery.select === "function"
      ? await dueQuery.select("_id").limit(20).lean()
      : await dueQuery;
  const expiredTransitions = [];
  for (const dueDoc of dueDocs || []) {
    const expired = await expireSingleSessionIfDue(dueDoc._id, now);
    if (expired) {
      expiredTransitions.push(expired);
    }
  }

  const activeQuery = CallSession.find({
    calleeId: cleanUserId,
    status: "ringing",
    expiresAt: { $gt: now },
  });
  const sorted =
    activeQuery && typeof activeQuery.sort === "function"
      ? activeQuery.sort({ initiatedAt: -1 })
      : activeQuery;
  const limited = sorted && typeof sorted.limit === "function" ? sorted.limit(10) : sorted;
  const docs = limited && typeof limited.lean === "function" ? await limited.lean() : await limited;

  return {
    ok: true,
    calls: (Array.isArray(docs) ? docs : []).map(getSafeCallSession),
    expiredTransitions,
  };
}

async function abandonRingingSessionByDisconnect({
  callId,
  role,
  actorUserId = null,
  reason = "",
  now = new Date(),
}) {
  if (!validateObjectId(callId)) {
    return { ok: false, code: "CALL_NOT_FOUND", error: "Invalid call session ID." };
  }
  if (!validateObjectId(actorUserId)) {
    return { ok: false, code: "UNAUTHENTICATED", error: "Valid user ID is required." };
  }
  if (role !== "caller" && role !== "callee") {
    return { ok: false, code: "INVALID_CALL_STATE", error: "Invalid call disconnect role." };
  }

  const filter =
    role === "caller"
      ? {
          _id: callId,
          callerType: "human",
          status: "ringing",
          callerId: actorUserId,
        }
      : {
          _id: callId,
          status: "ringing",
          calleeId: actorUserId,
        };

  const updateSet =
    role === "caller"
      ? {
          status: "cancelled",
          cancelledAt: now,
          endedAt: now,
          endedBy: validateObjectId(actorUserId) || null,
          endReason: String(reason || "caller_disconnected").slice(0, 64),
        }
      : {
          status: "missed",
          missedAt: now,
          endedAt: now,
          endedBy: null,
          endReason: String(reason || "callee_disconnected").slice(0, 64),
        };

  const updated = await CallSession.findOneAndUpdate(
    filter,
    { $set: updateSet },
    { returnDocument: "after" }
  );

  if (updated) {
    return { ok: true, idempotent: false, session: updated };
  }

  const existing = await CallSession.findById(callId);
  if (!existing) {
    return { ok: false, code: "CALL_NOT_FOUND", error: "Call session not found." };
  }
  if (TERMINAL_CALL_STATUSES_SET.has(existing.status)) {
    return { ok: true, idempotent: true, session: existing };
  }
  return {
    ok: false,
    code: "INVALID_CALL_STATE",
    error: `Call is in '${existing.status}' state.`,
  };
}

const TERMINAL_CALL_STATUSES_SET = new Set(["rejected", "cancelled", "missed", "ended"]);

async function renewAcceptedCallLeases({
  ownerId,
  callIds = [],
  leaseDurationMs = DEFAULT_ACCEPTED_CALL_LEASE_MS,
  now = new Date(),
}) {
  const cleanOwnerId = typeof ownerId === "string" ? ownerId.trim().slice(0, 128) : "";
  if (!cleanOwnerId || !Array.isArray(callIds) || callIds.length === 0) {
    return { matchedCount: 0, modifiedCount: 0 };
  }
  const validCallIds = callIds.map((id) => validateObjectId(id)).filter(Boolean);
  if (validCallIds.length === 0) {
    return { matchedCount: 0, modifiedCount: 0 };
  }
  const leaseUntil = new Date(now.getTime() + clampAcceptedCallLeaseMs(leaseDurationMs));
  const res = await CallSession.updateMany(
    {
      _id: { $in: validCallIds },
      status: "accepted",
      activeOwnerId: cleanOwnerId,
      activeLeaseExpiresAt: { $gt: now },
    },
    {
      $set: {
        activeLeaseExpiresAt: leaseUntil,
      },
    }
  );
  return {
    matchedCount: res?.matchedCount || 0,
    modifiedCount: res?.modifiedCount || 0,
  };
}

/**
 * Recovers genuinely orphaned "accepted" CallSessions whose owning process lease expired.
 * Never touches legacy null-lease rows, healthy active leases, or terminal sessions.
 */
async function recoverOrphanedAcceptedCallSessions({
  now = new Date(),
  batchSize = 100,
  excludeOwnerId = "",
  localOwnerId = null,
} = {}) {
  const cleanExclude = typeof excludeOwnerId === "string" ? excludeOwnerId.trim().slice(0, 128) : "";
  const ownerFilter = cleanExclude ? { $nin: ["", cleanExclude] } : { $ne: "" };
  const query = CallSession.find({
    status: "accepted",
    activeLeaseExpiresAt: { $gt: new Date(0), $lte: now },
    activeOwnerId: ownerFilter,
  });
  const candidates =
    query && typeof query.select === "function"
      ? await query.select("_id activeOwnerId activeLeaseExpiresAt").limit(batchSize).lean()
      : await query;

  const recovered = [];
  for (const doc of candidates || []) {
    if (
      !doc ||
      typeof doc.activeOwnerId !== "string" ||
      !doc.activeOwnerId.trim() ||
      !(doc.activeLeaseExpiresAt instanceof Date || typeof doc.activeLeaseExpiresAt === "string")
    ) {
      continue;
    }
    const leaseDate = new Date(doc.activeLeaseExpiresAt);
    if (Number.isNaN(leaseDate.getTime()) || leaseDate.getTime() > now.getTime()) {
      continue;
    }
    if (cleanExclude && doc.activeOwnerId === cleanExclude) {
      continue;
    }

    const updated = await CallSession.findOneAndUpdate(
      {
        _id: doc._id,
        status: "accepted",
        activeOwnerId: doc.activeOwnerId,
        activeLeaseExpiresAt: { $gt: new Date(0), $lte: now },
      },
      {
        $set: {
          status: "ended",
          endedAt: now,
          endedBy: null,
          endReason: doc.activeOwnerId === localOwnerId ? "peer_disconnected" : "server_interrupted",
          activeOwnerId: "",
          activeLeaseExpiresAt: null,
        },
      },
      { returnDocument: "after" }
    );
    if (updated) {
      recovered.push(updated);
    }
  }
  return recovered;
}

async function authorizeCallSignaling({ callId, userId, socketDeviceId = "" }) {
  if (!validateObjectId(userId)) {
    return { ok: false, code: "UNAUTHENTICATED", error: "Authenticated user required." };
  }
  if (!validateObjectId(callId)) {
    return { ok: false, code: "CALL_NOT_FOUND", error: "Invalid call session ID." };
  }

  const session = await CallSession.findById(callId);
  if (!session) {
    return { ok: false, code: "CALL_NOT_FOUND", error: "Call session not found." };
  }

  const isCaller = Boolean(session.callerId) && String(session.callerId) === String(userId);
  const isCallee = Boolean(session.calleeId) && String(session.calleeId) === String(userId);
  if (!isCaller && !isCallee) {
    return {
      ok: false,
      code: "NOT_CALL_PARTICIPANT",
      error: "You are not a participant in this call.",
    };
  }

  if (session.status !== "accepted") {
    return {
      ok: false,
      code: session.status === "missed" ? "CALL_EXPIRED" : "INVALID_CALL_STATE",
      error: `Cannot exchange media signaling while call is '${session.status}'.`,
    };
  }

  const expectedDeviceId = isCaller
    ? session.callerDeviceId || ""
    : session.calleeDeviceId || "";
  if (expectedDeviceId && socketDeviceId !== expectedDeviceId) {
    return {
      ok: false,
      code: "NOT_ACTIVE_ENDPOINT",
      error: "Only the active call endpoint device may negotiate media.",
    };
  }

  return {
    ok: true,
    session,
    senderUserId: String(userId),
    targetIsAi: session.callerType === "ai",
    recipientUserId: isCaller
      ? String(session.calleeId)
      : (session.callerId ? String(session.callerId) : null),
  };
}

function resolveCallViewerRole(session, viewerUserId) {
  const viewerStr = String(viewerUserId || "");
  if (session?.callerType === "ai") {
    if (session.onBehalfOfUserId && String(session.onBehalfOfUserId) === viewerStr) {
      return "sponsor";
    }
    if (session.calleeId && String(session.calleeId) === viewerStr) {
      return "recipient";
    }
    return null;
  }
  if (session?.callerId && String(session.callerId) === viewerStr) {
    return "caller";
  }
  if (session?.calleeId && String(session.calleeId) === viewerStr) {
    return "callee";
  }
  return null;
}

function serializeCallWithSchedule(session, viewerUserId, scheduledMap = null) {
  const base = getSafeCallSession(session);
  const viewerRole = resolveCallViewerRole(session, viewerUserId);
  let scheduledCall = null;

  if (session?.callerType === "ai" && session?.scheduledAiCallId && scheduledMap) {
    const schedDoc = scheduledMap.get(String(session.scheduledAiCallId));
    if (schedDoc) {
      if (
        viewerRole === "sponsor" &&
        String(schedDoc.senderId || "") === String(viewerUserId || "")
      ) {
        scheduledCall = getSafeScheduledAiCall(schedDoc, { viewerRole: "sender" });
      } else if (
        viewerRole === "recipient" &&
        String(schedDoc.recipientId || "") === String(viewerUserId || "") &&
        RECIPIENT_VISIBLE_STATUSES.has(schedDoc.status)
      ) {
        scheduledCall = getSafeScheduledAiCall(schedDoc, { viewerRole: "recipient" });
      }
    }
  }

  return {
    ...base,
    viewerRole,
    scheduledCall,
  };
}

async function loadScheduledCallsByIds(sessions = []) {
  const schedIds = [
    ...new Set(
      (sessions || [])
        .filter((s) => s?.callerType === "ai" && s?.scheduledAiCallId)
        .map((s) => validateObjectId(s.scheduledAiCallId))
        .filter(Boolean)
    ),
  ];
  const scheduledMap = new Map();
  if (schedIds.length === 0) {
    return scheduledMap;
  }
  const schedQuery = ScheduledAiCall.find({ _id: { $in: schedIds } });
  const projectedQuery =
    schedQuery && typeof schedQuery.select === "function"
      ? schedQuery.select("-leaseOwner -leaseExpiresAt -idempotencyKey -cancelledBy -nextRetryAt")
      : schedQuery;
  const schedDocs =
    projectedQuery && typeof projectedQuery.lean === "function"
      ? await projectedQuery.lean()
      : await projectedQuery;
  for (const doc of schedDocs || []) {
    if (doc?._id) {
      scheduledMap.set(String(doc._id), doc);
    }
  }
  return scheduledMap;
}

async function getUserCallHistory({
  userId,
  limit = CALL_HISTORY_DEFAULT_LIMIT,
  beforeDate = null,
  beforeId = null,
  callerType = "all",
  status = "",
}) {
  const safeLimit =
    typeof limit === "number" && Number.isFinite(limit) && limit >= 1
      ? Math.min(Math.floor(limit), CALL_HISTORY_MAX_LIMIT)
      : CALL_HISTORY_DEFAULT_LIMIT;

  const cleanUserId = validateObjectId(userId);
  if (!cleanUserId) {
    return { calls: [], limit: safeLimit, hasMore: false, nextCursor: null };
  }

  const normalizedCallerType =
    callerType === undefined || callerType === null || callerType === ""
      ? "all"
      : String(callerType).trim().toLowerCase();
  if (!VALID_HISTORY_CALLER_TYPES.has(normalizedCallerType)) {
    return { calls: [], limit: safeLimit, hasMore: false, nextCursor: null };
  }

  const normalizedStatus =
    status === undefined || status === null ? "" : String(status).trim().toLowerCase();
  if (normalizedStatus && !VALID_HISTORY_STATUSES.has(normalizedStatus)) {
    return { calls: [], limit: safeLimit, hasMore: false, nextCursor: null };
  }

  let safeBeforeDate = null;
  if (beforeDate !== null && beforeDate !== undefined) {
    if (!(beforeDate instanceof Date) || Number.isNaN(beforeDate.getTime())) {
      return { calls: [], limit: safeLimit, hasMore: false, nextCursor: null };
    }
    safeBeforeDate = beforeDate;
  }

  let safeBeforeId = null;
  if (beforeId !== null && beforeId !== undefined && beforeId !== "") {
    if (!safeBeforeDate) {
      return { calls: [], limit: safeLimit, hasMore: false, nextCursor: null };
    }
    const validId = validateObjectId(beforeId);
    if (!validId) {
      return { calls: [], limit: safeLimit, hasMore: false, nextCursor: null };
    }
    safeBeforeId = validId;
  }

  const participantFilter = {
    $or: [
      { callerId: cleanUserId },
      { calleeId: cleanUserId },
      { onBehalfOfUserId: cleanUserId },
    ],
  };
  const extraClauses = [];

  if (normalizedCallerType === "human") {
    extraClauses.push({
      $or: [{ callerType: "human" }, { callerType: { $exists: false } }],
    });
  } else if (normalizedCallerType === "ai") {
    extraClauses.push({ callerType: "ai" });
  }

  if (normalizedStatus) {
    extraClauses.push({ status: normalizedStatus });
  }

  if (safeBeforeDate) {
    if (safeBeforeId) {
      extraClauses.push({ initiatedAt: { $lte: safeBeforeDate } });
      extraClauses.push({
        $or: [
          { initiatedAt: { $lt: safeBeforeDate } },
          { initiatedAt: safeBeforeDate, _id: { $lt: safeBeforeId } },
        ],
      });
    } else {
      extraClauses.push({ initiatedAt: { $lt: safeBeforeDate } });
    }
  }

  const filter =
    extraClauses.length === 0 ? participantFilter : { $and: [participantFilter, ...extraClauses] };

  const docs = await CallSession.find(filter)
    .sort({ initiatedAt: -1, _id: -1 })
    .limit(safeLimit + 1)
    .lean();

  const safeDocs = Array.isArray(docs) ? docs : [];
  const hasMore = safeDocs.length > safeLimit;
  const pageDocs = hasMore ? safeDocs.slice(0, safeLimit) : safeDocs;
  const scheduledMap = await loadScheduledCallsByIds(pageDocs);
  const calls = pageDocs.map((doc) => serializeCallWithSchedule(doc, cleanUserId, scheduledMap));
  const lastDoc = pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : null;
  const nextCursor =
    hasMore && lastDoc ? encodeCallHistoryCursor(lastDoc.initiatedAt, lastDoc._id) : null;

  return {
    calls,
    limit: safeLimit,
    hasMore,
    nextCursor,
  };
}

async function getAuthorizedCallDetail({ callId, userId }) {
  if (!validateObjectId(userId)) {
    return {
      ok: false,
      statusCode: 401,
      code: "UNAUTHENTICATED",
      error: "Authenticated user required.",
    };
  }
  const cleanCallId = validateObjectId(callId);
  if (!cleanCallId) {
    return {
      ok: false,
      statusCode: 400,
      code: "INVALID_CALL_ID",
      error: "Invalid call session ID.",
    };
  }

  const found = CallSession.findById(cleanCallId);
  const session =
    found && typeof found.lean === "function" ? await found.lean() : await found;
  if (!session) {
    return {
      ok: false,
      statusCode: 404,
      code: "CALL_NOT_FOUND",
      error: "Call session not found.",
    };
  }

  const viewerRole = resolveCallViewerRole(session, userId);
  if (!viewerRole) {
    return {
      ok: false,
      statusCode: 404,
      code: "CALL_NOT_FOUND",
      error: "Call session not found.",
    };
  }

  const scheduledMap = await loadScheduledCallsByIds([session]);
  const call = serializeCallWithSchedule(session, userId, scheduledMap);
  return {
    ok: true,
    viewerRole,
    call,
  };
}

module.exports = {
  DEFAULT_CALL_INVITE_TIMEOUT_MS,
  MIN_CALL_INVITE_TIMEOUT_MS,
  MAX_CALL_INVITE_TIMEOUT_MS,
  CALL_HISTORY_DEFAULT_LIMIT,
  CALL_HISTORY_MAX_LIMIT,
  DEFAULT_ACCEPTED_CALL_LEASE_MS,
  MIN_ACCEPTED_CALL_LEASE_MS,
  MAX_ACCEPTED_CALL_LEASE_MS,
  getCallInviteTimeoutMs,
  encodeCallHistoryCursor,
  decodeCallHistoryCursor,
  getSafeCallSession,
  validateInvitePayload,
  validateCallActionPayload,
  validateHangupPayload,
  parseCallHistoryQuery,
  expireSingleSessionIfDue,
  expireTimedOutCallSessions,
  recoverOrphanedAcceptedCallSessions,
  renewAcceptedCallLeases,
  markCallSessionConnected,
  confirmCallMediaConnected,
  findRingingSessionsForUser,
  getPendingIncomingCallsForUser,
  abandonRingingSessionByDisconnect,
  createCallInvitation,
  createAiCallInvitation,
  acceptCallInvitation,
  rejectCallInvitation,
  cancelCallInvitation,
  cancelAiCallInvitation,
  hangupCallSession,
  terminateAiCallSession,
  authorizeCallSignaling,
  getUserCallHistory,
  getAuthorizedCallDetail,
};
