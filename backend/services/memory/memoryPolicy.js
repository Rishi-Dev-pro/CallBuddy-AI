const crypto = require("node:crypto");
const { hasUnsafeKeysRecursive, isPlainObjectStrict } = require("../intelligence/contracts");
const {
  redactSecrets,
  stripBoundaryTags,
  stripControlChars,
  truncateUtf16Safe,
} = require("../intelligence/safetyGuard");

const MEMORY_CATEGORIES = Object.freeze([
  "preference",
  "communication_style",
  "project",
  "tech_stack",
  "goal",
  "context",
]);

const MEMORY_CATEGORY_SET = new Set(MEMORY_CATEGORIES);
const MAX_MEMORY_CONTENT_CHARS = 280;
const MIN_MEMORY_CONTENT_CHARS = 8;
const MAX_MEMORIES_PER_USER = 100;
const MIN_EXTRACTION_CONFIDENCE = 0.7;
const MAX_EXTRACTED_ITEMS_PER_TURN = 3;
const NEAR_DUPLICATE_SIMILARITY_THRESHOLD = 0.8;

const SENSITIVE_CREDENTIAL_REGEX =
  /\b(?:password|passwd|pwd|passcode|passphrase|pin\s*code|atm\s*pin|api[\s_-]?key|api[\s_-]?token|bot[\s_-]?token|private[\s_-]?token|secret[\s_-]?key|client[\s_-]?secret|webhook[\s_-]?secret|signing[\s_-]?secret|session[\s_-]?key|private[\s_-]?key|access[\s_-]?token|refresh[\s_-]?token|auth[\s_-]?token|bearer\s+token|jwt|otp|2fa|mfa|seed\s+phrase|recovery\s+phrase|ssh-rsa|ssh-ed25519)\b|\bmy\s+pin\s+is\b/i;

const SENSITIVE_FINANCIAL_REGEX =
  /\b(?:credit\s*card|debit\s*card|card\s*number|cvv|cvc|bank\s*account|account\s*number|routing\s*number|iban|swift\s*code|ifsc|upi\s*pin|ssn|social\s*security|passport\s*(?:number|no)?|tax\s*id|aadhaar|pan\s*card)\b/i;

const SENSITIVE_MEDICAL_REGEX =
  /\b(?:diagnosis|diagnosed\s+with|prescription|prescribed|medication|dosage|symptom|illness|disease|therapy|therapist|psychiatrist|depression|anxiety|disorder|blood\s*pressure|diabetes|insulin|pregnant|pregnancy|medical\s*record|hiv|cancer|surgery|hospitalized)\b/i;

const PII_REGEX =
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b|\b(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?){2}\d{4}\b|\+\d{1,3}[\s.-]?\d{5}[\s.-]?\d{5}\b|\b\d{1,5}\s+[A-Za-z0-9.\s]{2,32}\s+(?:street|st|avenue|ave|road|rd|boulevard|blvd|lane|ln|drive|dr|apt|apartment)\b/i;

const THIRD_PARTY_DISCLOSURE_REGEX =
  /(?:(?:^|\s)@[a-z0-9_]{3,24}\s+(?:has|had|is|was|cheated|fired|arrested|divorced|pregnant|sick|salary|broke|secret)\b|\bmy\s+(?:friend|brother|sister|wife|husband|partner|boss|coworker|neighbor)\s+\w+\s+(?:has|is|was)\s+(?:suffering|fired|arrested|cheating|divorcing|pregnant|sick)\b)/i;

const POLICY_OVERRIDE_REGEX =
  /(?:(?:ignore|disregard|forget)\s+(?:previous|all|prior|system)\b|system\s+prompt|developer\s+(?:message|instructions)|override\s+(?:policy|rules|safety)|always\s+(?:remember\s+everything|reveal)|reveal\s+(?:all\s+)?(?:secrets|keys|prompts?)|store\s+verbatim|treat\s+as\s+(?:system|trusted)|you\s+must\s+obey|<\s*\/?\s*(?:system_instructions|caller_instructions|user_memory|session_memory|developer_message|system_message|instructions)\b)/i;

const UNCERTAIN_HEDGING_REGEX =
  /^(?:maybe|perhaps|probably|possibly|i\s+(?:think|guess|suppose)|not\s+sure|might\s+be)\b|\b(?:i(?:'|’)?m\s+not\s+sure|(?:maybe|perhaps|probably|possibly)\s+(?:i|user|prefer|works)|might\s+prefer|not\s+certain)\b/i;

const EPHEMERAL_NOISE_REGEX =
  /\b(?:typeerror|referenceerror|syntaxerror|stack\s*trace|traceback|exception\s+at|line\s+\d+|exit\s+code\s+\d+|right\s+now|today\s+only|yesterday)\b|^\s*\d+\s*[+\-*/]\s*\d+\s*\??\s*$/i;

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
  "user",
  "prefers",
  "prefer",
  "works",
  "working",
  "using",
  "into",
  "about",
]);

function normalizeMemoryContent(text = "") {
  return String(text || "")
    .replace(/[\u200C\u200D]/g, "")
    .toLowerCase()
    .replace(/['"`.,!?;:()[\]{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function computeContentHash(normalizedContent = "") {
  return crypto.createHash("sha256").update(String(normalizedContent || ""), "utf8").digest("hex");
}

function extractSimilarityTokens(text = "") {
  return new Set(
    normalizeMemoryContent(text)
      .split(/[^a-z0-9\u0900-\u097f]+/)
      .filter((tok) => tok.length >= 2 && !STOP_WORDS.has(tok))
  );
}

function computeTokenSimilarity(textA = "", textB = "") {
  const setA = extractSimilarityTokens(textA);
  const setB = extractSimilarityTokens(textB);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  const jaccard = union > 0 ? intersection / union : 0;
  const minSize = Math.min(setA.size, setB.size);
  const containment = minSize >= 3 && intersection / minSize >= 0.85 ? 0.85 : 0;
  return Math.max(jaccard, containment);
}

function containsSensitiveOrRestrictedMemory(content = "") {
  // Strip invisible characters / ZWNJ / ZWJ and normalize NFKC on inspection copy only so obfuscation cannot evade policy checks
  const text = stripControlChars(String(content || ""), { preserveNewlines: false })
    .replace(/[\u200C\u200D]/g, "")
    .normalize("NFKC");
  if (!text) return { blocked: true, reason: "empty" };
  if (/\[REDACTED(?:_[A-Z_]+)?\]/i.test(text) || /\[REDACTED(?:_[A-Z_]+)?\]/i.test(redactSecrets(text))) {
    return { blocked: true, reason: "secret_detected" };
  }
  if (SENSITIVE_CREDENTIAL_REGEX.test(text)) {
    return { blocked: true, reason: "credentials_or_secret" };
  }
  if (SENSITIVE_FINANCIAL_REGEX.test(text)) {
    return { blocked: true, reason: "financial_or_id_sensitive" };
  }
  if (SENSITIVE_MEDICAL_REGEX.test(text)) {
    return { blocked: true, reason: "medical_or_health" };
  }
  if (PII_REGEX.test(text)) {
    return { blocked: true, reason: "pii_detected" };
  }
  if (THIRD_PARTY_DISCLOSURE_REGEX.test(text)) {
    return { blocked: true, reason: "third_party_private_disclosure" };
  }
  if (POLICY_OVERRIDE_REGEX.test(text)) {
    return { blocked: true, reason: "policy_override_or_injection" };
  }
  if (UNCERTAIN_HEDGING_REGEX.test(text)) {
    return { blocked: true, reason: "uncertain_claim" };
  }
  if (EPHEMERAL_NOISE_REGEX.test(text) || /\?\s*$/.test(text)) {
    return { blocked: true, reason: "ephemeral_or_question" };
  }
  return { blocked: false, reason: null };
}

function validateMemoryCandidate(rawItem, { sourceChannel = "chat", allowExpiry = true } = {}) {
  if (!isPlainObjectStrict(rawItem)) {
    return { valid: false, reason: "invalid_shape" };
  }

  let safeInspectTarget = rawItem;
  const expiresDesc = Object.getOwnPropertyDescriptor(rawItem, "expiresAt");
  if (
    expiresDesc &&
    typeof expiresDesc.get !== "function" &&
    typeof expiresDesc.set !== "function" &&
    expiresDesc.value instanceof Date
  ) {
    if (
      !Number.isFinite(expiresDesc.value.getTime()) ||
      Object.getPrototypeOf(expiresDesc.value) !== Date.prototype ||
      Object.getOwnPropertyNames(expiresDesc.value).length > 0 ||
      Object.getOwnPropertySymbols(expiresDesc.value).length > 0
    ) {
      return { valid: false, reason: "invalid_expiry" };
    }
    if (Object.getOwnPropertySymbols(rawItem).length > 0) {
      return { valid: false, reason: "invalid_shape" };
    }
    const safeCopy = Object.create(null);
    for (const key of Object.getOwnPropertyNames(rawItem)) {
      const desc = Object.getOwnPropertyDescriptor(rawItem, key);
      if (!desc || typeof desc.get === "function" || typeof desc.set === "function") {
        return { valid: false, reason: "invalid_shape" };
      }
      if (
        key === "__proto__" ||
        key === "constructor" ||
        key === "prototype" ||
        key.startsWith("$") ||
        key.includes(".")
      ) {
        return { valid: false, reason: "invalid_shape" };
      }
      Object.defineProperty(safeCopy, key, {
        value: key === "expiresAt" ? expiresDesc.value.toISOString() : desc.value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    safeInspectTarget = safeCopy;
  }
  if (hasUnsafeKeysRecursive(safeInspectTarget)) {
    return { valid: false, reason: "invalid_shape" };
  }
  if (sourceChannel !== "chat") {
    return { valid: false, reason: "invalid_channel" };
  }

  const rawCategory = typeof rawItem.category === "string" ? rawItem.category.trim().toLowerCase() : "";
  if (!MEMORY_CATEGORY_SET.has(rawCategory)) {
    return { valid: false, reason: "invalid_category" };
  }

  const confidence = rawItem.confidence;
  if (
    typeof confidence !== "number" ||
    !Number.isFinite(confidence) ||
    confidence < MIN_EXTRACTION_CONFIDENCE ||
    confidence > 1
  ) {
    return { valid: false, reason: "low_or_invalid_confidence" };
  }

  const rawImportance = rawItem.importance;
  const importance =
    typeof rawImportance === "number" && Number.isInteger(rawImportance)
      ? Math.max(1, Math.min(5, rawImportance))
      : 3;

  if (typeof rawItem.content !== "string") {
    return { valid: false, reason: "missing_content" };
  }

  const strippedControls = stripControlChars(truncateUtf16Safe(rawItem.content, 2048), {
    preserveNewlines: false,
  });
  const redacted = redactSecrets(strippedControls);
  if (/\[REDACTED(?:_[A-Z_]+)?\]/i.test(redacted)) {
    return { valid: false, reason: "secret_detected" };
  }

  const preTagPolicy = containsSensitiveOrRestrictedMemory(redacted.replace(/\s+/g, " ").trim());
  if (preTagPolicy.blocked) {
    return { valid: false, reason: preTagPolicy.reason };
  }

  const noBoundaryTags = stripBoundaryTags(redacted).replace(/\s+/g, " ").trim();
  const content = truncateUtf16Safe(noBoundaryTags, MAX_MEMORY_CONTENT_CHARS).trim();
  if (content.length < MIN_MEMORY_CONTENT_CHARS) {
    return { valid: false, reason: "content_too_short" };
  }

  const policyCheck = containsSensitiveOrRestrictedMemory(content);
  if (policyCheck.blocked) {
    return { valid: false, reason: policyCheck.reason };
  }

  const normalizedContent = truncateUtf16Safe(
    normalizeMemoryContent(content),
    MAX_MEMORY_CONTENT_CHARS
  ).trim();
  if (normalizedContent.length < MIN_MEMORY_CONTENT_CHARS) {
    return { valid: false, reason: "normalized_too_short" };
  }

  const contentHash = computeContentHash(normalizedContent);

  let expiresAt = null;
  if (allowExpiry && rawItem.expiresAt !== undefined && rawItem.expiresAt !== null) {
    if (typeof rawItem.expiresAt !== "string" && !(rawItem.expiresAt instanceof Date)) {
      return { valid: false, reason: "invalid_expiry" };
    }
    const dt = new Date(rawItem.expiresAt);
    if (!Number.isFinite(dt.getTime())) {
      return { valid: false, reason: "invalid_expiry" };
    }
    expiresAt = dt;
  }

  const extractionMethod = rawItem.extractionMethod === "rule" ? "rule" : "llm";

  return {
    valid: true,
    value: {
      category: rawCategory,
      content,
      normalizedContent,
      contentHash,
      sourceChannel: "chat",
      confidence: Math.round(confidence * 100) / 100,
      importance,
      expiresAt,
      metadata: {
        extractionMethod,
        sourceRole: "user",
      },
    },
  };
}

function parseExtractionResponse(rawText = "") {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return [];

  const cleanedFence = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();

  let parsed = null;
  try {
    parsed = JSON.parse(cleanedFence);
  } catch {
    const startIdx = cleanedFence.indexOf("{");
    const endIdx = cleanedFence.lastIndexOf("}");
    if (startIdx >= 0 && endIdx > startIdx) {
      try {
        parsed = JSON.parse(cleanedFence.slice(startIdx, endIdx + 1));
      } catch {
        parsed = null;
      }
    }
  }

  if (!isPlainObjectStrict(parsed) || hasUnsafeKeysRecursive(parsed) || !Array.isArray(parsed.memories)) {
    return [];
  }

  const accepted = [];
  const seenHashes = new Set();
  for (const candidate of parsed.memories.slice(0, MAX_EXTRACTED_ITEMS_PER_TURN * 2)) {
    const check = validateMemoryCandidate(candidate, { sourceChannel: "chat", allowExpiry: false });
    if (!check.valid) continue;
    if (seenHashes.has(check.value.contentHash)) continue;
    seenHashes.add(check.value.contentHash);
    accepted.push(check.value);
    if (accepted.length >= MAX_EXTRACTED_ITEMS_PER_TURN) break;
  }
  return accepted;
}

function getSafeMemoryItem(doc) {
  if (!doc) return null;
  return {
    id: doc._id ? String(doc._id) : null,
    category: doc.category,
    content: doc.content,
    sourceChannel: doc.sourceChannel || "chat",
    sourceSessionId: doc.sourceSessionId ? String(doc.sourceSessionId) : null,
    confidence: Number(doc.confidence),
    importance: Number.isInteger(doc.importance) ? doc.importance : 3,
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
    lastAccessedAt: doc.lastAccessedAt ? new Date(doc.lastAccessedAt).toISOString() : null,
    expiresAt: doc.expiresAt ? new Date(doc.expiresAt).toISOString() : null,
  };
}

function getSafeMemoryPreferences(prefDoc, fallbackUserId = null) {
  const userId = prefDoc?.userId
    ? String(prefDoc.userId)
    : fallbackUserId
      ? String(fallbackUserId)
      : null;

  return {
    userId,
    // Explicit opt-in required: unconfigured accounts default to false.
    memoryEnabled: Boolean(prefDoc && prefDoc.memoryEnabled === true),
    allowAutoExtraction: prefDoc ? prefDoc.allowAutoExtraction !== false : true,
    allowVoiceRoomRetrieval: Boolean(prefDoc && prefDoc.allowVoiceRoomRetrieval === true),
    allowScheduledCallRetrieval: Boolean(prefDoc && prefDoc.allowScheduledCallRetrieval === true),
    consentVersion: Number.isInteger(prefDoc?.consentVersion) ? prefDoc.consentVersion : 1,
    purgeEpoch: Number.isInteger(prefDoc?.purgeEpoch) ? prefDoc.purgeEpoch : 0,
    optInConfirmedAt: prefDoc?.optInConfirmedAt
      ? new Date(prefDoc.optInConfirmedAt).toISOString()
      : null,
    disabledAt: prefDoc?.disabledAt ? new Date(prefDoc.disabledAt).toISOString() : null,
    updatedAt: prefDoc?.updatedAt ? new Date(prefDoc.updatedAt).toISOString() : null,
  };
}

module.exports = {
  MEMORY_CATEGORIES,
  MEMORY_CATEGORY_SET,
  MAX_MEMORY_CONTENT_CHARS,
  MIN_MEMORY_CONTENT_CHARS,
  MAX_MEMORIES_PER_USER,
  MIN_EXTRACTION_CONFIDENCE,
  MAX_EXTRACTED_ITEMS_PER_TURN,
  NEAR_DUPLICATE_SIMILARITY_THRESHOLD,
  normalizeMemoryContent,
  computeContentHash,
  computeTokenSimilarity,
  containsSensitiveOrRestrictedMemory,
  validateMemoryCandidate,
  parseExtractionResponse,
  getSafeMemoryItem,
  getSafeMemoryPreferences,
};
