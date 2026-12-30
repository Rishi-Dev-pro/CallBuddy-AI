const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const { createAiAudioInput } = require("./aiAudioInput");
const { createAiAudioOutput } = require("./aiAudioOutput");
const {
  redactSecrets,
  stripControlChars,
  truncateUtf16Safe,
} = require("./intelligence/safetyGuard");

const DEFAULT_MAX_CALL_DURATION_MS = 300000; // 5 minutes
const DEFAULT_MAX_SILENCE_PROMPTS = 2;

function createSessionAbortError(reason = "cancelled") {
  const err = new Error(`Cancelled due to ${reason}`);
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  return err;
}

function isAbortLikeError(err) {
  return Boolean(
    err &&
      (err.name === "AbortError" ||
        err.code === "ABORT_ERR" ||
        err.code === "LLM_ABORTED" ||
        err.code === "TTS_ABORTED" ||
        err.code === "STT_ABORTED")
  );
}

function sanitizeSafeErrorText(errOrMessage, maxChars = 200) {
  const raw =
    typeof errOrMessage === "string" ? errOrMessage : String(errOrMessage?.message || errOrMessage || "");
  const boundedRaw = truncateUtf16Safe(raw, Math.max(maxChars * 4, 1600));
  const clean = redactSecrets(stripControlChars(boundedRaw, { preserveNewlines: false }))
    .replace(/\s+/g, " ")
    .trim();
  return truncateUtf16Safe(clean, maxChars).trim();
}

/**
 * Maps internal session substates onto frontend-compatible `aiState` state tokens
 * while preserving explicit granular `detailState` & `turnLifecycle` telemetry.
 */
function toPublicAiState(detailState) {
  switch (detailState) {
    case "speaking":
    case "tts_synthesizing":
      return "speaking";
    case "thinking":
    case "transcribing":
      return "thinking";
    case "ended":
    case "ending":
      return "ended";
    case "interrupted":
    case "listening":
    case "idle":
    case "connecting":
    default:
      return "listening";
  }
}

/**
 * Orchestrates one live bidirectional AI voice session over WebRTC audio:
 * aiMediaPeer <-> aiAudioInput <-> STT <-> ConversationEngine <-> TTS <-> aiAudioOutput.
 */
function createAiConversationSession({
  callId,
  mediaPeer,
  speechRecognition,
  conversationEngine,
  textToSpeech,
  voiceId = "default",
  audioInput = null,
  audioOutput = null,
  isCallActive = () => true,
  maxCallDurationMs = DEFAULT_MAX_CALL_DURATION_MS,
  maxSilencePrompts = DEFAULT_MAX_SILENCE_PROMPTS,
  audioInputOptions = {},
  audioOutputOptions = {},
} = {}) {
  const emitter = new EventEmitter();
  const safeCallId =
    stripControlChars(String(callId || ""), { preserveNewlines: false }).trim() || "unknown";

  const input =
    audioInput ||
    createAiAudioInput({
      enableSilenceTimer: true,
      noResponseTimeoutMs: 12000,
      ...audioInputOptions,
    });

  const output =
    audioOutput ||
    createAiAudioOutput({
      sendOpusFrame: (opusBuf, meta) => {
        if (!mediaPeer || typeof mediaPeer.sendOpusFrame !== "function") {
          return false;
        }
        return mediaPeer.sendOpusFrame(opusBuf, meta) !== false;
      },
      ...audioOutputOptions,
    });

  let closed = false;
  let started = false;
  let turnGeneration = 0;
  let activeTurn = null;
  let durationTimer = null;
  let silencePromptCount = 0;
  let startTimeMs = null;
  let currentPublicState = "connecting";
  let currentDetailState = "connecting";
  let activeOutputFailureReason = null;

  function createTurnId() {
    return `turn_${crypto.randomUUID()}`;
  }

  function emitTurnLifecycle(turnId, stage, extra = {}) {
    emitter.emit("turnLifecycle", {
      callId,
      turnId,
      stage,
      timestamp: Date.now(),
      ...extra,
    });
  }

  function emitCancelledBeforePlayback(turnMeta, text, reason) {
    if (!turnMeta || turnMeta.playbackStarted || turnMeta.cancelledRecorded) {
      return false;
    }
    turnMeta.cancelledRecorded = true;
    const recorded = conversationEngine?.recordCancelledTurn?.({
      turnId: turnMeta.turnId,
      role: "assistant",
      content: text || "",
      reason: reason || "cancelled_before_playback",
    });
    if (recorded !== false) {
      emitTurnLifecycle(turnMeta.turnId, "cancelled_before_playback", {
        reason: reason || "cancelled_before_playback",
        playbackConfirmed: false,
      });
      return true;
    }
    return false;
  }

  function emitAiState(detailState, extra = {}) {
    const publicState = toPublicAiState(detailState);
    currentPublicState = publicState;
    currentDetailState = detailState;
    emitter.emit("aiState", {
      callId,
      state: publicState,
      detailState,
      ...extra,
    });
  }

  function safeEmitSessionError(err) {
    if (emitter.listenerCount("error") > 0) {
      emitter.emit("error", err);
    } else {
      console.error(`AI conversation session error (${safeCallId}):`, {
        code: err?.code
          ? stripControlChars(String(err.code), { preserveNewlines: false }).slice(0, 64)
          : undefined,
        status: err?.status,
        message: sanitizeSafeErrorText(err, 200),
      });
    }
  }

  function isTurnCurrent(gen, turnId, controller) {
    return (
      !closed &&
      Boolean(isCallActive()) &&
      gen === turnGeneration &&
      activeTurn?.turnId === turnId &&
      !controller?.signal?.aborted
    );
  }

  function cancelInFlightOutput(reason = "barge_in") {
    turnGeneration += 1;
    const prevTurn = activeTurn;
    activeTurn = null;

    if (prevTurn) {
      prevTurn.cancelledReason = reason;
      if (prevTurn.controller && !prevTurn.controller.signal.aborted) {
        prevTurn.controller.abort(createSessionAbortError(reason));
      }
      if (prevTurn.pendingReply && !prevTurn.playbackStarted) {
        emitCancelledBeforePlayback(
          prevTurn,
          prevTurn.pendingReply.reply || "",
          activeOutputFailureReason || "cancelled_before_playback"
        );
        prevTurn.pendingReply = null;
      } else if (prevTurn.pendingReply && prevTurn.playbackStarted) {
        const syncedFramesSent = Number(prevTurn.framesSent || 1);
        const syncedTotalFrames = Number(prevTurn.totalFrames || syncedFramesSent);
        const isOutputErr = Boolean(activeOutputFailureReason);
        const nextStatus = isOutputErr ? "failed" : "playback_interrupted";
        conversationEngine?.commitAssistantTurn?.({
          turnId: prevTurn.turnId,
          reply: prevTurn.pendingReply.reply || "",
          shouldEndCall: Boolean(prevTurn.pendingReply.shouldEndCall),
          outcomeStatus: prevTurn.pendingReply.outcomeStatus || "",
          summary: prevTurn.pendingReply.summary || "",
          deliveryStatus: nextStatus,
          playbackConfirmed: false,
          framesSent: syncedFramesSent,
          totalFrames: syncedTotalFrames,
        });
        if (isOutputErr) {
          emitTurnLifecycle(prevTurn.turnId, "failed", {
            framesSent: syncedFramesSent,
            totalFrames: syncedTotalFrames,
            playbackConfirmed: false,
          });
        }
        prevTurn.pendingReply = null;
      }
    }

    output.interrupt(reason, prevTurn?.turnId || null);
    input.setAssistantSpeaking(false);
    return Boolean(prevTurn);
  }

  async function speakText(turnMeta, { replyPayload, emitTranscript = true } = {}) {
    const { turnId, gen, controller } = turnMeta;
    const text = replyPayload?.reply || "";
    if (!isTurnCurrent(gen, turnId, controller) || !text) {
      if (text) {
        emitCancelledBeforePlayback(turnMeta, text, "cancelled_before_playback");
      }
      return { completed: false, interrupted: true, cancelledBeforePlayback: true };
    }

    try {
      turnMeta.stage = "tts_synthesizing";
      emitTurnLifecycle(turnId, "tts_synthesizing", { playbackConfirmed: false });
      emitAiState("tts_synthesizing", { turnId, textPreviewLength: text.length });

      const synth = await textToSpeech.synthesizeSpeech(text, {
        voiceId,
        signal: controller.signal,
      });

      if (!isTurnCurrent(gen, turnId, controller) || !synth?.wavBuffer) {
        emitCancelledBeforePlayback(
          turnMeta,
          text,
          !isCallActive() ? "call_inactive_before_playback" : "cancelled_before_playback"
        );
        turnMeta.pendingReply = null;
        return { completed: false, interrupted: true, cancelledBeforePlayback: true };
      }

      turnMeta.stage = "speaking";
      input.setAssistantSpeaking(true);
      emitAiState("speaking", { turnId, textPreviewLength: text.length });

      const playback = await output.playWav(synth.wavBuffer, {
        turnId,
        signal: controller.signal,
        onFrameSent: ({ framesSent, totalFrames }) => {
          turnMeta.framesSent = framesSent;
          turnMeta.totalFrames = totalFrames;
        },
        onFirstFrameSent: ({ totalFrames }) => {
          turnMeta.playbackStarted = true;
          turnMeta.framesSent = Math.max(1, Number(turnMeta.framesSent || 0));
          turnMeta.totalFrames = totalFrames;
          conversationEngine?.commitAssistantTurn?.({
            turnId,
            reply: text,
            shouldEndCall: Boolean(replyPayload?.shouldEndCall),
            outcomeStatus: replyPayload?.outcomeStatus || "",
            summary: replyPayload?.summary || "",
            deliveryStatus: "playback_started",
            playbackConfirmed: false,
            framesSent: 1,
            totalFrames,
          });
          emitTurnLifecycle(turnId, "playback_started", {
            totalFrames,
            playbackConfirmed: false,
          });
        },
      });

      if (!closed && gen === turnGeneration) {
        input.setAssistantSpeaking(false);
      }

      const framesSent = Number(playback?.framesSent || 0);
      const totalFrames = Number(playback?.totalFrames || 0);

      if (framesSent === 0) {
        emitCancelledBeforePlayback(
          turnMeta,
          text,
          playback?.reason || "cancelled_before_playback"
        );
        turnMeta.pendingReply = null;
        return {
          completed: false,
          interrupted: Boolean(playback?.interrupted),
          cancelledBeforePlayback: true,
          error: playback?.error || null,
        };
      }

      const deliveryStatus = playback?.interrupted
        ? "playback_interrupted"
        : playback?.error
        ? "failed"
        : "playback_submitted";

      const alreadyFinalizedOnError = Boolean(playback?.error && turnMeta.pendingReply === null);
      conversationEngine?.commitAssistantTurn?.({
        turnId,
        reply: text,
        shouldEndCall: Boolean(replyPayload?.shouldEndCall),
        outcomeStatus: replyPayload?.outcomeStatus || "",
        summary: replyPayload?.summary || "",
        deliveryStatus,
        playbackConfirmed: false,
        framesSent,
        totalFrames,
      });
      // Clear pendingReply BEFORE emitting synchronous events so downstream listeners cannot downgrade this turn
      turnMeta.pendingReply = null;

      if (!alreadyFinalizedOnError) {
        emitTurnLifecycle(turnId, deliveryStatus, {
          framesSent,
          totalFrames,
          playbackConfirmed: false,
        });
      }

      if (
        emitTranscript &&
        !closed &&
        (deliveryStatus === "playback_submitted" || deliveryStatus === "playback_interrupted")
      ) {
        emitter.emit("transcript", {
          callId,
          turnId,
          speaker: "ai",
          text,
          deliveryStatus,
          playbackConfirmed: false,
          framesSent,
          totalFrames,
        });
      }

      if (!closed && gen === turnGeneration && !playback?.interrupted && !playback?.closed && !playback?.error) {
        emitAiState("listening");
      }

      return {
        completed: !playback?.interrupted && !playback?.closed && !playback?.error,
        interrupted: Boolean(playback?.interrupted),
        cancelledBeforePlayback: false,
        error: playback?.error || null,
      };
    } catch (err) {
      if (gen === turnGeneration) {
        input.setAssistantSpeaking(false);
      }
      if (isAbortLikeError(err) || !isTurnCurrent(gen, turnId, controller)) {
        emitCancelledBeforePlayback(
          turnMeta,
          text,
          !isCallActive() ? "call_inactive_before_playback" : "cancelled_before_playback"
        );
        turnMeta.pendingReply = null;
        return { completed: false, interrupted: true, cancelledBeforePlayback: true };
      }
      emitCancelledBeforePlayback(turnMeta, text, err?.code || "tts_failed");
      turnMeta.pendingReply = null;
      throw err;
    }
  }

  async function handleInactiveTerminationIfNeeded(turnMeta) {
    if (!closed && !isCallActive()) {
      if (turnMeta?.pendingReply && !turnMeta.playbackStarted) {
        emitCancelledBeforePlayback(
          turnMeta,
          turnMeta.pendingReply.reply || "",
          "call_inactive_before_playback"
        );
        turnMeta.pendingReply = null;
      }
      await finish("ended_inactive");
      return true;
    }
    return false;
  }

  async function handleStart() {
    if (started || closed) return;
    if (!isCallActive()) {
      await finish("ended_inactive");
      return;
    }
    started = true;
    startTimeMs = Date.now();

    if (maxCallDurationMs > 0) {
      durationTimer = setTimeout(() => {
        void finish("max_duration");
      }, maxCallDurationMs);
      if (typeof durationTimer.unref === "function") {
        durationTimer.unref();
      }
    }

    const gen = ++turnGeneration;
    const turnId = createTurnId();
    const controller = new AbortController();
    const turnMeta = {
      turnId,
      gen,
      controller,
      stage: "thinking",
      pendingReply: null,
      playbackStarted: false,
      cancelledRecorded: false,
    };
    activeTurn = turnMeta;

    try {
      emitAiState("thinking", { turnId });
      const opening = await conversationEngine.generateOpeningTurn({
        signal: controller.signal,
        deferCommit: true,
        turnId,
      });

      if (opening?.reply) {
        turnMeta.pendingReply = opening;
      }

      if (await handleInactiveTerminationIfNeeded(turnMeta)) {
        return;
      }

      if (closed || gen !== turnGeneration || activeTurn !== turnMeta || !opening?.reply) {
        if (opening?.reply) {
          emitCancelledBeforePlayback(turnMeta, opening.reply, "cancelled_before_playback");
          turnMeta.pendingReply = null;
        }
        return;
      }

      const spoken = await speakText(turnMeta, {
        replyPayload: opening,
        emitTranscript: false,
      });
      turnMeta.pendingReply = null;

      if (await handleInactiveTerminationIfNeeded(turnMeta)) {
        return;
      }

      if (spoken.error && !closed && gen === turnGeneration) {
        const audioErr = new Error(spoken.error);
        audioErr.code = "AI_MEDIA_FAILURE";
        safeEmitSessionError(audioErr);
        await finish("failed", audioErr);
        return;
      }
      if (spoken.completed && opening.shouldEndCall && !closed && gen === turnGeneration) {
        await finish("completed");
      }
    } catch (err) {
      if (await handleInactiveTerminationIfNeeded(turnMeta)) {
        return;
      }
      if (!closed && gen === turnGeneration && !isAbortLikeError(err)) {
        safeEmitSessionError(err);
        await finish("failed", err);
      }
    } finally {
      if (activeTurn === turnMeta) {
        activeTurn = null;
      }
    }
  }

  async function handleUtterance(utterance) {
    if (closed || !isCallActive()) return;
    silencePromptCount = 0;

    cancelInFlightOutput("new_utterance");
    const gen = ++turnGeneration;
    const turnId = createTurnId();
    const controller = new AbortController();
    const turnMeta = {
      turnId,
      gen,
      controller,
      stage: "transcribing",
      pendingReply: null,
      playbackStarted: false,
      cancelledRecorded: false,
    };
    activeTurn = turnMeta;

    try {
      emitAiState("transcribing", { turnId });
      const sttRaw = await speechRecognition.transcribeUtterance(utterance.wavBuffer, {
        signal: controller.signal,
      });
      const stt = typeof sttRaw === "string" ? { text: sttRaw } : sttRaw;

      if (await handleInactiveTerminationIfNeeded(turnMeta)) {
        return;
      }
      if (closed || gen !== turnGeneration || activeTurn !== turnMeta || controller.signal.aborted) {
        return;
      }

      if (!stt || !stt.text || !String(stt.text).trim()) {
        emitAiState("listening");
        return;
      }

      turnMeta.stage = "thinking";
      emitAiState("thinking", { turnId });

      const cleanSpeechText = String(stt.text).trim();
      const reply = await conversationEngine.generateReply(cleanSpeechText, {
        signal: controller.signal,
        deferCommit: true,
        turnId,
        commitUserOnGenerate: false,
      });

      if (reply?.reply) {
        turnMeta.pendingReply = reply;
      }

      if (await handleInactiveTerminationIfNeeded(turnMeta)) {
        return;
      }

      if (closed || gen !== turnGeneration || activeTurn !== turnMeta || controller.signal.aborted) {
        if (reply?.reply) {
          emitCancelledBeforePlayback(turnMeta, reply.reply, "cancelled_before_playback");
          turnMeta.pendingReply = null;
        }
        return;
      }

      conversationEngine?.recordUserSpeechTurn?.(cleanSpeechText, {
        turnId: `usr_${turnId}`,
      });

      emitter.emit("transcript", {
        callId,
        turnId,
        speaker: "human",
        text: cleanSpeechText,
      });

      if (!reply?.reply) {
        emitAiState("listening");
        return;
      }

      const playback = await speakText(turnMeta, {
        replyPayload: reply,
        emitTranscript: true,
      });
      turnMeta.pendingReply = null;

      if (await handleInactiveTerminationIfNeeded(turnMeta)) {
        return;
      }

      if (playback.error && !closed && gen === turnGeneration) {
        const audioErr = new Error(playback.error);
        audioErr.code = "AI_MEDIA_FAILURE";
        safeEmitSessionError(audioErr);
        await finish("failed", audioErr);
        return;
      }
      if (playback.completed && reply.shouldEndCall && !closed && gen === turnGeneration) {
        await finish("completed");
      }
    } catch (err) {
      if (await handleInactiveTerminationIfNeeded(turnMeta)) {
        return;
      }
      if (!closed && gen === turnGeneration && !isAbortLikeError(err)) {
        safeEmitSessionError(err);
        const isFatalProviderError =
          err?.retryable === false &&
          (String(err?.code || "").startsWith("TTS_") ||
            err?.code === "LLM_AUTH_FAILED" ||
            err?.code === "UNAUTHENTICATED" ||
            err?.code === "LLM_UNCONFIGURED" ||
            err?.status === 401 ||
            err?.status === 403);
        if (isFatalProviderError) {
          await finish("failed", err);
        } else {
          emitAiState("listening");
        }
      }
    } finally {
      if (activeTurn === turnMeta) {
        activeTurn = null;
      }
    }
  }

  async function handleSilenceTimeout() {
    if (closed || !started || !isCallActive() || output.isSpeaking() || activeTurn) return;

    silencePromptCount += 1;
    const gen = ++turnGeneration;
    const turnId = createTurnId();
    const controller = new AbortController();
    const turnMeta = {
      turnId,
      gen,
      controller,
      stage: "tts_synthesizing",
      pendingReply: null,
      playbackStarted: false,
      cancelledRecorded: false,
    };
    activeTurn = turnMeta;

    try {
      if (silencePromptCount >= maxSilencePrompts) {
        const finalPayload = {
          reply: "Since I didn't hear back, I will end the call now. Goodbye.",
          shouldEndCall: true,
        };
        turnMeta.pendingReply = finalPayload;
        try {
          await speakText(turnMeta, {
            replyPayload: finalPayload,
            emitTranscript: false,
          });
        } catch {
          // Ignore TTS failure on timeout close
        }
        turnMeta.pendingReply = null;
        if (await handleInactiveTerminationIfNeeded(turnMeta)) {
          return;
        }
        if (!closed && gen === turnGeneration) {
          const stats = conversationEngine.getStats();
          await finish(stats.userTurns > 0 ? "completed" : "unanswered");
        }
        return;
      }

      const checkPayload = {
        reply: "Hello, are you still there?",
        shouldEndCall: false,
      };
      turnMeta.pendingReply = checkPayload;
      try {
        const promptPlayback = await speakText(turnMeta, {
          replyPayload: checkPayload,
          emitTranscript: false,
        });
        turnMeta.pendingReply = null;
        if (await handleInactiveTerminationIfNeeded(turnMeta)) {
          return;
        }
        if (promptPlayback?.error && !closed && gen === turnGeneration) {
          const audioErr = new Error(promptPlayback.error);
          audioErr.code = "AI_MEDIA_FAILURE";
          safeEmitSessionError(audioErr);
          await finish("failed", audioErr);
        }
      } catch {
        // Ignore transient prompt failure
      }
    } finally {
      if (activeTurn === turnMeta) {
        activeTurn = null;
      }
    }
  }

  const onOpusPacket = ({ payload }) => {
    if (closed) return;
    input.pushOpusPacket(payload);
  };
  const onSpeechStart = () => {
    if (closed) return;
    if (
      activeTurn &&
      (activeTurn.stage === "thinking" || activeTurn.stage === "tts_synthesizing")
    ) {
      cancelInFlightOutput("speech_start_barge_in");
      emitAiState("interrupted", { interrupted: true });
    }
  };
  const onBargeIn = () => {
    if (closed) return;
    cancelInFlightOutput("barge_in");
    emitAiState("interrupted", { interrupted: true });
  };
  const onUtterance = (utterance) => {
    if (closed) return;
    void handleUtterance(utterance);
  };
  const onSilenceTimeout = () => {
    if (closed) return;
    void handleSilenceTimeout();
  };
  const onPeerConnected = () => {
    if (closed) return;
    void handleStart();
  };
  const onPeerFailed = () => {
    void finish("failed", new Error("WebRTC media connection failed"));
  };
  const onPeerError = (err) => {
    safeEmitSessionError(err);
    void finish("failed", err);
  };
  const onPeerClosed = () => {
    void finish("hangup");
  };
  const onOutputError = (err) => {
    safeEmitSessionError(err);
    activeOutputFailureReason =
      stripControlChars(String(err?.code || "send_error"), { preserveNewlines: false }).slice(0, 64) ||
      "send_error";
    try {
      void finish("failed", err);
    } finally {
      activeOutputFailureReason = null;
    }
  };
  const onInputDecodeError = () => {
    // Non-fatal packet decode artifact; dropped individually by input pipeline
  };

  mediaPeer?.on("opusPacket", onOpusPacket);
  mediaPeer?.on("connected", onPeerConnected);
  mediaPeer?.on("failed", onPeerFailed);
  mediaPeer?.on("error", onPeerError);
  mediaPeer?.on("closed", onPeerClosed);

  output.on("error", onOutputError);

  input.on("speechStart", onSpeechStart);
  input.on("bargeIn", onBargeIn);
  input.on("utterance", onUtterance);
  input.on("silenceTimeout", onSilenceTimeout);
  input.on("decodeError", onInputDecodeError);

  async function finish(reason = "completed", error = null) {
    if (closed) return null;
    closed = true;

    if (durationTimer) {
      clearTimeout(durationTimer);
      durationTimer = null;
    }

    cancelInFlightOutput(reason);

    mediaPeer?.off?.("opusPacket", onOpusPacket);
    mediaPeer?.off?.("connected", onPeerConnected);
    mediaPeer?.off?.("failed", onPeerFailed);
    mediaPeer?.off?.("error", onPeerError);
    mediaPeer?.off?.("closed", onPeerClosed);

    output.off?.("error", onOutputError);

    input.off?.("speechStart", onSpeechStart);
    input.off?.("bargeIn", onBargeIn);
    input.off?.("utterance", onUtterance);
    input.off?.("silenceTimeout", onSilenceTimeout);
    input.off?.("decodeError", onInputDecodeError);

    output.close();
    input.close();
    try {
      await mediaPeer?.close?.();
    } catch {
      // Ignore WebRTC close errors during teardown
    }

    const durationMs = startTimeMs ? Math.max(0, Date.now() - startTimeMs) : 0;
    const outcome = conversationEngine.getOutcome({ terminatedReason: reason });

    emitAiState("ended", { reason, durationMs });
    const result = {
      callId,
      reason,
      durationMs,
      error: error ? sanitizeSafeErrorText(error, 200) : null,
      errorCode: error?.code
        ? stripControlChars(String(error.code), { preserveNewlines: false }).slice(0, 64)
        : "",
      ...outcome,
    };
    emitter.emit("ended", result);
    return result;
  }

  return Object.assign(emitter, {
    start: handleStart,
    finish,
    close: finish,
    interrupt: cancelInFlightOutput,
    isClosed: () => closed,
    getState: () => ({
      callId,
      state: currentPublicState,
      detailState: currentDetailState,
      activeTurnId: activeTurn?.turnId || null,
      activeTurnStage: activeTurn?.stage || null,
      turnGeneration,
      closed,
      started,
    }),
  });
}

module.exports = {
  createAiConversationSession,
  DEFAULT_MAX_CALL_DURATION_MS,
  DEFAULT_MAX_SILENCE_PROMPTS,
};
