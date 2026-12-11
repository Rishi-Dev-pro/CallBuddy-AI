# CallBuddy — Development Status

**Last Updated:** 2026-12-11
**Current Phase:** `PHASE 1 — Identity & Discovery Complete (Task 1.2 Implemented & Verified — Next: Phase 2 Task 2.1)`
**Active Branch / Baseline Commit:** `main` (Task 1.1 commit `0c12095`)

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

## Current Blockers & Constraints
- **TURN Infrastructure Required Before Cross-Network QA (Phase 4):** Current frontend relies solely on Google STUN (`stun.l.google.com:19302`); symmetric NAT / mobile-data calls require a TURN relay configuration (cost implications must be documented per `AGENTS.md` Rule 11 before introducing paid TURN services).
- **In-Memory Rate Limits & Presence:** Current rate limits live in Node memory; single-instance hosting or Redis adapter is needed when scaling horizontally.

## Exact Next Small Implementation Task
**Task 2.1 — Device Registration & Presence Foundation (`Device` Model + Presence Registry)**
- **Scope:**
  - Introduce persistent per-installation device registration (`deviceId`, `platform: "web" | "windows" | "android"`, bound to `req.userId`) via `POST /api/devices/register`.
  - Introduce authenticated Socket.IO `(userId, deviceId) -> socket.id` presence tracking and online/offline lifecycle cleanly separated from existing Voice Room `roomToken` guests.
  - Add backend unit, multi-device authorization, and lifecycle tests in `backend/tests/`.
- **Acceptance Criteria:**
  - Unauthenticated or guest `roomToken` callers cannot register user devices or spoof another user's `deviceId`.
  - Multi-device connect/disconnect transitions track active sockets accurately without breaking existing Voice Room signaling.
  - All existing + new backend tests pass, frontend lint/build remain clean, and Gravitas independent review approves before commit.
