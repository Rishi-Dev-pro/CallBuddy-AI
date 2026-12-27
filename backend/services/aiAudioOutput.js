const { EventEmitter } = require("node:events");
const OpusScript = require("opusscript");

const OUTPUT_OPUS_SAMPLE_RATE = 48000;
const OPUS_CHANNELS = 1;
const FRAME_SAMPLES_48K = 960; // 20ms @ 48kHz
const DEFAULT_FRAME_MS = 20;
const MAX_WAV_BYTES = 4 * 1024 * 1024; // 4 MB cap for a single spoken turn
const MIN_WAV_SAMPLE_RATE = 8000;
const MAX_WAV_SAMPLE_RATE = 192000;
const MAX_RESAMPLED_SAMPLES = 48000 * 60; // Max 60 seconds per synthesized clip

/**
 * Parses an uncompressed RIFF PCM WAV buffer into { sampleRate, channels, samples (Int16Array mono) }.
 */
function decodeWavBuffer(wavBuffer) {
  if (!Buffer.isBuffer(wavBuffer) || wavBuffer.length < 44) {
    throw new Error("Invalid WAV buffer: too short");
  }
  if (wavBuffer.length > MAX_WAV_BYTES) {
    throw new Error(`WAV buffer exceeds maximum size of ${MAX_WAV_BYTES} bytes`);
  }
  if (wavBuffer.toString("ascii", 0, 4) !== "RIFF" || wavBuffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Invalid WAV buffer: missing RIFF/WAVE header");
  }

  let offset = 12;
  let audioFormat = null;
  let channels = 1;
  let sampleRate = 16000;
  let bitsPerSample = 16;
  let dataStart = -1;
  let dataLength = 0;

  while (offset + 8 <= wavBuffer.length) {
    const chunkId = wavBuffer.toString("ascii", offset, offset + 4);
    const chunkSize = wavBuffer.readUInt32LE(offset + 4);
    const payloadOffset = offset + 8;

    if (chunkId === "fmt " && payloadOffset + 16 <= wavBuffer.length) {
      audioFormat = wavBuffer.readUInt16LE(payloadOffset);
      channels = wavBuffer.readUInt16LE(payloadOffset + 2);
      sampleRate = wavBuffer.readUInt32LE(payloadOffset + 4);
      bitsPerSample = wavBuffer.readUInt16LE(payloadOffset + 14);
    } else if (chunkId === "data") {
      dataStart = payloadOffset;
      dataLength = Math.min(chunkSize, wavBuffer.length - payloadOffset);
      break;
    }

    offset = payloadOffset + chunkSize + (chunkSize % 2);
  }

  if (audioFormat !== 1) {
    throw new Error(`Unsupported WAV audio format: ${audioFormat}`);
  }
  if (
    channels < 1 ||
    channels > 2 ||
    !sampleRate ||
    sampleRate < MIN_WAV_SAMPLE_RATE ||
    sampleRate > MAX_WAV_SAMPLE_RATE
  ) {
    throw new Error(`Unsupported WAV channel/sample configuration: ${channels}ch @ ${sampleRate}Hz`);
  }
  if (bitsPerSample !== 16 && bitsPerSample !== 8) {
    throw new Error(`Unsupported WAV bit depth: ${bitsPerSample}-bit`);
  }
  if (dataStart < 0 || dataLength <= 0) {
    return { sampleRate, samples: new Int16Array(0) };
  }

  const bytesPerSample = bitsPerSample / 8;
  const frameCount = Math.floor(dataLength / (bytesPerSample * channels));
  const mono = new Int16Array(frameCount);

  for (let i = 0; i < frameCount; i += 1) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch += 1) {
      const pos = dataStart + (i * channels + ch) * bytesPerSample;
      const sample =
        bitsPerSample === 16
          ? wavBuffer.readInt16LE(pos)
          : (wavBuffer.readUInt8(pos) - 128) * 256;
      sum += sample;
    }
    mono[i] = Math.round(sum / channels);
  }

  return { sampleRate, samples: mono };
}

/**
 * Linearly resamples mono Int16 PCM from arbitrary input rate (e.g. 16k/24k/44.1k) to 48kHz.
 */
function resampleTo48k(samples, sourceSampleRate, targetSampleRate = OUTPUT_OPUS_SAMPLE_RATE) {
  if (!samples || samples.length === 0) {
    return new Int16Array(0);
  }
  if (sourceSampleRate === targetSampleRate) {
    return samples;
  }
  const ratio = sourceSampleRate / targetSampleRate;
  const outLength = Math.min(
    MAX_RESAMPLED_SAMPLES,
    Math.max(1, Math.round(samples.length / ratio))
  );
  const out = new Int16Array(outLength);

  for (let i = 0; i < outLength; i += 1) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const s0 = samples[Math.min(idx, samples.length - 1)];
    const s1 = samples[Math.min(idx + 1, samples.length - 1)];
    out[i] = Math.round(s0 + (s1 - s0) * frac);
  }
  return out;
}

/**
 * Cancellable 20ms RTP Opus audio pacer for transmitting AI TTS audio into WebRTC.
 */
function createAiAudioOutput({
  sendOpusFrame,
  frameIntervalMs = DEFAULT_FRAME_MS,
  OpusClass = OpusScript,
} = {}) {
  const emitter = new EventEmitter();
  const encoder = new OpusClass(
    OUTPUT_OPUS_SAMPLE_RATE,
    OPUS_CHANNELS,
    OpusClass.Application?.VOIP ?? 2048
  );

  let closed = false;
  let speaking = false;
  let activeGeneration = 0;
  let activeTimer = null;
  let activeResolve = null;

  function clearActivePlayback(outcome) {
    if (activeTimer) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
    const resolve = activeResolve;
    activeResolve = null;
    speaking = false;
    if (resolve) {
      resolve(outcome);
    }
  }

  function interrupt(reason = "barge_in") {
    activeGeneration += 1;
    if (!speaking && !activeTimer && !activeResolve) {
      return false;
    }
    clearActivePlayback({ interrupted: true, reason, framesSent: 0 });
    emitter.emit("interrupted", { reason });
    return true;
  }

  /**
   * Streams 48kHz mono Int16 PCM as 20ms Opus RTP packets until finished or interrupted.
   */
  function playPcm48k(pcm48k) {
    if (closed) {
      return Promise.resolve({ closed: true, interrupted: false, framesSent: 0, totalFrames: 0 });
    }

    if (speaking) {
      interrupt("replaced");
    }

    if (!pcm48k || pcm48k.length === 0) {
      return Promise.resolve({ interrupted: false, framesSent: 0, totalFrames: 0 });
    }

    const totalFrames = Math.ceil(pcm48k.length / FRAME_SAMPLES_48K);
    const generation = ++activeGeneration;
    speaking = true;
    emitter.emit("speakingStart", { totalFrames });

    return new Promise((resolve) => {
      let frameIndex = 0;
      let framesSent = 0;
      const startTime = Date.now();

      activeResolve = (outcome) => {
        resolve({
          totalFrames,
          framesSent,
          interrupted: Boolean(outcome?.interrupted),
          closed: Boolean(outcome?.closed),
          error: outcome?.error || null,
          reason: outcome?.reason || (outcome?.interrupted ? "interrupted" : "completed"),
        });
      };

      const pumpNext = () => {
        if (closed || generation !== activeGeneration) {
          return;
        }
        if (frameIndex >= totalFrames) {
          clearActivePlayback({ interrupted: false, reason: "completed" });
          emitter.emit("speakingEnd", { totalFrames, framesSent });
          return;
        }

        const startSample = frameIndex * FRAME_SAMPLES_48K;
        const framePcm = new Int16Array(FRAME_SAMPLES_48K);
        const remaining = pcm48k.length - startSample;
        if (remaining >= FRAME_SAMPLES_48K) {
          framePcm.set(pcm48k.subarray(startSample, startSample + FRAME_SAMPLES_48K));
        } else if (remaining > 0) {
          framePcm.set(pcm48k.subarray(startSample));
        }

        try {
          const opusPayload = encoder.encode(
            Buffer.from(framePcm.buffer, framePcm.byteOffset, framePcm.byteLength),
            FRAME_SAMPLES_48K
          );

          if (typeof sendOpusFrame === "function") {
            sendOpusFrame(opusPayload, {
              marker: frameIndex === 0,
              durationSamples: FRAME_SAMPLES_48K,
            });
          }
        } catch (err) {
          clearActivePlayback({
            interrupted: false,
            error: String(err?.message || err),
            reason: "send_error",
          });
          if (emitter.listenerCount("error") > 0) {
            emitter.emit("error", err);
          }
          return;
        }

        frameIndex += 1;
        framesSent += 1;

        if (frameIndex >= totalFrames) {
          clearActivePlayback({ interrupted: false, reason: "completed" });
          emitter.emit("speakingEnd", { totalFrames, framesSent });
          return;
        }

        const targetElapsed = frameIndex * frameIntervalMs;
        const delay = Math.max(1, startTime + targetElapsed - Date.now());
        activeTimer = setTimeout(pumpNext, delay);
      };

      pumpNext();
    });
  }

  function playWav(wavBuffer) {
    if (closed) {
      return Promise.resolve({ closed: true, interrupted: false, framesSent: 0, totalFrames: 0 });
    }
    const { sampleRate, samples } = decodeWavBuffer(wavBuffer);
    const pcm48k = resampleTo48k(samples, sampleRate, OUTPUT_OPUS_SAMPLE_RATE);
    return playPcm48k(pcm48k);
  }

  function isSpeaking() {
    return speaking;
  }

  function close() {
    if (closed) return;
    closed = true;
    activeGeneration += 1;
    clearActivePlayback({ closed: true, interrupted: true, reason: "closed" });
    try {
      if (typeof encoder.delete === "function") {
        encoder.delete();
      }
    } catch {
      // Ignore WASM teardown errors
    }
    emitter.emit("closed");
  }

  return Object.assign(emitter, {
    playPcm48k,
    playWav,
    interrupt,
    isSpeaking,
    close,
  });
}

module.exports = {
  createAiAudioOutput,
  decodeWavBuffer,
  resampleTo48k,
  OUTPUT_OPUS_SAMPLE_RATE,
  FRAME_SAMPLES_48K,
  MAX_WAV_BYTES,
};
