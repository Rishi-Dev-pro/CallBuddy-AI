# CallBuddy — Calling Migration Map

> **Audit Classification:** Read-Only Calling Audit (Phase 0 / Step A). Maps existing implemented systems, prototypes, browser dependencies, and migration boundaries before implementing the universal calling core.

## 1. Critical Distinction: Voice Room vs. Call Studio

| Subsystem | Location | Actual State | Scope |
| :--- | :--- | :--- | :--- |
| **A. Existing Voice Room** | [VoiceRoom.jsx](../frontend/src/VoiceRoom.jsx), [server.js](../backend/server.js), [VoiceRoom.js](../backend/models/VoiceRoom.js), `backend/services/voiceRoom*.js` | **`[IMPLEMENTED]`** | Link-based multi-user WebRTC audio mesh, Socket.IO signaling, Triple Audio Controls, Whisper STT + LLM AI participant, Host Voice Archive. |
| **B. Existing Call Studio** | [App.jsx](../frontend/src/App.jsx) (`activeView === "calls"`), `POST /api/call-preview` | **`[IMPLEMENTED]`** (Voice Room Launcher) + **`[PROTOTYPE]`** (Locked PSTN Phone Form) | Left card creates live WebRTC Voice Rooms (`POST /api/voice-rooms`). Right card (`call-form is-locked`) has disabled inputs for recipient, phone number, purpose, duration, and script. `POST /api/call-preview` exists on backend but its UI trigger is disabled. |

## 2. Detailed Inventory of Calling-Related Components

### Frontend Components & Routes
- **`RootRouter.jsx` + `main.jsx`:** Inspects `window.location.pathname` (`/` -> `AuthPage` or `App`; `/voice-room/:roomId` -> `VoiceRoom`). Restores user JWT from `localStorage` (`callbuddy_token`) via `GET /api/auth/me`.
- **`App.jsx`:**
  - Sidebar rail routes between `chat`, `calls` (Call Studio), `memory`, `archive`, `voice-archive`, and `settings`.
  - Call Studio creates Voice Rooms (`POST /api/voice-rooms`) and redirects via `window.location.assign(roomLink)`.
  - Voice Archive fetches `GET /api/voice-archive` and `GET /api/voice-archive/:roomId` and renders transcript drawers.
- **`VoiceRoom.jsx`:**
  - Parses `:roomId` from URL (`inviteCode` or `_id`); resolves canonical `room.id`.
  - Joins via `POST /api/voice-rooms/:roomId/join` (auto-join for logged-in friends, name form for guests).
  - Manages `peerConnectionsRef` (`Map<peerId, RTCPeerConnection>`), Google STUN (`stun.l.google.com:19302`, `stun1.l.google.com:19302`), `localStreamRef` (human audio), `aiStreamRef` (AI VAD + `MediaRecorder`), `window.speechSynthesis` (AI TTS), and `<audio>` DOM elements in `remoteAudioContainerRef`.
- **`services/oneToOneCallRtc.js`:**
  - Isolated reusable 1-to-1 WebRTC media controller (`fetchIceServers`, explicit mic permission/device handling, duplicate `RTCPeerConnection` prevention, ICE buffering, transient vs. terminal state handling, idempotent hangup/cleanup). *(Pending Call Studio UI wiring in Task 3.3.)*

### Backend Endpoints, Socket Events & Models
- **Auth & JWT:** `POST /api/auth/register` (optional `tag` or collision-safe auto-tag), `POST /api/auth/login`, `GET /api/auth/me`, `PATCH /api/auth/tag` (rate-limited authenticated self-tag claim/update). `createToken(userId)` (30d user JWT); `createRoomToken(...)` (24h room JWT). Socket middleware `socketAuthMiddleware` (`io.use`) verifies `token` or `roomToken` and optional registered `auth.deviceId` ownership (rejecting guests and cross-account device spoofing).
- **User Discovery, Devices, Calls & RTC:** `GET /api/users/search?q=<query>` (authRequired + `30/min`), `POST /api/devices/register` (authRequired + `20/min`), `GET /api/calls/history?limit=<1..50>&before=<ISO>` (authRequired + `30/min`), `GET /api/rtc/ice-servers` (authRequired + `30/min`; rejects guest tokens; returns server STUN/optional TURN config).
- **Voice Room REST:** `POST /api/voice-rooms`, `GET /api/voice-rooms/:roomId` (shields transcript/participants for non-members), `POST /join`, `POST /leave`, `POST /end`, `POST /message` (unused by UI), `GET /api/voice-archive`, `GET /api/voice-archive/:roomId`.
- **Prototype REST:** `POST /api/call-preview`.
- **Socket.IO Signaling & Room / Presence / Calling Events:**
  - Client -> Server: `voice-room:join`, `voice-room:audio-chunk`, `voice-room:privacy-state`, `webrtc:offer`, `webrtc:answer`, `webrtc:ice-candidate`, `voice-room:leave`, `presence:register` (auth non-guest only), `call:invite`, `call:accept`, `call:reject`, `call:cancel`, `call:signal:offer`, `call:signal:answer`, `call:signal:ice-candidate`, `call:hangup` (auth non-guest only).
  - Server -> Client: `webrtc:existing-peers`, `webrtc:peer-joined`, `webrtc:peer-left`, `webrtc:offer`, `webrtc:answer`, `webrtc:ice-candidate`, `voice-room:participant-joined`, `voice-room:participant-left`, `voice-room:privacy-state`, `voice-room:updated`, `voice-room:transcript`, `voice-room:ai-thinking`, `voice-room:ai-response`, `voice-room:speech-error`, `voice-room:ended`, `presence:state` (self), `presence:updated` (`presence:authenticated` room only), `call:outgoing`, `call:incoming`, `call:accepted`, `call:rejected`, `call:cancelled`, `call:signal:offer`, `call:signal:answer`, `call:signal:ice-candidate`, `call:ended`, `call:error`.
- **MongoDB Models:** `User` (immutable `_id`, optional mutable lowercase `tag` with partial unique index `{ tag: { $type: "string" } }`), `Device` (`unique deviceId`, `userId`, `platform`, `deviceName`, `isActive`, `lastSeenAt`), `CallSession` (persistent 1-to-1 call lifecycle with history indexes, `expiresAt`, no TTL deletion), `Session` (text/voice sessions), `VoiceRoom` (inviteCode-based rooms, participants, transcripts).
- **Identity, Presence, Calling & AI Services:** `identity.js` (`@tag` normalization, validation, reserved tags, auto-tag helpers, prefix search query/limit validation & `escapeRegex`), `devices.js` (registration validation & `409` ownership enforcement), `presenceRegistry.js` (generation-safe in-memory multi-device registry), `callSessions.js` (atomic invitation/accept/reject/cancel/hangup/timeout lifecycle, endpoint locks & history queries), `webrtcSignaling.js` (SDP/ICE validation & `getIceServerConfig`), `llmConfig.js`, `speechProvider.js` (Groq Whisper + prompt-leakage filter), `voiceRoomAi.js`, `voiceRoomMemory.js`, `voiceRoomAudioPipeline.js`.
- **Existing Tests:** 12 backend test suites (116 tests: `auth.test.js`, `ai-security.test.js`, `call-invitations.test.js`, `device-presence.test.js`, `identity.test.js`, `llm-config.test.js`, `room-security.test.js`, `socket-auth.test.js`, `speech-provider.test.js`, `user-discovery.test.js`, `voice-room-pipeline.test.js`, `webrtc-signaling.test.js`) + 1 frontend suite (6 tests in `frontend/tests/oneToOneCallRtc.test.js`).

## 3. Browser-Specific Dependencies (Migration Considerations for Desktop & Android)
The current frontend couples core logic to Web/DOM APIs that must be abstracted when targeting React Native (Android) or desktop native integrations:
1. **Navigation & History:** `window.location.pathname`, `window.location.search`, `window.location.assign()`, `window.history.replaceState()` (`RootRouter.jsx`, `App.jsx`, `VoiceRoom.jsx`).
2. **Storage:** `localStorage` (`callbuddy_token`), `sessionStorage` (`callbuddy_voice_${urlRoomId}`). Mobile requires `AsyncStorage` / secure keychain storage.
3. **Modal Dialogs:** `window.alert()`, `window.confirm()`, `window.prompt()` (`App.jsx`, `VoiceRoom.jsx`).
4. **Clipboard & File Encoding:** `navigator.clipboard.writeText()` (`App.jsx`, `VoiceRoom.jsx`) and `FileReader` (`App.jsx` Base64 voice-note upload).
5. **Media & WebRTC:** `navigator.mediaDevices.getUserMedia`, browser global `RTCPeerConnection` / `RTCSessionDescription` / `RTCIceCandidate`, DOM `<audio>` elements (`document.createElement("audio")` with `srcObject`), `MediaRecorder` (`audio/webm;codecs=opus` fallback chain), Web Audio `AudioContext` + `AnalyserNode`. React Native requires `react-native-webrtc`, native audio session/CallKeep routing, and native audio capture/VAD adapters.
6. **TTS Playback:** `window.speechSynthesis` / `SpeechSynthesisUtterance`. Not available on Android React Native or headless/telephony sinks; needs platform TTS or server-generated audio option later.

## 4. Seven-Category Migration Mapping

| Category | Components / Modules | Migration Action |
| :--- | :--- | :--- |
| **1. Already Works (`[IMPLEMENTED]`)** | JWT Auth (`register`/`login`/`me`), Unique `@tag` identity (`User.tag` partial index + `POST /api/auth/register` auto/explicit tag + `PATCH /api/auth/tag`), Authenticated user discovery (`GET /api/users/search`), Device registration (`Device` + `POST /api/devices/register`) & multi-device Socket.IO presence (`presence:*`), 1-to-1 call lifecycle (`CallSession` + `call:invite`/`accept`/`reject`/`cancel`/`hangup`/timeout + `GET /api/calls/history`), 1-to-1 WebRTC signaling (`call:signal:offer`/`answer`/`ice-candidate`, `GET /api/rtc/ice-servers`, `oneToOneCallRtc.js`), Persistent Chat + Memory Snapshots, Chat Whisper STT, WebRTC Mesh Voice Rooms, Triple Audio Controls, Private/Shared AI Mode, Host Voice Archive, Socket.IO auth & rate limiters | Keep operational throughout migration. |
| **2. Prototype Only (`[PROTOTYPE]`)** | Call Studio locked PSTN phone form (`call-form is-locked` in `App.jsx`), `POST /api/call-preview` | Keep untouched until Phase 3 Call Studio integration replaces the locked card with real `@tag` calling + AI calling entry points. |
| **3. Incomplete / Missing (`[INCOMPLETE]`)** | Call Studio 1-to-1 calling UI integration (`Task 3.3`), ICE restart/mute signaling (`call:reconnect`, `call:mute`), `"busy"` call presence state, deployed TURN relay server, physical-device audio QA, persistent scheduled AI call jobs/worker | Implement incrementally in Phases 3.3–5 per [PROJECT_CHARTER.md](PROJECT_CHARTER.md). |
| **4. Directly Reusable (`[REUSE DIRECTLY]`)** | `identity.js`, `devices.js`, `presenceRegistry.js`, `callSessions.js`, `webrtcSignaling.js`, `oneToOneCallRtc.js`, `llmConfig.js`, `speechProvider.js`, `voiceRoomAi.js` (sanitization + XML boundaries), `voiceRoomMemory.js`, `bcryptjs` + JWT middleware, CORS & security headers, Socket.IO `socketAuthMiddleware` foundation | Import/reuse directly from Call Studio UI, desktop, Android & AI-call modules. |
| **5. Needs Adapter / Refactor (`[ADAPTER / REFACTOR]`)** | `backend/server.js` (extract modular routes/socket handlers from monolith), WebRTC peer-connection setup in `VoiceRoom.jsx` (extract shared signaling/ICE config builder supporting TURN), `AuthPage.jsx` / `App.jsx` (expose `@tag` setup UI & Call Studio `@tag` search) | Refactor incrementally via backward-compatible adapters. |
| **6. Eventually Replace (`[EVENTUALLY REPLACE]`)** | Hardcoded public-only Google STUN config in `VoiceRoom.jsx`, single-process `Map` rate-limit/presence stores (for multi-instance scaling), locked PSTN form in Call Studio, `window.alert`/`confirm` UX | Replace only after replacement paths are tested and verified. |
| **7. Must Remain Backward-Compatible (`[PRESERVE COMPATIBILITY]`)** | Existing `User` documents without `tag`, `Session` documents & `/api/sessions/*` + `/api/chat`, `VoiceRoom` schema & `/api/voice-rooms/*` + `/api/voice-archive/*`, existing `voice-room:*` and `webrtc:*` Socket.IO event names, `localStorage` `callbuddy_token` key | Never break existing accounts, rooms, transcripts, or backend regression tests. |
