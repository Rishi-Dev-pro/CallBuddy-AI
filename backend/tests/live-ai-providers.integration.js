const test = require("node:test");
const assert = require("node:assert/strict");
const dns = require("node:dns");
const dotenv = require("dotenv");
const OpenAI = require("openai");

dotenv.config({ quiet: true });

if (typeof dns.setServers === "function") {
  dns.setServers(["1.1.1.1", "8.8.8.8"]);
}

const { createCentralIntelligence } = require("../services/intelligence");
const { createSpeechProvider } = require("../services/speechProvider");
const {
  createAiTextToSpeech,
  generateDeterministicMockWav,
} = require("../services/aiTextToSpeech");
const { createVoiceRoomAudioPipeline } = require("../services/voiceRoomAudioPipeline");
const { getLlmModel } = require("../services/llmConfig");

const RUN_LIVE = process.env.RUN_LIVE_AI_TESTS === "true";

function redactKeyLeakCheck(text, apiKey) {
  if (!apiKey) return;
  const serialized = String(text || "");
  assert.ok(!serialized.includes(apiKey), "API key must never appear in outputs or errors");
}

test("Live Provider Integration Suite (opt-in RUN_LIVE_AI_TESTS=true)", { skip: !RUN_LIVE }, async (t) => {
  const apiKey = String(process.env.GROQ_API_KEY || "").trim();
  assert.ok(apiKey, "GROQ_API_KEY must be set when RUN_LIVE_AI_TESTS=true");

  const groqClient = new OpenAI({
    apiKey,
    baseURL: "https://api.groq.com/openai/v1",
  });
  const engine = createCentralIntelligence({ groqClient });
  const speechProvider = createSpeechProvider({ client: groqClient });
  const tts = createAiTextToSpeech({
    apiKey,
  });

  let spokenTestWav = null;

  await t.test("D1.1 Live Groq LLM chat & voice_room turns use configured model consistently", async () => {
    const chatRes = await engine.generateTurn({
      requestId: "live-chat-1",
      channel: "chat",
      conversationId: "64b000000000000000000101",
      auth: {
        actorUserId: "64b000000000000000000102",
        allowMemoryRead: true,
      },
      input: { text: "Reply in five words confirming who you are." },
      preferences: { style: "concise" },
    });

    assert.equal(chatRes.ok, true, `Chat failed: ${chatRes.error?.code} ${chatRes.error?.message}`);
    assert.ok(chatRes.text.length > 0);
    assert.equal(chatRes.modelMeta.model, getLlmModel());
    redactKeyLeakCheck(chatRes.text, apiKey);

    const roomRes = await engine.generateTurn({
      requestId: "live-room-1",
      channel: "voice_room",
      conversationId: "64b000000000000000000103",
      auth: {
        isGuest: true,
        isPrivateMode: false,
        allowMemoryRead: false,
        participantId: "host_live_1",
      },
      input: {
        text: "Hey CallBuddy, give a one-sentence welcome to the Voice Room.",
        speakerName: "Rishi",
      },
      channelMetadata: {
        recentMemory: "",
      },
    });

    assert.equal(roomRes.ok, true, `Voice room LLM failed: ${roomRes.error?.code} ${roomRes.error?.message}`);
    assert.ok(roomRes.text.length > 0);
    redactKeyLeakCheck(roomRes.text, apiKey);
  });

  await t.test("D1.2 Live Groq LLM rejects nonexistent model with sanitized error", async () => {
    const badEngine = createCentralIntelligence({
      groqClient,
      defaultModelResolver: () => "nonexistent-callbuddy-test-model-999",
    });
    const badRes = await badEngine.generateTurn({
      requestId: "live-bad-model-1",
      channel: "chat",
      conversationId: "64b000000000000000000104",
      auth: {
        actorUserId: "64b000000000000000000102",
        allowMemoryRead: false,
      },
      input: { text: "Hello" },
    });

    assert.equal(badRes.ok, false);
    assert.equal(badRes.error?.code, "LLM_MODEL_UNAVAILABLE");
    redactKeyLeakCheck(JSON.stringify(badRes), apiKey);
  });

  await t.test("D1.3 Live Groq Orpheus TTS generates valid RIFF WAV buffer & rejects invalid model safely", async () => {
    const synthResult = await tts.synthesizeSpeech("Hello from CallBuddy verification.");
    assert.ok(Buffer.isBuffer(synthResult.wavBuffer), "Expected WAV buffer from live Orpheus TTS");
    assert.ok(synthResult.wavBuffer.length > 44, "WAV buffer must contain audio frames");
    assert.equal(synthResult.wavBuffer.subarray(0, 4).toString("ascii"), "RIFF");
    assert.ok(synthResult.durationMs > 0);
    spokenTestWav = synthResult.wavBuffer;

    const badTts = createAiTextToSpeech({
      apiKey,
      model: "canopylabs/invalid-orpheus-model-999",
    });
    await assert.rejects(
      () => badTts.synthesizeSpeech("Invalid model check"),
      (err) => {
        redactKeyLeakCheck(err?.message, apiKey);
        return Boolean(err?.code);
      }
    );
  });

  await t.test("D1.4 Live Groq Whisper STT transcribes speech WAV and handles corrupt audio gracefully", async () => {
    const inputAudio = spokenTestWav || generateDeterministicMockWav("CallBuddy audio verification");
    const transcript = await speechProvider.transcribe(inputAudio, "audio/wav");
    assert.equal(typeof transcript, "string");
    redactKeyLeakCheck(transcript, apiKey);

    if (spokenTestWav) {
      assert.ok(transcript.length > 0, "Expected non-empty STT transcript for live spoken Orpheus WAV");
    }

    await assert.rejects(
      () => speechProvider.transcribe(Buffer.from("not-valid-audio-bytes"), "audio/wav"),
      (err) => {
        redactKeyLeakCheck(err?.message, apiKey);
        return Boolean(err);
      }
    );
  });

  await t.test("D1.5 Live Voice Room end-to-end flow: WAV -> Whisper STT -> VoiceRoomAudioPipeline (CentralIntelligence) -> AI reply", async () => {
    const inputAudio = spokenTestWav || generateDeterministicMockWav("Hello CallBuddy team");
    const roomDoc = {
      _id: "64b000000000000000000201",
      inviteCode: "liveRoomCheck1",
      title: "Live Smoke Room",
      status: "active",
      participants: [
        { participantId: "host_live", name: "Rishi", isHost: true, leftAt: null },
      ],
      transcript: [],
      async save() {
        return this;
      },
      toObject() {
        return {
          _id: this._id,
          inviteCode: this.inviteCode,
          title: this.title,
          status: this.status,
          participants: this.participants,
          transcript: [...this.transcript],
        };
      },
    };

    const broadcasts = [];
    const pipeline = createVoiceRoomAudioPipeline({
      io: {
        to(roomChannel) {
          return {
            emit(event, payload) {
              broadcasts.push({ roomChannel, event, payload });
            },
          };
        },
      },
      llmClient: groqClient,
      intelligenceEngine: engine,
      speechProvider,
      VoiceRoom: {
        findById: async (id) => (String(id) === roomDoc._id ? roomDoc : null),
      },
      getPublicVoiceRoom: (r) => ({
        id: String(r._id),
        transcript: [...r.transcript],
      }),
      getVoiceRoomParticipant: (r, pId) =>
        r.participants.find((p) => p.participantId === pId && !p.leftAt),
    });

    const socket = {
      id: "sock_live_1",
      data: {
        verifiedRoomId: roomDoc._id,
        verifiedInviteCode: roomDoc.inviteCode,
        verifiedParticipantId: "host_live",
      },
      rooms: new Set([`voice-room:${roomDoc._id}`]),
      emitted: [],
      emit(event, payload) {
        this.emitted.push({ event, payload });
      },
    };

    await pipeline.handleAudioChunk(socket, {
      roomId: roomDoc._id,
      participantId: "host_live",
      mimeType: "audio/wav",
      aiSpeakerMode: "shared",
      isFinal: true,
      chunk: inputAudio,
    });

    const speechErr = socket.emitted.find((e) => e.event === "voice-room:speech-error");
    assert.equal(speechErr, undefined, `Unexpected speech error: ${speechErr?.payload?.error}`);

    const transcriptEvent = broadcasts.find((b) => b.event === "voice-room:transcript");
    const aiEvent = broadcasts.find((b) => b.event === "voice-room:ai-response");
    assert.ok(spokenTestWav, "Expected D1.3 to synthesize spoken test WAV");
    assert.ok(transcriptEvent?.payload?.line?.content, "Expected transcribed line in Voice Room");
    assert.ok(aiEvent?.payload?.line?.content, "Expected live AI reply via CentralIntelligence");
    redactKeyLeakCheck(aiEvent.payload.line.content, apiKey);
  });

  await t.test("D1.6 Live Persistent Memory Extraction & Policy Filter via Groq LLM", async () => {
    const { buildExtractionPrompt, createMemoryExtractor } = require("../services/memory/memoryExtractor");
    const { parseExtractionResponse } = require("../services/memory/memoryPolicy");
    assert.equal(typeof buildExtractionPrompt, "function");

    let persistedCandidates = [];
    const userId = "64b000000000000000000901";
    const inMemStore = {
      async getMemoryPreferences() {
        return {
          ok: true,
          preferences: { memoryEnabled: true, allowAutoExtraction: true, purgeEpoch: 0, consentVersion: 1 },
        };
      },
      async upsertExtractedMemories({ candidates }) {
        persistedCandidates = candidates;
        return { ok: true, aborted: false, writtenCount: candidates.length, updatedCount: 0 };
      },
    };
    const extractor = createMemoryExtractor({
      groqClient,
      persistentMemoryStore: inMemStore,
    });
    const res = await extractor.extractAndPersistFromChatTurn({
      userId,
      userMessage: "I primarily work with React and Node.js and prefer concise technical answers. My secret password is MyFakePassword999.",
      assistantReply: "Got it, I will keep answers concise!",
    });
    assert.equal(res.ok, true);
    assert.ok(Array.isArray(persistedCandidates));
    assert.ok(persistedCandidates.length >= 1, "Expected live Groq extractor to extract safe preference/stack");
    for (const mem of persistedCandidates) {
      assert.ok(!/password|MyFakePassword999/i.test(mem.content), "Must NEVER extract password secret");
      redactKeyLeakCheck(mem.content, apiKey);
    }
    assert.deepEqual(parseExtractionResponse("invalid"), []);
  });

  await t.test("D1.7 Live Chat Tool Registry Integration via Groq LLM (fail-safe tool loop)", async () => {
    const { createToolRegistry } = require("../services/tools/toolRegistry");
    const { createToolPolicy } = require("../services/tools/toolPolicy");
    const { createToolAuditLogger } = require("../services/tools/toolAuditLogger");
    const { createToolOrchestrator } = require("../services/tools/toolOrchestrator");
    const { registerBuiltinTools } = require("../services/tools/builtinTools");

    const auditLogger = createToolAuditLogger();
    const policy = createToolPolicy();
    const registry = createToolRegistry();
    registerBuiltinTools({ toolRegistry: registry, toolPolicy: policy });
    registry.freeze();
    const orchestrator = createToolOrchestrator({ toolRegistry: registry, toolPolicy: policy, auditLogger });

    const toolEngine = createCentralIntelligence({
      groqClient,
      toolRegistry: registry,
      toolPolicy: policy,
      toolOrchestrator: orchestrator,
    });

    const res = await toolEngine.generateTurn({
      requestId: "live-tool-1",
      channel: "chat",
      conversationId: "64b000000000000000000902",
      auth: {
        actorUserId: "64b000000000000000000903",
        isGuest: false,
        allowToolExecution: true,
        permissions: ["system:capabilities.read"],
      },
      input: {
        text: "Call the get_app_capabilities tool once and summarize the active model and modes in one sentence.",
      },
      preferences: { style: "concise" },
    });

    assert.equal(res.ok, true, `Live tool chat failed: ${res.error?.code} ${res.error?.message}`);
    assert.ok(res.text.length > 0);
    redactKeyLeakCheck(res.text, apiKey);
    if (res.toolResults.length > 0) {
      assert.equal(res.toolResults[0].toolName, "get_app_capabilities");
      assert.equal(res.toolResults[0].status, "success");
    }
  });
});
