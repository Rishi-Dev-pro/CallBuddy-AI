const { EventEmitter } = require("node:events");
const { createAiAudioInput } = require("./aiAudioInput");
const { createAiAudioOutput } = require("./aiAudioOutput");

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
        err.code === "TTS_ABORTED" ||
        err.code === "STT_ABORTED")
  );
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
  maxCallDurationMs = DEFAULT_MAX_CALL_DURATION_MS,
  maxSilencePrompts = DEFAULT_MAX_SILENCE_PROMPTS,
  audioInputOptions = {},
  audioOutputOptions = {},
} = {}) {
  const emitter = new EventEmitter();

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
        mediaPeer?.sendOpusFrame(opusBuf, meta);
      },
      ...audioOutputOptions,
    });

  let closed = false;
  let started = false;
  let turnGeneration = 0;
  let activeResponseAbort = null;
  let durationTimer = null;
  let silencePromptCount = 0;
  let startTimeMs = null;

  function emitAiState(state, extra = {}) {
    emitter.emit("aiState", {
      callId,
      state, // "connecting" | "listening" | "thinking" | "speaking" | "ended"
      ...extra,
    });
  }

  function safeEmitSessionError(err) {
    if (emitter.listenerCount("error") > 0) {
      emitter.emit("error", err);
    } else {
      console.error(`AI conversation session error (${callId || "unknown"}):`, {
        code: err?.code,
        status: err?.status,
        message: String(err?.message || err || "")
          .replace(/\b(gsk_[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,})\b/gi, "[REDACTED_KEY]")
          .slice(0, 200),
      });
    }
  }

  function cancelInFlightOutput(reason = "barge_in") {
    turnGeneration += 1;
    if (activeResponseAbort) {
      activeResponseAbort.abort(createSessionAbortError(reason));
      activeResponseAbort = null;
    }
    output.interrupt(reason);
    input.setAssistantSpeaking(false);
  }

  async function speakText(text, generationAtStart) {
    if (closed || generationAtStart !== turnGeneration || !text) {
      return { completed: false, interrupted: true };
    }

    const controller = new AbortController();
    activeResponseAbort = controller;

    try {
      emitAiState("speaking", { textPreviewLength: text.length });
      const synth = await textToSpeech.synthesizeSpeech(text, {
        voiceId,
        signal: controller.signal,
      });

      if (closed || generationAtStart !== turnGeneration || controller.signal.aborted || !synth) {
        return { completed: false, interrupted: true };
      }

      input.setAssistantSpeaking(true);
      const playback = await output.playWav(synth.wavBuffer);
      if (!closed && generationAtStart === turnGeneration) {
        input.setAssistantSpeaking(false);
        if (!playback.interrupted && !playback.closed && !playback.error) {
          emitAiState("listening");
        }
      }

      return {
        completed: !playback.interrupted && !playback.closed && !playback.error,
        interrupted: Boolean(playback.interrupted),
        error: playback.error || null,
      };
    } catch (err) {
      if (generationAtStart === turnGeneration) {
        input.setAssistantSpeaking(false);
      }
      if (isAbortLikeError(err) || generationAtStart !== turnGeneration) {
        return { completed: false, interrupted: true };
      }
      throw err;
    } finally {
      if (activeResponseAbort === controller) {
        activeResponseAbort = null;
      }
    }
  }

  async function handleStart() {
    if (started || closed) return;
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
    const controller = new AbortController();
    activeResponseAbort = controller;

    try {
      emitAiState("thinking");
      const opening = await conversationEngine.generateOpeningTurn({
        signal: controller.signal,
      });
      if (closed || gen !== turnGeneration || !opening?.reply) return;

      const spoken = await speakText(opening.reply, gen);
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
      if (!closed && gen === turnGeneration && !isAbortLikeError(err)) {
        safeEmitSessionError(err);
        await finish("failed", err);
      }
    } finally {
      if (activeResponseAbort === controller) {
        activeResponseAbort = null;
      }
    }
  }

  async function handleUtterance(utterance) {
    if (closed) return;
    silencePromptCount = 0;

    // Supersede any stale output/thinking turn when a fresh utterance is submitted
    cancelInFlightOutput("new_utterance");
    const gen = ++turnGeneration;
    const controller = new AbortController();
    activeResponseAbort = controller;

    try {
      emitAiState("thinking");
      const stt = await speechRecognition.transcribeUtterance(utterance.wavBuffer, {
        signal: controller.signal,
      });

      if (closed || gen !== turnGeneration) return;

      if (!stt || !stt.text) {
        emitAiState("listening");
        return;
      }

      emitter.emit("transcript", {
        callId,
        speaker: "human",
        text: stt.text,
      });

      const reply = await conversationEngine.generateReply(stt.text, {
        signal: controller.signal,
      });

      if (closed || gen !== turnGeneration || !reply) {
        if (!closed && gen === turnGeneration) {
          emitAiState("listening");
        }
        return;
      }

      emitter.emit("transcript", {
        callId,
        speaker: "ai",
        text: reply.reply,
      });

      const playback = await speakText(reply.reply, gen);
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
      if (!closed && gen === turnGeneration && !isAbortLikeError(err)) {
        safeEmitSessionError(err);
        const isFatalProviderError =
          err?.retryable === false &&
          (String(err?.code || "").startsWith("TTS_") || err?.status === 401 || err?.status === 403);
        if (isFatalProviderError) {
          await finish("failed", err);
        } else {
          emitAiState("listening");
        }
      }
    } finally {
      if (activeResponseAbort === controller) {
        activeResponseAbort = null;
      }
    }
  }

  async function handleSilenceTimeout() {
    if (closed || output.isSpeaking() || activeResponseAbort) return;

    silencePromptCount += 1;
    const gen = ++turnGeneration;

    if (silencePromptCount >= maxSilencePrompts) {
      try {
        await speakText("Since I didn't hear back, I will end the call now. Goodbye.", gen);
      } catch {
        // Ignore TTS failure on timeout close
      }
      if (!closed && gen === turnGeneration) {
        const stats = conversationEngine.getStats();
        await finish(stats.userTurns > 0 ? "completed" : "unanswered");
      }
      return;
    }

    try {
      await speakText("Hello, are you still there?", gen);
    } catch {
      // Ignore transient prompt failure
    }
  }

  // Wire event listeners cleanly
  const onOpusPacket = ({ payload }) => {
    input.pushOpusPacket(payload);
  };
  const onBargeIn = () => {
    cancelInFlightOutput("barge_in");
    emitAiState("listening", { interrupted: true });
  };
  const onUtterance = (utterance) => {
    void handleUtterance(utterance);
  };
  const onSilenceTimeout = () => {
    void handleSilenceTimeout();
  };
  const onPeerConnected = () => {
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
    void finish("failed", err);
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

    input.off?.("bargeIn", onBargeIn);
    input.off?.("utterance", onUtterance);
    input.off?.("silenceTimeout", onSilenceTimeout);
    input.off?.("decodeError", onInputDecodeError);

    output.close();
    input.close();
    await mediaPeer?.close?.();

    const durationMs = startTimeMs ? Math.max(0, Date.now() - startTimeMs) : 0;
    const outcome = conversationEngine.getOutcome({ terminatedReason: reason });

    emitAiState("ended", { reason, durationMs });
    const result = {
      callId,
      reason,
      durationMs,
      error: error ? String(error.message || error) : null,
      errorCode: error?.code ? String(error.code) : "",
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
  });
}

module.exports = {
  createAiConversationSession,
  DEFAULT_MAX_CALL_DURATION_MS,
  DEFAULT_MAX_SILENCE_PROMPTS,
};
