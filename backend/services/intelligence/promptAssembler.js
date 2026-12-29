const { buildSystemPrompt } = require("./personalityIdentity");
const {
  escapeXmlAttribute,
  escapeXmlText,
  normalizeSpeakerName,
  stripBoundaryTags,
  sanitizeUserInput,
} = require("./safetyGuard");

/**
 * Assembles the ordered LLM messages array following strict 6-layer precedence:
 * 1. Safety & trust-boundary rules (system)
 * 2. CallBuddy core identity & personality (system)
 * 3. Authorized relevance-scoped session memories (system untrusted-data envelope)
 * 4. Channel framing & preference rules (system)
 * 5. Bounded conversation history turns (user/assistant)
 * 6. Current user input (final user message in untrusted boundary tags)
 */
function assemblePromptMessages({
  channel = "chat",
  inputText = "",
  speakerName = "",
  historyMessages = [],
  memories = [],
  preferences = {},
  maxInputChars = 8000,
} = {}) {
  let sessionMemoriesSection = "";
  if (channel === "chat" && Array.isArray(memories) && memories.length > 0) {
    const serializedMemories = memories
      .map((mem, idx) => `${idx + 1}. ${escapeXmlText(stripBoundaryTags(mem.content))}`)
      .join("\n");

    sessionMemoriesSection = `<session_memory trust="untrusted_data">\n${serializedMemories}\n</session_memory>`;
  }

  const systemContent = buildSystemPrompt({
    channel,
    preferences,
    sessionMemoriesSection,
  });

  const cleanInput = sanitizeUserInput(inputText, { maxChars: maxInputChars });
  const safeEscapedInput = escapeXmlText(stripBoundaryTags(cleanInput));
  const cleanSpeaker = speakerName
    ? normalizeSpeakerName(speakerName, { fallback: "", blockImpersonation: false, maxChars: 64 })
    : "";
  const safeSpeaker = escapeXmlAttribute(stripBoundaryTags(cleanSpeaker));

  const currentUserEnvelope = safeSpeaker
    ? `<current_user_input speaker="${safeSpeaker}">\n${safeEscapedInput}\n</current_user_input>`
    : `<current_user_input>\n${safeEscapedInput}\n</current_user_input>`;

  return [
    {
      role: "system",
      content: systemContent,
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
