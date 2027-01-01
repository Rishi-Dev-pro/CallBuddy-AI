process.env.JWT_SECRET =
  process.env.JWT_SECRET || "test_jwt_secret_for_ai_media_executor_32!";

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const OpusScript = require("opusscript");

const User = require("../models/User");
const CallSession = require("../models/CallSession");
const ScheduledAiCall = require("../models/ScheduledAiCall");
const AiCallPreferences = require("../models/AiCallPreferences");
const { createAiMediaPeer: createPeer } = require("../services/aiMediaPeer");

// Empty iceServers alone still enables Werift's public fallback STUN.
function createAiMediaPeer(options) {
  if (!options) return createPeer();
  return createPeer({
    ...options,
    peerConnectionOptions: {
      iceUseDefaultStunServer: false,
      iceInterfaceAddresses: { udp4: "127.0.0.1" },
      iceUseIpv6: false,
    },
  });
}
const { createAiTextToSpeech } = require("../services/aiTextToSpeech");
const { createAiMediaExecutor } = require("../services/aiMediaExecutor");
const { processScheduledAiCall } = require("../services/aiCallWorker");
const {
  acceptCallInvitation,
  rejectCallInvitation,
} = require("../services/callSessions");
const {
  io,
  presenceRegistry,
  aiMediaBridge,
  handleScheduledAiCallCancelled,
} = require("../server");
const { sanitizeFailureReason } = require("../services/aiMediaExecutor");

function stubMethods(target, overrides) {
  const originals = {};
  for (const [key, fn] of Object.entries(overrides)) {
    originals[key] = target[key];
    target[key] = fn;
  }
  return () => {
    for (const [key, fn] of Object.entries(originals)) {
      target[key] = fn;
    }
  };
}

function makeSineInt16(samples, sampleRate, freqHz, amplitude = 9500) {
  const out = new Int16Array(samples);
  for (let i = 0; i < samples; i += 1) {
    out[i] = Math.round(amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate));
  }
  return out;
}

function createInMemoryStore({ usersMap, prefsMap }) {
  const scheduledDocs = new Map();
  const callSessionDocs = new Map();

  function matchDoc(doc, filter) {
    if (!filter) return true;
    for (const [k, v] of Object.entries(filter)) {
      if (k === "$and") {
        if (!v.every((clause) => matchDoc(doc, clause))) return false;
      } else if (k === "$or") {
        if (!v.some((clause) => matchDoc(doc, clause))) return false;
      } else if (k === "$ne") {
        continue;
      } else if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof mongoose.Types.ObjectId) && !(v instanceof Date)) {
        if (v.$ne !== undefined && String(doc[k]) === String(v.$ne)) return false;
        if (Array.isArray(v.$in) && !v.$in.includes(doc[k])) return false;
        if (v.$gt && !(doc[k] > v.$gt)) return false;
        if (v.$gte && !(doc[k] >= v.$gte)) return false;
        if (v.$lt && !(doc[k] < v.$lt)) return false;
        if (v.$lte && !(doc[k] <= v.$lte)) return false;
      } else if (v === null) {
        if (doc[k] !== null && doc[k] !== undefined) return false;
      } else if (String(doc[k] ?? "") !== String(v)) {
        return false;
      }
    }
    return true;
  }

  const restoreUser = stubMethods(User, {
    find(filter) {
      const ids = (filter?._id?.$in || []).map(String);
      const list = ids.map((id) => usersMap.get(id)).filter(Boolean);
      return {
        select() {
          return {
            async lean() {
              return list;
            },
          };
        },
      };
    },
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

  const restorePrefs = stubMethods(AiCallPreferences, {
    findOne(filter) {
      return {
        async lean() {
          return prefsMap.get(String(filter.userId)) || null;
        },
      };
    },
  });

  const restoreSched = stubMethods(ScheduledAiCall, {
    async findById(id) {
      return scheduledDocs.get(String(id)) || null;
    },
    async countDocuments(filter) {
      let count = 0;
      for (const doc of scheduledDocs.values()) {
        if (matchDoc(doc, filter)) count += 1;
      }
      return count;
    },
    async findOneAndUpdate(filter, update) {
      for (const doc of scheduledDocs.values()) {
        if (matchDoc(doc, filter)) {
          if (update.$set) {
            for (const [k, v] of Object.entries(update.$set)) {
              doc[k] = v;
            }
          }
          return doc;
        }
      }
      return null;
    },
  });

  const restoreCallSession = stubMethods(CallSession, {
    async create(payload) {
      const doc = {
        _id: new mongoose.Types.ObjectId(),
        ...payload,
        endedAt: null,
        endedBy: null,
        endReason: "",
      };
      callSessionDocs.set(String(doc._id), doc);
      return doc;
    },
    async findById(id) {
      return callSessionDocs.get(String(id)) || null;
    },
    async findOne(filter) {
      for (const doc of callSessionDocs.values()) {
        if (matchDoc(doc, filter)) return doc;
      }
      return null;
    },
    async find(filter) {
      const out = [];
      for (const doc of callSessionDocs.values()) {
        if (matchDoc(doc, filter)) out.push(doc);
      }
      return out;
    },
    async findOneAndUpdate(filter, update) {
      for (const doc of callSessionDocs.values()) {
        if (matchDoc(doc, filter)) {
          if (update.$set) {
            Object.assign(doc, update.$set);
          }
          return doc;
        }
      }
      return null;
    },
  });

  return {
    scheduledDocs,
    callSessionDocs,
    restore() {
      restoreCallSession();
      restoreSched();
      restorePrefs();
      restoreUser();
    },
  };
}

test(
  "aiMediaExecutor executes a live WebRTC AI scheduled call through werift audio & records truthful outcome",
  { timeout: 15000 },
  async () => {
    const senderId = new mongoose.Types.ObjectId();
    const recipientId = new mongoose.Types.ObjectId();
    const schedId = new mongoose.Types.ObjectId();
    const now = new Date();

    const usersMap = new Map([
      [String(senderId), { _id: senderId, tag: "rishi", name: "Rishi" }],
      [String(recipientId), { _id: recipientId, tag: "alex", name: "Alex" }],
    ]);
    const prefsMap = new Map([
      [
        String(recipientId),
        {
          userId: recipientId,
          aiCallsEnabled: true, optInConfirmedAt: new Date(),
          permissionMode: "anyone",
          allowedCategories: ["reminder", "check_in", "custom"],
          maxCallsPerDay: 10,
          recordSummary: true,
        },
      ],
    ]);

    const store = createInMemoryStore({ usersMap, prefsMap });
    const emittedEvents = [];
    const restoreIo = stubMethods(io, {
      to(room) {
        return {
          emit(event, payload) {
            emittedEvents.push({ room, event, payload });
          },
        };
      },
    });

    store.scheduledDocs.set(String(schedId), {
      _id: schedId,
      senderId,
      recipientId,
      senderTagSnapshot: "rishi",
      recipientTagSnapshot: "alex",
      status: "queued",
      leaseOwner: "worker_test_1",
      leaseExpiresAt: new Date(now.getTime() + 60_000),
      attemptCount: 1,
      maxAttempts: 3,
      category: "reminder",
      timezone: "UTC",
      instructions: "Remind Alex about tomorrow's demo and ask if the slides are ready.",
      aiAgent: {
        agentKey: "callbuddy_ai",
        displayName: "CallBuddy AI",
        mode: "conversational",
        voiceId: "warm",
      },
    });

    presenceRegistry.registerConnection({
      userId: String(recipientId),
      deviceId: "device-alex-1",
      socketId: "sock-alex-1",
    });

    const recipientPeer = createAiMediaPeer({ iceServers: [] });
    const encoder = new OpusScript(48000, 1, OpusScript.Application.VOIP);
    const recipientReceivedFrames = [];
    recipientPeer.on("opusPacket", ({ payload }) => recipientReceivedFrames.push(payload));

    let groqTurn = 0;
    const executor = createAiMediaExecutor({
      io,
      presenceRegistry,
      aiMediaBridge,
      speechProvider: {
        async transcribe() {
          return "Yes, the slides are ready for tomorrow.";
        },
      },
      groqClient: {
        chat: {
          completions: {
            async create() {
              groqTurn += 1;
              if (groqTurn === 1) {
                return {
                  choices: [
                    {
                      message: {
                        content: JSON.stringify({
                          reply: "Hi Alex, this is CallBuddy AI calling on behalf of Rishi. Are your demo slides ready?",
                          shouldEndCall: false,
                          outcomeStatus: "follow_up_needed",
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
                        reply: "Great, I will let Rishi know. Goodbye!",
                        shouldEndCall: true,
                        outcomeStatus: "acknowledged",
                        summary: "Alex confirmed the demo slides are ready.",
                      }),
                    },
                  },
                ],
              };
            },
          },
        },
      },
      textToSpeech: createAiTextToSpeech({ provider: "mock" }),
      createPeer: (opts) => createAiMediaPeer({ iceServers: [], ...opts }),
      createSession: (opts) =>
        require("../services/aiConversationSession").createAiConversationSession({
          ...opts,
          audioInputOptions: {
            enableSilenceTimer: false,
            rmsThreshold: 400,
            interruptRmsThreshold: 700,
            speechStartFrames: 2,
            interruptSpeechFrames: 3,
            silenceEndFrames: 5,
            minUtteranceMs: 100,
            bargeInCooldownMs: 0,
          },
          audioOutputOptions: { frameIntervalMs: 4 },
        }),
    });

    assert.equal(executor.isAvailable(), true);

    try {
      const workerResult = await processScheduledAiCall(String(schedId), {
        workerId: "worker_test_1",
        aiMediaExecutor: executor,
      });
      assert.equal(workerResult.ok, true);
      assert.equal(workerResult.outcome, "ringing");

      const incoming = emittedEvents.find((e) => e.event === "call:incoming");
      assert.ok(incoming);
      assert.equal(incoming.room, `user:${String(recipientId)}`);
      assert.equal(incoming.payload.call.callerType, "ai");
      assert.equal(incoming.payload.call.onBehalfOf.displayTag, "@rishi");
      const callId = incoming.payload.call.id;

      // Hook simulated recipient browser peer signaling to bridge
      recipientPeer.on("iceCandidate", (candidate) => {
        aiMediaBridge.dispatchSignal(callId, {
          type: "ice-candidate",
          fromUserId: String(recipientId),
          candidate,
        });
      });

      // Recipient accepts call
      const accepted = await acceptCallInvitation({
        callId,
        userId: String(recipientId),
        calleeDeviceId: "device-alex-1",
      });
      assert.equal(accepted.ok, true);
      aiMediaBridge.notifyAccepted({
        call: require("../services/callSessions").getSafeCallSession(accepted.session),
      });

      // Wait for AI server peer to emit offer
      let offerEvt = null;
      for (let i = 0; i < 60 && !offerEvt; i += 1) {
        offerEvt = emittedEvents.find((e) => e.event === "call:signal:offer" && e.payload.callId === callId);
        if (!offerEvt) await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(offerEvt, "expected AI peer offer to emit to callee");

      // Drain trickled ICE candidates & complete WebRTC handshake
      const answer = await recipientPeer.acceptOffer(offerEvt.payload.description);
      aiMediaBridge.dispatchSignal(callId, {
        type: "answer",
        fromUserId: String(recipientId),
        description: answer,
      });

      for (let i = 0; i < 40; i += 1) {
        for (const e of emittedEvents) {
          if (e.event === "call:signal:ice-candidate" && !e._forwarded) {
            e._forwarded = true;
            await recipientPeer.addIceCandidate(e.payload.candidate).catch(() => {});
          }
        }
        if (recipientReceivedFrames.length >= 10) break;
        await new Promise((r) => setTimeout(r, 40));
      }

      assert.ok(
        recipientReceivedFrames.length >= 10,
        `expected recipient WebRTC peer to receive AI TTS Opus RTP frames, got ${recipientReceivedFrames.length}`
      );

      // Stream recipient spoken response Opus frames over WebRTC -> triggers STT -> LLM -> closing TTS -> ends call
      await new Promise((r) => setTimeout(r, 350));
      const voice48 = makeSineInt16(960, 48000, 440, 11000);
      for (let i = 0; i < 12; i += 1) {
        recipientPeer.sendOpusFrame(encoder.encode(Buffer.from(voice48.buffer), 960), {
          marker: i === 0,
        });
        await new Promise((r) => setTimeout(r, 15));
      }
      const sil48 = new Int16Array(960);
      for (let i = 0; i < 10; i += 1) {
        recipientPeer.sendOpusFrame(encoder.encode(Buffer.from(sil48.buffer), 960));
        await new Promise((r) => setTimeout(r, 15));
      }

      // Wait for ScheduledAiCall completion
      const deadline = Date.now() + 5000;
      let finalDoc = store.scheduledDocs.get(String(schedId));
      while (finalDoc.status === "active" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
        finalDoc = store.scheduledDocs.get(String(schedId));
      }

      assert.equal(finalDoc.status, "completed");
      assert.equal(finalDoc.failureCode, "");
      assert.equal(finalDoc.failureReason, "");
      assert.equal(finalDoc.outcome.resultStatus, "acknowledged");
      assert.ok(finalDoc.outcome.summary.includes("slides are ready"));
      assert.equal(store.callSessionDocs.get(callId).status, "ended");
      assert.equal(executor.activeCount(), 0);
    } finally {
      await executor.shutdown();
      await recipientPeer.close();
      encoder.delete();
      aiMediaBridge.clear();
      presenceRegistry.unregisterConnection("sock-alex-1");
      restoreIo();
      store.restore();
    }
  }
);

test("aiMediaExecutor handles rejection, offline retry exhaustion, ring timeout, and concurrency bounds cleanly", async () => {
  const senderId = new mongoose.Types.ObjectId();
  const recipientId = new mongoose.Types.ObjectId();
  const usersMap = new Map([
    [String(senderId), { _id: senderId, tag: "rishi", name: "Rishi" }],
    [String(recipientId), { _id: recipientId, tag: "alex", name: "Alex" }],
  ]);
  const prefsMap = new Map([
    [
      String(recipientId),
      {
        userId: recipientId,
        aiCallsEnabled: true, optInConfirmedAt: new Date(),
        permissionMode: "anyone",
        allowedCategories: ["reminder"],
        maxCallsPerDay: 20,
        recordSummary: false,
      },
    ],
  ]);

  const store = createInMemoryStore({ usersMap, prefsMap });
  const emittedEvents = [];
  const restoreIo = stubMethods(io, {
    to(room) {
      return {
        emit(event, payload) {
          emittedEvents.push({ room, event, payload });
        },
      };
    },
  });

  const executor = createAiMediaExecutor({
    io,
    presenceRegistry,
    aiMediaBridge,
    speechProvider: { async transcribe() { return ""; } },
    groqClient: { chat: { completions: { create: async () => ({}) } } },
    textToSpeech: createAiTextToSpeech({ provider: "mock" }),
    maxConcurrentSessions: 1,
    inviteTimeoutMs: 80,
    connectTimeoutMs: 80,
  });

  try {
    // 0. sanitizeFailureReason clamps errors cleanly below Mongo 200-char limit & redacts secrets
    const longReason = sanitizeFailureReason(`Error:\t\n ${"x".repeat(260)}`);
    assert.ok(longReason.length <= 200);
    assert.equal(/[\t\n]/.test(longReason), false);
    const redacted = sanitizeFailureReason(
      "Bad gsk_secret_key_value_999 Bearer tok_secret_888 mongodb+srv://user:pass@cluster/db"
    );
    assert.equal(/gsk_secret|tok_secret|user:pass/i.test(redacted), false);
    assert.ok(redacted.includes("[REDACTED_KEY]"));
    // 1. Offline attempt with retries remaining schedules backoff without creating CallSession
    const offlineSchedId = new mongoose.Types.ObjectId();
    store.scheduledDocs.set(String(offlineSchedId), {
      _id: offlineSchedId,
      senderId,
      recipientId,
      status: "queued",
      leaseOwner: "w1",
      leaseExpiresAt: new Date(Date.now() + 60_000),
      attemptCount: 1,
      maxAttempts: 3,
      category: "reminder",
      timezone: "UTC",
      instructions: "Test offline retry",
      aiAgent: { mode: "scripted_reminder", voiceId: "default" },
    });
    const offlineRes = await processScheduledAiCall(String(offlineSchedId), {
      workerId: "w1",
      aiMediaExecutor: executor,
    });
    assert.equal(offlineRes.outcome, "retry_scheduled");
    assert.equal(store.callSessionDocs.size, 0);

    // 2. Offline on final attempt marks missed cleanly
    const offlineDoc = store.scheduledDocs.get(String(offlineSchedId));
    offlineDoc.status = "queued";
    offlineDoc.attemptCount = 3;
    offlineDoc.leaseOwner = "w1";
    offlineDoc.leaseExpiresAt = new Date(Date.now() + 60_000);
    const missedOfflineRes = await processScheduledAiCall(String(offlineSchedId), {
      workerId: "w1",
      aiMediaExecutor: executor,
    });
    assert.equal(missedOfflineRes.outcome, "missed");
    assert.equal(store.scheduledDocs.get(String(offlineSchedId)).outcome.resultStatus, "unanswered");

    // 3. Recipient online -> rejects incoming AI call cleanly
    presenceRegistry.registerConnection({
      userId: String(recipientId),
      deviceId: "device-alex-2",
      socketId: "sock-alex-2",
    });

    const rejectSchedId = new mongoose.Types.ObjectId();
    store.scheduledDocs.set(String(rejectSchedId), {
      _id: rejectSchedId,
      senderId,
      recipientId,
      status: "queued",
      leaseOwner: "w1",
      leaseExpiresAt: new Date(Date.now() + 60_000),
      attemptCount: 1,
      maxAttempts: 3,
      category: "reminder",
      timezone: "UTC",
      instructions: "Test decline",
      aiAgent: { mode: "scripted_reminder", voiceId: "default" },
    });
    const ringRes = await processScheduledAiCall(String(rejectSchedId), {
      workerId: "w1",
      aiMediaExecutor: executor,
    });
    assert.equal(ringRes.outcome, "ringing");
    const callId = ringRes.callSession.id;

    // Max concurrency 1 blocks concurrent second initiation while first rings
    const busySchedId = new mongoose.Types.ObjectId();
    store.scheduledDocs.set(String(busySchedId), {
      _id: busySchedId,
      senderId,
      recipientId,
      status: "queued",
      leaseOwner: "w1",
      leaseExpiresAt: new Date(Date.now() + 60_000),
      attemptCount: 1,
      maxAttempts: 3,
      category: "reminder",
      timezone: "UTC",
      instructions: "Test capacity limit",
      aiAgent: { mode: "scripted_reminder", voiceId: "default" },
    });
    const capRes = await processScheduledAiCall(String(busySchedId), {
      workerId: "w1",
      aiMediaExecutor: executor,
    });
    assert.equal(capRes.outcome, "retry_scheduled");

    const rej = await rejectCallInvitation({
      callId,
      userId: String(recipientId),
      reason: "declined",
    });
    assert.equal(rej.ok, true);
    aiMediaBridge.notifyRejected({
      call: require("../services/callSessions").getSafeCallSession(rej.session),
      reason: "declined",
    });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(store.scheduledDocs.get(String(rejectSchedId)).status, "rejected");
    assert.equal(store.scheduledDocs.get(String(rejectSchedId)).outcome.resultStatus, "declined");
    assert.equal(executor.activeCount(), 0);

    // 4. Ring timeout expires CallSession & marks ScheduledAiCall missed + clears activeRuns
    const timeoutSchedId = new mongoose.Types.ObjectId();
    store.scheduledDocs.set(String(timeoutSchedId), {
      _id: timeoutSchedId,
      senderId,
      recipientId,
      status: "queued",
      leaseOwner: "w1",
      leaseExpiresAt: new Date(Date.now() + 60_000),
      attemptCount: 1,
      maxAttempts: 3,
      category: "reminder",
      timezone: "UTC",
      instructions: "Test ring timeout",
      aiAgent: { mode: "scripted_reminder", voiceId: "default" },
    });
    const toRingRes = await processScheduledAiCall(String(timeoutSchedId), {
      workerId: "w1",
      aiMediaExecutor: executor,
    });
    assert.equal(toRingRes.outcome, "ringing");
    // Wait past inviteTimeoutMs (80ms) + ringTimer buffer (1000ms)
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(store.scheduledDocs.get(String(timeoutSchedId)).status, "missed");
    assert.equal(store.scheduledDocs.get(String(timeoutSchedId)).outcome.resultStatus, "unanswered");
    assert.equal(executor.activeCount(), 0);

    // 5. Cancelling a ringing schedule notifies recipient with call:cancelled & clears activeRuns
    const cancelSchedId = new mongoose.Types.ObjectId();
    store.scheduledDocs.set(String(cancelSchedId), {
      _id: cancelSchedId,
      senderId,
      recipientId,
      status: "queued",
      leaseOwner: "w1",
      leaseExpiresAt: new Date(Date.now() + 60_000),
      attemptCount: 1,
      maxAttempts: 3,
      category: "reminder",
      timezone: "UTC",
      instructions: "Test sender cancel while ringing",
      aiAgent: { mode: "scripted_reminder", voiceId: "default" },
    });
    const cancelRingRes = await processScheduledAiCall(String(cancelSchedId), {
      workerId: "w1",
      aiMediaExecutor: executor,
    });
    assert.equal(cancelRingRes.outcome, "ringing");
    await handleScheduledAiCallCancelled({
      _id: cancelSchedId,
      callSessionId: cancelRingRes.callSession.id,
    });
    assert.ok(
      emittedEvents.some(
        (e) => e.event === "call:cancelled" && e.payload?.call?.id === cancelRingRes.callSession.id
      )
    );
    assert.equal(executor.activeCount(), 0);
  } finally {
    await executor.shutdown();
    aiMediaBridge.clear();
    presenceRegistry.unregisterConnection("sock-alex-2");
    restoreIo();
    store.restore();
  }
});

test(
  "aiMediaExecutor handles accepted-call TTS 400 model_terms_required failure without crashing and allows subsequent healthy calls",
  async () => {
    const senderId = new mongoose.Types.ObjectId();
    const recipientId = new mongoose.Types.ObjectId();
    const usersMap = new Map([
      [String(senderId), { _id: senderId, tag: "rishi", name: "Rishi" }],
      [String(recipientId), { _id: recipientId, tag: "alex", name: "Alex" }],
    ]);
    const prefsMap = new Map([
      [
        String(recipientId),
        {
          userId: recipientId,
          aiCallsEnabled: true, optInConfirmedAt: new Date(),
          permissionMode: "anyone",
          allowedCategories: ["reminder"],
          maxCallsPerDay: 20,
          recordSummary: true,
        },
      ],
    ]);

    const store = createInMemoryStore({ usersMap, prefsMap });
    const emittedEvents = [];
    const restoreIo = stubMethods(io, {
      to(room) {
        return {
          emit(event, payload) {
            emittedEvents.push({ room, event, payload });
          },
        };
      },
    });

    presenceRegistry.registerConnection({
      socketId: "sock-alex-tts-fail",
      userId: String(recipientId),
      deviceId: "dev-alex-tts-fail",
      platform: "web",
    });

    let failTts = true;
    const mockFallbackTts = createAiTextToSpeech({ provider: "mock" });
    const failingOpenAiTts = createAiTextToSpeech({
      provider: "openai_compatible",
      apiKey: "test-key",
      baseUrl: "https://api.groq.com/openai/v1",
      model: "canopylabs/orpheus-v1-english",
      client: {
        audio: {
          speech: {
            async create() {
              const err = new Error(
                "400 The model `canopylabs/orpheus-v1-english` requires terms acceptance."
              );
              err.status = 400;
              err.code = "model_terms_required";
              throw err;
            },
          },
        },
      },
    });
    const executor = createAiMediaExecutor({
      io,
      presenceRegistry,
      aiMediaBridge,
      speechProvider: {
        async transcribe() {
          return "Got it, thank you!";
        },
      },
      groqClient: {
        chat: {
          completions: {
            create: async () => ({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      reply: "Hello Alex, this is CallBuddy AI with a reminder. Thank you, goodbye!",
                      shouldEndCall: true,
                      outcomeStatus: "acknowledged",
                      summary: "Reminder delivered.",
                    }),
                  },
                },
              ],
            }),
          },
        },
      },
      textToSpeech: {
        config: failingOpenAiTts.config,
        isAvailable: () => true,
        synthesizeSpeech(text, opts) {
          return failTts
            ? failingOpenAiTts.synthesizeSpeech(text, opts)
            : mockFallbackTts.synthesizeSpeech(text, opts);
        },
      },
      createPeer: (opts) => createAiMediaPeer({ iceServers: [], ...opts }),
      createSession: (opts) =>
        require("../services/aiConversationSession").createAiConversationSession({
          ...opts,
          audioInputOptions: {
            enableSilenceTimer: false,
            rmsThreshold: 400,
            interruptRmsThreshold: 700,
            speechStartFrames: 2,
            interruptSpeechFrames: 3,
            silenceEndFrames: 5,
            minUtteranceMs: 100,
            bargeInCooldownMs: 0,
          },
          audioOutputOptions: { frameIntervalMs: 4 },
        }),
      inviteTimeoutMs: 2500,
    });

    let recipientPeer = null;
    try {
      const failSchedId = new mongoose.Types.ObjectId();
      store.scheduledDocs.set(String(failSchedId), {
        _id: failSchedId,
        senderId,
        recipientId,
        status: "queued",
        leaseOwner: "w-tts",
        leaseExpiresAt: new Date(Date.now() + 60_000),
        attemptCount: 1,
        maxAttempts: 3,
        category: "reminder",
        timezone: "UTC",
        instructions: "Remind Alex to review slides.",
        aiAgent: { mode: "interactive", voiceId: "default" },
      });

      const ringRes = await processScheduledAiCall(String(failSchedId), {
        workerId: "w-tts",
        aiMediaExecutor: executor,
      });
      assert.equal(ringRes.outcome, "ringing");
      const failCallId = ringRes.callSession.id;

      recipientPeer = await createAiMediaPeer({ iceServers: [] });
      recipientPeer.on("iceCandidate", (candidate) => {
        aiMediaBridge.dispatchSignal(failCallId, {
          type: "ice-candidate",
          fromUserId: String(recipientId),
          candidate,
        });
      });

      // Accept call -> complete WebRTC handshake -> media session starts -> TTS throws 400 model_terms_required
      const acc = await acceptCallInvitation({
        callId: failCallId,
        userId: String(recipientId),
      });
      assert.equal(acc.ok, true);
      aiMediaBridge.notifyAccepted({
        call: require("../services/callSessions").getSafeCallSession(acc.session),
      });

      const failOfferWait = Date.now() + 6000;
      let failOfferEvt = null;
      while (!failOfferEvt && Date.now() < failOfferWait) {
        failOfferEvt = emittedEvents.find(
          (e) => e.event === "call:signal:offer" && e.payload?.callId === failCallId
        );
        if (!failOfferEvt) await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(failOfferEvt, "expected WebRTC offer before TTS synthesis fails");

      const failAnswer = await recipientPeer.acceptOffer(failOfferEvt.payload.description);
      aiMediaBridge.dispatchSignal(failCallId, {
        type: "answer",
        fromUserId: String(recipientId),
        description: failAnswer,
      });

      for (let i = 0; i < 30; i += 1) {
        for (const e of emittedEvents) {
          if (e.event === "call:signal:ice-candidate" && e.payload?.callId === failCallId && !e._fwd) {
            e._fwd = true;
            await recipientPeer.addIceCandidate(e.payload.candidate).catch(() => {});
          }
        }
        if (store.scheduledDocs.get(String(failSchedId)).status === "failed") break;
        await new Promise((r) => setTimeout(r, 40));
      }

      const failDeadline = Date.now() + 4000;
      let failedDoc = store.scheduledDocs.get(String(failSchedId));
      while (failedDoc.status !== "failed" && Date.now() < failDeadline) {
        await new Promise((r) => setTimeout(r, 25));
        failedDoc = store.scheduledDocs.get(String(failSchedId));
      }

      await recipientPeer.close().catch(() => {});
      recipientPeer = null;

      assert.equal(failedDoc.status, "failed");
      assert.equal(failedDoc.failureCode, "TTS_MODEL_TERMS_REQUIRED");
      assert.equal(failedDoc.leaseOwner, "");
      assert.equal(failedDoc.leaseExpiresAt, null);
      assert.equal(store.callSessionDocs.get(failCallId).status, "ended");
      assert.equal(store.callSessionDocs.get(failCallId).endReason, "media_error");
      assert.equal(executor.activeCount(), 0);

      // Subsequent healthy scheduled call succeeds without stuck leases or corrupt executor state
      failTts = false;
      emittedEvents.length = 0;
      const okSchedId = new mongoose.Types.ObjectId();
      store.scheduledDocs.set(String(okSchedId), {
        _id: okSchedId,
        senderId,
        recipientId,
        status: "queued",
        leaseOwner: "w-tts",
        leaseExpiresAt: new Date(Date.now() + 60_000),
        attemptCount: 1,
        maxAttempts: 3,
        category: "reminder",
        timezone: "UTC",
        instructions: "Healthy follow-up reminder.",
        aiAgent: { mode: "scripted_reminder", voiceId: "default" },
      });

      const okRing = await processScheduledAiCall(String(okSchedId), {
        workerId: "w-tts",
        aiMediaExecutor: executor,
      });
      assert.equal(okRing.outcome, "ringing");
      const okCallId = okRing.callSession.id;

      recipientPeer = await createAiMediaPeer({ iceServers: [] });
      const okReceivedFrames = [];
      recipientPeer.on("opusPacket", ({ payload }) => okReceivedFrames.push(payload));
      recipientPeer.on("iceCandidate", (candidate) => {
        aiMediaBridge.dispatchSignal(okCallId, {
          type: "ice-candidate",
          fromUserId: String(recipientId),
          candidate,
        });
      });

      const okAcc = await acceptCallInvitation({
        callId: okCallId,
        userId: String(recipientId),
      });
      assert.equal(okAcc.ok, true);
      aiMediaBridge.notifyAccepted({
        call: require("../services/callSessions").getSafeCallSession(okAcc.session),
      });

      const offerWait = Date.now() + 6000;
      let offerEvt = null;
      while (!offerEvt && Date.now() < offerWait) {
        offerEvt = emittedEvents.find(
          (e) => e.event === "call:signal:offer" && e.payload?.callId === okCallId
        );
        if (!offerEvt) await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(offerEvt, "expected subsequent healthy call to emit WebRTC offer");

      const answer = await recipientPeer.acceptOffer(offerEvt.payload.description);
      aiMediaBridge.dispatchSignal(okCallId, {
        type: "answer",
        fromUserId: String(recipientId),
        description: answer,
      });

      for (let i = 0; i < 40; i += 1) {
        for (const e of emittedEvents) {
          if (e.event === "call:signal:ice-candidate" && e.payload?.callId === okCallId && !e._fwd) {
            e._fwd = true;
            await recipientPeer.addIceCandidate(e.payload.candidate).catch(() => {});
          }
        }
        if (okReceivedFrames.length >= 10) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(okReceivedFrames.length >= 10, "expected healthy call to stream AI TTS Opus frames");

      await new Promise((r) => setTimeout(r, 250));
      const okEncoder = new OpusScript(48000, 1, OpusScript.Application.VOIP);
      try {
        const voice48 = makeSineInt16(960, 48000, 440, 11000);
        for (let i = 0; i < 12; i += 1) {
          recipientPeer.sendOpusFrame(okEncoder.encode(Buffer.from(voice48.buffer), 960), {
            marker: i === 0,
          });
          await new Promise((r) => setTimeout(r, 15));
        }
        const sil48 = new Int16Array(960);
        for (let i = 0; i < 10; i += 1) {
          recipientPeer.sendOpusFrame(okEncoder.encode(Buffer.from(sil48.buffer), 960));
          await new Promise((r) => setTimeout(r, 15));
        }
      } finally {
        okEncoder.delete();
      }

      const okDeadline = Date.now() + 5000;
      let okDoc = store.scheduledDocs.get(String(okSchedId));
      while (okDoc.status === "active" && Date.now() < okDeadline) {
        await new Promise((r) => setTimeout(r, 30));
        okDoc = store.scheduledDocs.get(String(okSchedId));
      }

      assert.equal(okDoc.status, "completed");
      assert.equal(okDoc.failureCode, "");
      assert.equal(okDoc.failureReason, "");
      assert.equal(executor.activeCount(), 0);

      // Verify immediate executor.shutdown() racing with activeTrans (ringing -> active) does not strand doc in active
      const raceSchedId = new mongoose.Types.ObjectId();
      store.scheduledDocs.set(String(raceSchedId), {
        _id: raceSchedId,
        senderId,
        recipientId,
        status: "queued",
        leaseOwner: "w-tts",
        leaseExpiresAt: new Date(Date.now() + 60_000),
        attemptCount: 1,
        maxAttempts: 3,
        category: "reminder",
        timezone: "UTC",
        instructions: "Shutdown race test during ringing->active transition.",
        aiAgent: { mode: "scripted_reminder", voiceId: "default" },
      });
      const raceRing = await processScheduledAiCall(String(raceSchedId), {
        workerId: "w-tts",
        aiMediaExecutor: executor,
      });
      assert.equal(raceRing.outcome, "ringing");
      const raceCallId = raceRing.callSession.id;
      const raceAcc = await acceptCallInvitation({
        callId: raceCallId,
        userId: String(recipientId),
      });
      assert.equal(raceAcc.ok, true);
      aiMediaBridge.notifyAccepted({
        call: require("../services/callSessions").getSafeCallSession(raceAcc.session),
      });
      await executor.shutdown();
      assert.equal(store.scheduledDocs.get(String(raceSchedId)).status, "failed");
      assert.equal(store.scheduledDocs.get(String(raceSchedId)).failureCode, "SERVER_SHUTDOWN");
      assert.equal(store.callSessionDocs.get(raceCallId).status, "ended");
      assert.equal(executor.activeCount(), 0);

      // Verify onEnded() racing with activeTransitionPromise resolving { ok: false } cleans activeRuns & bridge
      const onEndRaceSchedId = new mongoose.Types.ObjectId();
      store.scheduledDocs.set(String(onEndRaceSchedId), {
        _id: onEndRaceSchedId,
        senderId,
        recipientId,
        status: "queued",
        leaseOwner: "w-tts",
        leaseExpiresAt: new Date(Date.now() + 60_000),
        attemptCount: 1,
        maxAttempts: 3,
        category: "reminder",
        timezone: "UTC",
        instructions: "onEnded race when ringing->active returns ok:false.",
        aiAgent: { mode: "scripted_reminder", voiceId: "default" },
      });
      const oeRing = await processScheduledAiCall(String(onEndRaceSchedId), {
        workerId: "w-tts",
        aiMediaExecutor: executor,
      });
      assert.equal(oeRing.outcome, "ringing");
      const oeCallId = oeRing.callSession.id;
      const oeAcc = await acceptCallInvitation({
        callId: oeCallId,
        userId: String(recipientId),
      });
      assert.equal(oeAcc.ok, true);

      // Force ringing -> active transition to fail (simulate transient DB error) while onEnded races
      const origFindOneAndUpdate = ScheduledAiCall.findOneAndUpdate;
      ScheduledAiCall.findOneAndUpdate = async (filter, update) => {
        if (filter?.status === "ringing" && update?.$set?.status === "active") {
          return null;
        }
        return origFindOneAndUpdate(filter, update);
      };
      try {
        aiMediaBridge.notifyAccepted({
          call: require("../services/callSessions").getSafeCallSession(oeAcc.session),
        });
        store.callSessionDocs.get(oeCallId).status = "ended";
        store.callSessionDocs.get(oeCallId).endReason = "hangup";
        const dispatched = aiMediaBridge.notifyEnded({
          call: { id: oeCallId },
          status: "ended",
          reason: "hangup",
        });
        assert.equal(dispatched, true);
        const oeDeadline = Date.now() + 2000;
        while (executor.activeCount() > 0 && Date.now() < oeDeadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
      } finally {
        ScheduledAiCall.findOneAndUpdate = origFindOneAndUpdate;
      }
      assert.equal(executor.activeCount(), 0);
      assert.equal(aiMediaBridge.hasSession(oeCallId), false);
      assert.equal(store.scheduledDocs.get(String(onEndRaceSchedId)).status, "failed");

      // Also verify shutdown() racing with ringing->active returning null still terminates CallSession ("ended")
      store.callSessionDocs.get(oeCallId).status = "ended";
      const sdNullSchedId = new mongoose.Types.ObjectId();
      store.scheduledDocs.set(String(sdNullSchedId), {
        _id: sdNullSchedId,
        senderId,
        recipientId,
        status: "queued",
        leaseOwner: "w-tts",
        leaseExpiresAt: new Date(Date.now() + 60_000),
        attemptCount: 1,
        maxAttempts: 3,
        category: "reminder",
        timezone: "UTC",
        instructions: "Shutdown race when ringing->active returns ok:false.",
        aiAgent: { mode: "scripted_reminder", voiceId: "default" },
      });
      const sdNullRing = await processScheduledAiCall(String(sdNullSchedId), {
        workerId: "w-tts",
        aiMediaExecutor: executor,
      });
      assert.equal(sdNullRing.outcome, "ringing");
      const sdNullCallId = sdNullRing.callSession.id;
      const sdNullAcc = await acceptCallInvitation({
        callId: sdNullCallId,
        userId: String(recipientId),
      });
      assert.equal(sdNullAcc.ok, true);
      const origFindOneAndUpdate2 = ScheduledAiCall.findOneAndUpdate;
      ScheduledAiCall.findOneAndUpdate = async (filter, update) => {
        if (filter?.status === "ringing" && update?.$set?.status === "active") {
          return null;
        }
        return origFindOneAndUpdate2(filter, update);
      };
      try {
        aiMediaBridge.notifyAccepted({
          call: require("../services/callSessions").getSafeCallSession(sdNullAcc.session),
        });
        await executor.shutdown();
      } finally {
        ScheduledAiCall.findOneAndUpdate = origFindOneAndUpdate2;
      }
      assert.equal(executor.activeCount(), 0);
      assert.equal(aiMediaBridge.hasSession(sdNullCallId), false);
      assert.equal(store.callSessionDocs.get(sdNullCallId).status, "ended");
      assert.equal(store.scheduledDocs.get(String(sdNullSchedId)).status, "failed");

      // Verify executor.shutdown() awaits async endedHandlerPromise after active setup
      const sdSchedId = new mongoose.Types.ObjectId();
      store.scheduledDocs.set(String(sdSchedId), {
        _id: sdSchedId,
        senderId,
        recipientId,
        status: "queued",
        leaseOwner: "w-tts",
        leaseExpiresAt: new Date(Date.now() + 60_000),
        attemptCount: 1,
        maxAttempts: 3,
        category: "reminder",
        timezone: "UTC",
        instructions: "Shutdown finalization test.",
        aiAgent: { mode: "scripted_reminder", voiceId: "default" },
      });
      const sdRing = await processScheduledAiCall(String(sdSchedId), {
        workerId: "w-tts",
        aiMediaExecutor: executor,
      });
      assert.equal(sdRing.outcome, "ringing");
      const sdCallId = sdRing.callSession.id;
      const sdAcc = await acceptCallInvitation({
        callId: sdCallId,
        userId: String(recipientId),
      });
      assert.equal(sdAcc.ok, true);
      aiMediaBridge.notifyAccepted({
        call: require("../services/callSessions").getSafeCallSession(sdAcc.session),
      });
      for (let i = 0; i < 40; i += 1) {
        if (store.scheduledDocs.get(String(sdSchedId)).status === "active") break;
        await new Promise((r) => setTimeout(r, 10));
      }
      await executor.shutdown();
      assert.equal(store.scheduledDocs.get(String(sdSchedId)).status, "failed");
      assert.equal(store.scheduledDocs.get(String(sdSchedId)).failureCode, "SERVER_SHUTDOWN");
      assert.equal(store.callSessionDocs.get(sdCallId).status, "ended");
      assert.equal(executor.activeCount(), 0);

      // Verify accepted silent call ("unanswered") transitions active -> completed (never illegal active -> missed)
      const silentSchedId = new mongoose.Types.ObjectId();
      store.scheduledDocs.set(String(silentSchedId), {
        _id: silentSchedId,
        senderId,
        recipientId,
        status: "queued",
        leaseOwner: "w-tts",
        leaseExpiresAt: new Date(Date.now() + 60_000),
        attemptCount: 1,
        maxAttempts: 3,
        category: "reminder",
        timezone: "UTC",
        instructions: "Accepted silent call termination test.",
        aiAgent: { mode: "scripted_reminder", voiceId: "default" },
      });
      const silentExecutor = createAiMediaExecutor({
        io,
        presenceRegistry,
        aiMediaBridge,
        speechProvider: { async transcribe() { return ""; } },
        groqClient: { chat: { completions: { create: async () => ({ choices: [{ message: { content: JSON.stringify({ reply: "Hello from CallBuddy AI on behalf of Rishi.", shouldEndCall: false, outcomeStatus: "acknowledged" }) } }] }) } } },
        textToSpeech: mockFallbackTts,
        createPeer: (opts) => createAiMediaPeer({ iceServers: [], ...opts }),
        createSession: (opts) =>
          require("../services/aiConversationSession").createAiConversationSession({
            ...opts,
            audioInputOptions: {
              enableSilenceTimer: true,
              noResponseTimeoutMs: 120,
            },
            maxSilencePrompts: 0,
            audioOutputOptions: { frameIntervalMs: 4 },
          }),
        inviteTimeoutMs: 2500,
      });
      const silentPeer = createAiMediaPeer({ iceServers: [] });
      silentPeer.on("iceCandidate", (candidate) => {
        if (silentCallId) {
          aiMediaBridge.dispatchSignal(silentCallId, {
            type: "ice-candidate",
            fromUserId: String(recipientId),
            candidate,
          });
        }
      });
      let silentCallId = null;
      try {
        const slRing = await processScheduledAiCall(String(silentSchedId), {
          workerId: "w-tts",
          aiMediaExecutor: silentExecutor,
        });
        assert.equal(slRing.outcome, "ringing");
        silentCallId = slRing.callSession.id;
        const slAcc = await acceptCallInvitation({
          callId: silentCallId,
          userId: String(recipientId),
        });
        assert.equal(slAcc.ok, true);
        aiMediaBridge.notifyAccepted({
          call: require("../services/callSessions").getSafeCallSession(slAcc.session),
        });
        let slOffer = null;
        for (let i = 0; i < 300 && !slOffer; i += 1) {
          slOffer = emittedEvents.find(
            (e) => e.event === "call:signal:offer" && e.payload?.callId === silentCallId
          );
          if (!slOffer) await new Promise((r) => setTimeout(r, 20));
        }
        assert.ok(slOffer);
        const slAns = await silentPeer.acceptOffer(slOffer.payload.description);
        aiMediaBridge.dispatchSignal(silentCallId, {
          type: "answer",
          fromUserId: String(recipientId),
          description: slAns,
        });
        const slDeadline = Date.now() + 5000;
        let slDoc = store.scheduledDocs.get(String(silentSchedId));
        while (slDoc.status === "active" && Date.now() < slDeadline) {
          for (const e of emittedEvents) {
            if (e.event === "call:signal:ice-candidate" && e.payload?.callId === silentCallId && !e._fwd) {
              e._fwd = true;
              await silentPeer.addIceCandidate(e.payload.candidate).catch(() => {});
            }
          }
          await new Promise((r) => setTimeout(r, 25));
          slDoc = store.scheduledDocs.get(String(silentSchedId));
        }
        assert.equal(slDoc.status, "completed");
        assert.equal(slDoc.outcome.resultStatus, "unanswered");
        assert.equal(store.callSessionDocs.get(silentCallId).status, "ended");
        assert.equal(silentExecutor.activeCount(), 0);
      } finally {
        await silentExecutor.shutdown();
        await silentPeer.close().catch(() => {});
      }
    } finally {
      await executor.shutdown();
      if (recipientPeer) await recipientPeer.close().catch(() => {});
      aiMediaBridge.clear();
      presenceRegistry.unregisterConnection("sock-alex-tts-fail");
      restoreIo();
      store.restore();
    }
  }
);

test(
  "aiMediaExecutor invokes onIncomingCallTerminated when scheduled AI ringTimer expires unanswered",
  { timeout: 10000 },
  async () => {
    const senderId = new mongoose.Types.ObjectId();
    const recipientId = new mongoose.Types.ObjectId();
    const schedId = new mongoose.Types.ObjectId();
    const now = new Date();
    const store = createInMemoryStore({
      usersMap: new Map([
        [String(senderId), { _id: senderId, tag: "rishi", name: "Rishi" }],
        [String(recipientId), { _id: recipientId, tag: "alex", name: "Alex" }],
      ]),
      prefsMap: new Map([
        [
          String(recipientId),
          {
            userId: recipientId,
            aiCallsEnabled: true, optInConfirmedAt: new Date(),
            permissionMode: "anyone",
            allowedCategories: ["reminder", "check_in", "custom"],
            maxCallsPerDay: 5,
          },
        ],
      ]),
    });
    const emittedEvents = [];
    const terminatedNotifications = [];
    const restoreIo = stubMethods(io, {
      to(room) {
        return {
          emit(event, payload) {
            emittedEvents.push({ room, event, payload });
          },
        };
      },
    });
    presenceRegistry.registerConnection({
      userId: String(recipientId),
      deviceId: "device-alex-ring-exp",
      socketId: "sock-alex-ring-exp",
    });

    store.scheduledDocs.set(String(schedId), {
      _id: schedId,
      senderId,
      recipientId,
      senderTagSnapshot: "rishi",
      recipientTagSnapshot: "alex",
      status: "queued",
      leaseOwner: "worker_ring_exp",
      leaseExpiresAt: new Date(now.getTime() + 60_000),
      attemptCount: 1,
      maxAttempts: 3,
      category: "reminder",
      timezone: "UTC",
      instructions: "Test unanswered AI ring termination push dispatch.",
      aiAgent: { mode: "scripted_reminder", voiceId: "default" },
    });

    const executor = createAiMediaExecutor({
      io,
      presenceRegistry,
      aiMediaBridge,
      speechProvider: { async transcribe() { return ""; } },
      groqClient: { chat: { completions: { create: async () => ({ choices: [{ message: { content: "{}" } }] }) } } },
      textToSpeech: createAiTextToSpeech({ provider: "mock" }),
      createPeer: (opts) => createAiMediaPeer({ iceServers: [], ...opts }),
      inviteTimeoutMs: 120,
      onIncomingCallTerminated: async (payload) => {
        terminatedNotifications.push(payload);
      },
    });

    try {
      const ringRes = await processScheduledAiCall(String(schedId), {
        workerId: "worker_ring_exp",
        aiMediaExecutor: executor,
      });
      assert.equal(ringRes.ok, true);
      assert.equal(ringRes.outcome, "ringing");

      const deadline = Date.now() + 2000;
      while (terminatedNotifications.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(terminatedNotifications.length, 1);
      assert.equal(terminatedNotifications[0].status, "missed");
      assert.equal(terminatedNotifications[0].reason, "timeout");
      assert.equal(terminatedNotifications[0].call.id, ringRes.callSession.id);
    } finally {
      await executor.shutdown();
      aiMediaBridge.clear();
      presenceRegistry.unregisterConnection("sock-alex-ring-exp");
      restoreIo();
      store.restore();
    }
  }
);

test(
  "aiMediaExecutor initiates scheduled AI call to offline push-reachable recipient cleanly",
  { timeout: 10000 },
  async () => {
    const senderId = new mongoose.Types.ObjectId();
    const recipientId = new mongoose.Types.ObjectId();
    const schedId = new mongoose.Types.ObjectId();
    const now = new Date();
    const store = createInMemoryStore({
      usersMap: new Map([
        [String(senderId), { _id: senderId, tag: "rishi", name: "Rishi" }],
        [String(recipientId), { _id: recipientId, tag: "alex", name: "Alex" }],
      ]),
      prefsMap: new Map([
        [
          String(recipientId),
          {
            userId: recipientId,
            aiCallsEnabled: true, optInConfirmedAt: new Date(),
            permissionMode: "anyone",
            allowedCategories: ["reminder", "check_in", "custom"],
            maxCallsPerDay: 5,
          },
        ],
      ]),
    });
    const createdCalls = [];
    const restoreIo = stubMethods(io, {
      to() {
        return { emit() {} };
      },
    });
    store.scheduledDocs.set(String(schedId), {
      _id: schedId,
      senderId,
      recipientId,
      senderTagSnapshot: "rishi",
      recipientTagSnapshot: "alex",
      status: "queued",
      leaseOwner: "worker_push_reach",
      leaseExpiresAt: new Date(now.getTime() + 60_000),
      attemptCount: 1,
      maxAttempts: 3,
      category: "reminder",
      timezone: "UTC",
      instructions: "Test scheduled AI call reaching offline push-enabled user.",
      aiAgent: { mode: "scripted_reminder", voiceId: "default" },
    });

    // Notice recipientId is NOT registered in presenceRegistry (offline)
    let pushReachChecks = 0;
    const executor = createAiMediaExecutor({
      io,
      presenceRegistry,
      aiMediaBridge,
      speechProvider: { async transcribe() { return ""; } },
      groqClient: { chat: { completions: { create: async () => ({ choices: [{ message: { content: "{}" } }] }) } } },
      textToSpeech: createAiTextToSpeech({ provider: "mock" }),
      createPeer: (opts) => createAiMediaPeer({ iceServers: [], ...opts }),
      inviteTimeoutMs: 250,
      isRecipientPushReachable: async (uid) => {
        pushReachChecks += 1;
        return String(uid) === String(recipientId);
      },
      onIncomingCallCreated: ({ call }) => createdCalls.push(call),
    });

    try {
      const res = await processScheduledAiCall(String(schedId), {
        workerId: "worker_push_reach",
        aiMediaExecutor: executor,
      });
      assert.equal(res.ok, true);
      assert.equal(res.outcome, "ringing");
      assert.equal(createdCalls.length, 1);
      assert.equal(createdCalls[0].calleeId, String(recipientId));
      assert.equal(pushReachChecks, 1, "aiMediaExecutor must not duplicate offline push reachability check");
    } finally {
      await executor.shutdown();
      aiMediaBridge.clear();
      restoreIo();
      store.restore();
    }
  }
);
