const { validateObjectId } = require("../aiCallLocks");
const { normalizeCommunicationPreferences } = require("./personalityIdentity");
const { stripControlChars } = require("./safetyGuard");

const VALID_ACTOR_TAG_REGEX = /^[a-z0-9_]{3,24}$/;
const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObjectStrict(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasUnsafeKeysRecursive(value, depth = 0, seen = new WeakSet()) {
  if (value === null || typeof value !== "object") return false;
  if (depth > 6 || seen.has(value)) return true; // Fail closed on deep nesting or cycles
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((item) => hasUnsafeKeysRecursive(item, depth + 1, seen));
  }
  if (!isPlainObjectStrict(value)) {
    return true;
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    return true;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (key.startsWith("$") || key.includes(".") || UNSAFE_OBJECT_KEYS.has(key)) {
      return true;
    }
    if (hasUnsafeKeysRecursive(value[key], depth + 1, seen)) {
      return true;
    }
  }
  return false;
}

const INTELLIGENCE_CHANNELS = Object.freeze([
  "chat",
  "voice_room",
  "scheduled_ai_call",
]);

const FINISH_REASONS = Object.freeze([
  "stop",
  "length",
  "timeout",
  "aborted",
  "stale_superseded",
  "safety_fallback",
  "error",
]);

const DEFAULT_CHANNEL_CONFIG = Object.freeze({
  chat: Object.freeze({
    maxHistoryTurns: 12,
    maxInputChars: 8000,
    maxTokens: 150,
    temperature: 0.7,
    timeoutMs: 15000,
    stripMarkdown: false,
  }),
  voice_room: Object.freeze({
    maxHistoryTurns: 28,
    maxInputChars: 3000,
    maxTokens: 150,
    temperature: 0.6,
    timeoutMs: 15000,
    stripMarkdown: false,
  }),
  scheduled_ai_call: Object.freeze({
    maxHistoryTurns: 12,
    maxInputChars: 2000,
    maxTokens: 350,
    temperature: 0.4,
    timeoutMs: 15000,
    stripMarkdown: true,
  }),
});

const DEFAULT_MEMORY_SNAPSHOT_LIMIT = 5;

function buildSafeError(code, httpStatus, message, retryable = false) {
  return {
    code: String(code || "LLM_UPSTREAM_FAILED"),
    httpStatus: Number.isInteger(httpStatus) ? httpStatus : 500,
    message: String(message || "Something went wrong while talking to CallBuddy AI."),
    retryable: Boolean(retryable),
  };
}

function buildErrorResponse({
  requestId = "",
  finishReason = "error",
  error,
  modelMeta = null,
  concurrencyMeta = {},
} = {}) {
  return {
    ok: false,
    requestId: String(requestId || ""),
    text: "",
    structured: null,
    finishReason,
    modelMeta: modelMeta || {
      model: "",
      provider: "groq",
      latencyMs: 0,
    },
    toolResults: [],
    memoryMeta: {
      readCount: 0,
    },
    concurrencyMeta: { ...concurrencyMeta },
    error: error || buildSafeError("LLM_UPSTREAM_FAILED", 500, "AI processing failed.", false),
  };
}

function buildSuccessResponse({
  requestId = "",
  text = "",
  structured = null,
  finishReason = "stop",
  modelMeta = null,
  memoryMeta = { readCount: 0 },
  concurrencyMeta = {},
} = {}) {
  return {
    ok: true,
    requestId: String(requestId || ""),
    text: String(text || ""),
    structured,
    finishReason,
    modelMeta: modelMeta || {
      model: "",
      provider: "groq",
      latencyMs: 0,
    },
    toolResults: [],
    memoryMeta: {
      readCount: Number(memoryMeta?.readCount || 0),
    },
    concurrencyMeta: { ...concurrencyMeta },
    error: null,
  };
}

/**
 * Validates and normalizes an IntelligenceRequest while enforcing code-level auth defaults.
 * Untrusted metadata keys with Mongo operators are rejected.
 */
function normalizeIntelligenceRequest(rawRequest) {
  if (!isPlainObjectStrict(rawRequest)) {
    return {
      valid: false,
      error: buildSafeError("INVALID_INPUT", 400, "Intelligence request must be a plain object."),
    };
  }

  const channel = rawRequest.channel;
  if (!INTELLIGENCE_CHANNELS.includes(channel)) {
    return {
      valid: false,
      error: buildSafeError("INVALID_INPUT", 400, "Unsupported interaction channel."),
    };
  }

  const validObjectIdConv = validateObjectId(rawRequest.conversationId);
  let conversationId = "";
  if (typeof rawRequest.conversationId === "string") {
    conversationId =
      validObjectIdConv ||
      stripControlChars(rawRequest.conversationId, { preserveNewlines: false }).trim().slice(0, 128);
  } else if (validObjectIdConv) {
    conversationId = validObjectIdConv;
  } else {
    return {
      valid: false,
      error: buildSafeError("INVALID_INPUT", 400, "conversationId must be a valid string or ObjectId."),
    };
  }
  if (!conversationId) {
    return {
      valid: false,
      error: buildSafeError("INVALID_INPUT", 400, "conversationId is required."),
    };
  }

  const rawAuth = isPlainObjectStrict(rawRequest.auth) ? rawRequest.auth : {};
  const isGuest = Boolean(rawAuth.isGuest);
  const verifiedActorId = !isGuest ? validateObjectId(rawAuth.actorUserId) : null;
  if (!isGuest && rawAuth.actorUserId && !verifiedActorId) {
    return {
      valid: false,
      error: buildSafeError("UNAUTHENTICATED", 401, "Invalid authenticated actor identity."),
    };
  }

  const rawInput = isPlainObjectStrict(rawRequest.input) ? rawRequest.input : {};
  if (typeof rawInput.text !== "string" || !rawInput.text.trim()) {
    return {
      valid: false,
      error: buildSafeError("INVALID_INPUT", 400, "Input text is required."),
    };
  }

  const rawMetadata = rawRequest.channelMetadata;
  if (
    rawMetadata !== undefined &&
    (!isPlainObjectStrict(rawMetadata) || hasUnsafeKeysRecursive(rawMetadata))
  ) {
    return {
      valid: false,
      error: buildSafeError("INVALID_INPUT", 400, "Invalid channel metadata."),
    };
  }

  const rawPreferences = rawRequest.preferences;
  if (
    rawPreferences !== undefined &&
    (!isPlainObjectStrict(rawPreferences) || hasUnsafeKeysRecursive(rawPreferences))
  ) {
    return {
      valid: false,
      error: buildSafeError("INVALID_INPUT", 400, "Invalid communication preferences."),
    };
  }
  const preferences = normalizeCommunicationPreferences(rawPreferences, { channel });

  const channelDefaults = DEFAULT_CHANNEL_CONFIG[channel];
  const rawConstraints = isPlainObjectStrict(rawRequest.constraints) ? rawRequest.constraints : {};
  const defaultMaxTokens =
    channel === "chat" && preferences.style === "detailed" ? 260 : channelDefaults.maxTokens;
  const maxTokens =
    Number.isInteger(rawConstraints.maxTokens) && rawConstraints.maxTokens >= 32 && rawConstraints.maxTokens <= 4096
      ? rawConstraints.maxTokens
      : defaultMaxTokens;
  const temperature =
    typeof rawConstraints.temperature === "number" &&
    Number.isFinite(rawConstraints.temperature) &&
    rawConstraints.temperature >= 0 &&
    rawConstraints.temperature <= 1.5
      ? rawConstraints.temperature
      : channelDefaults.temperature;
  const timeoutMs =
    Number.isInteger(rawConstraints.timeoutMs) && rawConstraints.timeoutMs >= 500 && rawConstraints.timeoutMs <= 60_000
      ? rawConstraints.timeoutMs
      : null;

  const rawConcurrency = isPlainObjectStrict(rawRequest.concurrency) ? rawRequest.concurrency : {};

  // Code-enforced boundaries: only authenticated non-guest non-private Chat may read Session.memorySnapshot; tools disabled in Phase 3.
  const canReadMemory = Boolean(
    channel === "chat" && verifiedActorId && !isGuest && !rawAuth.isPrivateMode && rawAuth.allowMemoryRead !== false
  );

  const normalizedActorTag =
    typeof rawAuth.actorTag === "string"
      ? rawAuth.actorTag.trim().replace(/^@/, "").toLowerCase()
      : "";
  const safeActorTag = VALID_ACTOR_TAG_REGEX.test(normalizedActorTag) ? normalizedActorTag : null;
  const safeParticipantId =
    typeof rawAuth.participantId === "string"
      ? stripControlChars(rawAuth.participantId, { preserveNewlines: false }).trim().slice(0, 64) || null
      : null;

  return {
    valid: true,
    value: {
      requestId: stripControlChars(String(rawRequest.requestId || ""), { preserveNewlines: false })
        .trim()
        .slice(0, 80),
      channel,
      conversationId,
      auth: {
        actorUserId: verifiedActorId,
        actorTag: safeActorTag,
        isGuest,
        participantId: safeParticipantId,
        isPrivateMode: Boolean(rawAuth.isPrivateMode),
        allowMemoryRead: canReadMemory,
        allowMemoryWrite: false,
        allowToolExecution: false,
      },
      preferences,
      concurrency: {
        idempotencyKey:
          typeof rawConcurrency.idempotencyKey === "string" ? rawConcurrency.idempotencyKey.trim().slice(0, 64) : null,
        expectedContextVersion: Number.isInteger(rawConcurrency.expectedContextVersion)
          ? rawConcurrency.expectedContextVersion
          : null,
      },
      input: {
        text: rawInput.text,
        speakerName: typeof rawInput.speakerName === "string" ? rawInput.speakerName : "",
      },
      history: Array.isArray(rawRequest.history) ? rawRequest.history : [],
      sessionDoc: rawRequest.sessionDoc || null,
      channelMetadata: rawMetadata ? { ...rawMetadata } : {},
      constraints: {
        format: rawConstraints.format === "json_object" ? "json_object" : "text",
        maxTokens,
        maxHistoryTurns:
          Number.isInteger(rawConstraints.maxHistoryTurns) && rawConstraints.maxHistoryTurns >= 1
            ? Math.min(rawConstraints.maxHistoryTurns, 50)
            : channelDefaults.maxHistoryTurns,
        maxInputChars: channelDefaults.maxInputChars,
        maxSpokenChars:
          Number.isInteger(rawConstraints.maxSpokenChars) && rawConstraints.maxSpokenChars >= 0
            ? rawConstraints.maxSpokenChars
            : 0,
        temperature,
        timeoutMs,
        stripMarkdown:
          rawConstraints.stripMarkdown !== undefined
            ? Boolean(rawConstraints.stripMarkdown)
            : channelDefaults.stripMarkdown,
      },
      signal: rawRequest.signal || null,
    },
  };
}

module.exports = {
  INTELLIGENCE_CHANNELS,
  FINISH_REASONS,
  DEFAULT_CHANNEL_CONFIG,
  DEFAULT_MEMORY_SNAPSHOT_LIMIT,
  normalizeIntelligenceRequest,
  buildSafeError,
  buildErrorResponse,
  buildSuccessResponse,
};
