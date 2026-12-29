const { toFile } = require("openai");
const {
  redactSecrets,
  stripBoundaryTags,
  stripControlChars,
  truncateUtf16Safe,
} = require("./intelligence/safetyGuard");

const MIME_EXTENSIONS = {
  "audio/webm": "webm",
  "audio/webm;codecs=opus": "webm",
  "audio/mp4": "mp4",
  "audio/aac": "aac",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/ogg": "ogg",
  "audio/ogg;codecs=opus": "ogg",
};

const DEFAULT_STT_PROMPT = "Natural English, Hindi, and Hinglish conversation.";

const WHISPER_ARTIFACT_PHRASES = new Set([
  "do not add filler phrases that were not spoken",
  "transcribe natural conversational speech",
  "the speaker may use english hindi or hinglish",
  "prefer readable latin script hinglish when mixed",
  "natural english hindi and hinglish conversation",
  "thank you for watching",
  "thanks for watching",
  "thank you",
  "thanks",
  "bye",
  "you",
]);

function normalizeArtifactKey(text = "") {
  return String(text)
    .toLowerCase()
    .replace(/[^\w\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeTranscriptOutput(text = "") {
  if (typeof text !== "string") return "";

  const bounded = truncateUtf16Safe(text, 12_000);
  const controlStripped = stripControlChars(bounded, { preserveNewlines: false });
  const collapsed = controlStripped.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";

  const normalized = normalizeArtifactKey(collapsed);
  if (!normalized || WHISPER_ARTIFACT_PHRASES.has(normalized)) {
    return "";
  }

  const scrubbed = stripBoundaryTags(redactSecrets(collapsed))
    .replace(/\s+/g, " ")
    .trim();
  if (!scrubbed) return "";

  const scrubbedNormalized = normalizeArtifactKey(scrubbed);
  if (!scrubbedNormalized || WHISPER_ARTIFACT_PHRASES.has(scrubbedNormalized)) {
    return "";
  }

  return truncateUtf16Safe(scrubbed, 3000);
}

function getAudioExtension(mimeType = "") {
  return Object.hasOwn(MIME_EXTENSIONS, mimeType) ? MIME_EXTENSIONS[mimeType] : "webm";
}

class WhisperProvider {
  constructor({
    client,
    model = process.env.STT_MODEL || "whisper-large-v3-turbo",
    prompt = process.env.STT_PROMPT || DEFAULT_STT_PROMPT,
  }) {
    this.client = client;
    this.model = model;
    this.prompt = prompt;
  }

  isAvailable() {
    return Boolean(this.client && String(this.client.apiKey || "").trim());
  }

  async transcribe(audioBuffer, mimeType) {
    if (!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) {
      return "";
    }

    const safeMimeType =
      typeof mimeType === "string" && Object.hasOwn(MIME_EXTENSIONS, mimeType)
        ? mimeType
        : "audio/webm";
    const extension = getAudioExtension(safeMimeType);
    const file = await toFile(audioBuffer, `voice-room-chunk.${extension}`, {
      type: safeMimeType,
    });

    const transcription = await this.client.audio.transcriptions.create({
      file,
      model: this.model,
      response_format: "json",
      temperature: 0,
      prompt: this.prompt,
    });

    return sanitizeTranscriptOutput(transcription?.text || "");
  }
}

function createSpeechProvider({ client }) {
  return new WhisperProvider({ client });
}

module.exports = {
  createSpeechProvider,
  WhisperProvider,
  sanitizeTranscriptOutput,
  DEFAULT_STT_PROMPT,
};
