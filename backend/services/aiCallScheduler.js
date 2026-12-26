const mongoose = require("mongoose");
const User = require("../models/User");
const ScheduledAiCall = require("../models/ScheduledAiCall");
const AiCallPreferences = require("../models/AiCallPreferences");
const { formatPublicTag, isDuplicateKeyError, validateTag } = require("./identity");
const {
  AI_CALL_CATEGORIES,
  AI_PERMISSION_MODES,
  PENDING_SCHEDULED_AI_STATUSES,
  SCHEDULED_AI_CALL_STATUSES,
  canonicalizeIanaTimezone,
  getLocalDayKeyAndMinute,
  isLegalScheduledTransition,
  parseScheduledLocalDateTime,
  validateAiAgentOptions,
  validateScheduledAiInstructions,
  zonedLocalDateTimeToUtc,
} = require("./aiCallValidation");

const DEFAULT_LEASE_DURATION_MS = 60_000;
const MAX_PENDING_CALLS_PER_SENDER = 20;
const MAX_PENDING_CALLS_PER_PAIR = 3;
const DEFAULT_MAX_CALLS_PER_DAY = 3;
const MAX_PREFERENCE_LIST_LENGTH = 100;
const RECIPIENT_VISIBLE_STATUSES = new Set([
  "waiting_for_media_agent",
  "initiating",
  "ringing",
  "active",
  "completed",
  "missed",
  "rejected",
]);
const ALLOWED_PREFERENCE_PATCH_KEYS = new Set([
  "aiCallsEnabled",
  "permissionMode",
  "timezone",
  "allowedSenderIds",
  "allowedSenderTags",
  "blockedSenderIds",
  "blockedSenderTags",
  "allowedCategories",
  "maxCallsPerDay",
  "quietHours",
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

const scheduleMutexQueues = new Map();

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasDangerousKeys(obj) {
  if (!isPlainObject(obj)) return false;
  return Object.keys(obj).some((k) => k.startsWith("$") || k.includes("."));
}

function validateObjectId(rawId) {
  if (rawId instanceof mongoose.Types.ObjectId) {
    return rawId.toString();
  }
  if (typeof rawId !== "string") return null;
  const str = rawId.trim();
  return /^[a-f0-9]{24}$/i.test(str) && mongoose.Types.ObjectId.isValid(str) ? str : null;
}

async function withScheduleLocks(keys, fn) {
  const uniqueKeys = [...new Set(keys.filter(Boolean))].sort();
  if (uniqueKeys.length === 0) {
    return fn();
  }

  let releaseCurrent;
  const currentGate = new Promise((resolve) => {
    releaseCurrent = resolve;
  });

  const previousChains = [];
  const tails = [];
  for (const key of uniqueKeys) {
    const prev = scheduleMutexQueues.get(key) || Promise.resolve();
    previousChains.push(prev);
    const tail = prev.then(() => currentGate);
    tails.push(tail);
    scheduleMutexQueues.set(key, tail);
  }

  await Promise.all(previousChains);
  try {
    return await fn();
  } finally {
    releaseCurrent();
    for (let i = 0; i < uniqueKeys.length; i += 1) {
      const key = uniqueKeys[i];
      if (scheduleMutexQueues.get(key) === tails[i]) {
        scheduleMutexQueues.delete(key);
      }
    }
  }
}

function getSafeAiCallPreferences(prefDoc, fallbackUserId = null, hydratedUsersById = null) {
  const userId = prefDoc?.userId ? String(prefDoc.userId) : fallbackUserId ? String(fallbackUserId) : null;
  const allowedIds = Array.isArray(prefDoc?.allowedSenderIds)
    ? prefDoc.allowedSenderIds.map((id) => String(id))
    : [];
  const blockedIds = Array.isArray(prefDoc?.blockedSenderIds)
    ? prefDoc.blockedSenderIds.map((id) => String(id))
    : [];
  const canonicalTz = prefDoc?.timezone || prefDoc?.quietHours?.timezone || "UTC";

  const mapUserProfile = (id) => {
    const profile = hydratedUsersById?.get(id);
    return {
      id,
      tag: profile?.tag || null,
      displayTag: profile?.tag ? formatPublicTag(profile.tag) : null,
      name: profile?.name || null,
    };
  };

  return {
    userId,
    // Explicit opt-in required: unconfigured users and legacy docs default to false
    aiCallsEnabled: Boolean(prefDoc && prefDoc.aiCallsEnabled === true),
    policyVersion: Number.isInteger(prefDoc?.policyVersion) ? prefDoc.policyVersion : 2,
    optInConfirmedAt: prefDoc?.optInConfirmedAt ? new Date(prefDoc.optInConfirmedAt).toISOString() : null,
    timezone: canonicalTz,
    permissionMode: prefDoc?.permissionMode || "anyone",
    allowedSenderIds: allowedIds,
    blockedSenderIds: blockedIds,
    ...(hydratedUsersById
      ? {
          allowedSenders: allowedIds.map(mapUserProfile),
          blockedSenders: blockedIds.map(mapUserProfile),
        }
      : {}),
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
      timezone: prefDoc?.quietHours?.timezone || canonicalTz,
    },
  };
}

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
      code: "AI_CALLS_DISABLED",
      error: "This recipient has not enabled scheduled AI calls.",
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

function resolveLocalMidnightUtc(dateKey, timezone, fallbackUtc) {
  for (const time of ["00:00", "01:00", "00:30"]) {
    const res = zonedLocalDateTimeToUtc({
      date: dateKey,
      time,
      timezone,
      now: new Date(0),
      minLeadMs: -Number.MAX_SAFE_INTEGER,
      maxHorizonDays: 99999,
    });
    if (res.valid) {
      return res.value.scheduledAtUtc;
    }
  }
  return fallbackUtc;
}

function getRecipientUtcDayBounds(utcDate, recipientTimezone = "UTC") {
  const { dayKey, timezone } = getLocalDayKeyAndMinute(utcDate, recipientTimezone);
  const [y, m, d] = dayKey.split("-").map(Number);
  const nextDateObj = new Date(Date.UTC(y, m - 1, d + 1));
  const pad = (n) => String(n).padStart(2, "0");
  const nextDayKey = `${nextDateObj.getUTCFullYear()}-${pad(nextDateObj.getUTCMonth() + 1)}-${pad(
    nextDateObj.getUTCDate()
  )}`;

  const startUtc = resolveLocalMidnightUtc(
    dayKey,
    timezone,
    new Date(utcDate.getTime() - 43_200_000)
  );
  const endUtc = resolveLocalMidnightUtc(
    nextDayKey,
    timezone,
    new Date(utcDate.getTime() + 43_200_000)
  );

  return { startUtc, endUtc };
}

async function createScheduledAiCall({
  senderId,
  recipientTag,
  date,
  time,
  scheduledLocalDateTime,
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
  if (String(senderUser._id) === String(recipientUser._id)) {
    return { ok: false, code: "SELF_CALL", error: "You cannot schedule an AI call to yourself." };
  }

  return withScheduleLocks(
    [`sender:${senderUser._id}`, `recipient:${recipientUser._id}`],
    async () => {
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
          if (raced) {
            return { ok: true, deduplicated: true, scheduledCall: raced };
          }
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
      ...(extraFilter && typeof extraFilter === "object" && !Array.isArray(extraFilter) ? [extraFilter] : []),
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
    extraFilter && typeof extraFilter === "object" && !Array.isArray(extraFilter) ? [extraFilter] : [];

  const [exhaustedRetriesRes, staleInitiatingRes] = await Promise.all([
    ScheduledAiCall.updateMany(
      {
        $and: [
          {
            $or: [
              {
                status: "queued",
                leaseExpiresAt: { $lte: now },
              },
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
  if (patch && typeof patch === "object" && !Array.isArray(patch)) {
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
        failureReason: String(reason || "Cancelled").slice(0, 200),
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

async function migrateLegacyDefaultAiPreferences() {
  return AiCallPreferences.updateMany(
    { policyVersion: { $exists: false } },
    {
      $set: {
        aiCallsEnabled: false,
        policyVersion: 2,
        optInConfirmedAt: null,
      },
    }
  );
}

async function hydratePreferenceProfiles(prefDoc) {
  const ids = [
    ...(Array.isArray(prefDoc?.allowedSenderIds) ? prefDoc.allowedSenderIds : []),
    ...(Array.isArray(prefDoc?.blockedSenderIds) ? prefDoc.blockedSenderIds : []),
  ]
    .map((id) => String(id))
    .filter((id) => /^[a-f0-9]{24}$/i.test(id));

  const uniqueIds = [...new Set(ids)];
  const usersById = new Map();
  if (uniqueIds.length > 0) {
    const users = await User.find({ _id: { $in: uniqueIds } })
      .select("_id name tag")
      .lean();
    for (const u of users) {
      usersById.set(String(u._id), u);
    }
  }
  return usersById;
}

async function getRecipientAiCallPreferences(userId) {
  const cleanUserId = validateObjectId(userId);
  if (!cleanUserId) {
    return { ok: false, statusCode: 401, code: "UNAUTHENTICATED", error: "Authenticated user required." };
  }

  const prefDoc = await AiCallPreferences.findOne({ userId: cleanUserId }).lean();
  const usersById = await hydratePreferenceProfiles(prefDoc);
  return {
    ok: true,
    preferences: getSafeAiCallPreferences(prefDoc, cleanUserId, usersById),
  };
}

function parseMinuteOrTimeString(val) {
  if (Number.isInteger(val) && val >= 0 && val <= 1439) {
    return val;
  }
  if (typeof val === "string") {
    const match = val.trim().match(/^(\d{2}):(\d{2})$/);
    if (match) {
      const hh = Number(match[1]);
      const mm = Number(match[2]);
      if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
        return hh * 60 + mm;
      }
    }
  }
  return null;
}

async function resolveTargetUserList({ ownerUserId, rawIds, rawTags, fieldLabel }) {
  const targetIdSet = new Set();

  if (rawIds !== undefined) {
    if (!Array.isArray(rawIds)) {
      return { ok: false, error: `${fieldLabel} must be an array.` };
    }
    if (rawIds.length > MAX_PREFERENCE_LIST_LENGTH) {
      return { ok: false, error: `${fieldLabel} cannot exceed ${MAX_PREFERENCE_LIST_LENGTH} entries.` };
    }
    const validatedIds = [];
    for (const item of rawIds) {
      const cleanId = validateObjectId(item);
      if (!cleanId) {
        return { ok: false, error: `${fieldLabel} contains an invalid user ID.` };
      }
      if (cleanId === String(ownerUserId)) {
        return { ok: false, error: `You cannot add your own account to ${fieldLabel}.` };
      }
      validatedIds.push(cleanId);
    }
    if (validatedIds.length > 0) {
      const found = await User.find({ _id: { $in: validatedIds } }).select("_id").lean();
      if (found.length !== new Set(validatedIds).size) {
        return { ok: false, error: `One or more accounts in ${fieldLabel} could not be found.` };
      }
      for (const id of validatedIds) targetIdSet.add(id);
    }
  }

  if (rawTags !== undefined) {
    if (!Array.isArray(rawTags)) {
      return { ok: false, error: `${fieldLabel} tags must be an array.` };
    }
    if (rawTags.length > MAX_PREFERENCE_LIST_LENGTH) {
      return { ok: false, error: `${fieldLabel} cannot exceed ${MAX_PREFERENCE_LIST_LENGTH} entries.` };
    }
    const normalizedTags = [];
    for (const rawTag of rawTags) {
      const tagRes = validateTag(rawTag);
      if (!tagRes.valid) {
        return { ok: false, error: `Invalid @tag in ${fieldLabel}: ${tagRes.error}` };
      }
      normalizedTags.push(tagRes.tag);
    }
    if (normalizedTags.length > 0) {
      const uniqueTags = [...new Set(normalizedTags)];
      const users = await User.find({ tag: { $in: uniqueTags } }).select("_id tag").lean();
      if (users.length !== uniqueTags.length) {
        return { ok: false, error: `One or more @tags in ${fieldLabel} were not found.` };
      }
      for (const u of users) {
        const uid = String(u._id);
        if (uid === String(ownerUserId)) {
          return { ok: false, error: `You cannot add your own @tag to ${fieldLabel}.` };
        }
        targetIdSet.add(uid);
      }
    }
  }

  const finalList = [...targetIdSet];
  if (finalList.length > MAX_PREFERENCE_LIST_LENGTH) {
    return { ok: false, error: `${fieldLabel} cannot exceed ${MAX_PREFERENCE_LIST_LENGTH} entries.` };
  }
  return { ok: true, ids: finalList };
}

async function updateRecipientAiCallPreferences(userId, rawBody) {
  const cleanUserId = validateObjectId(userId);
  if (!cleanUserId) {
    return { ok: false, statusCode: 401, code: "UNAUTHENTICATED", error: "Authenticated user required." };
  }

  if (!isPlainObject(rawBody) || hasDangerousKeys(rawBody)) {
    return { ok: false, statusCode: 400, code: "INVALID_PREFERENCES", error: "Invalid preferences payload." };
  }

  const unknownKeys = Object.keys(rawBody).filter((key) => !ALLOWED_PREFERENCE_PATCH_KEYS.has(key));
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      statusCode: 400,
      code: "INVALID_PREFERENCES",
      error: `Unsupported preference field(s): ${unknownKeys.join(", ")}.`,
    };
  }

  const existing = await AiCallPreferences.findOne({ userId: cleanUserId }).lean();
  const currentSafe = getSafeAiCallPreferences(existing, cleanUserId);
  const updateSet = {
    policyVersion: 2,
  };

  if (rawBody.aiCallsEnabled !== undefined) {
    if (typeof rawBody.aiCallsEnabled !== "boolean") {
      return { ok: false, statusCode: 400, code: "INVALID_PREFERENCES", error: "aiCallsEnabled must be boolean." };
    }
    updateSet.aiCallsEnabled = rawBody.aiCallsEnabled;
    updateSet.optInConfirmedAt = rawBody.aiCallsEnabled ? new Date() : null;
  }

  if (rawBody.permissionMode !== undefined) {
    if (typeof rawBody.permissionMode !== "string" || !AI_PERMISSION_MODES.includes(rawBody.permissionMode)) {
      return {
        ok: false,
        statusCode: 400,
        code: "INVALID_PREFERENCES",
        error: "permissionMode must be 'anyone', 'allowlist', or 'disabled'.",
      };
    }
    updateSet.permissionMode = rawBody.permissionMode;
  }

  let effectiveTimezone = currentSafe.timezone;
  if (rawBody.timezone !== undefined) {
    const canonicalTz = canonicalizeIanaTimezone(rawBody.timezone);
    if (!canonicalTz) {
      return {
        ok: false,
        statusCode: 400,
        code: "INVALID_TIMEZONE",
        error: "timezone must be a valid IANA timezone (e.g. Asia/Kolkata).",
      };
    }
    effectiveTimezone = canonicalTz;
    updateSet.timezone = canonicalTz;
  }

  if (rawBody.allowedCategories !== undefined) {
    if (!Array.isArray(rawBody.allowedCategories)) {
      return { ok: false, statusCode: 400, code: "INVALID_PREFERENCES", error: "allowedCategories must be an array." };
    }
    const cleanCategories = [];
    for (const cat of rawBody.allowedCategories) {
      if (typeof cat !== "string" || !AI_CALL_CATEGORIES.includes(cat)) {
        return { ok: false, statusCode: 400, code: "INVALID_PREFERENCES", error: `Unsupported category: ${String(cat)}.` };
      }
      if (!cleanCategories.includes(cat)) cleanCategories.push(cat);
    }
    updateSet.allowedCategories = cleanCategories;
  }

  if (rawBody.maxCallsPerDay !== undefined) {
    if (!Number.isInteger(rawBody.maxCallsPerDay) || rawBody.maxCallsPerDay < 1 || rawBody.maxCallsPerDay > 20) {
      return {
        ok: false,
        statusCode: 400,
        code: "INVALID_PREFERENCES",
        error: "maxCallsPerDay must be an integer between 1 and 20.",
      };
    }
    updateSet.maxCallsPerDay = rawBody.maxCallsPerDay;
  }

  if (rawBody.allowedSenderIds !== undefined || rawBody.allowedSenderTags !== undefined) {
    const allowRes = await resolveTargetUserList({
      ownerUserId: cleanUserId,
      rawIds: rawBody.allowedSenderIds,
      rawTags: rawBody.allowedSenderTags,
      fieldLabel: "allowedSenders",
    });
    if (!allowRes.ok) {
      return { ok: false, statusCode: 400, code: "INVALID_PREFERENCES", error: allowRes.error };
    }
    updateSet.allowedSenderIds = allowRes.ids;
  }

  if (rawBody.blockedSenderIds !== undefined || rawBody.blockedSenderTags !== undefined) {
    const blockRes = await resolveTargetUserList({
      ownerUserId: cleanUserId,
      rawIds: rawBody.blockedSenderIds,
      rawTags: rawBody.blockedSenderTags,
      fieldLabel: "blockedSenders",
    });
    if (!blockRes.ok) {
      return { ok: false, statusCode: 400, code: "INVALID_PREFERENCES", error: blockRes.error };
    }
    updateSet.blockedSenderIds = blockRes.ids;
  }

  if (rawBody.quietHours !== undefined) {
    if (!isPlainObject(rawBody.quietHours) || hasDangerousKeys(rawBody.quietHours)) {
      return { ok: false, statusCode: 400, code: "INVALID_PREFERENCES", error: "quietHours must be an object." };
    }
    const allowedQhKeys = new Set(["enabled", "startMinute", "endMinute", "startTime", "endTime", "timezone"]);
    const badQh = Object.keys(rawBody.quietHours).filter((k) => !allowedQhKeys.has(k));
    if (badQh.length > 0) {
      return { ok: false, statusCode: 400, code: "INVALID_PREFERENCES", error: `Unsupported quietHours field(s): ${badQh.join(", ")}.` };
    }

    const qh = {
      enabled:
        rawBody.quietHours.enabled !== undefined
          ? rawBody.quietHours.enabled
          : currentSafe.quietHours.enabled,
      startMinute: currentSafe.quietHours.startMinute,
      endMinute: currentSafe.quietHours.endMinute,
      timezone: currentSafe.quietHours.timezone || effectiveTimezone,
    };

    if (typeof qh.enabled !== "boolean") {
      return { ok: false, statusCode: 400, code: "INVALID_PREFERENCES", error: "quietHours.enabled must be boolean." };
    }

    if (rawBody.quietHours.startMinute !== undefined || rawBody.quietHours.startTime !== undefined) {
      const parsed = parseMinuteOrTimeString(
        rawBody.quietHours.startMinute !== undefined ? rawBody.quietHours.startMinute : rawBody.quietHours.startTime
      );
      if (parsed === null) {
        return { ok: false, statusCode: 400, code: "INVALID_PREFERENCES", error: "Invalid quietHours start time." };
      }
      qh.startMinute = parsed;
    }

    if (rawBody.quietHours.endMinute !== undefined || rawBody.quietHours.endTime !== undefined) {
      const parsed = parseMinuteOrTimeString(
        rawBody.quietHours.endMinute !== undefined ? rawBody.quietHours.endMinute : rawBody.quietHours.endTime
      );
      if (parsed === null) {
        return { ok: false, statusCode: 400, code: "INVALID_PREFERENCES", error: "Invalid quietHours end time." };
      }
      qh.endMinute = parsed;
    }

    if (rawBody.quietHours.timezone !== undefined) {
      const qhTz = canonicalizeIanaTimezone(rawBody.quietHours.timezone);
      if (!qhTz) {
        return { ok: false, statusCode: 400, code: "INVALID_TIMEZONE", error: "Invalid quietHours timezone." };
      }
      qh.timezone = qhTz;
    } else if (rawBody.timezone !== undefined) {
      qh.timezone = effectiveTimezone;
    }

    updateSet.quietHours = qh;
  } else if (rawBody.timezone !== undefined && existing?.quietHours) {
    updateSet.quietHours = {
      enabled: Boolean(existing.quietHours.enabled),
      startMinute: Number.isFinite(existing.quietHours.startMinute) ? existing.quietHours.startMinute : 1320,
      endMinute: Number.isFinite(existing.quietHours.endMinute) ? existing.quietHours.endMinute : 420,
      timezone: effectiveTimezone,
    };
  }

  const updated = await AiCallPreferences.findOneAndUpdate(
    { userId: cleanUserId },
    {
      $set: updateSet,
      $setOnInsert: { userId: cleanUserId },
    },
    { upsert: true, returnDocument: "after", runValidators: true }
  ).lean();

  const usersById = await hydratePreferenceProfiles(updated);
  return {
    ok: true,
    preferences: getSafeAiCallPreferences(updated, cleanUserId, usersById),
  };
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
      return { ok: false, statusCode: 400, code: "INVALID_STATUS_FILTER", error: "Invalid scheduled call status filter." };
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
  validateObjectId,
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
  revalidateConsentForExecution,
  transitionScheduledAiCall,
  cancelScheduledAiCall,
};
