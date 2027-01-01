const crypto = require("node:crypto");
const {
  AI_ACTION_STATES,
  TERMINAL_ACTION_STATES,
  isLegalActionTransition,
} = require("../../models/AiAction");
const AiActionModelDefault = require("../../models/AiAction");
const { validateObjectId, withScheduleLocks } = require("../aiCallLocks");
const {
  hasUnsafeKeysRecursive,
  isPlainObjectStrict,
} = require("../intelligence/contracts");
const {
  redactSecrets,
  stripBoundaryTags,
  stripControlChars,
  truncateUtf16Safe,
} = require("../intelligence/safetyGuard");
const { logSafeError } = require("../safeLogger");
const {
  CHAT_DEFAULT_TOOL_PERMISSIONS,
  computeActionArgsDigest,
} = require("./toolPolicy");

const ACTION_ID_REGEX = /^act_[a-f0-9]{24}$/;
const CLIENT_REQUEST_ID_REGEX = /^[A-Za-z0-9_.:-]{1,64}$/;
const DEFAULT_CONFIRMATION_TTL_MS = 5 * 60 * 1000;
const AUDIT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_INFLIGHT_STALE_MS = 60 * 1000;
const MAX_PENDING_ACTIONS_PER_USER = 20;
const MAX_PREFLIGHT_TIMEOUT_MS = 3000;

function sanitizePreviewText(value, maxChars = 160) {
  return truncateUtf16Safe(
    stripBoundaryTags(
      redactSecrets(stripControlChars(String(value || ""), { preserveNewlines: false }))
    )
      .replace(/\s+/g, " ")
      .trim(),
    maxChars
  );
}

function sanitizePreviewItems(rawItems) {
  if (!Array.isArray(rawItems)) return [];
  const safe = [];
  for (const item of rawItems.slice(0, 8)) {
    if (!item || typeof item !== "object") continue;
    const label = sanitizePreviewText(item.label, 48);
    const value = sanitizePreviewText(item.value, 1050);
    if (label && value) {
      safe.push({ label, value });
    }
  }
  return safe;
}

function sanitizeConsequences(rawList) {
  if (!Array.isArray(rawList)) return [];
  const safe = [];
  for (const entry of rawList.slice(0, 6)) {
    const clean = sanitizePreviewText(entry, 200);
    if (clean) safe.push(clean);
  }
  return safe;
}

function getSafeAiAction(doc, nowMs = Date.now()) {
  if (!doc) return null;
  const expiresAtDate = doc.expiresAt ? new Date(doc.expiresAt) : null;
  const expiresAtMs = expiresAtDate ? expiresAtDate.getTime() : null;
  const isExpiredByTime = Boolean(
    expiresAtMs !== null &&
      Number.isFinite(expiresAtMs) &&
      expiresAtMs <= nowMs &&
      ["requested", "validated", "awaiting_confirmation"].includes(doc.state)
  );
  const effectiveState = isExpiredByTime ? "expired" : doc.state;
  const isTerminal = TERMINAL_ACTION_STATES.includes(effectiveState);

  return {
    actionId: String(doc.actionId || ""),
    conversationId: doc.conversationId ? String(doc.conversationId) : "",
    channel: String(doc.channel || "chat"),
    toolName: String(doc.toolName || ""),
    toolVersion: String(doc.toolVersion || "1.0.0"),
    category: String(doc.category || ""),
    riskLevel: String(doc.riskLevel || ""),
    actionTitle: String(doc.actionTitle || ""),
    description: String(doc.description || ""),
    targetSummary: String(doc.targetSummary || ""),
    parametersPreview: Array.isArray(doc.parametersPreview)
      ? doc.parametersPreview.map((p) => ({
          label: String(p.label || ""),
          value: String(p.value || ""),
        }))
      : [],
    consequences: Array.isArray(doc.consequences) ? [...doc.consequences] : [],
    state: effectiveState,
    isPending: effectiveState === "awaiting_confirmation",
    isExecuting: effectiveState === "confirmed" || effectiveState === "executing",
    isTerminal,
    isExpired: effectiveState === "expired",
    expiresAt: expiresAtDate ? expiresAtDate.toISOString() : null,
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
    confirmedAt: doc.confirmedAt ? new Date(doc.confirmedAt).toISOString() : null,
    executingStartedAt: doc.executingStartedAt ? new Date(doc.executingStartedAt).toISOString() : null,
    completedAt: doc.completedAt ? new Date(doc.completedAt).toISOString() : null,
    cancelledAt: doc.cancelledAt ? new Date(doc.cancelledAt).toISOString() : null,
    resultSummary: String(doc.resultSummary || ""),
    safeResult: doc.safeResult || null,
    failureCategory: String(doc.failureCategory || ""),
    failureMessage: String(doc.failureMessage || ""),
  };
}

async function runPreflightWithBounds(preflightFn, argsCopy, trustedContext, signal, timeoutMs) {
  if (typeof preflightFn !== "function") {
    return {
      ok: true,
      actionTitle: "",
      description: "",
      targetSummary: "",
      parametersPreview: [],
      consequences: [],
    };
  }
  const boundedMs = Math.max(100, Math.min(MAX_PREFLIGHT_TIMEOUT_MS, Number(timeoutMs) || MAX_PREFLIGHT_TIMEOUT_MS));
  const localCtrl = new AbortController();
  const onParentAbort = () => {
    localCtrl.abort(signal?.reason || new Error("Aborted"));
  };
  if (signal) {
    if (signal.aborted) {
      return { ok: false, code: "TOOL_ABORTED", error: "Action validation was cancelled." };
    }
    signal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    localCtrl.abort(new Error("Preflight validation timed out"));
  }, boundedMs);
  if (typeof timer.unref === "function") timer.unref();

  try {
    const pPromise = Promise.resolve().then(() =>
      preflightFn(argsCopy, { ...trustedContext, signal: localCtrl.signal })
    );
    pPromise.catch(() => {});
    const abortPromise = new Promise((_resolve, reject) => {
      if (localCtrl.signal.aborted) {
        reject(localCtrl.signal.reason || new Error("Aborted"));
        return;
      }
      localCtrl.signal.addEventListener(
        "abort",
        () => reject(localCtrl.signal.reason || new Error("Aborted")),
        { once: true }
      );
    });
    return await Promise.race([pPromise, abortPromise]);
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener("abort", onParentAbort);
    }
  }
}

/**
 * Manages the durable confirmation and execution lifecycle for interactive Phase 8 AI actions.
 * Authorizes strictly against authenticated server context and persisted single-use HMAC bindings.
 */
function createActionLifecycleService({
  AiActionModel = AiActionModelDefault,
  SessionModel,
  UserModel = null,
  confirmationService,
  resolveSessionSummary = null,
  auditLogger = null,
  actorPermissions = CHAT_DEFAULT_TOOL_PERMISSIONS,
  confirmationTtlMs = DEFAULT_CONFIRMATION_TTL_MS,
  nowFn = () => Date.now(),
} = {}) {
  let executeToolFn = null;

  function setToolExecutor(fn) {
    if (typeof fn !== "function") {
      throw new Error("Tool executor must be a function.");
    }
    executeToolFn = fn;
  }

  async function expireStaleActionsForUser(actorUserId) {
    const now = new Date(nowFn());
    const retentionUntil = new Date(now.getTime() + AUDIT_RETENTION_MS);
    await AiActionModel.updateMany(
      {
        actorUserId,
        state: { $in: ["requested", "validated", "awaiting_confirmation"] },
        expiresAt: { $lte: now },
      },
      {
        $set: {
          state: "expired",
          completedAt: now,
          failureCategory: "CONFIRMATION_EXPIRED",
          failureMessage: "Confirmation expired before approval.",
          executionPayload: null,
          signatureHmac: "",
          auditRetentionUntil: retentionUntil,
        },
      }
    );
  }

  async function createPendingActionProposal({
    toolMeta,
    preflight = null,
    rawArgs = {},
    trustedContext = {},
    requestId = "",
    toolCallId = "",
    remainingBudgetMs = MAX_PREFLIGHT_TIMEOUT_MS,
    signal = null,
  } = {}) {
    if (!toolMeta || !confirmationService) {
      return {
        ok: false,
        code: "CONFIRMATION_UNCONFIGURED",
        error: "Interactive confirmation service is unavailable.",
      };
    }
    const cleanActorId = validateObjectId(trustedContext.actorUserId);
    const cleanConvId = validateObjectId(trustedContext.conversationId);
    if (!cleanActorId || !cleanConvId || trustedContext.channel !== "chat") {
      return {
        ok: false,
        code: "CHANNEL_NOT_ALLOWED",
        error: "Interactive action confirmations are only available in authenticated chat.",
      };
    }
    if (!isPlainObjectStrict(rawArgs) || hasUnsafeKeysRecursive(rawArgs)) {
      return {
        ok: false,
        code: "INVALID_TOOL_ARGUMENTS",
        error: "Invalid action arguments.",
      };
    }

    const argsCopy =
      typeof structuredClone === "function"
        ? structuredClone(rawArgs)
        : JSON.parse(JSON.stringify(rawArgs));
    let preflightRes;
    try {
      preflightRes = await runPreflightWithBounds(
        preflight,
        argsCopy,
        trustedContext,
        signal,
        Math.min(remainingBudgetMs, MAX_PREFLIGHT_TIMEOUT_MS)
      );
    } catch (err) {
      if (signal?.aborted) {
        return { ok: false, code: "TOOL_ABORTED", error: "Action preparation was cancelled." };
      }
      logSafeError("Action preflight error", err, {
        component: "actionLifecycleService",
        operation: toolMeta.name,
        correlationId: requestId,
      });
      return {
        ok: false,
        code: "VALIDATION_FAILED",
        error: "Could not validate action parameters against current account state.",
      };
    }

    if (!preflightRes || preflightRes.ok !== true) {
      return {
        ok: false,
        code: String(preflightRes?.code || "VALIDATION_FAILED"),
        error: sanitizePreviewText(
          preflightRes?.error || "Action cannot be performed with these details.",
          220
        ),
      };
    }

    if (toolMeta.name === "schedule_ai_call") {
      const recipientId = validateObjectId(preflightRes.recipientId);
      if (!recipientId) return { ok: false, code: "INVALID_TARGET", error: "Recipient unavailable." };
      argsCopy.confirmedRecipientId = recipientId;
      argsCopy.confirmedRecipientName = preflightRes.recipientName || "";
    }
    const argsDigest = computeActionArgsDigest(argsCopy);
    const nowMs = nowFn();
    const now = new Date(nowMs);

    await expireStaleActionsForUser(cleanActorId);

    // Deduplicate identical pending proposal inside this conversation
    const existingPending = await AiActionModel.findOne({
      actorUserId: cleanActorId,
      conversationId: cleanConvId,
      toolName: toolMeta.name,
      argsDigest,
      state: "awaiting_confirmation",
      expiresAt: { $gt: now },
    });
    if (existingPending) {
      return {
        ok: true,
        deduplicated: true,
        action: getSafeAiAction(existingPending, nowMs),
      };
    }

    const activePendingCount = await AiActionModel.countDocuments({
      actorUserId: cleanActorId,
      state: "awaiting_confirmation",
      expiresAt: { $gt: now },
    });
    if (activePendingCount >= MAX_PENDING_ACTIONS_PER_USER) {
      return {
        ok: false,
        code: "TOO_MANY_PENDING_ACTIONS",
        error: "You have too many pending action confirmations. Please confirm or cancel existing requests first.",
      };
    }

    const issued =
      typeof confirmationService.signConfirmationPayload === "function"
        ? confirmationService.signConfirmationPayload({
            actorUserId: cleanActorId,
            conversationId: cleanConvId,
            channel: "chat",
            toolName: toolMeta.name,
            args: argsCopy,
            ttlMs: confirmationTtlMs,
          })
        : confirmationService.issueConfirmation({
            actorUserId: cleanActorId,
            conversationId: cleanConvId,
            channel: "chat",
            toolName: toolMeta.name,
            args: argsCopy,
            ttlMs: confirmationTtlMs,
          });

    const actionId = `act_${crypto.randomBytes(12).toString("hex")}`;
    const actionTitle =
      sanitizePreviewText(preflightRes.actionTitle, 120) || sanitizePreviewText(toolMeta.name, 80);
    const description =
      sanitizePreviewText(preflightRes.description || toolMeta.description, 320);
    const targetSummary = sanitizePreviewText(preflightRes.targetSummary, 160);
    const parametersPreview = sanitizePreviewItems(preflightRes.parametersPreview);
    const consequences = sanitizeConsequences(preflightRes.consequences);

    if (signal?.aborted) {
      return { ok: false, code: "TOOL_ABORTED", error: "Action preparation was cancelled." };
    }

    const created = await AiActionModel.create({
      actionId,
      confirmationId: issued.confirmationId,
      actorUserId: cleanActorId,
      conversationId: cleanConvId,
      channel: "chat",
      requestId: sanitizePreviewText(requestId, 80),
      toolCallId: sanitizePreviewText(toolCallId, 80),
      toolName: toolMeta.name,
      toolVersion: toolMeta.version,
      category: toolMeta.category,
      riskLevel: toolMeta.riskLevel,
      argsDigest,
      actionTitle,
      description,
      targetSummary,
      parametersPreview,
      consequences,
      executionPayload: argsCopy,
      signatureHmac: issued.signature,
      state: "awaiting_confirmation",
      expiresAt: new Date(issued.expiresAt),
      validatedAt: now,
    });

    if (signal?.aborted) {
      const abortNow = new Date(nowFn());
      await AiActionModel.findOneAndUpdate(
        {
          actionId,
          actorUserId: cleanActorId,
          state: "awaiting_confirmation",
        },
        {
          $set: {
            state: "cancelled",
            cancelledAt: abortNow,
            completedAt: abortNow,
            failureCategory: "CANCELLED_BY_SYSTEM",
            failureMessage: "Request cancelled before proposal finished.",
            executionPayload: null,
            signatureHmac: "",
            auditRetentionUntil: new Date(abortNow.getTime() + AUDIT_RETENTION_MS),
          },
        }
      ).catch((err) => {
        logSafeError("Post-insert abort cleanup failed", err, {
          component: "actionLifecycleService",
          operation: "createPendingActionProposal",
          correlationId: actionId,
        });
      });
      return { ok: false, code: "TOOL_ABORTED", error: "Action preparation was cancelled." };
    }

    auditLogger?.record?.({
      requestId,
      toolName: toolMeta.name,
      toolVersion: toolMeta.version,
      category: toolMeta.category,
      riskLevel: toolMeta.riskLevel,
      channel: "chat",
      actorUserId: cleanActorId,
      status: "confirmation_required",
      failureCategory: "AWAITING_USER_CONFIRMATION",
      argsKeys: Object.getOwnPropertyNames(argsCopy),
      durationMs: 0,
    });

    return {
      ok: true,
      deduplicated: false,
      action: getSafeAiAction(created, nowFn()),
    };
  }

  async function appendOutcomeMessageToSession({
    actorUserId,
    conversationId,
    actionDoc,
    outcomeContent,
  }) {
    if (!SessionModel || typeof SessionModel.findOneAndUpdate !== "function") {
      return null;
    }
    const safeContent = truncateUtf16Safe(
      stripBoundaryTags(redactSecrets(String(outcomeContent || "").trim())),
      1000
    );
    if (!safeContent) return null;

    const msg = {
      role: "assistant",
      content: safeContent,
      createdAt: new Date(nowFn()),
    };

    try {
      return await withScheduleLocks([`chat:${conversationId}`], async () => {
        const updatedSession = await SessionModel.findOneAndUpdate(
          {
            _id: conversationId,
            owner: actorUserId,
            type: "text",
          },
          {
            $push: { messages: msg },
          },
          { returnDocument: "after" }
        );
        if (!updatedSession) return null;
        return {
          outcomeMessage: msg,
          session:
            typeof resolveSessionSummary === "function"
              ? resolveSessionSummary(updatedSession)
              : null,
        };
      });
    } catch (err) {
      logSafeError("Failed appending action outcome to chat session", err, {
        component: "actionLifecycleService",
        operation: "appendOutcomeMessage",
        correlationId: actionDoc.actionId,
      });
      return null;
    }
  }

  async function confirmAndExecuteAction({
    actionId,
    actorUserId,
    clientRequestId = null,
    signal = null,
  } = {}) {
    const cleanActorId = validateObjectId(actorUserId);
    if (!cleanActorId) {
      return { ok: false, statusCode: 401, code: "UNAUTHENTICATED", error: "Authentication required." };
    }

    const cleanActionId = typeof actionId === "string" ? actionId.trim() : "";
    if (!ACTION_ID_REGEX.test(cleanActionId)) {
      return { ok: false, statusCode: 404, code: "ACTION_NOT_FOUND", error: "Action not found." };
    }

    let cleanIdemKey = null;
    if (clientRequestId !== undefined && clientRequestId !== null && clientRequestId !== "") {
      if (
        typeof clientRequestId !== "string" ||
        !CLIENT_REQUEST_ID_REGEX.test(clientRequestId.trim())
      ) {
        return { ok: false, statusCode: 400, code: "INVALID_REQUEST", error: "Invalid clientRequestId format." };
      }
      cleanIdemKey = clientRequestId.trim();
    }

    return withScheduleLocks([`action:${cleanActionId}`], async () => {
      const existing = await AiActionModel.findOne({
        actionId: cleanActionId,
        actorUserId: cleanActorId,
      }).select("+signatureHmac");

      const nowMs = nowFn();
      const now = new Date(nowMs);
      const retentionUntil = new Date(nowMs + AUDIT_RETENTION_MS);

      if (!existing) {
        return { ok: false, statusCode: 404, code: "ACTION_NOT_FOUND", error: "Action not found." };
      }

      if (existing.state === "succeeded") {
        return {
          ok: true,
          statusCode: 200,
          deduplicated: true,
          action: getSafeAiAction(existing, nowMs),
        };
      }
      if (existing.state === "cancelled") {
        return {
          ok: false,
          statusCode: 409,
          code: "ACTION_CANCELLED",
          error: "This action was cancelled and cannot execute.",
          action: getSafeAiAction(existing, nowMs),
        };
      }
      if (existing.state === "expired") {
        return {
          ok: false,
          statusCode: 410,
          code: "ACTION_EXPIRED",
          error: "This confirmation has expired. Ask CallBuddy AI to prepare it again.",
          action: getSafeAiAction(existing, nowMs),
        };
      }
      if (existing.state === "rejected") {
        return {
          ok: false,
          statusCode: 403,
          code: "CONFIRMATION_INVALID",
          error: "Confirmation failed integrity verification.",
          action: getSafeAiAction(existing, nowMs),
        };
      }
      if (existing.state === "timed_out") {
        return {
          ok: false,
          statusCode: 504,
          code: "ACTION_TIMED_OUT",
          error: existing.failureMessage || "Action timed out during execution.",
          action: getSafeAiAction(existing, nowMs),
        };
      }
      if (existing.state === "failed") {
        return {
          ok: false,
          statusCode: 409,
          code: "ACTION_ALREADY_FAILED",
          error: existing.failureMessage || "This action failed. Ask CallBuddy AI to prepare a fresh request.",
          action: getSafeAiAction(existing, nowMs),
        };
      }
      if (existing.state === "confirmed" || existing.state === "executing") {
        return {
          ok: false,
          statusCode: 409,
          code: "ACTION_IN_PROGRESS",
          error: "Action execution is already in progress.",
          action: getSafeAiAction(existing, nowMs),
        };
      }
      if (!isLegalActionTransition(existing.state, "confirmed")) {
        return {
          ok: false,
          statusCode: 409,
          code: "INVALID_ACTION_STATE",
          error: "Action cannot be confirmed in its current state.",
          action: getSafeAiAction(existing, nowMs),
        };
      }

      if (!existing.expiresAt || existing.expiresAt.getTime() <= nowMs) {
        const expiredDoc = await AiActionModel.findOneAndUpdate(
          {
            actionId: cleanActionId,
            actorUserId: cleanActorId,
            state: "awaiting_confirmation",
          },
          {
            $set: {
              state: "expired",
              completedAt: now,
              failureCategory: "CONFIRMATION_EXPIRED",
              failureMessage: "Confirmation expired before approval.",
              executionPayload: null,
              signatureHmac: "",
              auditRetentionUntil: retentionUntil,
            },
          },
          { returnDocument: "after" }
        );
        return {
          ok: false,
          statusCode: 410,
          code: "ACTION_EXPIRED",
          error: "This confirmation has expired. Ask CallBuddy AI to prepare it again.",
          action: getSafeAiAction(expiredDoc || existing, nowMs),
        };
      }

      // Cryptographic integrity check on stored confirmation + canonical arguments before claim
      const sigCheck = confirmationService?.verifyStoredConfirmation?.({
        confirmationId: existing.confirmationId,
        actorUserId: cleanActorId,
        conversationId: String(existing.conversationId),
        channel: existing.channel,
        toolName: existing.toolName,
        argsDigest: existing.argsDigest,
        expiresAt: existing.expiresAt,
        signatureHmac: existing.signatureHmac,
      });

      let payloadDigestMatches = false;
      if (
        isPlainObjectStrict(existing.executionPayload) &&
        !hasUnsafeKeysRecursive(existing.executionPayload)
      ) {
        try {
          payloadDigestMatches = computeActionArgsDigest(existing.executionPayload) === existing.argsDigest;
        } catch {
          payloadDigestMatches = false;
        }
      }

      if (!sigCheck?.ok || !payloadDigestMatches) {
        const rejectedDoc = await AiActionModel.findOneAndUpdate(
          {
            actionId: cleanActionId,
            actorUserId: cleanActorId,
            state: "awaiting_confirmation",
          },
          {
            $set: {
              state: "rejected",
              completedAt: now,
              failureCategory: "CONFIRMATION_INVALID",
              failureMessage: "Stored confirmation signature or payload digest did not verify.",
              executionPayload: null,
              signatureHmac: "",
              auditRetentionUntil: retentionUntil,
            },
          },
          { returnDocument: "after" }
        );
        const latestRejected =
          rejectedDoc ||
          (await AiActionModel.findOne({
            actionId: cleanActionId,
            actorUserId: cleanActorId,
          }).select("-executionPayload -signatureHmac"));
        return {
          ok: false,
          statusCode: 403,
          code: "CONFIRMATION_INVALID",
          error: "Confirmation failed cryptographic verification.",
          action: getSafeAiAction(latestRejected, nowMs),
        };
      }

      // Re-verify actor still exists if UserModel is wired
      if (UserModel && typeof UserModel.exists === "function") {
        const actorExists = await UserModel.exists({ _id: cleanActorId });
        if (!actorExists) {
          await AiActionModel.findOneAndUpdate(
            {
              actionId: cleanActionId,
              actorUserId: cleanActorId,
              state: "awaiting_confirmation",
            },
            {
              $set: {
                state: "rejected",
                completedAt: now,
                failureCategory: "UNAUTHENTICATED",
                failureMessage: "User account no longer exists.",
                executionPayload: null,
                signatureHmac: "",
                auditRetentionUntil: retentionUntil,
              },
            }
          );
          return {
            ok: false,
            statusCode: 401,
            code: "UNAUTHENTICATED",
            error: "Authenticated account no longer exists.",
          };
        }
      }

      // Re-verify caller still owns active text Session
      const ownedSession = SessionModel
        ? await SessionModel.findOne({
            _id: existing.conversationId,
            owner: cleanActorId,
            type: "text",
          }).lean()
        : null;
      if (SessionModel && !ownedSession) {
        const missingSessionDoc = await AiActionModel.findOneAndUpdate(
          {
            actionId: cleanActionId,
            actorUserId: cleanActorId,
            state: "awaiting_confirmation",
          },
          {
            $set: {
              state: "failed",
              completedAt: now,
              failureCategory: "OWNERSHIP_MISMATCH",
              failureMessage: "Owning chat conversation no longer exists.",
              executionPayload: null,
              signatureHmac: "",
              auditRetentionUntil: retentionUntil,
            },
          },
          { returnDocument: "after" }
        );
        const latestMissing =
          missingSessionDoc ||
          (await AiActionModel.findOne({
            actionId: cleanActionId,
            actorUserId: cleanActorId,
          }).select("-executionPayload -signatureHmac"));
        return {
          ok: false,
          statusCode: 404,
          code: "SESSION_NOT_FOUND",
          error: "Owning chat conversation not found.",
          action: getSafeAiAction(latestMissing, nowMs),
        };
      }

      if (signal?.aborted) {
        return {
          ok: false,
          statusCode: 499,
          code: "TOOL_ABORTED",
          error: "Request cancelled before execution.",
          action: getSafeAiAction(existing, nowMs),
        };
      }

      // Atomic MongoDB single-use claim: only one request can ever move awaiting_confirmation -> confirmed
      const claimed = await AiActionModel.findOneAndUpdate(
        {
          actionId: cleanActionId,
          actorUserId: cleanActorId,
          state: "awaiting_confirmation",
          expiresAt: { $gt: now },
        },
        {
          $set: {
            state: "confirmed",
            confirmedAt: now,
            ...(cleanIdemKey ? { confirmIdempotencyKey: cleanIdemKey } : {}),
          },
        },
        { returnDocument: "after" }
      );

      if (!claimed) {
        const racedDoc = await AiActionModel.findOne({
          actionId: cleanActionId,
          actorUserId: cleanActorId,
        });
        if (racedDoc?.state === "succeeded") {
          return {
            ok: true,
            statusCode: 200,
            deduplicated: true,
            action: getSafeAiAction(racedDoc, nowFn()),
          };
        }
        return {
          ok: false,
          statusCode: racedDoc?.state === "expired" ? 410 : 409,
          code:
            racedDoc?.state === "cancelled"
              ? "ACTION_CANCELLED"
              : racedDoc?.state === "expired"
                ? "ACTION_EXPIRED"
                : "ACTION_CONFLICT",
          error: "Action state changed before confirmation could complete.",
          action: getSafeAiAction(racedDoc, nowFn()),
        };
      }

      const executingDoc = await AiActionModel.findOneAndUpdate(
        {
          actionId: cleanActionId,
          actorUserId: cleanActorId,
          state: "confirmed",
        },
        {
          $set: {
            state: "executing",
            executingStartedAt: new Date(nowFn()),
          },
        },
        { returnDocument: "after" }
      );
      if (!executingDoc) {
        const currentDoc = await AiActionModel.findOne({
          actionId: cleanActionId,
          actorUserId: cleanActorId,
        });
        return {
          ok: false,
          statusCode: 409,
          code: "ACTION_CONFLICT",
          error: "Action could not transition into executing state.",
          action: getSafeAiAction(currentDoc, nowFn()),
        };
      }

      let execResult = null;
      try {
        if (typeof executeToolFn !== "function") {
          throw new Error("Confirmed tool executor is not wired.");
        }
        const { confirmedRecipientId, confirmedRecipientName, ...toolArgs } = existing.executionPayload;
        const shortLivedToken = confirmationService.issueConfirmation({
          actorUserId: cleanActorId,
          conversationId: String(claimed.conversationId),
          channel: "chat",
          toolName: claimed.toolName,
          args: toolArgs,
          ttlMs: 30_000,
        });

        execResult = await executeToolFn(
          {
            id: claimed.toolCallId || claimed.actionId,
            name: claimed.toolName,
            arguments: toolArgs,
          },
          {
            requestId: `confirm_${claimed.actionId}`,
            channel: "chat",
            conversationId: String(claimed.conversationId),
            auth: {
              actorUserId: cleanActorId,
              isGuest: false,
              isPrivateMode: false,
              allowPersistentMemoryRead: true,
              allowToolExecution: true,
              permissions: [...actorPermissions],
            },
            sessionDoc: ownedSession,
            confirmation: shortLivedToken,
            createConfirmationProposal: false,
            actionId: claimed.actionId,
            confirmedRecipientId,
            confirmedRecipientName,
            // Disconnect-immune after atomic claim: HTTP socket close must not falsify committed DB writes
            signal: null,
          }
        );
      } catch (err) {
        logSafeError("Confirmed tool execution threw unexpected error", err, {
          component: "actionLifecycleService",
          operation: claimed.toolName,
          correlationId: claimed.actionId,
        });
        execResult = {
          ok: false,
          status: "handler_error",
          data: null,
          error: {
            code: "TOOL_HANDLER_FAILED",
            message: "Confirmed action execution encountered an unexpected error.",
          },
        };
      }

      const endMs = nowFn();
      const endDate = new Date(endMs);
      const endRetention = new Date(endMs + AUDIT_RETENTION_MS);

      if (execResult?.ok && execResult.status === "success") {
        const resultSummary =
          sanitizePreviewText(execResult.data?.summary, 400) ||
          `${claimed.actionTitle} completed successfully.`;
        const finalized = await AiActionModel.findOneAndUpdate(
          {
            actionId: cleanActionId,
            actorUserId: cleanActorId,
            state: "executing",
          },
          {
            $set: {
              state: "succeeded",
              completedAt: endDate,
              resultSummary,
              safeResult: execResult.data || null,
              failureCategory: "",
              failureMessage: "",
              executionPayload: null,
              signatureHmac: "",
              auditRetentionUntil: endRetention,
            },
          },
          { returnDocument: "after" }
        );
        if (!finalized) {
          const latestDoc = await AiActionModel.findOne({
            actionId: cleanActionId,
            actorUserId: cleanActorId,
          }).select("-executionPayload -signatureHmac");
          if (latestDoc?.state === "succeeded") {
            return {
              ok: true,
              statusCode: 200,
              deduplicated: true,
              action: getSafeAiAction(latestDoc, endMs),
            };
          }
          return {
            ok: false,
            statusCode: 409,
            code: "ACTION_CONFLICT",
            error: "Action state changed before completion could be recorded.",
            action: getSafeAiAction(latestDoc, endMs),
          };
        }
        const sessionAppend = await appendOutcomeMessageToSession({
          actorUserId: cleanActorId,
          conversationId: String(claimed.conversationId),
          actionDoc: finalized,
          outcomeContent: resultSummary,
        });
        return {
          ok: true,
          statusCode: 200,
          deduplicated: false,
          action: getSafeAiAction(finalized, endMs),
          ...(sessionAppend || {}),
        };
      }

      const isTimeout = execResult?.status === "timeout";
      const terminalState = isTimeout ? "timed_out" : "failed";
      const failureCode = sanitizePreviewText(
        execResult?.error?.code || (isTimeout ? "TOOL_TIMEOUT" : "ACTION_EXECUTION_FAILED"),
        80
      );
      const failureMessage =
        sanitizePreviewText(
          execResult?.error?.message ||
            (isTimeout ? "Action execution timed out." : "Action execution did not succeed."),
          240
        );
      const statusCode = isTimeout
        ? 504
        : failureCode === "INVALID_TARGET" || failureCode === "SCHEDULE_NOT_FOUND" || failureCode === "MEMORY_NOT_FOUND"
          ? 404
          : failureCode.startsWith("RECIPIENT_") ||
              failureCode === "AI_CALLS_DISABLED" ||
              failureCode === "PERMISSION_DENIED" ||
              failureCode === "CATEGORY_NOT_ALLOWED" ||
              failureCode === "OWNERSHIP_MISMATCH" ||
              failureCode === "NOT_SCHEDULE_OWNER"
            ? 403
            : failureCode === "TOOL_ABORTED"
              ? 499
              : failureCode === "TOOL_HANDLER_FAILED"
                ? 500
                : 409;

      const failedDoc = await AiActionModel.findOneAndUpdate(
        {
          actionId: cleanActionId,
          actorUserId: cleanActorId,
          state: "executing",
        },
        {
          $set: {
            state: terminalState,
            completedAt: endDate,
            resultSummary: "",
            safeResult: null,
            failureCategory: failureCode,
            failureMessage,
            executionPayload: null,
            signatureHmac: "",
            auditRetentionUntil: endRetention,
          },
        },
        { returnDocument: "after" }
      );

      if (!failedDoc) {
        const latestDoc = await AiActionModel.findOne({
          actionId: cleanActionId,
          actorUserId: cleanActorId,
        }).select("-executionPayload -signatureHmac");
        return {
          ok: false,
          statusCode: 409,
          code: "ACTION_CONFLICT",
          error: "Action state changed before failure could be recorded.",
          action: getSafeAiAction(latestDoc, endMs),
        };
      }

      const sessionAppend = await appendOutcomeMessageToSession({
        actorUserId: cleanActorId,
        conversationId: String(claimed.conversationId),
        actionDoc: failedDoc,
        outcomeContent: `Action not completed (${claimed.actionTitle}): ${failureMessage}`,
      });

      return {
        ok: false,
        statusCode,
        code: failureCode,
        error: failureMessage,
        action: getSafeAiAction(failedDoc, endMs),
        ...(sessionAppend || {}),
      };
    });
  }

  async function cancelPendingAction({
    actionId,
    actorUserId,
    reason = "Cancelled by user.",
  } = {}) {
    const cleanActorId = validateObjectId(actorUserId);
    if (!cleanActorId) {
      return { ok: false, statusCode: 401, code: "UNAUTHENTICATED", error: "Authentication required." };
    }
    const cleanActionId = typeof actionId === "string" ? actionId.trim() : "";
    if (!ACTION_ID_REGEX.test(cleanActionId)) {
      return { ok: false, statusCode: 404, code: "ACTION_NOT_FOUND", error: "Action not found." };
    }

    const cleanReason = sanitizePreviewText(reason || "Cancelled by user.", 200) || "Cancelled by user.";

    return withScheduleLocks([`action:${cleanActionId}`], async () => {
      const nowMs = nowFn();
      const now = new Date(nowMs);
      const retentionUntil = new Date(nowMs + AUDIT_RETENTION_MS);

      const cancelled = await AiActionModel.findOneAndUpdate(
        {
          actionId: cleanActionId,
          actorUserId: cleanActorId,
          state: { $in: ["requested", "validated", "awaiting_confirmation"] },
          expiresAt: { $gt: now },
        },
        {
          $set: {
            state: "cancelled",
            cancelledAt: now,
            completedAt: now,
            failureCategory: "CANCELLED_BY_USER",
            failureMessage: cleanReason,
            executionPayload: null,
            signatureHmac: "",
            auditRetentionUntil: retentionUntil,
          },
        },
        { returnDocument: "after" }
      );

      if (cancelled) {
        auditLogger?.record?.({
          requestId: `cancel_${cleanActionId}`,
          toolName: cancelled.toolName,
          toolVersion: cancelled.toolVersion,
          category: cancelled.category,
          riskLevel: cancelled.riskLevel,
          channel: cancelled.channel,
          actorUserId: cleanActorId,
          status: "denied",
          failureCategory: "CANCELLED_BY_USER",
          argsKeys: [],
          durationMs: 0,
        });
        return {
          ok: true,
          statusCode: 200,
          deduplicated: false,
          action: getSafeAiAction(cancelled, nowMs),
        };
      }

      const existing = await AiActionModel.findOne({
        actionId: cleanActionId,
        actorUserId: cleanActorId,
      });
      if (!existing) {
        return { ok: false, statusCode: 404, code: "ACTION_NOT_FOUND", error: "Action not found." };
      }

      if (existing.state === "cancelled") {
        return {
          ok: true,
          statusCode: 200,
          deduplicated: true,
          action: getSafeAiAction(existing, nowMs),
        };
      }

      if (
        existing.state === "expired" ||
        (["requested", "validated", "awaiting_confirmation"].includes(existing.state) &&
          existing.expiresAt &&
          existing.expiresAt.getTime() <= nowMs)
      ) {
        const expDoc = await AiActionModel.findOneAndUpdate(
          {
            actionId: cleanActionId,
            actorUserId: cleanActorId,
            state: { $in: ["requested", "validated", "awaiting_confirmation"] },
          },
          {
            $set: {
              state: "expired",
              completedAt: now,
              failureCategory: "CONFIRMATION_EXPIRED",
              failureMessage: "Confirmation expired before cancellation.",
              executionPayload: null,
              signatureHmac: "",
              auditRetentionUntil: retentionUntil,
            },
          },
          { returnDocument: "after" }
        );
        return {
          ok: false,
          statusCode: 410,
          code: "ACTION_EXPIRED",
          error: "This confirmation has already expired.",
          action: getSafeAiAction(expDoc || existing, nowMs),
        };
      }

      return {
        ok: false,
        statusCode: 409,
        code: "ACTION_NOT_CANCELLABLE",
        error: `Cannot cancel action in '${existing.state}' state.`,
        action: getSafeAiAction(existing, nowMs),
      };
    });
  }

  async function listUserActions({
    actorUserId,
    conversationId = null,
    state = null,
    page = 1,
    limit = 20,
  } = {}) {
    const cleanActorId = validateObjectId(actorUserId);
    if (!cleanActorId) {
      return { ok: false, statusCode: 401, code: "UNAUTHENTICATED", error: "Authentication required." };
    }

    await expireStaleActionsForUser(cleanActorId);

    const query = { actorUserId: cleanActorId };
    if (conversationId !== undefined && conversationId !== null && conversationId !== "") {
      const cleanConvId = validateObjectId(conversationId);
      if (!cleanConvId) {
        return { ok: false, statusCode: 400, code: "INVALID_QUERY", error: "Invalid conversationId." };
      }
      query.conversationId = cleanConvId;
    }
    if (state !== undefined && state !== null && state !== "") {
      const cleanState = String(state).trim();
      if (!AI_ACTION_STATES.includes(cleanState)) {
        return { ok: false, statusCode: 400, code: "INVALID_QUERY", error: "Invalid action state filter." };
      }
      query.state = cleanState;
    }

    const safePage = Number.isInteger(Number(page)) && Number(page) >= 1 ? Math.min(Number(page), 1000) : 1;
    const safeLimit = Number.isInteger(Number(limit)) ? Math.min(Math.max(1, Number(limit)), 50) : 20;
    const skip = (safePage - 1) * safeLimit;
    const nowMs = nowFn();

    const [docs, total] = await Promise.all([
      AiActionModel.find(query)
        .select("-executionPayload -signatureHmac")
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(safeLimit)
        .lean(),
      AiActionModel.countDocuments(query),
    ]);

    return {
      ok: true,
      items: docs.map((d) => getSafeAiAction(d, nowMs)),
      total,
      page: safePage,
      limit: safeLimit,
      hasMore: skip + docs.length < total,
    };
  }

  async function getAuthorizedAction({ actionId, actorUserId } = {}) {
    const cleanActorId = validateObjectId(actorUserId);
    if (!cleanActorId) {
      return { ok: false, statusCode: 401, code: "UNAUTHENTICATED", error: "Authentication required." };
    }
    const cleanActionId = typeof actionId === "string" ? actionId.trim() : "";
    if (!ACTION_ID_REGEX.test(cleanActionId)) {
      return { ok: false, statusCode: 404, code: "ACTION_NOT_FOUND", error: "Action not found." };
    }

    await expireStaleActionsForUser(cleanActorId);

    const doc = await AiActionModel.findOne({
      actionId: cleanActionId,
      actorUserId: cleanActorId,
    })
      .select("-executionPayload -signatureHmac")
      .lean();

    if (!doc) {
      return { ok: false, statusCode: 404, code: "ACTION_NOT_FOUND", error: "Action not found." };
    }

    return {
      ok: true,
      action: getSafeAiAction(doc, nowFn()),
    };
  }

  async function cancelPendingActionsBatch({
    actorUserId,
    conversationId = null,
    actionIds = null,
    reason = "Cancelled before completion.",
  } = {}) {
    const cleanActorId = validateObjectId(actorUserId);
    if (!cleanActorId) return 0;

    const filter = {
      actorUserId: cleanActorId,
      state: { $in: ["requested", "validated", "awaiting_confirmation"] },
    };
    if (conversationId) {
      const cleanConvId = validateObjectId(conversationId);
      if (!cleanConvId) return 0;
      filter.conversationId = cleanConvId;
    }
    if (Array.isArray(actionIds)) {
      const cleanIds = actionIds
        .filter((id) => typeof id === "string" && ACTION_ID_REGEX.test(id.trim()))
        .map((id) => id.trim());
      if (cleanIds.length === 0) return 0;
      filter.actionId = { $in: cleanIds };
    }

    const nowMs = nowFn();
    const now = new Date(nowMs);
    const retentionUntil = new Date(nowMs + AUDIT_RETENTION_MS);
    const cleanReason =
      sanitizePreviewText(reason || "Cancelled before completion.", 200) ||
      "Cancelled before completion.";

    const res = await AiActionModel.updateMany(filter, {
      $set: {
        state: "cancelled",
        cancelledAt: now,
        completedAt: now,
        failureCategory: "CANCELLED_BY_SYSTEM",
        failureMessage: cleanReason,
        executionPayload: null,
        signatureHmac: "",
        auditRetentionUntil: retentionUntil,
      },
    });
    return Number(res?.modifiedCount || 0);
  }

  async function recoverStaleInFlightActions({ staleAfterMs = DEFAULT_INFLIGHT_STALE_MS } = {}) {
    const nowMs = nowFn();
    const now = new Date(nowMs);
    const retentionUntil = new Date(nowMs + AUDIT_RETENTION_MS);
    const rawStale =
      typeof staleAfterMs === "number" && Number.isFinite(staleAfterMs) && staleAfterMs >= 0
        ? staleAfterMs
        : DEFAULT_INFLIGHT_STALE_MS;
    const safeStaleMs = Math.max(0, rawStale);
    const cutoff = new Date(nowMs - safeStaleMs);

    const inFlightRes = await AiActionModel.updateMany(
      {
        state: { $in: ["confirmed", "executing"] },
        ...(safeStaleMs > 0 ? { updatedAt: { $lte: cutoff } } : {}),
      },
      {
        $set: {
          state: "failed",
          completedAt: now,
          failureCategory: "SERVER_RESTART",
          failureMessage:
            "Action was interrupted before execution completed. Verify current state before retrying.",
          executionPayload: null,
          signatureHmac: "",
          auditRetentionUntil: retentionUntil,
        },
      }
    );

    const expiredRes = await AiActionModel.updateMany(
      {
        state: { $in: ["requested", "validated", "awaiting_confirmation"] },
        expiresAt: { $lte: now },
      },
      {
        $set: {
          state: "expired",
          completedAt: now,
          failureCategory: "CONFIRMATION_EXPIRED",
          failureMessage: "Confirmation expired before approval.",
          executionPayload: null,
          signatureHmac: "",
          auditRetentionUntil: retentionUntil,
        },
      }
    );

    return {
      recoveredInFlight: Number(inFlightRes?.modifiedCount || 0),
      expiredPending: Number(expiredRes?.modifiedCount || 0),
    };
  }

  return {
    setToolExecutor,
    createPendingActionProposal,
    confirmAndExecuteAction,
    cancelPendingAction,
    cancelPendingActionsBatch,
    recoverStaleInFlightActions,
    listUserActions,
    getAuthorizedAction,
    getSafeAiAction,
  };
}

module.exports = {
  ACTION_ID_REGEX,
  CLIENT_REQUEST_ID_REGEX,
  DEFAULT_CONFIRMATION_TTL_MS,
  DEFAULT_INFLIGHT_STALE_MS,
  AUDIT_RETENTION_MS,
  MAX_PENDING_ACTIONS_PER_USER,
  createActionLifecycleService,
  getSafeAiAction,
};
