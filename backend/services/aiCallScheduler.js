const User = require("../models/User");
const ScheduledAiCall = require("../models/ScheduledAiCall");
const AiCallPreferences = require("../models/AiCallPreferences");
const { formatPublicTag, isDuplicateKeyError, validateTag } = require("./identity");
const {
  CONTROL_CHARS_REGEX,
  PENDING_SCHEDULED_AI_STATUSES,
  SCHEDULED_AI_CALL_STATUSES,
  isLegalScheduledTransition,
  parseScheduledLocalDateTime,
  validateAiAgentOptions,
  validateScheduledAiInstructions,
  zonedLocalDateTimeToUtc,
} = require("./aiCallValidation");
const {
  isWithinQuietHours,
  checkRecipientConsent,
  getRecipientUtcDayBounds,
} = require("./aiCallConsent");
const {
  isPlainObject,
  hasDangerousKeys,
  validateObjectId,
  withScheduleLocks,
} = require("./aiCallLocks");
const {
  DEFAULT_MAX_CALLS_PER_DAY,
  MAX_PREFERENCE_LIST_LENGTH,
  getSafeAiCallPreferences,
  migrateLegacyDefaultAiPreferences,
  getRecipientAiCallPreferences,
  updateRecipientAiCallPreferences,
} = require("./aiCallPreferences");

const DEFAULT_LEASE_DURATION_MS = 60_000;
const MAX_PENDING_CALLS_PER_SENDER = 20;
const MAX_PENDING_CALLS_PER_PAIR = 3;
const RECIPIENT_VISIBLE_STATUSES = new Set([
  "waiting_for_media_agent",
  "initiating",
  "ringing",
  "active",
  "completed",
  "missed",
  "rejected",
]);
const ALLOWED_TRANSITION_PATCH_KEYS = new Set([
  "failureCode",
  "failureReason",
  "callSessionId",
  "nextRetryAt",
  "outcome",
  "cancelledAt",
  "cancelledBy",
]);

function getSafeScheduledAiCall(doc, { viewerRole = "recipient" } = {}) {
  const senderId = doc.senderId ? String(doc.senderId) : null;
  const recipientId = doc.recipientId ? String(doc.recipientId) : null;
  const senderTag = doc.senderTagSnapshot || null;
  const recipientTag = doc.recipientTagSnapshot || null;

  const base = {
    id: doc._id.toString(),
    senderId,
    recipientId,
    sender: {
      id: senderId,
      tag: senderTag,
      displayTag: senderTag ? formatPublicTag(senderTag) : null,
    },
    recipient: {
      id: recipientId,
      tag: recipientTag,
      displayTag: recipientTag ? formatPublicTag(recipientTag) : null,
    },
    aiAgent: {
      agentKey: doc.aiAgent?.agentKey || "callbuddy_ai",
      displayName: doc.aiAgent?.displayName || "CallBuddy AI",
      mode: doc.aiAgent?.mode || "scripted_reminder",
      voiceId: doc.aiAgent?.voiceId || "default",
    },
    category: doc.category || "reminder",
    scheduledAtUtc: doc.scheduledAtUtc ? new Date(doc.scheduledAtUtc).toISOString() : null,
    timezone: doc.timezone,
    localDateTime: doc.localDateTime,
    status: doc.status,
    attemptCount: doc.attemptCount || 0,
    maxAttempts: doc.maxAttempts || 3,
    callSessionId: doc.callSessionId ? String(doc.callSessionId) : null,
    executedAt: doc.executedAt ? new Date(doc.executedAt).toISOString() : null,
    completedAt: doc.completedAt ? new Date(doc.completedAt).toISOString() : null,
    cancelledAt: doc.cancelledAt ? new Date(doc.cancelledAt).toISOString() : null,
    failureCode: doc.failureCode || "",
    failureReason: doc.failureReason || "",
    outcome: {
      summary: doc.outcome?.summary || "",
      resultStatus: doc.outcome?.resultStatus || "",
      durationSeconds: doc.outcome?.durationSeconds || 0,
    },
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
  };

  // Preserve sender instruction privacy from recipients and callers by default (fail-closed)
  if (viewerRole === "sender" || viewerRole === "worker") {
    base.instructions = doc.instructions;
  }

  return base;
}

async function createScheduledAiCall({
  senderId,
  recipientTag,
  expectedRecipientId,
  expectedRecipientName,
  date,
  time,
  scheduledLocalDateTime,
  timezone,
  instructions,
  mode,
  category,
  voiceId,
  idempotencyKey,
  now = new Date(),
  minLeadMs,
}) {
  if (!validateObjectId(senderId)) {
    return { ok: false, code: "UNAUTHENTICATED", error: "Authenticated sender required." };
  }

  const tagCheck = validateTag(recipientTag);
  if (!tagCheck.valid) {
    return { ok: false, code: "INVALID_TARGET", error: tagCheck.error };
  }

  const dateTimeCheck = parseScheduledLocalDateTime({ date, time, scheduledLocalDateTime });
  if (!dateTimeCheck.valid) {
    return { ok: false, code: dateTimeCheck.code, error: dateTimeCheck.error };
  }

  const timeCheck = zonedLocalDateTimeToUtc({
    date: dateTimeCheck.date,
    time: dateTimeCheck.time,
    timezone,
    now,
    ...(Number.isFinite(minLeadMs) ? { minLeadMs } : {}),
  });
  if (!timeCheck.valid) {
    return { ok: false, code: timeCheck.code, error: timeCheck.error };
  }

  const instructionCheck = validateScheduledAiInstructions(instructions);
  if (!instructionCheck.valid) {
    return { ok: false, code: instructionCheck.code, error: instructionCheck.error };
  }

  const agentCheck = validateAiAgentOptions({ mode, category, voiceId });
  if (!agentCheck.valid) {
    return { ok: false, code: agentCheck.code, error: agentCheck.error };
  }

  let cleanIdemKey;
  if (idempotencyKey !== undefined && idempotencyKey !== null && String(idempotencyKey).trim() !== "") {
    if (typeof idempotencyKey !== "string" || idempotencyKey.trim().length > 64) {
      return {
        ok: false,
        code: "INVALID_IDEMPOTENCY_KEY",
        error: "idempotencyKey must be a string of 64 characters or fewer.",
      };
    }
    cleanIdemKey = idempotencyKey.trim();
  }

  const [senderUser, recipientUser] = await Promise.all([
    User.findById(senderId).select("_id name tag").lean(),
    User.findOne({ tag: tagCheck.tag }).select("_id name tag").lean(),
  ]);

  if (!senderUser) {
    return { ok: false, code: "UNAUTHENTICATED", error: "Sender account not found." };
  }
  if (!recipientUser) {
    return { ok: false, code: "INVALID_TARGET", error: "No CallBuddy user found for that @tag." };
  }
  if ((expectedRecipientId !== undefined && String(recipientUser._id) !== expectedRecipientId) ||
      (expectedRecipientName !== undefined && (recipientUser.name || "") !== expectedRecipientName)) {
    return { ok: false, code: "INVALID_TARGET", error: "The recipient changed. Review a new preview before confirming." };
  }
  if (String(senderUser._id) === String(recipientUser._id)) {
    return { ok: false, code: "SELF_CALL", error: "You cannot schedule an AI call to yourself." };
  }

  function replay(existing) {
    if (String(existing.recipientId) !== String(recipientUser._id)) {
      return { ok: false, code: "INVALID_TARGET", error: "Request already used for another recipient." };
    }
    return { ok: true, deduplicated: true, scheduledCall: existing };
  }

  return withScheduleLocks(
    [`sender:${senderUser._id}`, `recipient:${recipientUser._id}`],
    async () => {
      if (cleanIdemKey) {
        const existingIdem = await ScheduledAiCall.findOne({
          senderId: senderUser._id,
          idempotencyKey: cleanIdemKey,
        });
        if (existingIdem) return replay(existingIdem);
      }

      const [senderPendingCount, pairPendingCount, recipientPrefs] = await Promise.all([
        ScheduledAiCall.countDocuments({
          senderId: senderUser._id,
          status: { $in: PENDING_SCHEDULED_AI_STATUSES },
        }),
        ScheduledAiCall.countDocuments({
          senderId: senderUser._id,
          recipientId: recipientUser._id,
          status: { $in: PENDING_SCHEDULED_AI_STATUSES },
        }),
        AiCallPreferences.findOne({ userId: recipientUser._id }).lean(),
      ]);

      if (senderPendingCount >= MAX_PENDING_CALLS_PER_SENDER) {
        return {
          ok: false,
          code: "SENDER_SCHEDULE_LIMIT",
          error: "You have reached the maximum number of pending scheduled AI calls.",
        };
      }

      if (pairPendingCount >= MAX_PENDING_CALLS_PER_PAIR) {
        return {
          ok: false,
          code: "PAIR_SCHEDULE_LIMIT",
          error: "You already have too many pending AI calls scheduled for this recipient.",
        };
      }

      const recipientTz =
        recipientPrefs?.timezone || recipientPrefs?.quietHours?.timezone || timeCheck.value.timezone;
      const { startUtc, endUtc } = getRecipientUtcDayBounds(timeCheck.value.scheduledAtUtc, recipientTz);
      const recipientDailyCount = await ScheduledAiCall.countDocuments({
        recipientId: recipientUser._id,
        scheduledAtUtc: { $gte: startUtc, $lt: endUtc },
        status: { $nin: ["cancelled", "failed"] },
      });

      const consentCheck = checkRecipientConsent({
        preferences: recipientPrefs,
        senderId: senderUser._id,
        recipientId: recipientUser._id,
        category: agentCheck.value.category,
        scheduledAtUtc: timeCheck.value.scheduledAtUtc,
        recipientDailyCount,
      });

      if (!consentCheck.allowed) {
        return { ok: false, code: consentCheck.code, error: consentCheck.error };
      }

      try {
        const created = await ScheduledAiCall.create({
          senderId: senderUser._id,
          recipientId: recipientUser._id,
          senderTagSnapshot: senderUser.tag || "",
          recipientTagSnapshot: recipientUser.tag || "",
          aiAgent: {
            agentKey: agentCheck.value.agentKey,
            displayName: agentCheck.value.displayName,
            mode: agentCheck.value.mode,
            voiceId: agentCheck.value.voiceId,
          },
          category: agentCheck.value.category,
          instructions: instructionCheck.instructions,
          scheduledAtUtc: timeCheck.value.scheduledAtUtc,
          timezone: timeCheck.value.timezone,
          localDateTime: timeCheck.value.localDateTime,
          status: "scheduled",
          ...(cleanIdemKey ? { idempotencyKey: cleanIdemKey } : {}),
        });

        return {
          ok: true,
          deduplicated: false,
          scheduledCall: created,
        };
      } catch (error) {
        if (cleanIdemKey && isDuplicateKeyError(error)) {
          const raced = await ScheduledAiCall.findOne({
            senderId: senderUser._id,
            idempotencyKey: cleanIdemKey,
          });
          if (raced) return replay(raced);
        }
        throw error;
      }
    }
  );
}

/**
 * Atomically claims one due scheduled AI call (or expired recoverable lease) for a worker.
 */
async function claimDueScheduledAiCall({
  workerId,
  leaseDurationMs = DEFAULT_LEASE_DURATION_MS,
  now = new Date(),
  filter: extraFilter = null,
}) {
  if (!workerId || typeof workerId !== "string" || !workerId.trim()) {
    throw new Error("Non-empty workerId is required to claim due scheduled AI calls.");
  }
  if (!Number.isFinite(leaseDurationMs) || leaseDurationMs <= 0) {
    throw new Error("leaseDurationMs must be a positive number.");
  }

  const leaseUntil = new Date(now.getTime() + leaseDurationMs);
  const scopeClause =
    isPlainObject(extraFilter) && !hasDangerousKeys(extraFilter) ? [extraFilter] : [];

  const filter = {
    $and: [
      {
        $or: [
          {
            status: "scheduled",
            scheduledAtUtc: { $lte: now },
            $and: [
              { $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: now } }] },
              { $or: [{ nextRetryAt: null }, { nextRetryAt: { $lte: now } }] },
            ],
            $expr: { $lt: ["$attemptCount", "$maxAttempts"] },
          },
          {
            status: "queued",
            leaseExpiresAt: { $lte: now },
            $or: [{ nextRetryAt: null }, { nextRetryAt: { $lte: now } }],
            $expr: { $lt: ["$attemptCount", "$maxAttempts"] },
          },
        ],
      },
      ...scopeClause,
    ],
  };

  return ScheduledAiCall.findOneAndUpdate(
    filter,
    {
      $set: {
        status: "queued",
        leaseOwner: workerId.trim().slice(0, 128),
        leaseExpiresAt: leaseUntil,
      },
      $inc: {
        attemptCount: 1,
      },
    },
    {
      sort: { scheduledAtUtc: 1, _id: 1 },
      returnDocument: "after",
    }
  );
}

async function claimDueScheduledAiCalls({
  workerId,
  limit = 10,
  leaseDurationMs = DEFAULT_LEASE_DURATION_MS,
  now = new Date(),
  filter = null,
}) {
  const safeLimit = Math.min(Math.max(1, Number.isInteger(limit) ? limit : 10), 100);
  const claimed = [];
  for (let i = 0; i < safeLimit; i += 1) {
    const doc = await claimDueScheduledAiCall({ workerId, leaseDurationMs, now, filter });
    if (!doc) break;
    claimed.push(doc);
  }
  return claimed;
}

/**
 * Fails queued/scheduled retries whose max attempts are exhausted or initiating leases
 * that expired due to worker crash before CallSession setup completed.
 */
async function failExhaustedStaleScheduledCalls({ now = new Date(), filter: extraFilter = null } = {}) {
  const scopeClause =
    isPlainObject(extraFilter) && !hasDangerousKeys(extraFilter) ? [extraFilter] : [];

  const [exhaustedRetriesRes, staleInitiatingRes] = await Promise.all([
    ScheduledAiCall.updateMany(
      {
        $and: [
          {
            $or: [
              { status: "queued", leaseExpiresAt: { $lte: now } },
              {
                status: "scheduled",
                scheduledAtUtc: { $lte: now },
                $or: [{ nextRetryAt: null }, { nextRetryAt: { $lte: now } }],
              },
            ],
            $expr: { $gte: ["$attemptCount", "$maxAttempts"] },
          },
          ...scopeClause,
        ],
      },
      {
        $set: {
          status: "failed",
          leaseOwner: "",
          leaseExpiresAt: null,
          completedAt: now,
          failureCode: "WORKER_LEASE_EXHAUSTED",
          failureReason: "Scheduled AI call exceeded maximum worker retry attempts.",
        },
      }
    ),
    ScheduledAiCall.updateMany(
      {
        $and: [
          {
            status: "initiating",
            leaseExpiresAt: { $ne: null, $lte: now },
          },
          ...scopeClause,
        ],
      },
      {
        $set: {
          status: "failed",
          leaseOwner: "",
          leaseExpiresAt: null,
          completedAt: now,
          failureCode: "INITIATION_LEASE_EXPIRED",
          failureReason: "Scheduled AI call worker timed out during outbound initiation.",
        },
      }
    ),
  ]);

  return {
    matchedCount: (exhaustedRetriesRes.matchedCount || 0) + (staleInitiatingRes.matchedCount || 0),
    modifiedCount: (exhaustedRetriesRes.modifiedCount || 0) + (staleInitiatingRes.modifiedCount || 0),
  };
}

/**
 * Reconciles orphaned in-flight ringing/active ScheduledAiCall rows left behind after a server crash/restart.
 */
async function recoverOrphanedAiCallsOnStartup({ now = new Date() } = {}) {
  const res = await ScheduledAiCall.updateMany(
    {
      status: { $in: ["initiating", "ringing", "active"] },
    },
    {
      $set: {
        status: "failed",
        leaseOwner: "",
        leaseExpiresAt: null,
        completedAt: now,
        failureCode: "SERVER_RESTART_INTERRUPTED",
        failureReason: "In-flight AI call was interrupted by a server restart.",
        "outcome.resultStatus": "failed",
        "outcome.summary": "Interrupted by server restart.",
      },
    }
  );
  return {
    matchedCount: res.matchedCount || 0,
    modifiedCount: res.modifiedCount || 0,
  };
}

/**
 * Revalidates recipient consent right before initiating outbound AI call delivery.
 */
async function revalidateConsentForExecution(scheduledCallDoc, { now = new Date() } = {}) {
  const recipientPrefs = await AiCallPreferences.findOne({
    userId: scheduledCallDoc.recipientId,
  }).lean();

  const recipientTz =
    recipientPrefs?.timezone ||
    recipientPrefs?.quietHours?.timezone ||
    scheduledCallDoc.timezone ||
    "UTC";
  const { startUtc, endUtc } = getRecipientUtcDayBounds(now, recipientTz);
  const completedTodayCount = await ScheduledAiCall.countDocuments({
    _id: { $ne: scheduledCallDoc._id },
    recipientId: scheduledCallDoc.recipientId,
    status: {
      $in: [
        "waiting_for_media_agent",
        "initiating",
        "ringing",
        "active",
        "completed",
        "missed",
        "rejected",
      ],
    },
    executedAt: { $gte: startUtc, $lt: endUtc },
  });

  return checkRecipientConsent({
    preferences: recipientPrefs,
    senderId: scheduledCallDoc.senderId,
    recipientId: scheduledCallDoc.recipientId,
    category: scheduledCallDoc.category || "reminder",
    scheduledAtUtc: now,
    recipientDailyCount: completedTodayCount,
  });
}

async function transitionScheduledAiCall({
  callId,
  fromStatus,
  toStatus,
  leaseOwner = null,
  patch = {},
  now = new Date(),
}) {
  if (!validateObjectId(callId)) {
    return { ok: false, code: "SCHEDULE_NOT_FOUND", error: "Invalid scheduled call ID." };
  }
  if (!isLegalScheduledTransition(fromStatus, toStatus)) {
    return {
      ok: false,
      code: "INVALID_CALL_STATE",
      error: `Cannot transition scheduled AI call from '${fromStatus}' to '${toStatus}'.`,
    };
  }

  const filter = {
    _id: callId,
    status: fromStatus,
    ...(leaseOwner
      ? {
          leaseOwner,
          $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $gt: now } }],
        }
      : {}),
  };

  const safePatch = {};
  if (isPlainObject(patch)) {
    for (const [key, value] of Object.entries(patch)) {
      if (ALLOWED_TRANSITION_PATCH_KEYS.has(key) && value !== undefined) {
        safePatch[key] = value;
      }
    }
  }

  const clearLease = [
    "completed",
    "cancelled",
    "missed",
    "rejected",
    "failed",
    "scheduled",
    "waiting_for_media_agent",
  ].includes(toStatus);
  const updateSet = {
    ...safePatch,
    status: toStatus,
    ...(clearLease ? { leaseOwner: "", leaseExpiresAt: null } : {}),
    ...(toStatus === "initiating" || toStatus === "waiting_for_media_agent"
      ? { executedAt: now }
      : {}),
    ...(toStatus === "cancelled" && !safePatch.cancelledAt ? { cancelledAt: now } : {}),
    ...(["completed", "missed", "rejected", "failed"].includes(toStatus) ? { completedAt: now } : {}),
  };

  const updated = await ScheduledAiCall.findOneAndUpdate(
    filter,
    { $set: updateSet },
    { returnDocument: "after", runValidators: true }
  );

  if (!updated) {
    return {
      ok: false,
      code: "INVALID_CALL_STATE",
      error: "Scheduled call state or worker lease changed concurrently.",
    };
  }

  return { ok: true, scheduledCall: updated };
}

async function cancelScheduledAiCall({
  callId,
  actorUserId,
  reason = "Sender cancelled scheduled AI call.",
  now = new Date(),
}) {
  if (!validateObjectId(actorUserId)) {
    return { ok: false, code: "UNAUTHENTICATED", error: "Authenticated user required." };
  }
  if (!validateObjectId(callId)) {
    return { ok: false, code: "INVALID_CALL_ID", error: "Invalid scheduled call ID." };
  }

  const existing = await ScheduledAiCall.findById(callId);
  if (!existing) {
    return { ok: false, code: "SCHEDULE_NOT_FOUND", error: "Scheduled AI call not found." };
  }

  if (String(existing.senderId) !== String(actorUserId)) {
    return {
      ok: false,
      code: "NOT_SCHEDULE_OWNER",
      error: "Only the user who scheduled this AI call may cancel it.",
    };
  }

  if (!PENDING_SCHEDULED_AI_STATUSES.includes(existing.status)) {
    return {
      ok: false,
      code: "INVALID_CALL_STATE",
      error: `Cannot cancel call in '${existing.status}' state.`,
    };
  }

  const sanitizeReason = String(reason || "Cancelled")
    .replace(new RegExp(CONTROL_CHARS_REGEX.source, "g"), " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);

  const cancelled = await ScheduledAiCall.findOneAndUpdate(
    {
      _id: callId,
      senderId: actorUserId,
      status: { $in: PENDING_SCHEDULED_AI_STATUSES },
    },
    {
      $set: {
        status: "cancelled",
        leaseOwner: "",
        leaseExpiresAt: null,
        cancelledAt: now,
        cancelledBy: actorUserId,
        failureCode: "CANCELLED_BY_SENDER",
        failureReason: sanitizeReason || "Cancelled",
        "outcome.resultStatus": "cancelled",
      },
    },
    { returnDocument: "after", runValidators: true }
  );

  if (!cancelled) {
    return {
      ok: false,
      code: "INVALID_CALL_STATE",
      error: "Scheduled AI call could not be cancelled in its current state.",
    };
  }

  return { ok: true, scheduledCall: cancelled };
}

async function listSenderScheduledAiCalls({
  senderId,
  status,
  page = 1,
  limit = 20,
}) {
  const cleanSenderId = validateObjectId(senderId);
  if (!cleanSenderId) {
    return { ok: false, statusCode: 401, code: "UNAUTHENTICATED", error: "Authenticated sender required." };
  }

  const parsedPage = Number.isInteger(Number(page)) && Number(page) >= 1 ? Number(page) : 1;
  const parsedLimit = Math.min(
    Math.max(1, Number.isInteger(Number(limit)) ? Number(limit) : 20),
    50
  );

  const query = { senderId: cleanSenderId };
  if (status !== undefined && status !== "") {
    if (typeof status !== "string" || !SCHEDULED_AI_CALL_STATUSES.includes(status.trim())) {
      return {
        ok: false,
        statusCode: 400,
        code: "INVALID_STATUS_FILTER",
        error: "Invalid scheduled call status filter.",
      };
    }
    query.status = status.trim();
  }

  const skip = (parsedPage - 1) * parsedLimit;
  const [docs, total] = await Promise.all([
    ScheduledAiCall.find(query)
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(parsedLimit)
      .lean(),
    ScheduledAiCall.countDocuments(query),
  ]);

  return {
    ok: true,
    items: docs.map((doc) => getSafeScheduledAiCall(doc, { viewerRole: "sender" })),
    total,
    page: parsedPage,
    limit: parsedLimit,
    hasMore: skip + docs.length < total,
  };
}

async function getAuthorizedScheduledAiCallById({ callId, actorUserId }) {
  const cleanActorId = validateObjectId(actorUserId);
  if (!cleanActorId) {
    return { ok: false, statusCode: 401, code: "UNAUTHENTICATED", error: "Authenticated user required." };
  }
  const cleanCallId = validateObjectId(callId);
  if (!cleanCallId) {
    return { ok: false, statusCode: 400, code: "INVALID_CALL_ID", error: "Invalid scheduled call ID." };
  }

  const doc = await ScheduledAiCall.findById(cleanCallId).lean();
  if (!doc) {
    return { ok: false, statusCode: 404, code: "SCHEDULE_NOT_FOUND", error: "Scheduled AI call not found." };
  }

  if (String(doc.senderId) === cleanActorId) {
    return {
      ok: true,
      viewerRole: "sender",
      scheduledCall: getSafeScheduledAiCall(doc, { viewerRole: "sender" }),
    };
  }

  if (String(doc.recipientId) === cleanActorId && RECIPIENT_VISIBLE_STATUSES.has(doc.status)) {
    return {
      ok: true,
      viewerRole: "recipient",
      scheduledCall: getSafeScheduledAiCall(doc, { viewerRole: "recipient" }),
    };
  }

  return { ok: false, statusCode: 404, code: "SCHEDULE_NOT_FOUND", error: "Scheduled AI call not found." };
}

module.exports = {
  DEFAULT_LEASE_DURATION_MS,
  MAX_PENDING_CALLS_PER_SENDER,
  MAX_PENDING_CALLS_PER_PAIR,
  DEFAULT_MAX_CALLS_PER_DAY,
  MAX_PREFERENCE_LIST_LENGTH,
  RECIPIENT_VISIBLE_STATUSES,
  validateObjectId,
  withScheduleLocks,
  getSafeAiCallPreferences,
  getSafeScheduledAiCall,
  getRecipientUtcDayBounds,
  isWithinQuietHours,
  checkRecipientConsent,
  migrateLegacyDefaultAiPreferences,
  getRecipientAiCallPreferences,
  updateRecipientAiCallPreferences,
  createScheduledAiCall,
  listSenderScheduledAiCalls,
  getAuthorizedScheduledAiCallById,
  claimDueScheduledAiCall,
  claimDueScheduledAiCalls,
  failExhaustedStaleScheduledCalls,
  recoverOrphanedAiCallsOnStartup,
  revalidateConsentForExecution,
  transitionScheduledAiCall,
  cancelScheduledAiCall,
};
