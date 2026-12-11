# CallBuddy — Development Status

**Last Updated:** 2026-12-11
**Current Phase:** `PHASE 3 — 1-to-1 Call Invitation Lifecycle Complete (Task 3.1 Verified — Next: Task 3.2)`
**Active Branch / Baseline Commit:** `main` (Task 2.1 commit `a26acf2`)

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

## Current Blockers & Constraints
- **TURN Infrastructure Required Before Cross-Network QA (Phase 4):** Current frontend relies solely on Google STUN (`stun.l.google.com:19302`); symmetric NAT / mobile-data calls require a TURN relay configuration (cost implications must be documented per `AGENTS.md` Rule 11 before introducing paid TURN services).
- **In-Memory Rate Limits & Presence:** Rate limits and the live multi-device `PresenceRegistry` reside in single-process Node memory (`createPresenceRegistry()`). Server restarts clear all live connections (rebuilt cleanly on client reconnect), `"busy"` call status awaits Phase 3 `CallSession`, and multi-instance scaling will require a shared Redis adapter later.

## Exact Next Small Implementation Task
**Task 3.2 — 1-to-1 WebRTC Signaling, Hangup & Reconnection (`call:signal:*`, `call:hangup`, `GET /api/rtc/ice-servers`)**
- **Scope:**
  - Extend `CallSession` lifecycle transitions for accepted calls (`accepted -> connecting -> active -> reconnecting -> ended | failed`) with authenticated `call:hangup`, `call:reconnect`, and `call:state` handlers in `backend/services/callSessions.js` and `backend/server.js`.
  - Relay 1-to-1 WebRTC signaling (`call:signal:offer`, `call:signal:answer`, `call:signal:ice`, `call:mute`) strictly between the verified `(callerId, callerDeviceId)` and `(calleeId, calleeDeviceId)` participants of an active `CallSession` (never trusting client `targetUserId` / `senderId`, rejecting guests and non-participants).
  - Introduce configurable STUN/TURN ICE server configuration endpoint `GET /api/rtc/ice-servers` without introducing paid infrastructure automatically.
- **Acceptance Criteria:**
  - Only the exact two verified peers on an `accepted`/`connecting`/`active` `CallSession` can exchange SDP offers/answers/ICE candidates or hang up.
  - Hanging up records `endedAt`, `endedBy`, duration/reason and notifies the peer across their authenticated room cleanly.
  - Existing Voice Rooms, identity, discovery, device/presence, Task 3.1 invitations, frontend lint/build, and all backend tests pass; Gravitas independent review approves before commit.
