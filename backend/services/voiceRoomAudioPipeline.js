const { createVoiceRoomAiReply } = require("./voiceRoomAi");
const { getLlmModel, formatLlmError } = require("./llmConfig");
const { DEFAULT_CHANNEL_CONFIG } = require("./intelligence/contracts");
const {
  redactSecrets,
  stripBoundaryTags,
  stripControlChars,
  truncateUtf16Safe,
} = require("./intelligence/safetyGuard");
const { logSafeError } = require("./safeLogger");

const MAX_CHUNK_BYTES = Number(process.env.VOICE_CHUNK_MAX_BYTES || 2_000_000);
const MIN_CHUNK_INTERVAL_MS = Number(
  process.env.VOICE_CHUNK_MIN_INTERVAL_MS || 500
);
const BUFFER_WINDOW_MS = Number(process.env.VOICE_BUFFER_WINDOW_MS || 2000);
const RAW_BUFFER_MAX_WINDOW_MS = Number(process.env.VOICE_BUFFER_MAX_WINDOW_MS || 15000);
const BUFFER_MAX_WINDOW_MS =
  Number.isFinite(RAW_BUFFER_MAX_WINDOW_MS) && RAW_BUFFER_MAX_WINDOW_MS > 0
    ? RAW_BUFFER_MAX_WINDOW_MS
    : 15000;
const BUFFER_MAX_BYTES = Number(process.env.VOICE_BUFFER_MAX_BYTES || 4_000_000);
const RAW_ABANDONED_BUFFER_TTL_MS = Number(
  process.env.VOICE_ABANDONED_BUFFER_TTL_MS || Math.max(BUFFER_MAX_WINDOW_MS * 2, 30_000)
);
const DEFAULT_ABANDONED_BUFFER_TTL_MS =
  Number.isFinite(RAW_ABANDONED_BUFFER_TTL_MS) && RAW_ABANDONED_BUFFER_TTL_MS > 0
    ? RAW_ABANDONED_BUFFER_TTL_MS
    : 30_000;
const DEFAULT_CLEANUP_INTERVAL_MS = 60_000;
const MAX_STT_PER_PARTICIPANT_PER_MIN = 16;
const MAX_STT_PER_ROOM_PER_MIN = 36;

const STT_HALLUCINATION_PHRASES = new Set([
  "thank you",
  "thanks for watching",
  "thank you for watching",
  "bye",
  "you",
]);

function toBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);
  if (ArrayBuffer.isView(chunk)) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }

  return null;
}

function createVoiceRoomAudioPipeline({
  io,
  llmClient,
  intelligenceEngine = null,
  speechProvider,
  VoiceRoom,
  getPublicVoiceRoom,
  getVoiceRoomParticipant,
  findVoiceRoomByIdOrInvite,
  abandonedBufferTtlMs = DEFAULT_ABANDONED_BUFFER_TTL_MS,
  cleanupIntervalMs = DEFAULT_CLEANUP_INTERVAL_MS,
}) {
  const effectiveAbandonedTtlMs = Math.max(
    1,
    Number(abandonedBufferTtlMs) || DEFAULT_ABANDONED_BUFFER_TTL_MS
  );
  const effectiveCleanupIntervalMs = Math.max(
    1000,
    Number(cleanupIntervalMs) || DEFAULT_CLEANUP_INTERVAL_MS
  );
  const lastChunkAt = new Map();
  const lastTranscriptByParticipant = new Map();
  const audioBuffers = new Map();
  const socketBufferKeys = new Map();
  const sttTimestampsByParticipant = new Map();
  const sttTimestampsByRoom = new Map();

  function removeSocketBufferKey(socketId, bufferKey) {
    const keys = socketBufferKeys.get(socketId);
    if (!keys) return;
    keys.delete(bufferKey);
    if (keys.size === 0) {
      socketBufferKeys.delete(socketId);
    }
  }

  function purgeExpiredState(now = Date.now()) {
    let purgedBuffers = 0;

    for (const [key, timestamps] of sttTimestampsByParticipant.entries()) {
      const active = timestamps.filter((t) => now - t < 60000);
      if (active.length === 0) {
        sttTimestampsByParticipant.delete(key);
      } else {
        sttTimestampsByParticipant.set(key, active);
      }
    }
    for (const [key, timestamps] of sttTimestampsByRoom.entries()) {
      const active = timestamps.filter((t) => now - t < 60000);
      if (active.length === 0) {
        sttTimestampsByRoom.delete(key);
      } else {
        sttTimestampsByRoom.set(key, active);
      }
    }
    for (const [key, ts] of lastChunkAt.entries()) {
      if (!Number.isFinite(ts) || now - ts >= 60000) {
        lastChunkAt.delete(key);
      }
    }
    for (const [key, entry] of lastTranscriptByParticipant.entries()) {
      if (!entry || now - entry.createdAt >= 60000) {
        lastTranscriptByParticipant.delete(key);
      }
    }
    for (const [key, entry] of audioBuffers.entries()) {
      if (!entry || now - entry.startedAt >= effectiveAbandonedTtlMs) {
        audioBuffers.delete(key);
        if (entry?.socketId) {
          removeSocketBufferKey(entry.socketId, key);
        }
        purgedBuffers += 1;
      }
    }

    return purgedBuffers;
  }

  async function appendTranscriptLine(targetRoom, line) {
    if (!targetRoom?._id) return null;
    if (typeof VoiceRoom?.findOneAndUpdate === "function") {
      return VoiceRoom.findOneAndUpdate(
        { _id: targetRoom._id, status: "active" },
        { $push: { transcript: line } },
        { returnDocument: "after", runValidators: true }
      );
    }
    if (targetRoom.status === "ended") {
      return null;
    }
    targetRoom.transcript.push(line);
    await targetRoom.save();
    return targetRoom;
  }

  // Periodically purge expired rate-limit, dedupe, and abandoned audio buffer entries
  const cleanupTimer = setInterval(() => {
    purgeExpiredState(Date.now());
  }, effectiveCleanupIntervalMs);

  if (cleanupTimer.unref) {
    cleanupTimer.unref();
  }

  function checkSttRateLimit(roomId, participantId, now = Date.now()) {
    const pHistory = (sttTimestampsByParticipant.get(participantId) || []).filter(
      (ts) => now - ts < 60000
    );
    if (pHistory.length >= MAX_STT_PER_PARTICIPANT_PER_MIN) {
      return false;
    }
    const rHistory = (sttTimestampsByRoom.get(roomId) || []).filter(
      (ts) => now - ts < 60000
    );
    if (rHistory.length >= MAX_STT_PER_ROOM_PER_MIN) {
      return false;
    }
    pHistory.push(now);
    rHistory.push(now);
    sttTimestampsByParticipant.set(participantId, pHistory);
    sttTimestampsByRoom.set(roomId, rHistory);
    return true;
  }

  function emitSpeechError(socket, message) {
    socket.emit("voice-room:speech-error", { error: message });
  }

  function normalizeTranscript(text = "") {
    if (typeof text !== "string") return "";
    const bounded = truncateUtf16Safe(text, 12_000);
    const stripped = stripControlChars(bounded, { preserveNewlines: false });
    const collapsed = stripped.replace(/\s+/g, " ").trim();
    if (!collapsed) return "";
    const scrubbed = stripBoundaryTags(redactSecrets(collapsed))
      .replace(/\s+/g, " ")
      .trim();
    if (!scrubbed) return "";
    return truncateUtf16Safe(scrubbed, DEFAULT_CHANNEL_CONFIG.voice_room.maxInputChars);
  }

  function isLikelyHallucinatedTranscript(text, audioBytes) {
    const normalized = text.toLowerCase().replace(/[.!?,]/g, "").trim();

    return audioBytes < 12_000 && STT_HALLUCINATION_PHRASES.has(normalized);
  }

  async function handleAudioChunk(socket, payload = {}) {
    let resolvedRoomIdForLog = "";
    let resolvedParticipantIdForLog = "";
    try {
      const { roomId, participantId, mimeType, isFinal } = payload || {};
      const aiSpeakerMode =
        payload?.aiSpeakerMode === "shared" ? "shared" : "private";
      const audioBuffer = toBuffer(payload?.chunk);
      const rawRoomId = typeof roomId === "string" ? roomId.trim() : "";

      if (
        !rawRoomId ||
        typeof participantId !== "string" ||
        !participantId.trim() ||
        !audioBuffer ||
        audioBuffer.length === 0
      ) {
        emitSpeechError(socket, "Invalid audio payload.");
        return;
      }

      // Security check: fail closed unless the socket completed verified room join
      const verifiedParticipantId = socket.data?.verifiedParticipantId;
      const verifiedRoomId = socket.data?.verifiedRoomId
        ? String(socket.data.verifiedRoomId)
        : null;
      const verifiedInviteCode = socket.data?.verifiedInviteCode
        ? String(socket.data.verifiedInviteCode)
        : null;

      if (!verifiedRoomId || !verifiedParticipantId) {
        emitSpeechError(socket, "Socket identity verification required.");
        return;
      }

      resolvedRoomIdForLog = verifiedRoomId;
      resolvedParticipantIdForLog = String(verifiedParticipantId);

      let targetRoomId = verifiedRoomId;
      if (
        rawRoomId === verifiedRoomId ||
        (verifiedInviteCode && rawRoomId === verifiedInviteCode)
      ) {
        targetRoomId = verifiedRoomId;
      } else if (findVoiceRoomByIdOrInvite) {
        const resolvedRoom = await findVoiceRoomByIdOrInvite(rawRoomId);
        if (!resolvedRoom || String(resolvedRoom._id) !== verifiedRoomId) {
          emitSpeechError(socket, "Unauthorized room target.");
          return;
        }
        targetRoomId = verifiedRoomId;
      } else {
        emitSpeechError(socket, "Unauthorized room target.");
        return;
      }

      // Security check: socket must belong to the canonical room
      if (!socket.rooms.has(`voice-room:${targetRoomId}`)) {
        emitSpeechError(socket, "Socket is not joined to this Voice Room.");
        return;
      }

      if (verifiedParticipantId !== participantId) {
        emitSpeechError(socket, "Participant identity mismatch.");
        return;
      }

      if (audioBuffer.length > MAX_CHUNK_BYTES) {
        emitSpeechError(socket, "Audio chunk is too large.");
        return;
      }

      const rateKey = `${socket.id}:${participantId}`;
      const now = Date.now();
      const previousChunkAt = lastChunkAt.get(rateKey) || 0;

      if (!isFinal && now - previousChunkAt < MIN_CHUNK_INTERVAL_MS) {
        return;
      }

      lastChunkAt.set(rateKey, now);

      // Evict any abandoned partial buffer from the opposite speaker mode immediately
      const oppositeMode = aiSpeakerMode === "shared" ? "private" : "shared";
      const oppositeKey = `${socket.id}:${targetRoomId}:${participantId}:${oppositeMode}`;
      if (audioBuffers.has(oppositeKey)) {
        audioBuffers.delete(oppositeKey);
        removeSocketBufferKey(socket.id, oppositeKey);
      }

      // Isolate buffering per socket and aiSpeakerMode so concurrent tabs or mid-utterance mode flips cannot cross-contaminate
      const bufferKey = `${socket.id}:${targetRoomId}:${participantId}:${aiSpeakerMode}`;
      const socketKeys = socketBufferKeys.get(socket.id) || new Set();
      socketKeys.add(bufferKey);
      socketBufferKeys.set(socket.id, socketKeys);

      const priorBuffer = audioBuffers.get(bufferKey);
      const isPriorExpired =
        priorBuffer && now - priorBuffer.startedAt >= effectiveAbandonedTtlMs;
      const existingBuffer =
        priorBuffer && !isPriorExpired
          ? priorBuffer
          : {
              socketId: socket.id,
              chunks: [],
              bytes: 0,
              startedAt: now,
            };

      existingBuffer.chunks.push(audioBuffer);
      existingBuffer.bytes += audioBuffer.length;

      if (existingBuffer.bytes > BUFFER_MAX_BYTES) {
        audioBuffers.delete(bufferKey);
        removeSocketBufferKey(socket.id, bufferKey);
        emitSpeechError(socket, "Audio buffer is too large.");
        return;
      }

      audioBuffers.set(bufferKey, existingBuffer);

      const shouldFlush =
        Boolean(isFinal) ||
        now - existingBuffer.startedAt >= BUFFER_MAX_WINDOW_MS;

      if (!shouldFlush) return;

      audioBuffers.delete(bufferKey);
      removeSocketBufferKey(socket.id, bufferKey);

      const mergedAudioBuffer =
        existingBuffer.chunks.length === 1
          ? existingBuffer.chunks[0]
          : Buffer.concat(existingBuffer.chunks, existingBuffer.bytes);

      const room = findVoiceRoomByIdOrInvite
        ? await findVoiceRoomByIdOrInvite(targetRoomId)
        : await VoiceRoom.findById(targetRoomId);

      if (!room || room.status === "ended") {
        emitSpeechError(socket, "Voice Room is not active.");
        return;
      }

      const canonicalRoomId = String(room._id || targetRoomId);
      const participant = getVoiceRoomParticipant(room, participantId);

      if (!participant) {
        emitSpeechError(socket, "Participant is not active in this room.");
        return;
      }

      // Resource abuse check: limit STT API calls per participant and room
      if (!checkSttRateLimit(canonicalRoomId, participant.participantId, now)) {
        emitSpeechError(
          socket,
          "Speech processing rate limit reached. Please pause a moment."
        );
        return;
      }

      const transcriptText = normalizeTranscript(
        await speechProvider.transcribe(mergedAudioBuffer, mimeType)
      );

      if (!transcriptText) return;

      if (isLikelyHallucinatedTranscript(transcriptText, mergedAudioBuffer.length)) {
        return;
      }

      const duplicateKey = `${canonicalRoomId}:${participantId}:${aiSpeakerMode}`;
      const previousTranscript = lastTranscriptByParticipant.get(duplicateKey);
      const normalizedText = transcriptText.toLowerCase();

      if (
        previousTranscript?.text === normalizedText &&
        now - previousTranscript.createdAt < 5000
      ) {
        return;
      }

      lastTranscriptByParticipant.set(duplicateKey, {
        text: normalizedText,
        createdAt: now,
      });

      const userLine = {
        participantId: participant.participantId,
        speakerName: participant.name,
        speakerType: participant.isHost ? "host" : "guest",
        content: transcriptText,
        createdAt: new Date(),
      };

      if (aiSpeakerMode === "private") {
        socket.emit("voice-room:transcript", {
          line: {
            ...userLine,
            isPrivate: true,
          },
          visibility: "private",
        });

        socket.emit("voice-room:ai-thinking", {
          participantId: participant.participantId,
          visibility: "private",
        });

        const reply = await createVoiceRoomAiReply({
          client: llmClient,
          intelligenceEngine,
          room: {
            ...room.toObject(),
            transcript: [...room.transcript, userLine],
          },
          currentLine: userLine,
          isPrivateMode: true,
          actorUserId: participant.userId ? String(participant.userId) : null,
          isGuest: !participant.userId,
          participantId: participant.participantId,
        });

        socket.emit("voice-room:ai-response", {
          line: {
            participantId: null,
            speakerName: "CALLBUDDY AI",
            speakerType: "assistant",
            content: reply,
            createdAt: new Date(),
            isPrivate: true,
          },
          visibility: "private",
        });

        return;
      }

      const savedRoom = await appendTranscriptLine(room, userLine);
      if (!savedRoom) {
        emitSpeechError(socket, "Voice Room is not active.");
        return;
      }

      const publicRoom = getPublicVoiceRoom(savedRoom);

      io.to(`voice-room:${savedRoom._id}`).emit("voice-room:transcript", {
        line: userLine,
        room: publicRoom,
      });

      io.to(`voice-room:${savedRoom._id}`).emit("voice-room:updated", {
        room: publicRoom,
        event: "message-sent",
      });

      io.to(`voice-room:${savedRoom._id}`).emit("voice-room:ai-thinking", {
        participantId: participant.participantId,
      });

      const reply = await createVoiceRoomAiReply({
        client: llmClient,
        intelligenceEngine,
        room: savedRoom,
        currentLine: userLine,
        isPrivateMode: false,
        participantId: participant.participantId,
      });

      const assistantLine = {
        participantId: null,
        speakerName: "CALLBUDDY AI",
        speakerType: "assistant",
        content: reply,
        createdAt: new Date(),
      };

      const aiRoom = await appendTranscriptLine(savedRoom, assistantLine);
      if (!aiRoom) {
        emitSpeechError(socket, "Voice Room is not active.");
        return;
      }

      const publicAiRoom = getPublicVoiceRoom(aiRoom);

      io.to(`voice-room:${aiRoom._id}`).emit("voice-room:ai-response", {
        line: assistantLine,
        room: publicAiRoom,
      });

      io.to(`voice-room:${aiRoom._id}`).emit("voice-room:updated", {
        room: publicAiRoom,
        event: "ai-replied",
      });
    } catch (error) {
      logSafeError("Voice Room audio pipeline error", error, {
        component: "voiceRoomAudioPipeline",
        operation: "handleAudioChunk",
        roomId: resolvedRoomIdForLog,
        participantId: resolvedParticipantIdForLog,
      });
      const formatted = formatLlmError(
        error,
        getLlmModel(),
        "Could not process voice audio."
      );
      emitSpeechError(socket, formatted.error);
    }
  }

  function cleanupSocket(socketId) {
    for (const key of lastChunkAt.keys()) {
      if (key.startsWith(`${socketId}:`)) {
        lastChunkAt.delete(key);
      }
    }

    for (const bufferKey of socketBufferKeys.get(socketId) || []) {
      audioBuffers.delete(bufferKey);
    }

    socketBufferKeys.delete(socketId);
  }

  return {
    handleAudioChunk,
    cleanupSocket,
    checkSttRateLimit,
    purgeExpiredState,
    getBufferedCount: () => audioBuffers.size,
  };
}

module.exports = {
  createVoiceRoomAudioPipeline,
};
