const {
  DEFAULT_MEMORY_SNAPSHOT_LIMIT,
  normalizeIntelligenceRequest,
  buildSafeError,
  buildErrorResponse,
  buildSuccessResponse,
} = require("./contracts");
const {
  resolveAuthorizedMemories,
  resolvePersistentMemories,
} = require("./memoryManager");
const { prepareHistoryMessages } = require("./contextManager");
const { assemblePromptMessages } = require("./promptAssembler");
const { sanitizeUserInput, sanitizeOutputText } = require("./safetyGuard");

function createConversationOrchestrator({ modelGateway, persistentMemoryStore = null }) {
  async function executeTurn(rawRequest) {
    const check = normalizeIntelligenceRequest(rawRequest);
    if (!check.valid) {
      return buildErrorResponse({
        requestId: rawRequest?.requestId || "",
        finishReason: "error",
        error: check.error,
      });
    }

    const req = check.value;
    const cleanInput = sanitizeUserInput(req.input.text, {
      maxChars: req.constraints.maxInputChars,
    });
    if (!cleanInput) {
      return buildErrorResponse({
        requestId: req.requestId,
        finishReason: "error",
        error: buildSafeError("INVALID_INPUT", 400, "Message is required."),
      });
    }

    if (req.signal?.aborted) {
      return buildErrorResponse({
        requestId: req.requestId,
        finishReason: "aborted",
        error: buildSafeError("LLM_ABORTED", 499, "AI request was cancelled."),
        concurrencyMeta: {
          expectedContextVersion: req.concurrency.expectedContextVersion,
        },
      });
    }

    const historyMessages =
      req.channel === "chat" || req.channel === "scheduled_ai_call"
        ? prepareHistoryMessages({
            history: req.history,
            maxTurns: req.constraints.maxHistoryTurns,
          })
        : [];

    const sessionMemories = resolveAuthorizedMemories(
      {
        auth: req.auth,
        channel: req.channel,
        conversationId: req.conversationId,
        sessionDoc: req.sessionDoc,
        queryText: cleanInput,
        history: historyMessages,
      },
      { maxItems: DEFAULT_MEMORY_SNAPSHOT_LIMIT }
    );

    const persistentResolved = await resolvePersistentMemories({
      persistentMemoryStore,
      auth: req.auth,
      channel: req.channel,
      channelMetadata: req.channelMetadata,
      queryText: cleanInput,
      history: historyMessages,
    });
    const persistentMemories = persistentResolved.items || [];

    const recentMemory =
      req.channel === "voice_room" && typeof req.channelMetadata?.recentMemory === "string"
        ? req.channelMetadata.recentMemory
        : "";

    const messages = assemblePromptMessages({
      channel: req.channel,
      inputText: cleanInput,
      speakerName: req.input.speakerName,
      historyMessages,
      memories: sessionMemories,
      persistentMemories,
      recentMemory,
      channelMetadata:
        req.channel === "scheduled_ai_call" || req.channel === "voice_room"
          ? req.channelMetadata
          : null,
      preferences: req.preferences,
      maxInputChars: req.constraints.maxInputChars,
    });

    const gatewayResult = await modelGateway.complete({
      ...(req.constraints.model ? { model: req.constraints.model } : {}),
      messages,
      temperature: req.constraints.temperature,
      maxTokens: req.constraints.maxTokens,
      responseFormat: req.constraints.format,
      ...(req.constraints.timeoutMs !== null ? { timeoutMs: req.constraints.timeoutMs } : {}),
      signal: req.signal,
    });

    if (!gatewayResult.ok) {
      return buildErrorResponse({
        requestId: req.requestId,
        finishReason: gatewayResult.finishReason,
        error: gatewayResult.error,
        modelMeta: gatewayResult.modelMeta,
        concurrencyMeta: {
          expectedContextVersion: req.concurrency.expectedContextVersion,
        },
      });
    }

    const sanitizedText = sanitizeOutputText(gatewayResult.text, {
      stripMarkdown: req.constraints.stripMarkdown,
      maxChars: req.constraints.maxSpokenChars,
    });
    const safeReply =
      req.constraints.format === "json_object"
        ? sanitizedText
        : sanitizedText || "Sorry, I could not generate a reply.";

    if (persistentMemories.length > 0 && persistentResolved.ownerId && persistentMemoryStore?.markMemoriesAccessed) {
      Promise.resolve(
        persistentMemoryStore.markMemoriesAccessed(
          persistentResolved.ownerId,
          persistentResolved.selectedIds
        )
      ).catch(() => {});
    }

    return buildSuccessResponse({
      requestId: req.requestId,
      text: safeReply,
      structured: null,
      finishReason: gatewayResult.finishReason,
      modelMeta: gatewayResult.modelMeta,
      memoryMeta: {
        readCount: sessionMemories.length + persistentMemories.length,
        sessionReadCount: sessionMemories.length,
        persistentReadCount: persistentMemories.length,
      },
      concurrencyMeta: {
        expectedContextVersion: req.concurrency.expectedContextVersion,
      },
    });
  }

  return {
    executeTurn,
  };
}

module.exports = {
  createConversationOrchestrator,
};
