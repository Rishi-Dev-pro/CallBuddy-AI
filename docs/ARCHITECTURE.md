# CallBuddy-AI — Current Implemented Architecture

> Reflects **verified implemented state** in the repository (Phase 1 Task 1.2). Proposed universal calling components are documented separately in [CALLING_PROTOCOL.md](CALLING_PROTOCOL.md).

## 1. System Overview
CallBuddy-AI currently runs as a modular-monolith Node.js/Express 5 + Socket.IO backend paired with a React 19 + Vite 8 browser SPA and MongoDB persistence.

## 2. Backend (`backend/`)
- **Entry & HTTP/Socket Server:** [backend/server.js](../backend/server.js)
  - Custom DNS override (`1.1.1.1`, `8.8.8.8`) for Windows Node 24 SRV resolution.
  - Middleware: origin-checked CORS (`CORS_ORIGINS`, `localhost`, `127.0.0.1`, non-prod `*.trycloudflare.com`), security headers (`nosniff`, `DENY`, `strict-origin-when-cross-origin`, `Permissions-Policy`), JSON body parser (`8mb` default), in-memory IP + per-operation rate limiters.
  - Auth: `bcryptjs` (12 salt rounds), 30-day user JWTs (`createToken`), 24-hour room-scoped JWTs (`createRoomToken`), Socket.IO handshake JWT check (`io.use`).
- **MongoDB Models (`backend/models/`):**
  - `User.js`: `name`, unique lowercase `email`, `password` (bcrypt hash), optional mutable lowercase public `tag` (`^[a-z0-9_]{3,24}$` with partial unique index `{ tag: { $type: "string" } }`), `lastActiveSessionId`, timestamps. (`_id` remains the immutable primary key; legacy tagless accounts remain valid.)
  - `Session.js`: `owner`, `type` (`"text"` | `"voice"`), `title`, `isTitleCustom`, `memorySnapshot` (`[String]`), `messages` (`role`, `content`, `createdAt`).
  - `VoiceRoom.js`: `title`, `hostUserId`, `hostName`, `status` (`"active"` | `"ended"`), `endedAt`, `participants` (`participantId`, `name`, `userId`, `isHost`, `joinedAt`, `leftAt`), `transcript` (`participantId`, `speakerName`, `speakerType`, `content`, `createdAt`), sparse unique `inviteCode`.
- **Services (`backend/services/`):**
  - `identity.js`: CallBuddy `@tag` normalization (`normalizeTag`, `formatPublicTag`), validation & reserved-word checks (`validateTag`), prefix search query/limit validation & regex escaping (`validateSearchQuery`, `buildTagSearchPrefixRegex`, `parseSearchLimit`, `escapeRegex`), collision-retry auto-tag generation (`buildAutoTagBase`, `generateAutoTagCandidate`), and MongoDB duplicate-key inspection (`isDuplicateKeyError`).
  - `llmConfig.js`: `getLlmModel()` (`process.env.LLM_MODEL || "qwen/qwen3.8-27b"`) and `formatLlmError()`.
  - `speechProvider.js`: `WhisperProvider` (`STT_MODEL` default `whisper-large-v3-turbo`, non-imperative `DEFAULT_STT_PROMPT`, `sanitizeTranscriptOutput()` artifact filter).
  - `voiceRoomMemory.js`: `buildVoiceRoomMemory()` formats last 28 non-system room turns.
  - `voiceRoomAi.js`: `VOICE_ROOM_SYSTEM_PROMPT`, XML delimiter sanitization (`sanitizeForPrompt`), `createVoiceRoomAiReply()`.
  - `voiceRoomAudioPipeline.js`: `handleAudioChunk()` validates canonical room ID / inviteCode against `socket.data.verifiedRoomId`, buffers chunks, enforces per-participant (16/min) & per-room (36/min) STT limits, deduplicates, and routes `private` (socket-only, unpersisted) vs. `shared` (DB-persisted + room broadcast) responses.
- **REST API Endpoints (`backend/server.js`):**
  - Health: `GET /`
  - Auth: `POST /api/auth/register` (claims optional `@tag` or auto-generates unique tag), `POST /api/auth/login`, `GET /api/auth/me`, `PATCH /api/auth/tag` (authenticated self-tag claim/update, rate-limited)
  - User Discovery: `GET /api/users/search?q=<query>&limit=<1..20>` (authRequired + per-user rate limit `30/min`; case-insensitive partial `@tag` prefix search using partial index `tag_1`; excludes caller and legacy tagless accounts; returns `{ id, tag, displayTag, name }` without email, secrets, or presence placeholders)
  - Text Sessions: `POST /api/sessions`, `GET /api/sessions`, `GET /api/sessions/:sessionId`, `PATCH /api/sessions/:sessionId`, `DELETE /api/sessions/:sessionId`, `POST /api/sessions/:sessionId/memory`, `POST /api/chat`
  - Speech: `POST /api/speech/transcribe`
  - Voice Rooms: `POST /api/voice-rooms`, `GET /api/voice-rooms/:roomId`, `POST /api/voice-rooms/:roomId/join`, `POST /api/voice-rooms/:roomId/leave`, `POST /api/voice-rooms/:roomId/end`, `POST /api/voice-rooms/:roomId/message` *(unused by frontend)*
  - Prototype: `POST /api/call-preview` *(backend active; Call Studio form locked in UI)*
  - Voice Archive: `GET /api/voice-archive`, `GET /api/voice-archive/:roomId`
- **Socket.IO Events (`backend/server.js`):**
  - Inbound: `voice-room:join`, `voice-room:audio-chunk`, `voice-room:privacy-state`, `webrtc:offer`, `webrtc:answer`, `webrtc:ice-candidate`, `voice-room:leave`
  - Outbound: `webrtc:existing-peers`, `webrtc:peer-joined`, `webrtc:peer-left`, `webrtc:offer`, `webrtc:answer`, `webrtc:ice-candidate`, `voice-room:participant-joined`, `voice-room:participant-left`, `voice-room:privacy-state`, `voice-room:updated`, `voice-room:transcript`, `voice-room:ai-thinking`, `voice-room:ai-response`, `voice-room:speech-error`, `voice-room:ended`

## 3. Frontend (`frontend/src/`)
- **Routing (`RootRouter.jsx` + `main.jsx`):** Pathname-based routing (`/` -> `AuthPage` or `App`; `/voice-room/:roomId` -> `VoiceRoom`).
- **`AuthPage.jsx`:** Login and registration; stores JWT in `localStorage` (`callbuddy_token`).
- **`App.jsx`:** Persistent chat workspace, voice-note mic (`MediaRecorder` -> Base64 -> `/api/speech/transcribe`), Memory Snapshot drawer, Chat Archive drawer, Voice Archive drawer (supports `?section=voice-archive`), Account Settings drawer, and **Call Studio** (live Voice Room creator + locked prototype outbound phone form).
- **`VoiceRoom.jsx`:** Full-mesh `RTCPeerConnection` audio (Google STUN `stun.l.google.com:19302` + `stun1`), Triple Audio Controls (**Friend Mic**, **AI Mic** with Web Audio `AnalyserNode` RMS VAD at `0.026` threshold / `1700ms` silence / `18s` cap, **AI Speaker** `private` vs. `shared`), AI Privacy Dashboard, Smart Participant Panel, and client-side `window.speechSynthesis` TTS.

## 4. Verification Baseline
- `backend/tests/`: 9 Node test suites (`75` passing tests covering identity `@tag` policy & endpoints, user discovery search & security, auth, AI prompt security, LLM config, room security, Socket.IO auth, speech artifact defense, and audio pipeline).
- `frontend/`: ESLint `0` errors / `0` warnings; Vite production build passing.
