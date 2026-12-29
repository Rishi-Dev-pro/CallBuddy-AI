const { buildVoiceRoomMemory } = require("./voiceRoomMemory");
const { getLlmModel } = require("./llmConfig");
const { DEFAULT_CHANNEL_CONFIG } = require("./intelligence/contracts");
const { buildSystemPrompt } = require("./intelligence/personalityIdentity");
const { createModelGateway } = require("./intelligence/modelGateway");
const {
  escapeXmlAttribute,
  escapeXmlText,
  normalizeSpeakerName,
  redactSecrets,
  sanitizeOutputText,
  sanitizeUserInput,
  stripBoundaryTags,
  stripControlChars,
} = require("./intelligence/safetyGuard");

function normalizeWakeText(message = "") {
  return message
    .toLowerCase()
    .replace(/[.,!?;:()[\]{}'"`~@#$%^&*_+=\\/|-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function shouldCallBuddyReply() {
  return true;
}

function sanitizeForPrompt(text = "") {
  if (typeof text !== "string") return "";
  return stripBoundaryTags(
    redactSecrets(stripControlChars(text, { preserveNewlines: true }))
  ).trim();
}

const VOICE_ROOM_SYSTEM_PROMPT = buildSystemPrompt({ channel: "voice_room" });

function formatUserContent(currentSpeaker, currentMessage, memory) {
  const safeSpeaker = escapeXmlAttribute(
    normalizeSpeakerName(currentSpeaker, {
      fallback: "Participant",
      blockImpersonation: true,
      maxChars: 64,
    })
  );
  const boundedMessage = sanitizeUserInput(currentMessage || "", {
    maxChars: DEFAULT_CHANNEL_CONFIG.voice_room.maxInputChars,
  });
  const safeMessage = escapeXmlText(sanitizeForPrompt(boundedMessage));
  const boundedMemory = sanitizeUserInput(memory || "", { maxChars: 4000 });
  const safeMemory = escapeXmlText(sanitizeForPrompt(boundedMemory));

  return `<voice_room_context>
<recent_memory>
${safeMemory || "No recent history."}
</recent_memory>
<current_speech speaker="${safeSpeaker}">
${safeMessage}
</current_speech>
</voice_room_context>`;
}

async function createVoiceRoomAiReply({
  client,
  room,
  currentLine,
  model = getLlmModel(),
  preferences = {},
} = {}) {
  const memory = buildVoiceRoomMemory(room?.transcript || [], 28, { currentLine });
  const currentSpeaker = currentLine?.speakerName || "Current speaker";
  const currentMessage = currentLine?.content || "";
  const systemPrompt =
    preferences && Object.keys(preferences).length > 0
      ? buildSystemPrompt({ channel: "voice_room", preferences })
      : VOICE_ROOM_SYSTEM_PROMPT;

  const gateway = createModelGateway({
    groqClient: client,
    defaultModelResolver: () => model || getLlmModel(),
    defaultTimeoutMs: DEFAULT_CHANNEL_CONFIG.voice_room.timeoutMs,
  });

  const result = await gateway.complete({
    model,
    messages: [
      {
        role: "system",
        content: systemPrompt,
      },
      {
        role: "user",
        content: formatUserContent(currentSpeaker, currentMessage, memory),
      },
    ],
    temperature: DEFAULT_CHANNEL_CONFIG.voice_room.temperature,
    maxTokens: DEFAULT_CHANNEL_CONFIG.voice_room.maxTokens,
  });

  if (!result.ok) {
    const err = new Error(result.error?.message || "Could not process voice audio.");
    err.status = result.error?.httpStatus || 500;
    if (result.error?.code === "LLM_MODEL_UNAVAILABLE") {
      err.code = "model_not_found";
    } else if (result.error?.code === "LLM_RATE_LIMITED") {
      err.status = 429;
    } else {
      err.code = result.error?.code;
    }
    throw err;
  }

  return (
    sanitizeOutputText(result.text, { stripMarkdown: false }) ||
    "I heard you, but I could not generate a complete response."
  );
}

module.exports = {
  createVoiceRoomAiReply,
  formatUserContent,
  normalizeWakeText,
  sanitizeForPrompt,
  shouldCallBuddyReply,
  VOICE_ROOM_SYSTEM_PROMPT,
};
