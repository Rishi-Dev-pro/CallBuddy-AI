const {
  hasUnsafeKeysRecursive,
  isPlainObjectStrict,
} = require("../intelligence/contracts");
const {
  redactSecrets,
  stripControlChars,
  truncateUtf16Safe,
} = require("../intelligence/safetyGuard");
const { logSafeError } = require("../safeLogger");
const {
  sanitizeAndBoundToolOutput,
  validateAgainstSchema,
} = require("./toolSchema");
const {
  computeActionArgsDigest,
  resolveActorPermissionSet,
} = require("./toolPolicy");
const { resolveExecutableTool } = require("./toolRegistry");

const MAX_RAW_ARGS_CHARS = 8192;

function createToolExecAbortError(code, message) {
  const err = new Error(message);
  err.name = "AbortError";
  err.code = code;
  return err;
}

function linkToolSignals(externalSignal, timeoutMs) {
  const controller = new AbortController();
  let timer = null;
  let onExternalAbort = null;
  let timedOut = false;

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(
        externalSignal.reason || createToolExecAbortError("TOOL_ABORTED", "Tool call aborted.")
      );
      return {
        signal: controller.signal,
        didTimeout: () => false,
        cleanup: () => {},
      };
    }
    onExternalAbort = () => {
      controller.abort(
        externalSignal.reason || createToolExecAbortError("TOOL_ABORTED", "Tool call aborted.")
      );
    };
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(
        createToolExecAbortError("TOOL_TIMEOUT", `Tool execution exceeded ${timeoutMs}ms.`)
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

function parseRawToolArguments(rawArgs) {
  if (rawArgs === undefined || rawArgs === null || rawArgs === "") {
    return { ok: true, value: {} };
  }
  if (typeof rawArgs === "string") {
    if (rawArgs.length > MAX_RAW_ARGS_CHARS) {
      return { ok: false, error: "Tool arguments exceed maximum character limit." };
    }
    const trimmed = rawArgs.trim();
    if (!trimmed) return { ok: true, value: {} };
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false, error: "Malformed JSON arguments." };
    }
    if (!isPlainObjectStrict(parsed) || hasUnsafeKeysRecursive(parsed)) {
      return { ok: false, error: "Tool arguments must be a safe JSON object." };
    }
    return { ok: true, value: parsed };
  }
  if (!isPlainObjectStrict(rawArgs) || hasUnsafeKeysRecursive(rawArgs)) {
    return { ok: false, error: "Tool arguments must be a safe plain object." };
  }
  return { ok: true, value: rawArgs };
}

function buildSafeToolErrorResult({
  toolCallId = "",
  toolName = "",
  category = "",
  riskLevel = "",
  status = "error",
  code = "TOOL_EXECUTION_FAILED",
  message = "Tool execution failed.",
  durationMs = 0,
}) {
  return {
    ok: false,
    toolCallId: String(toolCallId || ""),
    toolName: String(toolName || ""),
    category: String(category || ""),
    riskLevel: String(riskLevel || ""),
    status,
    durationMs: Math.max(0, Math.round(durationMs)),
    data: null,
    serialized: "",
    error: {
      code: String(code || "TOOL_EXECUTION_FAILED"),
      message: truncateUtf16Safe(
        redactSecrets(stripControlChars(String(message || ""), { preserveNewlines: false })),
        200
      ),
    },
  };
}

/**
 * Validates, authorizes, executes, output-validates, sanitizes, and audits registered tools.
 */
function createToolOrchestrator({
  toolRegistry,
  toolPolicy,
  auditLogger = null,
  actionLifecycleService = null,
} = {}) {
  async function executeToolCall(rawRequest = {}, executionContext = {}) {
    const startMs = Date.now();
    const requestId = String(executionContext.requestId || "");
    const channel = String(executionContext.channel || "");
    const actorUserId = executionContext.auth?.actorUserId || null;

    const safeRequest = isPlainObjectStrict(rawRequest) && !hasUnsafeKeysRecursive(rawRequest);
    const toolCallId =
      safeRequest && typeof rawRequest.id === "string"
        ? truncateUtf16Safe(stripControlChars(rawRequest.id, { preserveNewlines: false }).trim(), 80)
        : "";
    const requestedName =
      safeRequest && typeof rawRequest.name === "string"
        ? stripControlChars(rawRequest.name, { preserveNewlines: false }).trim().slice(0, 64)
        : "";

    const recordAudit = ({
      toolMeta = null,
      status = "error",
      failureCategory = "",
      argsKeys = [],
      durationMs = Date.now() - startMs,
    }) => {
      auditLogger?.record?.({
        requestId,
        toolName: toolMeta?.name || requestedName || "unknown",
        toolVersion: toolMeta?.version || "",
        category: toolMeta?.category || "",
        riskLevel: toolMeta?.riskLevel || "",
        channel,
        actorUserId,
        status,
        durationMs,
        failureCategory,
        argsKeys,
      });
    };

    if (!safeRequest || !requestedName) {
      recordAudit({ status: "invalid_args", failureCategory: "MALFORMED_TOOL_REQUEST" });
      return buildSafeToolErrorResult({
        toolCallId,
        toolName: requestedName || "unknown",
        status: "invalid_args",
        code: "MALFORMED_TOOL_REQUEST",
        message: "Malformed tool invocation request.",
        durationMs: Date.now() - startMs,
      });
    }

    const executable = resolveExecutableTool(toolRegistry, requestedName);
    if (!executable) {
      recordAudit({ status: "denied", failureCategory: "UNKNOWN_TOOL" });
      return buildSafeToolErrorResult({
        toolCallId,
        toolName: requestedName,
        status: "denied",
        code: "UNKNOWN_TOOL",
        message: `Tool "${requestedName}" is not registered.`,
        durationMs: Date.now() - startMs,
      });
    }

    const { metadata: toolMeta, handler } = executable;

    const parsedArgsRes = parseRawToolArguments(
      rawRequest.arguments !== undefined ? rawRequest.arguments : rawRequest.args
    );
    if (!parsedArgsRes.ok) {
      recordAudit({ toolMeta, status: "invalid_args", failureCategory: "INVALID_TOOL_ARGUMENTS" });
      return buildSafeToolErrorResult({
        toolCallId,
        toolName: toolMeta.name,
        category: toolMeta.category,
        riskLevel: toolMeta.riskLevel,
        status: "invalid_args",
        code: "INVALID_TOOL_ARGUMENTS",
        message: parsedArgsRes.error,
        durationMs: Date.now() - startMs,
      });
    }

    const rawArgsObj = parsedArgsRes.value;
    const argsKeys = Object.getOwnPropertyNames(rawArgsObj);

    const inputCheck = validateAgainstSchema(rawArgsObj, toolMeta.inputSchema, "$args");
    if (!inputCheck.valid) {
      recordAudit({
        toolMeta,
        status: "invalid_args",
        failureCategory: "SCHEMA_VALIDATION_FAILED",
        argsKeys,
      });
      return buildSafeToolErrorResult({
        toolCallId,
        toolName: toolMeta.name,
        category: toolMeta.category,
        riskLevel: toolMeta.riskLevel,
        status: "invalid_args",
        code: "INVALID_TOOL_ARGUMENTS",
        message: inputCheck.error,
        durationMs: Date.now() - startMs,
      });
    }

    // 1. Duplicate invocation protection within a single assistant turn
    const argsDigest = computeActionArgsDigest(rawArgsObj);
    const dedupeKey = `${toolMeta.name}:${argsDigest}`;
    if (executionContext.executedCallKeys instanceof Set && executionContext.executedCallKeys.has(dedupeKey)) {
      recordAudit({
        toolMeta,
        status: "duplicate_blocked",
        failureCategory: "DUPLICATE_TOOL_CALL",
        argsKeys,
      });
      return buildSafeToolErrorResult({
        toolCallId,
        toolName: toolMeta.name,
        category: toolMeta.category,
        riskLevel: toolMeta.riskLevel,
        status: "duplicate_blocked",
        code: "DUPLICATE_TOOL_CALL",
        message: `Duplicate invocation of tool "${toolMeta.name}" with identical arguments blocked.`,
        durationMs: Date.now() - startMs,
      });
    }

    // 2. Abort check BEFORE budget or single-use confirmation consumption
    if (executionContext.signal?.aborted) {
      recordAudit({
        toolMeta,
        status: "aborted",
        failureCategory: "TOOL_ABORTED",
        argsKeys,
      });
      return buildSafeToolErrorResult({
        toolCallId,
        toolName: toolMeta.name,
        category: toolMeta.category,
        riskLevel: toolMeta.riskLevel,
        status: "aborted",
        code: "TOOL_ABORTED",
        message: "Tool execution cancelled.",
        durationMs: Date.now() - startMs,
      });
    }

    // 3. Remaining time budget check before policy (fail closed on non-finite values)
    const remainingBudgetMs =
      executionContext.remainingBudgetMs === undefined
        ? toolMeta.timeoutMs
        : Number.isFinite(executionContext.remainingBudgetMs)
          ? Math.max(0, executionContext.remainingBudgetMs)
          : 0;
    if (remainingBudgetMs <= 0) {
      recordAudit({
        toolMeta,
        status: "budget_exceeded",
        failureCategory: "TIME_BUDGET_EXCEEDED",
        argsKeys,
      });
      return buildSafeToolErrorResult({
        toolCallId,
        toolName: toolMeta.name,
        category: toolMeta.category,
        riskLevel: toolMeta.riskLevel,
        status: "budget_exceeded",
        code: "TIME_BUDGET_EXCEEDED",
        message: "Tool execution time budget exhausted for this turn.",
        durationMs: Date.now() - startMs,
      });
    }

    // 4. Interactive confirmation gate for confirmation-requiring actions when no verified token is supplied
    const needsConfirmation = toolMeta.requiresConfirmation === true || toolMeta.riskLevel === "high";
    if (
      needsConfirmation &&
      !executionContext.confirmation &&
      actionLifecycleService &&
      executionContext.createConfirmationProposal !== false
    ) {
      const prePolicyRes = toolPolicy
        ? toolPolicy.evaluateToolAccess(toolMeta, executionContext, rawArgsObj, {
            skipConfirmation: true,
          })
        : { allowed: false, code: "POLICY_UNCONFIGURED", reason: "Tool policy missing." };

      if (!prePolicyRes.allowed) {
        const auditStatus = prePolicyRes.code === "BUDGET_EXCEEDED" ? "budget_exceeded" : "denied";
        recordAudit({
          toolMeta,
          status: auditStatus,
          failureCategory: prePolicyRes.code,
          argsKeys,
        });
        return buildSafeToolErrorResult({
          toolCallId,
          toolName: toolMeta.name,
          category: toolMeta.category,
          riskLevel: toolMeta.riskLevel,
          status: auditStatus,
          code: prePolicyRes.code,
          message: prePolicyRes.reason || "Tool execution is not authorized.",
          durationMs: Date.now() - startMs,
        });
      }

      const proposalContext = Object.freeze({
        requestId,
        channel,
        conversationId: String(executionContext.conversationId || ""),
        actorUserId: String(executionContext.auth.actorUserId),
        actorPermissions: Object.freeze([...resolveActorPermissionSet(executionContext.auth)]),
        allowPersistentMemoryRead: Boolean(executionContext.auth.allowPersistentMemoryRead),
        sessionDoc: executionContext.sessionDoc || null,
        signal: executionContext.signal || null,
      });

      const proposal = await actionLifecycleService.createPendingActionProposal({
        toolMeta,
        preflight: executable.preflight || null,
        rawArgs: rawArgsObj,
        trustedContext: proposalContext,
        requestId,
        toolCallId,
        remainingBudgetMs,
        signal: executionContext.signal || null,
      });

      if (!proposal.ok) {
        const failStatus = proposal.code === "TOOL_ABORTED" ? "aborted" : "denied";
        recordAudit({
          toolMeta,
          status: failStatus,
          failureCategory: proposal.code,
          argsKeys,
        });
        return buildSafeToolErrorResult({
          toolCallId,
          toolName: toolMeta.name,
          category: toolMeta.category,
          riskLevel: toolMeta.riskLevel,
          status: failStatus,
          code: proposal.code,
          message: proposal.error || "Action validation failed.",
          durationMs: Date.now() - startMs,
        });
      }

      if (executionContext.executedCallKeys instanceof Set) {
        executionContext.executedCallKeys.add(dedupeKey);
      }

      return {
        ok: false,
        toolCallId,
        toolName: toolMeta.name,
        category: toolMeta.category,
        riskLevel: toolMeta.riskLevel,
        status: "confirmation_required",
        durationMs: Math.max(0, Date.now() - startMs),
        data: null,
        serialized: "",
        deduplicated: Boolean(proposal.deduplicated),
        pendingAction: proposal.action,
        error: {
          code: "CONFIRMATION_REQUIRED",
          message: "Interactive user confirmation is required before executing this action.",
        },
      };
    }

    // 5. Permission policy & high-risk confirmation check AFTER schema & abort checks so argsDigest is canonical and aborted calls never consume single-use tokens
    const policyRes = toolPolicy
      ? toolPolicy.evaluateToolAccess(toolMeta, executionContext, rawArgsObj, {
          consumeConfirmation: true,
        })
      : { allowed: false, code: "POLICY_UNCONFIGURED", reason: "Tool policy missing." };

    if (!policyRes.allowed) {
      const auditStatus =
        policyRes.code === "BUDGET_EXCEEDED"
          ? "budget_exceeded"
          : policyRes.code?.startsWith("CONFIRMATION_")
            ? "confirmation_required"
            : "denied";
      recordAudit({
        toolMeta,
        status: auditStatus,
        failureCategory: policyRes.code,
        argsKeys,
      });
      return buildSafeToolErrorResult({
        toolCallId,
        toolName: toolMeta.name,
        category: toolMeta.category,
        riskLevel: toolMeta.riskLevel,
        status: auditStatus,
        code: policyRes.code,
        message: policyRes.reason || "Tool execution is not authorized.",
        durationMs: Date.now() - startMs,
      });
    }

    if (executionContext.executedCallKeys instanceof Set) {
      executionContext.executedCallKeys.add(dedupeKey);
    }

    const effectiveTimeoutMs = Math.min(toolMeta.timeoutMs, remainingBudgetMs);
    const { signal, didTimeout, cleanup } = linkToolSignals(
      executionContext.signal || null,
      effectiveTimeoutMs
    );

    if (signal.aborted && !didTimeout()) {
      cleanup();
      recordAudit({
        toolMeta,
        status: "aborted",
        failureCategory: "TOOL_ABORTED",
        argsKeys,
      });
      return buildSafeToolErrorResult({
        toolCallId,
        toolName: toolMeta.name,
        category: toolMeta.category,
        riskLevel: toolMeta.riskLevel,
        status: "aborted",
        code: "TOOL_ABORTED",
        message: "Tool execution cancelled.",
        durationMs: Date.now() - startMs,
      });
    }

    // Trusted server-derived execution context (never expose model auth claims, HTTP req/res, or registry mutators)
    const trustedContext = Object.freeze({
      requestId,
      channel,
      conversationId: String(executionContext.conversationId || ""),
      actorUserId: String(executionContext.auth.actorUserId),
      actorPermissions: Object.freeze([...resolveActorPermissionSet(executionContext.auth)]),
      allowPersistentMemoryRead: Boolean(executionContext.auth.allowPersistentMemoryRead),
      sessionDoc: executionContext.sessionDoc || null,
      actionId: typeof executionContext.actionId === "string" ? executionContext.actionId : "",
      confirmedRecipientId: executionContext.confirmedRecipientId,
      confirmedRecipientName: executionContext.confirmedRecipientName,
      signal,
    });

    let rawResult;
    let onInternalAbort = null;
    try {
      const argsCopy =
        typeof structuredClone === "function"
          ? structuredClone(rawArgsObj)
          : JSON.parse(JSON.stringify(rawArgsObj));
      const handlerPromise = Promise.resolve().then(() =>
        handler(argsCopy, trustedContext)
      );
      // Guard against unhandled late rejection if abort/timeout rejects the race first
      handlerPromise.catch(() => {});

      const abortPromise = new Promise((_resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason || createToolExecAbortError("TOOL_ABORTED", "Tool execution cancelled."));
          return;
        }
        onInternalAbort = () => {
          reject(signal.reason || createToolExecAbortError("TOOL_ABORTED", "Tool execution cancelled."));
        };
        signal.addEventListener("abort", onInternalAbort, { once: true });
      });

      rawResult = await Promise.race([handlerPromise, abortPromise]);
    } catch (err) {
      const durationMs = Date.now() - startMs;
      if (didTimeout() || err?.code === "TOOL_TIMEOUT") {
        recordAudit({
          toolMeta,
          status: "timeout",
          failureCategory: "TOOL_TIMEOUT",
          argsKeys,
          durationMs,
        });
        return buildSafeToolErrorResult({
          toolCallId,
          toolName: toolMeta.name,
          category: toolMeta.category,
          riskLevel: toolMeta.riskLevel,
          status: "timeout",
          code: "TOOL_TIMEOUT",
          message: `Tool "${toolMeta.name}" timed out.`,
          durationMs,
        });
      }

      if (executionContext.signal?.aborted || signal.aborted || err?.code === "TOOL_ABORTED") {
        recordAudit({
          toolMeta,
          status: "aborted",
          failureCategory: "TOOL_ABORTED",
          argsKeys,
          durationMs,
        });
        return buildSafeToolErrorResult({
          toolCallId,
          toolName: toolMeta.name,
          category: toolMeta.category,
          riskLevel: toolMeta.riskLevel,
          status: "aborted",
          code: "TOOL_ABORTED",
          message: "Tool execution cancelled.",
          durationMs,
        });
      }

      if (err?.isSafePublicError === true) {
        const safeCode =
          typeof err.code === "string" && err.code.trim()
            ? stripControlChars(err.code, { preserveNewlines: false }).trim().slice(0, 64)
            : "ACTION_VALIDATION_FAILED";
        recordAudit({
          toolMeta,
          status: "denied",
          failureCategory: safeCode,
          argsKeys,
          durationMs,
        });
        return buildSafeToolErrorResult({
          toolCallId,
          toolName: toolMeta.name,
          category: toolMeta.category,
          riskLevel: toolMeta.riskLevel,
          status: "denied",
          code: safeCode,
          message: err.message || "Action could not be completed.",
          durationMs,
        });
      }
      logSafeError(`Tool execution error (${toolMeta.name})`, err, {
        component: "toolOrchestrator",
        operation: toolMeta.name,
        correlationId: requestId,
      });
      recordAudit({
        toolMeta,
        status: "handler_error",
        failureCategory: "TOOL_HANDLER_FAILED",
        argsKeys,
        durationMs,
      });
      return buildSafeToolErrorResult({
        toolCallId,
        toolName: toolMeta.name,
        category: toolMeta.category,
        riskLevel: toolMeta.riskLevel,
        status: "handler_error",
        code: "TOOL_HANDLER_FAILED",
        message: `Tool "${toolMeta.name}" failed cleanly.`,
        durationMs,
      });
    } finally {
      if (onInternalAbort) {
        signal.removeEventListener("abort", onInternalAbort);
      }
      cleanup();
    }

    const durationMs = Date.now() - startMs;
    const outputCheck = validateAgainstSchema(rawResult, toolMeta.outputSchema, "$output");
    if (!outputCheck.valid) {
      recordAudit({
        toolMeta,
        status: "invalid_output",
        failureCategory: "INVALID_TOOL_OUTPUT",
        argsKeys,
        durationMs,
      });
      return buildSafeToolErrorResult({
        toolCallId,
        toolName: toolMeta.name,
        category: toolMeta.category,
        riskLevel: toolMeta.riskLevel,
        status: "invalid_output",
        code: "INVALID_TOOL_OUTPUT",
        message: "Tool handler produced an invalid output payload.",
        durationMs,
      });
    }

    const boundedOutput = sanitizeAndBoundToolOutput(rawResult, {
      maxBytes: toolMeta.maxOutputBytes,
    });
    if (!boundedOutput.ok) {
      recordAudit({
        toolMeta,
        status: "invalid_output",
        failureCategory: "OUTPUT_SIZE_EXCEEDED",
        argsKeys,
        durationMs,
      });
      return buildSafeToolErrorResult({
        toolCallId,
        toolName: toolMeta.name,
        category: toolMeta.category,
        riskLevel: toolMeta.riskLevel,
        status: "invalid_output",
        code: "OUTPUT_SIZE_EXCEEDED",
        message: boundedOutput.error,
        durationMs,
      });
    }

    recordAudit({
      toolMeta,
      status: "success",
      argsKeys,
      durationMs,
    });

    return {
      ok: true,
      toolCallId,
      toolName: toolMeta.name,
      category: toolMeta.category,
      riskLevel: toolMeta.riskLevel,
      status: "success",
      durationMs,
      data: boundedOutput.data,
      serialized: boundedOutput.serialized,
      error: null,
    };
  }

  return {
    executeToolCall,
  };
}

module.exports = {
  createToolOrchestrator,
  parseRawToolArguments,
};
