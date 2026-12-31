const crypto = require("node:crypto");
const { buildSystemPrompt } = require("./intelligence/personalityIdentity");
const { DEFAULT_CHANNEL_CONFIG } = require("./intelligence/contracts");
const { buildScheduledCallPromptParts } = require("./intelligence/promptAssembler");
const { escapeXmlText, redactSecrets, stripControlChars, truncateUtf16Safe } = require("./intelligence/safetyGuard");
const { TAG_REGEX } = require("./identity");
const { AI_CALL_CATEGORIES } = require("./aiCallValidation");
const {
  createScheduledCallIntelligenceAdapter,
  parseScheduledCallTurnResponse,
  enforceHonestCallIdentity,
} = require("./adapters/scheduledCallIntelligenceAdapter");

const DEFAULT_LLM_TIMEOUT_MS = DEFAULT_CHANNEL_CONFIG.scheduled_ai_call.timeoutMs;
const DEFAULT_MAX_TURNS = 8;
const ALLOWED_CATEGORY_SET = new Set(AI_CALL_CATEGORIES);
const DELIVERY_STATE_RANK = Object.freeze({
  playback_started: 1,
  playback_interrupted: 2,
  failed: 3,
  playback_submitted: 4,
  played: 5,
});

function escapeXmlDelimiters(text = "") {
  const clean = redactSecrets(
    stripControlChars(String(text || ""), { preserveNewlines: true })
  )
    .replace(/\r/g, " ")
    .trim();
  return escapeXmlText(clean);
}

function buildCallSystemPrompt({
  senderTag = "",
  recipientTag = "",
  mode = "scripted_reminder",
  category = "reminder",
  instructions = "",
  maxTurns = DEFAULT_MAX_TURNS,
  preferences = {},
} = {}) {
  const { callContext, callerInstructionsSection } = buildScheduledCallPromptParts({
    senderTag,
    recipientTag,
    mode,
    category,
    instructions,
    maxTurns,
  });

  return buildSystemPrompt({
    channel: "scheduled_ai_call",
    preferences,
    callContext,
    callerInstructionsSection,
  });
}

function createTurnId(prefix = "turn") {
  return `${prefix}_${crypto.randomUUID()}`;
}

function createAiConversationEngine({
  groqClient = null,
  intelligenceEngine = null,
  callId = "",
  actorUserId = "",
  subjectUserId = "",
  model = null,
  senderTag = "",
  recipientTag = "",
  mode = "scripted_reminder",
  category = "reminder",
  instructions = "",
  recordSummary = false,
  recordTranscript = false,
  onTurnCommitted = null,
  maxTurns = DEFAULT_MAX_TURNS,
  preferences = {},
  llmTimeoutMs = null,
  timeoutMs = null,
} = {}) {
  const effectiveCallId =
    typeof callId === "string" && callId.trim() ? callId.trim() : createTurnId("sched_call");
  const effectiveTimeoutMs =
    llmTimeoutMs !== null && llmTimeoutMs !== undefined
      ? llmTimeoutMs
      : timeoutMs !== null && timeoutMs !== undefined
      ? timeoutMs
      : DEFAULT_LLM_TIMEOUT_MS;
  const allowSummary = recordSummary === true;
  const allowTranscriptCapture = recordTranscript === true;
  // Fail closed for private memory suppression on any defined non-false recordTranscript value
  const suppressMemoryForTranscript =
    recordTranscript !== undefined && recordTranscript !== false;
  const notifyTurnCommitted =
    allowTranscriptCapture && typeof onTurnCommitted === "function" ? onTurnCommitted : null;
  const parsedMaxTurns = Number.isInteger(maxTurns) && maxTurns >= 1 ? maxTurns : DEFAULT_MAX_TURNS;
  const boundedMaxTurns = Math.min(parsedMaxTurns, 20);
  const resolvedMode = mode === "conversational" ? "conversational" : "scripted_reminder";

  const adapter = createScheduledCallIntelligenceAdapter({
    intelligenceEngine,
    groqClient,
    model,
    senderTag,
    recipientTag,
    mode: resolvedMode,
    category,
    instructions,
    maxTurns: boundedMaxTurns,
    preferences,
    timeoutMs: effectiveTimeoutMs,
  });

  const history = [];
  const conversationLog = [];
  const committedKeys = new Set();
  const historyIndexByTurnKey = new Map();

  let userTurns = 0;
  let assistantTurns = 0;
  let fallbackUsedCount = 0;
  let cancelledAssistantTurns = 0;
  let latestOutcomeStatus = "";
  let latestSummary = "";

  const normalizedSender = stripControlChars(String(senderTag || ""), { preserveNewlines: false })
    .replace(/^@+/, "")
    .trim()
    .toLowerCase();
  const normalizedRecipient = stripControlChars(String(recipientTag || ""), { preserveNewlines: false })
    .replace(/^@+/, "")
    .trim()
    .toLowerCase();

  const cleanSenderDisplay = TAG_REGEX.test(normalizedSender)
    ? `@${normalizedSender}`
    : "a CallBuddy user";
  const cleanRecipientDisplay = TAG_REGEX.test(normalizedRecipient)
    ? `@${normalizedRecipient}`
    : "there";

  function buildScriptedOpeningFallback() {
    const cleanCat = String(category || "reminder").trim().toLowerCase();
    const safeCategory = ALLOWED_CATEGORY_SET.has(cleanCat)
      ? cleanCat.replace(/_/g, " ")
      : "reminder";
    return `Hi ${cleanRecipientDisplay}, this is CallBuddy AI calling on behalf of ${cleanSenderDisplay} with a scheduled ${safeCategory}. Is now an okay time to talk?`;
  }

  function recordUserSpeechTurn(userSpeechText, { turnId = null } = {}) {
    const cleanText = redactSecrets(
      stripControlChars(String(userSpeechText || ""), { preserveNewlines: false })
    ).trim();
    if (!cleanText) return false;
    const id = turnId || createTurnId("user");
    const key = `user:${id}`;
    if (committedKeys.has(key)) return false;

    committedKeys.add(key);
    const nowTs = Date.now();
    history.push({ role: "user", content: cleanText });
    conversationLog.push({
      turnId: id,
      role: "user",
      content: cleanText,
      deliveryStatus: "received",
      playbackConfirmed: true,
      framesSent: 0,
      totalFrames: 0,
      timestamp: nowTs,
    });
    userTurns += 1;
    if (notifyTurnCommitted) {
      try {
        notifyTurnCommitted({
          turnId: id,
          speaker: "human",
          role: "user",
          content: cleanText,
          deliveryStatus: "received",
          playbackConfirmed: true,
          framesSent: 0,
          totalFrames: 0,
          timestamp: nowTs,
        });
      } catch {
        // Transcript persistence hooks must never disrupt live voice conversation flow
      }
    }
    return true;
  }

  function commitAssistantTurn({
    turnId = null,
    reply = "",
    shouldEndCall = false,
    outcomeStatus = "",
    summary = "",
    deliveryStatus = "playback_submitted",
    playbackConfirmed = false,
    framesSent = 0,
    totalFrames = 0,
  } = {}) {
    const cleanReply = redactSecrets(
      stripControlChars(String(reply || ""), { preserveNewlines: false })
    ).trim();
    if (!cleanReply) return false;
    const id = turnId || createTurnId("assistant");
    const key = `assistant:${id}`;
    if (committedKeys.has(`cancelled:assistant:${id}`)) {
      return false;
    }

    const entryContent =
      deliveryStatus === "playback_interrupted"
        ? `[Partially spoken before interruption]: ${cleanReply}`
        : deliveryStatus === "failed"
        ? `[Speech failed during playback]: ${cleanReply}`
        : cleanReply;

    if (committedKeys.has(key)) {
      const existing = conversationLog.find((item) => item.turnId === id && item.role === "assistant");
      if (existing) {
        // Monotonic lifecycle precedence: playback_started(1) < playback_interrupted(2) < failed(3) < playback_submitted(4) < played(5)
        const existingRank = DELIVERY_STATE_RANK[existing.deliveryStatus] || 0;
        const nextRank = DELIVERY_STATE_RANK[deliveryStatus] || 0;
        if (nextRank >= existingRank) {
          existing.deliveryStatus = deliveryStatus;
          const histIdx = historyIndexByTurnKey.get(key);
          if (Number.isInteger(histIdx) && history[histIdx]) {
            history[histIdx].content = entryContent;
          }
        }
        existing.playbackConfirmed = Boolean(existing.playbackConfirmed || playbackConfirmed);
        if (Number.isFinite(framesSent) && framesSent > Number(existing.framesSent || 0)) {
          existing.framesSent = framesSent;
        }
        if (Number.isFinite(totalFrames) && totalFrames > 0) {
          existing.totalFrames = totalFrames;
        }
        if (notifyTurnCommitted && deliveryStatus !== "playback_started") {
          try {
            notifyTurnCommitted({
              turnId: id,
              speaker: "ai",
              role: "assistant",
              content: existing.content,
              deliveryStatus: existing.deliveryStatus,
              playbackConfirmed: existing.playbackConfirmed,
              framesSent: existing.framesSent,
              totalFrames: existing.totalFrames,
              timestamp: existing.timestamp,
            });
          } catch {
            // Transcript persistence hooks must never disrupt live voice conversation flow
          }
        }
      }
      return false;
    }

    committedKeys.add(key);
    const nowTs = Date.now();
    historyIndexByTurnKey.set(key, history.length);
    history.push({ role: "assistant", content: entryContent });
    conversationLog.push({
      turnId: id,
      role: "assistant",
      content: cleanReply,
      shouldEndCall: Boolean(shouldEndCall),
      deliveryStatus,
      playbackConfirmed: Boolean(playbackConfirmed),
      framesSent: Number(framesSent || 0),
      totalFrames: Number(totalFrames || 0),
      timestamp: nowTs,
    });
    assistantTurns += 1;

    if (notifyTurnCommitted && deliveryStatus !== "playback_started") {
      try {
        notifyTurnCommitted({
          turnId: id,
          speaker: "ai",
          role: "assistant",
          content: cleanReply,
          deliveryStatus,
          playbackConfirmed: Boolean(playbackConfirmed),
          framesSent: Number(framesSent || 0),
          totalFrames: Number(totalFrames || 0),
          timestamp: nowTs,
        });
      } catch {
        // Transcript persistence hooks must never disrupt live voice conversation flow
      }
    }

    if (outcomeStatus) {
      latestOutcomeStatus = outcomeStatus;
    }
    if (allowSummary && summary) {
      latestSummary = summary;
    }
    return true;
  }

  function recordCancelledTurn({
    turnId = null,
    role = "assistant",
    content = "",
    reason = "cancelled_before_playback",
  } = {}) {
    const id = turnId || createTurnId("cancel");
    const key = `cancelled:${role}:${id}`;
    if (committedKeys.has(key) || committedKeys.has(`assistant:${id}`)) {
      return false;
    }
    committedKeys.add(key);
    cancelledAssistantTurns += role === "assistant" ? 1 : 0;
    conversationLog.push({
      turnId: id,
      role,
      content: redactSecrets(
        stripControlChars(String(content || ""), { preserveNewlines: false })
      ).trim(),
      deliveryStatus: "cancelled_before_playback",
      playbackConfirmed: false,
      framesSent: 0,
      totalFrames: 0,
      reason:
        truncateUtf16Safe(
          stripControlChars(String(reason || "cancelled_before_playback"), {
            preserveNewlines: false,
          }),
          120
        ).trim() || "cancelled_before_playback",
      timestamp: Date.now(),
    });
    return true;
  }

  async function generateOpeningTurn({
    signal = null,
    deferCommit = false,
    turnId = null,
  } = {}) {
    const resolvedTurnId = turnId || createTurnId("open");

    if (!groqClient && !intelligenceEngine) {
      fallbackUsedCount += 1;
      const fallbackTurn = {
        turnId: resolvedTurnId,
        reply: buildScriptedOpeningFallback(),
        shouldEndCall: false,
        outcomeStatus: "",
        summary: "",
        fallbackUsed: true,
      };
      if (!deferCommit) {
        commitAssistantTurn({ ...fallbackTurn, deliveryStatus: "playback_submitted" });
      }
      return fallbackTurn;
    }

    try {
      const turn = await adapter.executeOpeningTurn({
        callId: effectiveCallId,
        actorUserId,
        subjectUserId,
        history,
        signal,
        timeoutMs: effectiveTimeoutMs,
        recordSummary: allowSummary,
        recordTranscript: suppressMemoryForTranscript,
      });

      const resolved = {
        turnId: resolvedTurnId,
        reply: turn.reply || buildScriptedOpeningFallback(),
        shouldEndCall: Boolean(turn.shouldEndCall),
        outcomeStatus: turn.outcomeStatus || "",
        summary: turn.summary || "",
        fallbackUsed: !turn.reply,
      };

      if (!deferCommit) {
        commitAssistantTurn({ ...resolved, deliveryStatus: "playback_submitted" });
      }
      return resolved;
    } catch (err) {
      if (
        signal?.aborted ||
        err?.code === "LLM_ABORTED" ||
        err?.name === "AbortError" ||
        err?.code === "UNAUTHENTICATED" ||
        err?.code === "INVALID_INPUT" ||
        err?.code === "LLM_AUTH_FAILED" ||
        err?.status === 401 ||
        err?.status === 403
      ) {
        throw err;
      }
      fallbackUsedCount += 1;
      const fallbackTurn = {
        turnId: resolvedTurnId,
        reply: buildScriptedOpeningFallback(),
        shouldEndCall: false,
        outcomeStatus: "",
        summary: "",
        fallbackUsed: true,
      };
      if (!deferCommit) {
        commitAssistantTurn({ ...fallbackTurn, deliveryStatus: "playback_submitted" });
      }
      return fallbackTurn;
    }
  }

  async function generateReply(
    userSpeechText,
    { signal = null, deferCommit = false, turnId = null, commitUserOnGenerate = true } = {}
  ) {
    const cleanSpeech = String(userSpeechText || "").trim();
    if (!cleanSpeech) {
      return null;
    }

    const resolvedTurnId = turnId || createTurnId("reply");
    const isFinalAllowedTurn = assistantTurns + 1 >= boundedMaxTurns;

    if (!groqClient && !intelligenceEngine) {
      if (commitUserOnGenerate) {
        recordUserSpeechTurn(cleanSpeech, { turnId: `usr_${resolvedTurnId}` });
      }
      fallbackUsedCount += 1;
      const fallbackTurn = {
        turnId: resolvedTurnId,
        reply: "Thank you for letting me know. I will share that update. Goodbye!",
        shouldEndCall: true,
        outcomeStatus: "acknowledged",
        summary: allowSummary ? "Recipient responded to the reminder." : "",
        fallbackUsed: true,
      };
      if (!deferCommit) {
        commitAssistantTurn({ ...fallbackTurn, deliveryStatus: "playback_submitted" });
      }
      return fallbackTurn;
    }

    const turn = await adapter.executeReplyTurn({
      callId: effectiveCallId,
      actorUserId,
      subjectUserId,
      history,
      userSpeechText: cleanSpeech,
      isFinalAllowedTurn,
      signal,
      timeoutMs: effectiveTimeoutMs,
      recordSummary: allowSummary,
      recordTranscript: suppressMemoryForTranscript,
    });

    if (commitUserOnGenerate && !signal?.aborted) {
      recordUserSpeechTurn(cleanSpeech, { turnId: `usr_${resolvedTurnId}` });
    }

    const usedFallbackReply = !turn.reply;
    const replyText =
      turn.reply || "Thank you for your time. Have a great day!";
    const resolved = {
      turnId: resolvedTurnId,
      reply: replyText,
      shouldEndCall: Boolean(isFinalAllowedTurn || usedFallbackReply || turn.shouldEndCall),
      outcomeStatus: turn.outcomeStatus || (isFinalAllowedTurn ? "acknowledged" : ""),
      summary: turn.summary || "",
      fallbackUsed: usedFallbackReply,
    };

    if (!deferCommit) {
      commitAssistantTurn({ ...resolved, deliveryStatus: "playback_submitted" });
    }

    return resolved;
  }

  function getOutcome({ terminatedReason = "completed", durationSeconds = 0 } = {}) {
    let resultStatus = "";
    if (terminatedReason === "rejected" || terminatedReason === "declined") {
      resultStatus = "declined";
    } else if (
      terminatedReason === "unanswered" ||
      terminatedReason === "silence_timeout" ||
      terminatedReason === "no_answer" ||
      terminatedReason === "missed"
    ) {
      resultStatus = "unanswered";
    } else if (terminatedReason === "failed") {
      resultStatus = "failed";
    } else if (terminatedReason === "cancelled") {
      resultStatus = "cancelled";
    } else if (latestOutcomeStatus) {
      resultStatus = latestOutcomeStatus;
    } else if (assistantTurns > 0 && (resolvedMode === "scripted_reminder" || userTurns > 0)) {
      resultStatus = "acknowledged";
    } else if (userTurns === 0) {
      resultStatus = "unanswered";
    } else {
      resultStatus = "follow_up_needed";
    }

    const computedSummary = allowSummary
      ? latestSummary ||
        (assistantTurns > 0 ? "Call completed after CallBuddy AI spoke with the recipient." : "")
      : "";

    return {
      resultStatus,
      summary: computedSummary,
      durationSeconds: Math.max(0, Math.round(Number(durationSeconds) || 0)),
      userTurns,
      assistantTurns,
    };
  }

  function getConversationLog() {
    return conversationLog.map((entry) => ({ ...entry }));
  }

  function getStats() {
    return {
      userTurns,
      assistantTurns,
      totalTurns: userTurns + assistantTurns,
      fallbackUsedCount,
      historyLength: history.length,
      cancelledAssistantTurns,
    };
  }

  return {
    generateOpeningTurn,
    generateReply,
    recordUserSpeechTurn,
    commitAssistantTurn,
    recordCancelledTurn,
    getOutcome,
    getConversationLog,
    getStats,
  };
}

module.exports = {
  DEFAULT_LLM_TIMEOUT_MS,
  DEFAULT_MAX_TURNS,
  escapeXmlDelimiters,
  buildCallSystemPrompt,
  parseLlmTurnResponse: parseScheduledCallTurnResponse,
  enforceHonestIdentity: enforceHonestCallIdentity,
  createAiConversationEngine,
};
