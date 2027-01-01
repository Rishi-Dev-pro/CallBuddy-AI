const User = require("../models/User");
const AiCallPreferences = require("../models/AiCallPreferences");
const { formatPublicTag, validateTag } = require("./identity");
const {
  AI_CALL_CATEGORIES,
  AI_PERMISSION_MODES,
  canonicalizeIanaTimezone,
} = require("./aiCallValidation");
const {
  hasDangerousKeys,
  isPlainObject,
  validateObjectId,
  withScheduleLocks,
} = require("./aiCallLocks");

const DEFAULT_MAX_CALLS_PER_DAY = 3;
const MAX_PREFERENCE_LIST_LENGTH = 100;
const ALLOWED_PREFERENCE_PATCH_KEYS = new Set([
  "aiCallsEnabled",
  "inAppNotificationsEnabled",
  "permissionMode",
  "timezone",
  "allowedSenderIds",
  "allowedSenderTags",
  "blockedSenderIds",
  "blockedSenderTags",
  "allowedCategories",
  "maxCallsPerDay",
  "recordSummary",
  "recordTranscript",
  "shareTranscriptWithSender",
  "quietHours",
]);

function getSafeAiCallPreferences(prefDoc, fallbackUserId = null, hydratedUsersById = null) {
  const userId = prefDoc?.userId
    ? String(prefDoc.userId)
    : fallbackUserId
      ? String(fallbackUserId)
      : null;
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

  const confirmed = prefDoc?.optInConfirmedAt;
  const confirmedMs = confirmed instanceof Date || typeof confirmed === "string"
    ? new Date(confirmed).getTime()
    : NaN;
  const optedIn = prefDoc?.aiCallsEnabled === true && Number.isFinite(confirmedMs) && confirmedMs <= Date.now();

  return {
    userId,
    aiCallsEnabled: optedIn,
    inAppNotificationsEnabled:
      prefDoc && prefDoc.inAppNotificationsEnabled === false ? false : true,
    policyVersion: Number.isInteger(prefDoc?.policyVersion) ? prefDoc.policyVersion : 2,
    optInConfirmedAt: optedIn ? new Date(confirmedMs).toISOString() : null,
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
    recordSummary: Boolean(prefDoc && prefDoc.recordSummary === true),
    recordTranscript: Boolean(prefDoc && prefDoc.recordTranscript === true),
    shareTranscriptWithSender: Boolean(prefDoc && prefDoc.shareTranscriptWithSender === true),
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

async function seedNewUserDefaultPreferences(userId) {
  const cleanUserId = validateObjectId(userId);
  if (!cleanUserId) {
    return { ok: false, error: "Valid userId required." };
  }
  const seeded = await AiCallPreferences.findOneAndUpdate(
    { userId: cleanUserId },
    {
      $setOnInsert: {
        userId: cleanUserId,
        aiCallsEnabled: false,
        inAppNotificationsEnabled: true,
        policyVersion: 3,
        optInConfirmedAt: null,
        permissionMode: "anyone",
      },
    },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
  ).lean();
  return { ok: true, preferences: getSafeAiCallPreferences(seeded, cleanUserId) };
}

async function hydratePreferenceProfiles(prefDoc) {
  const ids = [
    ...(Array.isArray(prefDoc?.allowedSenderIds) ? prefDoc.allowedSenderIds : []),
    ...(Array.isArray(prefDoc?.blockedSenderIds) ? prefDoc.blockedSenderIds : []),
  ]
    .map((id) => String(id).toLowerCase())
    .filter((id) => /^[a-f0-9]{24}$/.test(id));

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
    return {
      ok: false,
      statusCode: 401,
      code: "UNAUTHENTICATED",
      error: "Authenticated user required.",
    };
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
      return {
        ok: false,
        error: `${fieldLabel} cannot exceed ${MAX_PREFERENCE_LIST_LENGTH} entries.`,
      };
    }
    const validatedIds = [];
    for (const item of rawIds) {
      const cleanId = validateObjectId(item);
      if (!cleanId) {
        return { ok: false, error: `${fieldLabel} contains an invalid user ID.` };
      }
      if (cleanId === String(ownerUserId).toLowerCase()) {
        return { ok: false, error: `You cannot add your own account to ${fieldLabel}.` };
      }
      validatedIds.push(cleanId);
    }
    if (validatedIds.length > 0) {
      const uniqueValidated = [...new Set(validatedIds)];
      const found = await User.find({ _id: { $in: uniqueValidated } }).select("_id").lean();
      if (found.length !== uniqueValidated.length) {
        return { ok: false, error: `One or more accounts in ${fieldLabel} could not be found.` };
      }
      for (const id of uniqueValidated) targetIdSet.add(id);
    }
  }

  if (rawTags !== undefined) {
    if (!Array.isArray(rawTags)) {
      return { ok: false, error: `${fieldLabel} tags must be an array.` };
    }
    if (rawTags.length > MAX_PREFERENCE_LIST_LENGTH) {
      return {
        ok: false,
        error: `${fieldLabel} cannot exceed ${MAX_PREFERENCE_LIST_LENGTH} entries.`,
      };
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
        if (uid === String(ownerUserId).toLowerCase()) {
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

function buildQuietHoursUpdate({ rawQuietHours, currentSafe, effectiveTimezone, timezoneChanged }) {
  if (!isPlainObject(rawQuietHours) || hasDangerousKeys(rawQuietHours)) {
    return { ok: false, error: "quietHours must be an object." };
  }
  const allowedQhKeys = new Set([
    "enabled",
    "startMinute",
    "endMinute",
    "startTime",
    "endTime",
    "timezone",
  ]);
  const badQh = Object.keys(rawQuietHours).filter((k) => !allowedQhKeys.has(k));
  if (badQh.length > 0) {
    return { ok: false, error: `Unsupported quietHours field(s): ${badQh.join(", ")}.` };
  }

  const qh = {
    enabled:
      rawQuietHours.enabled !== undefined
        ? rawQuietHours.enabled
        : currentSafe.quietHours.enabled,
    startMinute: currentSafe.quietHours.startMinute,
    endMinute: currentSafe.quietHours.endMinute,
    timezone: currentSafe.quietHours.timezone || effectiveTimezone,
  };

  if (typeof qh.enabled !== "boolean") {
    return { ok: false, error: "quietHours.enabled must be boolean." };
  }

  if (rawQuietHours.startMinute !== undefined || rawQuietHours.startTime !== undefined) {
    const parsed = parseMinuteOrTimeString(
      rawQuietHours.startMinute !== undefined
        ? rawQuietHours.startMinute
        : rawQuietHours.startTime
    );
    if (parsed === null) {
      return { ok: false, error: "Invalid quietHours start time." };
    }
    qh.startMinute = parsed;
  }

  if (rawQuietHours.endMinute !== undefined || rawQuietHours.endTime !== undefined) {
    const parsed = parseMinuteOrTimeString(
      rawQuietHours.endMinute !== undefined ? rawQuietHours.endMinute : rawQuietHours.endTime
    );
    if (parsed === null) {
      return { ok: false, error: "Invalid quietHours end time." };
    }
    qh.endMinute = parsed;
  }

  if (rawQuietHours.timezone !== undefined) {
    const qhTz = canonicalizeIanaTimezone(rawQuietHours.timezone);
    if (!qhTz) {
      return { ok: false, code: "INVALID_TIMEZONE", error: "Invalid quietHours timezone." };
    }
    qh.timezone = qhTz;
  } else if (timezoneChanged) {
    qh.timezone = effectiveTimezone;
  }

  return { ok: true, quietHours: qh };
}

async function updateRecipientAiCallPreferences(userId, rawBody) {
  const cleanUserId = validateObjectId(userId);
  if (!cleanUserId) {
    return {
      ok: false,
      statusCode: 401,
      code: "UNAUTHENTICATED",
      error: "Authenticated user required.",
    };
  }

  if (!isPlainObject(rawBody) || hasDangerousKeys(rawBody)) {
    return {
      ok: false,
      statusCode: 400,
      code: "INVALID_PREFERENCES",
      error: "Invalid preferences payload.",
    };
  }

  const unknownKeys = Object.keys(rawBody).filter(
    (key) => !ALLOWED_PREFERENCE_PATCH_KEYS.has(key)
  );
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      statusCode: 400,
      code: "INVALID_PREFERENCES",
      error: `Unsupported preference field(s): ${unknownKeys.join(", ")}.`,
    };
  }

  return withScheduleLocks([`prefs:${cleanUserId}`], async () => {
    const existing = await AiCallPreferences.findOne({ userId: cleanUserId }).lean();
    const currentSafe = getSafeAiCallPreferences(existing, cleanUserId);
    const updateSet = {
      policyVersion:
        Number.isInteger(existing?.policyVersion) && existing.policyVersion >= 3
          ? existing.policyVersion
          : 2,
    };

    if (rawBody.aiCallsEnabled !== undefined) {
      if (typeof rawBody.aiCallsEnabled !== "boolean") {
        return {
          ok: false,
          statusCode: 400,
          code: "INVALID_PREFERENCES",
          error: "aiCallsEnabled must be boolean.",
        };
      }
      updateSet.aiCallsEnabled = rawBody.aiCallsEnabled;
      updateSet.optInConfirmedAt = rawBody.aiCallsEnabled
        ? currentSafe.optInConfirmedAt ?? new Date()
        : null;
    }

    if (rawBody.inAppNotificationsEnabled !== undefined) {
      if (typeof rawBody.inAppNotificationsEnabled !== "boolean") {
        return {
          ok: false,
          statusCode: 400,
          code: "INVALID_PREFERENCES",
          error: "inAppNotificationsEnabled must be boolean.",
        };
      }
      updateSet.inAppNotificationsEnabled = rawBody.inAppNotificationsEnabled;
    }

    if (rawBody.permissionMode !== undefined) {
      if (
        typeof rawBody.permissionMode !== "string" ||
        !AI_PERMISSION_MODES.includes(rawBody.permissionMode)
      ) {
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
      if (!Array.isArray(rawBody.allowedCategories) || rawBody.allowedCategories.length > 10) {
        return {
          ok: false,
          statusCode: 400,
          code: "INVALID_PREFERENCES",
          error: "allowedCategories must be a valid array.",
        };
      }
      const cleanCategories = [];
      for (const cat of rawBody.allowedCategories) {
        if (typeof cat !== "string" || !AI_CALL_CATEGORIES.includes(cat)) {
          return {
            ok: false,
            statusCode: 400,
            code: "INVALID_PREFERENCES",
            error: `Unsupported category: ${String(cat)}.`,
          };
        }
        if (!cleanCategories.includes(cat)) cleanCategories.push(cat);
      }
      updateSet.allowedCategories = cleanCategories;
    }

    if (rawBody.maxCallsPerDay !== undefined) {
      if (
        !Number.isInteger(rawBody.maxCallsPerDay) ||
        rawBody.maxCallsPerDay < 1 ||
        rawBody.maxCallsPerDay > 20
      ) {
        return {
          ok: false,
          statusCode: 400,
          code: "INVALID_PREFERENCES",
          error: "maxCallsPerDay must be an integer between 1 and 20.",
        };
      }
      updateSet.maxCallsPerDay = rawBody.maxCallsPerDay;
    }

    if (rawBody.recordSummary !== undefined) {
      if (typeof rawBody.recordSummary !== "boolean") {
        return {
          ok: false,
          statusCode: 400,
          code: "INVALID_PREFERENCES",
          error: "recordSummary must be boolean.",
        };
      }
      updateSet.recordSummary = rawBody.recordSummary;
    }

    if (rawBody.recordTranscript !== undefined) {
      if (typeof rawBody.recordTranscript !== "boolean") {
        return {
          ok: false,
          statusCode: 400,
          code: "INVALID_PREFERENCES",
          error: "recordTranscript must be boolean.",
        };
      }
      updateSet.recordTranscript = rawBody.recordTranscript;
    }

    if (rawBody.shareTranscriptWithSender !== undefined) {
      if (typeof rawBody.shareTranscriptWithSender !== "boolean") {
        return {
          ok: false,
          statusCode: 400,
          code: "INVALID_PREFERENCES",
          error: "shareTranscriptWithSender must be boolean.",
        };
      }
      updateSet.shareTranscriptWithSender = rawBody.shareTranscriptWithSender;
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
      const qhRes = buildQuietHoursUpdate({
        rawQuietHours: rawBody.quietHours,
        currentSafe,
        effectiveTimezone,
        timezoneChanged: rawBody.timezone !== undefined,
      });
      if (!qhRes.ok) {
        return {
          ok: false,
          statusCode: 400,
          code: qhRes.code || "INVALID_PREFERENCES",
          error: qhRes.error,
        };
      }
      updateSet.quietHours = qhRes.quietHours;
    } else if (rawBody.timezone !== undefined && existing?.quietHours) {
      updateSet.quietHours = {
        enabled: Boolean(existing.quietHours.enabled),
        startMinute: Number.isFinite(existing.quietHours.startMinute)
          ? existing.quietHours.startMinute
          : 1320,
        endMinute: Number.isFinite(existing.quietHours.endMinute)
          ? existing.quietHours.endMinute
          : 420,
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
  });
}

module.exports = {
  DEFAULT_MAX_CALLS_PER_DAY,
  MAX_PREFERENCE_LIST_LENGTH,
  getSafeAiCallPreferences,
  migrateLegacyDefaultAiPreferences,
  seedNewUserDefaultPreferences,
  getRecipientAiCallPreferences,
  updateRecipientAiCallPreferences,
};
