const { toFile } = require("openai");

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
  const cleaned = String(text || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";

  const normalized = normalizeArtifactKey(cleaned);
  if (!normalized || WHISPER_ARTIFACT_PHRASES.has(normalized)) {
    return "";
  }

  return cleaned;
}

function getAudioExtension(mimeType = "") {
  return MIME_EXTENSIONS[mimeType] || "webm";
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

    const extension = getAudioExtension(mimeType);
    const file = await toFile(audioBuffer, `voice-room-chunk.${extension}`, {
      type: mimeType || "audio/webm",
    });

    const transcription = await this.client.audio.transcriptions.create({
      file,
      model: this.model,
      response_format: "json",
      temperature: 0,
      prompt: this.prompt,
    });

    return sanitizeTranscriptOutput(transcription.text || "");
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
