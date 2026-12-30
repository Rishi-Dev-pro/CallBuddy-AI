const { redactSecrets, stripBoundaryTags, stripControlChars, truncateUtf16Safe } = require("./safetyGuard");

const DEFAULT_MAX_HISTORY_TOTAL_CHARS = 16_000;
const MAX_HISTORY_RAW_SCAN = 100;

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

  const boundedLimit = Math.max(1, Number(maxTurns) || 12);
  const scanLimit = Math.min(history.length, Math.max(MAX_HISTORY_RAW_SCAN, boundedLimit * 2));
  const rawWindow = history.slice(-scanLimit);
  const perItemPreClamp = Math.max(maxTurnChars * 2, 8192);

  const normalized = [];
  for (const item of rawWindow) {
    if (!item || typeof item !== "object") continue;
    const role = item.role === "assistant" ? "assistant" : item.role === "user" ? "user" : null;
    if (!role || typeof item.content !== "string") continue;

    // Pre-clamp raw entry length, then strip control characters and redact secrets BEFORE final truncation
    const preClampedRaw = truncateUtf16Safe(item.content, perItemPreClamp * 2);
    const redactedFirst = redactSecrets(stripControlChars(preClampedRaw, { preserveNewlines: true }));
    const preBounded = truncateUtf16Safe(redactedFirst, perItemPreClamp);
    const clean = stripBoundaryTags(preBounded)
      .replace(/\r\n|\r/g, "\n")
      .trim();

    if (!clean) continue;

    normalized.push({
      role,
      content: clean.length > maxTurnChars ? truncateUtf16Safe(clean, maxTurnChars).trim() : clean,
    });
  }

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
        ? truncateUtf16Safe(turn.content, charBudget).trim()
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
