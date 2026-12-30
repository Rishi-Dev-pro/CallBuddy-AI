const { getLlmModel, formatLlmError } = require("../llmConfig");
const { buildSafeError } = require("./contracts");
const {
  redactSecrets,
  stripControlChars,
  truncateUtf16Safe,
} = require("./safetyGuard");

function createGatewayAbortError(message, code) {
  const err = new Error(message);
  err.name = "AbortError";
  err.code = code;
  return err;
}

function linkGatewaySignals(externalSignal, timeoutMs) {
  const controller = new AbortController();
  let timer = null;
  let onExternalAbort = null;
  let timedOut = false;

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(
        externalSignal.reason || createGatewayAbortError("Request cancelled", "LLM_ABORTED")
      );
      return {
        signal: controller.signal,
        didTimeout: () => false,
        cleanup: () => {},
      };
    }
    onExternalAbort = () => {
      controller.abort(
        externalSignal.reason || createGatewayAbortError("Request cancelled", "LLM_ABORTED")
      );
    };
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(
        createGatewayAbortError(`LLM timed out after ${timeoutMs}ms`, "LLM_TIMEOUT")
      );
    }, timeoutMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup() {
      if (timer) clearTimeout(timer);
      if (externalSignal && onExternalAbort) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    },
  };
}

function createModelGateway({
  groqClient = null,
  defaultModelResolver = getLlmModel,
  defaultTimeoutMs = 15_000,
} = {}) {
  async function complete({
    model = null,
    messages = [],
    temperature = 0.7,
    maxTokens = 150,
    responseFormat = "text",
    tools = null,
    toolChoice = "auto",
    usedToolCallIds = null,
    timeoutMs = defaultTimeoutMs,
    signal: externalSignal = null,
    fallbackErrorMessage = "Something went wrong while talking to CallBuddy AI.",
  } = {}) {
    const resolvedModel = (typeof model === "string" && model.trim()) || defaultModelResolver();
    const startMs = Date.now();
    const hasTools = Array.isArray(tools) && tools.length > 0;

    if (!groqClient || typeof groqClient.chat?.completions?.create !== "function") {
      return {
        ok: false,
        text: "",
        toolCalls: [],
        assistantMessage: null,
        finishReason: "error",
        modelMeta: { model: resolvedModel, provider: "groq", latencyMs: 0 },
        error: buildSafeError(
          "LLM_UNCONFIGURED",
          503,
          "AI provider client is not configured.",
          false
        ),
      };
    }

    const { signal, didTimeout, cleanup } = linkGatewaySignals(externalSignal, timeoutMs);

    if (signal.aborted && !didTimeout()) {
      cleanup();
      return {
        ok: false,
        text: "",
        toolCalls: [],
        assistantMessage: null,
        finishReason: "aborted",
        modelMeta: { model: resolvedModel, provider: "groq", latencyMs: 0 },
        error: buildSafeError("LLM_ABORTED", 499, "AI request was cancelled.", false),
      };
    }

    try {
      const requestPayload = {
        model: resolvedModel,
        messages,
        temperature,
        max_tokens: maxTokens,
        ...(responseFormat === "json_object" ? { response_format: { type: "json_object" } } : {}),
        ...(hasTools ? { tools, tool_choice: toolChoice || "auto" } : {}),
      };
      let completion;
      try {
        completion = await groqClient.chat.completions.create(requestPayload, { signal });
      } catch (err) {
        const errStatus = Number(err?.status || err?.statusCode || 0);
        const errMsg = String(err?.error?.message || err?.message || "");
        const isResponseFormatUnsupported =
          responseFormat === "json_object" &&
          errStatus === 400 &&
          (err?.error?.param === "response_format" || /response_format|json_object/i.test(errMsg)) &&
          !signal.aborted;
        const isToolsUnsupported =
          hasTools &&
          errStatus === 400 &&
          (err?.error?.param === "tools" || err?.error?.param === "tool_choice" || /tool_choice|tool calling|does not support tools/i.test(errMsg)) &&
          !signal.aborted;

        if (isResponseFormatUnsupported) {
          const fallbackPayload = { ...requestPayload };
          delete fallbackPayload.response_format;
          completion = await groqClient.chat.completions.create(fallbackPayload, { signal });
        } else if (isToolsUnsupported) {
          const fallbackPayload = { ...requestPayload };
          delete fallbackPayload.tools;
          delete fallbackPayload.tool_choice;
          completion = await groqClient.chat.completions.create(fallbackPayload, { signal });
        } else {
          throw err;
        }
      }

      const latencyMs = Math.max(0, Date.now() - startMs);
      const choice = completion?.choices?.[0];
      const rawText = typeof choice?.message?.content === "string" ? choice.message.content : "";
      const seenToolCallIds = usedToolCallIds instanceof Set ? usedToolCallIds : new Set();
      const rawToolCalls = Array.isArray(choice?.message?.tool_calls)
        ? choice.message.tool_calls
            .slice(0, 8)
            .filter(
              (tc) =>
                tc &&
                tc.function &&
                typeof tc.function.name === "string" &&
                stripControlChars(tc.function.name, { preserveNewlines: false }).trim().length > 0
            )
            .map((tc, idx) => {
              const cleanedId =
                typeof tc.id === "string"
                  ? truncateUtf16Safe(
                      stripControlChars(tc.id, { preserveNewlines: false }).trim(),
                      80
                    )
                  : "";
              const baseId = cleanedId || `tc_${idx + 1}`;
              let uniqueId = baseId;
              if (seenToolCallIds.has(uniqueId)) {
                const suffix = `_d${idx + 1}`;
                uniqueId = `${truncateUtf16Safe(baseId, 80 - suffix.length)}${suffix}`;
                let collisionCount = 2;
                while (seenToolCallIds.has(uniqueId)) {
                  const extra = `_${collisionCount}`;
                  uniqueId = `${truncateUtf16Safe(baseId, 80 - suffix.length - extra.length)}${suffix}${extra}`;
                  collisionCount += 1;
                }
              }
              seenToolCallIds.add(uniqueId);
              const cleanName = stripControlChars(tc.function.name, {
                preserveNewlines: false,
              })
                .trim()
                .slice(0, 64);
              let serializedArgs = "{}";
              if (tc.function.arguments !== undefined) {
                if (typeof tc.function.arguments === "string") {
                  serializedArgs = truncateUtf16Safe(tc.function.arguments, 8192);
                } else {
                  try {
                    serializedArgs = truncateUtf16Safe(
                      JSON.stringify(tc.function.arguments) || "{}",
                      8192
                    );
                  } catch {
                    serializedArgs = "__invalid_json_arguments__";
                  }
                }
              }
              return {
                id: uniqueId,
                name: cleanName,
                arguments: serializedArgs,
              };
            })
        : [];
      const scrubbedAssistantContent =
        rawText && rawToolCalls.length > 0
          ? redactSecrets(stripControlChars(rawText, { preserveNewlines: true })).trim()
          : "";
      const assistantMessage =
        rawToolCalls.length > 0
          ? {
              role: "assistant",
              content: scrubbedAssistantContent || null,
              tool_calls: rawToolCalls.map((tc) => ({
                id: tc.id,
                type: "function",
                function: {
                  name: tc.name,
                  arguments: tc.arguments,
                },
              })),
            }
          : null;
      const finishReason = choice?.finish_reason === "length" ? "length" : "stop";
      const usage = completion?.usage || {};

      return {
        ok: true,
        text: rawText,
        toolCalls: rawToolCalls,
        assistantMessage,
        finishReason,
        modelMeta: {
          model: resolvedModel,
          provider: "groq",
          latencyMs,
          ...(Number.isInteger(usage.prompt_tokens) ? { promptTokens: usage.prompt_tokens } : {}),
          ...(Number.isInteger(usage.completion_tokens)
            ? { completionTokens: usage.completion_tokens }
            : {}),
          ...(Number.isInteger(usage.total_tokens) ? { totalTokens: usage.total_tokens } : {}),
        },
        error: null,
      };
    } catch (err) {
      const latencyMs = Math.max(0, Date.now() - startMs);

      if (didTimeout() || err?.code === "LLM_TIMEOUT") {
        return {
          ok: false,
          text: "",
          toolCalls: [],
          assistantMessage: null,
          finishReason: "timeout",
          modelMeta: { model: resolvedModel, provider: "groq", latencyMs },
          error: buildSafeError(
            "LLM_TIMEOUT",
            504,
            "CallBuddy AI timed out while generating a response.",
            true
          ),
        };
      }

      if (externalSignal?.aborted || err?.name === "AbortError" || err?.code === "LLM_ABORTED") {
        return {
          ok: false,
          text: "",
          toolCalls: [],
          assistantMessage: null,
          finishReason: "aborted",
          modelMeta: { model: resolvedModel, provider: "groq", latencyMs },
          error: buildSafeError("LLM_ABORTED", 499, "AI request was cancelled.", false),
        };
      }

      const formatted = formatLlmError(err, resolvedModel, fallbackErrorMessage);
      let code = "LLM_UPSTREAM_FAILED";
      if (formatted.status === 429) {
        code = "LLM_RATE_LIMITED";
      } else if (formatted.status === 502 && /authentication|api key/i.test(formatted.error)) {
        code = "LLM_AUTH_FAILED";
      } else if (formatted.status === 502) {
        code = "LLM_MODEL_UNAVAILABLE";
      }

      return {
        ok: false,
        text: "",
        toolCalls: [],
        assistantMessage: null,
        finishReason: "error",
        modelMeta: { model: resolvedModel, provider: "groq", latencyMs },
        error: buildSafeError(
          code,
          formatted.status,
          redactSecrets(formatted.error),
          formatted.status === 429
        ),
      };
    } finally {
      cleanup();
    }
  }

  return {
    complete,
  };
}

module.exports = {
  createModelGateway,
};
