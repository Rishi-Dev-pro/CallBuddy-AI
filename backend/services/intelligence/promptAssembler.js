const { DEFAULT_CHANNEL_CONFIG } = require("./contracts");
const { buildSystemPrompt } = require("./personalityIdentity");
const {
  escapeXmlAttribute,
  escapeXmlText,
  normalizeSpeakerName,
  redactSecrets,
  stripBoundaryTags,
  sanitizeUserInput,
} = require("./safetyGuard");

function formatVoiceRoomUserContent({
  speakerName = "",
  inputText = "",
  recentMemory = "",
  maxInputChars = DEFAULT_CHANNEL_CONFIG.voice_room.maxInputChars,
} = {}) {
  const safeSpeaker = escapeXmlAttribute(
    normalizeSpeakerName(speakerName, {
      fallback: "Participant",
      blockImpersonation: true,
      maxChars: 64,
    })
  );
  const boundedMessage = sanitizeUserInput(inputText || "", { maxChars: maxInputChars });
  const safeMessage = escapeXmlText(stripBoundaryTags(redactSecrets(boundedMessage)).trim());
  const boundedMemory = sanitizeUserInput(recentMemory || "", { maxChars: 4000 });
  const safeMemory = escapeXmlText(stripBoundaryTags(redactSecrets(boundedMemory)).trim());

  return `<voice_room_context>
<recent_memory>
${safeMemory || "No recent history."}
</recent_memory>
<current_speech speaker="${safeSpeaker}">
${safeMessage}
</current_speech>
</voice_room_context>`;
}

/**
 * Assembles the ordered LLM messages array following strict multi-layer precedence:
 * 1. Safety & trust-boundary rules (system)
 * 2. CallBuddy core identity & personality (system)
 * 3. Authorized relevance-scoped session memories for chat only (system untrusted-data envelope)
 * 4. Channel framing & preference rules (system)
 * 5. Bounded conversation history turns for chat only (user/assistant)
 * 6. Current channel user envelope in untrusted boundary tags
 */
function assemblePromptMessages({
  channel = "",
  inputText = "",
  speakerName = "",
  historyMessages = [],
  memories = [],
  recentMemory = "",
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

  if (channel === "voice_room") {
    return [
      {
        role: "system",
        content: systemContent,
      },
      {
        role: "user",
        content: formatVoiceRoomUserContent({
          speakerName,
          inputText,
          recentMemory,
          maxInputChars,
        }),
      },
    ];
  }

  const cleanInput = sanitizeUserInput(inputText, { maxChars: maxInputChars });
  const safeEscapedInput = escapeXmlText(stripBoundaryTags(cleanInput));

  if (channel === "call_preview") {
    return [
      {
        role: "system",
        content: systemContent,
      },
      {
        role: "user",
        content: `<call_preview_request>\n${safeEscapedInput}\n</call_preview_request>`,
      },
    ];
  }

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
    ...(channel === "chat" && Array.isArray(historyMessages) ? historyMessages : []),
    {
      role: "user",
      content: currentUserEnvelope,
    },
  ];
}

module.exports = {
  assemblePromptMessages,
  formatVoiceRoomUserContent,
};
