const {
  redactSecrets,
  stripControlChars,
  truncateUtf16Safe,
} = require("./intelligence/safetyGuard");

const MAX_LOG_MESSAGE_CHARS = 240;
const MAX_CAUSE_DEPTH = 3;

function sanitizeLogToken(raw = "", maxLen = 64) {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const bounded = truncateUtf16Safe(String(raw), Math.max(maxLen * 8, 2048));
  const stripped = stripControlChars(bounded, { preserveNewlines: false });
  const redacted = redactSecrets(stripped).replace(/\s+/g, " ").trim();
  const clean = truncateUtf16Safe(redacted, maxLen).trim();
  return clean || null;
}

function parseSafeStatusCode(rawStatus) {
  if (rawStatus === null || rawStatus === undefined || rawStatus === "") return null;
  const parsed = Number(rawStatus);
  return Number.isInteger(parsed) && parsed >= 100 && parsed <= 599 ? parsed : null;
}

function classifyErrorCategory({ status, code, name }) {
  const codeUpper = String(code || "").toUpperCase();
  const nameLower = String(name || "").toLowerCase();
  if (status === 401 || status === 403 || codeUpper.includes("AUTH")) return "auth";
  if (status === 429 || codeUpper.includes("RATE")) return "rate_limit";
  if (status === 504 || codeUpper.includes("TIMEOUT") || nameLower.includes("timeout")) return "timeout";
  if (codeUpper.includes("ABORT")) return "aborted";
  if (codeUpper === "MODEL_NOT_FOUND" || codeUpper === "LLM_MODEL_UNAVAILABLE" || status === 502) {
    return "upstream";
  }
  if (status === 400 || status === 404 || status === 409 || status === 410 || nameLower.includes("validation")) {
    return "validation";
  }
  return "internal";
}

function sanitizeCauseChain(rawCause, depth, seen) {
  if (!rawCause || typeof rawCause !== "object") return undefined;
  if (depth >= MAX_CAUSE_DEPTH) return { truncated: true };
  if (seen.has(rawCause)) return { cycle: true };
  seen.add(rawCause);

  const status = parseSafeStatusCode(rawCause.status ?? rawCause.statusCode);
  const rawName = sanitizeLogToken(rawCause.name, 48) || "Error";
  const rawCauseMsg =
    rawName === "ValidationError"
      ? "Validation failed"
      : rawCause.message;
  const safe = {
    name: rawName,
    code: sanitizeLogToken(rawCause.code || rawCause.error?.code, 64),
    status,
    message: sanitizeLogToken(rawCauseMsg, MAX_LOG_MESSAGE_CHARS) || "Nested error",
  };
  const nested = sanitizeCauseChain(rawCause.cause, depth + 1, seen);
  if (nested !== undefined) {
    safe.cause = nested;
  }
  return safe;
}

/**
 * Extracts strictly allowlisted, secret-redacted diagnostic fields from arbitrary error values.
 * Never logs raw error objects, HTTP headers, request bodies, prompts, or stacks.
 * Messages are control-stripped, secret-redacted, and capped at 240 chars.
 */
function sanitizeLogError(error, context = {}) {
  const safeContext = context && typeof context === "object" ? context : {};
  const status = parseSafeStatusCode(safeContext.status ?? error?.status ?? error?.statusCode);
  const code = sanitizeLogToken(safeContext.code ?? error?.code ?? error?.error?.code, 64);
  const name =
    error && typeof error === "object"
      ? sanitizeLogToken(error.name, 48) || "Error"
      : "Error";
  let rawMessage;
  if (name === "ValidationError") {
    const failedPaths =
      error?.errors && typeof error.errors === "object"
        ? Object.keys(error.errors)
            .slice(0, 6)
            .map((field) => sanitizeLogToken(field, 32))
            .filter(Boolean)
        : [];
    rawMessage = failedPaths.length
      ? `Validation failed (${failedPaths.join(", ")})`
      : "Validation failed";
  } else {
    rawMessage =
      typeof error === "string"
        ? error
        : error && typeof error === "object"
          ? error.message || "Unexpected error"
          : "Unexpected error";
  }

  const seen = new WeakSet();
  if (error && typeof error === "object") {
    seen.add(error);
  }
  const cause =
    error && typeof error === "object" ? sanitizeCauseChain(error.cause, 0, seen) : undefined;

  const correlationId = sanitizeLogToken(safeContext.correlationId, 64);
  const roomId = sanitizeLogToken(safeContext.roomId, 64);
  const participantId = sanitizeLogToken(safeContext.participantId, 64);

  return {
    timestamp: new Date().toISOString(),
    level: "error",
    component: sanitizeLogToken(safeContext.component, 64) || "backend",
    operation: sanitizeLogToken(safeContext.operation, 64) || "unknown",
    ...(correlationId ? { correlationId } : {}),
    ...(roomId ? { roomId } : {}),
    ...(participantId ? { participantId } : {}),
    category: classifyErrorCategory({ status, code, name }),
    name,
    ...(code ? { code } : {}),
    ...(status !== null ? { status } : {}),
    message: sanitizeLogToken(rawMessage, MAX_LOG_MESSAGE_CHARS) || "Unexpected error",
    ...(cause !== undefined ? { cause } : {}),
  };
}

function logSafeError(label, error, context = {}, logger = console) {
  const sanitized = sanitizeLogError(error, context);
  const targetLogger = logger && typeof logger.error === "function" ? logger : console;
  targetLogger.error(sanitizeLogToken(label, 96) || "Application error", sanitized);
  return sanitized;
}

module.exports = {
  sanitizeLogToken,
  sanitizeLogError,
  logSafeError,
};
