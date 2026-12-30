const crypto = require("node:crypto");
const { buildVoiceRoomMemory } = require("./voiceRoomMemory");
const { getLlmModel } = require("./llmConfig");
const { validateObjectId } = require("./aiCallLocks");
const { createCentralIntelligence } = require("./intelligence");
const { DEFAULT_CHANNEL_CONFIG } = require("./intelligence/contracts");
const { buildSystemPrompt } = require("./intelligence/personalityIdentity");
const { formatVoiceRoomUserContent } = require("./intelligence/promptAssembler");
const {
  redactSecrets,
  sanitizeOutputText,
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
  return formatVoiceRoomUserContent({
    speakerName: currentSpeaker,
    inputText: currentMessage,
    recentMemory: memory,
    maxInputChars: DEFAULT_CHANNEL_CONFIG.voice_room.maxInputChars,
  });
}

async function createVoiceRoomAiReply({
  client,
  room,
  currentLine,
  model = getLlmModel(),
  preferences = {},
  intelligenceEngine = null,
  isPrivateMode = false,
  incognito = false,
  actorUserId = null,
  isGuest = true,
  participantId = null,
  signal = null,
} = {}) {
  const memory = buildVoiceRoomMemory(
    room?.transcript || [],
    DEFAULT_CHANNEL_CONFIG.voice_room.maxHistoryTurns,
    { currentLine }
  );
  const currentSpeaker = currentLine?.speakerName || "Current speaker";
  const currentMessage = currentLine?.content || "";
  const resolvedDefaultModel = getLlmModel();
  const engine =
    intelligenceEngine ||
    createCentralIntelligence({
      groqClient: client,
      defaultModelResolver: () => model || resolvedDefaultModel,
      defaultTimeoutMs: DEFAULT_CHANNEL_CONFIG.voice_room.timeoutMs,
    });

  const conversationId = room?._id
    ? String(room._id)
    : room?.inviteCode
      ? String(room.inviteCode)
      : "voice-room-ephemeral";

  const verifiedSpeakerUserId =
    isPrivateMode && !isGuest && !incognito ? validateObjectId(actorUserId) : null;

  const result = await engine.generateTurn({
    requestId: crypto.randomUUID(),
    channel: "voice_room",
    conversationId,
    auth: {
      actorUserId: verifiedSpeakerUserId,
      isGuest: !verifiedSpeakerUserId,
      isPrivateMode: Boolean(incognito),
      allowMemoryRead: false,
      allowPersistentMemoryRead: Boolean(verifiedSpeakerUserId && isPrivateMode && !incognito),
      participantId: participantId || currentLine?.participantId || null,
    },
    input: {
      text: currentMessage,
      speakerName: currentSpeaker,
    },
    channelMetadata: {
      recentMemory: memory,
      speakerVisibility: isPrivateMode ? "private" : "shared",
    },
    preferences: preferences && typeof preferences === "object" ? preferences : {},
    constraints: {
      model: model || undefined,
    },
    signal,
  });

  if (!result.ok) {
    const err = new Error(result.error?.message || "Could not process voice audio.");
    err.status = result.error?.httpStatus || 500;
    if (result.error?.code === "LLM_MODEL_UNAVAILABLE") {
      err.code = "model_not_found";
    } else if (result.error?.code === "LLM_RATE_LIMITED") {
      err.status = 429;
      err.code = result.error?.code;
    } else {
      err.code = result.error?.code;
    }
    throw err;
  }

  return (
    sanitizeOutputText(result.text, {
      stripMarkdown: false,
      maxChars: DEFAULT_CHANNEL_CONFIG.voice_room.maxInputChars,
    }) ||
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
