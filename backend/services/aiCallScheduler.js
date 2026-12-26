const mongoose = require("mongoose");
const User = require("../models/User");
const ScheduledAiCall = require("../models/ScheduledAiCall");
const AiCallPreferences = require("../models/AiCallPreferences");
const { formatPublicTag, isDuplicateKeyError, validateTag } = require("./identity");
const {
  AI_CALL_CATEGORIES,
  PENDING_SCHEDULED_AI_STATUSES,
  getLocalDayKeyAndMinute,
  isLegalScheduledTransition,
  validateAiAgentOptions,
  validateScheduledAiInstructions,
  zonedLocalDateTimeToUtc,
} = require("./aiCallValidation");

const DEFAULT_LEASE_DURATION_MS = 60_000;
const MAX_PENDING_CALLS_PER_SENDER = 20;
const MAX_PENDING_CALLS_PER_PAIR = 3;
const DEFAULT_MAX_CALLS_PER_DAY = 3;

function validateObjectId(rawId) {
  return typeof rawId === "string" && mongoose.Types.ObjectId.isValid(rawId.trim())
    ? rawId.trim()
    : null;
}

function getSafeAiCallPreferences(prefDoc, fallbackUserId = null) {
  const userId = prefDoc?.userId ? String(prefDoc.userId) : fallbackUserId ? String(fallbackUserId) : null;
  return {
    userId,
    aiCallsEnabled: prefDoc?.aiCallsEnabled !== false,
    permissionMode: prefDoc?.permissionMode || "anyone",
    allowedSenderIds: Array.isArray(prefDoc?.allowedSenderIds)
      ? prefDoc.allowedSenderIds.map((id) => String(id))
      : [],
    blockedSenderIds: Array.isArray(prefDoc?.blockedSenderIds)
      ? prefDoc.blockedSenderIds.map((id) => String(id))
      : [],
    allowedCategories: Array.isArray(prefDoc?.allowedCategories)
      ? [...prefDoc.allowedCategories]
      : [...AI_CALL_CATEGORIES],
    maxCallsPerDay: Number.isFinite(prefDoc?.maxCallsPerDay)
      ? prefDoc.maxCallsPerDay
      : DEFAULT_MAX_CALLS_PER_DAY,
    quietHours: {
      enabled: Boolean(prefDoc?.quietHours?.enabled),
      startMinute: Number.isFinite(prefDoc?.quietHours?.startMinute)
        ? prefDoc.quietHours.startMinute
        : 1320,
      endMinute: Number.isFinite(prefDoc?.quietHours?.endMinute)
        ? prefDoc.quietHours.endMinute
        : 420,
      timezone: prefDoc?.quietHours?.timezone || "UTC",
    },
  };
}

function getSafeScheduledAiCall(doc, { viewerRole = "sender" } = {}) {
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

  // Preserve sender instruction privacy from unauthorized recipients prior to delivery
  if (viewerRole === "sender" || viewerRole === "worker") {
    base.instructions = doc.instructions;
  }

  return base;
}

function isWithinQuietHours(utcDate, quietHours) {
  if (!quietHours?.enabled) return false;
  const start = Number(quietHours.startMinute);
  const end = Number(quietHours.endMinute);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) {
    return false;
  }
  const { minuteOfDay } = getLocalDayKeyAndMinute(utcDate, quietHours.timezone || "UTC");
  if (start < end) {
    return minuteOfDay >= start && minuteOfDay < end;
  }
  // Overnight quiet window (e.g. 22:00 -> 07:00)
  return minuteOfDay >= start || minuteOfDay < end;
}

function checkRecipientConsent({
  preferences,
  senderId,
  recipientId,
  category = "reminder",
  scheduledAtUtc = new Date(),
  recipientDailyCount = 0,
}) {
  if (String(senderId) === String(recipientId)) {
    return { allowed: false, code: "SELF_CALL", error: "You cannot schedule an AI call to yourself." };
  }

  const normalizedPrefs = getSafeAiCallPreferences(preferences, recipientId);
  const senderStr = String(senderId);

  if (!normalizedPrefs.aiCallsEnabled || normalizedPrefs.permissionMode === "disabled") {
    return {
      allowed: false,
      code: "RECIPIENT_AI_DISABLED",
      error: "This CallBuddy user has disabled scheduled AI calls.",
    };
  }

  if (normalizedPrefs.blockedSenderIds.includes(senderStr)) {
    return {
      allowed: false,
      code: "RECIPIENT_BLOCKED_SENDER",
      error: "This recipient is not accepting AI calls from your account.",
    };
  }

  if (
    normalizedPrefs.permissionMode === "allowlist" &&
    !normalizedPrefs.allowedSenderIds.includes(senderStr)
  ) {
    return {
      allowed: false,
      code: "RECIPIENT_NOT_ALLOWLISTED",
      error: "This recipient accepts scheduled AI calls only from approved accounts.",
    };
  }

  if (
    Array.isArray(normalizedPrefs.allowedCategories) &&
    !normalizedPrefs.allowedCategories.includes(category)
  ) {
    return {
      allowed: false,
      code: "CATEGORY_NOT_ALLOWED",
      error: `This recipient does not accept '${category}' AI calls.`,
    };
  }

  if (isWithinQuietHours(scheduledAtUtc, normalizedPrefs.quietHours)) {
    return {
      allowed: false,
      code: "RECIPIENT_QUIET_HOURS",
      error: "The requested time falls within the recipient's AI call quiet hours.",
    };
  }

  if (recipientDailyCount >= normalizedPrefs.maxCallsPerDay) {
    return {
      allowed: false,
      code: "RECIPIENT_DAILY_LIMIT",
      error: "This recipient has reached their daily AI call limit for that date.",
    };
  }

  return { allowed: true };
}

function getRecipientUtcDayBounds(utcDate, recipientTimezone = "UTC") {
  const { dayKey, timezone } = getLocalDayKeyAndMinute(utcDate, recipientTimezone);
  const [y, m, d] = dayKey.split("-").map(Number);
  const nextDateObj = new Date(Date.UTC(y, m - 1, d + 1));
  const pad = (n) => String(n).padStart(2, "0");
  const nextDayKey = `${nextDateObj.getUTCFullYear()}-${pad(nextDateObj.getUTCMonth() + 1)}-${pad(
    nextDateObj.getUTCDate()
  )}`;

  const startRes = zonedLocalDateTimeToUtc({
    date: dayKey,
    time: "00:00",
    timezone,
    now: new Date(0),
    minLeadMs: -Number.MAX_SAFE_INTEGER,
    maxHorizonDays: 99999,
  });
  const endRes = zonedLocalDateTimeToUtc({
    date: nextDayKey,
    time: "00:00",
    timezone,
    now: new Date(0),
    minLeadMs: -Number.MAX_SAFE_INTEGER,
    maxHorizonDays: 99999,
  });

  return {
    startUtc: startRes.valid ? startRes.value.scheduledAtUtc : new Date(utcDate.getTime() - 43_200_000),
    endUtc: endRes.valid ? endRes.value.scheduledAtUtc : new Date(utcDate.getTime() + 43_200_000),
  };
}

async function createScheduledAiCall({
  senderId,
  recipientTag,
  date,
  time,
  timezone,
  instructions,
  mode = "scripted_reminder",
  category = "reminder",
  voiceId = "default",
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

  const timeCheck = zonedLocalDateTimeToUtc({
    date,
    time,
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

  const cleanIdemKey =
    typeof idempotencyKey === "string" && idempotencyKey.trim()
      ? idempotencyKey.trim().slice(0, 64)
      : undefined;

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
  if (String(senderUser._id) === String(recipientUser._id)) {
    return { ok: false, code: "SELF_CALL", error: "You cannot schedule an AI call to yourself." };
  }

  if (cleanIdemKey) {
    const existingIdem = await ScheduledAiCall.findOne({
      senderId: senderUser._id,
      idempotencyKey: cleanIdemKey,
    });
    if (existingIdem) {
      return {
        ok: true,
        deduplicated: true,
        scheduledCall: existingIdem,
      };
    }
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

  const recipientTz = recipientPrefs?.quietHours?.timezone || timeCheck.value.timezone;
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
      if (raced) {
        return { ok: true, deduplicated: true, scheduledCall: raced };
      }
    }
    throw error;
  }
}

/**
 * Atomically claims one due scheduled AI call (or expired recoverable lease) for a worker.
 */
async function claimDueScheduledAiCall({
  workerId,
  leaseDurationMs = DEFAULT_LEASE_DURATION_MS,
  now = new Date(),
}) {
  if (!workerId || typeof workerId !== "string") {
    throw new Error("workerId is required to claim due scheduled AI calls.");
  }

  const leaseUntil = new Date(now.getTime() + leaseDurationMs);

  const filter = {
    $and: [
      {
        $or: [
          {
            status: "scheduled",
            scheduledAtUtc: { $lte: now },
            $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: now } }],
          },
          {
            status: "queued",
            leaseExpiresAt: { $lte: now },
            $or: [{ nextRetryAt: null }, { nextRetryAt: { $lte: now } }],
            $expr: { $lt: ["$attemptCount", "$maxAttempts"] },
          },
        ],
      },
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
}) {
  const claimed = [];
  for (let i = 0; i < limit; i += 1) {
    const doc = await claimDueScheduledAiCall({ workerId, leaseDurationMs, now });
    if (!doc) break;
    claimed.push(doc);
  }
  return claimed;
}

/**
 * Fails queued calls whose lease expired and retries are exhausted so jobs never hang.
 */
async function failExhaustedStaleScheduledCalls({ now = new Date() } = {}) {
  return ScheduledAiCall.updateMany(
    {
      status: "queued",
      leaseExpiresAt: { $lte: now },
      $expr: { $gte: ["$attemptCount", "$maxAttempts"] },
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
  );
}

/**
 * Revalidates recipient consent right before initiating outbound AI call delivery.
 */
async function revalidateConsentForExecution(scheduledCallDoc, { now = new Date() } = {}) {
  const recipientPrefs = await AiCallPreferences.findOne({
    userId: scheduledCallDoc.recipientId,
  }).lean();

  const recipientTz = recipientPrefs?.quietHours?.timezone || scheduledCallDoc.timezone || "UTC";
  const { startUtc, endUtc } = getRecipientUtcDayBounds(now, recipientTz);
  const completedTodayCount = await ScheduledAiCall.countDocuments({
    _id: { $ne: scheduledCallDoc._id },
    recipientId: scheduledCallDoc.recipientId,
    status: { $in: ["initiating", "ringing", "active", "completed"] },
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
    ...(leaseOwner ? { leaseOwner } : {}),
  };

  const clearLease = ["completed", "cancelled", "missed", "rejected", "failed", "scheduled"].includes(toStatus);
  const updateSet = {
    status: toStatus,
    ...(clearLease ? { leaseOwner: "", leaseExpiresAt: null } : {}),
    ...(toStatus === "initiating" ? { executedAt: now } : {}),
    ...(["completed", "missed", "rejected", "failed"].includes(toStatus) ? { completedAt: now } : {}),
    ...patch,
  };

  const updated = await ScheduledAiCall.findOneAndUpdate(
    filter,
    { $set: updateSet },
    { returnDocument: "after" }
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
  if (!validateObjectId(callId)) {
    return { ok: false, code: "SCHEDULE_NOT_FOUND", error: "Invalid scheduled call ID." };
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
        failureReason: String(reason || "Cancelled").slice(0, 200),
      },
    },
    { returnDocument: "after" }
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

module.exports = {
  DEFAULT_LEASE_DURATION_MS,
  MAX_PENDING_CALLS_PER_SENDER,
  MAX_PENDING_CALLS_PER_PAIR,
  DEFAULT_MAX_CALLS_PER_DAY,
  getSafeAiCallPreferences,
  getSafeScheduledAiCall,
  isWithinQuietHours,
  checkRecipientConsent,
  createScheduledAiCall,
  claimDueScheduledAiCall,
  claimDueScheduledAiCalls,
  failExhaustedStaleScheduledCalls,
  revalidateConsentForExecution,
  transitionScheduledAiCall,
  cancelScheduledAiCall,
};
