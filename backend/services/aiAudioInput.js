const { EventEmitter } = require("node:events");
const OpusScript = require("opusscript");

const INPUT_OPUS_SAMPLE_RATE = 48000;
const OUTPUT_STT_SAMPLE_RATE = 16000;
const OPUS_CHANNELS = 1;
const DEFAULT_FRAME_SAMPLES_48K = 960; // 20ms @ 48kHz
const DEFAULT_FRAME_MS = 20;

function computePcmRms(samples) {
  if (!samples || samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const val = samples[i];
    sumSq += val * val;
  }
  return Math.sqrt(sumSq / samples.length);
}

/**
 * Downsamples 48kHz Int16 mono PCM to 16kHz using a 3-sample averaging decimation filter.
 */
function downsample48kTo16k(pcm48k) {
  if (!pcm48k || pcm48k.length < 3) {
    return new Int16Array(0);
  }
  const outLength = Math.floor(pcm48k.length / 3);
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const base = i * 3;
    out[i] = Math.round((pcm48k[base] + pcm48k[base + 1] + pcm48k[base + 2]) / 3);
  }
  return out;
}

/**
 * Builds a standard 44-byte RIFF PCM WAV container around 16-bit mono PCM samples.
 */
function encodePcm16ToWav(pcmSamples, sampleRate = OUTPUT_STT_SAMPLE_RATE, channels = 1) {
  const byteLength = pcmSamples.length * 2;
  const wav = Buffer.allocUnsafe(44 + byteLength);

  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + byteLength, 4);
  wav.write("WAVE", 8, "ascii");
  wav.write("fmt ", 12, "ascii");
  wav.writeUInt32LE(16, 16); // PCM chunk size
  wav.writeUInt16LE(1, 20); // PCM format
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * channels * 2, 28); // byteRate
  wav.writeUInt16LE(channels * 2, 32); // blockAlign
  wav.writeUInt16LE(16, 34); // bitsPerSample
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(byteLength, 40);

  const srcBytes = Buffer.from(
    pcmSamples.buffer,
    pcmSamples.byteOffset,
    pcmSamples.byteLength
  );
  srcBytes.copy(wav, 44);
  return wav;
}

function concatInt16Chunks(chunks, totalSamples) {
  const out = new Int16Array(totalSamples);
  let offset = 0;
  for (const chunk of chunks) {
    const remaining = totalSamples - offset;
    if (remaining <= 0) break;
    if (chunk.length <= remaining) {
      out.set(chunk, offset);
      offset += chunk.length;
    } else {
      out.set(chunk.subarray(0, remaining), offset);
      offset += remaining;
    }
  }
  return out;
}

/**
 * Bounded real-time Opus -> 16kHz PCM speech detector & utterance segmenter.
 */
function createAiAudioInput({
  rmsThreshold = 450,
  interruptRmsThreshold = 700,
  speechStartFrames = 3,
  interruptSpeechFrames = 4,
  silenceEndFrames = 35, // ~700ms silence closes an utterance
  minUtteranceMs = 350,
  maxUtteranceMs = 15000,
  preRollFrames = 12, // ~240ms pre-speech lead-in
  noResponseTimeoutMs = 12000,
  bargeInCooldownMs = 250,
  enableSilenceTimer = false,
  OpusClass = OpusScript,
} = {}) {
  const emitter = new EventEmitter();
  const decoder = new OpusClass(
    INPUT_OPUS_SAMPLE_RATE,
    OPUS_CHANNELS,
    OpusClass.Application?.VOIP ?? 2048
  );

  const maxSamples16k = Math.floor((maxUtteranceMs / 1000) * OUTPUT_STT_SAMPLE_RATE);
  const minSamples16k = Math.floor((minUtteranceMs / 1000) * OUTPUT_STT_SAMPLE_RATE);

  let closed = false;
  let speaking = false;
  let assistantSpeaking = false;
  let assistantSpeakingSince = 0;
  let bargeInEmittedForTurn = false;
  let consecutiveSpeech = 0;
  let consecutiveInterruptSpeech = 0;
  let consecutiveSilence = 0;

  const preRollQueue = [];
  let utteranceChunks = [];
  let utteranceSamples16k = 0;
  let voicedSamples16k = 0;
  let peakRms = 0;
  let lastActivityAt = Date.now();
  let silenceCheckTimer = null;

  if (enableSilenceTimer && noResponseTimeoutMs > 0) {
    const checkEvery = Math.min(1000, Math.max(200, Math.floor(noResponseTimeoutMs / 4)));
    silenceCheckTimer = setInterval(() => {
      if (closed || assistantSpeaking || speaking) return;
      if (Date.now() - lastActivityAt >= noResponseTimeoutMs) {
        lastActivityAt = Date.now();
        emitter.emit("silenceTimeout", { idleMs: noResponseTimeoutMs });
      }
    }, checkEvery);
    if (typeof silenceCheckTimer.unref === "function") {
      silenceCheckTimer.unref();
    }
  }

  function resetUtteranceState() {
    speaking = false;
    consecutiveSpeech = 0;
    consecutiveSilence = 0;
    utteranceChunks = [];
    utteranceSamples16k = 0;
    voicedSamples16k = 0;
    peakRms = 0;
  }

  function emitUtterance(reason = "silence") {
    if (utteranceSamples16k === 0) {
      resetUtteranceState();
      return null;
    }

    const pcm16k = concatInt16Chunks(utteranceChunks, utteranceSamples16k);
    const voicedDurationMs = Math.round((voicedSamples16k / OUTPUT_STT_SAMPLE_RATE) * 1000);
    const totalDurationMs = Math.round((pcm16k.length / OUTPUT_STT_SAMPLE_RATE) * 1000);
    const peak = peakRms;
    const shouldEmit = pcm16k.length >= minSamples16k && voicedSamples16k > 0;

    resetUtteranceState();
    lastActivityAt = Date.now();

    if (!shouldEmit) {
      return null;
    }

    const wavBuffer = encodePcm16ToWav(pcm16k, OUTPUT_STT_SAMPLE_RATE, 1);
    const eventPayload = {
      wavBuffer,
      pcm16k,
      sampleRate: OUTPUT_STT_SAMPLE_RATE,
      durationMs: totalDurationMs,
      voicedDurationMs,
      peakRms: peak,
      reason,
    };
    emitter.emit("utterance", eventPayload);
    return eventPayload;
  }

  function appendPreRoll(chunk16k, isVoiced) {
    if (preRollFrames <= 0) return;
    preRollQueue.push({ chunk: chunk16k, isVoiced });
    while (preRollQueue.length > preRollFrames) {
      preRollQueue.shift();
    }
  }

  function appendToUtterance(chunk16k, isVoiced) {
    if (!chunk16k || chunk16k.length === 0) return;
    const remaining = maxSamples16k - utteranceSamples16k;
    if (remaining <= 0) {
      emitUtterance("max_duration");
      return;
    }
    const slice = chunk16k.length > remaining ? chunk16k.subarray(0, remaining) : chunk16k;
    utteranceChunks.push(slice);
    utteranceSamples16k += slice.length;
    if (isVoiced) {
      voicedSamples16k += slice.length;
    }
    if (utteranceSamples16k >= maxSamples16k) {
      emitUtterance("max_duration");
    }
  }

  function processPcm16kFrame(pcm16k, frameMs = DEFAULT_FRAME_MS) {
    if (closed || !pcm16k || pcm16k.length === 0) return;

    const rms = computePcmRms(pcm16k);
    // While assistant is speaking, raise utterance onset threshold to reject faint speaker echo
    const effectiveRmsThreshold = assistantSpeaking ? interruptRmsThreshold : rmsThreshold;
    const isSpeech = rms >= effectiveRmsThreshold;
    const now = Date.now();

    if (assistantSpeaking) {
      const elapsedSinceSpeak = now - assistantSpeakingSince;
      if (
        !bargeInEmittedForTurn &&
        elapsedSinceSpeak >= bargeInCooldownMs &&
        rms >= interruptRmsThreshold
      ) {
        consecutiveInterruptSpeech += 1;
        if (consecutiveInterruptSpeech >= interruptSpeechFrames) {
          bargeInEmittedForTurn = true;
          consecutiveInterruptSpeech = 0;
          emitter.emit("bargeIn", { rms, elapsedSinceSpeak });
        }
      } else {
        consecutiveInterruptSpeech = 0;
      }
    } else {
      consecutiveInterruptSpeech = 0;
    }

    if (isSpeech) {
      lastActivityAt = now;
      consecutiveSpeech += 1;
      consecutiveSilence = 0;
      if (rms > peakRms) peakRms = rms;

      if (!speaking) {
        appendPreRoll(pcm16k, true);
        if (consecutiveSpeech >= speechStartFrames) {
          speaking = true;
          emitter.emit("speechStart", { rms });
          const seed = preRollQueue.splice(0, preRollQueue.length);
          for (const item of seed) {
            appendToUtterance(item.chunk, item.isVoiced);
          }
        }
      } else {
        appendToUtterance(pcm16k, true);
      }
      return;
    }

    consecutiveSpeech = 0;

    if (!speaking) {
      appendPreRoll(pcm16k, false);
      if (noResponseTimeoutMs > 0 && !assistantSpeaking && !enableSilenceTimer) {
        // Fallback inactivity trigger for packet-driven deterministic tests
        if (now - lastActivityAt >= noResponseTimeoutMs) {
          lastActivityAt = now;
          emitter.emit("silenceTimeout", { idleMs: noResponseTimeoutMs });
        }
      }
      return;
    }

    consecutiveSilence += 1;
    appendToUtterance(pcm16k, false);
    if (consecutiveSilence >= silenceEndFrames) {
      emitUtterance("silence");
    }
    void frameMs;
  }

  function pushOpusPacket(opusPayload) {
    if (closed || !opusPayload || opusPayload.length === 0) return false;
    let decodedBuf;
    try {
      decodedBuf = decoder.decode(
        Buffer.isBuffer(opusPayload) ? opusPayload : Buffer.from(opusPayload)
      );
    } catch (err) {
      emitter.emit("decodeError", err);
      return false;
    }
    if (!decodedBuf || decodedBuf.length < 6) return false;

    const pcm48k = new Int16Array(
      decodedBuf.buffer,
      decodedBuf.byteOffset,
      Math.floor(decodedBuf.byteLength / 2)
    );
    const pcm16k = downsample48kTo16k(pcm48k);
    processPcm16kFrame(pcm16k, DEFAULT_FRAME_MS);
    return true;
  }

  function pushPcm48k(pcm48k) {
    if (closed || !pcm48k || pcm48k.length < 3) return;
    processPcm16kFrame(downsample48kTo16k(pcm48k), DEFAULT_FRAME_MS);
  }

  function pushPcm16k(pcm16k) {
    processPcm16kFrame(pcm16k, DEFAULT_FRAME_MS);
  }

  function flush(reason = "manual") {
    if (closed) return null;
    return emitUtterance(reason);
  }

  function setAssistantSpeaking(isSpeaking) {
    assistantSpeaking = Boolean(isSpeaking);
    if (assistantSpeaking) {
      assistantSpeakingSince = Date.now();
      bargeInEmittedForTurn = false;
      consecutiveInterruptSpeech = 0;
    } else {
      lastActivityAt = Date.now();
      bargeInEmittedForTurn = false;
      consecutiveInterruptSpeech = 0;
    }
  }

  function resetIdleTimer() {
    lastActivityAt = Date.now();
  }

  function getState() {
    return {
      closed,
      speaking,
      assistantSpeaking,
      bufferedSamples16k: utteranceSamples16k,
      bufferedDurationMs: Math.round((utteranceSamples16k / OUTPUT_STT_SAMPLE_RATE) * 1000),
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    if (silenceCheckTimer) {
      clearInterval(silenceCheckTimer);
      silenceCheckTimer = null;
    }
    preRollQueue.length = 0;
    resetUtteranceState();
    try {
      if (typeof decoder.delete === "function") {
        decoder.delete();
      }
    } catch {
      // Ignore WASM teardown errors
    }
    emitter.emit("closed");
  }

  return Object.assign(emitter, {
    pushOpusPacket,
    pushPcm48k,
    pushPcm16k,
    flush,
    setAssistantSpeaking,
    resetIdleTimer,
    getState,
    close,
  });
}

module.exports = {
  createAiAudioInput,
  computePcmRms,
  downsample48kTo16k,
  encodePcm16ToWav,
  INPUT_OPUS_SAMPLE_RATE,
  OUTPUT_STT_SAMPLE_RATE,
  DEFAULT_FRAME_SAMPLES_48K,
};
