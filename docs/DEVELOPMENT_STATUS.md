# CallBuddy — Development Status

**Last Updated:** 2026-12-26
**Current Phase:** `PHASE 3 — 1-to-1 Calling UI Integrated in Call Studio (Task 3.3 Verified — Next: Task 3.4 / Phase 4 Connectivity QA)`
**Active Branch / Baseline Commit:** `main` (Task 3.2 commit `0941448`)

## Completed Work
- **v3 Release Candidate & Stabilization (Completed & Pushed on `main`):**
  - Configurable Groq LLM (`qwen/qwen3.8-27b` via `LLM_MODEL`) and Whisper prompt-leakage filtering (`speechProvider.js`).
  - Canonical Voice Room ID / `inviteCode` Socket.IO validation, late-joiner privacy sync, and Host Voice Archive fixes.
  - Frontend ESLint stabilization (`0` errors, `0` warnings) and clean Vite production build.
  - Verified baseline: `46/46` backend tests passing, live security QA passing, multi-origin browser E2E verified, `README.md` + 8 screenshots published.
- **Phase 0 Ecosystem Foundation (Current Session):**
  - Established `AGENTS.md`, `docs/PROJECT_CHARTER.md`, `docs/ARCHITECTURE.md`, `docs/DECISIONS.md`, `docs/CALLING_MIGRATION_MAP.md`, and `docs/CALLING_PROTOCOL.md`.
  - Completed read-only calling audit separating Voice Room (`[IMPLEMENTED]`) from Call Studio (`[PROTOTYPE]` phone UI + `[IMPLEMENTED]` Voice Room launcher).
  - Independent Gravitas review subagent (`architect` + `gravitas` skill) returned `VERDICT: PASS` after addressing all HIGH/MEDIUM findings (2 LOW protocol polish notes deferred to Phase 3: explicit `calleeUserId` wording on `call:reject`, and separating `call:peer_muted` / `call:media_connected` table rows).
- **Phase 1 — Task 1.1 Identity Foundation (Completed):**
  - Added optional lowercase `tag` (`^[a-z0-9_]{3,24}$`) on `backend/models/User.js` with partial unique index (`partialFilterExpression: { tag: { $type: "string" } }`) preserving legacy tagless `User` documents and immutable `_id`.
  - Created `backend/services/identity.js` with normalization, validation, 26 reserved tags, collision-retried auto-tag generation, and `E11000` helper.
  - Integrated optional explicit/auto `@tag` claiming into `POST /api/auth/register`, exposed `tag` and `displayTag` in `getSafeUser()`, added authenticated rate-limited `PATCH /api/auth/tag`, and ensured `User.createIndexes()` on DB startup.
  - Verified with `62/62` backend tests (`backend/tests/identity.test.js` + existing suites), live MongoDB index & concurrent duplicate registration check, frontend ESLint (`0` errors/warnings), and Vite production build.
- **Phase 1 — Task 1.2 Authenticated User Discovery API (Completed):**
  - Extended `backend/services/identity.js` with `validateSearchQuery()`, `escapeRegex()`, `buildTagSearchPrefixRegex()`, and `parseSearchLimit()` (`min: 2`, `max: 24`, default `limit: 10`, hard ceiling `20`).
  - Added authenticated, per-user rate-limited (`30/min`) `GET /api/users/search?q=<query>&limit=<1..20>` and `getDiscoveryUser()` in `backend/server.js`, returning `{ query, count, users: [{ id, tag, displayTag, name }] }` (excluding caller, excluding legacy tagless accounts, never leaking `email`/`password`, and not fabricating presence fields).
  - Verified with `75/75` backend tests (`backend/tests/user-discovery.test.js` + all existing suites), live MongoDB `.explain("executionStats")` proving partial `IXSCAN` on `tag_1`, ESLint (`0` errors/warnings), and clean Vite production build.
- **Phase 2 — Task 2.1 Device Registration & Presence Foundation (Completed):**
  - Created `backend/models/Device.js` (`deviceId` unique index, `userId`, `platform: "web" | "windows" | "android" | "test"`, `deviceName`, `isActive`, `lastSeenAt`, safe `metadata`) and `backend/services/devices.js` (`validateDeviceRegistration`, `isValidDeviceId` blocking reserved `web_default:` prefix, `registerUserDevice` enforcing single-owner `409 Conflict` including `E11000` race protection, `getSafeDevice`).
  - Added authenticated rate-limited `POST /api/devices/register` (`20/min` per user) and `Device.createIndexes()` on MongoDB startup in `backend/server.js`.
  - Built generation-safe `createPresenceRegistry()` in `backend/services/presenceRegistry.js` tracking `(userId -> deviceId -> socketId)` with monotonic `connectionSeq`, server-restart empty state, default `web_default:<userId>` compatibility for legacy web sockets, and `pruneStaleSockets()`.
  - Extended `socketAuthMiddleware` (`io.use`) and `io.on("connection")` to verify registered `deviceId` ownership on handshake or `presence:register`, isolate guest `roomToken` sockets from `user:<userId>` / `presence:authenticated`, emit self-only `presence:state`, and broadcast aggregate transitions via `presence:updated`.
  - Verified with `94/94` backend tests (`backend/tests/device-presence.test.js` + all prior suites), `4/4` live MongoDB + real Socket.IO client checks, ESLint (`0` errors/warnings), and clean Vite production build.
- **Phase 3 — Task 3.1 `CallSession` Model & 1-to-1 Call Invitation Lifecycle (Completed):**
  - Created `backend/models/CallSession.js` (`callerId`, `calleeId`, `status` enum `ringing | accepted | rejected | cancelled | missed | ended`, `callType: "audio"`, optional `clientRequestId`, lifecycle timestamps, `expiresAt`, non-self validation, history/ringing/partial-unique indexes, and intentionally NO TTL deletion).
  - Implemented atomic call invitation lifecycle in `backend/services/callSessions.js` (`createCallInvitation`, `acceptCallInvitation`, `rejectCallInvitation`, `cancelCallInvitation`, `expireTimedOutCallSessions`, `getUserCallHistory`, `getSafeCallSession`) with configurable `CALL_INVITE_TIMEOUT_MS` (default `30000ms`), documented in `backend/.env.example`.
  - Wired authenticated non-guest `call:invite`, `call:accept`, `call:reject`, `call:cancel` Socket.IO handlers (emitting scoped `call:outgoing`, `call:incoming`, `call:accepted`, `call:rejected`, `call:cancelled`, `call:ended`, `call:error` to `user:<id>` rooms), per-user `call:invite` rate limiting (`10/min`), startup recovery + single `5s` `.unref()` timeout sweep (`sweepExpiredCallInvitations`), and `GET /api/calls/history` (`authRequired` + `30/min` + pagination cap `50`) into `backend/server.js`.
  - Verified with `105/105` backend tests (`backend/tests/call-invitations.test.js` + all prior suites), `4/4` live MongoDB + real multi-device Socket.IO client checks, ESLint (`0` errors/warnings), and clean Vite production build.
- **Phase 3 — Task 3.2 1-to-1 WebRTC Signaling, Active Hangup & ICE Server Config (Completed):**
  - Created `backend/services/webrtcSignaling.js` (`getIceServerConfig()` reading `RTC_STUN_URLS` + optional `RTC_TURN_*`, `validateSdpSignalPayload()`, `validateIceCandidatePayload()`) and `GET /api/rtc/ice-servers` (`authRequired`, `30/min`, rejecting guests `401`).
  - Added `validateHangupPayload()`, atomic idempotent `hangupCallSession()` (`accepted -> ended`), and `authorizeCallSignaling()` (`status === "accepted"` + active `callerDeviceId`/`calleeDeviceId` endpoint lock returning `NOT_ACTIVE_ENDPOINT` for secondary devices) in `backend/services/callSessions.js`.
  - Wired `call:signal:offer`, `call:signal:answer`, `call:signal:ice-candidate` (relayed strictly to `user:<otherUserId>` with `240/10s` per-user limit `checkCallSignalRate`), and `call:hangup` (`call:ended` emitted once across participants) into `backend/server.js`.
  - Created isolated reusable frontend WebRTC controller `frontend/src/services/oneToOneCallRtc.js` (`fetchIceServers`, explicit mic capture + error classification, duplicate peer prevention, ICE buffering, transient disconnect timer vs. terminal failure, idempotent `cleanup()`/`hangup()`), keeping `VoiceRoom.jsx` untouched.
  - Verified with `116/116` backend tests (`backend/tests/webrtc-signaling.test.js` + all prior suites), `6/6` frontend unit tests (`frontend/tests/oneToOneCallRtc.test.js`), `4/4` live MongoDB + real Socket.IO checks, ESLint (`0` errors/warnings), and clean Vite production build. *(Physical-device audio verification NOT PERFORMED.)*
- **Phase 3 — Task 3.3 Minimal 1-to-1 Calling UI in Call Studio (Completed):**
  - Extended `frontend/src/services/oneToOneCallRtc.js` with `setMuted()` (toggling audio `track.enabled` without stopping tracks, resetting cleanly on `cleanup()`) and `event?.track` `MediaStream` fallback.
  - Created `frontend/src/services/callStudioController.js` implementing debounced `@tag` discovery (`GET /api/users/search` with stale-response prevention & self-exclusion), live `presence:updated` tracking (defaulting to `unknown` without polling), per-user browser device registration, strict per-socket multi-device endpoint ownership (`activeEndpointCallId`), single-FSM call state machine, `connected`-gated call duration timer, and complete error/disconnect/logout teardown.
  - Created `frontend/src/components/CallStudioCallingPanel.jsx` (`CallStudioCallingPanel` + `GlobalCallBanner`) and wired authenticated Socket.IO + remote `<audio>` playback + `@tag` Settings display into `frontend/src/App.jsx` & `frontend/src/App.css` while keeping `VoiceRoom.jsx` untouched.
  - Verified with `116/116` backend tests, `16/16` frontend tests (`callStudioController.test.js` + `oneToOneCallRtc.test.js`), ESLint (`0` errors/warnings), Vite production build, and live MongoDB + real `socket.io-client` controller integration checks. *(PHYSICAL-DEVICE AUDIO VERIFICATION NOT PERFORMED.)*
- **Local Network & Android HTTPS Dev Environment Setup (Completed):**
  - Added optional dev TLS support (`SSL_CERT_FILE` / `SSL_KEY_FILE`) and explicit `HOST` binding (`0.0.0.0` default) in `backend/server.js`, keeping HTTP localhost default untouched and MongoDB loopback-bound (`127.0.0.1:27017`).
  - Configured `frontend/vite.config.js` (`host: 0.0.0.0`, `strictPort: true`, optional `VITE_HTTPS_CERT` / `VITE_HTTPS_KEY`, preserved `.trycloudflare.com` host allowlist) and centralized URL resolution in `frontend/src/config/api.js` (preventing `localhost` leaks on LAN devices without modifying `VoiceRoom.jsx`).
  - Added `scripts/dev-lan.mjs` (`info`, `certs`, `start`, `doctor`), updated `.gitignore` (ignoring `.certs/`, `*.key`, `*.crt`, `*.pem`), updated `.env.example` templates, added [docs/ANDROID_LAN_TESTING.md](ANDROID_LAN_TESTING.md), and added `backend/tests/lan-config.test.js` + `frontend/tests/apiConfig.test.js`. *(Verified HTTPS/TLS/CORS/Socket.IO over detected LAN IPv4 `10.166.54.134`; physical-device Android audio still awaits manual user testing.)*

## Current Blockers & Constraints
- **TURN Infrastructure & Physical-Device Audio QA Required (Phase 4):** `GET /api/rtc/ice-servers` defaults to STUN-only (`stun.l.google.com:19302`, `stun1`) unless `RTC_TURN_*` env vars are provided (static env credentials are development-only; paid TURN cost implications must be documented per `AGENTS.md` Rule 11 before adoption). **Physical-device audio verification NOT PERFORMED** — symmetric NAT / mobile-data audio remains unverified until two-device real-network QA runs.
- **In-Memory Rate Limits, Mutexes & Presence:** Rate limits, participant call mutexes, and the live multi-device `PresenceRegistry` reside in single-process Node memory. Server restarts clear all live connections (rebuilt cleanly on client reconnect), `"busy"` call status awaits full UI/call state sync, and multi-instance scaling will require a shared Redis adapter later.

## Exact Next Small Implementation Task
**Task 3.4 / Phase 4 — Reconnection / Mute Signaling & Real-Network Two-Device Connectivity QA**
- **Scope:**
  - Add ICE restart / reconnection (`call:reconnect`), live mute indicator signaling (`call:mute` / `call:peer_muted`), and `"busy"` call presence state, plus execute two-device physical-network WebRTC audio + TURN relay verification.
- **Acceptance Criteria:**
  - Real-device two-way audio passes across separate networks with clean mute/reconnect/hangup indicators and independent Gravitas review before commit.
