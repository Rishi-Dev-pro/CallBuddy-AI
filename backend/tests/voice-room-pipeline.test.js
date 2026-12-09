const test = require("node:test");
const assert = require("node:assert/strict");

const { createVoiceRoomAudioPipeline } = require("../services/voiceRoomAudioPipeline");

function createMockSocket({
  id = "sock_1",
  verifiedRoomId = "64b000000000000000000001",
  verifiedInviteCode = "inviteXYZ123",
  verifiedParticipantId = "host_1",
  joinedRooms = [`voice-room:64b000000000000000000001`],
} = {}) {
  const emitted = [];
  return {
    id,
    data: {
      verifiedRoomId,
      verifiedInviteCode,
      verifiedParticipantId,
    },
    rooms: new Set(joinedRooms),
    emitted,
    emit(event, payload) {
      emitted.push({ event, payload });
    },
  };
}

function createRoomDoc(overrides = {}) {
  const doc = {
    _id: "64b000000000000000000001",
    inviteCode: "inviteXYZ123",
    title: "Test Room",
    status: "active",
    hostUserId: "user_host_1",
    hostName: "Alice",
    participants: [
      {
        participantId: "host_1",
        name: "Alice",
        userId: "user_host_1",
        isHost: true,
        leftAt: null,
      },
      {
        participantId: "guest_1",
        name: "Bob",
        userId: null,
        isHost: false,
        leftAt: null,
      },
    ],
    transcript: [],
    saveCalls: 0,
    async save() {
      this.saveCalls += 1;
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
    ...overrides,
  };
  return doc;
}

function createHarness({ roomDoc, transcribeText = "What is WebRTC?", llmReply = "WebRTC enables peer-to-peer browser audio.", llmError = null } = {}) {
  const roomBroadcasts = [];
  const io = {
    to(roomChannel) {
      return {
        emit(event, payload) {
          roomBroadcasts.push({ roomChannel, event, payload });
        },
      };
    },
  };

  const pipeline = createVoiceRoomAudioPipeline({
    io,
    llmClient: {
      chat: {
        completions: {
          create: async () => {
            if (llmError) throw llmError;
            return { choices: [{ message: { content: llmReply } }] };
          },
        },
      },
    },
    speechProvider: {
      transcribe: async () => transcribeText,
    },
    VoiceRoom: {
      findById: async (id) => (String(id) === String(roomDoc._id) ? roomDoc : null),
    },
    getPublicVoiceRoom: (r) => ({
      id: r._id,
      inviteCode: r.inviteCode,
      transcript: [...r.transcript],
      participants: r.participants,
    }),
    getVoiceRoomParticipant: (r, pId) =>
      r.participants.find((p) => p.participantId === pId && !p.leftAt),
    findVoiceRoomByIdOrInvite: async (identifier) => {
      if (identifier === roomDoc._id || identifier === roomDoc.inviteCode) {
        return roomDoc;
      }
      return null;
    },
  });

  return { pipeline, roomBroadcasts };
}

test("Voice Room Audio Pipeline Identity & Privacy Suite", async (t) => {
  await t.test("accepts canonical room._id and delivers private AI response only to speaker socket", async () => {
    const roomDoc = createRoomDoc();
    const { pipeline, roomBroadcasts } = createHarness({ roomDoc });
    const socket = createMockSocket();

    await pipeline.handleAudioChunk(socket, {
      roomId: roomDoc._id,
      participantId: "host_1",
      mimeType: "audio/webm",
      aiSpeakerMode: "private",
      isFinal: true,
      chunk: Buffer.alloc(16_000, 1),
    });

    assert.equal(roomDoc.saveCalls, 0, "Private mode must NOT save to DB");
    assert.equal(roomBroadcasts.length, 0, "Private mode must NOT broadcast to room");

    const events = socket.emitted.map((e) => e.event);
    assert.deepEqual(events, [
      "voice-room:transcript",
      "voice-room:ai-thinking",
      "voice-room:ai-response",
    ]);
    assert.equal(socket.emitted[0].payload.visibility, "private");
    assert.equal(socket.emitted[2].payload.visibility, "private");
    assert.equal(socket.emitted[2].payload.line.content, "WebRTC enables peer-to-peer browser audio.");
  });

  await t.test("accepts room inviteCode when socket joined canonical room._id", async () => {
    const roomDoc = createRoomDoc();
    const { pipeline, roomBroadcasts } = createHarness({ roomDoc });
    const socket = createMockSocket();

    await pipeline.handleAudioChunk(socket, {
      roomId: roomDoc.inviteCode,
      participantId: "host_1",
      mimeType: "audio/webm",
      aiSpeakerMode: "shared",
      isFinal: true,
      chunk: Buffer.alloc(16_000, 1),
    });

    assert.equal(roomDoc.saveCalls, 2, "Shared mode persists user line and AI line");
    assert.equal(roomDoc.transcript.length, 2);
    assert.equal(roomDoc.transcript[0].content, "What is WebRTC?");
    assert.equal(roomDoc.transcript[1].speakerType, "assistant");
    assert.ok(
      roomBroadcasts.some(
        (b) => b.roomChannel === `voice-room:${roomDoc._id}` && b.event === "voice-room:ai-response"
      ),
      "Shared response must broadcast to canonical Socket.IO room channel"
    );
  });

  await t.test("rejects audio chunk targeting a different room", async () => {
    const roomDoc = createRoomDoc();
    const { pipeline } = createHarness({ roomDoc });
    const socket = createMockSocket();

    await pipeline.handleAudioChunk(socket, {
      roomId: "64b000000000000000000999",
      participantId: "host_1",
      mimeType: "audio/webm",
      aiSpeakerMode: "private",
      isFinal: true,
      chunk: Buffer.alloc(16_000, 1),
    });

    assert.equal(socket.emitted.length, 1);
    assert.equal(socket.emitted[0].event, "voice-room:speech-error");
    assert.match(socket.emitted[0].payload.error, /Unauthorized room target/i);
  });

  await t.test("rejects audio chunk when participantId mismatches verified socket identity", async () => {
    const roomDoc = createRoomDoc();
    const { pipeline } = createHarness({ roomDoc });
    const socket = createMockSocket({ verifiedParticipantId: "guest_1" });

    await pipeline.handleAudioChunk(socket, {
      roomId: roomDoc._id,
      participantId: "host_1",
      mimeType: "audio/webm",
      aiSpeakerMode: "shared",
      isFinal: true,
      chunk: Buffer.alloc(16_000, 1),
    });

    assert.equal(socket.emitted[0].event, "voice-room:speech-error");
    assert.match(socket.emitted[0].payload.error, /Participant identity mismatch/i);
  });

  await t.test("rejects audio chunk when socket is not joined to canonical Socket.IO room", async () => {
    const roomDoc = createRoomDoc();
    const { pipeline } = createHarness({ roomDoc });
    const socket = createMockSocket({ joinedRooms: [] });

    await pipeline.handleAudioChunk(socket, {
      roomId: roomDoc._id,
      participantId: "host_1",
      mimeType: "audio/webm",
      aiSpeakerMode: "private",
      isFinal: true,
      chunk: Buffer.alloc(16_000, 1),
    });

    assert.equal(socket.emitted[0].event, "voice-room:speech-error");
    assert.match(socket.emitted[0].payload.error, /not joined/i);
  });

  await t.test("filters short Whisper ambient hallucination phrases without invoking LLM", async () => {
    const roomDoc = createRoomDoc();
    let llmCalled = false;
    const { pipeline } = createHarness({
      roomDoc,
      transcribeText: "Thank you.",
      llmError: new Error("Should not be called"),
    });
    const socket = createMockSocket();

    await pipeline.handleAudioChunk(socket, {
      roomId: roomDoc._id,
      participantId: "host_1",
      mimeType: "audio/webm",
      aiSpeakerMode: "shared",
      isFinal: true,
      chunk: Buffer.alloc(4_000, 1),
    });

    assert.equal(llmCalled, false);
    assert.equal(roomDoc.transcript.length, 0);
    assert.equal(socket.emitted.length, 0);
  });

  await t.test("emits useful speech-error when LLM fails with model_not_found", async () => {
    const roomDoc = createRoomDoc();
    const { pipeline } = createHarness({
      roomDoc,
      llmError: { status: 400, code: "model_not_found", message: "model does not exist" },
    });
    const socket = createMockSocket();

    await pipeline.handleAudioChunk(socket, {
      roomId: roomDoc._id,
      participantId: "host_1",
      mimeType: "audio/webm",
      aiSpeakerMode: "private",
      isFinal: true,
      chunk: Buffer.alloc(16_000, 1),
    });

    const errEvent = socket.emitted.find((e) => e.event === "voice-room:speech-error");
    assert.ok(errEvent, "Expected speech-error event");
    assert.match(errEvent.payload.error, /LLM_MODEL/);
  });
});
