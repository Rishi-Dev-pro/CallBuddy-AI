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

  await t.test("D1.8 Live Chat Interactive Action Proposal + Confirmation Execution via Groq LLM", async () => {
    const mongoose = require("mongoose");
    const { createToolRegistry } = require("../services/tools/toolRegistry");
    const {
      INTERACTIVE_CHAT_CHANNEL_POLICY,
      createConfirmationService,
      createToolPolicy,
    } = require("../services/tools/toolPolicy");
    const { createToolOrchestrator } = require("../services/tools/toolOrchestrator");
    const { createActionLifecycleService } = require("../services/tools/actionLifecycleService");
    const { registerBuiltinTools } = require("../services/tools/builtinTools");

    const ownerId = new mongoose.Types.ObjectId().toString();
    const convId = new mongoose.Types.ObjectId().toString();
    let sessionState = {
      _id: convId,
      owner: ownerId,
      type: "text",
      title: "Original Chat Title",
      isTitleCustom: false,
      messages: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const FakeSessionModel = {
      findOne(q) {
        const match =
          String(q._id) === convId &&
          String(q.owner) === ownerId &&
          (!q.type || q.type === sessionState.type);
        const doc = match ? { ...sessionState } : null;
        return {
          select() {
            return { lean: async () => doc };
          },
          lean: async () => doc,
          then(res, rej) {
            return Promise.resolve(doc).then(res, rej);
          },
        };
      },
      async findOneAndUpdate(q, update) {
        if (String(q._id) !== convId || String(q.owner) !== ownerId) return null;
        if (update.$set) {
          sessionState = { ...sessionState, ...update.$set, updatedAt: new Date() };
        }
        if (update.$push?.messages) {
          sessionState = { ...sessionState, messages: [...sessionState.messages, update.$push.messages] };
        }
        return { ...sessionState };
      },
    };

    const actionsDb = new Map();
    const FakeAiActionModel = {
      async updateMany() {
        return { modifiedCount: 0 };
      },
      findOne(q) {
        let found = null;
        for (const item of actionsDb.values()) {
          if (q.actionId && item.actionId !== q.actionId) continue;
          if (q.actorUserId && String(item.actorUserId) !== String(q.actorUserId)) continue;
          if (q.conversationId && String(item.conversationId) !== String(q.conversationId)) continue;
          if (q.toolName && item.toolName !== q.toolName) continue;
          if (q.argsDigest && item.argsDigest !== q.argsDigest) continue;
          if (q.state && item.state !== q.state) continue;
          found = { ...item };
          break;
        }
        return {
          select() {
            return {
              lean: async () => (found ? { ...found } : null),
              then(res, rej) {
                return Promise.resolve(found ? { ...found } : null).then(res, rej);
              },
            };
          },
          then(res, rej) {
            return Promise.resolve(found).then(res, rej);
          },
        };
      },
      async countDocuments() {
        return [...actionsDb.values()].filter((x) => x.state === "awaiting_confirmation").length;
      },
      async create(doc) {
        const stored = { ...doc, createdAt: new Date(), updatedAt: new Date() };
        actionsDb.set(stored.actionId, stored);
        return { ...stored };
      },
      async findOneAndUpdate(q, update) {
        const cur = actionsDb.get(q.actionId);
        if (!cur) return null;
        if (q.actorUserId && String(cur.actorUserId) !== String(q.actorUserId)) return null;
        if (q.state && typeof q.state === "string" && cur.state !== q.state) return null;
        if (q.state?.$in && !q.state.$in.includes(cur.state)) return null;
        const next = { ...cur, ...(update.$set || {}), updatedAt: new Date() };
        actionsDb.set(next.actionId, next);
        return { ...next };
      },
    };

    const confSvc = createConfirmationService({ secret: "live-test-action-secret-key-987654" });
    const policy = createToolPolicy({
      confirmationService: confSvc,
      channelPolicies: INTERACTIVE_CHAT_CHANNEL_POLICY,
    });
    const registry = createToolRegistry();
    registerBuiltinTools({
      toolRegistry: registry,
      toolPolicy: policy,
      SessionModel: FakeSessionModel,
      enableActionTools: true,
    });
    registry.freeze();

    const lifecycle = createActionLifecycleService({
      AiActionModel: FakeAiActionModel,
      SessionModel: FakeSessionModel,
      confirmationService: confSvc,
    });
    const orchestrator = createToolOrchestrator({
      toolRegistry: registry,
      toolPolicy: policy,
      actionLifecycleService: lifecycle,
    });
    lifecycle.setToolExecutor(orchestrator.executeToolCall);

    const liveActionEngine = createCentralIntelligence({
      groqClient,
      toolRegistry: registry,
      toolPolicy: policy,
      toolOrchestrator: orchestrator,
    });

    const turnRes = await liveActionEngine.generateTurn({
      requestId: "live-action-1",
      channel: "chat",
      conversationId: convId,
      auth: {
        actorUserId: ownerId,
        isGuest: false,
        allowToolExecution: true,
        permissions: ["conversation:rename"],
      },
      sessionDoc: sessionState,
      input: {
        text: 'Use the rename_conversation tool to rename this chat to "Live Action Sprint".',
      },
      preferences: { style: "concise" },
    });

    assert.equal(turnRes.ok, true, `Live action chat failed: ${turnRes.error?.code} ${turnRes.error?.message}`);
    redactKeyLeakCheck(turnRes.text, apiKey);
    assert.ok(
      turnRes.pendingActions.length >= 1,
      `Expected live Groq turn to produce at least 1 pending rename confirmation, got text: ${turnRes.text}`
    );
    assert.equal(sessionState.title, "Original Chat Title");
    const act = turnRes.pendingActions[0];
    assert.equal(act.toolName, "rename_conversation");
    assert.equal(act.state, "awaiting_confirmation");

    const confirmed = await lifecycle.confirmAndExecuteAction({
      actionId: act.actionId,
      actorUserId: ownerId,
    });
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.action.state, "succeeded");
    assert.equal(sessionState.title, "Live Action Sprint");
  });
});
