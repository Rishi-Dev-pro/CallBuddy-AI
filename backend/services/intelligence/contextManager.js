const { redactSecrets, stripBoundaryTags, stripControlChars } = require("./safetyGuard");

/**
 * Prepares bounded, sanitized prior conversation history turns for LLM prompt assembly.
 * Explicitly rejects any caller-injected "system" roles inside history arrays.
 */
function prepareHistoryMessages({
  history = [],
  maxTurns = 12,
  maxTurnChars = 4000,
} = {}) {
  if (!Array.isArray(history) || history.length === 0) {
    return [];
  }

  const normalized = [];
  for (const item of history) {
    if (!item || typeof item !== "object") continue;
    const role = item.role === "assistant" ? "assistant" : item.role === "user" ? "user" : null;
    if (!role || typeof item.content !== "string") continue;

    const preBounded = item.content.slice(0, Math.max(maxTurnChars * 2, 8192));
    const clean = redactSecrets(
      stripBoundaryTags(stripControlChars(preBounded, { preserveNewlines: true }))
    )
      .replace(/\r\n/g, "\n")
      .trim();

    if (!clean) continue;

    normalized.push({
      role,
      content: clean.length > maxTurnChars ? clean.slice(0, maxTurnChars).trim() : clean,
    });
  }

  const boundedLimit = Math.max(1, Number(maxTurns) || 12);
  return normalized.slice(-boundedLimit);
}

module.exports = {
  prepareHistoryMessages,
};
