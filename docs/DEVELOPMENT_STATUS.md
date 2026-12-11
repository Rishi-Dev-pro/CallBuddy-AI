# CallBuddy — Development Status

**Last Updated:** 2026-12-11
**Current Phase:** `PHASE 0 — Repository Audit, Project Charter & Migration Planning (Gravitas Reviewed — Ready for Approval)`
**Active Branch / Baseline Commit:** `main` (`abc61a9`)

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

## Current Blockers & Constraints
- **TURN Infrastructure Required Before Cross-Network QA (Phase 4):** Current frontend relies solely on Google STUN (`stun.l.google.com:19302`); symmetric NAT / mobile-data calls require a TURN relay configuration (cost implications must be documented per `AGENTS.md` Rule 11 before introducing paid TURN services).
- **In-Memory Rate Limits & Presence:** Current rate limits live in Node memory; single-instance hosting or Redis adapter is needed when scaling horizontally.

## Exact Next Small Implementation Task
**Task 1.1 — Identity Foundation (`User.tag` Schema, Validation & Registration/Profile Claim)**
- **Scope:**
  - Add optional-at-migration lowercase `tag` field (`^[a-z0-9_]{3,24}$`, reserved words blocked) on `backend/models/User.js` with `partialFilterExpression: { tag: { $type: "string" } }` (or omit `default: null` so unset `tag` remains `undefined`—never use `sparse: true` with `default: null`, which causes `E11000` on multiple tagless legacy users). Keep `User._id` as immutable primary key.
  - Add shared tag normalization/validation helper (`normalizeTag`, `validateTag`, reserved-word list) and expose `tag: user.tag || null` in `getSafeUser()` (`backend/server.js`).
  - Allow optional `tag` in `POST /api/auth/register` and add `PATCH /api/auth/tag` (auth required) so existing accounts can claim or update their `@tag`. Catch Mongoose `11000` duplicate-key race errors cleanly as `409 Conflict`.
  - Add unit & route validation tests in `backend/tests/`.
- **Acceptance Criteria:**
  - Existing users without `tag` continue logging in and using chat/Voice Rooms cleanly.
  - Duplicate `@tag` registration or update returns `409 Conflict` (both pre-check and `11000` race handling).
  - Invalid formats or reserved tags (`admin`, `system`, `callbuddy`, `support`) return clear `400` validation errors.
  - All existing `46` backend tests + new identity tests pass; Gravitas independent review approves before commit.
