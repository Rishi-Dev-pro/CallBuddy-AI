const { WhisperProvider, sanitizeTranscriptOutput } = require("./speechProvider");

const DEFAULT_STT_TIMEOUT_MS = 15000;
const MIN_WAV_BYTES = 45; // 44-byte RIFF header + at least 1 byte PCM

function withTimeout(promise, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    function finish(fn, val) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
      fn(val);
    }

    function onAbort() {
      const err = new Error("Speech recognition aborted");
      err.name = "AbortError";
      err.code = "STT_ABORTED";
      finish(reject, signal?.reason || err);
    }

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        const err = new Error(`Speech recognition timed out after ${timeoutMs}ms`);
        err.code = "STT_TIMEOUT";
        finish(reject, err);
      }, timeoutMs);
      if (typeof timer.unref === "function") {
        timer.unref();
      }
    }

    Promise.resolve(promise).then(
      (res) => finish(resolve, res),
      (err) => finish(reject, err)
    );
  });
}

/**
 * Bounded real-time STT wrapper over WhisperProvider for 16kHz mono WAV utterances.
 */
function createAiSpeechRecognition({
  speechProvider = null,
  groqClient = null,
  timeoutMs = DEFAULT_STT_TIMEOUT_MS,
  dedupeWindowMs = 1500,
} = {}) {
  const provider =
    speechProvider ||
    (groqClient ? new WhisperProvider({ client: groqClient }) : null);

  let lastTranscriptKey = "";
  let lastTranscriptAt = 0;

  async function transcribeUtterance(wavBuffer, { signal = null } = {}) {
    if (!provider || typeof provider.transcribe !== "function") {
      throw new Error("Speech recognition provider is not configured");
    }
    if (!Buffer.isBuffer(wavBuffer) || wavBuffer.length < MIN_WAV_BYTES) {
      return { text: "", filtered: true, reason: "empty_audio" };
    }

    const rawText = await withTimeout(
      provider.transcribe(wavBuffer, "audio/wav"),
      timeoutMs,
      signal
    );

    if (signal?.aborted) {
      return { text: "", filtered: true, reason: "aborted" };
    }

    const cleaned = sanitizeTranscriptOutput(rawText || "");
    if (!cleaned) {
      return { text: "", filtered: true, reason: "artifact_or_silence" };
    }

    const key = cleaned.toLowerCase();
    const now = Date.now();
    if (key === lastTranscriptKey && now - lastTranscriptAt < dedupeWindowMs) {
      return { text: "", filtered: true, reason: "duplicate_utterance" };
    }

    lastTranscriptKey = key;
    lastTranscriptAt = now;

    return {
      text: cleaned,
      filtered: false,
      reason: "ok",
    };
  }

  return {
    isAvailable: () => Boolean(provider),
    transcribeUtterance,
  };
}

module.exports = {
  createAiSpeechRecognition,
  DEFAULT_STT_TIMEOUT_MS,
};
