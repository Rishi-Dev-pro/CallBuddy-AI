const crypto = require("node:crypto");
const AiCallPreferences = require("../models/AiCallPreferences");
const CallSession = require("../models/CallSession");
const { transitionScheduledAiCall } = require("./aiCallScheduler");
const {
  createAiCallInvitation,
  expireSingleSessionIfDue,
  getCallInviteTimeoutMs,
  getSafeCallSession,
  markCallSessionConnected,
  terminateAiCallSession,
} = require("./callSessions");
const { createAiMediaPeer } = require("./aiMediaPeer");
const { createAiSpeechRecognition } = require("./aiSpeechRecognition");
const { createAiConversationEngine } = require("./aiConversationEngine");
const { createAiTextToSpeech } = require("./aiTextToSpeech");
const { createAiConversationSession } = require("./aiConversationSession");
const {
  captureTranscriptPolicyFromPreferences,
  createCallTranscriptRecorder,
} = require("./aiCallTranscripts");
const {
  redactSecrets,
  stripControlChars,
  truncateUtf16Safe,
} = require("./intelligence/safetyGuard");

const DEFAULT_MAX_CONCURRENT_MEDIA_SESSIONS = 5;
const DEFAULT_RETRY_BACKOFF_MS = 30_000;
const DEFAULT_MEDIA_CONNECT_TIMEOUT_MS = 20_000;

function sanitizeFailureReason(raw, fallback = "Scheduled AI call execution failed.") {
  const preBounded = truncateUtf16Safe(String(raw || fallback), 1600);
  const redacted = redactSecrets(stripControlChars(preBounded, { preserveNewlines: false }))
    .replace(/\s+/g, " ")
    .trim();
  return truncateUtf16Safe(redacted || fallback, 200).trim();
}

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
  intelligenceEngine = null,
  speechProvider = null,
  textToSpeech = null,
  maxConcurrentSessions,
  inviteTimeoutMs,
  connectTimeoutMs = DEFAULT_MEDIA_CONNECT_TIMEOUT_MS,
  maxCallDurationMs = 300_000,
  maxConversationTurns = 8,
  retryBackoffMs = DEFAULT_RETRY_BACKOFF_MS,
  transcriptFinalizeTimeoutMs = undefined,
  onExpiredCallSessions = null,
  onIncomingCallCreated = null,
  onIncomingCallTerminated = null,
  onCallSessionEnded = null,
  isRecipientPushReachable = null,
  createPeer = createAiMediaPeer,
  createSession = createAiConversationSession,
  logger = console,
} = {}) {
  const tts = textToSpeech || createAiTextToSpeech();
  const maxConcurrent = resolveMaxConcurrentMediaSessions(maxConcurrentSessions);
  const resolvedInviteTimeoutMs = inviteTimeoutMs || getCallInviteTimeoutMs();
  const activeRuns = new Map(); // slotKey (pendingKey or callId) -> run state

  function isAvailable() {
    const hasConfiguredSpeech = speechProvider
      ? typeof speechProvider.isAvailable === "function"
        ? speechProvider.isAvailable()
        : true
      : Boolean(groqClient && String(groqClient.apiKey || process.env.GROQ_API_KEY || "").trim());
    return Boolean(
      io &&
        presenceRegistry &&
        aiMediaBridge &&
        tts &&
        typeof tts.isAvailable === "function" &&
        tts.isAvailable() &&
        hasConfiguredSpeech
    );
  }

  function emitExpiredList(expiredSessions = []) {
    if (!Array.isArray(expiredSessions) || expiredSessions.length === 0) return;
    if (typeof onExpiredCallSessions === "function") {
      onExpiredCallSessions(expiredSessions);
      return;
    }
    for (const session of expiredSessions) {
      const safeCall = getSafeCallSession(session);
      const payload = {
        call: safeCall,
        status: "missed",
        reason: safeCall.endReason || "timeout",
      };
      if (safeCall.callerType === "ai") {
        aiMediaBridge.notifyEnded(payload);
      }
      if (safeCall.callerId) {
        io.to(`user:${safeCall.callerId}`).emit("call:ended", payload);
      }
      if (safeCall.calleeId) {
        io.to(`user:${safeCall.calleeId}`).emit("call:ended", payload);
      }
      onIncomingCallTerminated?.(payload);
    }
  }

  async function finalizeScheduledOutcome({
    scheduledId,
    fromStatus,
    toStatus,
    leaseOwner = null,
    patch = {},
    now = new Date(),
  }) {
    const sanitizedPatch = { ...patch };
    if (sanitizedPatch.failureReason !== undefined) {
      sanitizedPatch.failureReason = sanitizedPatch.failureReason
        ? sanitizeFailureReason(sanitizedPatch.failureReason)
        : "";
    }
    if (sanitizedPatch.outcome && typeof sanitizedPatch.outcome.summary === "string") {
      sanitizedPatch.outcome = {
        ...sanitizedPatch.outcome,
        summary: sanitizedPatch.outcome.summary.slice(0, 500),
      };
    }

    try {
      return await transitionScheduledAiCall({
        callId: String(scheduledId),
        fromStatus,
        toStatus,
        leaseOwner,
        patch: sanitizedPatch,
        now,
      });
    } catch (err) {
      logger?.error?.(
        `Failed to finalize ScheduledAiCall ${String(scheduledId)} (${fromStatus}->${toStatus}):`,
        sanitizeFailureReason(err?.message || err)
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
    const safeReason = sanitizeFailureReason(retryReason);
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
          failureReason: safeReason,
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
        failureReason: safeReason,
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
      const failRes = await finalizeScheduledOutcome({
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
      return {
        ok: false,
        outcome: failRes.ok ? "failed" : "lease_lost",
        scheduledCall: failRes.scheduledCall || scheduledDoc,
      };
    }

    // Reserve concurrency slot synchronously BEFORE async awaits to prevent TOCTOU overshoot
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

    const reservationKey = `pending_${scheduledId}_${crypto.randomBytes(4).toString("hex")}`;
    let mediaPeer = null;
    let conversationSession = null;
    let transcriptRecorder = null;
    let ringTimer = null;
    let connectTimer = null;
    let finalized = false;
    let shutdownRequested = false;
    let currentScheduledStatus = "initiating";
    let pendingFinalizationPromise = null;
    let endedHandlerPromise = null;
    let activeTransitionPromise = null;

    const releaseReservation = () => {
      activeRuns.delete(reservationKey);
    };

    activeRuns.set(reservationKey, {
      callId: reservationKey,
      scheduledId,
      recipientId,
      cleanup: async () => {
        shutdownRequested = true;
        finalized = true;
        releaseReservation();
      },
    });

    let sessionDoc;
    try {
      const presence = presenceRegistry?.getUserPresence?.(recipientId);
      const isPresenceReachable =
        presence &&
        ["online", "away", "in_call", "reconnecting"].includes(presence.status);
      let isPushReachable = false;
      if (!isPresenceReachable && typeof isRecipientPushReachable === "function") {
        try {
          isPushReachable = Boolean(await isRecipientPushReachable(recipientId));
        } catch {
          isPushReachable = false;
        }
      }
      if (!isPresenceReachable && !isPushReachable) {
        releaseReservation();
        return await handleRetryOrTerminal({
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
        // Avoid redundant preference + push subscription DB queries when we already evaluated offline push above
        isCalleePushReachable: !isPresenceReachable ? () => isPushReachable : isRecipientPushReachable,
        timeoutMs: resolvedInviteTimeoutMs,
        now,
      });

      if (inviteRes.expiredTransitions?.length) {
        emitExpiredList(inviteRes.expiredTransitions);
      }

      if (!inviteRes.ok) {
        releaseReservation();
        if (inviteRes.code === "USER_OFFLINE" || inviteRes.code === "CALLEE_BUSY") {
          return await handleRetryOrTerminal({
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

      sessionDoc = inviteRes.session;
    } catch (err) {
      releaseReservation();
      throw err;
    }

    const callId = String(sessionDoc._id);
    const safeCall = getSafeCallSession(sessionDoc);

    if (shutdownRequested || finalized) {
      releaseReservation();
      await terminateAiCallSession({
        callId,
        targetStatus: "ended",
        endReason: "server_shutdown",
        now: new Date(),
      }).catch(() => {});
      const earlyFail = await finalizeScheduledOutcome({
        scheduledId,
        fromStatus: "initiating",
        toStatus: "failed",
        leaseOwner: workerId,
        patch: {
          failureCode: "SERVER_SHUTDOWN",
          failureReason: "Call interrupted by server shutdown during invitation setup.",
          outcome: {
            summary: "Interrupted by server shutdown.",
            resultStatus: "failed",
            durationSeconds: 0,
          },
        },
        now: new Date(),
      });
      return {
        ok: false,
        outcome: "failed",
        scheduledCall: earlyFail.scheduledCall || scheduledDoc,
      };
    }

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
      releaseReservation();
      await terminateAiCallSession({
        callId,
        targetStatus: "ended",
        endReason: "lease_lost",
        now,
      }).catch(() => {});
      return { ok: false, outcome: "lease_lost", scheduledCall: scheduledDoc };
    }
    currentScheduledStatus = "ringing";

    if (shutdownRequested || finalized) {
      releaseReservation();
      await terminateAiCallSession({
        callId,
        targetStatus: "ended",
        endReason: "server_shutdown",
        now: new Date(),
      }).catch(() => {});
      const postRingFail = await finalizeScheduledOutcome({
        scheduledId,
        fromStatus: "ringing",
        toStatus: "failed",
        patch: {
          failureCode: "SERVER_SHUTDOWN",
          failureReason: "Call interrupted by server shutdown before ringing.",
          outcome: {
            summary: "Interrupted by server shutdown.",
            resultStatus: "failed",
            durationSeconds: 0,
          },
        },
        now: new Date(),
      });
      return {
        ok: false,
        outcome: "failed",
        scheduledCall: postRingFail.scheduledCall || ringTransition.scheduledCall || scheduledDoc,
      };
    }

    function clearTimers() {
      if (ringTimer) {
        clearTimeout(ringTimer);
        ringTimer = null;
      }
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
    }

    function emitTerminatedCallSession(session) {
      if (!session) return;
      const safeCall = getSafeCallSession(session);
      const payload = {
        call: safeCall,
        status: session.status,
        reason: safeCall.endReason || session.status || "ended",
      };
      io.to(`user:${recipientId}`).emit("call:ended", payload);
      if (
        session.status === "missed" ||
        session.status === "cancelled" ||
        session.status === "failed" ||
        session.status === "expired"
      ) {
        onIncomingCallTerminated?.(payload);
      }
      onCallSessionEnded?.(payload);
    }

    async function completeTerminalCleanup({
      fromStatus,
      toStatus,
      resultStatus,
      summary,
      durationSeconds = 0,
      failureCode = "",
      failureReason = "",
    }) {
      if (pendingFinalizationPromise) {
        return pendingFinalizationPromise;
      }
      finalized = true;
      clearTimers();
      aiMediaBridge.unregisterSession(callId);
      activeRuns.delete(callId);
      releaseReservation();

      pendingFinalizationPromise = finalizeScheduledOutcome({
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
      return pendingFinalizationPromise;
    }

    async function flushTranscriptIfEnabled({ interrupted = true } = {}) {
      if (transcriptRecorder && transcriptRecorder.isEnabled()) {
        await transcriptRecorder
          .flushAndFinalize({ interrupted })
          .catch((flushErr) => {
            logger?.error?.(
              `AI transcript flush error on call ${callId}:`,
              sanitizeFailureReason(flushErr?.message || flushErr)
            );
          });
      }
    }

    const runState = {
      callId,
      scheduledId,
      recipientId,
      cleanup: async (reason = "shutdown") => {
        shutdownRequested = true;
        if (endedHandlerPromise) {
          await endedHandlerPromise;
          return;
        }
        if (activeTransitionPromise) {
          finalized = true;
          await activeTransitionPromise.catch(() => {});
        }
        if (finalized) {
          if (pendingFinalizationPromise) {
            await pendingFinalizationPromise;
            return;
          }
          if (!conversationSession) {
            await flushTranscriptIfEnabled({ interrupted: true });
            await terminateAiCallSession({
              callId,
              targetStatus: "ended",
              endReason: reason,
            }).catch(() => {});
            await completeTerminalCleanup({
              fromStatus: currentScheduledStatus,
              toStatus: "failed",
              resultStatus: "failed",
              failureCode: "SERVER_SHUTDOWN",
              failureReason: `Call interrupted (${reason}).`,
              summary: "Interrupted by server shutdown.",
            });
          }
          return;
        }
        finalized = true;
        clearTimers();
        aiMediaBridge.unregisterSession(callId);
        activeRuns.delete(callId);
        releaseReservation();

        if (conversationSession && !conversationSession.isClosed()) {
          await conversationSession.finish(reason).catch((err) => {
            logger?.error?.(
              `AI session cleanup finish error on call ${callId}:`,
              sanitizeFailureReason(err?.message || err)
            );
          });
          if (endedHandlerPromise) {
            await endedHandlerPromise;
          } else if (pendingFinalizationPromise) {
            await pendingFinalizationPromise;
          }
          return;
        }
        if (endedHandlerPromise) {
          await endedHandlerPromise;
          return;
        }

        await flushTranscriptIfEnabled({ interrupted: true });
        await mediaPeer?.close?.().catch(() => {});
        const term = await terminateAiCallSession({
          callId,
          targetStatus: "ended",
          endReason: reason,
        }).catch((err) => {
          logger?.error?.(
            `AI CallSession terminate error on call ${callId}:`,
            sanitizeFailureReason(err?.message || err)
          );
          return { ok: false };
        });
        if (term.ok && !term.idempotent) {
          emitTerminatedCallSession(term.session);
        }
        await completeTerminalCleanup({
          fromStatus: currentScheduledStatus,
          toStatus: "failed",
          resultStatus: "failed",
          failureCode: "SERVER_SHUTDOWN",
          failureReason: `Call interrupted (${reason}).`,
          summary: "Interrupted by server shutdown.",
        });
      },
    };

    activeRuns.delete(reservationKey);
    activeRuns.set(callId, runState);

    // Ring timeout guard: recovers cleanly even if another sweep already marked CallSession "missed"
    ringTimer = setTimeout(() => {
      void (async () => {
        try {
          if (finalized || conversationSession) return;
          const expired = await expireSingleSessionIfDue(callId, new Date());
          if (expired) {
            emitTerminatedCallSession(expired);
            await completeTerminalCleanup({
              fromStatus: currentScheduledStatus,
              toStatus: "missed",
              resultStatus: "unanswered",
              summary: "Recipient did not answer the CallBuddy AI call.",
            });
            return;
          }
          const currentSession = await CallSession.findById(callId);
          if (currentSession && currentSession.status === "missed") {
            await completeTerminalCleanup({
              fromStatus: currentScheduledStatus,
              toStatus: "missed",
              resultStatus: "unanswered",
              summary: "Recipient did not answer the CallBuddy AI call.",
            });
          }
        } catch (err) {
          logger?.error?.(
            `AI ringTimer sweep error on call ${callId}:`,
            sanitizeFailureReason(err?.message || err)
          );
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

        activeTransitionPromise = finalizeScheduledOutcome({
          scheduledId,
          fromStatus: "ringing",
          toStatus: "active",
          now: new Date(),
        });
        const activeTrans = await activeTransitionPromise;
        activeTransitionPromise = null;
        if (activeTrans.ok) {
          currentScheduledStatus = "active";
        }
        if (finalized) {
          if (!pendingFinalizationPromise) {
            await terminateAiCallSession({
              callId,
              targetStatus: "ended",
              endReason: shutdownRequested ? "server_shutdown" : "hangup",
            }).catch(() => {});
            await completeTerminalCleanup({
              fromStatus: currentScheduledStatus,
              toStatus: "failed",
              resultStatus: "failed",
              failureCode: shutdownRequested ? "SERVER_SHUTDOWN" : "EARLY_TERMINATION",
              failureReason: shutdownRequested
                ? "Call interrupted during acceptance."
                : "AI call ended before conversation began.",
            });
          } else {
            aiMediaBridge.unregisterSession(callId);
            activeRuns.delete(callId);
            await pendingFinalizationPromise.catch(() => {});
          }
          return;
        }

        if (!activeTrans.ok) {
          const term = await terminateAiCallSession({
            callId,
            targetStatus: "ended",
            endReason: "schedule_cancelled",
          }).catch(() => ({ ok: false }));
          if (term.ok && !term.idempotent) {
            emitTerminatedCallSession(term.session);
          }
          await completeTerminalCleanup({
            fromStatus: currentScheduledStatus,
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
          if (finalized) return;

          const capturePolicy = captureTranscriptPolicyFromPreferences(prefs, new Date());
          transcriptRecorder = createCallTranscriptRecorder({
            callSessionId: callId,
            scheduledAiCallId: scheduledId,
            senderId: scheduledDoc.senderId ? String(scheduledDoc.senderId) : "",
            recipientId,
            capturePolicy,
            ...(transcriptFinalizeTimeoutMs !== undefined
              ? { finalizeTimeoutMs: transcriptFinalizeTimeoutMs }
              : {}),
            logger,
          });

          mediaPeer = createPeer();
          if (mediaPeer && typeof mediaPeer.close === "function") {
            const origPeerClose = mediaPeer.close.bind(mediaPeer);
            mediaPeer.close = async (...closeArgs) => {
              if (shutdownRequested) {
                await flushTranscriptIfEnabled({ interrupted: true });
              }
              return origPeerClose(...closeArgs);
            };
          }
          const stt = createAiSpeechRecognition({
            speechProvider,
            groqClient,
          });
          const engine = createAiConversationEngine({
            groqClient,
            intelligenceEngine,
            callId,
            actorUserId: scheduledDoc.senderId ? String(scheduledDoc.senderId) : "",
            subjectUserId: scheduledDoc.recipientId ? String(scheduledDoc.recipientId) : "",
            senderTag: scheduledDoc.senderTagSnapshot || safeCall.onBehalfOf?.tag || "",
            recipientTag: scheduledDoc.recipientTagSnapshot || safeCall.callee?.tag || "",
            mode: scheduledDoc.aiAgent?.mode || "scripted_reminder",
            category: scheduledDoc.category || "reminder",
            instructions: scheduledDoc.instructions,
            recordSummary: prefs?.recordSummary === true,
            recordTranscript: transcriptRecorder.isEnabled(),
            onTurnCommitted: transcriptRecorder.isEnabled()
              ? (turnEvt) => {
                  transcriptRecorder.enqueueTurn(turnEvt);
                }
              : null,
            maxTurns: maxConversationTurns,
          });

          conversationSession = createSession({
            callId,
            mediaPeer,
            speechRecognition: stt,
            conversationEngine: engine,
            textToSpeech: tts,
            voiceId: scheduledDoc.aiAgent?.voiceId || "default",
            isCallActive: () => !finalized && !shutdownRequested && currentScheduledStatus === "active",
            maxCallDurationMs,
          });

          mediaPeer.on("iceCandidate", (candidate) => {
            if (finalized) return;
            io.to(`user:${recipientId}`).emit("call:signal:ice-candidate", {
              callId,
              fromUserId: null,
              callerType: "ai",
              candidate,
            });
          });

          mediaPeer.on("error", (err) => {
            logger?.error?.(`AI media peer error on call ${callId}:`, {
              code: err?.code || "MEDIA_PEER_ERROR",
              message: sanitizeFailureReason(err?.message || err),
            });
          });

          conversationSession.on("error", (err) => {
            logger?.error?.(`AI conversation session error on call ${callId}:`, {
              code: err?.code || "AI_SESSION_ERROR",
              status: err?.status,
              message: sanitizeFailureReason(err?.message || err),
            });
          });

          if (connectTimeoutMs > 0) {
            connectTimer = setTimeout(() => {
              if (!finalized && conversationSession && !conversationSession.isClosed()) {
                void conversationSession
                  .finish(
                    "failed",
                    new Error("WebRTC media connection timed out before audio connected.")
                  )
                  .catch((err) => {
                    logger?.error?.(
                      `AI connectTimer finish error on call ${callId}:`,
                      sanitizeFailureReason(err?.message || err)
                    );
                  });
              }
            }, connectTimeoutMs);
            if (typeof connectTimer.unref === "function") {
              connectTimer.unref();
            }
          }

          let mediaConnected = false;
          let mediaConnectedAt = null;
          let markConnectedPromise = null;
          mediaPeer.once("connected", () => {
            mediaConnected = true;
            mediaConnectedAt = new Date();
            if (connectTimer) {
              clearTimeout(connectTimer);
              connectTimer = null;
            }
            markConnectedPromise = Promise.resolve(
              markCallSessionConnected({
                callId,
                connectedAt: mediaConnectedAt,
              })
            )
              .then((connectedDoc) => {
                if (finalized || !connectedDoc) return connectedDoc;
                const connectedIso = connectedDoc.connectedAt
                  ? new Date(connectedDoc.connectedAt).toISOString()
                  : mediaConnectedAt.toISOString();
                io.to(`user:${recipientId}`).emit("call:connected", {
                  call: getSafeCallSession(connectedDoc),
                  connectedAt: connectedIso,
                });
                return connectedDoc;
              })
              .catch((err) => {
                logger?.error?.(
                  `AI CallSession connectedAt update error on call ${callId}:`,
                  sanitizeFailureReason(err?.message || err)
                );
              });
          });

          conversationSession.on("aiState", (stateEvt) => {
            if (finalized) return;
            io.to(`user:${recipientId}`).emit("call:ai-state", stateEvt);
          });

          conversationSession.once("ended", (endResult = {}) => {
            endedHandlerPromise = (async () => {
              try {
                if (connectTimer) {
                  clearTimeout(connectTimer);
                  connectTimer = null;
                }
                if (markConnectedPromise) {
                  await markConnectedPromise;
                }

                let sessionEndReason = "ai_completed";
                if (endResult.reason === "failed") {
                  sessionEndReason = "media_error";
                } else if (endResult.reason === "unanswered") {
                  sessionEndReason = "unanswered";
                } else if (endResult.reason === "max_duration") {
                  sessionEndReason = "max_duration";
                } else if (
                  endResult.reason === "server_shutdown" ||
                  endResult.reason === "shutdown"
                ) {
                  sessionEndReason = "server_shutdown";
                } else if (endResult.reason === "hangup" || endResult.reason === "ended_inactive") {
                  sessionEndReason = "hangup";
                }

                const durationSeconds = Math.max(
                  0,
                  Math.round((endResult.durationMs || 0) / 1000)
                );

                await flushTranscriptIfEnabled({
                  interrupted:
                    endResult.reason === "failed" ||
                    endResult.reason === "server_shutdown" ||
                    endResult.reason === "shutdown" ||
                    endResult.reason === "hangup",
                });

                let term = { ok: false };
                try {
                  term = await terminateAiCallSession({
                    callId,
                    targetStatus: "ended",
                    endReason: sessionEndReason,
                    durationSeconds: mediaConnected ? durationSeconds : null,
                    connectedAt: mediaConnected ? mediaConnectedAt : null,
                  });
                  if (term.ok && !term.idempotent) {
                    emitTerminatedCallSession(term.session);
                  }
                } catch (err) {
                  logger?.error?.(
                    `AI terminateAiCallSession error on call ${callId}:`,
                    sanitizeFailureReason(err?.message || err)
                  );
                }

                let scheduleStatus = "completed";
                let resultStatus = endResult.resultStatus || "acknowledged";
                let failureCode = "";
                let failureReason = "";

                if (
                  endResult.reason === "failed" ||
                  endResult.reason === "server_shutdown" ||
                  endResult.reason === "shutdown"
                ) {
                  scheduleStatus = "failed";
                  resultStatus = "failed";
                  failureCode =
                    endResult.reason === "failed"
                      ? String(endResult.errorCode || "AI_MEDIA_FAILURE").slice(0, 64)
                      : "SERVER_SHUTDOWN";
                  failureReason = sanitizeFailureReason(
                    endResult.error,
                    endResult.reason === "failed"
                      ? "Audio media connection or synthesis failed."
                      : "Call interrupted by server shutdown."
                  );
                } else if (endResult.reason === "unanswered" && !endResult.userTurns) {
                  scheduleStatus = "completed";
                  resultStatus = "unanswered";
                }

                await completeTerminalCleanup({
                  fromStatus: currentScheduledStatus,
                  toStatus: scheduleStatus,
                  resultStatus,
                  summary: endResult.summary || "",
                  durationSeconds,
                  failureCode,
                  failureReason,
                });
              } catch (err) {
                logger?.error?.(
                  `AI ended handler unexpected error on call ${callId}:`,
                  sanitizeFailureReason(err?.message || err)
                );
                await completeTerminalCleanup({
                  fromStatus: currentScheduledStatus,
                  toStatus: "failed",
                  resultStatus: "failed",
                  failureCode: "AI_ENDED_HANDLER_ERROR",
                  failureReason: sanitizeFailureReason(err?.message || err),
                }).catch(() => {});
              }
            })();
          });

          const offer = await mediaPeer.createOffer();
          if (finalized) {
            await conversationSession.finish("cancelled_during_setup").catch(() => {});
            return;
          }

          io.to(`user:${recipientId}`).emit("call:signal:offer", {
            callId,
            fromUserId: null,
            callerType: "ai",
            description: offer,
          });
        } catch (err) {
          logger?.error?.(
            `AI media session startup error on call ${callId}:`,
            sanitizeFailureReason(err?.message || err)
          );
          if (conversationSession && !conversationSession.isClosed()) {
            await conversationSession.finish("failed", err).catch(() => {});
          } else {
            await flushTranscriptIfEnabled({ interrupted: true });
            await mediaPeer?.close?.().catch(() => {});
            const term = await terminateAiCallSession({
              callId,
              targetStatus: "ended",
              endReason: "media_error",
            }).catch((termErr) => {
              logger?.error?.(
                `AI startup cleanup CallSession error on call ${callId}:`,
                sanitizeFailureReason(termErr?.message || termErr)
              );
              return { ok: false };
            });
            if (term.ok && !term.idempotent) {
              emitTerminatedCallSession(term.session);
            }
            await completeTerminalCleanup({
              fromStatus: currentScheduledStatus,
              toStatus: "failed",
              resultStatus: "failed",
              failureCode: "AI_MEDIA_STARTUP_ERROR",
              failureReason: sanitizeFailureReason(
                err?.message,
                "Could not start WebRTC AI media peer."
              ),
            });
          }
        }
      },

      async onSignal({ type, description, candidate }) {
        if (finalized || !mediaPeer) return;
        if (type === "answer" && description) {
          await mediaPeer.acceptAnswer(description);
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

      async onCancelled() {
        if (finalized) return;
        clearTimers();
        aiMediaBridge.unregisterSession(callId);
        activeRuns.delete(callId);
        finalized = true;
      },

      async onEnded(evtPayload) {
        if (endedHandlerPromise) {
          await endedHandlerPromise;
          return;
        }
        if (activeTransitionPromise) {
          finalized = true;
          await activeTransitionPromise.catch(() => {});
        }
        if (finalized) {
          if (pendingFinalizationPromise) {
            await pendingFinalizationPromise;
            return;
          }
          if (!conversationSession) {
            const status = evtPayload?.status === "missed" ? "missed" : "failed";
            await completeTerminalCleanup({
              fromStatus: currentScheduledStatus,
              toStatus: status,
              resultStatus: status === "missed" ? "unanswered" : "failed",
              summary:
                status === "missed"
                  ? "Recipient did not answer the CallBuddy AI call."
                  : "AI call ended before conversation began.",
            });
          }
          return;
        }
        if (conversationSession) {
          await conversationSession.finish(evtPayload?.reason || "hangup").catch(() => {});
          if (endedHandlerPromise) {
            await endedHandlerPromise;
          }
          return;
        }
        const status = evtPayload?.status === "missed" ? "missed" : "failed";
        await completeTerminalCleanup({
          fromStatus: currentScheduledStatus,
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
    onIncomingCallCreated?.({ call: safeCall });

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
  sanitizeFailureReason,
  DEFAULT_MAX_CONCURRENT_MEDIA_SESSIONS,
  DEFAULT_MEDIA_CONNECT_TIMEOUT_MS,
};
