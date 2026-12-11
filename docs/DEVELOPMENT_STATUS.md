# CallBuddy — Development Status

**Last Updated:** 2026-12-11
**Current Phase:** `PHASE 2 — Device Registration & Presence Foundation Complete (Task 2.1 Verified — Next: Phase 3 Task 3.1)`
**Active Branch / Baseline Commit:** `main` (Task 1.2 commit `46efd8b`)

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

## Current Blockers & Constraints
- **TURN Infrastructure Required Before Cross-Network QA (Phase 4):** Current frontend relies solely on Google STUN (`stun.l.google.com:19302`); symmetric NAT / mobile-data calls require a TURN relay configuration (cost implications must be documented per `AGENTS.md` Rule 11 before introducing paid TURN services).
- **In-Memory Rate Limits & Presence:** Rate limits and the live multi-device `PresenceRegistry` reside in single-process Node memory (`createPresenceRegistry()`). Server restarts clear all live connections (rebuilt cleanly on client reconnect), `"busy"` call status awaits Phase 3 `CallSession`, and multi-instance scaling will require a shared Redis adapter later.

## Exact Next Small Implementation Task
**Task 3.1 — 1-to-1 `CallSession` Model & Call Invitation Lifecycle (`call:invite`, `call:accept`, `call:reject`, `call:cancel`)**
- **Scope:**
  - Introduce persistent `CallSession` schema in `backend/models/CallSession.js` tracking `callerUserId`, `callerDeviceId`, `calleeUserId`, `calleeDeviceId`, `callType` (`"human" | "ai"`), `clientRequestId` idempotency, and server-authoritative status (`ringing -> accepted | rejected | cancelled | missed -> connecting -> active -> ended | failed`).
  - Implement atomic Socket.IO call invitation, multi-device `call:incoming`, `call:accept` (`call:cancelled_elsewhere` to secondary callee devices), `call:reject`, `call:cancel`, and 35s ringing timeout (`call:missed`) for authenticated non-guest sockets bound to registered devices.
  - Add backend unit, glare/race (`findOneAndUpdate`), and cross-user authorization tests in `backend/tests/`.
- **Acceptance Criteria:**
  - Unauthenticated or guest `roomToken` sockets cannot send or accept `call:*` events.
  - Concurrent `call:accept` / `call:cancel` or overlapping busy calls resolve deterministically without dual active sessions.
  - Existing Voice Rooms, device registration, presence, discovery, identity, frontend lint/build, and all backend tests pass; Gravitas independent review approves before commit.
