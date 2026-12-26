const AiCallPreferences = require("../models/AiCallPreferences");
const { transitionScheduledAiCall } = require("./aiCallScheduler");
const {
  createAiCallInvitation,
  expireSingleSessionIfDue,
  getCallInviteTimeoutMs,
  getSafeCallSession,
  terminateAiCallSession,
} = require("./callSessions");
const { createAiMediaPeer } = require("./aiMediaPeer");
const { createAiSpeechRecognition } = require("./aiSpeechRecognition");
const { createAiConversationEngine } = require("./aiConversationEngine");
const { createAiTextToSpeech } = require("./aiTextToSpeech");
const { createAiConversationSession } = require("./aiConversationSession");

const DEFAULT_MAX_CONCURRENT_MEDIA_SESSIONS = 5;
const DEFAULT_RETRY_BACKOFF_MS = 30_000;

function resolveMaxConcurrentMediaSessions(overrideVal) {
  const raw = Number(
    overrideVal !== undefined ? overrideVal : process.env.AI_MAX_CONCURRENT_MEDIA_SESSIONS
  );
  if (!Number.isFinite(raw) || raw < 1) {
    return DEFAULT_MAX_CONCURRENT_MEDIA_SESSIONS;
  }
  return Math.min(Math.round(raw), 50);
}

/**
 * Coordinates scheduled AI call execution from durable worker lease -> CallSession ring ->
 * live bidirectional WebRTC AI conversation session -> outcome persistence.
 */
function createAiMediaExecutor({
  io,
  presenceRegistry,
  aiMediaBridge,
  groqClient,
  speechProvider = null,
  textToSpeech = null,
  maxConcurrentSessions,
  inviteTimeoutMs,
  maxCallDurationMs = 300_000,
  maxConversationTurns = 8,
  retryBackoffMs = DEFAULT_RETRY_BACKOFF_MS,
  createPeer = createAiMediaPeer,
  createSession = createAiConversationSession,
  logger = console,
} = {}) {
  const tts = textToSpeech || createAiTextToSpeech();
  const maxConcurrent = resolveMaxConcurrentMediaSessions(maxConcurrentSessions);
  const resolvedInviteTimeoutMs = inviteTimeoutMs || getCallInviteTimeoutMs();
  const activeRuns = new Map(); // callId -> run state

  function isAvailable() {
    return Boolean(
      io &&
        presenceRegistry &&
        aiMediaBridge &&
        tts &&
        typeof tts.isAvailable === "function" &&
        tts.isAvailable() &&
        (groqClient || speechProvider)
    );
  }

  async function finalizeScheduledOutcome({
    scheduledId,
    fromStatus,
    toStatus,
    leaseOwner = null,
    patch = {},
    now = new Date(),
  }) {
    try {
      return await transitionScheduledAiCall({
        callId: String(scheduledId),
        fromStatus,
        toStatus,
        leaseOwner,
        patch,
        now,
      });
    } catch (err) {
      logger?.error?.(
        `Failed to finalize ScheduledAiCall ${String(scheduledId)} (${fromStatus}->${toStatus}):`,
        err?.message || err
      );
      return { ok: false };
    }
  }

  async function handleRetryOrTerminal({
    scheduledDoc,
    workerId,
    now,
    retryCode,
    retryReason,
    terminalStatus,
    terminalOutcomeStatus,
    terminalSummary,
  }) {
    if ((scheduledDoc.attemptCount || 0) < (scheduledDoc.maxAttempts || 3)) {
      const nextRetryAt = new Date(now.getTime() + retryBackoffMs);
      const retryRes = await finalizeScheduledOutcome({
        scheduledId: scheduledDoc._id,
        fromStatus: "initiating",
        toStatus: "scheduled",
        leaseOwner: workerId,
        patch: {
          nextRetryAt,
          failureCode: retryCode,
          failureReason: retryReason,
        },
        now,
      });
      return {
        ok: false,
        outcome: retryRes.ok ? "retry_scheduled" : "lease_lost",
        scheduledCall: retryRes.scheduledCall || scheduledDoc,
      };
    }

    const endRes = await finalizeScheduledOutcome({
      scheduledId: scheduledDoc._id,
      fromStatus: "initiating",
      toStatus: terminalStatus,
      leaseOwner: workerId,
      patch: {
        failureCode: retryCode,
        failureReason: retryReason,
        outcome: {
          summary: terminalSummary,
          resultStatus: terminalOutcomeStatus,
          durationSeconds: 0,
        },
      },
      now,
    });
    return {
      ok: false,
      outcome: endRes.ok ? terminalStatus : "lease_lost",
      scheduledCall: endRes.scheduledCall || scheduledDoc,
    };
  }

  async function initiateScheduledCall(scheduledDoc, { workerId, now = new Date() } = {}) {
    const scheduledId = String(scheduledDoc._id);
    const recipientId = String(scheduledDoc.recipientId);

    if (!isAvailable()) {
      return finalizeScheduledOutcome({
        scheduledId,
        fromStatus: "initiating",
        toStatus: "failed",
        leaseOwner: workerId,
        patch: {
          failureCode: "AI_MEDIA_AGENT_UNAVAILABLE",
          failureReason: "AI speech/TTS media components are not configured.",
          outcome: {
            summary: "AI media executor unavailable.",
            resultStatus: "failed",
            durationSeconds: 0,
          },
        },
        now,
      });
    }

    if (activeRuns.size >= maxConcurrent) {
      return handleRetryOrTerminal({
        scheduledDoc,
        workerId,
        now,
        retryCode: "MEDIA_CAPACITY_BUSY",
        retryReason: `Server reached max concurrent AI calls (${maxConcurrent}).`,
        terminalStatus: "failed",
        terminalOutcomeStatus: "failed",
        terminalSummary: "Could not start call due to server media concurrency capacity.",
      });
    }

    const presence = presenceRegistry?.getUserPresence?.(recipientId);
    if (!presence || presence.status !== "online") {
      return handleRetryOrTerminal({
        scheduledDoc,
        workerId,
        now,
        retryCode: "RECIPIENT_OFFLINE",
        retryReason: "Recipient has no connected CallBuddy devices online.",
        terminalStatus: "missed",
        terminalOutcomeStatus: "unanswered",
        terminalSummary: "Recipient was offline when scheduled call attempts ran.",
      });
    }

    const inviteRes = await createAiCallInvitation({
      scheduledAiCallId: scheduledDoc._id,
      onBehalfOfUserId: scheduledDoc.senderId,
      recipientUserId: scheduledDoc.recipientId,
      aiAgent: scheduledDoc.aiAgent,
      presenceRegistry,
      timeoutMs: resolvedInviteTimeoutMs,
      now,
    });

    if (!inviteRes.ok) {
      if (inviteRes.code === "USER_OFFLINE" || inviteRes.code === "CALLEE_BUSY") {
        return handleRetryOrTerminal({
          scheduledDoc,
          workerId,
          now,
          retryCode: inviteRes.code,
          retryReason: inviteRes.error,
          terminalStatus: "missed",
          terminalOutcomeStatus: "unanswered",
          terminalSummary: inviteRes.error,
        });
      }
      const failRes = await finalizeScheduledOutcome({
        scheduledId,
        fromStatus: "initiating",
        toStatus: "failed",
        leaseOwner: workerId,
        patch: {
          failureCode: inviteRes.code || "INVITE_FAILED",
          failureReason: inviteRes.error || "Could not create AI call invitation.",
          outcome: {
            summary: inviteRes.error || "Failed to initiate AI call.",
            resultStatus: "failed",
            durationSeconds: 0,
          },
        },
        now,
      });
      return {
        ok: false,
        outcome: failRes.ok ? "failed" : "lease_lost",
        scheduledCall: failRes.scheduledCall || scheduledDoc,
      };
    }

    const sessionDoc = inviteRes.session;
    const callId = String(sessionDoc._id);
    const safeCall = getSafeCallSession(sessionDoc);

    const ringTransition = await finalizeScheduledOutcome({
      scheduledId,
      fromStatus: "initiating",
      toStatus: "ringing",
      leaseOwner: workerId,
      patch: {
        callSessionId: sessionDoc._id,
        executedAt: now,
      },
      now,
    });

    if (!ringTransition.ok) {
      await terminateAiCallSession({
        callId,
        targetStatus: "ended",
        endReason: "lease_lost",
        now,
      });
      return { ok: false, outcome: "lease_lost", scheduledCall: scheduledDoc };
    }

    let mediaPeer = null;
    let conversationSession = null;
    let ringTimer = null;
    let finalized = false;

    const runState = {
      callId,
      scheduledId,
      recipientId,
      cleanup: async (reason = "shutdown") => {
        if (ringTimer) {
          clearTimeout(ringTimer);
          ringTimer = null;
        }
        aiMediaBridge.unregisterSession(callId);
        activeRuns.delete(callId);
        if (conversationSession && !conversationSession.isClosed()) {
          await conversationSession.finish(reason);
        } else {
          const term = await terminateAiCallSession({
            callId,
            targetStatus: "ended",
            endReason: reason,
          });
          if (term.ok && !term.idempotent) {
            io.to(`user:${recipientId}`).emit("call:ended", {
              call: getSafeCallSession(term.session),
              status: term.session.status,
              reason: term.session.endReason || reason,
            });
          }
          await mediaPeer?.close?.();
        }
      },
    };
    activeRuns.set(callId, runState);

    async function completeTerminalCleanup({
      fromStatus,
      toStatus,
      resultStatus,
      summary,
      durationSeconds = 0,
      failureCode = "",
      failureReason = "",
    }) {
      if (finalized) return;
      finalized = true;
      if (ringTimer) {
        clearTimeout(ringTimer);
        ringTimer = null;
      }
      aiMediaBridge.unregisterSession(callId);
      activeRuns.delete(callId);

      await finalizeScheduledOutcome({
        scheduledId,
        fromStatus,
        toStatus,
        patch: {
          failureCode,
          failureReason,
          outcome: {
            summary: summary || "",
            resultStatus,
            durationSeconds,
          },
        },
        now: new Date(),
      });
    }

    // Ring timeout guard in case sweep interval hasn't fired yet
    ringTimer = setTimeout(() => {
      void (async () => {
        if (finalized || conversationSession) return;
        const expired = await expireSingleSessionIfDue(callId, new Date());
        if (expired) {
          io.to(`user:${recipientId}`).emit("call:ended", {
            call: getSafeCallSession(expired),
            status: "missed",
            reason: "timeout",
          });
          await completeTerminalCleanup({
            fromStatus: "ringing",
            toStatus: "missed",
            resultStatus: "unanswered",
            summary: "Recipient did not answer the CallBuddy AI call.",
          });
        }
      })();
    }, resolvedInviteTimeoutMs + 1000);
    if (typeof ringTimer.unref === "function") {
      ringTimer.unref();
    }

    aiMediaBridge.registerSession(callId, {
      async onAccepted() {
        if (finalized || conversationSession) return;
        if (ringTimer) {
          clearTimeout(ringTimer);
          ringTimer = null;
        }

        const activeTrans = await finalizeScheduledOutcome({
          scheduledId,
          fromStatus: "ringing",
          toStatus: "active",
          now: new Date(),
        });
        if (!activeTrans.ok) {
          await terminateAiCallSession({
            callId,
            targetStatus: "ended",
            endReason: "schedule_cancelled",
          });
          await completeTerminalCleanup({
            fromStatus: "ringing",
            toStatus: "failed",
            resultStatus: "failed",
            failureCode: "INVALID_STATE_TRANSITION",
            failureReason: "Scheduled call could not enter active state after accept.",
          });
          return;
        }

        try {
          const prefs = await AiCallPreferences.findOne({
            userId: scheduledDoc.recipientId,
          }).lean();

          mediaPeer = createPeer();
          const stt = createAiSpeechRecognition({
            speechProvider,
            groqClient,
          });
          const engine = createAiConversationEngine({
            groqClient,
            senderTag: scheduledDoc.senderTagSnapshot || safeCall.onBehalfOf?.tag || "",
            recipientTag: scheduledDoc.recipientTagSnapshot || safeCall.callee?.tag || "",
            mode: scheduledDoc.aiAgent?.mode || "scripted_reminder",
            category: scheduledDoc.category || "reminder",
            instructions: scheduledDoc.instructions,
            recordSummary: Boolean(prefs?.recordSummary),
            maxTurns: maxConversationTurns,
          });

          conversationSession = createSession({
            callId,
            mediaPeer,
            speechRecognition: stt,
            conversationEngine: engine,
            textToSpeech: tts,
            voiceId: scheduledDoc.aiAgent?.voiceId || "default",
            maxCallDurationMs,
          });

          mediaPeer.on("iceCandidate", (candidate) => {
            io.to(`user:${recipientId}`).emit("call:signal:ice-candidate", {
              callId,
              fromUserId: null,
              callerType: "ai",
              candidate,
            });
          });

          conversationSession.on("aiState", (stateEvt) => {
            io.to(`user:${recipientId}`).emit("call:ai-state", stateEvt);
          });

          conversationSession.once("ended", async (endResult) => {
            const term = await terminateAiCallSession({
              callId,
              targetStatus: "ended",
              endReason: endResult.reason === "unanswered" ? "unanswered" : "ai_completed",
            });
            if (term.ok && !term.idempotent) {
              io.to(`user:${recipientId}`).emit("call:ended", {
                call: getSafeCallSession(term.session),
                status: "ended",
                reason: term.session.endReason || endResult.reason || "ai_completed",
              });
            }

            const durationSeconds = Math.max(0, Math.round((endResult.durationMs || 0) / 1000));
            const failedBeforeStart =
              endResult.reason === "failed" && durationSeconds === 0 && !endResult.userTurns;

            await completeTerminalCleanup({
              fromStatus: "active",
              toStatus: failedBeforeStart ? "failed" : "completed",
              resultStatus: failedBeforeStart
                ? "failed"
                : endResult.resultStatus || "acknowledged",
              summary: endResult.summary || "",
              durationSeconds,
              failureCode: failedBeforeStart ? "AI_MEDIA_FAILURE" : "",
              failureReason: failedBeforeStart ? endResult.error || "Media connection failed." : "",
            });
          });

          const offer = await mediaPeer.createOffer();
          io.to(`user:${recipientId}`).emit("call:signal:offer", {
            callId,
            fromUserId: null,
            callerType: "ai",
            description: offer,
          });
        } catch (err) {
          logger?.error?.(`AI media session startup error on call ${callId}:`, err?.message || err);
          if (conversationSession && !conversationSession.isClosed()) {
            await conversationSession.finish("failed", err);
          } else {
            await terminateAiCallSession({
              callId,
              targetStatus: "ended",
              endReason: "media_error",
            });
            await mediaPeer?.close?.();
            await completeTerminalCleanup({
              fromStatus: "active",
              toStatus: "failed",
              resultStatus: "failed",
              failureCode: "AI_MEDIA_STARTUP_ERROR",
              failureReason: err?.message || "Could not start WebRTC AI media peer.",
            });
          }
        }
      },

      async onSignal({ type, description, candidate }) {
        if (finalized || !mediaPeer) return;
        if (type === "answer" && description) {
          await mediaPeer.acceptAnswer(description);
        } else if (type === "offer" && description) {
          const answer = await mediaPeer.acceptOffer(description);
          io.to(`user:${recipientId}`).emit("call:signal:answer", {
            callId,
            fromUserId: null,
            callerType: "ai",
            description: answer,
          });
        } else if (type === "ice-candidate" && candidate) {
          await mediaPeer.addIceCandidate(candidate);
        }
      },

      async onRejected(evtPayload) {
        if (finalized) return;
        await completeTerminalCleanup({
          fromStatus: "ringing",
          toStatus: "rejected",
          resultStatus: "declined",
          summary: `Recipient declined CallBuddy AI call (${evtPayload?.reason || "declined"}).`,
        });
      },

      async onEnded(evtPayload) {
        if (finalized) return;
        if (conversationSession) {
          await conversationSession.finish(evtPayload?.reason || "hangup");
          return;
        }
        const status = evtPayload?.status === "missed" ? "missed" : "failed";
        await completeTerminalCleanup({
          fromStatus: "ringing",
          toStatus: status,
          resultStatus: status === "missed" ? "unanswered" : "failed",
          summary:
            status === "missed"
              ? "Recipient did not answer the CallBuddy AI call."
              : "AI call ended before conversation began.",
        });
      },
    });

    io.to(`user:${recipientId}`).emit("call:incoming", { call: safeCall });

    return {
      ok: true,
      outcome: "ringing",
      callSession: safeCall,
      scheduledCall: ringTransition.scheduledCall || scheduledDoc,
    };
  }

  async function shutdown() {
    const runs = Array.from(activeRuns.values());
    await Promise.allSettled(runs.map((run) => run.cleanup("server_shutdown")));
    activeRuns.clear();
  }

  return {
    isAvailable,
    initiateScheduledCall,
    shutdown,
    activeCount: () => activeRuns.size,
    maxConcurrent,
  };
}

module.exports = {
  createAiMediaExecutor,
  resolveMaxConcurrentMediaSessions,
  DEFAULT_MAX_CONCURRENT_MEDIA_SESSIONS,
};
