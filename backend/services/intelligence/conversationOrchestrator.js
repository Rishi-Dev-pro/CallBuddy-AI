const {
  DEFAULT_MEMORY_SNAPSHOT_LIMIT,
  DEFAULT_TOOL_EXECUTION_LIMITS,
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
const {
  assemblePromptMessages,
  formatToolResultMessage,
} = require("./promptAssembler");
const { sanitizeUserInput, sanitizeOutputText } = require("./safetyGuard");

function createConversationOrchestrator({
  modelGateway,
  persistentMemoryStore = null,
  toolRegistry = null,
  toolPolicy = null,
  toolOrchestrator = null,
  toolLimits = DEFAULT_TOOL_EXECUTION_LIMITS,
}) {
  const maxToolCallsPerTurn = Math.max(
    1,
    Math.min(
      8,
      Math.floor(Number(toolLimits?.maxToolCallsPerTurn) || DEFAULT_TOOL_EXECUTION_LIMITS.maxToolCallsPerTurn)
    )
  );
  const maxRounds = Math.max(
    1,
    Math.min(5, Math.floor(Number(toolLimits?.maxRounds) || DEFAULT_TOOL_EXECUTION_LIMITS.maxRounds))
  );
  const totalToolBudgetMs = Math.max(
    500,
    Math.min(
      30_000,
      Math.floor(Number(toolLimits?.totalToolBudgetMs) || DEFAULT_TOOL_EXECUTION_LIMITS.totalToolBudgetMs)
    )
  );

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

    const permittedSpecs =
      req.auth.allowToolExecution === true && toolRegistry && toolPolicy && toolOrchestrator
        ? toolRegistry.buildModelToolSpecs(
            toolPolicy
              .getPermittedToolsForTurn(toolRegistry, {
                auth: req.auth,
                channel: req.channel,
                conversationId: req.conversationId,
                channelMetadata: req.channelMetadata,
                sessionDoc: req.sessionDoc,
              })
              .map((t) => t.name)
          )
        : [];
    const toolsEnabled = permittedSpecs.length > 0;

    const messages = assemblePromptMessages({
      channel: req.channel,
      inputText: cleanInput,
      speakerName: req.input.speakerName,
      historyMessages,
      memories: sessionMemories,
      persistentMemories,
      recentMemory,
      channelMetadata:
        req.channel === "scheduled_ai_call" || req.channel === "voice_room" || req.channel === "chat"
          ? req.channelMetadata
          : null,
      preferences: req.preferences,
      maxInputChars: req.constraints.maxInputChars,
      toolsEnabled,
    });

    const conversationMessages = [...messages];
    const toolResultsSummary = [];
    const pendingActionsSummary = [];
    const pendingActionIds = new Set();
    const newlyCreatedActionIds = new Set();
    const executedCallKeys = new Set();
    const turnToolCallIds = new Set();
    let totalToolCallsExecuted = 0;
    let toolTimeUsedMs = 0;
    let awaitingUserConfirmation = false;
    let finalGatewayResult = null;

    if (!toolsEnabled) {
      finalGatewayResult = await modelGateway.complete({
        ...(req.constraints.model ? { model: req.constraints.model } : {}),
        messages: conversationMessages,
        temperature: req.constraints.temperature,
        maxTokens: req.constraints.maxTokens,
        responseFormat: req.constraints.format,
        ...(req.constraints.timeoutMs !== null ? { timeoutMs: req.constraints.timeoutMs } : {}),
        signal: req.signal,
      });
    } else {
      // Bounded multi-round tool execution loop: maxRounds tool rounds followed by final no-tools synthesis if needed
      for (let round = 0; round <= maxRounds; round += 1) {
        if (req.signal?.aborted) {
          return buildErrorResponse({
            requestId: req.requestId,
            finishReason: "aborted",
            error: buildSafeError("LLM_ABORTED", 499, "AI request was cancelled."),
            createdActionIds: Array.from(newlyCreatedActionIds),
            concurrencyMeta: {
              expectedContextVersion: req.concurrency.expectedContextVersion,
            },
          });
        }

        const allowToolsThisCall =
          round < maxRounds &&
          !awaitingUserConfirmation &&
          totalToolCallsExecuted < maxToolCallsPerTurn &&
          toolTimeUsedMs < totalToolBudgetMs;
        const roundGatewayResult = await modelGateway.complete({
          ...(req.constraints.model ? { model: req.constraints.model } : {}),
          messages: conversationMessages,
          temperature: req.constraints.temperature,
          maxTokens: req.constraints.maxTokens,
          responseFormat: req.constraints.format,
          ...(allowToolsThisCall
            ? { tools: permittedSpecs, toolChoice: "auto", usedToolCallIds: turnToolCallIds }
            : {}),
          ...(req.constraints.timeoutMs !== null ? { timeoutMs: req.constraints.timeoutMs } : {}),
          signal: req.signal,
        });

        finalGatewayResult = roundGatewayResult;
        if (!roundGatewayResult.ok) {
          break;
        }

        const modelToolCalls = Array.isArray(roundGatewayResult.toolCalls)
          ? roundGatewayResult.toolCalls
          : [];

        // Model answered directly or tools were disabled on synthesis round
        if (!allowToolsThisCall || modelToolCalls.length === 0) {
          break;
        }

        if (roundGatewayResult.assistantMessage) {
          conversationMessages.push(roundGatewayResult.assistantMessage);
        }

        for (const tc of modelToolCalls) {
          if (req.signal?.aborted) {
            return buildErrorResponse({
              requestId: req.requestId,
              finishReason: "aborted",
              error: buildSafeError("LLM_ABORTED", 499, "AI request was cancelled."),
              createdActionIds: Array.from(newlyCreatedActionIds),
              concurrencyMeta: {
                expectedContextVersion: req.concurrency.expectedContextVersion,
              },
            });
          }

          const remainingBudgetMs = Math.max(0, totalToolBudgetMs - toolTimeUsedMs);
          const execStartMs = Date.now();
          const execResult = await toolOrchestrator.executeToolCall(tc, {
            requestId: req.requestId,
            channel: req.channel,
            conversationId: req.conversationId,
            auth: req.auth,
            channelMetadata: req.channelMetadata,
            sessionDoc: req.sessionDoc,
            confirmation: req.auth.toolConfirmation,
            turnToolCallsExecuted: totalToolCallsExecuted,
            maxToolCallsPerTurn,
            executedCallKeys,
            remainingBudgetMs,
            signal: req.signal,
          });
          toolTimeUsedMs += Math.max(0, Date.now() - execStartMs);
          if (execResult.status !== "budget_exceeded") {
            totalToolCallsExecuted += 1;
          }

          if (execResult.status === "confirmation_required" && execResult.pendingAction) {
            const act = execResult.pendingAction;
            if (!execResult.deduplicated && act.actionId) {
              newlyCreatedActionIds.add(act.actionId);
            }
            if (!pendingActionIds.has(act.actionId)) {
              pendingActionIds.add(act.actionId);
              pendingActionsSummary.push(act);
            }
          }

          if (execResult.status === "aborted" || req.signal?.aborted) {
            return buildErrorResponse({
              requestId: req.requestId,
              finishReason: "aborted",
              error: buildSafeError("LLM_ABORTED", 499, "AI request was cancelled."),
              createdActionIds: Array.from(newlyCreatedActionIds),
              concurrencyMeta: {
                expectedContextVersion: req.concurrency.expectedContextVersion,
              },
            });
          }

          toolResultsSummary.push({
            toolCallId: execResult.toolCallId,
            toolName: execResult.toolName,
            category: execResult.category,
            riskLevel: execResult.riskLevel,
            status: execResult.status,
            durationMs: execResult.durationMs,
          });

          let toolMsgData = execResult.ok ? execResult.data : null;
          let toolMsgError = execResult.ok ? null : execResult.error;
          if (execResult.status === "confirmation_required" && execResult.pendingAction) {
            awaitingUserConfirmation = true;
            const act = execResult.pendingAction;
            toolMsgData = {
              awaitingConfirmation: true,
              actionId: act.actionId,
              actionTitle: act.actionTitle,
              targetSummary: act.targetSummary,
              expiresAt: act.expiresAt,
              note: "User must click Confirm on the interactive card before this action executes.",
            };
            toolMsgError = null;
          }

          conversationMessages.push(
            formatToolResultMessage({
              toolCallId: execResult.toolCallId,
              toolName: execResult.toolName,
              status: execResult.status,
              data: toolMsgData,
              error: toolMsgError,
            })
          );
        }
      }
    }

    if (!finalGatewayResult || !finalGatewayResult.ok) {
      return buildErrorResponse({
        requestId: req.requestId,
        finishReason: finalGatewayResult?.finishReason || "error",
        error: finalGatewayResult?.error,
        modelMeta: finalGatewayResult?.modelMeta,
        createdActionIds: Array.from(newlyCreatedActionIds),
        concurrencyMeta: {
          expectedContextVersion: req.concurrency.expectedContextVersion,
        },
      });
    }

    const sanitizedText = sanitizeOutputText(finalGatewayResult.text, {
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
      finishReason: finalGatewayResult.finishReason,
      modelMeta: finalGatewayResult.modelMeta,
      toolResults: toolResultsSummary,
      pendingActions: pendingActionsSummary,
      createdActionIds: Array.from(newlyCreatedActionIds),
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
