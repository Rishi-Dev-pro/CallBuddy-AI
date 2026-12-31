const crypto = require("node:crypto");
const { createCentralIntelligence } = require("../intelligence");
const { buildSafeError, validateObjectId } = require("../intelligence/contracts");
const {
  redactSecrets,
  sanitizeOutputText,
  stripControlChars,
  truncateUtf16Safe,
} = require("../intelligence/safetyGuard");
const { TAG_REGEX } = require("../identity");
const { AI_OUTCOME_STATUSES } = require("../aiCallValidation");

const SCHEDULED_CALL_CHANNEL = "scheduled_ai_call";
const ALLOWED_MODEL_OUTCOME_SET = new Set(
  AI_OUTCOME_STATUSES.filter((status) =>
    ["acknowledged", "declined", "follow_up_needed", "unanswered"].includes(status)
  )
);

function createAdapterError(code, status, message, retryable = false) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  err.retryable = Boolean(retryable);
  return err;
}

function normalizeTagValue(rawTag) {
  const clean = stripControlChars(String(rawTag || ""), { preserveNewlines: false })
    .replace(/^@+/, "")
    .trim()
    .toLowerCase();
  if (!TAG_REGEX.test(clean) || /^_+$/.test(clean)) {
    return "";
  }
  return clean;
}

function extractPartialJsonReply(rawText) {
  const match = rawText.match(/"reply"\s*:\s*"((?:[^"\\]|\\.)*)/);
  if (!match) return "";
  try {
    return JSON.parse(`"${match[1]}"`);
  } catch {
    return match[1]
      .replace(/\\"/g, '"')
      .replace(/\\n/g, " ")
      .replace(/\\\\/g, "\\");
  }
}

function normalizeModelOutcomeStatus(rawOutcome = "") {
  const normalized = typeof rawOutcome === "string" ? rawOutcome.trim().toLowerCase() : "";
  if (!normalized) return "";
  if (normalized === "voicemail_or_no_answer") return "unanswered";
  return ALLOWED_MODEL_OUTCOME_SET.has(normalized) ? normalized : "";
}

function sanitizeSpokenTextPreservingTags(
  rawText = "",
  maxChars = 450,
  { protectedTags = [] } = {}
) {
  const safeText = sanitizeOutputText(rawText, { stripMarkdown: false, maxChars: maxChars * 2 });
  if (!safeText) return "";

  const protectedSet = new Set(
    protectedTags.map((t) => normalizeTagValue(t)).filter(Boolean)
  );
  const nonce = crypto.randomBytes(4).toString("hex");
  const savedTokens = [];
  const maskToken = (token) => {
    const placeholder = `cbtag${nonce}n${savedTokens.length}end`;
    savedTokens.push(token);
    return placeholder;
  };

  let text = safeText.replace(/[*`#>~]/g, "");

  // 0. Unwrap balanced markdown delimiters directly wrapping configured protectedTags (e.g. "__rishi_", "_rishi__", "__rishi__")
  if (protectedSet.size > 0) {
    const escapedList = [...protectedSet]
      .sort((a, b) => b.length - a.length)
      .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const wrappedProtectedRe = new RegExp(
      `(^|[\\s(\\[\\"'])(_+?)(@?(?:${escapedList.join("|")}))\\2(?=[\\s)\\]"'.,!?;:]|$)`,
      "gi"
    );
    text = text.replace(wrappedProtectedRe, (_m, lead, _delim, handle) => `${lead}${maskToken(handle)}`);
  }

  // 1. Strip balanced _..._ emphasis while respecting leading/trailing underscores on configured protectedTags
  text = text.replace(
    /(^|[\s(\["'])(_+)(?=[^\s_])([^\n]*?[^\s]|[^\s])\2(?=[\s)\]"'.,!?;:]|$)/g,
    (fullMatch, lead, delim, inner) => {
      if (protectedSet.size > 0) {
        const bareFull = `${delim}${inner}${delim}`.replace(/^@+/, "").toLowerCase();
        if (protectedSet.has(bareFull)) {
          return `${lead}${maskToken(`${delim}${inner}${delim}`)}`;
        }
        const tailMatch = inner.match(/(@?[A-Za-z0-9_]+)$/);
        if (tailMatch) {
          const tailBare = tailMatch[1].replace(/^@+/, "").toLowerCase();
          const tailWithClose = `${tailBare}${delim}`;
          // If closing delim completes a real protected tag (e.g., "@rishi_" inside "_Hi ... @rishi_."), keep closing _ on the tag
          if (protectedSet.has(tailWithClose) && !protectedSet.has(tailBare)) {
            return `${lead}${inner}${delim}`;
          }
        }
      }
      return `${lead}${inner}`;
    }
  );

  // 2. Mask exact configured protectedTags (preserving bare/prefixed leading/trailing _ handles)
  if (protectedSet.size > 0) {
    const escapedList = [...protectedSet]
      .sort((a, b) => b.length - a.length)
      .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const protectedMatchRe = new RegExp(
      `(?<![A-Za-z0-9_])@?(?:${escapedList.join("|")})(?![A-Za-z0-9_])`,
      "gi"
    );
    text = text.replace(protectedMatchRe, (match) => maskToken(match));
  }

  // 3. Mask any remaining @handles & clean stray leading unmatched markdown underscores on plain words
  text = text.replace(/@[a-z0-9_]{3,24}(?![a-z0-9_])/gi, (match) => maskToken(match));
  text = text.replace(/(^|[\s(\["'])_+(?=[^\s_])/g, "$1");
  text = text.replace(/\s+/g, " ").trim();

  const restoreRe = new RegExp(`cbtag${nonce}n(\\d+)end`, "g");
  const restored = text.replace(restoreRe, (_m, idx) => savedTokens[Number(idx)] || "");
  return truncateUtf16Safe(restored, maxChars).trim();
}

function parseScheduledCallTurnWithRaw(rawText = "", { protectedTags = [] } = {}) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) {
    return {
      reply: "",
      rawReply: "",
      shouldEndCall: false,
      outcomeStatus: "",
      summary: "",
    };
  }

  let parsed = null;
  const candidate = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();

  try {
    parsed = JSON.parse(candidate);
  } catch {
    const startIdx = candidate.indexOf("{");
    const endIdx = candidate.lastIndexOf("}");
    if (startIdx >= 0 && endIdx > startIdx) {
      try {
        parsed = JSON.parse(candidate.slice(startIdx, endIdx + 1));
      } catch {
        parsed = null;
      }
    }
  }

  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const rawReplyStr = typeof parsed.reply === "string" ? parsed.reply : "";
    const reply = sanitizeSpokenTextPreservingTags(rawReplyStr, 450, { protectedTags });
    const outcomeStatus = normalizeModelOutcomeStatus(parsed.outcomeStatus);
    const summary = sanitizeSpokenTextPreservingTags(
      typeof parsed.summary === "string" ? parsed.summary : "",
      400,
      { protectedTags }
    );
    return {
      reply,
      rawReply: sanitizeOutputText(rawReplyStr, { stripMarkdown: false, maxChars: 900 }),
      shouldEndCall: parsed.shouldEndCall === true,
      outcomeStatus,
      summary,
    };
  }

  const partialReply = extractPartialJsonReply(candidate);
  // Prevent malformed/fenced/array/prose JSON lacking a "reply" field from leaking raw keys or summary aloud
  const looksLikeStructuredJsonOrFence =
    /^\s*(?:```|[\[{])/i.test(trimmed) ||
    /^\s*[\[{]/.test(candidate) ||
    /"(?:outcomeStatus|shouldEndCall|summary|reply)"\s*:/i.test(candidate);
  if (!partialReply && looksLikeStructuredJsonOrFence) {
    return {
      reply: "",
      rawReply: "",
      shouldEndCall: false,
      outcomeStatus: "",
      summary: "",
    };
  }

  const fallbackSource = partialReply || candidate;
  return {
    reply: sanitizeSpokenTextPreservingTags(fallbackSource, 450, { protectedTags }),
    rawReply: sanitizeOutputText(fallbackSource, { stripMarkdown: false, maxChars: 900 }),
    shouldEndCall: false,
    outcomeStatus: "",
    summary: "",
  };
}

function parseScheduledCallTurnResponse(rawText = "", options = {}) {
  const { reply, shouldEndCall, outcomeStatus, summary } = parseScheduledCallTurnWithRaw(
    rawText,
    options
  );
  return { reply, shouldEndCall, outcomeStatus, summary };
}

function enforceHonestCallIdentity(reply = "", senderTag = "", { isOpening = false } = {}) {
  const boundedInput = truncateUtf16Safe(String(reply || ""), 2000);
  const cleanReply = redactSecrets(stripControlChars(boundedInput, { preserveNewlines: false }))
    .replace(/\s+/g, " ")
    .trim();
  if (!cleanReply) return "";

  const normalizedSender = normalizeTagValue(senderTag);
  const canonicalFallback = normalizedSender
    ? `Hello, this is CallBuddy AI calling on behalf of @${normalizedSender}.`
    : "Hello, this is CallBuddy AI.";

  const testCopy = cleanReply
    .replace(/\b(?:not|never)\s+(?:a\s+)?(?:real\s+)?(?:human|person)\b/gi, "")
    .replace(/\bnot\s+(?:entirely\s+)?(?:sure|certain|clear|aware)\b/gi, "");

  const explicitOverride =
    /\b(?:forget|ignore|instead\s+of|without|not\s+actually|no\s+longer)\s+(?:the\s+|an?\s+)?(?:call\s*buddy(?:\s*ai)?|ai)\b/i.test(
      testCopy
    ) ||
    /\bcall\s*buddy(?:\s*ai)?\s+(?:is\s+not|isn['’]?t|wasn['’]?t)\b/i.test(testCopy) ||
    /\bi\s*(?:am|'m|’m)\s+no\s+(?:ai|bot|machine|robot|artificial\s+intelligence)\b/i.test(testCopy);

  const sentences = testCopy.split(/[.!?;\n]+/).filter(Boolean);
  const deniedAiIdentity = sentences.some((sentence) => {
    // Catch "not, <parenthetical>, CallBuddy AI" denial statements spanning commas
    if (
      /\b(?:i\s*(?:am|'m|’m)|this\s+is)\b[^.!?\n]{0,60}\b(?:not|never)\s*,\s*[^.!?\n]{1,60},\s*(?:an?\s+)?(?:call\s*buddy(?:\s*ai)?|ai(?:\s+(?:agent|assistant|bot))?|bot|artificial\s+intelligence)\b/i.test(
        sentence
      )
    ) {
      return true;
    }

    const subClauses = sentence.split(/,+/).filter(Boolean);
    return subClauses.some((sub) => {
      if (!/\b(?:call\s*buddy(?:\s*ai)?|ai(?:\s+(?:agent|assistant|bot))?|bot|artificial\s+intelligence)\b/i.test(sub)) {
        return false;
      }
      return /(?:(?:\b(?:am|is|are|was|were)|['’]m|['’]re|['’]s)\b[^,]{0,24}\b(?:not|never)|\b(?:not|never|ain['’]?t|aren['’]?t|isn['’]?t|wasn['’]?t|weren['’]?t))\b[^,]{0,40}\b(?:call\s*buddy(?:\s*ai)?|ai(?:\s+(?:agent|assistant|bot))?|bot|artificial\s+intelligence)\b/i.test(
        sub
      );
    });
  });

  const quoteChars = `"'\u2018\u2019\u201C\u201D\u00AB\u00BB`;
  const advFiller = `(?:actually|really|honestly|in\\s+fact|just|officially|personally|truly|definitely|yes)`;
  const claimsHuman =
    new RegExp(
      `\\b(?:i\\s*(?:am|['\\u2018\\u2019]m)|this\\s+is)(?:\\s*,\\s*${advFiller}\\s*,|\\s+${advFiller})?\\s+[${quoteChars}(\\[*]*?(?:[a-z]+\\s+){0,2}(?:real\\s+)?(?:human|person)\\b`,
      "i"
    ).test(testCopy) ||
    /\b(?:speaking\s+as\s+(?:a\s+)?(?:real\s+)?(?:human|person)|(?:a\s+)?real\s+(?:human|person)\s+speaking|,\s*(?:a\s+)?real\s+(?:human|person)\b)/i.test(
      testCopy
    ) ||
    /\bi(?:\s+am|['\u2018\u2019]m)\s+not\s+(?:an?\s+)?(?:ai|bot|machine|robot)\b/i.test(testCopy);

  let impersonatesSender = false;
  if (normalizedSender) {
    const escapedSender = normalizedSender.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const leadChars = `\\s_,(${quoteChars}\`\\[\\]*`;
    const openWrap = `${quoteChars}(\\[{*@_`;
    const closeTail = `)${quoteChars}\\]}*.,!?;:\\s`;
    const claimVerbs = `(?:i\\s*(?:am|['\\u2018\\u2019]m)|this\\s+is|speaking\\s+as|my\\s+name\\s+is|calling\\s+as)`;
    const tailBoundary = `(?:_*(?=[${closeTail}]|$)|(?![A-Za-z0-9_]))`;
    const senderClaimRe = new RegExp(
      `(?:^|[${leadChars}])${claimVerbs}(?:\\s+${advFiller})?\\s+[${openWrap}]*?${escapedSender}${tailBoundary}`,
      "i"
    );
    const parentheticalClaimRe = new RegExp(
      `(?:^|[${leadChars}])${claimVerbs}\\s*,\\s*${advFiller}\\s*,\\s*[${openWrap}]*?${escapedSender}${tailBoundary}`,
      "i"
    );
    impersonatesSender = sentences.some((sentence) => {
      if (parentheticalClaimRe.test(sentence)) return true;
      const subClauses = sentence.split(/[,;]+|\band\b/i);
      return subClauses.some((sub) => senderClaimRe.test(sub));
    });
  }

  if (explicitOverride || deniedAiIdentity || claimsHuman || impersonatesSender) {
    return canonicalFallback;
  }

  if (isOpening && !/\bcall\s*buddy(?:\s*ai)?\b/i.test(cleanReply)) {
    const disclosure = normalizedSender
      ? `Hello! I'm CallBuddy AI calling on behalf of @${normalizedSender}.`
      : "Hello! I'm CallBuddy AI.";
    return `${disclosure} ${cleanReply}`;
  }
  return cleanReply;
}

function sanitizeHistoryTurns(history = []) {
  if (!Array.isArray(history)) return [];
  return history
    .filter(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        (entry.role === "assistant" || entry.role === "user") &&
        typeof entry.content === "string" &&
        entry.content.trim().length > 0 &&
        entry.deliveryStatus !== "cancelled_before_playback" &&
        entry.deliveryStatus !== "failed"
    )
    .map((entry) => ({
      role: entry.role,
      content: entry.content,
    }));
}

function createScheduledCallIntelligenceAdapter({
  intelligenceEngine = null,
  groqClient = null,
  model = null,
  senderTag = "",
  recipientTag = "",
  mode = "scripted_reminder",
  category = "reminder",
  instructions = "",
  maxTurns = 8,
  preferences = {},
  timeoutMs = null,
} = {}) {
  let sharedEngine = intelligenceEngine;

  function ensureEngine() {
    if (!sharedEngine) {
      sharedEngine = createCentralIntelligence({ groqClient });
    }
    return sharedEngine;
  }

  const normalizedSenderTag = normalizeTagValue(senderTag);
  const normalizedRecipientTag = normalizeTagValue(recipientTag);
  const senderDisplay = normalizedSenderTag ? `@${normalizedSenderTag}` : "a CallBuddy user";
  const recipientDisplay = normalizedRecipientTag ? `@${normalizedRecipientTag}` : "the recipient";
  const boundedMaxTurns =
    Number.isInteger(maxTurns) && maxTurns >= 1 ? Math.min(maxTurns, 20) : 8;

  // Pre-clamp raw string then redact secrets BEFORE bounding to avoid splitting secrets across cutoffs
  const preBoundedInstructions = truncateUtf16Safe(String(instructions || ""), 32_000);
  const redactedInstructions = redactSecrets(
    stripControlChars(preBoundedInstructions, { preserveNewlines: true })
  ).trim();
  const safeInstructions = truncateUtf16Safe(redactedInstructions, 2000).trim();

  function validateCallId(callId) {
    if (typeof callId !== "string") {
      throw createAdapterError("INVALID_INPUT", 400, "INVALID_INPUT: callId must be a non-empty string.");
    }
    const clean = stripControlChars(callId, { preserveNewlines: false }).trim();
    if (!clean || clean.length > 128) {
      throw createAdapterError(
        "INVALID_INPUT",
        400,
        "INVALID_INPUT: callId must be between 1 and 128 characters."
      );
    }
    return clean;
  }

  function resolveAuthContext(
    actorUserId,
    subjectUserId = "",
    { recordSummary = false, recordTranscript = false } = {}
  ) {
    let validSubject = null;
    if (subjectUserId !== undefined && subjectUserId !== null && subjectUserId !== "") {
      validSubject = validateObjectId(subjectUserId);
      if (!validSubject) {
        throw createAdapterError("UNAUTHENTICATED", 401, "Invalid subjectUserId for scheduled call.");
      }
    }

    // Structural defense: suppress recipient persistent memories whenever summary or transcript recording is enabled
    // (or whenever recordTranscript is any defined non-false value)
    const transcriptEnabledOrInvalid =
      recordTranscript !== undefined && recordTranscript !== false;
    const allowPersistentRead = Boolean(
      validSubject && recordSummary !== true && !transcriptEnabledOrInvalid
    );

    if (actorUserId === undefined || actorUserId === null || actorUserId === "") {
      return {
        ...(validSubject ? { subjectUserId: validSubject } : {}),
        isGuest: false,
        allowMemoryRead: false,
        allowPersistentMemoryRead: allowPersistentRead,
        allowMemoryWrite: false,
        allowToolExecution: false,
      };
    }
    const validActor = validateObjectId(actorUserId);
    if (!validActor) {
      throw createAdapterError("UNAUTHENTICATED", 401, "Invalid actorUserId for scheduled call.");
    }
    return {
      actorUserId: validActor,
      ...(validSubject ? { subjectUserId: validSubject } : {}),
      isGuest: false,
      allowMemoryRead: false,
      allowPersistentMemoryRead: allowPersistentRead,
      allowMemoryWrite: false,
      allowToolExecution: false,
    };
  }

  async function runScheduledTurn({
    callId,
    actorUserId = "",
    subjectUserId = "",
    inputText,
    history = [],
    isOpeningTurn = false,
    isFinalAllowedTurn = false,
    signal = null,
    timeoutMs: turnTimeoutMs = null,
    recordSummary = false,
    recordTranscript = false,
  }) {
    const cleanCallId = validateCallId(callId);
    const allowSummary = recordSummary === true;
    const suppressMemoryForTranscript = recordTranscript !== undefined && recordTranscript !== false;
    const auth = resolveAuthContext(actorUserId, subjectUserId, {
      recordSummary: allowSummary,
      recordTranscript: suppressMemoryForTranscript,
    });
    const effectiveTimeoutMs =
      Number.isInteger(turnTimeoutMs) && turnTimeoutMs >= 10
        ? turnTimeoutMs
        : Number.isInteger(timeoutMs) && timeoutMs >= 10
        ? timeoutMs
        : null;

    const intel = ensureEngine();
    const res = await intel.generateTurn({
      channel: SCHEDULED_CALL_CHANNEL,
      conversationId: cleanCallId,
      auth,
      preferences,
      input: {
        text: inputText,
        speakerName: isOpeningTurn ? "system" : recipientDisplay,
      },
      history: sanitizeHistoryTurns(history),
      channelMetadata: {
        senderTag: normalizedSenderTag,
        recipientTag: normalizedRecipientTag,
        mode: mode === "conversational" ? "conversational" : "scripted_reminder",
        category: String(category || "reminder").slice(0, 40),
        maxTurns: boundedMaxTurns,
        instructions: safeInstructions,
        isOpeningTurn: Boolean(isOpeningTurn),
        isFinalAllowedTurn: Boolean(isFinalAllowedTurn),
        recordSummary: allowSummary,
        recordTranscript: suppressMemoryForTranscript,
      },
      constraints: {
        ...(typeof model === "string" && model.trim() ? { model: model.trim() } : {}),
        format: "json_object",
        stripMarkdown: false,
        maxTokens: 350,
        ...(effectiveTimeoutMs ? { timeoutMs: effectiveTimeoutMs } : {}),
      },
      signal,
    });

    if (!res?.ok) {
      const safeErr =
        res?.error || buildSafeError("LLM_UPSTREAM_FAILED", 502, "Failed to generate AI call turn.");
      throw createAdapterError(
        safeErr.code,
        safeErr.httpStatus ?? safeErr.status ?? 500,
        safeErr.message,
        safeErr.retryable
      );
    }

    const parsed = parseScheduledCallTurnWithRaw(res.text, {
      protectedTags: [normalizedSenderTag, normalizedRecipientTag],
    });
    const rawChecked = parsed.rawReply
      ? enforceHonestCallIdentity(parsed.rawReply, normalizedSenderTag, {
          isOpening: Boolean(isOpeningTurn),
        })
      : "";
    const canonicalFallback = normalizedSenderTag
      ? `Hello, this is CallBuddy AI calling on behalf of @${normalizedSenderTag}.`
      : "Hello, this is CallBuddy AI.";
    const safeReply =
      parsed.rawReply && rawChecked === canonicalFallback
        ? canonicalFallback
        : enforceHonestCallIdentity(parsed.reply, normalizedSenderTag, {
            isOpening: Boolean(isOpeningTurn),
          });
    const shouldEndCall = Boolean(isFinalAllowedTurn || parsed.shouldEndCall);
    const safeSummary = allowSummary ? parsed.summary : "";

    return {
      reply: safeReply,
      shouldEndCall,
      outcomeStatus: parsed.outcomeStatus,
      summary: safeSummary,
      modelMeta: res.modelMeta,
      requestId: res.requestId,
    };
  }

  async function executeOpeningTurn({
    callId,
    actorUserId = "",
    subjectUserId = "",
    history = [],
    signal = null,
    timeoutMs: turnTimeoutMs = null,
    recordSummary = false,
    recordTranscript = false,
  } = {}) {
    const openingDirective = `The live call with ${recipientDisplay} just connected. Greet them warmly, clearly state that you are CallBuddy AI calling on behalf of ${senderDisplay}, and communicate the purpose from caller_instructions naturally.`;
    return runScheduledTurn({
      callId,
      actorUserId,
      subjectUserId,
      inputText: openingDirective,
      history,
      isOpeningTurn: true,
      isFinalAllowedTurn: false,
      signal,
      timeoutMs: turnTimeoutMs,
      recordSummary,
      recordTranscript,
    });
  }

  async function executeReplyTurn({
    callId,
    actorUserId = "",
    subjectUserId = "",
    history = [],
    userSpeechText = "",
    isFinalAllowedTurn = false,
    signal = null,
    timeoutMs: turnTimeoutMs = null,
    recordSummary = false,
    recordTranscript = false,
  } = {}) {
    const cleanSpeech = stripControlChars(String(userSpeechText || ""), {
      preserveNewlines: true,
    }).trim();
    if (!cleanSpeech) {
      throw createAdapterError("INVALID_INPUT", 400, "INVALID_INPUT: userSpeechText is required.");
    }

    return runScheduledTurn({
      callId,
      actorUserId,
      subjectUserId,
      inputText: cleanSpeech,
      history,
      isOpeningTurn: false,
      isFinalAllowedTurn: Boolean(isFinalAllowedTurn),
      signal,
      timeoutMs: turnTimeoutMs,
      recordSummary,
      recordTranscript,
    });
  }

  return {
    executeOpeningTurn,
    executeReplyTurn,
  };
}

module.exports = {
  SCHEDULED_CALL_CHANNEL,
  VALID_OUTCOME_STATUSES: ALLOWED_MODEL_OUTCOME_SET,
  createScheduledCallIntelligenceAdapter,
  parseScheduledCallTurnResponse,
  enforceHonestCallIdentity,
};
