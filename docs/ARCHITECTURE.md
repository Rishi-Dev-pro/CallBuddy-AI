# CallBuddy-AI — Current Implemented Architecture

> Reflects **verified implemented state** in the repository (Phase 3 Task 3.2). Remaining WebRTC reconnection/UI/TURN/AI calling components are documented separately in [CALLING_PROTOCOL.md](CALLING_PROTOCOL.md).

## 1. System Overview
CallBuddy-AI currently runs as a modular-monolith Node.js/Express 5 + Socket.IO backend paired with a React 19 + Vite 8 browser SPA and MongoDB persistence.

## 2. Backend (`backend/`)
- **Entry & HTTP/Socket Server:** [backend/server.js](../backend/server.js)
  - Custom DNS override (`1.1.1.1`, `8.8.8.8`) for Windows Node 24 SRV resolution.
  - Middleware: origin-checked CORS (`CORS_ORIGINS`, `localhost`, `127.0.0.1`, non-prod `*.trycloudflare.com`), security headers (`nosniff`, `DENY`, `strict-origin-when-cross-origin`, `Permissions-Policy`), JSON body parser (`8mb` default), in-memory IP + per-operation rate limiters.
  - Auth: `bcryptjs` (12 salt rounds), 30-day user JWTs (`createToken`), 24-hour room-scoped JWTs (`createRoomToken`), Socket.IO handshake JWT check (`io.use`).
- **MongoDB Models (`backend/models/`):**
  - `User.js`: `name`, unique lowercase `email`, `password` (bcrypt hash), optional mutable lowercase public `tag` (`^[a-z0-9_]{3,24}$` with partial unique index `{ tag: { $type: "string" } }`), `lastActiveSessionId`, timestamps. (`_id` remains the immutable primary key; legacy tagless accounts remain valid.)
  - `Device.js`: persistent device registrations (`unique deviceId`, `userId`, `platform: "web" | "windows" | "android" | "test"`, optional `deviceName`, `isActive`, `lastSeenAt`, `metadata`, `timestamps`). Distinct from live socket presence.
  - `CallSession.js`: persistent 1-to-1 call sessions (`callerId`, `calleeId`, `callerDeviceId`, `calleeDeviceId`, `status: "ringing" | "accepted" | "rejected" | "cancelled" | "missed" | "ended"`, `callType: "audio"`, optional `clientRequestId`, `initiatedAt`, `acceptedAt`, `rejectedAt`, `cancelledAt`, `missedAt`, `endedAt`, `expiresAt`, `endedBy`, `endReason`, safe tag/name snapshot `metadata`, `timestamps`). No TTL deletion index; enforces non-self calls, history indexes, and partial unique ringing index per `(callerId, calleeId)`.
  - `Session.js`: `owner`, `type` (`"text"` | `"voice"`), `title`, `isTitleCustom`, `memorySnapshot` (`[String]`), `messages` (`role`, `content`, `createdAt`).
  - `VoiceRoom.js`: `title`, `hostUserId`, `hostName`, `status` (`"active"` | `"ended"`), `endedAt`, `participants` (`participantId`, `name`, `userId`, `isHost`, `joinedAt`, `leftAt`), `transcript` (`participantId`, `speakerName`, `speakerType`, `content`, `createdAt`), sparse unique `inviteCode`.
- **Services (`backend/services/`):**
  - `identity.js`: CallBuddy `@tag` normalization (`normalizeTag`, `formatPublicTag`), validation & reserved-word checks (`validateTag`), prefix search query/limit validation & regex escaping (`validateSearchQuery`, `buildTagSearchPrefixRegex`, `parseSearchLimit`, `escapeRegex`), collision-retry auto-tag generation (`buildAutoTagBase`, `generateAutoTagCandidate`), and MongoDB duplicate-key inspection (`isDuplicateKeyError`).
  - `devices.js`: device registration payload/platform validation (`validateDeviceRegistration`, `isValidDeviceId`), single-owner `deviceId` upsert (`registerUserDevice`, returning `409` on cross-account conflicts), and safe serialization (`getSafeDevice`).
  - `presenceRegistry.js`: generation-safe in-memory multi-device / multi-tab connection tracker (`createPresenceRegistry`) distinguishing live connections from persisted `Device` rows, with stale socket pruning and clean empty reset on server restart.
  - `callSessions.js`: server-authoritative 1-to-1 invitation & active call lifecycle (`createCallInvitation`, `acceptCallInvitation`, `rejectCallInvitation`, `cancelCallInvitation`, `hangupCallSession`, `authorizeCallSignaling`, `expireTimedOutCallSessions`, `getUserCallHistory`, `getSafeCallSession`), atomic MongoDB `findOneAndUpdate` state transitions, endpoint device locking, `CALL_INVITE_TIMEOUT_MS` (default `30000ms`), and strict payload validation.
  - `webrtcSignaling.js`: bounded SDP offer/answer validation (`64KB` limit), trickled & end-of-candidates ICE validation (`4KB` candidate / `8KB` payload cap), and env-driven ICE config builder (`getIceServerConfig()` supporting `RTC_STUN_URLS` + optional `RTC_TURN_*`).
  - `llmConfig.js`: `getLlmModel()` (`process.env.LLM_MODEL || "qwen/qwen3.8-27b"`) and `formatLlmError()`.
  - `speechProvider.js`: `WhisperProvider` (`STT_MODEL` default `whisper-large-v3-turbo`, non-imperative `DEFAULT_STT_PROMPT`, `sanitizeTranscriptOutput()` artifact filter).
  - `voiceRoomMemory.js`: `buildVoiceRoomMemory()` formats last 28 non-system room turns.
  - `voiceRoomAi.js`: `VOICE_ROOM_SYSTEM_PROMPT`, XML delimiter sanitization (`sanitizeForPrompt`), `createVoiceRoomAiReply()`.
  - `voiceRoomAudioPipeline.js`: `handleAudioChunk()` validates canonical room ID / inviteCode against `socket.data.verifiedRoomId`, buffers chunks, enforces per-participant (16/min) & per-room (36/min) STT limits, deduplicates, and routes `private` (socket-only, unpersisted) vs. `shared` (DB-persisted + room broadcast) responses.
- **REST API Endpoints (`backend/server.js`):**
  - Health: `GET /`
  - Auth: `POST /api/auth/register` (claims optional `@tag` or auto-generates unique tag), `POST /api/auth/login`, `GET /api/auth/me`, `PATCH /api/auth/tag` (authenticated self-tag claim/update, rate-limited)
  - User Discovery: `GET /api/users/search?q=<query>&limit=<1..20>` (authRequired + per-user rate limit `30/min`; case-insensitive partial `@tag` prefix search using partial index `tag_1`; excludes caller and legacy tagless accounts; returns `{ id, tag, displayTag, name }` without email, secrets, or presence placeholders)
  - Devices: `POST /api/devices/register` (authRequired + per-user rate limit `20/min`; enforces single-owner `deviceId` ownership bound to `req.userId`, returning `201` on create, `200` on same-user update, `409` on cross-account conflict)
  - Calls: `GET /api/calls/history?limit=<1..50>&before=<ISO-date>` (authRequired + per-user rate limit `30/min`; returns caller/callee call records for `req.userId` ordered newest-first using `getSafeCallSession`)
  - WebRTC Config: `GET /api/rtc/ice-servers` (authRequired + per-user rate limit `30/min`; rejects guest tokens; returns server-configured STUN/optional TURN ICE server config without leaking secrets)
  - Text Sessions: `POST /api/sessions`, `GET /api/sessions`, `GET /api/sessions/:sessionId`, `PATCH /api/sessions/:sessionId`, `DELETE /api/sessions/:sessionId`, `POST /api/sessions/:sessionId/memory`, `POST /api/chat`
  - Speech: `POST /api/speech/transcribe`
  - Voice Rooms: `POST /api/voice-rooms`, `GET /api/voice-rooms/:roomId`, `POST /api/voice-rooms/:roomId/join`, `POST /api/voice-rooms/:roomId/leave`, `POST /api/voice-rooms/:roomId/end`, `POST /api/voice-rooms/:roomId/message` *(unused by frontend)*
  - Prototype: `POST /api/call-preview` *(backend active; Call Studio form locked in UI)*
  - Voice Archive: `GET /api/voice-archive`, `GET /api/voice-archive/:roomId`
- **Socket.IO Events (`backend/server.js`):**
  - Inbound: `voice-room:join`, `voice-room:audio-chunk`, `voice-room:privacy-state`, `webrtc:offer`, `webrtc:answer`, `webrtc:ice-candidate`, `voice-room:leave`, `presence:register` *(auth non-guest only)*, `call:invite`, `call:accept`, `call:reject`, `call:cancel`, `call:signal:offer`, `call:signal:answer`, `call:signal:ice-candidate`, `call:hangup` *(all `call:*` reject unauthenticated & guest `roomToken` sockets)*
  - Outbound: `webrtc:existing-peers`, `webrtc:peer-joined`, `webrtc:peer-left`, `webrtc:offer`, `webrtc:answer`, `webrtc:ice-candidate`, `voice-room:participant-joined`, `voice-room:participant-left`, `voice-room:privacy-state`, `voice-room:updated`, `voice-room:transcript`, `voice-room:ai-thinking`, `voice-room:ai-response`, `voice-room:speech-error`, `voice-room:ended`, `presence:state` *(self-only snapshot)*, `presence:updated` *(`{ userId, status, updatedAt }` to `presence:authenticated` only)*, `call:outgoing`, `call:incoming`, `call:accepted`, `call:rejected`, `call:cancelled`, `call:signal:offer`, `call:signal:answer`, `call:signal:ice-candidate`, `call:ended` *(missed timeout or active hangup)*, `call:error` *(scoped strictly to `user:<callerId>` / `user:<calleeId>` rooms)*

## 3. Frontend (`frontend/src/`)
- **Routing (`RootRouter.jsx` + `main.jsx`):** Pathname-based routing (`/` -> `AuthPage` or `App`; `/voice-room/:roomId` -> `VoiceRoom`).
- **`AuthPage.jsx`:** Login and registration; stores JWT in `localStorage` (`callbuddy_token`).
- **`App.jsx`:** Persistent chat workspace, voice-note mic (`MediaRecorder` -> Base64 -> `/api/speech/transcribe`), Memory Snapshot drawer, Chat Archive drawer, Voice Archive drawer (supports `?section=voice-archive`), Account Settings drawer, and **Call Studio** (live Voice Room creator + locked prototype outbound phone form).
- **`VoiceRoom.jsx`:** Full-mesh `RTCPeerConnection` audio (Google STUN `stun.l.google.com:19302` + `stun1`), Triple Audio Controls (**Friend Mic**, **AI Mic** with Web Audio `AnalyserNode` RMS VAD at `0.026` threshold / `1700ms` silence / `18s` cap, **AI Speaker** `private` vs. `shared`), AI Privacy Dashboard, Smart Participant Panel, and client-side `window.speechSynthesis` TTS.
- **`services/oneToOneCallRtc.js`:** Isolated, reusable 1-to-1 WebRTC audio controller fetching `GET /api/rtc/ice-servers`, requesting microphone access only on explicit call start, preventing duplicate peer connections, buffering early ICE candidates, handling transient `disconnected` vs. `failed`, and performing idempotent track/connection/listener cleanup on hangup. *(Not yet wired into Call Studio UI.)*

## 4. Verification Baseline
- `backend/tests/`: 12 Node test suites (`116` passing tests covering identity `@tag` policy & endpoints, user discovery search & security, device registration & multi-device presence lifecycle, 1-to-1 `CallSession` model/invitation/races/timeouts/history, WebRTC signaling/SDP/ICE validation/hangup/`/api/rtc/ice-servers`, auth, AI prompt security, LLM config, room security, Socket.IO auth, speech artifact defense, and audio pipeline).
- `frontend/`: Node test suite (`6` passing tests in `tests/oneToOneCallRtc.test.js`), ESLint `0` errors / `0` warnings; Vite production build passing. *(Physical-device two-way WebRTC audio verification not yet performed.)*
