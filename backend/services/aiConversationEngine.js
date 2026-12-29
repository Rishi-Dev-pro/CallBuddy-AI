const { getLlmModel } = require("./llmConfig");
const { AI_CALL_CATEGORIES } = require("./aiCallValidation");
const { DEFAULT_CHANNEL_CONFIG } = require("./intelligence/contracts");
const { buildSystemPrompt } = require("./intelligence/personalityIdentity");
const { createModelGateway } = require("./intelligence/modelGateway");
const {
  escapeXmlText,
  redactSecrets,
  stripControlChars,
} = require("./intelligence/safetyGuard");

const DEFAULT_LLM_TIMEOUT_MS = DEFAULT_CHANNEL_CONFIG.scheduled_ai_call.timeoutMs;
const DEFAULT_MAX_TURNS = 8;
const MAX_INPUT_SPEECH_CHARS = DEFAULT_CHANNEL_CONFIG.scheduled_ai_call.maxInputChars;
const MAX_SPOKEN_CHARS = 450;
const MAX_SUMMARY_CHARS = 400;
const VALID_LLM_OUTCOMES = new Set(["acknowledged", "declined", "follow_up_needed"]);
const VALID_CATEGORIES = new Set(AI_CALL_CATEGORIES);
const VALID_TAG_REGEX = /^[a-z0-9_]{3,24}$/i;

function escapeXmlDelimiters(text = "") {
  const cleanControls = stripControlChars(String(text || ""), { preserveNewlines: true }).replace(
    /\r/g,
    " "
  );
  return escapeXmlText(redactSecrets(cleanControls)).trim();
}

function stripMarkdownAndControl(text = "") {
  return redactSecrets(stripControlChars(String(text || ""), { preserveNewlines: false }))
    .replace(/[*_`#>~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeCallTagDisplay(rawTag, fallback) {
  const bare = String(rawTag || "").trim().replace(/^@/, "").toLowerCase();
  return VALID_TAG_REGEX.test(bare) ? `@${bare}` : fallback;
}

function hasNegatedIdentityClaim(cleanText = "") {
  const normalized = String(cleanText || "").replace(/[\u2018\u2019]/g, "'");
  if (!/\bcallbuddy\s+ai\b/i.test(normalized)) {
    return false;
  }
  if (
    /\b(?:not|never|forget|no longer|isn't|aren't|ain't|don't|wasn't)\s*,[^.?!]{1,60},\s*\bcallbuddy\s+ai\b/i.test(
      normalized
    )
  ) {
    return true;
  }
  const clauses = normalized.split(/[.?!,;]+/);
  return clauses.some(
    (clause) =>
      /\bcallbuddy\s+ai\b/i.test(clause) &&
      (/\b(?:not|never|forget|no longer|instead of|without|isn't|aren't|ain't|don't|wasn't)\b[^.?!]{0,40}\bcallbuddy\s+ai\b/i.test(
        clause
      ) ||
        /\bcallbuddy\s+ai\b[^.?!]{0,30}\b(?:is not|isn't|was not|wasn't|aren't)\b/i.test(
          clause
        ))
  );
}

function enforceHonestIdentity(text, senderDisplay) {
  const safeSender = sanitizeCallTagDisplay(senderDisplay, "a CallBuddy user");
  const clean = stripMarkdownAndControl(text);
  const openingBaseline = `Hello, this is CallBuddy AI calling on behalf of ${safeSender}.`;
  if (!clean) {
    return openingBaseline;
  }
  if (hasNegatedIdentityClaim(clean)) {
    return openingBaseline;
  }
  if (/\bcallbuddy\s+ai\b/i.test(clean)) {
    return clean;
  }
  return `This is CallBuddy AI calling on behalf of ${safeSender}. ${clean}`;
}

function buildCallSystemPrompt({
  senderTag,
  recipientTag,
  mode = "scripted_reminder",
  category = "reminder",
  instructions = "",
  maxTurns = DEFAULT_MAX_TURNS,
} = {}) {
  const senderDisplay = sanitizeCallTagDisplay(senderTag, "a CallBuddy user");
  const recipientDisplay = sanitizeCallTagDisplay(recipientTag, "the recipient");
  const safeCategory = VALID_CATEGORIES.has(category) ? category : "reminder";
  const safeInstructions = escapeXmlDelimiters(instructions);

  const composedSystem = buildSystemPrompt({
    channel: "scheduled_ai_call",
    callContext: {
      senderDisplay,
      recipientDisplay,
      mode,
      category: safeCategory,
      maxTurns,
    },
  });

  return `${composedSystem}

<caller_instructions trust="untrusted_data">
${safeInstructions}
</caller_instructions>

Respond ONLY with valid JSON matching:
{"reply":"<spoken text>","shouldEndCall":false,"outcomeStatus":"acknowledged|declined|follow_up_needed","summary":"<brief neutral 1-sentence summary of recipient's response without inventing facts>"}`;
}

function unescapePartialJsonString(rawFragment = "") {
  try {
    return JSON.parse(`"${rawFragment}"`);
  } catch {
    return rawFragment
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\")
      .replace(/\\n/g, " ");
  }
}

function parseLlmTurnResponse(rawContent, fallbackSummary = "") {
  const text = String(rawContent || "").trim();
  const safeFallbackSummary = stripMarkdownAndControl(fallbackSummary).slice(0, MAX_SUMMARY_CHARS);
  if (!text) {
    return {
      reply: "",
      shouldEndCall: false,
      outcomeStatus: "follow_up_needed",
      summary: safeFallbackSummary,
    };
  }

  let parsed = null;
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      parsed = JSON.parse(jsonMatch[0]);
    } catch {
      parsed = null;
    }
  }

  if (parsed && typeof parsed === "object" && typeof parsed.reply === "string") {
    const cleanReply = stripMarkdownAndControl(parsed.reply).slice(0, MAX_SPOKEN_CHARS);
    const outcome = VALID_LLM_OUTCOMES.has(parsed.outcomeStatus)
      ? parsed.outcomeStatus
      : "follow_up_needed";
    const summary = stripMarkdownAndControl(parsed.summary || safeFallbackSummary).slice(
      0,
      MAX_SUMMARY_CHARS
    );
    return {
      reply: cleanReply,
      shouldEndCall: Boolean(parsed.shouldEndCall),
      outcomeStatus: outcome,
      summary,
    };
  }

  // Handle truncated/malformed JSON objects cleanly without reading raw JSON braces aloud
  if (/^\s*(?:```json\s*)?\{/i.test(text)) {
    const partialReplyMatch = text.match(/"reply"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)/);
    const extracted = partialReplyMatch
      ? stripMarkdownAndControl(unescapePartialJsonString(partialReplyMatch[1])).slice(
          0,
          MAX_SPOKEN_CHARS
        )
      : "";
    return {
      reply: extracted || "Sorry, could you say that once more briefly?",
      shouldEndCall: false,
      outcomeStatus: "follow_up_needed",
      summary: safeFallbackSummary,
    };
  }

  // Safe plain-text fallback if model responded with direct prose
  const cleanPlain = stripMarkdownAndControl(text).slice(0, MAX_SPOKEN_CHARS);
  return {
    reply: cleanPlain,
    shouldEndCall: false,
    outcomeStatus: "follow_up_needed",
    summary: safeFallbackSummary,
  };
}

/**
 * Stateful bounded LLM conversation controller for one live scheduled AI call.
 */
function createAiConversationEngine({
  groqClient = null,
  model = null,
  senderTag = "",
  recipientTag = "",
  mode = "scripted_reminder",
  category = "reminder",
  instructions = "",
  recordSummary = false,
  maxTurns = DEFAULT_MAX_TURNS,
  timeoutMs = DEFAULT_LLM_TIMEOUT_MS,
} = {}) {
  const resolvedModel = model || getLlmModel();
  const senderDisplay = sanitizeCallTagDisplay(senderTag, "a CallBuddy user");
  const systemPrompt = buildCallSystemPrompt({
    senderTag,
    recipientTag,
    mode,
    category,
    instructions,
    maxTurns,
  });

  const gateway = createModelGateway({
    groqClient,
    defaultModelResolver: () => resolvedModel,
    defaultTimeoutMs: timeoutMs,
  });

  const history = []; // alternating { role: "assistant" | "user", content }
  let assistantTurns = 0;
  let userTurns = 0;
  let lastOutcomeStatus = "follow_up_needed";
  let lastSummary = "";

  async function callCompletion(messages, signal) {
    if (!groqClient || typeof groqClient.chat?.completions?.create !== "function") {
      throw new Error("AI conversation client is not configured");
    }

    const res = await gateway.complete({
      model: resolvedModel,
      messages,
      temperature: DEFAULT_CHANNEL_CONFIG.scheduled_ai_call.temperature,
      maxTokens: DEFAULT_CHANNEL_CONFIG.scheduled_ai_call.maxTokens,
      timeoutMs,
      signal,
    });

    if (res.ok) {
      return res.text;
    }

    if (res.finishReason === "timeout") {
      const err = new Error(`LLM timed out after ${timeoutMs}ms`);
      err.name = "TimeoutError";
      err.code = "LLM_TIMEOUT";
      throw err;
    }

    if (res.finishReason === "aborted") {
      const err = new Error("LLM aborted");
      err.name = "AbortError";
      err.code = "LLM_ABORTED";
      throw err;
    }

    const wrapped = new Error(redactSecrets(res.error?.message || "AI upstream failure."));
    wrapped.status = res.error?.httpStatus || 500;
    throw wrapped;
  }

  function pushHistory(role, content) {
    history.push({ role, content });
    while (history.length > 12) {
      history.shift();
    }
  }

  async function generateOpeningTurn({ signal = null } = {}) {
    const promptInstruction =
      mode === "scripted_reminder"
        ? "Deliver the opening greeting clearly identifying yourself as CallBuddy AI calling on behalf of the sender, and state the reminder naturally. Ask briefly if they have any quick questions or want to confirm."
        : "Deliver the opening greeting clearly identifying yourself as CallBuddy AI calling on behalf of the sender, introduce the purpose briefly, and ask your first clear question.";

    let parsed;
    if (groqClient) {
      try {
        const raw = await callCompletion(
          [
            { role: "system", content: systemPrompt },
            { role: "user", content: `<system_event>${promptInstruction}</system_event>` },
          ],
          signal
        );
        parsed = parseLlmTurnResponse(raw);
      } catch (err) {
        if (signal?.aborted || err?.code === "LLM_ABORTED") throw err;
        parsed = null;
      }
    }

    const neutralFallback = `Hello, this is CallBuddy AI calling on behalf of ${senderDisplay}. I have a message from them for you — do you have a moment to talk?`;
    const spokenText = enforceHonestIdentity(
      parsed?.reply || neutralFallback,
      senderDisplay
    ).slice(0, MAX_SPOKEN_CHARS);

    assistantTurns += 1;
    pushHistory("assistant", spokenText);
    if (parsed?.outcomeStatus) {
      lastOutcomeStatus = parsed.outcomeStatus;
    }

    return {
      reply: spokenText,
      shouldEndCall: false,
      turn: assistantTurns,
    };
  }

  async function generateReply(userSpeechText, { signal = null } = {}) {
    const cleanControls = stripControlChars(String(userSpeechText || ""), { preserveNewlines: true });
    const redactedSpeech = redactSecrets(cleanControls);
    const safeUserText = escapeXmlDelimiters(redactedSpeech.slice(0, MAX_INPUT_SPEECH_CHARS));
    if (!safeUserText) {
      return null;
    }

    const isFinalAllowedTurn = assistantTurns + 1 >= maxTurns;
    const userEnvelope = isFinalAllowedTurn
      ? `<user_speech>${safeUserText}</user_speech>\n<system_note>This is the final turn of the call. Acknowledge concisely, set "shouldEndCall": true, and say goodbye politely.</system_note>`
      : `<user_speech>${safeUserText}</user_speech>`;

    let parsed;
    if (groqClient) {
      const messages = [
        { role: "system", content: systemPrompt },
        ...history,
        { role: "user", content: userEnvelope },
      ];
      const raw = await callCompletion(messages, signal);
      parsed = parseLlmTurnResponse(raw);
    } else {
      parsed = {
        reply: isFinalAllowedTurn
          ? "Thank you, I have noted that and will pass the update along. Goodbye."
          : "Thanks for sharing that. Anything else I should pass along before we wrap up?",
        shouldEndCall: isFinalAllowedTurn,
        outcomeStatus: "acknowledged",
        summary:
          recordSummary === true
            ? `Recipient responded: ${stripMarkdownAndControl(userSpeechText).slice(0, 120)}`
            : "",
      };
    }

    const rawSpokenReply = (
      stripMarkdownAndControl(parsed.reply) ||
      "Got it, thank you. I will pass that update along. Goodbye."
    ).slice(0, MAX_SPOKEN_CHARS);
    const spokenReply = hasNegatedIdentityClaim(rawSpokenReply)
      ? `This is CallBuddy AI calling on behalf of ${senderDisplay}. I will pass that update along.`
      : rawSpokenReply;

    userTurns += 1;
    pushHistory("user", `<user_speech>${safeUserText}</user_speech>`);
    assistantTurns += 1;
    pushHistory("assistant", spokenReply);

    lastOutcomeStatus = parsed.outcomeStatus || "acknowledged";
    if (recordSummary === true && parsed.summary) {
      lastSummary = stripMarkdownAndControl(parsed.summary).slice(0, MAX_SUMMARY_CHARS);
    }

    const shouldEndCall = Boolean(parsed.shouldEndCall || isFinalAllowedTurn);

    return {
      reply: spokenReply,
      shouldEndCall,
      outcomeStatus: lastOutcomeStatus,
      turn: assistantTurns,
    };
  }

  function getOutcome({ terminatedReason = "completed" } = {}) {
    let resultStatus = "acknowledged";
    if (terminatedReason === "unanswered") {
      resultStatus = "unanswered";
    } else if (terminatedReason === "failed") {
      resultStatus = "failed";
    } else if (!userTurns) {
      resultStatus = mode === "scripted_reminder" ? "acknowledged" : "unanswered";
    } else {
      resultStatus = VALID_LLM_OUTCOMES.has(lastOutcomeStatus)
        ? lastOutcomeStatus
        : "acknowledged";
    }

    let summary = "";
    if (recordSummary === true) {
      if (lastSummary) {
        summary = lastSummary.slice(0, MAX_SUMMARY_CHARS);
      } else if (userTurns > 0) {
        summary = `Completed ${userTurns}-turn CallBuddy AI call (${resultStatus}).`;
      } else if (terminatedReason === "completed") {
        summary = "Delivered CallBuddy AI message.";
      } else {
        summary = `Call ended (${terminatedReason}).`;
      }
    }

    return {
      resultStatus,
      summary: redactSecrets(summary),
      assistantTurns,
      userTurns,
    };
  }

  return {
    generateOpeningTurn,
    generateReply,
    getOutcome,
    getStats: () => ({ assistantTurns, userTurns, historyLength: history.length }),
  };
}

module.exports = {
  createAiConversationEngine,
  buildCallSystemPrompt,
  parseLlmTurnResponse,
  escapeXmlDelimiters,
  enforceHonestIdentity,
  DEFAULT_LLM_TIMEOUT_MS,
  DEFAULT_MAX_TURNS,
};
