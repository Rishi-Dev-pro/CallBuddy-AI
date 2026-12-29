const {
  buildSafetyAndTrustRules,
  buildIdentitySlots,
  buildChannelDirectives,
} = require("./personalityIdentity");
const {
  escapeXmlAttribute,
  escapeXmlText,
  stripBoundaryTags,
  stripControlChars,
  sanitizeUserInput,
} = require("./safetyGuard");

/**
 * Assembles the ordered LLM messages array following strict 6-layer precedence:
 * 1. Safety & trust-boundary rules (system)
 * 2. CallBuddy identity slots (system)
 * 3. Authorized scoped memories (system untrusted-data envelope)
 * 4. Channel framing rules (system)
 * 5. Bounded conversation history turns (user/assistant)
 * 6. Current user input (final user message in untrusted boundary tags)
 */
function assemblePromptMessages({
  channel = "chat",
  inputText = "",
  speakerName = "",
  historyMessages = [],
  memories = [],
  maxInputChars = 8000,
} = {}) {
  const systemSections = [
    buildSafetyAndTrustRules(),
    buildIdentitySlots({ channel }),
  ];

  if (Array.isArray(memories) && memories.length > 0) {
    const serializedMemories = memories
      .map((mem, idx) => `${idx + 1}. ${escapeXmlText(stripBoundaryTags(mem.content))}`)
      .join("\n");

    systemSections.push(
      `<session_memory trust="untrusted_data">\n${serializedMemories}\n</session_memory>`
    );
  }

  systemSections.push(buildChannelDirectives({ channel }));

  const cleanInput = sanitizeUserInput(inputText, { maxChars: maxInputChars });
  const safeEscapedInput = escapeXmlText(stripBoundaryTags(cleanInput));
  const rawSpeaker = stripControlChars(String(speakerName || ""), { preserveNewlines: false })
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64);
  const safeSpeaker = escapeXmlAttribute(stripBoundaryTags(rawSpeaker));

  const currentUserEnvelope = safeSpeaker
    ? `<current_user_input speaker="${safeSpeaker}">\n${safeEscapedInput}\n</current_user_input>`
    : `<current_user_input>\n${safeEscapedInput}\n</current_user_input>`;

  return [
    {
      role: "system",
      content: systemSections.join("\n\n"),
    },
    ...(Array.isArray(historyMessages) ? historyMessages : []),
    {
      role: "user",
      content: currentUserEnvelope,
    },
  ];
}

module.exports = {
  assemblePromptMessages,
};
