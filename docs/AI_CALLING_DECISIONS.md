# CallBuddy — AI Calling Architecture Decisions

> Records key architectural choices, rejected alternatives, tradeoffs, and open questions from Task 4.1.

## AI-ADR-001: Explicit `CallBuddy AI` Sponsorship Identity Instead of Synthetic Human `User` Rows
- **Decision:** Identify AI calls via reserved system agent metadata (`agentKey: "callbuddy_ai"`, `displayName: "CallBuddy AI"`) linked to `senderId` / `senderTagSnapshot` (`"CallBuddy AI on behalf of @rishi"`), using `@callbuddy` (already reserved in `backend/services/identity.js`), rather than inserting fake `User` documents for AI callers.
- **Alternatives Considered:**
  1. Creating a virtual `User` account `@callbuddy_ai` so `CallSession` treats AI identically to human users. *Rejected:* Pollutes `GET /api/users/search`, auth tokens, and `Device` ownership checks; increases risk of ambiguous caller identity if sender attribution is separated.
  2. Displaying the human sender `@rishi` directly on AI calls. *Rejected:* Violates anti-impersonation requirement; recipient must immediately know an AI agent is speaking on `@rishi`'s behalf.
- **Tradeoffs:** Requires `CallSession` and signaling UI (`Task 4.2/4.3`) to support optional `callerType: "human" | "ai"` + `onBehalfOf` display metadata cleanly while preserving backward compatibility for existing human `CallSession` docs.

## AI-ADR-002: Durable MongoDB Lease-Claim Scheduler Before External Queue Infrastructure
- **Decision:** Persist scheduled AI calls in MongoDB (`ScheduledAiCall`) and claim due calls via atomic `findOneAndUpdate` lease locks (`status`, `leaseOwner`, `leaseExpiresAt`, `attemptCount`, `nextRetryAt`) inside a server-side polling loop, rather than installing Redis + BullMQ or relying on in-memory `setTimeout` timers.
- **Alternatives Considered:**
  1. Server `setTimeout` map. *Rejected:* Loses all future scheduled calls on process restart/deploy (`ADR-005`).
  2. BullMQ + Redis immediately. *Rejected:* Adds mandatory paid/external Redis state (`ADR-001`, `ADR-006`, `AGENTS.md` Rule 11) before any AI call execution traffic exists; dual-source-of-truth sync between MongoDB business state and Redis jobs adds failure modes.
- **Tradeoffs:** Polling introduces bounded dispatch jitter (e.g., `2s–5s` poll interval), which is completely acceptable for human-scheduled voice calls (`>= 1 min` lead time). Clean repository/claimer interface keeps future Redis/queue extraction straightforward if multi-region scale demands it.

## AI-ADR-003: Standard JS `Intl.DateTimeFormat` IANA Timezone & DST Resolution
- **Decision:** Require valid canonical IANA timezones (validated via `Intl.DateTimeFormat`) plus explicit `"YYYY-MM-DD"` and `"HH:mm"`, converting to canonical `scheduledAtUtc` (`Date`) in pure Node/JS without third-party dependencies, and reject nonexistent DST spring-forward local times cleanly.
- **Alternatives Considered:**
  1. Accepting client-computed UTC timestamps only. *Rejected:* Silently breaks edits across DST changes and loses sender's intended timezone for validation/display.
  2. Adding `luxon` or `moment-timezone`. *Rejected:* Node 24 ships full ICU/IANA timezone data built-in via `Intl.DateTimeFormat`, keeping zero extra dependencies.
- **Tradeoffs:** Ambiguous DST fall-back hours (which occur twice in 1 day/year) deterministically resolve to the earlier UTC instant rather than requiring extra UI disambiguation; documented clearly.

## AI-ADR-004: Preserve Human P2P WebRTC; Build Headless Server AI WebRTC Peer + Server TTS
- **Decision:** Keep existing 1-to-1 human calling on direct WebRTC P2P (`CallSession` + STUN/TURN) untouched, and target a dedicated server-side **Headless WebRTC AI Media Worker** (Opus/PCM RTP <-> VAD + `WhisperProvider` STT <-> Groq LLM <-> Server-side TTS) for direct/scheduled AI calls, rather than browser `window.speechSynthesis` or forcing human calls onto an SFU immediately.
- **Alternatives Considered:**
  1. Browser-hosted AI caller (`VoiceRoom` TTS pattern). *Rejected:* Cannot run when sender's browser is closed; `window.speechSynthesis` produces local speaker audio, not RTP media tracks.
  2. Full LiveKit / mediasoup SFU rewrite now. *Deferred:* High infrastructure/migration cost not justified for 1-to-1 human or 1-to-1 AI calls; remains the planned path only when multi-human + AI conference mixing scales in later phases.
- **Tradeoffs:** Requires selecting and benchmarking a lightweight WebRTC peer transport (`werift` vs `node-datachannel` vs native companion binary) and an explicit cost-reviewed server-side TTS provider in `Task 4.3` before live AI voice works end-to-end.

## AI-ADR-005: Dual-Phase Server-Side Consent Enforcement & Anti-Spam Caps
- **Decision:** Enforce recipient `AiCallPreferences` (`aiCallsEnabled`, `permissionMode`, `quietHours` in recipient's IANA timezone, `blockedSenderIds`, `allowedCategories`, `maxCallsPerDay`) at **both** scheduling creation (`POST`) **and** worker execution claim (`claim` -> `initiating`), alongside per-sender pending call caps.
- **Rationale:** Prevents TOCTOU bypasses when a recipient disables AI calls, enables quiet hours, or blocks a sender *after* a call was scheduled days earlier.

## Open Questions Deferred to Tasks 4.2–4.4
1. **Default Opt-In vs. Explicit Opt-In:** For initial testing/beta accounts, should `aiCallsEnabled` default to `true` (with instant one-click opt-out + quiet hours + per-day limit) or strict explicit opt-in (`false` until user enables in Settings)? Default `true` for registered `@tag` beta accounts with `permissionMode: "anyone"` & `maxCallsPerDay: 3` reduces friction, whereas `false` maximizes privacy — **decide and expose UI toggle in Task 4.2**.
2. **Server TTS Engine Choice (`Task 4.3`):** Local CPU TTS (`piper` / `kokoro` ONNX, $0 API cost, ~300ms latency) vs hosted low-latency TTS API (Groq PlayAI / ElevenLabs / OpenAI TTS, requires cost review per Rule 11).
3. **WebRTC Node Peer Runtime (`Task 4.3`):** Pure TypeScript `werift` (zero C++ native build issues on Windows/Linux containers) vs C++ `node-datachannel` / `livekit-rtc`. Needs a targeted RTP audio spike in Task 4.3.
