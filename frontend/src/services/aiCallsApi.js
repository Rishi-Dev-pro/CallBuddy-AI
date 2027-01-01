import { API_URL } from "../config/api.js";

export const AI_CALL_MODES = [
  { value: "scripted_reminder", label: "Scripted Reminder" },
  { value: "conversational", label: "Conversational Q&A" },
];

export const AI_CALL_CATEGORIES = [
  { value: "reminder", label: "Reminder" },
  { value: "check_in", label: "Check-In" },
  { value: "custom", label: "Custom" },
];

export const AI_PERMISSION_MODES = [
  { value: "anyone", label: "Any non-blocked @tag user" },
  { value: "allowlist", label: "Allowlist only" },
  { value: "disabled", label: "Paused (block all AI calls)" },
];

export const RAW_INSTRUCTION_MAX_LENGTH = 2000;
export const STORED_INSTRUCTION_MAX_LENGTH = 1000;
export const STORED_INSTRUCTION_MIN_LENGTH = 5;

const CURATED_TIMEZONES = [
  "UTC",
  "Asia/Kolkata",
  "America/New_York",
  "America/Chicago",
  "America/Los_Angeles",
  "Europe/London",
  "Europe/Berlin",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Australia/Sydney",
];

const TZ_ALIAS_MAP = {
  "Asia/Calcutta": "Asia/Kolkata",
  "Asia/Saigon": "Asia/Ho_Chi_Minh",
  "Europe/Kiev": "Europe/Kyiv",
};

export const AI_SCHEDULE_STATUS_META = Object.freeze({
  scheduled: { label: "SCHEDULED · PENDING DUE TIME", tone: "pending" },
  queued: { label: "PROCESSING LEASE", tone: "pending" },
  waiting_for_media_agent: {
    label: "PREPARED · AWAITING AI MEDIA WORKER",
    tone: "waiting",
  },
  initiating: { label: "INITIATING", tone: "pending" },
  ringing: { label: "RINGING RECIPIENT", tone: "active" },
  active: { label: "IN PROGRESS", tone: "active" },
  completed: { label: "COMPLETED", tone: "done" },
  cancelled: { label: "CANCELLED", tone: "muted" },
  missed: { label: "MISSED", tone: "warn" },
  rejected: { label: "DECLINED BY RECIPIENT", tone: "warn" },
  failed: { label: "NOT COMPLETED / SKIPPED", tone: "error" },
});

export function detectLocalTimezone() {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (resolved) {
      return TZ_ALIAS_MAP[resolved] || resolved;
    }
  } catch {
    // Fallback to UTC
  }
  return "UTC";
}

export function getTimezoneOptions(extraZones = []) {
  const detected = detectLocalTimezone();
  const seen = new Set();
  const options = [];
  for (const tz of [detected, ...extraZones, ...CURATED_TIMEZONES]) {
    const normalized = typeof tz === "string" ? TZ_ALIAS_MAP[tz.trim()] || tz.trim() : "";
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      options.push(normalized);
    }
  }
  return options;
}

export function normalizeTagInput(raw = "") {
  const cleaned = String(raw || "").trim().replace(/^@+/, "").toLowerCase();
  return cleaned ? `@${cleaned}` : "";
}

export function validateTagFormat(raw = "") {
  const normalized = String(raw || "").trim().replace(/^@+/, "").toLowerCase();
  return /^[a-z0-9_]{3,24}$/.test(normalized);
}

export function canCancelScheduledCall(status) {
  return ["scheduled", "queued", "waiting_for_media_agent", "initiating", "ringing"].includes(status);
}

export function getScheduledStatusMeta(status) {
  return (
    AI_SCHEDULE_STATUS_META[status] || {
      label: String(status || "UNKNOWN").toUpperCase(),
      tone: "muted",
    }
  );
}

export function minutesToTimeInput(minuteOfDay) {
  const num = Number.isInteger(minuteOfDay) && minuteOfDay >= 0 && minuteOfDay <= 1439 ? minuteOfDay : 0;
  const hh = String(Math.floor(num / 60)).padStart(2, "0");
  const mm = String(num % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function timeInputToMinutes(hhmm) {
  const match = String(hhmm || "").trim().match(/^(\d{2}):(\d{2})$/);
  if (!match) return null;
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return hh * 60 + mm;
}

export function normalizePreferenceTagList(list = []) {
  const seen = new Set();
  const clean = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const tag = normalizeTagInput(raw);
    if (tag && validateTagFormat(tag) && !seen.has(tag)) {
      seen.add(tag);
      clean.push(tag);
    }
  }
  return clean;
}

export function savedAiConsent(prefs) {
  if (!prefs || typeof prefs.aiCallsEnabled !== "boolean") throw new Error("AI call preferences unavailable.");
  const confirmed = typeof prefs.optInConfirmedAt === "string" ? Date.parse(prefs.optInConfirmedAt) : NaN;
  return {
    aiCallsEnabled: prefs.aiCallsEnabled && Number.isFinite(confirmed) && confirmed <= Date.now(),
    inAppNotificationsEnabled: prefs.inAppNotificationsEnabled !== false,
  };
}

export function buildPreferencesPatchPayload(draft = {}, saved = null) {
  const maxDaily = Number(draft.maxCallsPerDay);
  const clampedMax = Number.isInteger(maxDaily)
    ? Math.max(1, Math.min(maxDaily, 20))
    : 3;

  const startMinute = timeInputToMinutes(draft.quietHoursStartTime) ?? 22 * 60;
  const endMinute = timeInputToMinutes(draft.quietHoursEndTime) ?? 7 * 60;
  const cleanTz = String(draft.timezone || "").trim() || detectLocalTimezone();

  const patch = {
    ...(typeof draft.aiCallsEnabled === "boolean" ? { aiCallsEnabled: draft.aiCallsEnabled } : {}),
    ...(draft.inAppNotificationsEnabled !== undefined
      ? { inAppNotificationsEnabled: Boolean(draft.inAppNotificationsEnabled) }
      : {}),
    permissionMode: AI_PERMISSION_MODES.some((m) => m.value === draft.permissionMode)
      ? draft.permissionMode
      : "anyone",
    timezone: cleanTz,
    allowedCategories: Array.isArray(draft.allowedCategories) ? [...draft.allowedCategories] : [],
    maxCallsPerDay: clampedMax,
    recordSummary: Boolean(draft.recordSummary),
    recordTranscript: Boolean(draft.recordTranscript),
    shareTranscriptWithSender: Boolean(draft.shareTranscriptWithSender),
    allowedSenderTags: normalizePreferenceTagList(draft.allowedSenderTags),
    blockedSenderTags: normalizePreferenceTagList(draft.blockedSenderTags),
    quietHours: {
      enabled: Boolean(draft.quietHoursEnabled),
      startMinute,
      endMinute,
      timezone: cleanTz,
    },
  };
  if (saved) {
    for (const key of Object.keys(patch)) {
      if (JSON.stringify(patch[key]) === JSON.stringify(saved[key])) delete patch[key];
    }
  }
  return patch;
}

export function validateScheduleFormDraft({
  recipientTag = "",
  date = "",
  time = "",
  timezone = "UTC",
  instructions = "",
  mode = "scripted_reminder",
  category = "reminder",
} = {}) {
  const errors = {};
  if (!validateTagFormat(recipientTag)) {
    errors.recipientTag = "Select or enter a valid @tag (3-24 lowercase letters, numbers, underscores).";
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || "").trim())) {
    errors.date = "Choose a valid date (YYYY-MM-DD).";
  }
  if (timeInputToMinutes(time) === null) {
    errors.time = "Choose a valid 24-hour time (HH:mm).";
  }
  const cleanTz = String(timezone || "").trim();
  if (!cleanTz || (!cleanTz.includes("/") && cleanTz !== "UTC")) {
    errors.timezone = "Choose a valid IANA timezone (e.g. Asia/Kolkata).";
  }

  const rawInstructions = typeof instructions === "string" ? instructions : "";
  const trimmedInstructions = rawInstructions.trim();
  if (rawInstructions.length > RAW_INSTRUCTION_MAX_LENGTH) {
    errors.instructions = `Instructions must be ${RAW_INSTRUCTION_MAX_LENGTH} characters or fewer.`;
  } else if (trimmedInstructions.length < STORED_INSTRUCTION_MIN_LENGTH) {
    errors.instructions = `Instructions must be at least ${STORED_INSTRUCTION_MIN_LENGTH} characters.`;
  } else if (trimmedInstructions.length > STORED_INSTRUCTION_MAX_LENGTH) {
    errors.instructions = `Trimmed instructions must be ${STORED_INSTRUCTION_MAX_LENGTH} characters or fewer.`;
  }

  if (!AI_CALL_MODES.some((m) => m.value === mode)) {
    errors.mode = "Choose a supported AI call mode.";
  }
  if (!AI_CALL_CATEGORIES.some((c) => c.value === category)) {
    errors.category = "Choose a supported AI call category.";
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
  };
}

export function translateAiCallApiError(payload, fallback = "Request could not be completed.") {
  const code = payload?.code || "";
  const serverMessage = payload?.error || "";

  switch (code) {
    case "AI_CALLS_DISABLED":
      return "This recipient has not opted in to AI calls yet. They must enable AI calls in Account Settings -> AI Call Privacy.";
    case "RECIPIENT_BLOCKED_SENDER":
      return "You are currently blocked from scheduling AI calls to this recipient.";
    case "RECIPIENT_NOT_ALLOWLISTED":
      return "This recipient restricts AI calls to an approved allowlist.";
    case "CATEGORY_NOT_ALLOWED":
      return serverMessage || "This recipient has disabled that AI call category.";
    case "RECIPIENT_QUIET_HOURS":
      return "That local time falls inside the recipient's quiet hours.";
    case "RECIPIENT_DAILY_LIMIT":
      return "This recipient has reached their daily AI call limit for that date.";
    case "NONEXISTENT_DST_TIME":
      return "That wall-clock time is skipped by a daylight-saving jump. Pick another minute.";
    case "SCHEDULE_IN_PAST":
      return "Scheduled time must be at least 60 seconds in the future.";
    case "SCHEDULE_TOO_FAR":
      return "Scheduled calls must be within 365 days from today.";
    default:
      return serverMessage || fallback;
  }
}

async function apiFetchJson({
  path,
  method = "GET",
  token,
  body,
  baseUrl = API_URL,
  fetchImpl = globalThis.fetch,
}) {
  const response = await fetchImpl(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(method === "GET" ? { cache: "no-store" } : {}),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(translateAiCallApiError(data, `Request failed (${response.status}).`));
    error.status = response.status;
    error.code = data?.code || "";
    error.payload = data;
    throw error;
  }
  return data;
}

export async function searchDiscoveryTags({
  token,
  query,
  limit = 6,
  baseUrl = API_URL,
  fetchImpl = globalThis.fetch,
}) {
  const clean = String(query || "").trim().replace(/^@+/, "");
  if (clean.length < 2) {
    return [];
  }
  const encoded = encodeURIComponent(clean);
  const data = await apiFetchJson({
    path: `/api/users/search?q=${encoded}&limit=${limit}`,
    token,
    baseUrl,
    fetchImpl,
  });
  return Array.isArray(data?.users) ? data.users : [];
}

export async function createScheduledAiCallRequest({
  token,
  payload,
  baseUrl = API_URL,
  fetchImpl = globalThis.fetch,
}) {
  return apiFetchJson({
    path: "/api/ai-calls",
    method: "POST",
    token,
    body: payload,
    baseUrl,
    fetchImpl,
  });
}

export async function listScheduledAiCallsRequest({
  token,
  status = "",
  page = 1,
  limit = 10,
  baseUrl = API_URL,
  fetchImpl = globalThis.fetch,
}) {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit),
  });
  if (status) {
    params.set("status", status);
  }
  return apiFetchJson({
    path: `/api/ai-calls?${params.toString()}`,
    token,
    baseUrl,
    fetchImpl,
  });
}

export async function cancelScheduledAiCallRequest({
  token,
  callId,
  reason = "Cancelled from Call Studio",
  baseUrl = API_URL,
  fetchImpl = globalThis.fetch,
}) {
  return apiFetchJson({
    path: `/api/ai-calls/${encodeURIComponent(callId)}`,
    method: "DELETE",
    token,
    body: { reason },
    baseUrl,
    fetchImpl,
  });
}

export async function getAiCallPreferencesRequest({
  token,
  baseUrl = API_URL,
  fetchImpl = globalThis.fetch,
}) {
  return apiFetchJson({
    path: "/api/ai-calls/preferences",
    token,
    baseUrl,
    fetchImpl,
  });
}

export async function updateAiCallPreferencesRequest({
  token,
  updates,
  baseUrl = API_URL,
  fetchImpl = globalThis.fetch,
}) {
  return apiFetchJson({
    path: "/api/ai-calls/preferences",
    method: "PATCH",
    token,
    body: updates,
    baseUrl,
    fetchImpl,
  });
}
