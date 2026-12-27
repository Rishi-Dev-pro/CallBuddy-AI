const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createAiTextToSpeech,
  resolveTtsConfig,
  resolveTtsVoice,
  splitTextIntoTtsChunks,
  concatWavBuffers,
  generateDeterministicMockWav,
} = require("../services/aiTextToSpeech");
const { decodeWavBuffer } = require("../services/aiAudioOutput");
const { computePcmRms } = require("../services/aiAudioInput");

test("resolveTtsConfig and splitTextIntoTtsChunks handle Groq/OpenAI presets and 200-char boundaries", () => {
  const groqCfg = resolveTtsConfig({ GROQ_API_KEY: "gsk_dummy", TTS_PROVIDER: "openai_compatible" });
  assert.equal(groqCfg.provider, "openai_compatible");
  assert.equal(groqCfg.model, "canopylabs/orpheus-v1-english");
  assert.equal(groqCfg.defaultVoice, "autumn");
  assert.equal(groqCfg.chunkLimit, 200);
  assert.equal(resolveTtsVoice("warm", groqCfg), "diana");
  assert.equal(resolveTtsVoice("formal", groqCfg), "troy");
  assert.equal(resolveTtsVoice("default", groqCfg), "autumn");

  const openAiCfg = resolveTtsConfig({
    OPENAI_API_KEY: "sk_dummy",
    TTS_BASE_URL: "https://api.openai.com/v1",
  });
  assert.equal(openAiCfg.model, "tts-1");
  assert.equal(openAiCfg.defaultVoice, "alloy");
  assert.equal(openAiCfg.chunkLimit, 4096);
  assert.equal(resolveTtsVoice("warm", openAiCfg), "nova");

  const unconfigured = resolveTtsConfig({});
  assert.equal(unconfigured.provider, "unconfigured");

  const nanTimeoutCfg = resolveTtsConfig({
    TTS_PROVIDER: "mock",
    TTS_TIMEOUT_MS: "not-a-number",
  });
  assert.equal(nanTimeoutCfg.timeoutMs, 15000);

  const customKeyPrecedence = resolveTtsConfig({
    GROQ_API_KEY: "gsk_secondary",
    TTS_API_KEY: "sk_explicit_openai",
  });
  assert.equal(customKeyPrecedence.baseUrl, "https://api.openai.com/v1");

  // Off-by-one punctuation boundary check (punctuation exactly at index `limit`)
  const boundaryDot = `${"a".repeat(200)}. next sentence here`;
  const dotChunks = splitTextIntoTtsChunks(boundaryDot, 200);
  for (const chunk of dotChunks) {
    assert.ok(chunk.length <= 200, `dot boundary exceeded 200 chars: ${chunk.length}`);
  }
  const boundaryComma = `${"b".repeat(200)}, trailing tail`;
  const commaChunks = splitTextIntoTtsChunks(boundaryComma, 200);
  for (const chunk of commaChunks) {
    assert.ok(chunk.length <= 200, `comma boundary exceeded 200 chars: ${chunk.length}`);
  }

  const longSentence =
    "Hello Alex, this is CallBuddy AI calling on behalf of Rishi. " +
    "Rishi wanted to remind you about tomorrow morning's architecture presentation and ask if the slide deck is complete. " +
    "Please let me know what sections still need work so I can pass along a summary.";
  const chunks = splitTextIntoTtsChunks(longSentence, 120);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 120, `chunk too long (${chunk.length}): ${chunk}`);
  }
  assert.equal(chunks.join(" "), longSentence);
});

test("mock TTS synthesizes valid audible WAV and enforces AbortSignal cancellation", async () => {
  const tts = createAiTextToSpeech({ provider: "mock" });
  assert.equal(tts.isAvailable(), true);

  const result = await tts.synthesizeSpeech("Hello Alex, this is CallBuddy AI.", {
    voiceId: "warm",
  });
  assert.ok(result);
  assert.equal(result.format, "wav");
  assert.equal(result.provider, "mock");
  assert.equal(result.sampleRate, 24000);
  assert.ok(result.durationMs >= 240);

  const decoded = decodeWavBuffer(result.wavBuffer);
  assert.ok(computePcmRms(decoded.samples) > 1000);

  const blank = await tts.synthesizeSpeech("   ");
  assert.equal(blank, null);

  const controller = new AbortController();
  controller.abort(new Error("user barge-in"));
  await assert.rejects(
    () => tts.synthesizeSpeech("Should abort immediately", { signal: controller.signal }),
    /barge-in/
  );
});

test("openai_compatible TTS chunks multi-sentence text cleanly, merges WAVs, and handles timeouts/errors", async () => {
  const calls = [];
  const fakeClient = {
    audio: {
      speech: {
        async create(params, requestOpts) {
          calls.push({ params, aborted: requestOpts?.signal?.aborted });
          const wav = generateDeterministicMockWav(params.input, 24000);
          return {
            async arrayBuffer() {
              return wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength);
            },
          };
        },
      },
    },
  };

  const tts = createAiTextToSpeech({
    provider: "openai_compatible",
    apiKey: "test-key-never-logged",
    baseUrl: "https://api.groq.com/openai/v1",
    model: "canopylabs/orpheus-v1-english",
    maxChunkChars: 90,
    client: fakeClient,
  });

  assert.equal(tts.isAvailable(), true);

  const text =
    "Hi Alex, this is CallBuddy AI calling on behalf of Rishi. " +
    "Are your presentation slides finished for tomorrow morning? " +
    "If anything remains, let me know what is left.";

  const output = await tts.synthesizeSpeech(text, { voiceId: "clear" });
  assert.ok(calls.length >= 2);
  for (const call of calls) {
    assert.ok(call.params.input.length <= 90);
    assert.equal(call.params.voice, "daniel");
    assert.equal(call.params.response_format, "wav");
  }
  const merged = decodeWavBuffer(output.wavBuffer);
  assert.ok(merged.samples.length > 8000);

  // Timeout & abort forwarding verification
  const slowTts = createAiTextToSpeech({
    provider: "openai_compatible",
    apiKey: "test-key",
    timeoutMs: 1000,
    client: {
      audio: {
        speech: {
          async create(_params, { signal }) {
            return new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason || new Error("Aborted")), {
                once: true,
              });
            });
          },
        },
      },
    },
  });

  const abortCtrl = new AbortController();
  setTimeout(() => abortCtrl.abort(new Error("cancelled_by_barge_in")), 20);
  await assert.rejects(
    () => slowTts.synthesizeSpeech("Hello there", { signal: abortCtrl.signal }),
    /cancelled_by_barge_in/
  );

  // Unconfigured TTS errors clearly without leaking secrets
  const unconfiguredTts = createAiTextToSpeech({ provider: "unconfigured", apiKey: "" });
  assert.equal(unconfiguredTts.isAvailable(), false);
  await assert.rejects(
    () => unconfiguredTts.synthesizeSpeech("Hello"),
    /Unsupported or unconfigured TTS provider/i
  );

  // Concat utility check including mismatched sample rates (16k + 24k -> resampled cleanly)
  const a = generateDeterministicMockWav("One", 24000);
  const b = generateDeterministicMockWav("Two", 16000);
  const combined = concatWavBuffers([a, b]);
  const parsedCombined = decodeWavBuffer(combined);
  assert.equal(parsedCombined.sampleRate, 24000);
  assert.ok(
    parsedCombined.samples.length >
      decodeWavBuffer(a).samples.length + decodeWavBuffer(b).samples.length
  );
});

test("openai_compatible TTS classifies provider failures, empty/malformed audio, and network outages safely", async () => {
  const makeErrorTts = (errOrBuf) =>
    createAiTextToSpeech({
      provider: "openai_compatible",
      apiKey: "gsk_super_secret_should_never_leak_999",
      baseUrl: "https://api.groq.com/openai/v1",
      model: "canopylabs/orpheus-v1-english",
      timeoutMs: 1000,
      client: {
        audio: {
          speech: {
            async create() {
              if (errOrBuf instanceof Error) throw errOrBuf;
              return errOrBuf;
            },
          },
        },
      },
    });

  // 1. model_terms_required (400)
  const termsErr = Object.assign(new Error("model_terms_required: please accept terms"), {
    status: 400,
    code: "model_terms_required",
  });
  await assert.rejects(
    () => makeErrorTts(termsErr).synthesizeSpeech("Hello"),
    (err) => err.code === "TTS_MODEL_TERMS_REQUIRED" && err.status === 400 && err.retryable === false
  );

  // 2. Invalid credentials (401) without leaking API key
  const authErr = Object.assign(new Error("Invalid API key gsk_super_secret_should_never_leak_999"), {
    status: 401,
  });
  await assert.rejects(
    () => makeErrorTts(authErr).synthesizeSpeech("Hello"),
    (err) =>
      err.code === "TTS_AUTH_INVALID" &&
      err.status === 401 &&
      !err.message.includes("gsk_super_secret")
  );

  // 3. Forbidden (403) & Rate limit (429)
  await assert.rejects(
    () =>
      makeErrorTts(Object.assign(new Error("Forbidden"), { status: 403 })).synthesizeSpeech("Hello"),
    (err) => err.code === "TTS_FORBIDDEN" && err.status === 403
  );
  await assert.rejects(
    () =>
      makeErrorTts(Object.assign(new Error("Rate limit reached"), { status: 429 })).synthesizeSpeech(
        "Hello"
      ),
    (err) => err.code === "TTS_RATE_LIMITED" && err.status === 429 && err.retryable === true
  );

  // 4. Network error (ECONNRESET)
  await assert.rejects(
    () =>
      makeErrorTts(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })).synthesizeSpeech(
        "Hello"
      ),
    (err) => err.code === "TTS_NETWORK_ERROR" && err.retryable === true
  );

  // 5. Invalid response object, empty audio buffer, & malformed WAV bytes
  await assert.rejects(
    () => makeErrorTts({}).synthesizeSpeech("Hello"),
    (err) => err.code === "TTS_INVALID_RESPONSE"
  );
  await assert.rejects(
    () =>
      makeErrorTts({
        async arrayBuffer() {
          return new ArrayBuffer(0);
        },
      }).synthesizeSpeech("Hello"),
    (err) => err.code === "TTS_INVALID_AUDIO"
  );
  await assert.rejects(
    () =>
      makeErrorTts({
        async arrayBuffer() {
          return Uint8Array.from([1, 2, 3, 4]).buffer;
        },
      }).synthesizeSpeech("Hello"),
    (err) => err.code === "TTS_INVALID_AUDIO"
  );

  // 6. Explicit HTTP 400 echoing prompt/secret text never leaks or misclassifies; 5xx stays retryable
  await assert.rejects(
    () =>
      makeErrorTts(
        Object.assign(new Error("Echoed rate limit secret gsk_secret_12345678"), { status: 400 })
      ).synthesizeSpeech("Hello"),
    (err) =>
      err.code === "TTS_BAD_REQUEST" &&
      err.status === 400 &&
      err.retryable === false &&
      !err.message.includes("gsk_secret") &&
      !err.message.includes("rate limit")
  );
  await assert.rejects(
    () =>
      makeErrorTts(
        Object.assign(new Error("Upstream gateway error"), { status: 503 })
      ).synthesizeSpeech("Hello"),
    (err) => err.code === "TTS_PROVIDER_FAILED" && err.status === 503 && err.retryable === true
  );

  // 7. Real OpenAI SDK v6 APIConnectionError / APIConnectionTimeoutError / linkAbortSignals timeout
  const OpenAI = require("openai");
  await assert.rejects(
    () => makeErrorTts(new OpenAI.APIConnectionError({})).synthesizeSpeech("Hello"),
    (err) => err.code === "TTS_NETWORK_ERROR" && err.retryable === true
  );
  await assert.rejects(
    () => makeErrorTts(new OpenAI.APIConnectionTimeoutError()).synthesizeSpeech("Hello"),
    (err) => err.code === "TTS_TIMEOUT" && err.status === 504 && err.retryable === true
  );

  const sdkTimeoutTts = createAiTextToSpeech({
    provider: "openai_compatible",
    apiKey: "test-key",
    timeoutMs: 25,
    client: {
      audio: {
        speech: {
          async create(_params, { signal }) {
            return new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(new OpenAI.APIUserAbortError()), {
                once: true,
              });
            });
          },
        },
      },
    },
  });
  await assert.rejects(
    () => sdkTimeoutTts.synthesizeSpeech("Hello"),
    (err) => err.code === "TTS_TIMEOUT" && err.status === 504 && err.retryable === true
  );

  // 8. Piper-style AbortError with timeout cause, unknown ENOENT error, & HTTP 503 with misleading text
  const timeoutCause = Object.assign(new Error("Timed out"), { code: "TTS_TIMEOUT" });
  const piperAbortErr = Object.assign(new Error("The operation was aborted"), {
    name: "AbortError",
    code: "ABORT_ERR",
    cause: timeoutCause,
  });
  await assert.rejects(
    () => makeErrorTts(piperAbortErr).synthesizeSpeech("Hello"),
    (err) => err.code === "TTS_TIMEOUT" && err.status === 504 && err.retryable === true
  );
  await assert.rejects(
    () =>
      makeErrorTts(Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })).synthesizeSpeech(
        "Hello"
      ),
    (err) =>
      err.code === "TTS_PROVIDER_FAILED" &&
      err.retryable === false &&
      !/HTTP 502/.test(err.message)
  );
  await assert.rejects(
    () =>
      makeErrorTts(
        Object.assign(new Error("Service unavailable: please accept terms later"), { status: 503 })
      ).synthesizeSpeech("Hello"),
    (err) => err.code === "TTS_PROVIDER_FAILED" && err.status === 503 && err.retryable === true
  );
});
