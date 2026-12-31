const AI_AGENT_KEY = "callbuddy_ai";
const AI_AGENT_DISPLAY_NAME = "CallBuddy AI";

const SCHEDULED_AI_CALL_STATUSES = [
  "scheduled",
  "queued",
  "waiting_for_media_agent",
  "initiating",
  "ringing",
  "active",
  "completed",
  "cancelled",
  "missed",
  "rejected",
  "failed",
];

const TERMINAL_SCHEDULED_AI_STATUSES = new Set([
  "completed",
  "cancelled",
  "missed",
  "rejected",
  "failed",
]);

const PENDING_SCHEDULED_AI_STATUSES = [
  "scheduled",
  "queued",
  "waiting_for_media_agent",
  "initiating",
  "ringing",
];

const AI_CALL_MODES = ["scripted_reminder", "conversational"];
const AI_CALL_CATEGORIES = ["reminder", "check_in", "custom"];
const AI_PERMISSION_MODES = ["anyone", "allowlist", "disabled"];
const AI_OUTCOME_STATUSES = [
  "",
  "waiting_for_media_agent",
  "skipped_due_to_consent",
  "acknowledged",
  "declined",
  "follow_up_needed",
  "unanswered",
  "failed",
  "cancelled",
];

const LEGAL_STATUS_TRANSITIONS = Object.freeze({
  scheduled: new Set(["queued", "cancelled"]),
  queued: new Set(["initiating", "waiting_for_media_agent", "scheduled", "failed", "cancelled"]),
  waiting_for_media_agent: new Set(["queued", "initiating", "cancelled", "failed"]),
  initiating: new Set(["ringing", "scheduled", "missed", "failed", "cancelled"]),
  ringing: new Set(["active", "rejected", "missed", "cancelled", "failed"]),
  active: new Set(["completed", "failed"]),
  completed: new Set(),
  cancelled: new Set(),
  missed: new Set(),
  rejected: new Set(),
  failed: new Set(),
});

const DEFAULT_MIN_LEAD_TIME_MS = 60_000;
const MAX_SCHEDULE_HORIZON_DAYS = 365;
const INSTRUCTION_MIN_LENGTH = 5;
const INSTRUCTION_MAX_LENGTH = 1000;
const RAW_INSTRUCTION_MAX_LENGTH = 2000;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/;

function isLegalScheduledTransition(fromStatus, toStatus) {
  const allowed = LEGAL_STATUS_TRANSITIONS[fromStatus];
  return Boolean(allowed && allowed.has(toStatus));
}

const ICU_MODERN_TZ_ALIASES = Object.freeze({
  "Asia/Calcutta": "Asia/Kolkata",
  "Asia/Saigon": "Asia/Ho_Chi_Minh",
  "Europe/Kiev": "Europe/Kyiv",
});

function canonicalizeIanaTimezone(rawTimezone) {
  if (typeof rawTimezone !== "string") return null;
  const trimmed = rawTimezone.trim();
  if (!trimmed || trimmed.length > 64 || CONTROL_CHARS_REGEX.test(trimmed)) {
    return null;
  }
  // Require canonical Area/Location IANA style or explicit UTC/Etc/UTC (rejects abbreviations like IST, PST, GMT+5)
  if (!trimmed.includes("/") && trimmed !== "UTC") {
    return null;
  }
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone: trimmed }).resolvedOptions().timeZone;
    if (!resolved) return null;
    return ICU_MODERN_TZ_ALIASES[resolved] || resolved;
  } catch {
    return null;
  }
}

function isValidIanaTimezone(rawTimezone) {
  return Boolean(canonicalizeIanaTimezone(rawTimezone));
}

function getZonedWallClockParts(utcDate, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = {};
  for (const part of formatter.formatToParts(utcDate)) {
    if (part.type !== "literal") {
      parts[part.type] = Number(part.value);
    }
  }
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour === 24 ? 0 : parts.hour,
    minute: parts.minute,
    second: parts.second,
  };
}

function isValidCalendarDate(year, month, day) {
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

/**
 * Converts a local date ("YYYY-MM-DD"), local time ("HH:mm"), and IANA timezone
 * into a canonical UTC Date while rejecting nonexistent DST spring-forward wall times
 * and out-of-window schedules.
 */
function zonedLocalDateTimeToUtc({
  date,
  time,
  timezone,
  now = new Date(),
  minLeadMs = DEFAULT_MIN_LEAD_TIME_MS,
  maxHorizonDays = MAX_SCHEDULE_HORIZON_DAYS,
} = {}) {
  const canonicalTz = canonicalizeIanaTimezone(timezone);
  if (!canonicalTz) {
    return { valid: false, code: "INVALID_TIMEZONE", error: "Please provide a valid IANA timezone (e.g. Asia/Kolkata)." };
  }

  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
    return { valid: false, code: "INVALID_DATE", error: "Date must use YYYY-MM-DD format." };
  }
  if (typeof time !== "string" || !/^\d{2}:\d{2}$/.test(time.trim())) {
    return { valid: false, code: "INVALID_TIME", error: "Time must use 24-hour HH:mm format." };
  }

  const [year, month, day] = date.trim().split("-").map(Number);
  const [hour, minute] = time.trim().split(":").map(Number);

  if (!isValidCalendarDate(year, month, day)) {
    return { valid: false, code: "INVALID_DATE", error: "Invalid calendar date." };
  }
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    return { valid: false, code: "INVALID_TIME", error: "Time must be between 00:00 and 23:59." };
  }

  // Fixed-point convergence from UTC guess to the instant whose local wall clock matches input
  const targetNaiveMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let candidateMs = targetNaiveMs;
  for (let i = 0; i < 4; i += 1) {
    const parts = getZonedWallClockParts(new Date(candidateMs), canonicalTz);
    const observedNaiveMs = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0, 0);
    const diffMs = targetNaiveMs - observedNaiveMs;
    if (diffMs === 0) break;
    candidateMs += diffMs;
  }

  // Handle DST fall-back overlap deterministically (1h and 30m shifts like Australia/Lord_Howe):
  // always prefer the earliest UTC instant whose wall clock matches input.
  for (const shiftMs of [3_600_000, 1_800_000]) {
    const earlierMs = candidateMs - shiftMs;
    const earlierParts = getZonedWallClockParts(new Date(earlierMs), canonicalTz);
    if (
      earlierParts.year === year &&
      earlierParts.month === month &&
      earlierParts.day === day &&
      earlierParts.hour === hour &&
      earlierParts.minute === minute
    ) {
      candidateMs = earlierMs;
      break;
    }
  }

  const scheduledAtUtc = new Date(candidateMs);
  const verified = getZonedWallClockParts(scheduledAtUtc, canonicalTz);
  if (
    verified.year !== year ||
    verified.month !== month ||
    verified.day !== day ||
    verified.hour !== hour ||
    verified.minute !== minute
  ) {
    return {
      valid: false,
      code: "NONEXISTENT_DST_TIME",
      error: "That local time does not exist due to a daylight-saving transition.",
    };
  }

  const leadMs = scheduledAtUtc.getTime() - now.getTime();
  if (leadMs < minLeadMs) {
    return {
      valid: false,
      code: "SCHEDULE_IN_PAST",
      error: `Scheduled time must be at least ${Math.ceil(minLeadMs / 1000)} seconds in the future.`,
    };
  }

  const maxMs = maxHorizonDays * 86_400_000;
  if (leadMs > maxMs) {
    return {
      valid: false,
      code: "SCHEDULE_TOO_FAR",
      error: `Scheduled calls cannot be more than ${maxHorizonDays} days in the future.`,
    };
  }

  const localDateTime = `${date.trim()} ${time.trim()}`;
  return {
    valid: true,
    value: {
      scheduledAtUtc,
      timezone: canonicalTz,
      localDateTime,
    },
  };
}

function getLocalDayKeyAndMinute(utcDate, timezone) {
  const canonicalTz = canonicalizeIanaTimezone(timezone) || "UTC";
  const parts = getZonedWallClockParts(new Date(utcDate), canonicalTz);
  const pad = (n) => String(n).padStart(2, "0");
  return {
    timezone: canonicalTz,
    dayKey: `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`,
    minuteOfDay: parts.hour * 60 + parts.minute,
  };
}

function sanitizeAiInstructionText(rawText = "") {
  if (typeof rawText !== "string") return "";
  let stripped = rawText;
  const tagPattern =
    /<\/?\s*(system_instructions|caller_instructions|voice_room_context|recent_memory|current_speech|assistant|system|developer)(?:[\s/][^>]*)?>/gi;
  for (let pass = 0; pass < 5; pass += 1) {
    const next = stripped.replace(tagPattern, (match, _tag, offset, fullStr) => {
      const lastOpen = fullStr.lastIndexOf("<", offset - 1);
      const lastClose = fullStr.lastIndexOf(">", offset - 1);
      // Inside a broken/nested tag like "<sys<system>tem>", collapse cleanly so the outer tag can strip on next pass
      return lastOpen > lastClose ? "" : " ";
    });
    if (next === stripped) break;
    stripped = next;
  }
  return stripped
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function validateScheduledAiInstructions(rawInstructions) {
  if (typeof rawInstructions !== "string") {
    return { valid: false, code: "INVALID_INSTRUCTIONS", error: "AI call instructions must be text." };
  }
  if (rawInstructions.length > RAW_INSTRUCTION_MAX_LENGTH) {
    return {
      valid: false,
      code: "INVALID_INSTRUCTIONS",
      error: `Raw instructions must be ${RAW_INSTRUCTION_MAX_LENGTH} characters or fewer.`,
    };
  }
  if (CONTROL_CHARS_REGEX.test(rawInstructions)) {
    return { valid: false, code: "INVALID_INSTRUCTIONS", error: "Instructions contain invalid control characters." };
  }

  const sanitized = sanitizeAiInstructionText(rawInstructions);
  if (sanitized.length < INSTRUCTION_MIN_LENGTH) {
    return {
      valid: false,
      code: "INVALID_INSTRUCTIONS",
      error: `Instructions must be at least ${INSTRUCTION_MIN_LENGTH} characters.`,
    };
  }
  if (sanitized.length > INSTRUCTION_MAX_LENGTH) {
    return {
      valid: false,
      code: "INVALID_INSTRUCTIONS",
      error: `Instructions must be ${INSTRUCTION_MAX_LENGTH} characters or fewer.`,
    };
  }

  return { valid: true, instructions: sanitized };
}

function parseScheduledLocalDateTime({ date, time, scheduledLocalDateTime } = {}) {
  if (date !== undefined && time !== undefined) {
    return { valid: true, date, time };
  }
  if (typeof scheduledLocalDateTime === "string") {
    const trimmed = scheduledLocalDateTime.trim();
    // Require local YYYY-MM-DDTHH:mm(:00)? or YYYY-MM-DD HH:mm without UTC Z or numeric offset
    const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::00)?$/);
    if (!match) {
      return {
        valid: false,
        code: "INVALID_DATE",
        error: "scheduledLocalDateTime must use local YYYY-MM-DDTHH:mm format alongside an IANA timezone.",
      };
    }
    return { valid: true, date: match[1], time: match[2] };
  }
  return {
    valid: false,
    code: "INVALID_DATE",
    error: "Provide either date + time or scheduledLocalDateTime.",
  };
}

function validateAiAgentOptions({ mode, category, voiceId } = {}) {
  const cleanMode = mode === undefined ? "scripted_reminder" : typeof mode === "string" ? mode.trim().toLowerCase() : "";
  if (!AI_CALL_MODES.includes(cleanMode)) {
    return { valid: false, code: "INVALID_AI_MODE", error: "Unsupported AI call mode." };
  }

  const cleanCategory =
    category === undefined ? "reminder" : typeof category === "string" ? category.trim().toLowerCase() : "";
  if (!AI_CALL_CATEGORIES.includes(cleanCategory)) {
    return { valid: false, code: "INVALID_CATEGORY", error: "Unsupported AI call category." };
  }

  const cleanVoiceId =
    voiceId === undefined || voiceId === ""
      ? "default"
      : typeof voiceId === "string"
        ? voiceId.trim().toLowerCase()
        : "";
  if (!/^[a-z0-9_-]{1,32}$/.test(cleanVoiceId)) {
    return { valid: false, code: "INVALID_VOICE_ID", error: "Invalid AI voice identifier." };
  }

  return {
    valid: true,
    value: {
      agentKey: AI_AGENT_KEY,
      displayName: AI_AGENT_DISPLAY_NAME,
      mode: cleanMode,
      category: cleanCategory,
      voiceId: cleanVoiceId,
    },
  };
}

module.exports = {
  AI_AGENT_KEY,
  AI_AGENT_DISPLAY_NAME,
  SCHEDULED_AI_CALL_STATUSES,
  TERMINAL_SCHEDULED_AI_STATUSES,
  PENDING_SCHEDULED_AI_STATUSES,
  AI_CALL_MODES,
  AI_CALL_CATEGORIES,
  AI_PERMISSION_MODES,
  AI_OUTCOME_STATUSES,
  LEGAL_STATUS_TRANSITIONS,
  DEFAULT_MIN_LEAD_TIME_MS,
  MAX_SCHEDULE_HORIZON_DAYS,
  INSTRUCTION_MIN_LENGTH,
  INSTRUCTION_MAX_LENGTH,
  RAW_INSTRUCTION_MAX_LENGTH,
  CONTROL_CHARS_REGEX,
  isLegalScheduledTransition,
  canonicalizeIanaTimezone,
  isValidIanaTimezone,
  getZonedWallClockParts,
  zonedLocalDateTimeToUtc,
  parseScheduledLocalDateTime,
  getLocalDayKeyAndMinute,
  sanitizeAiInstructionText,
  validateScheduledAiInstructions,
  validateAiAgentOptions,
};
