# CallBuddy — Universal Calling Protocol

> **STATUS: PARTIALLY IMPLEMENTED (Identity, Discovery, Devices, Presence, 1-to-1 Invitations & Call History) / PROPOSED (1-to-1 WebRTC Media, Hangup/Reconnect, Busy State & Scheduled AI).**
> Implemented through Phase 3 Task 3.1: `PATCH /api/auth/tag`, `GET /api/users/search`, `POST /api/devices/register`, `GET /api/calls/history`, `presence:*`, and 1-to-1 invitation events (`call:invite`, `call:accept`, `call:reject`, `call:cancel` -> `call:outgoing`, `call:incoming`, `call:accepted`, `call:rejected`, `call:cancelled`, `call:ended`, `call:error`). WebRTC 1-to-1 media signaling (`call:signal:*`, `call:hangup`), `"busy"` presence, TURN credentials (`/api/rtc/ice-servers`), and scheduled AI calls remain **PROPOSED** until Task 3.2+. Existing Voice Room endpoints (`/api/voice-rooms/*`) and Socket.IO events (`voice-room:*`, `webrtc:*`) remain unchanged.

## 1. Identity & Addressing Contract
- **Internal User ID (`userId`):** Immutable MongoDB `ObjectId` string used in JWT claims (`sub` / `userId`), database foreign keys, and authorization checks. Never changeable.
- **Public CallBuddy Tag (`tag`):** Unique lowercase handle (proposed format: `^[a-z0-9_]{3,24}$`, displayed with `@` prefix e.g. `@rishi`).
  - Public search and call initiation accept `@tag` (normalized to lowercase without `@`), resolving server-side to `userId`.
  - Authenticated discovery (`GET /api/users/search`, Phase 1) currently returns `{ id, tag, displayTag, name }` — **never** `email`, `password`, or sensitive account fields, and does **not** emit fabricated availability until Phase 2 presence is built (`availability` remains a Phase 2 extension). Internal `userId` (`id`) stays derived from server-verified JWTs in signaling and call records rather than trusting client-supplied caller IDs.
- **Device Identity (`deviceId`):** **`[IMPLEMENTED — Task 2.1]`** Stable per-installation identifier (`^[a-zA-Z0-9._:-]{6,128}$`, excluding reserved `web_default:` prefix) registered with platform metadata (`"web" | "windows" | "android" | "test"`) via `POST /api/devices/register`. Enforces single-owner uniqueness bound to `req.userId` (`409` on cross-account collision).
  - Authenticated user sockets bind `(userId, deviceId) -> socket.id` during Socket.IO handshake (`auth.deviceId`) or `presence:register`, verified against an active `Device` record owned by `socket.data.userId`. Existing Web clients connecting without `auth.deviceId` safely receive an isolated in-memory default key (`web_default:<userId>`); guest `roomToken` sockets are excluded from device binding.

## 2. Presence & Availability (`IMPLEMENTED: online/offline` | `PROPOSED: busy`)
- **States:** `"online" | "offline"` **`[IMPLEMENTED — Task 2.1]`** (`"busy"` **`[PROPOSED — Phase 3]`** once `CallSession` exists).
- **Lifecycle:**
  - Persistent `Device` registrations in MongoDB are strictly decoupled from live connections (`isActive: true` does NOT make an offline device appear online, and server restarts initialize an empty in-memory `PresenceRegistry`).
  - Authenticated user sockets register `(userId, deviceId, platform, connectionSeq)` in memory on connect / `presence:register` and join `user:<userId>` + `presence:authenticated` rooms (guest `roomToken` sockets never join either room).
  - Aggregate status is `"online"` while >= 1 valid device socket is live and transitions `"offline"` only when the user's last connected socket disconnects (generation-safe sequence checks prevent late old-socket disconnects from dropping newer connections; periodic `pruneStaleSockets` clears dead sockets).
  - **Implemented Presence Events & Authorization:**
    - `presence:register` *(Client -> Server, ack callback)*: Authenticated non-guest sockets associate a registered `deviceId` after connecting; rejects guests and unregistered/foreign devices.
    - `presence:state` *(Server -> Self Socket only)*: Sends `{ userId, status, activeDeviceCount, activeSocketCount }` strictly to the owner socket.
    - `presence:updated` *(Server -> `presence:authenticated` room)*: Emits `{ userId, status, updatedAt }` strictly on aggregate `offline <-> online` transitions — omitting internal `socketId`, `deviceId`, emails, and secrets; guest sockets never receive it.
  - **Current Limitation:** Live presence uses a single-process in-memory `Map` registry; multi-instance horizontal scaling requires a shared pub/sub / Redis adapter (`[PROPOSED]` for future scale) while server restarts reset all sessions until clients reconnect.

## 3. 1-to-1 Call Session State Machine (`IMPLEMENTED: Invitation Lifecycle` | `PROPOSED: Media & Active Hangup`)
Each call creates a persistent MongoDB `CallSession` (`_id` returned as `call.id`, preserved without TTL deletion) with atomic `findOneAndUpdate` server-controlled transitions:
- **Implemented (Task 3.1):**
  - `ringing` -> `accepted` | `rejected` | `cancelled` | `missed` (configurable `CALL_INVITE_TIMEOUT_MS`, default `30000ms`, swept on startup and every `5s` via a single server `.unref()` interval + lazy checks).
  - Terminal states (`rejected`, `cancelled`, `missed`, `ended`) cannot be reopened; `accepted` cannot be cancelled via `call:cancel` or rejected via `call:reject`.
- **Proposed (Task 3.2+):**
  - `accepted` -> `connecting` -> `active` (WebRTC connected) -> `ended` | `failed`
  - `active` -> `reconnecting` -> `active` | `failed`

### REST Endpoints (`IMPLEMENTED` vs `PROPOSED`)
- `PATCH /api/auth/tag` **`[IMPLEMENTED]`** — Auth required; claims or updates the authenticated user's `@tag`.
- `GET /api/users/search?q=<query>&limit=<1..20>` **`[IMPLEMENTED]`** — Auth required; returns `{ query, count, users: [{ id, tag, displayTag, name }] }` excluding caller and tagless accounts (`availability` field is a **`[PROPOSED — Phase 3.2]`** extension).
- `GET /api/rtc/ice-servers` **`[PROPOSED]`** — Auth required; returns server-configured STUN + short-lived TURN credentials (never hardcoded in client binaries).
- `GET /api/calls/history?limit=<1..50>&before=<ISO>` **`[IMPLEMENTED]`** — Auth required (`30/min`); returns paginated `getSafeCallSession` history where caller or callee matches `req.userId` (no `deviceId`, secrets, or internal fields).
- `POST /api/devices/register` **`[IMPLEMENTED]`** — Auth required (`20/min`); registers `deviceId`, `platform` (`"web" | "windows" | "android" | "test"`), optional `deviceName`/`appVersion`, returning `{ device }`; rejects cross-owner collisions with `409`.

## 4. Socket.IO Calling Events (`IMPLEMENTED` Invitations vs `PROPOSED` Media/AI)
All `call:*` events require an authenticated user socket (`socket.data.userId`; guest `roomToken` sockets receive `GUEST_NOT_ALLOWED`, unauthenticated sockets receive `UNAUTHENTICATED`). **The server NEVER trusts a client-supplied `callerId`, `calleeId`, or `userId` — events route strictly via verified `user:<userId>` rooms.**

| Event | Direction | Status & Payload / Server Validation |
| :--- | :--- | :--- |
| `call:invite` | Caller -> Server | **`[IMPLEMENTED]`** `{ targetUserId, callType?: "audio", clientRequestId? }` (ack supported). Per-user rate limit (`10/min` across sockets). Rejects `SELF_CALL`, invalid target (`INVALID_TARGET`), offline callee via `presenceRegistry` (`USER_OFFLINE`), duplicate active/ringing invites (`DUPLICATE_INVITATION` backed by partial unique `{ callerId, calleeId }` index on `status: "ringing"`), or existing active call (`INVALID_CALL_STATE`). Creates `CallSession` (`status: "ringing"`, `expiresAt`), emits `call:outgoing` `{ call }` to `user:<callerId>` and `call:incoming` `{ call }` to `user:<calleeId>`. Disconnecting one socket does not cancel the invitation. |
| `call:outgoing` | Server -> Caller Devices | **`[IMPLEMENTED]`** `{ call }` delivered strictly to `user:<callerId>`. *(Note: replaces earlier draft name `call:ringing`.)* |
| `call:incoming` | Server -> Callee Devices | **`[IMPLEMENTED]`** `{ call }` delivered strictly to all authenticated devices in `user:<calleeId>`. |
| `call:accept` | Callee -> Server | **`[IMPLEMENTED]`** `{ callId }` (ack supported). Requires `calleeId === socket.data.userId`, `status === "ringing"`, `expiresAt > now`. Atomic `findOneAndUpdate` ensures at most one device wins `accepted` (second concurrent device gets `INVALID_CALL_STATE`). Emits `call:accepted` `{ call, status: "accepted", acceptedByUserId }` to both `user:<callerId>` and `user:<calleeId>` (notifying secondary callee devices). |
| `call:reject` | Callee -> Server | **`[IMPLEMENTED]`** `{ callId, reason?: "declined" \| "busy" }` (ack supported). Requires `calleeId === socket.data.userId`, `status === "ringing"`, `expiresAt > now`. Atomically sets `rejected` + `rejectedAt`/`endedAt`/`endedBy`; emits `call:rejected` `{ call, status: "rejected", reason }` to both `user:<callerId>` and `user:<calleeId>`. |
| `call:cancel` | Caller -> Server | **`[IMPLEMENTED]`** `{ callId }` (ack supported). Requires `callerId === socket.data.userId`, `status === "ringing"`, `expiresAt > now`. Atomically sets `cancelled` + `cancelledAt`/`endedAt`/`endedBy`; emits `call:cancelled` `{ call, status: "cancelled", reason: "caller_cancelled" }` to both `user:<callerId>` and `user:<calleeId>`. |
| `call:ended` | Server -> Both Peers | **`[IMPLEMENTED for missed timeout]`** `{ call, status: "missed", reason: "timeout" }` emitted idempotently on expiration sweep/startup recovery/lazy expiration to `user:<callerId>` and `user:<calleeId>`. *(Active call hangup `{ callId, reason }` remains `[PROPOSED]` Task 3.2; unifies earlier draft `call:missed`/`call:cancelled_elsewhere` into status-scoped lifecycle events.)* |
| `call:signal:offer` | Peer -> Server -> Peer | **`[PROPOSED]`** `{ callId, sdp }` -> Relays SDP offer between bound peers in `accepted \| connecting \| active \| reconnecting`. |
| `call:signal:answer` | Peer -> Server -> Peer | **`[PROPOSED]`** `{ callId, sdp }` -> Relays SDP answer between bound peers. |
| `call:signal:ice` | Peer -> Server -> Peer | **`[PROPOSED]`** `{ callId, candidate }` -> Relays ICE candidate between bound peers. |
| `call:mute` | Peer -> Server -> Peer | **`[PROPOSED]`** `{ callId, muted: boolean }` -> Relays mute indicator (`call:peer_muted`) without mutating call lifecycle state. |
| `call:reconnect` | Peer -> Server | **`[PROPOSED]`** `{ callId }` -> Permits ICE restart after Socket.IO reconnect. |
| `call:state` | Server -> Peers | **`[PROPOSED]`** `{ callId, state, updatedAt }` -> Server-authoritative WebRTC lifecycle notifications. |
| `call:hangup` | Either Peer -> Server | **`[PROPOSED]`** `{ callId, reason?: "normal" \| "network" }` -> Terminates active/accepted call cleanly. |
| `call:error` | Server -> Client | **`[IMPLEMENTED]`** `{ callId?, code, message }` (`UNAUTHENTICATED`, `GUEST_NOT_ALLOWED`, `INVALID_TARGET`, `SELF_CALL`, `USER_OFFLINE`, `CALL_NOT_FOUND`, `NOT_CALL_PARTICIPANT`, `INVALID_CALL_STATE`, `CALL_EXPIRED`, `RATE_LIMITED`, `DUPLICATE_INVITATION`). |

## 5. Edge Cases, Races & Security Rules
- **Glare / Cancel-Accept & Mutual Invite Races:** Server serializes overlapping invitations via sorted participant locks (`withParticipantLocks`) and uses atomic MongoDB state transitions (`findOneAndUpdate` conditioned on `status: "ringing"`) so simultaneous `call:cancel` and `call:accept` resolve deterministically. If `A` and `B` call each other simultaneously, active-ringing user checks reject the overlapping invite with `INVALID_CALL_STATE` rather than creating dual sessions.
- **Reconnect Socket Re-Binding:** Socket.IO issues a new `socket.id` on reconnect; routing targets `(userId, deviceId)` lookup rather than stale initial `socket.id` values stored at invite time.
- **AI Calling Parity (`PROPOSED` Phase 5):** Direct and scheduled AI calls reuse `CallSession` with `participantType: "ai"` and explicit user consent flags (`autoAnswerAllowed: false` by default).
