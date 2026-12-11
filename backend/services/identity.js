const crypto = require("crypto");

// Allowed CallBuddy tag policy: 3-24 lowercase ASCII letters, digits, or underscores.
// Underscore-only tags (e.g. "___") are rejected to avoid visually ambiguous handles.
const TAG_REGEX = /^[a-z0-9_]{3,24}$/;
const TAG_MIN_LENGTH = 3;
const TAG_MAX_LENGTH = 24;
const SEARCH_QUERY_MIN_LENGTH = 2;
const SEARCH_QUERY_MAX_LENGTH = TAG_MAX_LENGTH;
const SEARCH_DEFAULT_LIMIT = 10;
const SEARCH_MAX_LIMIT = 20;

const RESERVED_TAGS = new Set([
  "admin",
  "administrator",
  "ai",
  "all",
  "api",
  "assistant",
  "bot",
  "callbuddy",
  "callbuddy_ai",
  "callbuddyai",
  "everyone",
  "guest",
  "help",
  "host",
  "me",
  "mod",
  "moderator",
  "null",
  "official",
  "root",
  "security",
  "staff",
  "support",
  "system",
  "undefined",
  "you",
]);

function normalizeTag(rawTag) {
  if (typeof rawTag !== "string") return "";
  const trimmed = rawTag.trim();
  const withoutAt = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  return withoutAt.toLowerCase();
}

function formatPublicTag(tag) {
  const normalized = normalizeTag(tag);
  return normalized ? `@${normalized}` : null;
}

function validateTag(rawTag) {
  if (typeof rawTag !== "string" || !rawTag.trim()) {
    return { valid: false, error: "CallBuddy tag is required." };
  }

  const normalized = normalizeTag(rawTag);

  if (normalized.length < TAG_MIN_LENGTH || normalized.length > TAG_MAX_LENGTH) {
    return {
      valid: false,
      error: `CallBuddy tag must be between ${TAG_MIN_LENGTH} and ${TAG_MAX_LENGTH} characters.`,
    };
  }

  if (!TAG_REGEX.test(normalized) || /^_+$/.test(normalized)) {
    return {
      valid: false,
      error:
        "CallBuddy tag can only contain lowercase letters, numbers, and underscores, and cannot be only underscores.",
    };
  }

  if (RESERVED_TAGS.has(normalized)) {
    return {
      valid: false,
      error: "This CallBuddy tag is reserved. Please choose another.",
    };
  }

  return { valid: true, tag: normalized };
}

function buildAutoTagBase(name = "", email = "") {
  const fromName = String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const fromEmail = String(email || "")
    .split("@")[0]
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");

  let base = fromName || fromEmail || "user";
  if (base.length < TAG_MIN_LENGTH) {
    base = `${base}_cb`;
  }
  base = base.slice(0, 18).replace(/_+$/g, "") || "user";
  if (base.length < TAG_MIN_LENGTH) {
    base = "user";
  }
  if (RESERVED_TAGS.has(base)) {
    base = `${base}_user`.slice(0, 18);
  }
  return base;
}

function generateAutoTagCandidate(name = "", email = "", withSuffix = true) {
  const base = buildAutoTagBase(name, email);
  if (!withSuffix) {
    return base;
  }
  const suffix = crypto.randomBytes(2).toString("hex");
  return `${base.slice(0, TAG_MAX_LENGTH - 5)}_${suffix}`;
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function validateSearchQuery(rawQuery) {
  if (typeof rawQuery !== "string") {
    return { valid: false, error: "Search query is required." };
  }

  const trimmed = rawQuery.trim();
  if (!trimmed || trimmed === "@") {
    return { valid: false, error: "Search query is required." };
  }

  const normalized = normalizeTag(trimmed);

  if (
    normalized.length < SEARCH_QUERY_MIN_LENGTH ||
    normalized.length > SEARCH_QUERY_MAX_LENGTH
  ) {
    return {
      valid: false,
      error: `Search query must be between ${SEARCH_QUERY_MIN_LENGTH} and ${SEARCH_QUERY_MAX_LENGTH} characters.`,
    };
  }

  if (!/^[a-z0-9_]+$/.test(normalized) || /^_+$/.test(normalized)) {
    return {
      valid: false,
      error:
        "Search query can only contain letters, numbers, and underscores, and cannot be only underscores.",
    };
  }

  return { valid: true, query: normalized };
}

function buildTagSearchPrefixRegex(normalizedPrefix) {
  return new RegExp(`^${escapeRegex(normalizedPrefix)}`);
}

function parseSearchLimit(rawLimit) {
  if (rawLimit === undefined || rawLimit === null || rawLimit === "") {
    return { valid: true, limit: SEARCH_DEFAULT_LIMIT };
  }
  if (typeof rawLimit !== "string" && typeof rawLimit !== "number") {
    return { valid: false, error: "Invalid search limit." };
  }
  const text = String(rawLimit).trim();
  if (!/^\d+$/.test(text)) {
    return { valid: false, error: "Search limit must be a positive integer." };
  }
  const parsed = Number.parseInt(text, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return { valid: false, error: "Search limit must be at least 1." };
  }
  return { valid: true, limit: Math.min(parsed, SEARCH_MAX_LIMIT) };
}

function isDuplicateKeyError(error, field = null) {
  if (!error || error.code !== 11000) return false;
  if (!field) return true;
  if (error.keyPattern || error.keyValue) {
    return Boolean(
      error.keyPattern?.[field] || error.keyValue?.[field] !== undefined
    );
  }
  const indexRegex = new RegExp(`\\bindex:\\s*${field}_1\\b`);
  return indexRegex.test(String(error.message || ""));
}

module.exports = {
  TAG_REGEX,
  TAG_MIN_LENGTH,
  TAG_MAX_LENGTH,
  SEARCH_QUERY_MIN_LENGTH,
  SEARCH_QUERY_MAX_LENGTH,
  SEARCH_DEFAULT_LIMIT,
  SEARCH_MAX_LIMIT,
  RESERVED_TAGS,
  normalizeTag,
  formatPublicTag,
  validateTag,
  escapeRegex,
  validateSearchQuery,
  buildTagSearchPrefixRegex,
  parseSearchLimit,
  buildAutoTagBase,
  generateAutoTagCandidate,
  isDuplicateKeyError,
};
