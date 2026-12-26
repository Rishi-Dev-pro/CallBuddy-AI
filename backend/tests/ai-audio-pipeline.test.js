const test = require("node:test");
const assert = require("node:assert/strict");
const OpusScript = require("opusscript");

const {
  createAiAudioInput,
  computePcmRms,
  downsample48kTo16k,
  encodePcm16ToWav,
} = require("../services/aiAudioInput");
const {
  createAiAudioOutput,
  decodeWavBuffer,
  resampleTo48k,
  FRAME_SAMPLES_48K,
} = require("../services/aiAudioOutput");

function makeSineInt16(sampleCount, sampleRate, freqHz, amplitude = 10000) {
  const out = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = Math.round(amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate));
  }
  return out;
}

function makeSilentInt16(sampleCount) {
  return new Int16Array(sampleCount);
}

test("WAV encoding/decoding, downsampling, stereo downmix, and 48kHz resampling round-trip cleanly", () => {
  const pcm48k = makeSineInt16(4800, 48000, 440, 12000);
  const pcm16k = downsample48kTo16k(pcm48k);
  assert.equal(pcm16k.length, 1600);
  assert.ok(computePcmRms(pcm16k) > 5000);

  const wav16k = encodePcm16ToWav(pcm16k, 16000, 1);
  assert.equal(wav16k.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav16k.toString("ascii", 8, 12), "WAVE");

  const parsed = decodeWavBuffer(wav16k);
  assert.equal(parsed.sampleRate, 16000);
  assert.equal(parsed.samples.length, 1600);
  assert.equal(parsed.samples[10], pcm16k[10]);

  const up48k = resampleTo48k(parsed.samples, parsed.sampleRate, 48000);
  assert.equal(up48k.length, 4800);
  assert.ok(computePcmRms(up48k) > 5000);

  // Stereo 24kHz WAV downmix validation
  const stereoHeader = Buffer.alloc(44 + 8);
  stereoHeader.write("RIFF", 0, "ascii");
  stereoHeader.writeUInt32LE(36 + 8, 4);
  stereoHeader.write("WAVE", 8, "ascii");
  stereoHeader.write("fmt ", 12, "ascii");
  stereoHeader.writeUInt32LE(16, 16);
  stereoHeader.writeUInt16LE(1, 20);
  stereoHeader.writeUInt16LE(2, 22);
  stereoHeader.writeUInt32LE(24000, 24);
  stereoHeader.writeUInt32LE(24000 * 4, 28);
  stereoHeader.writeUInt16LE(4, 32);
  stereoHeader.writeUInt16LE(16, 34);
  stereoHeader.write("data", 36, "ascii");
  stereoHeader.writeUInt32LE(8, 40);
  stereoHeader.writeInt16LE(2000, 44);
  stereoHeader.writeInt16LE(4000, 46);
  stereoHeader.writeInt16LE(-1000, 48);
  stereoHeader.writeInt16LE(-3000, 50);

  const stereoParsed = decodeWavBuffer(stereoHeader);
  assert.equal(stereoParsed.sampleRate, 24000);
  assert.deepEqual(Array.from(stereoParsed.samples), [3000, -2000]);

  assert.throws(() => decodeWavBuffer(Buffer.from("bad")), /too short/i);
  assert.throws(() => decodeWavBuffer(Buffer.alloc(60)), /RIFF\/WAVE/i);
});

test("aiAudioInput detects speech utterances from Opus packets, caps duration, and detects barge-in", async () => {
  const encoder = new OpusScript(48000, 1, OpusScript.Application.VOIP);
  const input = createAiAudioInput({
    rmsThreshold: 400,
    interruptRmsThreshold: 600,
    speechStartFrames: 2,
    interruptSpeechFrames: 3,
    silenceEndFrames: 5,
    minUtteranceMs: 120,
    maxUtteranceMs: 1000,
    preRollFrames: 3,
    bargeInCooldownMs: 0,
    noResponseTimeoutMs: 50,
  });

  const utterances = [];
  const bargeIns = [];
  let speechStarts = 0;

  input.on("speechStart", () => {
    speechStarts += 1;
  });
  input.on("utterance", (evt) => utterances.push(evt));
  input.on("bargeIn", (evt) => bargeIns.push(evt));

  try {
    const encodeFrame = (pcm48) =>
      encoder.encode(
        Buffer.from(pcm48.buffer, pcm48.byteOffset, pcm48.byteLength),
        FRAME_SAMPLES_48K
      );

    // 1. Initial silence does not trigger speech
    for (let i = 0; i < 6; i += 1) {
      input.pushOpusPacket(encodeFrame(makeSilentInt16(FRAME_SAMPLES_48K)));
    }
    assert.equal(speechStarts, 0);
    assert.equal(utterances.length, 0);

    // 2. Spoken Opus frames (10 x 20ms = 200ms) followed by 10 silent frames
    const voice48 = makeSineInt16(FRAME_SAMPLES_48K, 48000, 350, 9000);
    for (let i = 0; i < 10; i += 1) {
      input.pushOpusPacket(encodeFrame(voice48));
    }
    assert.equal(speechStarts, 1);

    for (let i = 0; i < 10; i += 1) {
      input.pushOpusPacket(encodeFrame(makeSilentInt16(FRAME_SAMPLES_48K)));
    }
    assert.equal(utterances.length, 1);
    assert.equal(utterances[0].reason, "silence");
    assert.ok(utterances[0].wavBuffer.toString("ascii", 0, 4) === "RIFF");
    const parsedWav = decodeWavBuffer(utterances[0].wavBuffer);
    assert.equal(parsedWav.sampleRate, 16000);
    assert.ok(computePcmRms(parsedWav.samples) > 1500);

    // 3. Long speech hits maxUtteranceMs cap cleanly without unbounded memory
    for (let i = 0; i < 55; i += 1) {
      input.pushOpusPacket(encodeFrame(voice48));
    }
    assert.ok(utterances.length >= 2);
    assert.equal(utterances[1].reason, "max_duration");
    assert.ok(input.getState().bufferedDurationMs <= 1000);

    // Flush trailing buffered speech cleanly before testing barge-in
    input.flush("manual");
    const utterancesBeforeEcho = utterances.length;

    // 4. Low-RMS murmur during assistantSpeaking must not trigger utterance or barge-in
    input.setAssistantSpeaking(true);
    const faintNoise = makeSineInt16(FRAME_SAMPLES_48K, 48000, 350, 720); // ~509 RMS
    for (let i = 0; i < 12; i += 1) {
      input.pushOpusPacket(encodeFrame(faintNoise));
    }
    for (let i = 0; i < 8; i += 1) {
      input.pushOpusPacket(encodeFrame(makeSilentInt16(FRAME_SAMPLES_48K)));
    }
    assert.equal(bargeIns.length, 0);
    assert.equal(
      utterances.length,
      utterancesBeforeEcho,
      "echo murmur must not emit utterance while assistant speaks"
    );

    // 5. Loud barge-in during active assistant output triggers immediately
    for (let i = 0; i < 4; i += 1) {
      input.pushOpusPacket(encodeFrame(voice48));
    }
    assert.equal(bargeIns.length, 1);
    assert.ok(bargeIns[0].rms >= 600);
  } finally {
    input.close();
    input.close(); // idempotent check
    encoder.delete();
  }
});

test("aiAudioOutput settles cleanly if sendOpusFrame throws mid-playback and decodeWavBuffer bounds sampleRate", async () => {
  const badRateWav = encodePcm16ToWav(makeSineInt16(100, 16000, 440, 5000), 16000, 1);
  badRateWav.writeUInt32LE(1, 24); // corrupt rate 1 Hz
  assert.throws(() => decodeWavBuffer(badRateWav), /Unsupported WAV channel\/sample/i);

  let callCount = 0;
  const outputErrors = [];
  const brokenOutput = createAiAudioOutput({
    frameIntervalMs: 4,
    sendOpusFrame() {
      callCount += 1;
      if (callCount === 2) {
        throw new Error("Simulated SRTP write failure");
      }
    },
  });
  brokenOutput.on("error", (err) => outputErrors.push(err));

  try {
    const res = await brokenOutput.playPcm48k(makeSineInt16(4800, 48000, 440, 8000));
    assert.equal(res.reason, "send_error");
    assert.match(res.error, /Simulated SRTP write failure/);
    assert.equal(brokenOutput.isSpeaking(), false);
    assert.equal(outputErrors.length, 1);
  } finally {
    brokenOutput.close();
  }
});

test("aiAudioOutput streams decodable Opus frames at pace and halts immediately on interrupt", async () => {
  const decoder = new OpusScript(48000, 1, OpusScript.Application.VOIP);
  const sentPackets = [];
  const output = createAiAudioOutput({
    frameIntervalMs: 5,
    sendOpusFrame(opusPayload, meta) {
      sentPackets.push({ opusPayload, meta });
    },
  });

  try {
    // Full playback from 16kHz WAV -> resampled 48kHz Opus packets
    const tone16k = makeSineInt16(1600, 16000, 520, 8000); // 100ms = 5 frames @ 20ms
    const wav = encodePcm16ToWav(tone16k, 16000, 1);

    const res1 = await output.playWav(wav);
    assert.equal(res1.interrupted, false);
    assert.equal(res1.framesSent, 5);
    assert.equal(sentPackets.length, 5);
    assert.equal(sentPackets[0].meta.marker, true);
    assert.equal(sentPackets[1].meta.marker, false);
    assert.equal(output.isSpeaking(), false);

    // Verify transmitted Opus frames decode to audible 48kHz PCM
    const decoded = decoder.decode(sentPackets[2].opusPayload);
    const decodedInt16 = new Int16Array(
      decoded.buffer,
      decoded.byteOffset,
      decoded.byteLength / 2
    );
    assert.equal(decodedInt16.length, FRAME_SAMPLES_48K);
    assert.ok(computePcmRms(decodedInt16) > 1000);

    // Interrupt mid-flight stops subsequent packets immediately
    sentPackets.length = 0;
    const longPcm = makeSineInt16(48000, 48000, 440, 9000); // 50 frames (1s)
    const playPromise = output.playPcm48k(longPcm);
    assert.equal(output.isSpeaking(), true);

    await new Promise((resolve) => setTimeout(resolve, 18));
    const interrupted = output.interrupt("user_barge_in");
    assert.equal(interrupted, true);
    assert.equal(output.isSpeaking(), false);

    const res2 = await playPromise;
    assert.equal(res2.interrupted, true);
    assert.ok(res2.framesSent < res2.totalFrames);

    const countAtInterrupt = sentPackets.length;
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(sentPackets.length, countAtInterrupt, "no frames may emit after interrupt()");
  } finally {
    output.close();
    output.close(); // idempotent check
    decoder.delete();
  }
});
