const mongoose = require("mongoose");
const User = require("../models/User");
const CallSession = require("../models/CallSession");
const { formatPublicTag, isDuplicateKeyError } = require("./identity");

const DEFAULT_CALL_INVITE_TIMEOUT_MS = 30_000;
const MIN_CALL_INVITE_TIMEOUT_MS = 5_000;
const MAX_CALL_INVITE_TIMEOUT_MS = 120_000;
const CALL_HISTORY_DEFAULT_LIMIT = 20;
const CALL_HISTORY_MAX_LIMIT = 50;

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
    rejectedAt: session.rejectedAt ? new Date(session.rejectedAt).toISOString() : null,
    cancelledAt: session.cancelledAt ? new Date(session.cancelledAt).toISOString() : null,
    missedAt: session.missedAt ? new Date(session.missedAt).toISOString() : null,
    endedAt: session.endedAt ? new Date(session.endedAt).toISOString() : null,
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
    ? trimmed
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

function parseCallHistoryQuery(query = {}) {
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

  let beforeDate = null;
  if (query.before !== undefined && query.before !== null && query.before !== "") {
    if (typeof query.before !== "string") {
      return { valid: false, error: "Invalid cursor timestamp." };
    }
    const parsedDate = new Date(query.before);
    if (Number.isNaN(parsedDate.getTime())) {
      return { valid: false, error: "Invalid cursor timestamp." };
    }
    beforeDate = parsedDate;
  }

  return {
    valid: true,
    limit,
    beforeDate,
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

async function createCallInvitation({
  callerId,
  callerDeviceId = "",
  targetUserId,
  callType = "audio",
  clientRequestId,
  presenceRegistry,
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

    const calleePresence = presenceRegistry?.getUserPresence(targetUserId);
    if (!calleePresence || calleePresence.status !== "online") {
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

async function acceptCallInvitation({ callId, userId, calleeDeviceId = "", now = new Date() }) {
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

    const recipientPresence = presenceRegistry?.getUserPresence?.(String(recipientUserId));
    if (presenceRegistry && (!recipientPresence || recipientPresence.status !== "online")) {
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
  now = new Date(),
}) {
  if (!validateObjectId(callId)) {
    return { ok: false, code: "CALL_NOT_FOUND", error: "Invalid call session ID." };
  }

  const allowedStatus = targetStatus === "missed" ? "missed" : "ended";
  const updateFields = {
    status: allowedStatus,
    endedAt: now,
    endedBy: null,
    endReason: String(endReason || "ai_completed").slice(0, 64),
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

async function getUserCallHistory({ userId, limit = CALL_HISTORY_DEFAULT_LIMIT, beforeDate = null }) {
  const filter = {
    $or: [{ callerId: userId }, { calleeId: userId }],
  };
  if (beforeDate) {
    filter.initiatedAt = { $lt: beforeDate };
  }

  const docs = await CallSession.find(filter)
    .sort({ initiatedAt: -1, _id: -1 })
    .limit(limit)
    .lean();

  return docs.map(getSafeCallSession);
}

module.exports = {
  DEFAULT_CALL_INVITE_TIMEOUT_MS,
  MIN_CALL_INVITE_TIMEOUT_MS,
  MAX_CALL_INVITE_TIMEOUT_MS,
  CALL_HISTORY_DEFAULT_LIMIT,
  CALL_HISTORY_MAX_LIMIT,
  getCallInviteTimeoutMs,
  getSafeCallSession,
  validateInvitePayload,
  validateCallActionPayload,
  validateHangupPayload,
  parseCallHistoryQuery,
  expireSingleSessionIfDue,
  expireTimedOutCallSessions,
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
};
