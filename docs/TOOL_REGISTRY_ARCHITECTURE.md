# CallBuddy AI — Secure Tool Registry & Execution Architecture (Phase 7)

**Status:** Backend Foundation Implemented (Uncommitted in Working Tree; Frontend Tool Controls Future Work)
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
- `category`: `"profile" | "conversation" | "memory" | "system" | "utility"`
- `riskLevel`: `"low" | "medium" | "high" | "critical"`
- `allowedChannels`: non-empty unique subset of `["chat", "voice_room", "scheduled_ai_call", "call_preview"]`
- `requiredPermissions`: up to 16 validated permission strings (e.g., `"profile:read"`)
- `requiresConfirmation`: boolean (`high` **must** enforce `true`)
- `timeoutMs`: integer `50..10000` (default `3000`)
- `maxOutputBytes`: integer `256..16384` (default `4096`)
- `enabled`: boolean (`critical` **cannot** be registered with `enabled: true`)
- `inputSchema` & `outputSchema`: strict JSON schema subset (`type: "object"`, explicit `properties`, `required`, `additionalProperties: false`, bounded depth `<= 4`, zero unsafe keys/symbols/getters)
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

- **Strict Default Risk Ceiling (`DEFAULT_CHANNEL_TOOL_POLICY.chat.maxRiskLevel: "low"`):** Until interactive user confirmation UI is built in Phase 8+, default chat tool policy keeps `medium`/`high`/`critical` execution unavailable (`RISK_LEVEL_DENIED`), even if higher-risk tools are introduced later.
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
| `chat` (`type === "text"`) | **Enabled** (authenticated owner only) | `get_user_profile`, `get_conversation_metadata`, `get_memory_summary`, `get_app_capabilities` | Owner-scoped session (`session.type === "text"`), explicit permissions, no raw credentials/transcripts |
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

- **Registry Safety & ReDoS Protection:** Calling `toolRegistry.freeze()` locks registrations permanently (`TOOL_REGISTRY_FROZEN`), raw handlers remain inside module-private WeakMap storage (`resolveExecutableTool()`), and string `pattern` validators reject nested quantifiers, quantified alternations, adjacent unbounded repeats, lookarounds, numbered/named backreferences, >100 repeat bounds, missing/oversized `maxLength` (>512), and inputs >512 chars at registration/validation.
- **Known Limitations:**
  1. Single-process in-memory confirmation token store and audit ring buffer (`toolPolicy.js` / `toolAuditLogger.js`) — multi-node horizontal deployments will require Redis/shared confirmation & persistent bounded audit storage.
  2. No high-risk state-mutating tools or interactive user confirmation UI endpoints are wired in Phase 7 (only the confirmation verification engine is implemented and tested).
  3. Voice Room private-speaker tool support remains deferred behind a future safe participant/room permission design.
