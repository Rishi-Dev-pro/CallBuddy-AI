// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_EXCEPT_NEWLINES_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;

const BOUNDARY_TAG_REGEX =
  /<\/?\s*(system_instructions|caller_instructions|voice_room_context|recent_memory|session_memory|user_memory|conversation_history|current_user_input|current_speech|system_event|system_note|assistant|system|developer)(?:[\s/][^>]*)?>/gi;

function redactSecrets(text = "") {
  return String(text || "")
    .replace(/\b(gsk_[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,})\b/gi, "[REDACTED_KEY]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_TOKEN]")
    .replace(/mongodb(?:\+srv)?:\/\/\S+/gi, "mongodb://[REDACTED]")
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]");
}

function stripControlChars(text = "", { preserveNewlines = true } = {}) {
  if (typeof text !== "string") return "";
  if (preserveNewlines) {
    return text.replace(CONTROL_CHARS_EXCEPT_NEWLINES_REGEX, "");
  }
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, " ");
}

function stripBoundaryTags(text = "") {
  if (typeof text !== "string") return "";
  let stripped = text;
  for (let pass = 0; pass < 5; pass += 1) {
    const next = stripped.replace(BOUNDARY_TAG_REGEX, (match, _tag, offset, fullStr) => {
      const lastOpen = fullStr.lastIndexOf("<", offset - 1);
      const lastClose = fullStr.lastIndexOf(">", offset - 1);
      return lastOpen > lastClose ? "" : " ";
    });
    if (next === stripped) break;
    stripped = next;
  }
  return stripped;
}

function escapeXmlText(text = "") {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeXmlAttribute(text = "") {
  return escapeXmlText(text)
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function sanitizeUserInput(rawText = "", { maxChars = 8000 } = {}) {
  const preBounded = String(rawText || "").slice(0, maxChars * 2);
  const cleaned = stripControlChars(preBounded, { preserveNewlines: true })
    .replace(/\r\n/g, "\n")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars).trim() : cleaned;
}

function sanitizeMemoryItems(items = [], { maxItems = 5, maxItemChars = 240 } = {}) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const sanitized = [];
  for (const item of items) {
    const raw = typeof item === "string" ? item : item?.content;
    if (typeof raw !== "string") continue;
    const preBounded = raw.slice(0, maxItemChars * 4);
    const clean = redactSecrets(
      stripBoundaryTags(stripControlChars(preBounded, { preserveNewlines: false }))
    )
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, maxItemChars);
    if (clean) {
      sanitized.push({
        id: typeof item === "object" && item?.id ? String(item.id) : `snap_${sanitized.length + 1}`,
        scope: typeof item === "object" && item?.scope ? String(item.scope) : "session_snapshot",
        content: clean,
      });
    }
    if (sanitized.length >= maxItems) break;
  }
  return sanitized;
}

function sanitizeOutputText(rawText = "", { stripMarkdown = false, maxChars = 0 } = {}) {
  let clean = redactSecrets(stripControlChars(String(rawText || ""), { preserveNewlines: true }));
  if (stripMarkdown) {
    clean = clean.replace(/[*_`#>~]/g, "").replace(/\s+/g, " ");
  }
  clean = clean.trim();
  if (maxChars > 0 && clean.length > maxChars) {
    clean = clean.slice(0, maxChars).trim();
  }
  return clean;
}

module.exports = {
  redactSecrets,
  stripControlChars,
  stripBoundaryTags,
  escapeXmlText,
  escapeXmlAttribute,
  sanitizeUserInput,
  sanitizeMemoryItems,
  sanitizeOutputText,
};
