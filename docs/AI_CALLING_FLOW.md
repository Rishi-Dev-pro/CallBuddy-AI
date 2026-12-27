# CallBuddy — Scheduled AI Calling Lifecycle, Contracts & Platform Integration

> **Status:** Tasks 4.1–4.3 implemented (`ScheduledAiCall`, `AiCallPreferences`, `routes/aiCalls.js`, `aiCallWorker.js`, `aiMediaPeer.js`, `aiTextToSpeech.js`, `aiConversationSession.js`, `aiMediaBridge.js`, `aiMediaExecutor.js`, and Call Studio live AI calling UI). Hosted TURN provisioning and native background wakeup push (FCM/WNS/Web Push) remain **`PROPOSED`** for Tasks 4.4+.

---

## 1. Scheduling & Execution Sequence

```mermaid
sequenceDiagram
    actor Sender as "Sender (@rishi)"
    participant API as "Express Scheduling API (Task 4.2)"
    participant DB as "MongoDB (ScheduledAiCall / AiCallPreferences)"
    participant Worker as "Durable AI Worker Loop (Task 4.2)"
    participant Signaling as "CallSession + Socket.IO (user:@alex)"
    participant Media as "AI Media Worker (Task 4.3)"
    actor Recipient as "Recipient (@alex)"

    Sender->>API: "Schedule AI call (@alex, date, time, tz, instructions)"
    API->>DB: "Resolve @alex, check AiCallPreferences & daily cap, validate DST"
    API->>DB: "Insert ScheduledAiCall (status: scheduled)"
    API-->>Sender: "201 Created (safe schedule summary)"

    Note over Worker,DB: "At scheduledAtUtc (survives server restarts)"
    Worker->>DB: "Atomic findOneAndUpdate (status scheduled -> queued + lease)"
    Worker->>DB: "Revalidate AiCallPreferences (quietHours, enabled, blocklist, cap)"
    Worker->>Signaling: "Check PresenceRegistry + create AI CallSession (CallBuddy AI on behalf of @rishi)"
    Signaling-->>Recipient: "call:incoming (callerType: ai, onBehalfOf: @rishi)"

    alt "Recipient Accepts"
        Recipient->>Signaling: "call:accept"
        Signaling->>Media: "Bind AI endpoint + exchange SDP offer/answer/ICE"
        Media<<-->>Recipient: "Live 2-way WebRTC Opus Audio (Whisper STT -> Groq LLM -> Server TTS)"
        Media->>DB: "Persist outcome summary + mark completed"
    else "Recipient Rejects or Timeout"
        Recipient-->>Signaling: "call:reject or ring timeout"
        Signaling->>DB: "Mark ScheduledAiCall rejected / missed (no retry for reject)"
    end
```

---

## 2. AI Audio Turn Flow (Server-Side Media Worker — Task 4.3)

```mermaid
flowchart LR
    Rx["Inbound Recipient WebRTC Opus Audio"] --> Decode["Opus Decode to PCM"]
    Decode --> VAD["Server Energy / Voice Activity Detection"]
    VAD --> STT["WhisperProvider STT (reused)"]
    STT --> Guard["Sanitize + Wrap in Untrusted XML Tags"]
    Guard --> LLM["Groq Chat LLM (Caller Instructions + Turn Memory)"]
    LLM --> TTS["Server-Side TTS Engine"]
    TTS --> Encode["PCM to Opus RTP Frames"]
    Encode --> Tx["Outbound AI WebRTC Audio Track"]
```

---

## 3. Comprehensive Failure & Edge-Case Handling

| Scenario | Trigger / Cause | Authoritative Handling |
| :--- | :--- | :--- |
| **Recipient Offline** | `PresenceRegistry` shows 0 live sockets at `scheduledAtUtc` | Phase 1: retry within bounded window or wait for FCM/Web Push wakeup (`Task 4.4`); after max attempts or wake timeout, mark `missed` (`RECIPIENT_OFFLINE`) and notify sender in history. |
| **Recipient Busy** | Recipient already in human or AI `CallSession` (`ringing` / `active`) | Do not interrupt active call; mark `missed` (`RECIPIENT_BUSY`) or reschedule brief retry backoff (`nextRetryAt`) inside remaining lead window. |
| **Recipient Rejects** | Recipient taps Reject (`call:reject`) | Immediately transition `ScheduledAiCall -> rejected`; **never auto-retry** a user rejection. |
| **Recipient Does Not Answer** | Ring timer (`CALL_INVITE_TIMEOUT_MS`) expires | Server sweeps `CallSession -> missed` (`timeout`) and transitions `ScheduledAiCall -> missed`. |
| **AI Service Unavailable** | Groq STT/LLM or Server TTS fails before call starts | Abort before ringing recipient; release lease & retry cleanly up to `maxAttempts` (`3`) or transition `failed` (`AI_PROVIDER_UNAVAILABLE`). |
| **Mid-Call / Startup AI Failure** | STT/LLM/TTS (e.g. `400 model_terms_required`, `401`, `429`, network outage) or WebRTC ICE/connection fails (`DEFAULT_MEDIA_CONNECT_TIMEOUT_MS` `20s`) | All `EventEmitter` errors and async promise rejections are safely trapped (`aiTextToSpeech`, `aiConversationSession`, `aiMediaPeer`, `aiMediaExecutor`) so Node never crashes. Session finishes with `reason: "failed"`, terminates `CallSession` (`status: "ended"`, `endReason: "media_error"`), emits `call:ended` to recipient, releases leases, and transitions `ScheduledAiCall -> failed` (`TTS_*` / `AI_MEDIA_FAILURE`, secret-redacted `failureReason`). |
| **Worker Crashes Mid-Lease** | Node process dies while `status: queued` holds a `leaseOwner` | Lease expires (`leaseExpiresAt <= now`); restarted worker reclaims via `claimDueScheduledAiCall` or marks `failed` (`WORKER_LEASE_EXHAUSTED`), and `recoverOrphanedAiCallsOnStartup()` marks stale `initiating`/`ringing`/`active` rows `failed` (`SERVER_RESTART_INTERRUPTED`). |
| **Network Interruption** | WebRTC `failed` or connect timeout occurs on server `aiMediaPeer` | `CallSession -> ended` (`media_error`), `ScheduledAiCall -> failed` (`AI_MEDIA_FAILURE`). |
| **Sender Cancels Mid-Flight** | Sender invokes `DELETE /api/ai-calls/:id` while `scheduled`/`queued`/`waiting_for_media_agent`/`initiating`/`ringing` | Atomic filter cancels `ScheduledAiCall`; if `ringing`, `handleScheduledAiCallCancelled()` cancels the ringing `CallSession`, notifies `aiMediaBridge.notifyCancelled`, and emits `call:cancelled` to `user:<calleeId>`. |
| **Recipient Disables AI Late** | `AiCallPreferences` updated to `disabled` / quiet hours / sender blocked *after* scheduling | `revalidateConsentForExecution()` blocks execution right after lease claim and marks `failed` (`AI_CALLS_DISABLED` / `RECIPIENT_BLOCKED_SENDER`, `outcome.resultStatus: "skipped_due_to_consent"`). |
| **Worker Runs Before Task 4.3 Media Peer** | `processScheduledAiCall()` claims a valid consented due job when `aiMediaExecutor` is not yet configured | Transitions cleanly to `waiting_for_media_agent` (`AI_MEDIA_AGENT_UNAVAILABLE`); never creates fake `CallSession` or `completed` status. |
| **Duplicate Scheduler Workers** | Two Node workers poll MongoDB at the exact same millisecond | Single atomic `findOneAndUpdate` ensures at most one worker transitions `scheduled -> queued` and wins `leaseOwner`. |

---

## 4. Scheduled AI Call REST Contracts (Task 4.2) & Future Audio Extensions (Task 4.3)

| Interface | Contract | Authorization & Validation |
| :--- | :--- | :--- |
| `POST /api/ai-calls` | Create scheduled AI call (`recipientTag`, `date` + `time` or `scheduledLocalDateTime`, `timezone`, `instructions`, `mode?`, `category?`, `voiceId?`, `idempotencyKey?`) | `authRequired` + per-user rate limit; sender derived from JWT; `instructions` raw `<=2000` chars (`5..1000` trimmed sanitized); enforces explicit opt-in (`AI_CALLS_DISABLED`), caps, DST, and `AiCallPreferences`. |
| `GET /api/ai-calls` | Paginated sender list (`status?`, `page?`, `limit<=50`) | `authRequired`; strictly `senderId === req.userId`, sorted `{ createdAt: -1, _id: -1 }`, strips leases/`idempotencyKey`. |
| `GET /api/ai-calls/:id` | Retrieve single scheduled AI call | Validates ObjectId (`400` if invalid); owner sees full safe payload (`viewerRole: "sender"`); recipient sees redacted delivery view (`viewerRole: "recipient"`, NO `instructions`) only once past private `scheduled`/`queued`/`cancelled` prep stages; unauthorized users get `404`. |
| `DELETE /api/ai-calls/:id` | Cancel pending scheduled call (`status in PENDING_SCHEDULED_AI_STATUSES`) | Strictly `senderId === req.userId` via atomic `cancelScheduledAiCall`; rejects terminal/`active` states cleanly. |
| `GET /api/ai-calls/preferences` | Read caller's `AiCallPreferences` (fail-closed `aiCallsEnabled: false` default) | Strictly `userId === req.userId`; returns resolved allowlist/blocklist safe `@tag` profiles alongside IDs. |
| `PATCH /api/ai-calls/preferences` | Update caller's `aiCallsEnabled`, `permissionMode`, `timezone`, `allowedSenderIds`/`Tags`, `blockedSenderIds`/`Tags`, `allowedCategories`, `maxCallsPerDay`, `recordSummary`, `quietHours` | Strictly `userId === req.userId`; strict field allowlist & ObjectId/`@tag`/TZ validation; `recordSummary` defaults `false` (explicit opt-in); no self allow/block; blocklist overrides allowlist. |
| `call:incoming` extension (`IMPLEMENTED — Task 4.3`) | Adds `callerType: "human" \| "ai"`, `onBehalfOf: { id, tag, displayTag, name }`, `aiAgent`, and `call:ai-state` (`thinking \| speaking \| listening \| ended`) | Enforces distinct UI label (`CallBuddy AI` + `on behalf of @tag`) and truthful server AI state indicator. |

---

## 5. Multi-Platform Matrix & Background Wakeup Strategy

All platforms (**Web**, **Windows Desktop**, **Android**) authenticate against one backend (`callbuddy.app` planned web portal / `api.callbuddy.app` planned API origin — neither currently DNS-configured) and share one `User._id`, `@tag`, `Device`, `PresenceRegistry`, `CallSession`, and `ScheduledAiCall` core.

### Cross-Platform Calling Matrix (Future Target)
`Web <-> Web`, `Web <-> Windows`, `Web <-> Android`, `Windows <-> Windows`, `Windows <-> Android`, `Android <-> Android` — plus `AI Media Agent <-> {Web, Windows, Android}` — all speaking the identical Socket.IO + WebRTC SDP/ICE + STUN/TURN contract.

### Background Delivery Analysis
1. **Android:** WebSockets die when Android Doze sleeps background apps. Production Android requires **Firebase Cloud Messaging (FCM)** high-priority data messages mapped to **`Device.pushToken`** (`POST /api/devices/register` extension), waking native **`ConnectionService` / `TelecomManager`** incoming-call UI and starting a **`ForegroundService(microphone)`** only on explicit accept.
2. **Windows Desktop:** A desktop wrapper (e.g., Tauri vs Electron evaluated in Phase 7) can keep a lightweight tray connection or use **Windows Notification Service (WNS)** to restore the window and bind WebRTC audio when a scheduled or human call arrives.
3. **Web Browser:** Closed browser tabs cannot accept direct WebSockets; **Web Push (`ServiceWorker` notification)** can alert the user to tap and open Call Studio (`call:incoming` / pending AI session), subject to browser notification permission and background throttling limits.
