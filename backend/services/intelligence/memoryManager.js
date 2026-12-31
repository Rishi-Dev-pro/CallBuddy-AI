const { validateObjectId } = require("../aiCallLocks");
const { DEFAULT_MEMORY_SNAPSHOT_LIMIT } = require("./contracts");
const { containsSensitiveOrRestrictedMemory } = require("../memory/memoryPolicy");
const { sanitizeMemoryItems, truncateUtf16Safe } = require("./safetyGuard");
const { logSafeError } = require("../safeLogger");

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
  "is",
  "in",
  "to",
  "on",
  "at",
  "of",
  "an",
  "as",
  "my",
  "by",
  "or",
  "am",
  "it",
  "do",
  "did",
  "no",
  "not",
  "so",
  "we",
  "me",
  "be",
  "he",
  "she",
  "her",
  "him",
  "his",
  "if",
  "up",
  "us",
  "hi",
  "hey",
  "ok",
  "okay",
  "oh",
  "im",
  "re",
  "ll",
  "ve",
  "yes",
  "get",
  "got",
  "has",
  "had",
  "was",
  "were",
  "all",
  "but",
  "our",
  "now",
  "bye",
  "too",
  "see",
  "say",
  "two",
  "way",
  "may",
  "sure",
  "fine",
  "well",
  "just",
  "very",
  "here",
  "then",
  "than",
  "they",
  "them",
  "their",
  "there",
  "right",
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
    .filter((tok) => tok.length >= 2 && !STOP_WORDS.has(tok));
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
 * Phase 4 MemoryManager: strict explicit-channel, relevance-scoped read bridge over Session.memorySnapshot.
 * Enforces in code that memories are injected ONLY when:
 * 1) channel is explicitly "chat",
 * 2) caller is an authenticated non-guest user in non-private mode with allowMemoryRead, AND
 * 3) sessionDoc belongs to the verified actorUserId, matches conversationId, and is a text session.
 */
function resolveAuthorizedMemories(
  { auth, channel = "", conversationId, sessionDoc = null, queryText = "", history = [] } = {},
  {
    maxItems = DEFAULT_MEMORY_SNAPSHOT_LIMIT,
    maxTotalChars = DEFAULT_MEMORY_CHAR_BUDGET,
  } = {}
) {
  if (channel !== "chat") {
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

const PERSISTENT_CHANNEL_BUDGETS = Object.freeze({
  chat: { maxItems: 5, maxTotalChars: 800 },
  voice_room: { maxItems: 3, maxTotalChars: 450 },
  scheduled_ai_call: { maxItems: 3, maxTotalChars: 450 },
});

const ALWAYS_RELEVANT_STYLE_CATEGORIES = new Set(["communication_style", "preference"]);
const SCHEDULED_CALL_STYLE_CATEGORIES = new Set(["communication_style"]);

function selectRelevantPersistentMemories(
  candidates = [],
  {
    channel = "chat",
    queryText = "",
    history = [],
    maxItems = 5,
    maxTotalChars = 800,
    isOpeningTurn = false,
  } = {}
) {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];

  // Prevent boilerplate opening directive or sender-steered assistant history from probing recipient memories
  const effectiveQueryText = channel === "scheduled_ai_call" && isOpeningTurn ? "" : queryText;
  const queryTokens = new Set(extractSearchTokens(effectiveQueryText));
  const eligibleHistory = Array.isArray(history)
    ? (channel === "scheduled_ai_call" ? history.filter((h) => h?.role === "user") : history).slice(-4)
    : [];
  const recentHistoryText = eligibleHistory
    .map((h) => (typeof h?.content === "string" ? h.content : ""))
    .join(" ");
  const historyTokens = new Set(extractSearchTokens(recentHistoryText));

  const styleAllowlist =
    channel === "scheduled_ai_call"
      ? SCHEDULED_CALL_STYLE_CATEGORIES
      : ALWAYS_RELEVANT_STYLE_CATEGORIES;

  const scored = candidates.map((item, idx) => {
    const itemTokens = new Set(extractSearchTokens(item.content));
    let lexicalScore = 0;
    for (const tok of itemTokens) {
      if (queryTokens.has(tok)) lexicalScore += 3;
      else if (historyTokens.has(tok)) lexicalScore += 1;
    }

    const isStyleCategory = styleAllowlist.has(item.category);
    const channelCategoryBonus =
      isStyleCategory ? 1.5 : channel === "chat" && item.category === "goal" ? 0.3 : 0;
    const importanceScore = Number(item.importance || 3) * 0.4;
    const confidenceScore = Number(item.confidence || 0.7) * 0.5;
    const isRelevant = lexicalScore > 0 || (isStyleCategory && Number(item.confidence || 0) >= 0.7);

    return {
      item,
      idx,
      lexicalScore,
      isRelevant,
      totalScore: lexicalScore + channelCategoryBonus + importanceScore + confidenceScore,
    };
  });

  const relevantOnly = scored
    .filter((entry) => entry.isRelevant)
    .sort((a, b) => b.totalScore - a.totalScore || a.idx - b.idx);

  const selected = [];
  let usedChars = 0;
  for (const { item } of relevantOnly) {
    if (selected.length >= maxItems) break;
    let fittedItem = item;
    const contentLen = String(item.content || "").length;
    if (selected.length === 0 && contentLen > maxTotalChars) {
      fittedItem = {
        ...item,
        content: truncateUtf16Safe(String(item.content || ""), maxTotalChars).trim(),
      };
      selected.push(fittedItem);
      usedChars += fittedItem.content.length;
      continue;
    }
    if (selected.length > 0 && usedChars + contentLen > maxTotalChars) continue;
    selected.push(fittedItem);
    usedChars += contentLen;
  }
  return selected;
}

/**
 * Resolves Layer 3 persistent user memories through the shared Central Intelligence core.
 * Fails closed on any store/DB error so Chat, Voice Room, and Scheduled Call turns remain resilient.
 */
async function resolvePersistentMemories({
  persistentMemoryStore = null,
  auth = {},
  channel = "",
  channelMetadata = {},
  queryText = "",
  history = [],
} = {}) {
  if (
    !persistentMemoryStore ||
    typeof persistentMemoryStore.getActiveCandidatesForRetrieval !== "function"
  ) {
    return { items: [], ownerId: null, selectedIds: [] };
  }

  if (!auth || auth.isGuest || auth.isPrivateMode || !auth.allowPersistentMemoryRead) {
    return { items: [], ownerId: null, selectedIds: [] };
  }

  const budget = PERSISTENT_CHANNEL_BUDGETS[channel];
  if (!budget) {
    return { items: [], ownerId: null, selectedIds: [] };
  }

  let targetOwnerId = null;
  if (channel === "chat") {
    targetOwnerId = validateObjectId(auth.actorUserId);
  } else if (channel === "voice_room") {
    if (channelMetadata?.speakerVisibility !== "private") {
      return { items: [], ownerId: null, selectedIds: [] };
    }
    targetOwnerId = validateObjectId(auth.actorUserId);
  } else if (channel === "scheduled_ai_call") {
    // Structural fail-closed protection: never inject recipient memories unless summary and transcript recording are disabled
    if (
      channelMetadata?.recordSummary !== false ||
      (channelMetadata?.recordTranscript !== undefined && channelMetadata?.recordTranscript !== false)
    ) {
      return { items: [], ownerId: null, selectedIds: [] };
    }
    // Strictly scope scheduled-call retrieval to recipient subjectUserId, NEVER sender actorUserId.
    targetOwnerId = validateObjectId(auth.subjectUserId);
  }

  if (!targetOwnerId) {
    return { items: [], ownerId: null, selectedIds: [] };
  }

  let candidateResult;
  try {
    candidateResult = await persistentMemoryStore.getActiveCandidatesForRetrieval(targetOwnerId, {
      channel,
    });
  } catch (err) {
    logSafeError("Persistent memory retrieval failed; failing closed", err, {
      component: "memoryManager",
      operation: "resolvePersistentMemories",
      channel,
    });
    return { items: [], ownerId: null, selectedIds: [] };
  }

  if (!candidateResult?.eligible || !Array.isArray(candidateResult.items) || candidateResult.items.length === 0) {
    return { items: [], ownerId: targetOwnerId, selectedIds: [] };
  }

  // Deterministic expiry check + sanitize BEFORE scoring so injected boundary tags never skew token weights
  const nowMs = Date.now();
  const nonExpiredSanitized = [];
  for (const raw of candidateResult.items) {
    if (!raw || typeof raw !== "object") continue;
    if (raw.expiresAt) {
      const expMs = new Date(raw.expiresAt).getTime();
      if (!Number.isFinite(expMs) || expMs <= nowMs) continue;
    }
    const cleaned = sanitizeMemoryItems(
      [{ id: raw.id, scope: "user_memory", content: raw.content }],
      { maxItems: 1, maxItemChars: 280 }
    );
    if (cleaned.length === 0) continue;
    const cleanedContent = cleaned[0].content;
    if (
      /\[REDACTED(?:_[A-Z_]+)?\]/i.test(cleanedContent) ||
      containsSensitiveOrRestrictedMemory(cleanedContent).blocked
    ) {
      continue;
    }
    nonExpiredSanitized.push({
      ...raw,
      id: cleaned[0].id,
      scope: "user_memory",
      content: cleanedContent,
    });
  }

  if (nonExpiredSanitized.length === 0) {
    return { items: [], ownerId: targetOwnerId, selectedIds: [] };
  }

  const selected = selectRelevantPersistentMemories(nonExpiredSanitized, {
    channel,
    queryText,
    history,
    maxItems: budget.maxItems,
    maxTotalChars: budget.maxTotalChars,
    isOpeningTurn: Boolean(channelMetadata?.isOpeningTurn),
  });

  if (selected.length === 0) {
    return { items: [], ownerId: targetOwnerId, selectedIds: [] };
  }

  const items = selected.map((mem) => ({
    id: mem.id,
    scope: "user_memory",
    content: mem.content,
  }));

  return {
    items,
    ownerId: targetOwnerId,
    selectedIds: items.map((item) => item.id).filter(Boolean),
  };
}

module.exports = {
  DEFAULT_MEMORY_CANDIDATE_POOL,
  DEFAULT_MEMORY_CHAR_BUDGET,
  PERSISTENT_CHANNEL_BUDGETS,
  resolveAuthorizedMemories,
  selectRelevantMemories,
  selectRelevantPersistentMemories,
  resolvePersistentMemories,
};
