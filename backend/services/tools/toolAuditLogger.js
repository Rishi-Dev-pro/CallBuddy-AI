const { sanitizeLogToken } = require("../safeLogger");

const DEFAULT_MAX_AUDIT_ENTRIES = 200;

function formatSafeActorRef(actorUserId) {
  if (typeof actorUserId !== "string" || !actorUserId.trim()) {
    return "anonymous";
  }
  const clean = actorUserId.replace(/[^a-zA-Z0-9]/g, "");
  if (!clean) return "anonymous";
  return `uid_${clean.slice(-8)}`;
}

/**
 * Bounded, secret-safe execution audit logger for tool calls.
 * Records structural telemetry only (tool metadata, status, timing, sanitized error category,
 * and argument key names — never secrets, headers, raw argument values, private memories, or transcripts).
 */
function createToolAuditLogger({
  maxEntries = DEFAULT_MAX_AUDIT_ENTRIES,
  onAudit = null,
} = {}) {
  const effectiveMax = Math.max(10, Math.min(2000, Number(maxEntries) || DEFAULT_MAX_AUDIT_ENTRIES));
  const entries = [];

  function record({
    requestId = "",
    toolName = "",
    toolVersion = "",
    category = "",
    riskLevel = "",
    channel = "",
    actorUserId = null,
    status = "error",
    durationMs = 0,
    failureCategory = "",
    argsKeys = [],
  } = {}) {
    const safeArgsKeys = Array.isArray(argsKeys)
      ? argsKeys
          .slice(0, 16)
          .map((k) => sanitizeLogToken(String(k), 40))
          .filter(Boolean)
      : [];

    const entry = Object.freeze({
      timestamp: new Date().toISOString(),
      requestId: sanitizeLogToken(requestId, 64) || "",
      toolName: sanitizeLogToken(toolName, 48) || "unknown",
      toolVersion: sanitizeLogToken(toolVersion, 16) || "",
      category: sanitizeLogToken(category, 24) || "",
      riskLevel: sanitizeLogToken(riskLevel, 16) || "",
      channel: sanitizeLogToken(channel, 24) || "",
      actorRef: formatSafeActorRef(actorUserId),
      status: sanitizeLogToken(status, 32) || "error",
      durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
      ...(failureCategory
        ? {
            failureCategory: sanitizeLogToken(String(failureCategory), 64) || "ERROR",
          }
        : {}),
      argsKeys: Object.freeze(safeArgsKeys),
    });

    if (entries.length >= effectiveMax) {
      entries.shift();
    }
    entries.push(entry);

    if (typeof onAudit === "function") {
      try {
        onAudit(entry);
      } catch {
        // Non-fatal observer error must never break tool execution
      }
    }

    return entry;
  }

  function listRecentEntries(limit = 50) {
    const n = Math.max(1, Math.min(effectiveMax, Number(limit) || 50));
    return entries.slice(-n);
  }

  function clear() {
    entries.length = 0;
  }

  return Object.freeze({
    record,
    listRecentEntries,
    clear,
  });
}

module.exports = {
  DEFAULT_MAX_AUDIT_ENTRIES,
  createToolAuditLogger,
  formatSafeActorRef,
};
