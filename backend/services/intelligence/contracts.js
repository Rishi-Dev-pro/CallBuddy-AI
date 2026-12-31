const { validateObjectId } = require("../aiCallLocks");
const { normalizeCommunicationPreferences } = require("./personalityIdentity");
const { stripControlChars, truncateUtf16Safe } = require("./safetyGuard");

const VALID_ACTOR_TAG_REGEX = /^[a-z0-9_]{3,24}$/;
const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_OBJECT_DEPTH = 6;
const MAX_INSPECT_NODES = 512;
const CANONICAL_INDEX_REGEX = /^(?:0|[1-9]\d*)$/;

function isPlainObjectStrict(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Traverses metadata/preferences while distinguishing valid shared-reference DAGs
 * from genuine circular references, enforcing height-aware depth caps without getters.
 */
function inspectObjectSafety(
  value,
  depth = 0,
  ancestors = new WeakSet(),
  validatedHeights = new WeakMap(),
  budget = { remaining: MAX_INSPECT_NODES }
) {
  if (value === null || typeof value !== "object") {
    return { unsafe: false, height: 0 };
  }
  if (depth > MAX_OBJECT_DEPTH || ancestors.has(value)) {
    return { unsafe: true, height: 0 };
  }
  if (budget.remaining <= 0) {
    return { unsafe: true, height: 0 };
  }
  budget.remaining -= 1;

  if (validatedHeights.has(value)) {
    const cachedHeight = validatedHeights.get(value);
    if (depth + cachedHeight > MAX_OBJECT_DEPTH) {
      return { unsafe: true, height: 0 };
    }
    return { unsafe: false, height: cachedHeight };
  }

  const isArr = Array.isArray(value);
  if (!isArr && !isPlainObjectStrict(value)) {
    return { unsafe: true, height: 0 };
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    return { unsafe: true, height: 0 };
  }

  ancestors.add(value);
  let maxChildHeight = -1;
  try {
    const ownNames = Object.getOwnPropertyNames(value);
    for (const key of ownNames) {
      if (isArr) {
        if (key === "length") continue;
        if (!CANONICAL_INDEX_REGEX.test(key) || Number(key) >= value.length) {
          return { unsafe: true, height: 0 };
        }
      } else if (key.startsWith("$") || key.includes(".") || UNSAFE_OBJECT_KEYS.has(key)) {
        return { unsafe: true, height: 0 };
      }

      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || typeof desc.get === "function" || typeof desc.set === "function") {
        return { unsafe: true, height: 0 };
      }

      const childRes = inspectObjectSafety(
        desc.value,
        depth + 1,
        ancestors,
        validatedHeights,
        budget
      );
      if (childRes.unsafe) {
        return { unsafe: true, height: 0 };
      }
      if (desc.value !== null && typeof desc.value === "object") {
        if (childRes.height > maxChildHeight) {
          maxChildHeight = childRes.height;
        }
      }
    }
  } finally {
    ancestors.delete(value);
  }

  const subtreeHeight = maxChildHeight < 0 ? 0 : 1 + maxChildHeight;
  validatedHeights.set(value, subtreeHeight);
  return { unsafe: false, height: subtreeHeight };
}

function hasUnsafeKeysRecursive(value) {
  return inspectObjectSafety(value).unsafe;
}

const INTELLIGENCE_CHANNELS = Object.freeze([
  "chat",
  "voice_room",
  "scheduled_ai_call",
  "call_preview",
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
    stripMarkdown: false,
  }),
  call_preview: Object.freeze({
    maxHistoryTurns: 1,
    maxInputChars: 2000,
    maxTokens: 350,
    temperature: 0.6,
    timeoutMs: 15000,
    stripMarkdown: false,
  }),
});

const DEFAULT_MEMORY_SNAPSHOT_LIMIT = 5;
const VALID_PERMISSION_REGEX = /^[a-z][a-z0-9_.:-]{1,63}$/;
const DEFAULT_TOOL_EXECUTION_LIMITS = Object.freeze({
  maxToolCallsPerTurn: 4,
  maxRounds: 3,
  totalToolBudgetMs: 12_000,
});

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
  createdActionIds = [],
  concurrencyMeta = {},
} = {}) {
  const safeCreatedActionIds = Array.isArray(createdActionIds)
    ? createdActionIds.filter((id) => typeof id === "string" && id).slice(0, 16)
    : [];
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
    createdActionIds: safeCreatedActionIds,
    memoryMeta: {
      readCount: 0,
      sessionReadCount: 0,
      persistentReadCount: 0,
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
  toolResults = [],
  pendingActions = [],
  createdActionIds = [],
  memoryMeta = { readCount: 0 },
  concurrencyMeta = {},
} = {}) {
  const safeToolResults = Array.isArray(toolResults)
    ? toolResults.slice(0, 16).map((item) => ({
        toolCallId: String(item?.toolCallId || ""),
        toolName: String(item?.toolName || ""),
        category: String(item?.category || ""),
        riskLevel: String(item?.riskLevel || ""),
        status: String(item?.status || ""),
        durationMs: Math.max(0, Math.round(Number(item?.durationMs) || 0)),
      }))
    : [];

  const safePendingActions = Array.isArray(pendingActions)
    ? pendingActions.slice(0, 8).filter((item) => item && typeof item.actionId === "string")
    : [];

  const safeCreatedActionIds = Array.isArray(createdActionIds)
    ? createdActionIds.filter((id) => typeof id === "string" && id).slice(0, 16)
    : [];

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
    toolResults: safeToolResults,
    pendingActions: safePendingActions,
    createdActionIds: safeCreatedActionIds,
    memoryMeta: {
      readCount: Number(memoryMeta?.readCount || 0),
      sessionReadCount: Number(memoryMeta?.sessionReadCount || 0),
      persistentReadCount: Number(memoryMeta?.persistentReadCount || 0),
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
  const verifiedSubjectUserId = !isGuest ? validateObjectId(rawAuth.subjectUserId) : null;
  if (!isGuest && rawAuth.subjectUserId && !verifiedSubjectUserId) {
    return {
      valid: false,
      error: buildSafeError("UNAUTHENTICATED", 401, "Invalid authenticated subject identity."),
    };
  }

  const rawInput = isPlainObjectStrict(rawRequest.input) ? rawRequest.input : {};
  if (typeof rawInput.text !== "string" || !rawInput.text.trim()) {
    return {
      valid: false,
      error: buildSafeError("INVALID_INPUT", 400, "Input text is required."),
    };
  }
  if (rawInput.text.length > 32_000) {
    return {
      valid: false,
      error: buildSafeError("INVALID_INPUT", 400, "Input text exceeds maximum allowed length."),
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
  if (
    rawMetadata &&
    rawMetadata.recentMemory !== undefined &&
    (typeof rawMetadata.recentMemory !== "string" || rawMetadata.recentMemory.length > 16_000)
  ) {
    return {
      valid: false,
      error: buildSafeError("INVALID_INPUT", 400, "Invalid recentMemory metadata."),
    };
  }
  if (
    rawMetadata &&
    rawMetadata.instructions !== undefined &&
    (typeof rawMetadata.instructions !== "string" || rawMetadata.instructions.length > 8_000)
  ) {
    return {
      valid: false,
      error: buildSafeError("INVALID_INPUT", 400, "Invalid scheduled call instructions metadata."),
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
    Number.isInteger(rawConstraints.timeoutMs) && rawConstraints.timeoutMs >= 10 && rawConstraints.timeoutMs <= 60_000
      ? rawConstraints.timeoutMs
      : null;

  const rawConcurrency = isPlainObjectStrict(rawRequest.concurrency) ? rawRequest.concurrency : {};

  // Code-enforced boundaries: only authenticated non-guest non-private Chat may read Session.memorySnapshot
  // or invoke authorized tools; persistent user memory requires explicit opt-in & consent gating.
  const canReadMemory = Boolean(
    channel === "chat" && verifiedActorId && !isGuest && !rawAuth.isPrivateMode && rawAuth.allowMemoryRead !== false
  );
  const persistentTargetId = channel === "scheduled_ai_call" ? verifiedSubjectUserId : verifiedActorId;
  const canReadPersistentMemory = Boolean(
    persistentTargetId &&
      !isGuest &&
      !rawAuth.isPrivateMode &&
      rawAuth.allowPersistentMemoryRead === true &&
      (channel === "chat" ||
        (channel === "voice_room" && rawMetadata?.speakerVisibility === "private") ||
        (channel === "scheduled_ai_call" &&
          rawMetadata?.recordSummary === false &&
          (rawMetadata?.recordTranscript === undefined || rawMetadata?.recordTranscript === false)))
  );
  const canExecuteTools = Boolean(
    channel === "chat" &&
      verifiedActorId &&
      !isGuest &&
      !rawAuth.isPrivateMode &&
      rawAuth.allowToolExecution === true
  );
  const safePermissions = canExecuteTools && Array.isArray(rawAuth.permissions)
    ? [...new Set(
        rawAuth.permissions
          .filter((p) => typeof p === "string" && VALID_PERMISSION_REGEX.test(p.trim()))
          .map((p) => p.trim())
      )].slice(0, 32)
    : [];
  const rawConf = rawAuth.toolConfirmation;
  const safeToolConfirmation =
    canExecuteTools &&
    isPlainObjectStrict(rawConf) &&
    !hasUnsafeKeysRecursive(rawConf) &&
    typeof rawConf.confirmationId === "string" &&
    typeof rawConf.signature === "string"
      ? {
          confirmationId: rawConf.confirmationId.trim().slice(0, 80),
          signature: rawConf.signature.trim().slice(0, 128),
        }
      : null;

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
      requestId: truncateUtf16Safe(
        stripControlChars(truncateUtf16Safe(String(rawRequest.requestId || ""), 256), {
          preserveNewlines: false,
        }).trim(),
        80
      ).trim(),
      channel,
      conversationId,
      auth: {
        actorUserId: verifiedActorId,
        subjectUserId: verifiedSubjectUserId,
        actorTag: safeActorTag,
        isGuest,
        participantId: safeParticipantId,
        isPrivateMode: Boolean(rawAuth.isPrivateMode),
        allowMemoryRead: canReadMemory,
        allowPersistentMemoryRead: canReadPersistentMemory,
        allowMemoryWrite: false,
        allowToolExecution: canExecuteTools,
        permissions: safePermissions,
        toolConfirmation: safeToolConfirmation,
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
        model:
          typeof rawConstraints.model === "string"
            ? truncateUtf16Safe(
                stripControlChars(rawConstraints.model, { preserveNewlines: false }).trim(),
                120
              ).trim() || undefined
            : undefined,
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
  DEFAULT_TOOL_EXECUTION_LIMITS,
  isPlainObjectStrict,
  hasUnsafeKeysRecursive,
  validateObjectId,
  normalizeIntelligenceRequest,
  buildSafeError,
  buildErrorResponse,
  buildSuccessResponse,
};
