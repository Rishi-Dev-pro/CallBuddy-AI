const { createVoiceRoomAiReply } = require("./voiceRoomAi");
const { getLlmModel, formatLlmError } = require("./llmConfig");

const MAX_CHUNK_BYTES = Number(process.env.VOICE_CHUNK_MAX_BYTES || 2_000_000);
const MIN_CHUNK_INTERVAL_MS = Number(
  process.env.VOICE_CHUNK_MIN_INTERVAL_MS || 500
);
const BUFFER_WINDOW_MS = Number(process.env.VOICE_BUFFER_WINDOW_MS || 2000);
const BUFFER_MAX_WINDOW_MS = Number(
  process.env.VOICE_BUFFER_MAX_WINDOW_MS || 15000
);
const BUFFER_MAX_BYTES = Number(process.env.VOICE_BUFFER_MAX_BYTES || 4_000_000);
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
  speechProvider,
  VoiceRoom,
  getPublicVoiceRoom,
  getVoiceRoomParticipant,
  findVoiceRoomByIdOrInvite,
}) {
  const lastChunkAt = new Map();
  const lastTranscriptByParticipant = new Map();
  const audioBuffers = new Map();
  const socketBufferKeys = new Map();
  const sttTimestampsByParticipant = new Map();
  const sttTimestampsByRoom = new Map();

  // Periodically purge expired rate-limit timestamps every 5 minutes
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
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
  }, 300000);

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
    return text.replace(/\s+/g, " ").trim();
  }

  function isLikelyHallucinatedTranscript(text, audioBytes) {
    const normalized = text.toLowerCase().replace(/[.!?,]/g, "").trim();

    return audioBytes < 12_000 && STT_HALLUCINATION_PHRASES.has(normalized);
  }

  async function handleAudioChunk(socket, payload = {}) {
    try {
      const { roomId, participantId, mimeType, isFinal } = payload;
      const aiSpeakerMode =
        payload.aiSpeakerMode === "shared" ? "shared" : "private";
      const audioBuffer = toBuffer(payload.chunk);
      const rawRoomId = roomId ? String(roomId) : "";

      if (!rawRoomId || !participantId || !audioBuffer) {
        emitSpeechError(socket, "Invalid audio payload.");
        return;
      }

      // Security check: verified identity on socket must match payload
      const verifiedParticipantId = socket.data?.verifiedParticipantId;
      const verifiedRoomId = socket.data?.verifiedRoomId
        ? String(socket.data.verifiedRoomId)
        : null;
      const verifiedInviteCode = socket.data?.verifiedInviteCode
        ? String(socket.data.verifiedInviteCode)
        : null;

      let targetRoomId = rawRoomId;
      if (verifiedRoomId) {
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
      }

      // Security check: socket must belong to the canonical room
      if (!socket.rooms.has(`voice-room:${targetRoomId}`)) {
        emitSpeechError(socket, "Socket is not joined to this Voice Room.");
        return;
      }

      if (verifiedParticipantId && verifiedParticipantId !== participantId) {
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

      const bufferKey = `${targetRoomId}:${participantId}`;
      const socketKeys = socketBufferKeys.get(socket.id) || new Set();
      socketKeys.add(bufferKey);
      socketBufferKeys.set(socket.id, socketKeys);

      const existingBuffer = audioBuffers.get(bufferKey) || {
        chunks: [],
        bytes: 0,
        startedAt: now,
      };

      existingBuffer.chunks.push(audioBuffer);
      existingBuffer.bytes += audioBuffer.length;

      if (existingBuffer.bytes > BUFFER_MAX_BYTES) {
        audioBuffers.delete(bufferKey);
        emitSpeechError(socket, "Audio buffer is too large.");
        return;
      }

      audioBuffers.set(bufferKey, existingBuffer);

      const shouldFlush =
        Boolean(isFinal) ||
        now - existingBuffer.startedAt >= BUFFER_MAX_WINDOW_MS;

      if (!shouldFlush) return;

      audioBuffers.delete(bufferKey);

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

      const duplicateKey = `${canonicalRoomId}:${participantId}`;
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
          room: {
            ...room.toObject(),
            transcript: [...room.transcript, userLine],
          },
          currentLine: userLine,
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

      room.transcript.push(userLine);
      await room.save();

      const publicRoom = getPublicVoiceRoom(room);

      io.to(`voice-room:${room._id}`).emit("voice-room:transcript", {
        line: userLine,
        room: publicRoom,
      });

      io.to(`voice-room:${room._id}`).emit("voice-room:updated", {
        room: publicRoom,
        event: "message-sent",
      });

      io.to(`voice-room:${room._id}`).emit("voice-room:ai-thinking", {
        participantId: participant.participantId,
      });

      const freshRoom = await VoiceRoom.findById(canonicalRoomId);
      const reply = await createVoiceRoomAiReply({
        client: llmClient,
        room: freshRoom || room,
        currentLine: userLine,
      });

      const assistantLine = {
        participantId: null,
        speakerName: "CALLBUDDY AI",
        speakerType: "assistant",
        content: reply,
        createdAt: new Date(),
      };

      const aiRoom = freshRoom || room;
      aiRoom.transcript.push(assistantLine);
      await aiRoom.save();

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
      console.error("Voice Room audio pipeline error:", error);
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
  };
}

module.exports = {
  createVoiceRoomAudioPipeline,
};
