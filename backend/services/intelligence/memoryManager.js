const { validateObjectId } = require("../aiCallLocks");
const { DEFAULT_MEMORY_SNAPSHOT_LIMIT } = require("./contracts");
const { sanitizeMemoryItems } = require("./safetyGuard");

const DEFAULT_MEMORY_CANDIDATE_POOL = 25;
const DEFAULT_MEMORY_CHAR_BUDGET = 800;

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "are",
  "with",
  "this",
  "that",
  "from",
  "have",
  "what",
  "when",
  "where",
  "which",
  "how",
  "why",
  "who",
  "can",
  "could",
  "would",
  "should",
  "about",
  "your",
  "you",
  "please",
  "tell",
]);

function extractSearchTokens(text = "") {
  return String(text || "")
    .toLowerCase()
    .split(/[^a-z0-9\u0900-\u097f]+/)
    .filter((tok) => tok.length >= 3 && !STOP_WORDS.has(tok));
}

function selectRelevantMemories(
  candidates = [],
  {
    queryText = "",
    history = [],
    maxItems = DEFAULT_MEMORY_SNAPSHOT_LIMIT,
    maxTotalChars = DEFAULT_MEMORY_CHAR_BUDGET,
  } = {}
) {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];

  const queryTokens = new Set(extractSearchTokens(queryText));
  const recentHistoryText = Array.isArray(history)
    ? history
        .slice(-4)
        .map((h) => (typeof h?.content === "string" ? h.content : ""))
        .join(" ")
    : "";
  const historyTokens = new Set(extractSearchTokens(recentHistoryText));

  const scored = candidates.map((item, idx) => {
    const itemTokens = new Set(extractSearchTokens(item.content));
    let score = 0;
    for (const tok of itemTokens) {
      if (queryTokens.has(tok)) score += 2;
      else if (historyTokens.has(tok)) score += 1;
    }
    return { item, idx, score };
  });

  const hasMatches = scored.some((entry) => entry.score > 0);
  const totalCandidateChars = candidates.reduce((sum, item) => sum + item.content.length, 0);
  const fitsCompactBaseline =
    candidates.length <= Math.min(2, maxItems) && totalCandidateChars <= maxTotalChars;

  let ordered;
  if (hasMatches && !fitsCompactBaseline) {
    // Prioritize lexically relevant items when candidate pool exceeds compact baseline.
    const matched = scored.filter((e) => e.score > 0).sort((a, b) => b.score - a.score || a.idx - b.idx);
    ordered = matched;
  } else if (hasMatches) {
    ordered = [...scored].sort((a, b) => b.score - a.score || a.idx - b.idx);
  } else {
    // No query tokens overlap: keep compact bounded items only up to budget without dumping excess.
    ordered = scored.slice(0, Math.min(2, maxItems));
  }

  const selected = [];
  let usedChars = 0;
  for (const { item } of ordered) {
    if (selected.length >= maxItems) break;
    if (selected.length > 0 && usedChars + item.content.length > maxTotalChars) continue;
    selected.push(item);
    usedChars += item.content.length;
  }
  return selected;
}

/**
 * Phase 3 MemoryManager: strict channel-gated, relevance-scoped read bridge over Session.memorySnapshot.
 * Enforces in code that memories are injected ONLY when:
 * 1) channel is omitted (unit default) or explicitly "chat",
 * 2) caller is an authenticated non-guest user in non-private mode with allowMemoryRead, AND
 * 3) sessionDoc belongs to the verified actorUserId, matches conversationId, and is a text session.
 */
function resolveAuthorizedMemories(
  { auth, channel = undefined, conversationId, sessionDoc = null, queryText = "", history = [] },
  {
    maxItems = DEFAULT_MEMORY_SNAPSHOT_LIMIT,
    maxTotalChars = DEFAULT_MEMORY_CHAR_BUDGET,
  } = {}
) {
  if (channel !== undefined && channel !== "chat") {
    return [];
  }

  if (!auth || auth.isGuest || auth.isPrivateMode || !auth.allowMemoryRead) {
    return [];
  }

  const verifiedActorId = validateObjectId(auth.actorUserId);
  const verifiedConversationId = validateObjectId(conversationId);
  if (!verifiedActorId || !verifiedConversationId) {
    return [];
  }

  if (sessionDoc) {
    if (sessionDoc.type !== undefined && sessionDoc.type !== "text") {
      return [];
    }
    const docId = validateObjectId(sessionDoc._id);
    const ownerId = validateObjectId(sessionDoc.owner);
    if (!docId || !ownerId || docId !== verifiedConversationId || ownerId !== verifiedActorId) {
      return [];
    }

    const candidates = sanitizeMemoryItems(sessionDoc.memorySnapshot || [], {
      maxItems: Math.max(maxItems, DEFAULT_MEMORY_CANDIDATE_POOL),
    });

    if (!queryText && (!Array.isArray(history) || history.length === 0)) {
      const selected = [];
      let usedChars = 0;
      for (const item of candidates) {
        if (selected.length >= maxItems) break;
        if (selected.length > 0 && usedChars + item.content.length > maxTotalChars) continue;
        selected.push(item);
        usedChars += item.content.length;
      }
      return selected;
    }

    return selectRelevantMemories(candidates, {
      queryText,
      history,
      maxItems,
      maxTotalChars,
    });
  }

  return [];
}

module.exports = {
  DEFAULT_MEMORY_CANDIDATE_POOL,
  DEFAULT_MEMORY_CHAR_BUDGET,
  resolveAuthorizedMemories,
  selectRelevantMemories,
};
