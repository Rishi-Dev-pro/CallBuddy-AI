# CallBuddy AI — Secure Tool Registry & Interactive Action Architecture (Phase 7–8)

**Status:** Phase 7 Committed (`f332124`); Phase 8 Interactive Action Ecosystem Implemented in Working Tree (Uncommitted / Unpushed)
**Last Updated:** 2026-12-31

---

## 1. Security Model & Core Principles

CallBuddy AI follows a strict **platform-owned, default-deny** tool architecture:
- Models may **request** registered capabilities, never register tools, invent schemas, bypass policies, execute arbitrary code/shell/filesystem operations, or assert identity/permissions.
- All authorization identity (`actorUserId`, `permissions`, `conversationId`, `channel`, `sessionDoc`, `confirmation`) is resolved strictly from server-verified context (`normalizeIntelligenceRequest` + `toolPolicy`), never from model output or tool arguments.
- Tool outputs are schema-validated, sanitized (`stripControlChars`, `redactSecrets`, `stripBoundaryTags`), size-bounded, and reintroduced strictly inside `<tool_result ... trust="untrusted_data">` XML boundaries.

---

## 2. Tool Registry ([backend/services/tools/toolRegistry.js](../backend/services/tools/toolRegistry.js) & [toolSchema.js](../backend/services/tools/toolSchema.js))

### Validated Definition Contract
Every registered tool must be provided by trusted backend code and pass `validateToolDefinition()`:
- `name`: `^[a-z][a-z0-9_]{1,47}$` (unique across registry)
- `description`: 1..400 control-stripped chars
- `version`: semver `x.y.z`
- `category`: `"profile" | "conversation" | "memory" | "ai_calls" | "system" | "utility"`
- `riskLevel`: `"low" | "medium" | "high" | "critical"`
- `allowedChannels`: non-empty unique subset of `["chat", "voice_room", "scheduled_ai_call", "call_preview"]`
- `requiredPermissions`: up to 16 validated permission strings (e.g., `"profile:read"`)
- `requiresConfirmation`: boolean (`high` **must** enforce `true`)
- `timeoutMs`: integer `50..10000` (default `3000`)
- `maxOutputBytes`: integer `256..16384` (default `4096`)
- `enabled`: boolean (`critical` **cannot** be registered with `enabled: true`)
- `inputSchema` & `outputSchema`: strict JSON schema subset (`type: "object"`, explicit `properties`, `required`, `additionalProperties: false`, bounded depth `<= 4`, zero unsafe keys/symbols/getters)
- `preflight`: optional trusted async/sync validator `(args, trustedContext) => preflightPreview` (stored privately alongside `handler` inside WeakMap; excluded from public metadata)
- `handler`: trusted async/sync function `(args, trustedContext) => result` (stored privately; excluded from public metadata)

- Calling `toolRegistry.freeze()` after startup registration permanently prevents runtime or model-time registration mutations (`TOOL_REGISTRY_FROZEN`). Raw handlers are kept in module-private WeakMap storage via `resolveExecutableTool()` (`toolRegistry.js`) so public `toolRegistry` inspection cannot leak executable handlers.
- Object schemas reject `additionalProperties: true` across both root and nested object definitions (`min <= max`, typed `enum`, pre-bounded output strings).

---

## 3. Execution Lifecycle ([backend/services/tools/toolOrchestrator.js](../backend/services/tools/toolOrchestrator.js))

1. **Request Shape Check:** Verify valid `toolCall` envelope (`id`, `name`, plain object or safe JSON string <= `8192` chars).
2. **Registry Lookup:** Reject unregistered tools (`UNKNOWN_TOOL`).
3. **Argument Validation:** Parse JSON safely (`isPlainObjectStrict` + `hasUnsafeKeysRecursive`) and validate against `toolMeta.inputSchema` (`INVALID_TOOL_ARGUMENTS`).
4. **Duplicate Protection:** Canonical SHA-256 `(toolName + args)` dedup within the same turn blocks repeated identical calls (`DUPLICATE_TOOL_CALL`).
5. **Policy Evaluation:** Default-deny check via `toolPolicy.evaluateToolAccess(...)` across actor auth, guest flag, private mode, channel enablement, risk ceiling, resource ownership, explicit `requiredPermissions`, turn call budget, and single-use confirmation consumption.
6. **Bounded Timeout & Cancellation:** Execute `handler(argsCopy, trustedContext)` under combined `AbortSignal` and `min(toolMeta.timeoutMs, remainingBudgetMs)` with `.unref()` timers and listener cleanup in `finally`. Handler errors never leak raw stacks or credentials (`TOOL_HANDLER_FAILED`).
7. **Output Validation & Redaction:** Validate against `toolMeta.outputSchema` (`INVALID_TOOL_OUTPUT`), scrub control chars/secrets/XML boundary tags, and enforce `maxOutputBytes` (`OUTPUT_SIZE_EXCEEDED`).
8. **Safe Audit & Return:** Record bounded audit telemetry (`toolAuditLogger.record`) and return sanitized structured result.

---

## 4. Permission Policy, Risk Levels & Confirmation ([backend/services/tools/toolPolicy.js](../backend/services/tools/toolPolicy.js))

- **Strict Default Ceiling vs. Phase 8 Interactive Chat Policy (`DEFAULT_CHANNEL_TOOL_POLICY` vs `INTERACTIVE_CHAT_CHANNEL_POLICY`):** By default, `createToolPolicy()` keeps `DEFAULT_CHANNEL_TOOL_POLICY.chat.maxRiskLevel = "low"` (`medium`/`high`/`critical` blocked). In Phase 8, `backend/server.js` explicitly opts Chat into `INTERACTIVE_CHAT_CHANNEL_POLICY` (`chat.maxRiskLevel = "high"`) while keeping `voice_room`, `scheduled_ai_call`, and `call_preview` locked at `enabled: false, maxRiskLevel: "none"` and routing all `medium`/`high` tools through mandatory user confirmation.
- **Default Deny:** Omitting `auth.permissions` yields an empty permission set (`PERMISSION_DENIED`).
- **Risk Classification:**
  - `low`: Safe read-only user/session/capability queries (only risk tier permitted by default in Phase 7).
  - `medium`: Limited non-destructive user-visible operations (blocked under default Phase 7 `"low"` cap).
  - `high`: Consequential actions requiring explicit single-use cryptographic HMAC confirmation (`confirmationService.issueConfirmation`) signed with `resolveToolConfirmationSecret()` (`TOOL_CONFIRMATION_SECRET` >= 32 chars distinct from `JWT_SECRET` in production, or domain-separated 256-bit HKDF subkey `"callbuddy:tool-confirmation:v1"` derived from `JWT_SECRET`), bound to `(actorUserId, conversationId, channel, toolName, canonicalArgsDigest)` (failing closed on unsafe/non-plain `args`) and TTL-bounded. LLM text claiming `"the user approved"` is never accepted.
  - `critical`: Unconditionally prohibited (`RISK_CRITICAL_PROHIBITED`).
- **Expected Production Configuration:** Set `JWT_SECRET` (>= 32 chars, non-placeholder) and optionally a dedicated `TOOL_CONFIRMATION_SECRET` (>= 32 chars, non-placeholder, distinct from `JWT_SECRET`). Weak or colliding explicit secrets in `NODE_ENV=production` fail fast at startup without logging secret material.

---

## 5. Channel Availability Policy

| Channel | Tool Execution | Permitted Built-in Scope | Security Boundary |
|---|---|---|---|
| `chat` (`type === "text"`) | **Enabled** (authenticated owner only) | 4 core read tools + 3 Phase 8 discovery (`lookup_callbuddy_user`, `list_scheduled_ai_calls`, `list_persistent_memories`) + 5 confirmation-gated actions (`rename_conversation`, `schedule_ai_call`, `cancel_scheduled_ai_call`, `delete_persistent_memory`, `clear_persistent_memories`) | Owner-scoped text `session`, explicit permissions, HMAC + MongoDB single-use confirmation for mutations, zero raw credentials/transcripts |
| `voice_room` | **Disabled** (Phase 7 default deny) | None | Shared Voice Rooms & guests cannot access personal user tools |
| `scheduled_ai_call` | **Disabled** | None | Preserves sender/recipient isolation (`recordSummary` / consent) |
| `call_preview` | **Disabled** | None | Script preview only |

---

## 6. Initial Built-in Tools ([backend/services/tools/builtinTools.js](../backend/services/tools/builtinTools.js))

1. `get_user_profile` (`low`, `profile:read`): Returns `{ name, tag, displayTag, hasTag, memberSince }` for `actorUserId` (omits email, bcrypt hash, tokens).
2. `get_conversation_metadata` (`low`, `conversation:read`): Returns `{ sessionId, title, type, isTitleCustom, messageCount, createdAt, updatedAt }` after owner verification (omits raw `messages` and `memorySnapshot`).
3. `get_memory_summary` (`low`, `memory:read_summary`): Returns consent-gated category counts + up to `5` sanitized highlights (<= 140 chars each) only when `allowPersistentMemoryRead && memoryEnabled`.
4. `get_app_capabilities` (`low`, `system:capabilities.read`): Returns active model, supported CallBuddy modes, and tools authorized for the current actor/channel.

---

## 7. Intelligence Core Loop & Limits ([conversationOrchestrator.js](../backend/services/intelligence/conversationOrchestrator.js))

- **Flow:** User Input -> Safety Guard -> Context/Memory Assembly -> Model Gateway (`tools` passed *only* when `allowToolExecution === true` and `permittedTools.length > 0`) -> Tool Orchestrator -> `<tool_result trust="untrusted_data">` -> Bounded Follow-up Model Turn -> Sanitized Output.
- **Default Bounds:** `maxToolCallsPerTurn: 4` (shared between `conversationOrchestrator` and `toolPolicy`), `maxRounds: 3` (final fallback synthesis omits `tools` so loops always terminate), `totalToolBudgetMs: 12000` (tracking cumulative tool execution wall time; once exhausted, `tools` are omitted immediately on subsequent rounds).
- Requests with `allowToolExecution === false` or 0 permitted tools omit `"tools"` from `modelGateway.complete()` completely.

---

## 8. Audit & Retention ([toolAuditLogger.js](../backend/services/tools/toolAuditLogger.js))

- In-memory bounded ring buffer (`maxEntries: 200`, FIFO eviction).
- Records strictly allowlisted fields: `timestamp`, `requestId`, `toolName`, `toolVersion`, `category`, `riskLevel`, `channel`, `actorRef` (`uid_<last8>`), `status`, `durationMs`, `failureCategory`, and `argsKeys` (key names only).
- **Never logs:** API keys, passwords, JWTs, auth headers, full sensitive argument values, private memories, or private transcripts.

---

## 9. Extending With Future Tools & Known Limitations

- **Registry Safety & ReDoS Protection:** Calling `toolRegistry.freeze()` locks registrations permanently (`TOOL_REGISTRY_FROZEN`), raw handlers remain inside module-private WeakMap storage (`resolveExecutableTool()`, holding both `handler` and optional `preflight`), and string `pattern` validators reject nested quantifiers, quantified alternations, adjacent unbounded repeats, lookarounds, numbered/named backreferences, >100 repeat bounds, missing/oversized `maxLength` (>512), and inputs >512 chars at registration/validation.
- **Known Limitations (Phase 7 -> Evolved in Phase 8):**
  1. **Single-Process Fast-Path Mutex vs. Durable MongoDB Atomicity:** Phase 8 moves pending confirmation storage and action history from in-memory `Map` storage (`toolPolicy.js`) into durable MongoDB `AiAction` records with atomic `findOneAndUpdate` single-use claim transitions and a bounded `DEFAULT_INFLIGHT_STALE_MS = 60000` startup recovery threshold (safe against rolling restarts / live peers running <=10s max tool execution timeouts under normal latency (<60s)). However, multi-instance horizontal scaling is **not** fully supported until `withScheduleLocks` (`aiCallLocks.js`), `toolAuditLogger` (`200`-entry ring buffer), rate limiters, `PresenceRegistry`, and `chatIntelligenceAdapter` idempotency caches are distributed outside process memory.
  2. **Interactive Confirmation UI & APIs Active for Chat Only:** Voice Rooms, Scheduled AI Calls, Call Preview, and Guest contexts remain locked (`allowToolExecution: false`).

---

## 10. Phase 8 Interactive Action Lifecycle & Confirmation Architecture

### Confirmation & State Machine ([backend/models/AiAction.js](../backend/models/AiAction.js), [actionLifecycleService.js](../backend/services/tools/actionLifecycleService.js))
- **Legal Action States:**
  Canonical schema states: `requested` | `validated` | `awaiting_confirmation` | `confirmed` | `executing` | `succeeded` | `failed` | `timed_out` | `cancelled` | `expired` | `rejected`
  In Phase 8 runtime flow, `createPendingActionProposal` inserts validated proposals directly in `awaiting_confirmation` (with `validatedAt` recorded), transitions atomically through `confirmed` → `executing` → `succeeded` | `failed` | `timed_out` (with startup `recoverStaleInFlightActions()` using `DEFAULT_INFLIGHT_STALE_MS = 60000` to reconcile aged orphaned rows without interrupting live executions), and treats non-executed terminal states (`cancelled`, `expired`, `rejected`) as immutable.
- **Cryptographic & Ownership Binding:**
  - Confirmations are issued solely by authenticated server paths inside `actionLifecycleService` using `confirmationService.signConfirmationPayload()` (HMAC-SHA256 signed with `TOOL_CONFIRMATION_SECRET` / HKDF-SHA256 subkey) bound to `(confirmationId, actorUserId, conversationId, channel: "chat", toolName, argsDigest, expiresAt)`, reserving the in-memory `tokens` cache strictly for short-lived 30s single-use post-confirm execution handoffs.
  - `server.js` invokes `await AiAction.createIndexes()` and `await actionLifecycleService.recoverStaleInFlightActions()` (`DEFAULT_INFLIGHT_STALE_MS = 60000` bounded threshold) on MongoDB startup so unique/TTL indexes exist immediately and interrupted stale actions recover without falsely failing live in-flight work.
  - `signatureHmac` (`select: false`) stays strictly server-side in MongoDB and is never returned to clients or LLMs.
  - `executionPayload` is cleared to `null` (and `signatureHmac: ""`) immediately upon reaching any terminal state (`succeeded`, `failed`, `timed_out`, `cancelled`, `expired`, `rejected`).
  - `auditRetentionUntil` schedules a 30-day TTL retention boundary on terminal action records so audit telemetry remains inspectable without unbounded growth.

### Authenticated Action APIs ([backend/routes/actions.js](../backend/routes/actions.js))
All endpoints require `authRequired`, enforce per-user rate limits, reject `$`/prototype-pollution keys, and scope every lookup strictly to `{ actionId, actorUserId: req.userId }`:
- `GET /api/actions?conversationId=...&state=...&page=1&limit=20` — Lazy-expires overdue pending requests for the actor and returns paginated safe action projections (`signatureHmac` and `executionPayload` omitted).
- `GET /api/actions/:actionId` — Retrieves single owned action status (returns `404` on unknown or cross-user IDs).
- `POST /api/actions/:actionId/confirm` — Accepts `{ clientRequestId? }` / `X-Idempotency-Key`. Atomically claims `awaiting_confirmation -> confirmed` in MongoDB, verifies unexpired HMAC + payload digest + session ownership, runs execution through `toolOrchestrator.executeToolCall(...)` + `toolPolicy`, appends a truthful outcome message to the owned `Session`, and handles replay idempotently (`200 deduplicated: true` on already-`succeeded`).
- `POST /api/actions/:actionId/cancel` — Accepts `{ reason? }` and atomically transitions `awaiting_confirmation -> cancelled` (`409 ACTION_NOT_CANCELLABLE` if already confirmed/executed).
- No generic client `POST /api/actions` execution endpoint exists; clients cannot invoke arbitrary registered handlers directly.

### Risk Classification & Initial Action Tools ([builtinTools.js](../backend/services/tools/builtinTools.js), [actionTools.js](../backend/services/tools/actionTools.js))
- `server.js` enables `INTERACTIVE_CHAT_CHANNEL_POLICY` (`chat.maxRiskLevel: "high"`, non-chat channels unchanged at `"none"`/`enabled: false`), while `DEFAULT_CHANNEL_TOOL_POLICY.chat.maxRiskLevel` stays `"low"` for unconfigured `createToolPolicy()` callers.
- **Discovery (`low`, immediate):** `lookup_callbuddy_user` (`users:search`), `list_scheduled_ai_calls` (`ai_calls:read`), `list_persistent_memories` (`memory:read`, consent-gated).
- **Confirmation-Gated Actions (`requiresConfirmation: true`, `preflight`-validated before proposal):**
  - `rename_conversation` (`medium`, `conversation:rename`) — Renames the active owned text `Session` (`isTitleCustom: true`).
  - `schedule_ai_call` (`high`, `ai_calls:schedule`) — Schedules a future AI voice call via `createScheduledAiCall` (`idempotencyKey: actionId`), pre-checking `@tag`, timezone/DST, limits, and recipient consent; never initiates immediate calls.
  - `cancel_scheduled_ai_call` (`high`, `ai_calls:cancel`) — Cancels an owned pending `ScheduledAiCall` via `cancelScheduledAiCall` and invokes live cancellation notifications.
  - `delete_persistent_memory` (`high`, `memory:delete`) — Deletes one owner-scoped `UserMemory` item via `persistentMemoryStore.deleteMemoryById` (reusing tombstones & `memoryRevision`).
  - `clear_persistent_memories` (`high`, `memory:clear`) — Clears all `UserMemory` rows for the authenticated owner via `persistentMemoryStore.clearAllMemories` (`purgeEpoch` + `memoryRevision`).
- **Explicitly Deferred Actions:** `modify_scheduled_ai_call` (no update service in `aiCallScheduler.js`), `archive_conversation` (no archive field on `Session.js`), `delete_conversation` (hard delete lacks soft-delete recovery controls), and all `critical` tools (prohibited).

### Frontend Integration ([actionsApi.js](../frontend/src/services/actionsApi.js), [ActionConfirmationCard.jsx](../frontend/src/components/ActionConfirmationCard.jsx), [App.jsx](../frontend/src/App.jsx))
- `POST /api/chat` returns `pendingActions` and persists linked `actionIds` on `assistantMessage`; `App.jsx` hydrates `/api/actions?conversationId=...` on session load/refresh/reconnect, renders accessible `ActionConfirmationCard` controls inline and inside an **Actions Log** drawer, sends `detectLocalTimezone()` as server reference context, enforces synchronous double-click mutex guards (`submittingActionIdsRef`), and displays countdowns plus truthful executing/succeeded/cancelled/expired/failed/timed_out states without exposing secret confirmation tokens.
