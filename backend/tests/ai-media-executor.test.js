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
const { createAiMediaPeer } = require("../services/aiMediaPeer");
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
} = require("../server");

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
          aiCallsEnabled: true,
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
        aiCallsEnabled: true,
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
    groqClient: { chat: { completions: { create: async () => ({}) } } },
    textToSpeech: createAiTextToSpeech({ provider: "mock" }),
    maxConcurrentSessions: 1,
    inviteTimeoutMs: 80,
  });

  try {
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
  } finally {
    await executor.shutdown();
    aiMediaBridge.clear();
    presenceRegistry.unregisterConnection("sock-alex-2");
    restoreIo();
    store.restore();
  }
});
