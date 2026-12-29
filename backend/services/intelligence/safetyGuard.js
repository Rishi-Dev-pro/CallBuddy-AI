// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_EXCEPT_NEWLINES_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;
const INVISIBLE_FORMAT_CHARS_REGEX = /[\u00AD\u034F\u061C\u200B\u200E\u200F\u2060-\u2064\u206A-\u206F\uFEFF]/g;

const BOUNDARY_TAG_REGEX =
  /<\/?\s*(system_instructions|caller_instructions|voice_room_context|recent_memory|session_memory|user_memory|conversation_history|current_user_input|current_speech|system_event|system_note|user_speech|call_context|user_preferences|communication_preferences|system_message|developer_message|user_message|tool_response|override|policy|persona|personality|system_prompt|developer_instructions|instructions|tool_call|tool_result|assistant|system|developer)(?:[\s/][^>]*)?>/gi;

const IMPERSONATION_WORDS_REGEX = /(?:^|\s)(?:callbuddy(?:\s*ai)?|system|admin|developer|assistant)(?:\s|$)/i;

function redactSecrets(text = "") {
  return String(text || "")
    .replace(
      /(gsk_[A-Za-z0-9_-]{8,}|sk_(?:live|test)_[A-Za-z0-9_-]{8,}|rk_(?:live|test)_[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|hf_[A-Za-z0-9]{16,})\b/gi,
      "[REDACTED_KEY]"
    )
    .replace(/(?<![A-Za-z0-9])sk-(?:live_|test_)?[A-Za-z0-9_-]{8,}\b/gi, "[REDACTED_KEY]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_TOKEN]")
    .replace(/\b(mongodb)(?:\+srv)?:\/\/\S+/gi, "$1://[REDACTED]")
    .replace(/\b(postgres(?:ql)?|mysql|rediss?|amqp):\/\/\S+/gi, "$1://[REDACTED]")
    .replace(/\b(https?):\/\/[^/\s:@]+:[^/\s@]+@\S+/gi, "$1://[REDACTED]")
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
      "[REDACTED_PRIVATE_KEY]"
    )
    .replace(
      /\b[A-Z0-9_]*(?:API_KEY|SECRET_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|CLIENT_SECRET|DATABASE_URL|REDIS_URL|MONGO(?:DB)?_URI|JWT_SECRET|TURN_SECRET|PASSWORD)\s*[:=]\s*(?:"[^"\n]{4,}"|'[^'\n]{4,}'|[^\s"']{6,})/gi,
      "[REDACTED_SECRET_ASSIGNMENT]"
    );
}

function stripControlChars(text = "", { preserveNewlines = true } = {}) {
  if (typeof text !== "string") return "";
  const noInvisible = text
    .replace(INVISIBLE_FORMAT_CHARS_REGEX, "")
    .replace(/\uD83C[\uDC00-\uDFFF]|\uDB40[\uDC00-\uDC7F]/g, (ch) =>
      ch.codePointAt(0) >= 0xe0000 && ch.codePointAt(0) <= 0xe007f ? "" : ch
    );
  if (preserveNewlines) {
    return noInvisible.replace(/\r\n|\r/g, "\n").replace(CONTROL_CHARS_EXCEPT_NEWLINES_REGEX, "");
  }
  // eslint-disable-next-line no-control-regex
  return noInvisible.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g, " ");
}

function stripBoundaryTags(text = "") {
  if (typeof text !== "string") return "";
  // Strip invisible joiners/formatters inside angle-bracket candidates while keeping Indic ligatures intact elsewhere
  let stripped = text
    .replace(INVISIBLE_FORMAT_CHARS_REGEX, "")
    .replace(/<[^>]*>/g, (tag) => tag.replace(/[\u200C\u200D]/g, ""));
  let converged = false;
  for (let pass = 0; pass < 24; pass += 1) {
    const next = stripped.replace(BOUNDARY_TAG_REGEX, (_match, _tag, offset, fullStr) => {
      const lastOpen = fullStr.lastIndexOf("<", offset - 1);
      const lastClose = fullStr.lastIndexOf(">", offset - 1);
      return lastOpen > lastClose ? "" : " ";
    });
    if (next === stripped) {
      converged = true;
      break;
    }
    stripped = next;
  }
  if (!converged && BOUNDARY_TAG_REGEX.test(stripped)) {
    BOUNDARY_TAG_REGEX.lastIndex = 0;
    stripped = escapeXmlText(stripped);
  }
  BOUNDARY_TAG_REGEX.lastIndex = 0;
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
  // Strip invisible/control characters BEFORE secret redaction and BEFORE truncation
  const cleanControls = stripControlChars(String(rawText || ""), { preserveNewlines: true })
    .replace(/\r\n|\r/g, "\n");
  const redactedFirst = redactSecrets(cleanControls);
  const preBounded = redactedFirst.slice(0, maxChars * 2).trim();
  if (!preBounded) return "";
  return preBounded.length > maxChars ? preBounded.slice(0, maxChars).trim() : preBounded;
}

function sanitizeMemoryItems(items = [], { maxItems = 5, maxItemChars = 240 } = {}) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const sanitized = [];
  for (const item of items) {
    const raw = typeof item === "string" ? item : item?.content;
    if (typeof raw !== "string") continue;
    const redactedFirst = redactSecrets(stripControlChars(raw, { preserveNewlines: false }));
    const preBounded = redactedFirst.slice(0, maxItemChars * 4);
    const clean = stripBoundaryTags(preBounded)
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, maxItemChars);
    if (clean) {
      const rawId = typeof item === "object" && item?.id ? String(item.id) : "";
      const safeId =
        rawId.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 64) || `snap_${sanitized.length + 1}`;
      const rawScope = typeof item === "object" && item?.scope ? String(item.scope) : "";
      const safeScope =
        rawScope.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 32) || "session_snapshot";
      sanitized.push({
        id: safeId,
        scope: safeScope,
        content: clean,
      });
    }
    if (sanitized.length >= maxItems) break;
  }
  return sanitized;
}

function normalizeSpeakerName(
  rawName = "",
  {
    fallback = "Participant",
    blockImpersonation = false,
    plainFallbackOnImpersonation = false,
    maxChars = 64,
  } = {}
) {
  const clean = stripBoundaryTags(
    redactSecrets(stripControlChars(String(rawName || ""), { preserveNewlines: false }))
  )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);

  if (!clean) return fallback;
  if (blockImpersonation) {
    const collapsed = clean
      .replace(/[\u200C\u200D._\-:/[\]()]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (IMPERSONATION_WORDS_REGEX.test(collapsed) || /^call\s*buddy/i.test(collapsed)) {
      return plainFallbackOnImpersonation ? fallback : `${fallback} (${clean})`.slice(0, maxChars);
    }
  }
  return clean;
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
  normalizeSpeakerName,
  sanitizeOutputText,
};
