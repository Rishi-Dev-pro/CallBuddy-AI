const { getLocalDayKeyAndMinute, zonedLocalDateTimeToUtc } = require("./aiCallValidation");
const { getSafeAiCallPreferences } = require("./aiCallPreferences");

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

module.exports = {
  isWithinQuietHours,
  checkRecipientConsent,
  resolveLocalMidnightUtc,
  getRecipientUtcDayBounds,
};
