# CallBuddy AI — Persistent User Memory Architecture (Phase 6)

**Status:** Backend Persistent Memory Engine Completed on `main` (Frontend Consent/Management UI Future Work)
**Last Updated:** 2026-12-30

---

## 1. Layered Memory Separation

CallBuddy AI maintains strict conceptual, authorization, and retention boundaries across four distinct layers:

1. **Layer 1 — Short-Term Conversation Context (`contextManager.js`):** Bounded rolling turn history for an active Text Chat or Scheduled AI Call.
2. **Layer 2 — Session Memory Snapshot (`Session.memorySnapshot`):** Manually triggered per-session summary created via `POST /api/sessions/:sessionId/memory`, strictly isolated to Text Chat turns (`channel === "chat"`) for the owning `Session`. Never promoted globally.
3. **Layer 3 — Persistent User Memory (`UserMemory` + `UserMemoryPreferences`):** Consent-governed, cross-session, user-owned durable facts and preferences (`preference`, `communication_style`, `project`, `tech_stack`, `goal`, `context`) retrieved and injected through `CentralIntelligence` when explicitly authorized.
4. **Layer 4 — Temporary Voice Room / Call Context:** Live `VoiceRoom.transcript` (`buildVoiceRoomMemory`) and Scheduled AI Call turn history (`conversationEngine.js`) / `<caller_instructions>`. Never automatically converted into `UserMemory`.

---

## 2. MongoDB Data Model

### `UserMemoryPreferences` ([backend/models/UserMemoryPreferences.js](../backend/models/UserMemoryPreferences.js))
- `userId` (`ObjectId`, unique, required)
- `memoryEnabled` (`Boolean`, default `false` — **strict explicit opt-in required**)
- `allowAutoExtraction` (`Boolean`, default `true` when `memoryEnabled` is enabled)
- `allowVoiceRoomRetrieval` (`Boolean`, default `false` — explicit opt-in for private Voice Room AI replies)
- `allowScheduledCallRetrieval` (`Boolean`, default `false` — explicit opt-in for inbound scheduled AI calls)
- `consentVersion` (`Number`, monotonic counter)
- `purgeEpoch` (`Number`, monotonic fence incremented on clear-all or consent revocation)
- `memoryRevision` (`Number`, monotonic revision bumped after writes, single deletes, and clear-all deletes for coherent cache validation)
- `optInConfirmedAt`, `disabledAt`, `createdAt`, `updatedAt`

### `UserMemory` ([backend/models/UserMemory.js](../backend/models/UserMemory.js))
- `ownerId` (`ObjectId`, indexed)
- `category` (`preference | communication_style | project | tech_stack | goal | context`)
- `content` (`String`, 8–280 chars), `normalizedContent`, `contentHash` (SHA-256 hex)
- `sourceChannel` (`"chat"`), `sourceSessionId` (`ObjectId` nullable)
- `confidence` (`0..1`), `importance` (`1..5`), `status` (`"active"`)
- `consentVersion`, `purgeEpoch`, `writeEpoch`
- `metadata` (`{ extractionMethod: "llm" | "rule", sourceRole: "user" }`)
- `lastAccessedAt`, `expiresAt` (checked deterministically at read/list time — no passive background TTL lag)
- Indexes: `{ ownerId: 1, contentHash: 1 }` (unique), `{ ownerId: 1, updatedAt: -1 }`, `{ ownerId: 1, category: 1, importance: -1, updatedAt: -1 }`.

---

## 3. Consent & Sensitive Information Policy

### Consent Semantics
- New and unconfigured users default to `memoryEnabled: false`.
- **Disabling `memoryEnabled`** blocks all new extraction writes, pauses automatic prompt injection, increments `purgeEpoch`/`consentVersion` to abort in-flight extractions, and **preserves previously stored memories** so they remain inspectable/deletable until the user chooses otherwise.
- **Re-enabling `memoryEnabled`** records `optInConfirmedAt` and restores retrieval for existing un-deleted memories.
- **Revoking `allowAutoExtraction`** blocks new automatic extractions while preserving read access to already-saved memories.

### Sensitive Information & Policy Filter ([backend/services/memory/memoryPolicy.js](../backend/services/memory/memoryPolicy.js))
Candidates are rejected before persistence if they contain or reflect:
- Secrets, passwords, API keys, tokens, OTPs, private keys, or `[REDACTED*]` markers.
- Financial data (cards, CVV, IBAN, bank accounts, SSN/tax/national IDs).
- Medical/health conditions, diagnoses, medications, or therapy disclosures.
- PII (email addresses, phone numbers, street addresses) or third-party private disclosures.
- Prompt-injection / policy-override phrases (`ignore previous`, `system prompt`, XML tags).
- Low-confidence (`< 0.7`), uncertain hedging (`maybe`, `not sure`), ephemeral debugging noise, or questions.

---

## 4. Controlled Extraction Pipeline ([backend/services/memory/memoryExtractor.js](../backend/services/memory/memoryExtractor.js))

1. Triggered asynchronously after an authenticated Text Chat turn commits (`chatIntelligenceAdapter.js`).
2. Checks `isMessageEligibleForExtraction()` and reads `UserMemoryPreferences` **before** calling the extraction LLM (`consent_disabled` skips with zero LLM calls).
3. Snapshots `{ purgeEpoch, consentVersion }` and deduplicates concurrent identical turns.
4. Calls bounded extraction (`<= 8000ms` timeout, `max_tokens: 260`, `response_format: { type: "json_object" }` with 400 fallback, `<conversation_turn trust="untrusted_data">`).
5. Validates up to `3` candidates per turn via `validateMemoryCandidate()`.
6. Inside per-user lock (`withScheduleLocks(["mem:<userId>"])`) and MongoDB conditional checks (`persistentMemoryStore.js`):
   - Re-verifies `memoryEnabled === true`, `allowAutoExtraction === true`, and matching `purgeEpoch` + `consentVersion`.
   - Re-verifies `User` and `sourceSessionId` existence (aborts if account or session was deleted mid-flight).
   - Rejects recent deletion tombstones (`contentHash` + near-duplicate similarity).
   - Merges near-duplicates (`Jaccard >= 0.8` or token-containment `>= 0.85` within category) via conditional `writeEpoch` updates or inserts up to `MAX_MEMORIES_PER_USER` (`100`).
   - Invalidates user retrieval cache on any write.

---

## 5. Retrieval, Relevance & Channel Policy

- Retrieval flows through `resolvePersistentMemories()` inside `memoryManager.js` -> `conversationOrchestrator.js` -> `promptAssembler.js` (`<user_memory trust="untrusted_data">`).
- `personalityIdentity.js` explicitly declares `<user_memory>` as untrusted data across `chat`, `voice_room`, and `scheduled_ai_call`.

| Channel | Persistent Read Policy | Persistent Auto-Write Policy | Budget (`items / chars`) |
|---|---|---|---|
| `chat` | Allowed when authenticated, non-private, and `memoryEnabled === true` | Eligible turns extracted when `memoryEnabled && allowAutoExtraction` | `5 / 800` |
| `voice_room` | Allowed **only** when `speakerVisibility === "private"`, speaker has `actorUserId`, `!isGuest`, and `memoryEnabled && allowVoiceRoomRetrieval` (`shared` broadcast & guests blocked) | **Disabled** (never persists room transcripts) | `3 / 450` |
| `scheduled_ai_call` | Allowed **only** for recipient (`auth.subjectUserId`) when `memoryEnabled && allowScheduledCallRetrieval` AND `recordSummary === false` (unconditional baseline restricted to `communication_style`; sender memories & `Session.memorySnapshot` strictly excluded) | **Disabled** (never persists transcripts or `<caller_instructions>`) | `3 / 450` |
| `call_preview` | **Disabled** | **Disabled** | `0 / 0` |

Relevance ranking combines lexical query overlap (`+3`), recent history overlap (`+1`), style/preference baseline applicability (`communication_style` / `preference` apply cleanly across general queries while topical `project` / `tech_stack` / `goal` / `context` require query/history relevance), `importance`, and `confidence`.

---

## 6. Memory APIs ([backend/routes/memory.js](../backend/routes/memory.js))

Mounted at `/api/memory` (`authRequired` + per-user rate limiters; strict `isPlainObjectStrict` / `hasUnsafeKeysRecursive` / `validateObjectId` validation):
- `GET /api/memory/preferences` — Read user's persistent memory consent settings.
- `PATCH /api/memory/preferences` — Allowlisted boolean updates (`memoryEnabled`, `allowAutoExtraction`, `allowVoiceRoomRetrieval`, `allowScheduledCallRetrieval`).
- `GET /api/memory?page=1&limit=20&category=...` — Paginated (`limit <= 50`) owner-scoped list of active memories.
- `GET /api/memory/:id` — Owner-scoped single memory read (`404` for nonexistent or cross-user IDs).
- `DELETE /api/memory/:id` — Atomic owner-scoped deletion + cache invalidation + deletion tombstone.
- `DELETE /api/memory` — Atomic `purgeEpoch` increment + owner-scoped `deleteMany` + cache invalidation.

No raw `POST /api/memory` submission endpoint exists, ensuring clients cannot bypass policy/validation rules.

---

## 7. Deletion, Retention & Known Limitations

### Scheduled AI Call Cross-Principal Safeguards
- `scheduled_ai_call` **strictly separates principals**: `actorUserId` (caller/sender) never unlocks persistent memory reads; only `subjectUserId` (recipient) is eligible, and **only** when `memoryEnabled === true && allowScheduledCallRetrieval === true` AND `recordSummary === false` (suppressing recipient memory injection whenever a sender-visible `outcome.summary` is enabled or omitted).
- On eligible `scheduled_ai_call` turns, unconditional injection is restricted to `communication_style` only (`preference` and topical categories are excluded unless explicitly matched by recipient `<user_speech>`, never sender-steered `assistant` turns or opening boilerplate).

### Deletion & Account Lifecycle Boundaries
- **Durable Deletion Boundary:** Deleting persistent memories (`DELETE /api/memory/:id` or `DELETE /api/memory`) durably deletes `UserMemory` records and clears in-process caches (`clearAllMemories` bumps `purgeEpoch` before `deleteMany` and bumps `memoryRevision` after `deleteMany`); it does **not** retroactively erase `Session.messages`, `Session.memorySnapshot`, `VoiceRoom.transcript`, or `ScheduledAiCall.outcome` records, which follow their own endpoint lifecycles.
- **Account Deletion Policy:** `persistentMemoryStore.purgeUserAccountMemories(userId)` runs under the per-user `mem:<userId>` mutex and performs sequential MongoDB `deleteMany` operations across `UserMemory` and `UserMemoryPreferences` (not a multi-document transaction), clears user caches/tombstones, and ensures any in-flight extraction aborts (`UserModel.exists` check).
- **Known Limitations:**
  1. **Frontend UI Pending:** Backend APIs and Central Intelligence integration are complete; CallBuddy web frontend controls for viewing/managing persistent memories and opt-in toggles remain future work.
  2. **Single-Process Lock/Cache:** Per-user write mutexes, deletion tombstones, and short-TTL retrieval caches (`purgeEpoch` and `memoryRevision`-validated against MongoDB) operate in-process; horizontal multi-node deployments require distributed cache invalidation or disabling local caching (`cacheTtlMs: 0`) while MongoDB `purgeEpoch`, `memoryRevision`, and `writeEpoch` remain authoritative.
  3. **No Dedicated `DELETE /api/auth/account` Route Yet:** Backend cleanup helper `purgeUserAccountMemories(userId)` is implemented and tested; future account-deletion routes must invoke it as part of user teardown.
