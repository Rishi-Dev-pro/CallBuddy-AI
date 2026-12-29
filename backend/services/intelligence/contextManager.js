const { redactSecrets, stripBoundaryTags, stripControlChars } = require("./safetyGuard");

const DEFAULT_MAX_HISTORY_TOTAL_CHARS = 16_000;

/**
 * Prepares bounded, sanitized prior conversation history turns for LLM prompt assembly.
 * Explicitly rejects caller-injected "system", "developer", or "tool" roles and enforces aggregate char budgets.
 */
function prepareHistoryMessages({
  history = [],
  maxTurns = 12,
  maxTurnChars = 4000,
  maxTotalChars = DEFAULT_MAX_HISTORY_TOTAL_CHARS,
} = {}) {
  if (!Array.isArray(history) || history.length === 0) {
    return [];
  }

  const normalized = [];
  for (const item of history) {
    if (!item || typeof item !== "object") continue;
    const role = item.role === "assistant" ? "assistant" : item.role === "user" ? "user" : null;
    if (!role || typeof item.content !== "string") continue;

    // Strip invisible/control characters and redact secrets BEFORE truncation
    const redactedFirst = redactSecrets(stripControlChars(item.content, { preserveNewlines: true }));
    const preBounded = redactedFirst.slice(0, Math.max(maxTurnChars * 2, 8192));
    const clean = stripBoundaryTags(preBounded)
      .replace(/\r\n|\r/g, "\n")
      .trim();

    if (!clean) continue;

    normalized.push({
      role,
      content: clean.length > maxTurnChars ? clean.slice(0, maxTurnChars).trim() : clean,
    });
  }

  const boundedLimit = Math.max(1, Number(maxTurns) || 12);
  const recentWindow = normalized.slice(-boundedLimit);

  const charBudget = Math.max(256, Number(maxTotalChars) || DEFAULT_MAX_HISTORY_TOTAL_CHARS);
  const selectedReverse = [];
  let usedChars = 0;

  for (let i = recentWindow.length - 1; i >= 0; i -= 1) {
    const turn = recentWindow[i];
    if (selectedReverse.length > 0 && usedChars + turn.content.length > charBudget) {
      break;
    }
    const fittedContent =
      selectedReverse.length === 0 && turn.content.length > charBudget
        ? turn.content.slice(0, charBudget).trim()
        : turn.content;
    selectedReverse.push({
      role: turn.role,
      content: fittedContent,
    });
    usedChars += fittedContent.length;
  }

  return selectedReverse.reverse();
}

module.exports = {
  DEFAULT_MAX_HISTORY_TOTAL_CHARS,
  prepareHistoryMessages,
};
