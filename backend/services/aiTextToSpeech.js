const { execFile } = require("node:child_process");
const fs = require("node:fs");
const OpenAI = require("openai");
const { decodeWavBuffer, resampleTo48k } = require("./aiAudioOutput");
const { encodePcm16ToWav } = require("./aiAudioInput");

const DEFAULT_GROQ_BASE_URL = "https://api.groq.com/openai/v1";
const DEFAULT_GROQ_TTS_MODEL = "canopylabs/orpheus-v1-english";
const DEFAULT_GROQ_TTS_VOICE = "autumn";
const DEFAULT_OPENAI_TTS_MODEL = "tts-1";
const DEFAULT_OPENAI_TTS_VOICE = "alloy";
const DEFAULT_TTS_TIMEOUT_MS = 15000;
const DEFAULT_MAX_CHARS_PER_SYNTHESIS = 1200;
const DEFAULT_GROQ_CHUNK_LIMIT = 200;
const DEFAULT_OPENAI_CHUNK_LIMIT = 4096;
const MAX_TTS_OUTPUT_BYTES = 4 * 1024 * 1024;

const GROQ_VOICE_PRESETS = {
  default: "autumn",
  neutral: "autumn",
  warm: "diana",
  friendly: "hannah",
  clear: "daniel",
  formal: "troy",
};

const OPENAI_VOICE_PRESETS = {
  default: "alloy",
  neutral: "alloy",
  warm: "nova",
  friendly: "shimmer",
  clear: "echo",
  formal: "onyx",
};

function createAbortError(message = "TTS synthesis aborted") {
  const err = new Error(message);
  err.name = "AbortError";
  err.code = "TTS_ABORTED";
  return err;
}

function linkAbortSignals(externalSignal, timeoutMs) {
  const controller = new AbortController();
  let timer = null;
  let onExternalAbort = null;

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason || createAbortError());
      return { signal: controller.signal, cleanup: () => {} };
    }
    onExternalAbort = () => {
      controller.abort(externalSignal.reason || createAbortError());
    };
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      const timeoutErr = new Error(`TTS synthesis timed out after ${timeoutMs}ms`);
      timeoutErr.code = "TTS_TIMEOUT";
      controller.abort(timeoutErr);
    }, timeoutMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
  }

  return {
    signal: controller.signal,
    cleanup() {
      if (timer) clearTimeout(timer);
      if (externalSignal && onExternalAbort) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    },
  };
}

/**
 * Splits spoken text cleanly at sentence/clause boundaries under maxChunkChars.
 */
function splitTextIntoTtsChunks(text, maxChunkChars = DEFAULT_GROQ_CHUNK_LIMIT) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const limit = Math.max(40, Number(maxChunkChars) || DEFAULT_GROQ_CHUNK_LIMIT);
  if (clean.length <= limit) return [clean];

  const chunks = [];
  let remaining = clean;

  while (remaining.length > limit) {
    const window = remaining.slice(0, limit);
    let splitIdx = -1;

    // 1. Prefer sentence endings (.!?) strictly within limit bounds
    for (let i = limit - 1; i >= Math.floor(limit * 0.45); i -= 1) {
      if (window[i] === "." || window[i] === "!" || window[i] === "?") {
        if (i + 1 === remaining.length || /\s/.test(remaining[i + 1])) {
          splitIdx = i + 1;
          break;
        }
      }
    }

    // 2. Fallback to punctuation (,;:) or space strictly < limit
    if (splitIdx < 0) {
      for (let i = limit - 1; i >= Math.floor(limit * 0.45); i -= 1) {
        if (window[i] === "," || window[i] === ";" || window[i] === ":") {
          splitIdx = i + 1;
          break;
        }
      }
    }
    if (splitIdx < 0) {
      splitIdx = window.lastIndexOf(" ");
      if (splitIdx < 0 && remaining[limit] === " ") {
        splitIdx = limit;
      }
    }
    if (splitIdx <= 0) {
      splitIdx = limit;
    }

    const piece = remaining.slice(0, splitIdx).trim();
    if (piece) chunks.push(piece);
    remaining = remaining.slice(splitIdx).trim();
  }

  if (remaining) {
    chunks.push(remaining);
  }
  return chunks;
}

/**
 * Concatenates multiple mono/stereo PCM WAV chunks, resampling any mismatched chunk rates.
 */
function concatWavBuffers(wavBuffers) {
  if (!Array.isArray(wavBuffers) || wavBuffers.length === 0) {
    return encodePcm16ToWav(new Int16Array(0), 24000, 1);
  }
  if (wavBuffers.length === 1) {
    return wavBuffers[0];
  }

  const decodedChunks = wavBuffers.map((buf) => decodeWavBuffer(buf));
  const targetRate = decodedChunks[0].sampleRate || 24000;
  const normalizedChunks = decodedChunks.map((chunk) =>
    chunk.sampleRate === targetRate
      ? chunk.samples
      : resampleTo48k(chunk.samples, chunk.sampleRate, targetRate)
  );

  let totalSamples = 0;
  for (const samples of normalizedChunks) {
    totalSamples += samples.length;
  }

  if (totalSamples * 2 + 44 > MAX_TTS_OUTPUT_BYTES) {
    throw new Error(`Combined TTS WAV output exceeds ${MAX_TTS_OUTPUT_BYTES} bytes`);
  }

  const combined = new Int16Array(totalSamples);
  let offset = 0;
  for (const samples of normalizedChunks) {
    combined.set(samples, offset);
    offset += samples.length;
  }

  return encodePcm16ToWav(combined, targetRate, 1);
}

function resolveTtsConfig(env = process.env, overrides = {}) {
  const rawProvider = String(overrides.provider || env.TTS_PROVIDER || "")
    .trim()
    .toLowerCase();

  const piperBinPath = String(overrides.piperBinPath ?? env.PIPER_BIN_PATH ?? "").trim();
  const piperModelPath = String(overrides.piperModelPath ?? env.PIPER_MODEL_PATH ?? "").trim();

  const explicitApiKey = String(overrides.apiKey ?? env.TTS_API_KEY ?? "").trim();
  const groqKey = String(env.GROQ_API_KEY || "").trim();
  const openAiKey = String(env.OPENAI_API_KEY || "").trim();
  const resolvedApiKey = explicitApiKey || groqKey || openAiKey;

  let provider = rawProvider;
  if (!provider) {
    if (piperBinPath && piperModelPath) {
      provider = "piper";
    } else if (resolvedApiKey) {
      provider = "openai_compatible";
    } else {
      provider = "unconfigured";
    }
  }

  let baseUrl = String(overrides.baseUrl ?? env.TTS_BASE_URL ?? "").trim();
  if (!baseUrl && provider === "openai_compatible") {
    if (explicitApiKey) {
      baseUrl = explicitApiKey.startsWith("gsk_")
        ? DEFAULT_GROQ_BASE_URL
        : "https://api.openai.com/v1";
    } else if (!groqKey && openAiKey) {
      baseUrl = "https://api.openai.com/v1";
    } else {
      baseUrl = DEFAULT_GROQ_BASE_URL;
    }
  }

  const isGroqEndpoint = baseUrl.toLowerCase().includes("groq.com");
  const model = String(
    overrides.model ||
      env.TTS_MODEL ||
      (isGroqEndpoint ? DEFAULT_GROQ_TTS_MODEL : DEFAULT_OPENAI_TTS_MODEL)
  ).trim();

  const defaultVoice = String(
    overrides.voice ||
      env.TTS_VOICE ||
      (isGroqEndpoint ? DEFAULT_GROQ_TTS_VOICE : DEFAULT_OPENAI_TTS_VOICE)
  ).trim();

  const parsedChunkLimit = Number(
    overrides.maxChunkChars ||
      env.TTS_CHUNK_LIMIT ||
      (isGroqEndpoint || model.includes("orpheus")
        ? DEFAULT_GROQ_CHUNK_LIMIT
        : DEFAULT_OPENAI_CHUNK_LIMIT)
  );

  const rawTimeout = Number(overrides.timeoutMs ?? env.TTS_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.max(1000, rawTimeout)
      : DEFAULT_TTS_TIMEOUT_MS;

  const rawMaxChars = Number(overrides.maxCharsPerSynthesis);
  const maxCharsPerSynthesis =
    Number.isFinite(rawMaxChars) && rawMaxChars > 0
      ? Math.max(50, rawMaxChars)
      : DEFAULT_MAX_CHARS_PER_SYNTHESIS;

  return {
    provider,
    apiKey: resolvedApiKey,
    baseUrl,
    isGroqEndpoint,
    model,
    defaultVoice,
    chunkLimit:
      Number.isFinite(parsedChunkLimit) && parsedChunkLimit >= 40
        ? parsedChunkLimit
        : DEFAULT_GROQ_CHUNK_LIMIT,
    piperBinPath,
    piperModelPath,
    timeoutMs,
    maxCharsPerSynthesis,
  };
}

function resolveTtsVoice(requestedVoiceId, config) {
  const clean = String(requestedVoiceId || "").trim().toLowerCase();
  const table = config.isGroqEndpoint ? GROQ_VOICE_PRESETS : OPENAI_VOICE_PRESETS;
  if (!clean || clean === "default") {
    return config.defaultVoice;
  }
  if (table[clean]) {
    return table[clean];
  }
  // Allow valid custom provider voice names when explicitly known/configured
  if (/^[a-z0-9_-]{2,32}$/.test(clean) && !Object.keys(OPENAI_VOICE_PRESETS).includes(clean)) {
    return clean;
  }
  return config.defaultVoice;
}

function generateDeterministicMockWav(text, sampleRate = 24000) {
  const clean = String(text || "").trim();
  const durationMs = Math.min(1800, Math.max(240, clean.length * 16));
  const totalSamples = Math.floor((durationMs / 1000) * sampleRate);
  const pcm = new Int16Array(totalSamples);
  const baseFreq = 220 + (clean.length % 7) * 30;
  for (let i = 0; i < totalSamples; i += 1) {
    const envelope = Math.min(1, i / 200) * Math.min(1, (totalSamples - i) / 200);
    const wave =
      0.65 * Math.sin((2 * Math.PI * baseFreq * i) / sampleRate) +
      0.35 * Math.sin((2 * Math.PI * baseFreq * 2.1 * i) / sampleRate);
    pcm[i] = Math.round(9000 * envelope * wave);
  }
  return encodePcm16ToWav(pcm, sampleRate, 1);
}

/**
 * Pluggable server-side speech synthesizer supporting OpenAI-compatible (Groq Orpheus / OpenAI),
 * local Piper binary, and offline deterministic mock mode for tests.
 */
function createAiTextToSpeech(options = {}) {
  const config = resolveTtsConfig(process.env, options);
  const hasInjectedClient = Boolean(options.client);
  const speechClient =
    options.client ||
    (config.provider === "openai_compatible" && config.apiKey
      ? new OpenAI({
          apiKey: config.apiKey,
          baseURL: config.baseUrl,
        })
      : null);

  function isAvailable() {
    if (config.provider === "mock") return true;
    if (config.provider === "openai_compatible") {
      return Boolean(speechClient || hasInjectedClient);
    }
    if (config.provider === "piper") {
      return Boolean(
        config.piperBinPath &&
          config.piperModelPath &&
          fs.existsSync(config.piperBinPath) &&
          fs.existsSync(config.piperModelPath)
      );
    }
    return false;
  }

  async function synthesizeOpenAiChunk(chunkText, voice, signal) {
    const response = await speechClient.audio.speech.create(
      {
        model: config.model,
        voice,
        input: chunkText,
        response_format: "wav",
      },
      { signal }
    );

    const arrayBuf = await response.arrayBuffer();
    const buf = Buffer.from(arrayBuf);
    if (buf.length > MAX_TTS_OUTPUT_BYTES) {
      throw new Error(`TTS chunk exceeded max allowed size (${MAX_TTS_OUTPUT_BYTES} bytes)`);
    }
    return buf;
  }

  function synthesizeWithPiper(cleanText, signal) {
    return new Promise((resolve, reject) => {
      if (!config.piperBinPath || !config.piperModelPath) {
        reject(new Error("Piper TTS requires PIPER_BIN_PATH and PIPER_MODEL_PATH"));
        return;
      }

      const child = execFile(
        config.piperBinPath,
        ["--model", config.piperModelPath, "--output_file", "-"],
        {
          encoding: "buffer",
          maxBuffer: MAX_TTS_OUTPUT_BYTES,
          signal,
        },
        (err, stdout) => {
          if (err) {
            reject(err);
            return;
          }
          resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
        }
      );

      if (child.stdin) {
        child.stdin.on("error", () => {});
        child.stdin.write(`${cleanText}\n`);
        child.stdin.end();
      }
    });
  }

  async function synthesizeSpeech(text, { voiceId = "default", signal: externalSignal = null } = {}) {
    const normalized = String(text || "").replace(/\s+/g, " ").trim();
    if (!normalized) {
      return null;
    }

    const boundedText =
      normalized.length > config.maxCharsPerSynthesis
        ? normalized.slice(0, config.maxCharsPerSynthesis).trim()
        : normalized;

    const selectedVoice = resolveTtsVoice(voiceId, config);
    const { signal, cleanup } = linkAbortSignals(externalSignal, config.timeoutMs);

    try {
      if (signal.aborted) {
        throw signal.reason || createAbortError();
      }

      let wavBuffer;
      if (config.provider === "mock") {
        wavBuffer = generateDeterministicMockWav(boundedText, 24000);
      } else if (config.provider === "piper") {
        wavBuffer = await synthesizeWithPiper(boundedText, signal);
      } else if (config.provider === "openai_compatible") {
        if (!speechClient) {
          throw new Error("Server TTS is not configured: missing TTS/API key");
        }
        const chunks = splitTextIntoTtsChunks(boundedText, config.chunkLimit);
        const wavParts = [];
        for (const chunk of chunks) {
          if (signal.aborted) {
            throw signal.reason || createAbortError();
          }
          const partBuf = await synthesizeOpenAiChunk(chunk, selectedVoice, signal);
          wavParts.push(partBuf);
        }
        wavBuffer = concatWavBuffers(wavParts);
      } else {
        throw new Error(`Unsupported or unconfigured TTS provider "${config.provider}"`);
      }

      const decoded = decodeWavBuffer(wavBuffer);
      const durationMs = decoded.sampleRate
        ? Math.round((decoded.samples.length / decoded.sampleRate) * 1000)
        : 0;

      return {
        wavBuffer,
        format: "wav",
        sampleRate: decoded.sampleRate,
        durationMs,
        provider: config.provider,
        model: config.model,
        voice: selectedVoice,
      };
    } finally {
      cleanup();
    }
  }

  return {
    config: {
      provider: config.provider,
      baseUrl: config.baseUrl,
      model: config.model,
      defaultVoice: config.defaultVoice,
      chunkLimit: config.chunkLimit,
      timeoutMs: config.timeoutMs,
    },
    isAvailable,
    synthesizeSpeech,
  };
}

module.exports = {
  createAiTextToSpeech,
  resolveTtsConfig,
  resolveTtsVoice,
  splitTextIntoTtsChunks,
  concatWavBuffers,
  generateDeterministicMockWav,
  DEFAULT_GROQ_TTS_MODEL,
  DEFAULT_GROQ_TTS_VOICE,
  DEFAULT_GROQ_CHUNK_LIMIT,
};
