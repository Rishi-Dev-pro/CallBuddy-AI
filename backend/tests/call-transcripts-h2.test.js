process.env.JWT_SECRET =
  process.env.JWT_SECRET || "test_jwt_secret_for_call_transcripts_h2_32!";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const mongoose = require("mongoose");
const dotenv = require("dotenv");

dotenv.config({ quiet: true });

const User = require("../models/User");
const CallSession = require("../models/CallSession");
const ScheduledAiCall = require("../models/ScheduledAiCall");
const AiCallPreferences = require("../models/AiCallPreferences");
const AiCallTranscript = require("../models/AiCallTranscript");
const {
  MAX_TRANSCRIPT_TOTAL_CHARS,
  MAX_TRANSCRIPT_TURNS,
  PERSISTED_TRANSCRIPT_DELIVERY_STATES,
} = require("../models/AiCallTranscript");
const {
  app,
  createToken,
  createRoomToken,
} = require("../server");
const { getSafeAiCallPreferences } = require("../services/aiCallPreferences");
const { createAiConversationEngine } = require("../services/aiConversationEngine");
const { createAiMediaExecutor } = require("../services/aiMediaExecutor");
const { createAiTextToSpeech } = require("../services/aiTextToSpeech");
const { createScheduledCallIntelligenceAdapter } = require("../services/adapters/scheduledCallIntelligenceAdapter");
const { createCentralIntelligence } = require("../services/intelligence");
const {
  captureTranscriptPolicyFromPreferences,
  computeTranscriptExpiresAt,
  createCallTranscriptRecorder,
  deleteAuthorizedAiCallTranscript,
  getAuthorizedAiCallTranscript,
  normalizeTurnForTranscriptPersistence,
  resolveTranscriptRetentionDays,
} = require("../services/aiCallTranscripts");
const { EventEmitter } = require("node:events");

function listenServer(expressApp) {
  return new Promise((resolve) => {
    const server = http.createServer(expressApp);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function jsonRequest(baseUrl, path, { method = "GET", token, body } = {}) {
  const headers = {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
  };
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => null);
  return {
    status: res.status,
    data,
    cacheControl: res.headers.get("cache-control") || "",
  };
}

function createFakePeer() {
  const emitter = new EventEmitter();
  const sentFrames = [];
  let closed = false;
  return Object.assign(emitter, {
    createOffer: async () => ({ type: "offer", sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\n" }),
    acceptAnswer: async () => {},
    addIceCandidate: async () => {},
    sendOpusFrame: (buf) => {
      if (closed) return false;
      sentFrames.push(buf);
      return true;
    },
    close: async () => {
      closed = true;
    },
    sentFrames,
  });
}

function createImmediateAiCallExecutionSetup({ prefs }) {
  // Helper for consent + engine wiring verification without network calls
  const callSessionId = new mongoose.Types.ObjectId();
  const scheduledAiCallId = new mongoose.Types.ObjectId();
  const senderId = new mongoose.Types.ObjectId();
  const recipientId = new mongoose.Types.ObjectId();
  const policy = captureTranscriptPolicyFromPreferences(prefs, new Date());

  return { callSessionId, scheduledAiCallId, senderId, recipientId, policy };
}

test("AiCallTranscript schema & AiCallPreferences enforce defaults, bounds, and retention indexes", async () => {
  const legacySafe = getSafeAiCallPreferences(null, new mongoose.Types.ObjectId());
  assert.equal(legacySafe.recordSummary, false);
  assert.equal(legacySafe.recordTranscript, false);
  assert.equal(legacySafe.shareTranscriptWithSender, false);

  const partialLegacySafe = getSafeAiCallPreferences(
    { userId: new mongoose.Types.ObjectId(), aiCallsEnabled: true, recordSummary: true },
    null
  );
  assert.equal(partialLegacySafe.recordSummary, true);
  assert.equal(partialLegacySafe.recordTranscript, false);
  assert.equal(partialLegacySafe.shareTranscriptWithSender, false);

  const indexes = AiCallTranscript.schema.indexes();
  assert.equal(
    indexes.some(([fields, opts]) => fields.callSessionId === 1 && opts?.unique === true),
    true
  );
  assert.equal(
    indexes.some(([fields]) => fields.scheduledAiCallId === 1),
    true
  );
  assert.equal(
    indexes.some(([fields]) => fields.recipientId === 1 && fields.createdAt === -1),
    true
  );
  assert.equal(
    indexes.some(([fields]) => fields.senderId === 1 && fields["capturePolicy.shareWithSender"] === 1),
    true
  );
  assert.equal(
    indexes.some(([fields, opts]) => fields.expiresAt === 1 && opts?.expireAfterSeconds === 0),
    true
  );

  // Delivery enum never permits cancelled_before_playback in persisted schema
  assert.equal(PERSISTED_TRANSCRIPT_DELIVERY_STATES.includes("cancelled_before_playback"), false);
  assert.deepEqual(PERSISTED_TRANSCRIPT_DELIVERY_STATES, [
    "received",
    "playback_submitted",
    "playback_interrupted",
    "played",
    "failed",
  ]);

  // Retention days clamping
  assert.equal(resolveTranscriptRetentionDays(undefined), 30);
  assert.equal(resolveTranscriptRetentionDays("0"), 30);
  assert.equal(resolveTranscriptRetentionDays("-5"), 30);
  assert.equal(resolveTranscriptRetentionDays(7), 7);
  assert.equal(resolveTranscriptRetentionDays(999), 365);

  const capAt = new Date("2026-12-30T10:00:00.000Z");
  assert.equal(
    computeTranscriptExpiresAt(capAt, 14).toISOString(),
    "2027-01-13T10:00:00.000Z"
  );

  // Mongoose model validation invariants (self-party rejection, opt-in required, cancelled excluded)
  const sameUserId = new mongoose.Types.ObjectId();
  const selfDoc = new AiCallTranscript({
    callSessionId: new mongoose.Types.ObjectId(),
    senderId: sameUserId,
    recipientId: sameUserId,
    capturePolicy: { recipientOptedIn: true, shareWithSender: false, capturedAt: new Date() },
    expiresAt: computeTranscriptExpiresAt(new Date(), 30),
  });
  await assert.rejects(() => selfDoc.validate(), /differ/);

  const optedOutDoc = new AiCallTranscript({
    callSessionId: new mongoose.Types.ObjectId(),
    senderId: new mongoose.Types.ObjectId(),
    recipientId: new mongoose.Types.ObjectId(),
    capturePolicy: { recipientOptedIn: false, shareWithSender: true, capturedAt: new Date() },
    expiresAt: computeTranscriptExpiresAt(new Date(), 30),
  });
  await assert.rejects(() => optedOutDoc.validate(), /recipientOptedIn/);

  const cancelledTurnDoc = new AiCallTranscript({
    callSessionId: new mongoose.Types.ObjectId(),
    senderId: new mongoose.Types.ObjectId(),
    recipientId: new mongoose.Types.ObjectId(),
    capturePolicy: { recipientOptedIn: true, shareWithSender: false, capturedAt: new Date() },
    expiresAt: computeTranscriptExpiresAt(new Date(), 30),
    turns: [
      {
        turnId: "bad_c",
        seq: 0,
        speaker: "ai",
        content: "nope",
        deliveryStatus: "cancelled_before_playback",
        timestamp: new Date(),
      },
    ],
  });
  await assert.rejects(() => cancelledTurnDoc.validate(), /deliveryStatus/);
});

test("Consent snapshot fails closed and transcript turn normalizer enforces delivery & redaction rules", () => {
  // Missing preferences -> fail closed
  const noPrefsPolicy = captureTranscriptPolicyFromPreferences(null);
  assert.equal(noPrefsPolicy.recipientOptedIn, false);
  assert.equal(noPrefsPolicy.shareWithSender, false);

  // shareTranscriptWithSender: true with recordTranscript: false -> fail closed
  const shareWithoutRecord = captureTranscriptPolicyFromPreferences({
    recordTranscript: false,
    shareTranscriptWithSender: true,
    recordSummary: true,
  });
  assert.equal(shareWithoutRecord.recipientOptedIn, false);
  assert.equal(shareWithoutRecord.shareWithSender, false);

  // Valid recording without sharing
  const recOnly = captureTranscriptPolicyFromPreferences({
    recordTranscript: true,
    shareTranscriptWithSender: false,
  });
  assert.equal(recOnly.recipientOptedIn, true);
  assert.equal(recOnly.shareWithSender, false);

  // Valid recording + sharing
  const recAndShare = captureTranscriptPolicyFromPreferences({
    recordTranscript: true,
    shareTranscriptWithSender: true,
  });
  assert.equal(recAndShare.recipientOptedIn, true);
  assert.equal(recAndShare.shareWithSender, true);

  // Delivery status enforcement:
  assert.equal(
    normalizeTurnForTranscriptPersistence({
      turnId: "t1",
      speaker: "ai",
      content: "Should be dropped",
      deliveryStatus: "cancelled_before_playback",
    }),
    null
  );
  assert.equal(
    normalizeTurnForTranscriptPersistence({
      turnId: "t2",
      speaker: "ai",
      content: "Transient frame start",
      deliveryStatus: "playback_started",
      framesSent: 1,
    }),
    null
  );
  assert.equal(
    normalizeTurnForTranscriptPersistence({
      turnId: "t3",
      speaker: "ai",
      content: "Failed zero frames",
      deliveryStatus: "failed",
      framesSent: 0,
      totalFrames: 40,
    }),
    null
  );
  assert.equal(
    normalizeTurnForTranscriptPersistence({
      turnId: "t4",
      speaker: "ai",
      content: "Interrupted zero frames",
      deliveryStatus: "playback_interrupted",
      framesSent: 0,
      totalFrames: 40,
    }),
    null
  );

  const partialFailed = normalizeTurnForTranscriptPersistence({
    turnId: "t5",
    speaker: "ai",
    content: "Half spoken gsk_1234567890123456789012345",
    deliveryStatus: "failed",
    framesSent: 12,
    totalFrames: 40,
  });
  assert.equal(partialFailed.deliveryStatus, "failed");
  assert.equal(partialFailed.framesSent, 12);
  assert.equal(partialFailed.totalFrames, 40);
  assert.equal(partialFailed.content.includes("gsk_"), false);

  const interrupted = normalizeTurnForTranscriptPersistence({
    turnId: "t6",
    speaker: "ai",
    content: "Excuse me, let me finish",
    deliveryStatus: "playback_interrupted",
    framesSent: 18,
    totalFrames: 50,
  });
  assert.equal(interrupted.deliveryStatus, "playback_interrupted");
  assert.equal(interrupted.framesSent, 18);

  const submitted = normalizeTurnForTranscriptPersistence({
    turnId: "t7",
    speaker: "ai",
    content: "Audio sent to wire",
    deliveryStatus: "playback_submitted",
    framesSent: 30,
    totalFrames: 30,
  });
  assert.equal(submitted.deliveryStatus, "playback_submitted");

  const played = normalizeTurnForTranscriptPersistence({
    turnId: "t8",
    speaker: "ai",
    content: "Confirmed heard",
    deliveryStatus: "played",
    framesSent: 30,
    totalFrames: 30,
  });
  assert.equal(played.deliveryStatus, "played");

  const humanTurn = normalizeTurnForTranscriptPersistence({
    turnId: "usr_1",
    speaker: "human",
    content: "Yes, slides are ready.",
    deliveryStatus: "received",
  });
  assert.equal(humanTurn.speaker, "human");
  assert.equal(humanTurn.deliveryStatus, "received");
});

test("createAiConversationEngine fires onTurnCommitted cleanly and suppresses private UserMemory when recordTranscript is true", async () => {
  const captured = [];
  const engine = createAiConversationEngine({
    recordSummary: false,
    recordTranscript: true,
    onTurnCommitted: (evt) => captured.push(evt),
  });

  engine.recordUserSpeechTurn("Hello, yes I got it.", { turnId: "usr_1" });
  engine.recordCancelledTurn({ turnId: "cancel_1", role: "assistant", content: "Never spoken" });
  engine.commitAssistantTurn({
    turnId: "ai_start_only",
    reply: "Unfinished stream",
    deliveryStatus: "playback_started",
    framesSent: 1,
    totalFrames: 20,
  });
  engine.commitAssistantTurn({
    turnId: "ai_1",
    reply: "Great, I will remind Rishi.",
    deliveryStatus: "playback_submitted",
    framesSent: 25,
    totalFrames: 25,
  });
  engine.commitAssistantTurn({
    turnId: "ai_1",
    reply: "Great, I will remind Rishi.",
    deliveryStatus: "played",
    playbackConfirmed: true,
    framesSent: 25,
    totalFrames: 25,
  });

  assert.equal(captured.length, 3); // user turn, ai_1 initial, ai_1 upgrade (cancelled & playback_started skipped!)
  assert.equal(captured[0].turnId, "usr_1");
  assert.equal(captured[0].speaker, "human");
  assert.equal(captured[1].turnId, "ai_1");
  assert.equal(captured[1].deliveryStatus, "playback_submitted");
  assert.equal(captured[2].turnId, "ai_1");
  assert.equal(captured[2].deliveryStatus, "played");

  // Verify private UserMemory suppression when recordTranscript === true
  let memoryReadCalls = 0;
  const stubStore = {
    async getActiveCandidatesForRetrieval() {
      memoryReadCalls += 1;
      return {
        eligible: true,
        items: [
          {
            memoryId: "m1",
            ownerId: new mongoose.Types.ObjectId().toString(),
            category: "communication_style",
            content: "PRIVATE_RECIPIENT_MEMORY_SECRET",
            confidence: 0.95,
            importance: 0.9,
          },
        ],
      };
    },
  };
  let seenPrompts = [];
  const ci = createCentralIntelligence({
    groqClient: {
      chat: {
        completions: {
          create: async (opts) => {
            seenPrompts.push(opts.messages.map((m) => m.content).join("\n"));
            return {
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      reply: "Hello, this is CallBuddy AI calling with a reminder.",
                      shouldEndCall: false,
                      outcomeStatus: "acknowledged",
                    }),
                  },
                },
              ],
            };
          },
        },
      },
    },
    persistentMemoryStore: stubStore,
  });

  const adapter = createScheduledCallIntelligenceAdapter({
    intelligenceEngine: ci,
    senderTag: "rishi",
    recipientTag: "alex",
    instructions: "Check slides status",
  });

  const actorId = new mongoose.Types.ObjectId().toString();
  const recipientId = new mongoose.Types.ObjectId().toString();

  await adapter.executeOpeningTurn({
    callId: "call_mem_block_transcript",
    actorUserId: actorId,
    subjectUserId: recipientId,
    recordSummary: false,
    recordTranscript: true,
  });
  assert.equal(memoryReadCalls, 0);
  assert.equal(seenPrompts[0].includes("PRIVATE_RECIPIENT_MEMORY_SECRET"), false);

  await adapter.executeOpeningTurn({
    callId: "call_mem_allow_no_record",
    actorUserId: actorId,
    subjectUserId: recipientId,
    recordSummary: false,
    recordTranscript: false,
  });
  assert.equal(memoryReadCalls, 1);
  assert.equal(seenPrompts[1].includes("PRIVATE_RECIPIENT_MEMORY_SECRET"), true);

  // Non-boolean truthy recordTranscript must ALSO fail closed and block private memory
  await adapter.executeOpeningTurn({
    callId: "call_mem_block_nonbool",
    actorUserId: actorId,
    subjectUserId: recipientId,
    recordSummary: false,
    recordTranscript: "true",
  });
  assert.equal(memoryReadCalls, 1);
  assert.equal(seenPrompts[2].includes("PRIVATE_RECIPIENT_MEMORY_SECRET"), false);

  // createAiConversationEngine with non-boolean/missing recordTranscript MUST fail closed on BOTH
  // transcript capture (onTurnCommitted never fires) and UserMemory suppression when non-false
  for (const badVal of [undefined, false, null, "true", 1, {}]) {
    const unexpectedCaptures = [];
    const strictEngine = createAiConversationEngine({
      intelligenceEngine: ci,
      actorUserId: actorId,
      subjectUserId: recipientId,
      recordSummary: false,
      recordTranscript: badVal,
      onTurnCommitted: (evt) => unexpectedCaptures.push(evt),
    });
    strictEngine.recordUserSpeechTurn("Should never fire onTurnCommitted", { turnId: "usr_strict" });
    strictEngine.commitAssistantTurn({
      turnId: "ai_strict",
      reply: "Also should never fire onTurnCommitted",
      deliveryStatus: "playback_submitted",
      framesSent: 5,
      totalFrames: 5,
    });
    assert.equal(unexpectedCaptures.length, 0);

    if (badVal !== undefined && badVal !== false) {
      const memCallsBefore = memoryReadCalls;
      await strictEngine.generateOpeningTurn({ deferCommit: true });
      await strictEngine.generateReply("Should also suppress memory", { deferCommit: true });
      assert.equal(memoryReadCalls, memCallsBefore, `Memory read must remain blocked for badVal=${String(badVal)}`);
    }
  }
});

test("Crash-resilient recorder handles retries, permanent DB failures (partial state, no content logs), and bounded queues", async () => {
  const { callSessionId, scheduledAiCallId, senderId, recipientId } =
    createImmediateAiCallExecutionSetup({
      prefs: { recordTranscript: true, shareTranscriptWithSender: false },
    });

  // 1. Transient failure then recovery on retry
  let fakeDoc = null;
  let transientCount = 0;
  const recoveringModel = {
    async findOneAndUpdate(filter, update) {
      transientCount += 1;
      if (transientCount <= 2) {
        const err = new Error("Transient Mongo connection reset");
        err.code = "ECONNRESET";
        throw err;
      }
      if (!fakeDoc && update.$setOnInsert) {
        fakeDoc = {
          _id: new mongoose.Types.ObjectId(),
          ...update.$setOnInsert,
          turns: [],
          turnCount: 0,
        };
        return fakeDoc;
      }
      if (!fakeDoc) return null;
      if (update.$push?.turns) {
        if (fakeDoc.turns.some((t) => t.turnId === update.$push.turns.turnId)) return null;
        fakeDoc.turns.push({ ...update.$push.turns });
        fakeDoc.turnCount = fakeDoc.turns.length;
      }
      if (update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          if (k.startsWith("turns.$.")) {
            const field = k.slice("turns.$.".length);
            const target = fakeDoc.turns.find((t) => t.turnId === filter["turns.turnId"]);
            if (target) target[field] = v;
          } else {
            fakeDoc[k] = v;
          }
        }
      }
      return fakeDoc;
    },
    async findOne() {
      return fakeDoc;
    },
  };

  const recorder = createCallTranscriptRecorder({
    callSessionId: String(callSessionId),
    scheduledAiCallId: String(scheduledAiCallId),
    senderId: String(senderId),
    recipientId: String(recipientId),
    capturePolicy: { recipientOptedIn: true, shareWithSender: false, capturedAt: new Date() },
    writeRetryCount: 2,
    retryDelayMs: 5,
    transcriptModel: recoveringModel,
    logger: {
      error: () => {},
    },
  });

  recorder.enqueueTurn({
    turnId: "usr_transient_1",
    speaker: "human",
    content: "ULTRA_PRIVATE_SPOKEN_PHRASE_SHOULD_NEVER_BE_LOGGED",
    deliveryStatus: "received",
  });
  const fin = await recorder.flushAndFinalize({ interrupted: false });
  assert.equal(fin.persistenceState, "complete");
  assert.equal(fin.persistedTurnCount, 1);
  assert.equal(fakeDoc.turns[0].turnId, "usr_transient_1");

  // 2. Permanent MongoDB outage: must mark partial, preserve safety, never log transcript content
  const permanentLogs = [];
  const deadModel = {
    async findOneAndUpdate() {
      const err = new Error("MongoServerSelectionError: replica set unreachable");
      err.name = "MongoServerSelectionError";
      throw err;
    },
    async findOne() {
      return null;
    },
  };

  const failingRecorder = createCallTranscriptRecorder({
    callSessionId: String(new mongoose.Types.ObjectId()),
    scheduledAiCallId: String(new mongoose.Types.ObjectId()),
    senderId: String(senderId),
    recipientId: String(recipientId),
    capturePolicy: { recipientOptedIn: true, shareWithSender: false, capturedAt: new Date() },
    writeRetryCount: 0,
    retryDelayMs: 0,
    maxQueueSize: 2,
    transcriptModel: deadModel,
    logger: {
      error: (msg) => permanentLogs.push(String(msg)),
    },
  });

  assert.equal(
    failingRecorder.enqueueTurn({
      turnId: "usr_secret_1",
      speaker: "human",
      content: "SECRET_TRANSCRIPT_TEXT_1",
      deliveryStatus: "received",
    }),
    true
  );
  // Drain failed, item remains in failedBuffer; filling past maxQueueSize triggers overflow & partial status
  await new Promise((r) => setTimeout(r, 20));
  failingRecorder.enqueueTurn({
    turnId: "ai_secret_2",
    speaker: "ai",
    content: "SECRET_TRANSCRIPT_TEXT_2",
    deliveryStatus: "playback_submitted",
    framesSent: 10,
    totalFrames: 10,
  });
  const overflowAccepted = failingRecorder.enqueueTurn({
    turnId: "usr_secret_3",
    speaker: "human",
    content: "SECRET_TRANSCRIPT_TEXT_3",
    deliveryStatus: "received",
  });
  assert.equal(overflowAccepted, false);

  const failedSummary = await failingRecorder.flushAndFinalize({ interrupted: true });
  assert.equal(failedSummary.persistenceState, "partial");
  assert.ok(failedSummary.droppedTurnCount >= 1);
  assert.ok(permanentLogs.length >= 1);
  for (const logLine of permanentLogs) {
    assert.equal(logLine.includes("SECRET_TRANSCRIPT_TEXT"), false);
  }

  // 3. Hung MongoDB flush must hit bounded finalizeTimeoutMs instead of stalling shutdown
  const hungModel = {
    findOneAndUpdate: () => new Promise(() => {}),
    findOne: () => new Promise(() => {}),
  };
  const hungRecorder = createCallTranscriptRecorder({
    callSessionId: String(new mongoose.Types.ObjectId()),
    senderId: String(senderId),
    recipientId: String(recipientId),
    capturePolicy: { recipientOptedIn: true, shareWithSender: false, capturedAt: new Date() },
    finalizeTimeoutMs: 40,
    transcriptModel: hungModel,
    logger: { error: () => {} },
  });
  hungRecorder.enqueueTurn({
    turnId: "usr_hung_1",
    speaker: "human",
    content: "Should time out fast",
    deliveryStatus: "received",
  });
  const hungRes = await hungRecorder.flushAndFinalize({ interrupted: true });
  assert.equal(hungRes.persistenceState, "partial");
  assert.equal(hungRes.errorCode, "TRANSCRIPT_FINALIZE_TIMEOUT");
});

test("H2 live MongoDB suite: consent, end-to-end capture, delivery states, auth, redaction, retention & deletion", async (t) => {
  if (!process.env.MONGODB_URI) {
    t.skip("MONGODB_URI not configured; skipping live MongoDB H2 transcript tests.");
    return;
  }

  await mongoose.connect(process.env.MONGODB_URI);
  await Promise.all([
    User.createIndexes(),
    CallSession.createIndexes(),
    ScheduledAiCall.createIndexes(),
    AiCallPreferences.createIndexes(),
    AiCallTranscript.createIndexes(),
  ]);

  const runId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const createdUserIds = [];
  const createdCallIds = [];
  const createdSchedIds = [];
  const createdTranscriptIds = [];

  const { server, baseUrl } = await listenServer(app);
  try {
    const [sponsor, recipient, bystander] = await User.create([
      {
        name: "Sponsor H2",
        email: `sp_h2_${runId}@example.com`,
        password: "hashed_password",
        tag: `sp2_${runId}`,
      },
      {
        name: "Recipient H2",
        email: `rc_h2_${runId}@example.com`,
        password: "hashed_password",
        tag: `rc2_${runId}`,
      },
      {
        name: "Bystander H2",
        email: `by_h2_${runId}@example.com`,
        password: "hashed_password",
        tag: `by2_${runId}`,
      },
    ]);
    createdUserIds.push(sponsor._id, recipient._id, bystander._id);

    const sponsorToken = createToken(sponsor._id);
    const recipientToken = createToken(recipient._id);
    const bystanderToken = createToken(bystander._id);
    const guestToken = createRoomToken({
      participantId: "guest_h2_1",
      roomId: new mongoose.Types.ObjectId(),
      name: "Guest",
    });

    // 1. Verify preferences default to false and accept explicit PATCH
    const initPrefs = await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
      token: recipientToken,
    });
    assert.equal(initPrefs.status, 200);
    assert.equal(initPrefs.data.preferences.recordSummary, false);
    assert.equal(initPrefs.data.preferences.recordTranscript, false);
    assert.equal(initPrefs.data.preferences.shareTranscriptWithSender, false);

    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
          method: "PATCH",
          token: recipientToken,
          body: { recordTranscript: "yes" },
        })
      ).status,
      400
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
          method: "PATCH",
          token: recipientToken,
          body: { shareTranscriptWithSender: "true" },
        })
      ).status,
      400
    );

    const enabledRecOnly = await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
      method: "PATCH",
      token: recipientToken,
      body: {
        aiCallsEnabled: true,
        recordSummary: true,
        recordTranscript: true,
        shareTranscriptWithSender: false,
      },
    });
    assert.equal(enabledRecOnly.status, 200);
    assert.equal(enabledRecOnly.data.preferences.recordSummary, true);
    assert.equal(enabledRecOnly.data.preferences.recordTranscript, true);
    assert.equal(enabledRecOnly.data.preferences.shareTranscriptWithSender, false);

    // 2. Real AiMediaExecutor run with recordTranscript=true, shareTranscriptWithSender=false, recordSummary=true
    const schedPrivateTx = await ScheduledAiCall.create({
      senderId: sponsor._id,
      recipientId: recipient._id,
      senderTagSnapshot: sponsor.tag,
      recipientTagSnapshot: recipient.tag,
      aiAgent: { agentKey: "callbuddy_ai", displayName: "CallBuddy AI", mode: "conversational", voiceId: "autumn" },
      category: "reminder",
      instructions: "PRIVATE_SENDER_INSTRUCTION_ASK_DEPLOY",
      scheduledAtUtc: new Date(Date.now() - 1000),
      timezone: "UTC",
      localDateTime: "2026-12-30 12:00",
      status: "initiating",
      leaseOwner: "h2_worker_1",
      leaseExpiresAt: new Date(Date.now() + 60000),
    });
    createdSchedIds.push(schedPrivateTx._id);

    const emittedToUser = [];
    const fakeIo = {
      to(room) {
        return {
          emit(event, payload) {
            emittedToUser.push({ room, event, payload });
          },
        };
      },
    };
    const { createAiMediaBridge } = require("../services/aiMediaBridge");
    const bridge = createAiMediaBridge();
    const fakePresence = {
      getUserPresence: () => ({ status: "online", connectionsCount: 1 }),
    };

    let llmCalls = 0;
    const fakeGroq = {
      chat: {
        completions: {
          create: async () => {
            llmCalls += 1;
            if (llmCalls === 1) {
              return {
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        reply: "Hello, this is CallBuddy AI calling on behalf of @sp2. Is deploy ready?",
                        shouldEndCall: false,
                        outcomeStatus: "acknowledged",
                      }),
                    },
                  },
                ],
              };
            }
            return {
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      reply: "Thanks, I will report that deploy is approved!",
                      shouldEndCall: true,
                      outcomeStatus: "acknowledged",
                      summary: "Recipient confirmed deploy is approved.",
                    }),
                  },
                },
              ],
            };
          },
        },
      },
    };

    const fakeSpeech = {
      isAvailable: () => true,
      transcribe: async () => "Yes, deploy is approved now.",
    };

    const fakePeer = createFakePeer();
    let activePeer = fakePeer;
    const { createAiConversationSession } = require("../services/aiConversationSession");
    const executor = createAiMediaExecutor({
      io: fakeIo,
      presenceRegistry: fakePresence,
      aiMediaBridge: bridge,
      groqClient: fakeGroq,
      speechProvider: fakeSpeech,
      textToSpeech: createAiTextToSpeech({ provider: "mock" }),
      createPeer: () => activePeer,
      createSession: (opts) =>
        createAiConversationSession({
          ...opts,
          audioOutputOptions: { frameIntervalMs: 4 },
        }),
      logger: { error: () => {} },
    });

    const startRes = await executor.initiateScheduledCall(schedPrivateTx, {
      workerId: "h2_worker_1",
      now: new Date(),
    });
    assert.equal(startRes.ok, true);
    const liveCallId = startRes.callSession.id;
    createdCallIds.push(new mongoose.Types.ObjectId(liveCallId));

    // Accept the call session cleanly
    await CallSession.findOneAndUpdate(
      { _id: liveCallId, status: "ringing" },
      { $set: { status: "accepted", acceptedAt: new Date() } }
    );
    bridge.notifyAccepted({ call: startRes.callSession });

    // Wait for opening offer, then simulate WebRTC peer connected + human speech utterance
    await new Promise((r) => setTimeout(r, 120));
    activePeer.emit("connected");

    // Change user's preferences MID-CALL to verify capturePolicy snapshot remains frozen!
    await AiCallPreferences.updateOne(
      { userId: recipient._id },
      { $set: { shareTranscriptWithSender: true, recordTranscript: false } }
    );

    // Wait for AI opening turn audio delivery to finish ("listening" state)
    const listenDeadline = Date.now() + 8000;
    while (Date.now() < listenDeadline) {
      if (
        emittedToUser.some(
          (evt) =>
            evt.event === "call:ai-state" &&
            evt.payload?.callId === liveCallId &&
            evt.payload?.detailState === "listening"
        )
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }

    // Simulate human speech WAV chunk via audioInput or wait -> easier: emit opusPacket / talk?
    // Since mock speechProvider doesn't need real opus decode if conversationSession listens to audioInput utterance,
    // wait: aiAudioInput decodes Opus! Instead wait or check if opening turn finished, then simulate hangup or push valid Opus?
    // Let's push real encoded Opus silence + tone via OpusEncoder OR let conversationSession receive real speech via engine?
    // Better: verify opusscript is available right in backend! Let's encode 20ms PCM bursts or test both!
    const OpusScript = require("opusscript");
    const enc = new OpusScript(48000, 1, OpusScript.Application.VOIP);
    const loudFrame = Buffer.alloc(960 * 2);
    for (let i = 0; i < 960; i += 1) {
      loudFrame.writeInt16LE(Math.round(Math.sin((i / 960) * Math.PI * 10) * 12000), i * 2);
    }
    const silentFrame = Buffer.alloc(960 * 2);
    for (let n = 0; n < 22; n += 1) {
      activePeer.emit("opusPacket", { payload: enc.encode(loudFrame, 960) });
    }
    for (let n = 0; n < 42; n += 1) {
      activePeer.emit("opusPacket", { payload: enc.encode(silentFrame, 960) });
    }

    // Wait until executor finalizes the call cleanly
    const deadline = Date.now() + 8000;
    let finalSched = null;
    while (Date.now() < deadline) {
      finalSched = await ScheduledAiCall.findById(schedPrivateTx._id).lean();
      if (finalSched.status === "completed") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(finalSched.status, "completed");
    // Summary compatibility: summary still recorded because recordSummary=true!
    assert.equal(finalSched.outcome.summary, "Recipient confirmed deploy is approved.");

    // Verify stored AiCallTranscript in MongoDB
    const storedTx = await AiCallTranscript.findOne({ callSessionId: liveCallId }).lean();
    assert.ok(storedTx);
    createdTranscriptIds.push(storedTx._id);
    // Capture policy MUST reflect call-start snapshot (recipientOptedIn=true, shareWithSender=false), NOT mid-call change!
    assert.equal(storedTx.capturePolicy.recipientOptedIn, true);
    assert.equal(storedTx.capturePolicy.shareWithSender, false);
    assert.equal(storedTx.persistenceState, "complete");
    assert.ok(storedTx.turnCount >= 2);
    assert.equal(storedTx.turns[0].speaker, "ai");
    assert.equal(storedTx.turns[0].deliveryStatus, "playback_submitted");
    assert.equal(storedTx.turns.some((x) => x.speaker === "human" && x.deliveryStatus === "received"), true);

    // 3. Test GET /api/ai-calls/:id/transcript Authorization + Cache-Control: no-store + Redaction + Query-bypass Resistance
    const unauthTx = await jsonRequest(baseUrl, `/api/ai-calls/${schedPrivateTx._id}/transcript`);
    assert.equal(unauthTx.status, 401);
    assert.equal(unauthTx.cacheControl, "no-store");
    assert.equal(
      (await jsonRequest(baseUrl, `/api/ai-calls/${schedPrivateTx._id}/transcript`, { token: guestToken })).status,
      401
    );
    // Invalid ID -> 400; dangerous query -> 400
    const badIdTx = await jsonRequest(baseUrl, "/api/ai-calls/not-an-id/transcript", { token: recipientToken });
    assert.equal(badIdTx.status, 400);
    assert.equal(badIdTx.cacheControl, "no-store");
    assert.equal(
      (
        await jsonRequest(baseUrl, `/api/ai-calls/${schedPrivateTx._id}/transcript?%24ne=1`, {
          token: sponsorToken,
        })
      ).status,
      400
    );

    // Bystander & Sponsor (shareWithSender=false) MUST receive uniform 404 (including with bypass query params!)
    const bystanderTx = await jsonRequest(baseUrl, `/api/ai-calls/${schedPrivateTx._id}/transcript`, {
      token: bystanderToken,
    });
    assert.equal(bystanderTx.status, 404);
    assert.equal(bystanderTx.cacheControl, "no-store");
    assert.equal(
      (
        await jsonRequest(
          baseUrl,
          `/api/ai-calls/${schedPrivateTx._id}/transcript?shareWithSender=true&viewerRole=recipient`,
          { token: sponsorToken }
        )
      ).status,
      404
    );
    // Missing ID -> identical 404
    assert.equal(
      (await jsonRequest(baseUrl, `/api/ai-calls/${new mongoose.Types.ObjectId()}/transcript`, { token: recipientToken })).status,
      404
    );

    // Recipient CAN read by ScheduledAiCall._id AND by CallSession._id; NO sender instructions leaked!
    const recipTxBySched = await jsonRequest(baseUrl, `/api/ai-calls/${schedPrivateTx._id}/transcript`, {
      token: recipientToken,
    });
    assert.equal(recipTxBySched.status, 200);
    assert.equal(recipTxBySched.cacheControl, "no-store");
    assert.equal(recipTxBySched.data.viewerRole, "recipient");
    assert.equal(recipTxBySched.data.transcript.capturePolicy.shareWithSender, false);
    assert.equal(recipTxBySched.data.transcript.persistenceState, "complete");
    assert.equal(
      JSON.stringify(recipTxBySched.data.transcript).includes("PRIVATE_SENDER_INSTRUCTION"),
      false
    );
    assert.equal(recipTxBySched.data.transcript.lastPersistErrorCode, undefined);

    const recipTxByCall = await jsonRequest(baseUrl, `/api/ai-calls/${liveCallId}/transcript`, {
      token: recipientToken,
    });
    assert.equal(recipTxByCall.status, 200);
    assert.equal(recipTxByCall.cacheControl, "no-store");
    assert.equal(recipTxByCall.data.transcript.callSessionId, liveCallId);

    // Sponsor CAN still see permitted summary via /api/ai-calls/:id (unrelated route cache behavior unchanged)
    const sponsorSummaryRes = await jsonRequest(baseUrl, `/api/ai-calls/${schedPrivateTx._id}`, {
      token: sponsorToken,
    });
    assert.equal(sponsorSummaryRes.status, 200);
    assert.equal(sponsorSummaryRes.cacheControl.includes("no-store"), false);
    assert.equal(sponsorSummaryRes.data.scheduledCall.outcome.summary, "Recipient confirmed deploy is approved.");

    // 4. Test recordTranscript=false (disabled) fails closed -> ZERO AiCallTranscript created even if summary enabled!
    await AiCallPreferences.updateOne(
      { userId: recipient._id },
      { $set: { recordTranscript: false, shareTranscriptWithSender: true, recordSummary: true } }
    );
    const schedNoTx = await ScheduledAiCall.create({
      senderId: sponsor._id,
      recipientId: recipient._id,
      senderTagSnapshot: sponsor.tag,
      recipientTagSnapshot: recipient.tag,
      aiAgent: { agentKey: "callbuddy_ai", displayName: "CallBuddy AI", mode: "scripted_reminder", voiceId: "autumn" },
      category: "reminder",
      instructions: "Reminder with no transcript",
      scheduledAtUtc: new Date(Date.now() - 1000),
      timezone: "UTC",
      localDateTime: "2026-12-30 12:10",
      status: "initiating",
      leaseOwner: "h2_worker_2",
      leaseExpiresAt: new Date(Date.now() + 60000),
    });
    createdSchedIds.push(schedNoTx._id);
    activePeer = createFakePeer();
    const callNoTxRes = await executor.initiateScheduledCall(schedNoTx, {
      workerId: "h2_worker_2",
      now: new Date(),
    });
    assert.equal(callNoTxRes.ok, true);
    const callNoTxId = callNoTxRes.callSession.id;
    createdCallIds.push(new mongoose.Types.ObjectId(callNoTxId));
    await CallSession.findOneAndUpdate(
      { _id: callNoTxId, status: "ringing" },
      { $set: { status: "accepted", acceptedAt: new Date() } }
    );
    bridge.notifyAccepted({ call: callNoTxRes.callSession });
    await new Promise((r) => setTimeout(r, 120));
    activePeer.emit("connected");
    await new Promise((r) => setTimeout(r, 250));
    await executor.shutdown();

    const absentTx = await AiCallTranscript.findOne({ callSessionId: callNoTxId }).lean();
    assert.equal(absentTx, null, "No transcript document may be created when recordTranscript=false");
    assert.equal(
      (await jsonRequest(baseUrl, `/api/ai-calls/${callNoTxId}/transcript`, { token: recipientToken })).status,
      404
    );

    // 5. Incremental idempotent DB writes, duplicate prevention, shared-transcript sponsor access, expiry & delete isolation
    const callSharedId = new mongoose.Types.ObjectId();
    const schedSharedId = new mongoose.Types.ObjectId();
    const callSharedSession = await CallSession.create({
      _id: callSharedId,
      callerType: "ai",
      callerId: null,
      calleeId: recipient._id,
      onBehalfOfUserId: sponsor._id,
      scheduledAiCallId: schedSharedId,
      status: "ended",
      callType: "audio",
      initiatedAt: new Date("2026-12-30T13:00:00.000Z"),
      acceptedAt: new Date("2026-12-30T13:00:02.000Z"),
      connectedAt: new Date("2026-12-30T13:00:04.000Z"),
      endedAt: new Date("2026-12-30T13:00:34.000Z"),
      durationSeconds: 30,
      expiresAt: new Date("2026-12-30T13:00:30.000Z"),
      endReason: "ai_completed",
    });
    createdCallIds.push(callSharedSession._id);
    const schedSharedDoc = await ScheduledAiCall.create({
      _id: schedSharedId,
      senderId: sponsor._id,
      recipientId: recipient._id,
      senderTagSnapshot: sponsor.tag,
      recipientTagSnapshot: recipient.tag,
      scheduledAtUtc: new Date("2026-12-30T13:00:00.000Z"),
      timezone: "UTC",
      localDateTime: "2026-12-30 13:00",
      instructions: "Shared check-in",
      status: "completed",
      callSessionId: callSharedId,
    });
    createdSchedIds.push(schedSharedDoc._id);

    const sharedRecorder = createCallTranscriptRecorder({
      callSessionId: String(callSharedId),
      scheduledAiCallId: String(schedSharedId),
      senderId: String(sponsor._id),
      recipientId: String(recipient._id),
      capturePolicy: { recipientOptedIn: true, shareWithSender: true, capturedAt: new Date() },
    });
    sharedRecorder.enqueueTurn({
      turnId: "ai_sh_1",
      speaker: "ai",
      content: "Hello Alex, this is CallBuddy AI.",
      deliveryStatus: "playback_submitted",
      framesSent: 40,
      totalFrames: 40,
    });
    // Duplicate same turnId must NOT duplicate in MongoDB
    sharedRecorder.enqueueTurn({
      turnId: "ai_sh_1",
      speaker: "ai",
      content: "Hello Alex, this is CallBuddy AI.",
      deliveryStatus: "played",
      framesSent: 40,
      totalFrames: 40,
    });
    sharedRecorder.enqueueTurn({
      turnId: "usr_sh_1",
      speaker: "human",
      content: "Hi! Everything looks good.",
      deliveryStatus: "received",
    });
    sharedRecorder.enqueueTurn({
      turnId: "ai_sh_int",
      speaker: "ai",
      content: "Let me also tell you",
      deliveryStatus: "playback_interrupted",
      framesSent: 8,
      totalFrames: 35,
    });
    sharedRecorder.enqueueTurn({
      turnId: "ai_sh_cancel",
      speaker: "ai",
      content: "Should never save",
      deliveryStatus: "cancelled_before_playback",
    });
    sharedRecorder.enqueueTurn({
      turnId: "ai_sh_fail_partial",
      speaker: "ai",
      content: "Audio dropped mid way",
      deliveryStatus: "failed",
      framesSent: 5,
      totalFrames: 30,
    });
    sharedRecorder.enqueueTurn({
      turnId: "ai_sh_fail_zero",
      speaker: "ai",
      content: "Audio never started",
      deliveryStatus: "failed",
      framesSent: 0,
      totalFrames: 30,
    });

    const finShared = await sharedRecorder.flushAndFinalize({ interrupted: false });
    assert.equal(finShared.persistenceState, "complete");
    assert.equal(finShared.persistedTurnCount, 4);

    // Unique callSessionId & monotonic hydration guard: re-entering Mongoose doc with a LOWER-RANK
    // "playback_interrupted" (5 frames) for ai_sh_1 must NOT downgrade "played" (40 frames),
    // and appending a brand-new turn must allocate seq=4 (no seq collision).
    const secondRecorder = createCallTranscriptRecorder({
      callSessionId: String(callSharedId),
      scheduledAiCallId: String(schedSharedId),
      senderId: String(sponsor._id),
      recipientId: String(recipient._id),
      capturePolicy: { recipientOptedIn: true, shareWithSender: true, capturedAt: new Date() },
    });
    secondRecorder.enqueueTurn({
      turnId: "ai_sh_1",
      speaker: "ai",
      content: "Hello Alex, this is CallBuddy AI.",
      deliveryStatus: "playback_interrupted",
      framesSent: 5,
      totalFrames: 40,
    });
    secondRecorder.enqueueTurn({
      turnId: "usr_sh_post_resume",
      speaker: "human",
      content: "Thanks for the follow-up.",
      deliveryStatus: "received",
    });
    await secondRecorder.flushAndFinalize();
    assert.equal(await AiCallTranscript.countDocuments({ callSessionId: callSharedId }), 1);

    const sharedDoc = await AiCallTranscript.findOne({ callSessionId: callSharedId }).lean();
    createdTranscriptIds.push(sharedDoc._id);
    assert.equal(sharedDoc.turns.length, 5);
    assert.equal(sharedDoc.turns[0].deliveryStatus, "played");
    assert.equal(sharedDoc.turns[0].framesSent, 40);
    assert.equal(sharedDoc.turns[1].deliveryStatus, "received");
    assert.equal(sharedDoc.turns[2].deliveryStatus, "playback_interrupted");
    assert.equal(sharedDoc.turns[3].deliveryStatus, "failed");
    assert.equal(sharedDoc.turns[3].framesSent, 5);
    assert.equal(sharedDoc.turns[4].turnId, "usr_sh_post_resume");
    assert.equal(sharedDoc.turns[4].seq, 4);

    // Sponsor CAN read shared transcript
    const sponsorSharedRes = await jsonRequest(baseUrl, `/api/ai-calls/${schedSharedId}/transcript`, {
      token: sponsorToken,
    });
    assert.equal(sponsorSharedRes.status, 200);
    assert.equal(sponsorSharedRes.data.viewerRole, "sponsor");
    assert.equal(sponsorSharedRes.data.transcript.turnCount, 5);

    // Corrupted recipientOptedIn: false doc in DB must STILL fail closed on retrieval via BOTH callSessionId and scheduledAiCallId!
    const badConsentDocId = new mongoose.Types.ObjectId();
    const badConsentCallId = new mongoose.Types.ObjectId();
    const badConsentSchedId = new mongoose.Types.ObjectId();
    await AiCallTranscript.collection.insertOne({
      _id: badConsentDocId,
      callSessionId: badConsentCallId,
      scheduledAiCallId: badConsentSchedId,
      senderId: sponsor._id,
      recipientId: recipient._id,
      capturePolicy: { recipientOptedIn: false, shareWithSender: true, capturedAt: new Date() },
      turns: [{ turnId: "x", seq: 0, speaker: "ai", content: "leak", deliveryStatus: "played", framesSent: 1, totalFrames: 1, timestamp: new Date() }],
      turnCount: 1,
      expiresAt: new Date(Date.now() + 86400000),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    createdTranscriptIds.push(badConsentDocId);
    for (const [lookupId, actorId] of [
      [badConsentCallId, recipient._id],
      [badConsentSchedId, recipient._id],
      [badConsentCallId, sponsor._id],
    ]) {
      const badConsentCheck = await getAuthorizedAiCallTranscript({
        id: String(lookupId),
        userId: String(actorId),
      });
      assert.equal(badConsentCheck.ok, false);
      assert.equal(badConsentCheck.statusCode, 404);
    }

    // Missing or invalid expiresAt in DB must ALSO fail closed (404)
    const missingExpDocId = new mongoose.Types.ObjectId();
    const missingExpCallId = new mongoose.Types.ObjectId();
    await AiCallTranscript.collection.insertOne({
      _id: missingExpDocId,
      callSessionId: missingExpCallId,
      scheduledAiCallId: null,
      senderId: sponsor._id,
      recipientId: recipient._id,
      capturePolicy: { recipientOptedIn: true, shareWithSender: false, capturedAt: new Date() },
      turns: [{ turnId: "mx", seq: 0, speaker: "ai", content: "missing expiry", deliveryStatus: "played", framesSent: 1, totalFrames: 1, timestamp: new Date() }],
      turnCount: 1,
      expiresAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    createdTranscriptIds.push(missingExpDocId);
    const missingExpCheck = await getAuthorizedAiCallTranscript({
      id: String(missingExpCallId),
      userId: String(recipient._id),
    });
    assert.equal(missingExpCheck.ok, false);
    assert.equal(missingExpCheck.statusCode, 404);

    // Expired transcript (expiresAt <= now) returns 404 deterministically
    const expiredCheck = await getAuthorizedAiCallTranscript({
      id: String(callSharedId),
      userId: String(recipient._id),
      now: new Date(sharedDoc.expiresAt.getTime() + 1000),
    });
    assert.equal(expiredCheck.ok, false);
    assert.equal(expiredCheck.statusCode, 404);

    // 6. Deletion: Sponsor & Bystander CANNOT delete (404); Recipient CAN delete cleanly without touching CallSession or ScheduledAiCall!
    assert.equal(
      (
        await jsonRequest(baseUrl, `/api/ai-calls/${schedSharedId}/transcript`, {
          method: "DELETE",
          token: sponsorToken,
        })
      ).status,
      404
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, `/api/ai-calls/${schedSharedId}/transcript`, {
          method: "DELETE",
          token: bystanderToken,
        })
      ).status,
      404
    );
    const delRes = await jsonRequest(baseUrl, `/api/ai-calls/${schedSharedId}/transcript`, {
      method: "DELETE",
      token: recipientToken,
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.data.deleted, true);

    // Deleted transcript cannot be retrieved by recipient OR sponsor
    assert.equal(
      (await jsonRequest(baseUrl, `/api/ai-calls/${schedSharedId}/transcript`, { token: recipientToken })).status,
      404
    );
    assert.equal(
      (await jsonRequest(baseUrl, `/api/ai-calls/${schedSharedId}/transcript`, { token: sponsorToken })).status,
      404
    );

    // CallSession & ScheduledAiCall MUST remain completely intact!
    assert.ok(await CallSession.findById(callSharedId).lean());
    assert.ok(await ScheduledAiCall.findById(schedSharedId).lean());

    // Orphaned transcript record (no CallSession or ScheduledAiCall backing it) can still be read & deleted by recipient
    const orphanCallId = new mongoose.Types.ObjectId();
    const orphanDoc = await AiCallTranscript.create({
      callSessionId: orphanCallId,
      scheduledAiCallId: null,
      senderId: sponsor._id,
      recipientId: recipient._id,
      capturePolicy: { recipientOptedIn: true, shareWithSender: false, capturedAt: new Date() },
      turns: [
        {
          turnId: "orp_1",
          seq: 0,
          speaker: "ai",
          content: "Orphaned turn",
          deliveryStatus: "playback_submitted",
          framesSent: 10,
          totalFrames: 10,
          timestamp: new Date(),
        },
      ],
      turnCount: 1,
      persistenceState: "partial",
      expiresAt: computeTranscriptExpiresAt(new Date(), 30),
    });
    createdTranscriptIds.push(orphanDoc._id);

    const orphanRead = await getAuthorizedAiCallTranscript({
      id: String(orphanCallId),
      userId: String(recipient._id),
    });
    assert.equal(orphanRead.ok, true);
    assert.equal(orphanRead.transcript.persistenceState, "partial");

    const orphanDel = await deleteAuthorizedAiCallTranscript({
      id: String(orphanCallId),
      userId: String(recipient._id),
    });
    assert.equal(orphanDel.ok, true);
    assert.equal(
      (await getAuthorizedAiCallTranscript({ id: String(orphanCallId), userId: String(recipient._id) })).statusCode,
      404
    );

    // Bounded storage check: MAX_TRANSCRIPT_TOTAL_CHARS and MAX_TRANSCRIPT_TURNS caps
    assert.equal(MAX_TRANSCRIPT_TURNS, 200);
    assert.equal(MAX_TRANSCRIPT_TOTAL_CHARS, 200_000);
    const boundedCharsCallId = new mongoose.Types.ObjectId();
    const boundedRecorder = createCallTranscriptRecorder({
      callSessionId: String(boundedCharsCallId),
      senderId: String(sponsor._id),
      recipientId: String(recipient._id),
      maxQueueSize: 120,
      capturePolicy: { recipientOptedIn: true, shareWithSender: false, capturedAt: new Date() },
    });
    // Push 102 x 2000-char turns -> hits MAX_TRANSCRIPT_TOTAL_CHARS (200,000 chars) and sets truncated=true cleanly
    const maxChunkText = "a".repeat(2000);
    for (let i = 0; i < 102; i += 1) {
      boundedRecorder.enqueueTurn({
        turnId: `bnd_${i}`,
        speaker: "human",
        content: maxChunkText,
        deliveryStatus: "received",
      });
    }
    const finBounded = await boundedRecorder.flushAndFinalize();
    assert.equal(finBounded.truncated, true);
    assert.equal(finBounded.persistedTurnCount, 100);
    const boundedDoc = await AiCallTranscript.findOne({ callSessionId: boundedCharsCallId }).lean();
    assert.ok(boundedDoc);
    assert.equal(boundedDoc.truncated, true);
    assert.equal(boundedDoc.turns.length, 100);
    createdTranscriptIds.push(boundedDoc._id);

    const boundedTurnsCallId = new mongoose.Types.ObjectId();
    const turnCapRecorder = createCallTranscriptRecorder({
      callSessionId: String(boundedTurnsCallId),
      senderId: String(sponsor._id),
      recipientId: String(recipient._id),
      maxQueueSize: 220,
      capturePolicy: { recipientOptedIn: true, shareWithSender: false, capturedAt: new Date() },
    });
    for (let i = 0; i < MAX_TRANSCRIPT_TURNS + 2; i += 1) {
      turnCapRecorder.enqueueTurn({
        turnId: `tcap_${i}`,
        speaker: "human",
        content: "ok",
        deliveryStatus: "received",
      });
    }
    const finTurnCap = await turnCapRecorder.flushAndFinalize();
    assert.equal(finTurnCap.truncated, true);
    assert.equal(finTurnCap.persistedTurnCount, MAX_TRANSCRIPT_TURNS);
    const turnCapDoc = await AiCallTranscript.findOne({ callSessionId: boundedTurnsCallId }).lean();
    assert.ok(turnCapDoc);
    assert.equal(turnCapDoc.truncated, true);
    assert.equal(turnCapDoc.turns.length, MAX_TRANSCRIPT_TURNS);
    createdTranscriptIds.push(turnCapDoc._id);

    // Resuming after queue overflow (truncated: true, partial, below storage caps) MUST preserve truncated=true & partial
    const resumedOverflowCallId = new mongoose.Types.ObjectId();
    const overflowSeedDoc = await AiCallTranscript.create({
      callSessionId: resumedOverflowCallId,
      scheduledAiCallId: null,
      senderId: sponsor._id,
      recipientId: recipient._id,
      capturePolicy: { recipientOptedIn: true, shareWithSender: false, capturedAt: new Date() },
      turns: [
        {
          turnId: "ovf_0",
          seq: 0,
          speaker: "ai",
          content: "Initial short turn before queue overflow",
          deliveryStatus: "playback_submitted",
          framesSent: 5,
          totalFrames: 5,
          timestamp: new Date(),
        },
      ],
      turnCount: 1,
      truncated: true,
      persistenceState: "partial",
      lastPersistErrorCode: "TRANSCRIPT_QUEUE_OVERFLOW",
      expiresAt: computeTranscriptExpiresAt(new Date(), 30),
    });
    createdTranscriptIds.push(overflowSeedDoc._id);

    const resumedOverflowRecorder = createCallTranscriptRecorder({
      callSessionId: String(resumedOverflowCallId),
      senderId: String(sponsor._id),
      recipientId: String(recipient._id),
      capturePolicy: { recipientOptedIn: true, shareWithSender: false, capturedAt: new Date() },
    });
    resumedOverflowRecorder.enqueueTurn({
      turnId: "ovf_1",
      speaker: "human",
      content: "Follow up after resume",
      deliveryStatus: "received",
    });
    const finResumedOvf = await resumedOverflowRecorder.flushAndFinalize();
    assert.equal(finResumedOvf.truncated, true);
    assert.equal(finResumedOvf.persistenceState, "partial");
    assert.equal(resumedOverflowRecorder.getStatus().truncated, true);
    const refreshedOvfDoc = await AiCallTranscript.findById(overflowSeedDoc._id).lean();
    assert.equal(refreshedOvfDoc.truncated, true);
    assert.equal(refreshedOvfDoc.persistenceState, "partial");
    assert.equal(refreshedOvfDoc.lastPersistErrorCode, "TRANSCRIPT_QUEUE_OVERFLOW");
    assert.equal(refreshedOvfDoc.turns.length, 2);

    // Startup error path right after accept terminates cleanly when createPeer throws
    await AiCallPreferences.updateOne(
      { userId: recipient._id },
      { $set: { recordTranscript: true, shareTranscriptWithSender: false } }
    );
    const schedStartupFail = await ScheduledAiCall.create({
      senderId: sponsor._id,
      recipientId: recipient._id,
      senderTagSnapshot: sponsor.tag,
      recipientTagSnapshot: recipient.tag,
      scheduledAtUtc: new Date(Date.now() - 1000),
      timezone: "UTC",
      localDateTime: "2026-12-30 14:00",
      instructions: "Startup error path test",
      status: "initiating",
      leaseOwner: "h2_worker_startup_fail",
      leaseExpiresAt: new Date(Date.now() + 60000),
    });
    createdSchedIds.push(schedStartupFail._id);
    const startupFailExecutor = createAiMediaExecutor({
      io: fakeIo,
      presenceRegistry: fakePresence,
      aiMediaBridge: bridge,
      groqClient: fakeGroq,
      speechProvider: fakeSpeech,
      textToSpeech: createAiTextToSpeech({ provider: "mock" }),
      createPeer: () => {
        throw new Error("Simulated createPeer startup error");
      },
      logger: { error: () => {} },
    });
    const startFailRes = await startupFailExecutor.initiateScheduledCall(schedStartupFail, {
      workerId: "h2_worker_startup_fail",
      now: new Date(),
    });
    assert.equal(startFailRes.ok, true);
    createdCallIds.push(new mongoose.Types.ObjectId(startFailRes.callSession.id));
    await CallSession.findOneAndUpdate(
      { _id: startFailRes.callSession.id, status: "ringing" },
      { $set: { status: "accepted", acceptedAt: new Date() } }
    );
    bridge.notifyAccepted({ call: startFailRes.callSession });
    const failDeadline = Date.now() + 4000;
    let failedSched = null;
    while (Date.now() < failDeadline) {
      failedSched = await ScheduledAiCall.findById(schedStartupFail._id).lean();
      if (failedSched.status === "failed") break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(failedSched.status, "failed");
    assert.equal(failedSched.failureCode, "AI_MEDIA_STARTUP_ERROR");
    const startupFailTx = await AiCallTranscript.findOne({ callSessionId: startFailRes.callSession.id }).lean();
    assert.ok(startupFailTx);
    assert.equal(startupFailTx.persistenceState, "complete");
    createdTranscriptIds.push(startupFailTx._id);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (createdTranscriptIds.length) {
      await AiCallTranscript.deleteMany({ _id: { $in: createdTranscriptIds } });
    }
    if (createdCallIds.length) {
      await CallSession.deleteMany({ _id: { $in: createdCallIds } });
    }
    if (createdSchedIds.length) {
      await ScheduledAiCall.deleteMany({ _id: { $in: createdSchedIds } });
    }
    if (createdUserIds.length) {
      await AiCallPreferences.deleteMany({ userId: { $in: createdUserIds } });
      await User.deleteMany({ _id: { $in: createdUserIds } });
    }
    await mongoose.disconnect();
  }
});

function stubModelMethods(target, replacements) {
  const originals = {};
  for (const [key, fn] of Object.entries(replacements)) {
    originals[key] = target[key];
    target[key] = fn;
  }
  return () => {
    for (const [key, fn] of Object.entries(originals)) {
      target[key] = fn;
    }
  };
}

test("aiMediaExecutor runState.cleanup flushes pending transcript before peer closure & call termination, and bounds hung DB flush", async () => {
  const { createAiMediaBridge } = require("../services/aiMediaBridge");
  const { createAiConversationSession } = require("../services/aiConversationSession");

  async function runCleanupScenario({ hangTranscriptFlush = false }) {
    const events = [];
    const senderId = new mongoose.Types.ObjectId();
    const recipientId = new mongoose.Types.ObjectId();
    const schedId = new mongoose.Types.ObjectId();

    const schedStore = new Map([
      [
        String(schedId),
        {
          _id: schedId,
          senderId,
          recipientId,
          senderTagSnapshot: "rishi_h2",
          recipientTagSnapshot: "alex_h2",
          status: "initiating",
          leaseOwner: "h2_cleanup_worker",
          leaseExpiresAt: new Date(Date.now() + 60_000),
          attemptCount: 1,
          maxAttempts: 3,
          category: "reminder",
          timezone: "UTC",
          localDateTime: "2026-12-30 15:00",
          instructions: "Confirm release checklist status.",
          aiAgent: {
            agentKey: "callbuddy_ai",
            displayName: "CallBuddy AI",
            mode: "conversational",
            voiceId: "autumn",
          },
        },
      ],
    ]);
    const callStore = new Map();
    const transcriptStore = new Map();

    const usersMap = new Map([
      [String(senderId), { _id: senderId, tag: "rishi_h2", name: "Rishi H2" }],
      [String(recipientId), { _id: recipientId, tag: "alex_h2", name: "Alex H2" }],
    ]);
    const restoreUser = stubModelMethods(User, {
      findById(id) {
        return {
          select() {
            return {
              async lean() {
                return usersMap.get(String(id)) || null;
              },
            };
          },
        };
      },
    });
    const restorePrefs = stubModelMethods(AiCallPreferences, {
      findOne() {
        return {
          async lean() {
            return {
              userId: recipientId,
              aiCallsEnabled: true,
              optInConfirmedAt: new Date(),
              permissionMode: "anyone",
              recordSummary: false,
              recordTranscript: true,
              shareTranscriptWithSender: false,
            };
          },
        };
      },
    });
    const restoreSched = stubModelMethods(ScheduledAiCall, {
      async findOneAndUpdate(filter, update) {
        const doc = schedStore.get(String(filter._id));
        if (!doc) return null;
        if (filter.status && doc.status !== filter.status) return null;
        if (update.$set) Object.assign(doc, update.$set);
        return doc;
      },
    });
    const restoreCallSession = stubModelMethods(CallSession, {
      async create(payload) {
        const doc = {
          _id: new mongoose.Types.ObjectId(),
          ...payload,
          endedAt: null,
          endedBy: null,
          endReason: "",
        };
        callStore.set(String(doc._id), doc);
        return doc;
      },
      async findById(id) {
        return callStore.get(String(id)) || null;
      },
      async findOne() {
        return null;
      },
      async find() {
        return [];
      },
      async findOneAndUpdate(filter, update) {
        const doc = callStore.get(String(filter._id));
        if (!doc) return null;
        if (filter.callerType && doc.callerType !== filter.callerType) return null;
        if (Array.isArray(filter.status?.$in) && !filter.status.$in.includes(doc.status)) return null;
        if (typeof filter.status === "string" && doc.status !== filter.status) return null;
        if (update.$set) Object.assign(doc, update.$set);
        if (update.$set?.status === "ended") {
          events.push("call_terminate");
        }
        return doc;
      },
    });
    const restoreTranscript = stubModelMethods(AiCallTranscript, {
      async findOneAndUpdate(filter, update) {
        const callKey = String(filter.callSessionId);
        let doc = transcriptStore.get(callKey) || null;
        if (!doc && update.$setOnInsert) {
          doc = {
            _id: new mongoose.Types.ObjectId(),
            ...update.$setOnInsert,
            turns: [],
            turnCount: 0,
          };
          transcriptStore.set(callKey, doc);
          return doc;
        }
        if (!doc) return null;

        if (hangTranscriptFlush && (update.$push || update.$set?.persistenceState)) {
          events.push("transcript_flush_hung");
          return new Promise(() => {});
        }

        if (update.$push?.turns) {
          if (doc.turns.some((t) => t.turnId === update.$push.turns.turnId)) return null;
          doc.turns.push({ ...update.$push.turns });
          doc.turnCount = doc.turns.length;
        }
        if (update.$set) {
          if (update.$set.persistenceState === "complete" || update.$set.persistenceState === "partial") {
            events.push(`transcript_finalize:${update.$set.persistenceState}`);
          }
          for (const [k, v] of Object.entries(update.$set)) {
            if (!k.startsWith("turns.$.")) {
              doc[k] = v;
            }
          }
        }
        return doc;
      },
      findOne(filter) {
        const doc = transcriptStore.get(String(filter.callSessionId)) || null;
        return {
          async lean() {
            return doc;
          },
        };
      },
    });

    const bridge = createAiMediaBridge();
    const emittedCalls = [];
    const fakeIo = {
      to(room) {
        return {
          emit(event, payload) {
            emittedCalls.push({ room, event, payload });
            if (event === "call:ended") {
              events.push("emit_call_ended");
            }
          },
        };
      },
    };
    const fakePresence = {
      getUserPresence: () => ({ status: "online", connectionsCount: 1 }),
    };

    let activePeer = null;
    const executor = createAiMediaExecutor({
      io: fakeIo,
      presenceRegistry: fakePresence,
      aiMediaBridge: bridge,
      speechProvider: { isAvailable: () => true, transcribe: async () => "All set." },
      groqClient: {
        chat: {
          completions: {
            create: async () => ({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      reply: "Hello Alex, this is CallBuddy AI calling on behalf of Rishi to confirm the release checklist.",
                      shouldEndCall: false,
                      outcomeStatus: "acknowledged",
                    }),
                  },
                },
              ],
            }),
          },
        },
      },
      textToSpeech: createAiTextToSpeech({ provider: "mock" }),
      transcriptFinalizeTimeoutMs: hangTranscriptFlush ? 60 : undefined,
      createPeer: () => {
        const inner = createFakePeer();
        const origClose = inner.close.bind(inner);
        inner.close = async () => {
          events.push("peer_close");
          return origClose();
        };
        activePeer = inner;
        return inner;
      },
      createSession: (opts) =>
        createAiConversationSession({
          ...opts,
          audioOutputOptions: { frameIntervalMs: 30 },
        }),
      logger: { error: () => {} },
    });

    try {
      const startRes = await executor.initiateScheduledCall(schedStore.get(String(schedId)), {
        workerId: "h2_cleanup_worker",
        now: new Date(),
      });
      assert.equal(startRes.ok, true);
      const callId = startRes.callSession.id;

      // Accept and bridge call so createPeer(), transcriptRecorder, and conversationSession activate
      await CallSession.findOneAndUpdate(
        { _id: callId, status: "ringing" },
        { $set: { status: "accepted", acceptedAt: new Date() } }
      );
      bridge.notifyAccepted({ call: startRes.callSession });

      for (let i = 0; i < 60 && !activePeer; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(activePeer, "createPeer() must have created an active peer");
      activePeer.emit("connected");

      // Wait until AI audio frames start transmitting so an active speaking turn will interrupt on cleanup
      for (let i = 0; i < 60 && activePeer.sentFrames.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(activePeer.sentFrames.length > 0, "Media peer should be actively transmitting before cleanup");

      const t0 = Date.now();
      await executor.shutdown(); // Triggers runState.cleanup("server_shutdown")
      const elapsedMs = Date.now() - t0;

      return {
        events,
        elapsedMs,
        schedDoc: schedStore.get(String(schedId)),
        callDoc: callStore.get(callId),
        txDoc: transcriptStore.get(callId),
        emittedCalls,
        activeCount: executor.activeCount(),
      };
    } finally {
      restoreUser();
      restorePrefs();
      restoreSched();
      restoreCallSession();
      restoreTranscript();
    }
  }

  // Sub-scenario 1: Normal active runState.cleanup flushes BEFORE mediaPeer.close and BEFORE call termination
  const normal = await runCleanupScenario({ hangTranscriptFlush: false });
  assert.equal(normal.activeCount, 0);
  assert.equal(normal.callDoc.status, "ended");
  assert.equal(normal.callDoc.endReason, "server_shutdown");
  assert.equal(normal.schedDoc.status, "failed");
  assert.equal(normal.schedDoc.failureCode, "SERVER_SHUTDOWN");
  assert.equal(normal.txDoc.persistenceState, "complete");
  assert.ok(normal.txDoc.turns.length >= 1);

  const idxFlush = normal.events.indexOf("transcript_finalize:complete");
  const idxPeerClose = normal.events.indexOf("peer_close");
  const idxTerminate = normal.events.indexOf("call_terminate");
  const idxEmitEnded = normal.events.indexOf("emit_call_ended");
  assert.ok(idxFlush !== -1, `Expected transcript_finalize event in ${JSON.stringify(normal.events)}`);
  assert.ok(idxPeerClose > idxFlush, `Expected peer_close after transcript_finalize: ${JSON.stringify(normal.events)}`);
  assert.ok(idxTerminate > idxPeerClose, `Expected call_terminate after peer_close: ${JSON.stringify(normal.events)}`);
  assert.ok(idxEmitEnded > idxTerminate, `Expected emit_call_ended after call_terminate: ${JSON.stringify(normal.events)}`);

  // Sub-scenario 2: Hung DB during runState.cleanup respects bounded finalizeTimeoutMs & still terminates cleanly
  const hung = await runCleanupScenario({ hangTranscriptFlush: true });
  assert.equal(hung.activeCount, 0);
  assert.ok(hung.elapsedMs < 1500, `Cleanup must bound hung DB flush (took ${hung.elapsedMs}ms)`);
  assert.equal(hung.callDoc.status, "ended");
  assert.equal(hung.callDoc.endReason, "server_shutdown");
  assert.equal(hung.schedDoc.status, "failed");
  assert.equal(hung.schedDoc.failureCode, "SERVER_SHUTDOWN");
  assert.equal(hung.emittedCalls.some((e) => e.event === "call:ended"), true);
  assert.equal(hung.events.includes("transcript_flush_hung"), true);
  assert.notEqual(hung.txDoc.persistenceState, "complete", "Hung transcript flush must never mark complete");
  assert.equal(hung.txDoc.persistenceState, "active");
});
