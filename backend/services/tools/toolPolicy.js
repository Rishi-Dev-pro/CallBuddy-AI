const crypto = require("node:crypto");
const { validateObjectId } = require("../aiCallLocks");
const { hasUnsafeKeysRecursive, isPlainObjectStrict } = require("../intelligence/contracts");

const CHAT_DEFAULT_TOOL_PERMISSIONS = Object.freeze([
  "profile:read",
  "conversation:read",
  "conversation:rename",
  "memory:read_summary",
  "memory:read",
  "memory:delete",
  "memory:clear",
  "system:capabilities.read",
  "users:search",
  "ai_calls:read",
  "ai_calls:schedule",
  "ai_calls:cancel",
]);

const DEFAULT_CHANNEL_TOOL_POLICY = Object.freeze({
  // Safe fail-closed default for bare createToolPolicy() callers without explicit interactive confirmation policy.
  chat: Object.freeze({ enabled: true, maxRiskLevel: "low" }),
  voice_room: Object.freeze({ enabled: false, maxRiskLevel: "none" }),
  scheduled_ai_call: Object.freeze({ enabled: false, maxRiskLevel: "none" }),
  call_preview: Object.freeze({ enabled: false, maxRiskLevel: "none" }),
});

// Phase 8 interactive chat policy: medium/high tools are eligible ONLY when confirmation UX & single-use HMAC policy are wired.
const INTERACTIVE_CHAT_CHANNEL_POLICY = Object.freeze({
  chat: Object.freeze({ enabled: true, maxRiskLevel: "high" }),
  voice_room: Object.freeze({ enabled: false, maxRiskLevel: "none" }),
  scheduled_ai_call: Object.freeze({ enabled: false, maxRiskLevel: "none" }),
  call_preview: Object.freeze({ enabled: false, maxRiskLevel: "none" }),
});

const WEAK_SECRET_LITERALS = new Set([
  "callbuddy_dev_secret_change_this",
  "your_tool_confirmation_secret",
  "your_jwt_secret",
  "changeme",
  "secret",
  "test",
  "default",
  "password",
]);

/**
 * Resolves and validates the cryptographic key for single-use tool confirmations.
 * In production, explicit secrets must be >= 32 chars, non-placeholder, and distinct from JWT_SECRET;
 * omitted explicit secret safely derives a domain-separated 256-bit HKDF subkey from JWT_SECRET.
 */
function resolveToolConfirmationSecret({ explicitSecret, jwtSecret, nodeEnv = process.env.NODE_ENV } = {}) {
  const isProd = String(nodeEnv || "").trim().toLowerCase() === "production";
  const cleanJwt = typeof jwtSecret === "string" ? jwtSecret : "";
  const hasExplicit =
    typeof explicitSecret === "string"
      ? explicitSecret.trim().length > 0
      : Buffer.isBuffer(explicitSecret) && explicitSecret.length > 0;

  if (hasExplicit) {
    if (typeof explicitSecret === "string") {
      const trimmed = explicitSecret.trim();
      if (isProd) {
        if (
          trimmed.length < 32 ||
          WEAK_SECRET_LITERALS.has(trimmed.toLowerCase()) ||
          /^(?:secret|changeme|password|test|dev|default)[_-]?/i.test(trimmed) ||
          (cleanJwt && trimmed === cleanJwt.trim())
        ) {
          throw new Error(
            "TOOL_CONFIRMATION_SECRET is too weak or matches JWT_SECRET in production."
          );
        }
      }
      return Buffer.from(trimmed, "utf8");
    }
    if (isProd && explicitSecret.length < 32) {
      throw new Error("TOOL_CONFIRMATION_SECRET buffer must be at least 32 bytes in production.");
    }
    return Buffer.from(explicitSecret);
  }

  if (isProd && (!cleanJwt || WEAK_SECRET_LITERALS.has(cleanJwt.trim().toLowerCase()) || cleanJwt.length < 32)) {
    throw new Error("Strong JWT_SECRET is required to derive confirmation key in production.");
  }

  if (cleanJwt.length > 0) {
    return Buffer.from(
      crypto.hkdfSync(
        "sha256",
        Buffer.from(cleanJwt, "utf8"),
        Buffer.alloc(0),
        Buffer.from("callbuddy:tool-confirmation:v1", "utf8"),
        32
      )
    );
  }

  return crypto.randomBytes(32);
}

const RISK_RANK = Object.freeze({
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
});

function canonicalizeForDigest(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value
      .map((v) => (v === undefined ? '"__cb_undefined__"' : canonicalizeForDigest(v)))
      .join(",")}]`;
  }
  const keys = Object.getOwnPropertyNames(value).sort();
  return `{${keys
    .filter((k) => value[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalizeForDigest(value[k])}`)
    .join(",")}}`;
}

function computeActionArgsDigest(args = {}) {
  if (!isPlainObjectStrict(args) || hasUnsafeKeysRecursive(args)) {
    throw new Error("Tool confirmation arguments must be a safe plain object.");
  }
  return crypto.createHash("sha256").update(canonicalizeForDigest(args), "utf8").digest("hex");
}

/**
 * Cryptographic single-use confirmation manager for high-risk tool calls.
 * Confirmations are issued solely by authenticated server paths, bound to exact actor/action/args,
 * expire cleanly, and can never be fabricated by LLM text.
 */
function createConfirmationService({
  secret = null,
  defaultTtlMs = 5 * 60 * 1000,
  maxPending = 500,
  nowFn = () => Date.now(),
} = {}) {
  function deriveDefaultConfirmationSecret() {
    return crypto.randomBytes(32);
  }
  const signingSecret =
    secret && (typeof secret === "string" ? secret.trim().length > 0 : Buffer.isBuffer(secret) && secret.length > 0)
      ? secret
      : deriveDefaultConfirmationSecret();
  const tokens = new Map();

  function pruneExpired(now = nowFn()) {
    for (const [id, entry] of tokens.entries()) {
      if (!entry || entry.expiresAt <= now || entry.consumed) {
        tokens.delete(id);
      }
    }
  }

  function signPayload(payloadStr) {
    return crypto.createHmac("sha256", signingSecret).update(payloadStr, "utf8").digest("hex");
  }

  /**
   * Generates and HMAC-signs confirmation metadata without inserting into the in-memory token map.
   * Used for durable MongoDB-backed action proposals so proposals do not churn the 500-slot cache.
   */
  function signConfirmationPayload({
    actorUserId,
    conversationId,
    channel,
    toolName,
    args = {},
    ttlMs = defaultTtlMs,
  } = {}) {
    const cleanActor = validateObjectId(actorUserId);
    if (!cleanActor || !conversationId || !channel || !toolName) {
      throw new Error("Valid actorUserId, conversationId, channel, and toolName are required.");
    }
    const cleanTtl = Math.max(1000, Math.min(30 * 60 * 1000, Number(ttlMs) || defaultTtlMs));
    const now = nowFn();
    const confirmationId = `conf_${crypto.randomBytes(12).toString("hex")}`;
    const argsDigest = computeActionArgsDigest(args);
    const expiresAt = now + cleanTtl;
    const canonical = JSON.stringify([
      confirmationId,
      cleanActor,
      String(conversationId),
      String(channel),
      String(toolName),
      argsDigest,
      expiresAt,
    ]);
    const signature = signPayload(canonical);

    return {
      confirmationId,
      signature,
      expiresAt,
      argsDigest,
    };
  }

  function issueConfirmation({
    actorUserId,
    conversationId,
    channel,
    toolName,
    args = {},
    ttlMs = defaultTtlMs,
  } = {}) {
    const cleanActor = validateObjectId(actorUserId);
    if (!cleanActor || !conversationId || !channel || !toolName) {
      throw new Error("Valid actorUserId, conversationId, channel, and toolName are required.");
    }
    const cleanTtl = Math.max(1000, Math.min(30 * 60 * 1000, Number(ttlMs) || defaultTtlMs));
    const now = nowFn();
    pruneExpired(now);

    if (tokens.size >= maxPending) {
      const oldestKey = tokens.keys().next().value;
      if (oldestKey !== undefined) tokens.delete(oldestKey);
    }

    const confirmationId = `conf_${crypto.randomBytes(12).toString("hex")}`;
    const argsDigest = computeActionArgsDigest(args);
    const expiresAt = now + cleanTtl;
    const canonical = JSON.stringify([
      confirmationId,
      cleanActor,
      String(conversationId),
      String(channel),
      String(toolName),
      argsDigest,
      expiresAt,
    ]);
    const signature = signPayload(canonical);

    tokens.set(confirmationId, {
      confirmationId,
      actorUserId: cleanActor,
      conversationId: String(conversationId),
      channel: String(channel),
      toolName: String(toolName),
      argsDigest,
      expiresAt,
      signature,
      consumed: false,
    });

    return {
      confirmationId,
      signature,
      expiresAt,
      argsDigest,
    };
  }

  function verifyAndConsumeConfirmation(
    confirmation,
    { actorUserId, conversationId, channel, toolName, args = {}, consume = true } = {}
  ) {
    if (!isPlainObjectStrict(confirmation) || hasUnsafeKeysRecursive(confirmation)) {
      return { ok: false, code: "CONFIRMATION_REQUIRED", reason: "Explicit user confirmation is required." };
    }
    const cleanActor = validateObjectId(actorUserId);
    const confirmationId =
      typeof confirmation.confirmationId === "string" ? confirmation.confirmationId.trim() : "";
    const providedSig =
      typeof confirmation.signature === "string" ? confirmation.signature.trim() : "";

    if (!cleanActor || !confirmationId || !providedSig) {
      return { ok: false, code: "CONFIRMATION_REQUIRED", reason: "Valid confirmation token required." };
    }

    let argsDigest;
    try {
      argsDigest = computeActionArgsDigest(args);
    } catch {
      return { ok: false, code: "CONFIRMATION_MISMATCH", reason: "Invalid confirmation argument payload." };
    }

    const entry = tokens.get(confirmationId);
    if (!entry) {
      return { ok: false, code: "CONFIRMATION_NOT_FOUND", reason: "Confirmation token unknown or expired." };
    }
    if (entry.expiresAt <= nowFn()) {
      tokens.delete(confirmationId);
      return { ok: false, code: "CONFIRMATION_EXPIRED", reason: "Confirmation has expired." };
    }

    const expectedCanonical = JSON.stringify([
      entry.confirmationId,
      entry.actorUserId,
      entry.conversationId,
      entry.channel,
      entry.toolName,
      entry.argsDigest,
      entry.expiresAt,
    ]);
    const expectedSig = signPayload(expectedCanonical);
    const sigBufA = Buffer.from(providedSig, "utf8");
    const sigBufB = Buffer.from(expectedSig, "utf8");
    if (sigBufA.length !== sigBufB.length || !crypto.timingSafeEqual(sigBufA, sigBufB)) {
      return { ok: false, code: "CONFIRMATION_INVALID", reason: "Invalid confirmation signature." };
    }

    if (
      entry.actorUserId !== cleanActor ||
      entry.conversationId !== String(conversationId || "") ||
      entry.channel !== String(channel || "") ||
      entry.toolName !== String(toolName || "") ||
      entry.argsDigest !== argsDigest
    ) {
      return {
        ok: false,
        code: "CONFIRMATION_MISMATCH",
        reason: "Confirmation does not match current actor, action, or arguments.",
      };
    }

    if (consume) {
      entry.consumed = true;
      tokens.delete(confirmationId);
    }
    return { ok: true, code: "CONFIRMED", reason: null };
  }

  /**
   * Verifies a persisted HMAC signature against expected canonical action fields without consulting memory cache.
   */
  function verifyStoredConfirmation({
    confirmationId,
    actorUserId,
    conversationId,
    channel,
    toolName,
    argsDigest,
    expiresAt,
    signatureHmac,
  } = {}) {
    const cleanActor = validateObjectId(actorUserId);
    const cleanConfId = typeof confirmationId === "string" ? confirmationId.trim() : "";
    const providedSig = typeof signatureHmac === "string" ? signatureHmac.trim() : "";
    const expMs = expiresAt instanceof Date ? expiresAt.getTime() : Number(expiresAt);

    if (!cleanActor || !cleanConfId || !providedSig || !argsDigest || !Number.isFinite(expMs)) {
      return { ok: false, code: "CONFIRMATION_INVALID", reason: "Malformed stored confirmation metadata." };
    }
    if (expMs <= nowFn()) {
      return { ok: false, code: "CONFIRMATION_EXPIRED", reason: "Confirmation has expired." };
    }

    const expectedCanonical = JSON.stringify([
      cleanConfId,
      cleanActor,
      String(conversationId || ""),
      String(channel || ""),
      String(toolName || ""),
      String(argsDigest || ""),
      expMs,
    ]);
    const expectedSig = signPayload(expectedCanonical);
    const sigBufA = Buffer.from(providedSig, "utf8");
    const sigBufB = Buffer.from(expectedSig, "utf8");
    if (sigBufA.length !== sigBufB.length || !crypto.timingSafeEqual(sigBufA, sigBufB)) {
      return { ok: false, code: "CONFIRMATION_INVALID", reason: "Stored confirmation signature verification failed." };
    }
    return { ok: true, code: "CONFIRMED", reason: null };
  }

  return {
    signConfirmationPayload,
    issueConfirmation,
    verifyAndConsumeConfirmation,
    verifyStoredConfirmation,
    pruneExpired,
  };
}

function resolveActorPermissionSet(auth = {}) {
  const perms = new Set();
  if (!auth || auth.isGuest || auth.isPrivateMode || auth.allowToolExecution !== true) {
    return perms;
  }
  const actorId = validateObjectId(auth.actorUserId);
  if (!actorId) return perms;

  if (Array.isArray(auth.permissions)) {
    for (const p of auth.permissions) {
      if (typeof p === "string" && p.trim()) {
        perms.add(p.trim());
      }
    }
  }
  return perms;
}

/**
 * Default-deny centralized Tool Permission Policy engine.
 * Authorization relies solely on server-verified auth/ownership context and never inspects model claims.
 */
function createToolPolicy({
  confirmationService = null,
  channelPolicies = DEFAULT_CHANNEL_TOOL_POLICY,
  globalEnabled = true,
  maxToolCallsPerTurn = 4,
} = {}) {
  function checkGlobalAndChannel(toolMeta, context = {}) {
    if (!globalEnabled) {
      return { allowed: false, code: "TOOLS_GLOBALLY_DISABLED", reason: "Tool execution is disabled." };
    }

    const auth = context.auth || {};
    const channel = context.channel || "";

    if (auth.isGuest) {
      return { allowed: false, code: "GUEST_FORBIDDEN", reason: "Guests cannot execute tools." };
    }
    const cleanActorId = validateObjectId(auth.actorUserId);
    if (!cleanActorId) {
      return { allowed: false, code: "UNAUTHENTICATED", reason: "Authentication required for tools." };
    }
    if (auth.isPrivateMode || auth.allowToolExecution !== true) {
      return {
        allowed: false,
        code: "TOOL_EXECUTION_DISABLED",
        reason: "Tool execution is not enabled for this session.",
      };
    }

    const chPolicy = Object.prototype.hasOwnProperty.call(channelPolicies, channel)
      ? channelPolicies[channel]
      : null;
    if (!chPolicy || chPolicy.enabled !== true) {
      return {
        allowed: false,
        code: "CHANNEL_NOT_ALLOWED",
        reason: `Tools are not permitted on channel "${channel}".`,
      };
    }

    // Voice room privacy fence: shared broadcast mode never exposes personal tools even if later enabled
    if (channel === "voice_room" && context.channelMetadata?.speakerVisibility !== "private") {
      return {
        allowed: false,
        code: "VOICE_ROOM_SHARED_DENIED",
        reason: "Tools are disabled in shared Voice Room mode.",
      };
    }

    if (!toolMeta || !toolMeta.enabled) {
      return { allowed: false, code: "TOOL_DISABLED", reason: "Requested tool is disabled." };
    }

    if (!toolMeta.allowedChannels.includes(channel)) {
      return {
        allowed: false,
        code: "CHANNEL_NOT_ALLOWED",
        reason: `Tool "${toolMeta.name}" is not allowed on channel "${channel}".`,
      };
    }

    if (toolMeta.riskLevel === "critical") {
      return {
        allowed: false,
        code: "RISK_CRITICAL_PROHIBITED",
        reason: "Critical-risk tools are prohibited.",
      };
    }

    const maxRank = RISK_RANK[chPolicy.maxRiskLevel] ?? 0;
    const toolRank = RISK_RANK[toolMeta.riskLevel] ?? 99;
    if (toolRank > maxRank) {
      return {
        allowed: false,
        code: "RISK_LEVEL_DENIED",
        reason: `Risk level "${toolMeta.riskLevel}" exceeds channel limit.`,
      };
    }

    // Ownership verification: validate owner, matching conversationId, and chat text session type
    if (context.sessionDoc) {
      const ownerId = validateObjectId(context.sessionDoc.owner?._id || context.sessionDoc.owner);
      const sessionDocId = validateObjectId(context.sessionDoc._id);
      const convId = validateObjectId(context.conversationId);
      if (!ownerId || ownerId !== cleanActorId || !sessionDocId || !convId || sessionDocId !== convId) {
        return {
          allowed: false,
          code: "OWNERSHIP_MISMATCH",
          reason: "Actor does not own the target resource.",
        };
      }
      if (channel === "chat" && context.sessionDoc.type !== undefined && context.sessionDoc.type !== "text") {
        return {
          allowed: false,
          code: "CHANNEL_NOT_ALLOWED",
          reason: "Tools are only permitted in text chat sessions.",
        };
      }
    }
    if (context.expectedOwnerId !== undefined) {
      const cleanExpectedOwner = validateObjectId(context.expectedOwnerId);
      if (!cleanExpectedOwner || cleanExpectedOwner !== cleanActorId) {
        return {
          allowed: false,
          code: "OWNERSHIP_MISMATCH",
          reason: "Actor does not own the target resource.",
        };
      }
    }

    const actorPerms = resolveActorPermissionSet(auth);
    for (const reqPerm of toolMeta.requiredPermissions || []) {
      if (!actorPerms.has(reqPerm)) {
        return {
          allowed: false,
          code: "PERMISSION_DENIED",
          reason: `Missing required permission "${reqPerm}".`,
        };
      }
    }

    return { allowed: true, code: "ALLOWED", reason: null };
  }

  /**
   * Filters registered tools visible/advertisable to the model for this turn (does not consume confirmations).
   */
  function getPermittedToolsForTurn(toolRegistry, context = {}) {
    if (!toolRegistry || !globalEnabled) return [];
    const list = toolRegistry.listToolsMetadata({ includeDisabled: false, channel: context.channel });
    const permitted = [];
    for (const toolMeta of list) {
      const check = checkGlobalAndChannel(toolMeta, context);
      if (check.allowed) {
        permitted.push(toolMeta);
      }
    }
    return permitted;
  }

  /**
   * Authorizes execution of a specific tool request with validated arguments and single-use confirmation check.
   */
  function evaluateToolAccess(
    toolMeta,
    context = {},
    validatedArgs = {},
    { consumeConfirmation = true, skipConfirmation = false } = {}
  ) {
    const baseCheck = checkGlobalAndChannel(toolMeta, context);
    if (!baseCheck.allowed) return baseCheck;

    const effectiveMaxCalls =
      Number.isInteger(context.maxToolCallsPerTurn) && context.maxToolCallsPerTurn >= 1
        ? Math.min(maxToolCallsPerTurn, context.maxToolCallsPerTurn)
        : maxToolCallsPerTurn;
    const currentTurnCount =
      context.turnToolCallsExecuted === undefined ? 0 : context.turnToolCallsExecuted;
    if (
      !Number.isInteger(currentTurnCount) ||
      currentTurnCount < 0 ||
      currentTurnCount >= effectiveMaxCalls
    ) {
      return {
        allowed: false,
        code: "BUDGET_EXCEEDED",
        reason: "Maximum tool calls per turn exceeded.",
      };
    }

    const needsConfirmation = toolMeta.requiresConfirmation === true || toolMeta.riskLevel === "high";
    if (needsConfirmation && !skipConfirmation) {
      if (!confirmationService) {
        return {
          allowed: false,
          code: "CONFIRMATION_REQUIRED",
          reason: "High-risk tool requires server confirmation service.",
        };
      }
      const confRes = confirmationService.verifyAndConsumeConfirmation(
        context.confirmation,
        {
          actorUserId: context.auth?.actorUserId,
          conversationId: context.conversationId,
          channel: context.channel,
          toolName: toolMeta.name,
          args: validatedArgs,
          consume: consumeConfirmation,
        }
      );
      if (!confRes.ok) {
        return {
          allowed: false,
          code: confRes.code,
          reason: confRes.reason,
        };
      }
    }

    return { allowed: true, code: "ALLOWED", reason: null };
  }

  return {
    getPermittedToolsForTurn,
    evaluateToolAccess,
  };
}

module.exports = {
  CHAT_DEFAULT_TOOL_PERMISSIONS,
  DEFAULT_CHANNEL_TOOL_POLICY,
  INTERACTIVE_CHAT_CHANNEL_POLICY,
  RISK_RANK,
  computeActionArgsDigest,
  resolveToolConfirmationSecret,
  createConfirmationService,
  resolveActorPermissionSet,
  createToolPolicy,
};
