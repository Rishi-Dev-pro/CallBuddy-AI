# CallBuddy — Universal Calling Protocol

> **STATUS: PARTIALLY IMPLEMENTED (Identity, Discovery, Devices & Online/Offline Presence) / PROPOSED (1-to-1 Calling, Busy State & Scheduled AI).**
> Phase 1 (`PATCH /api/auth/tag`, `GET /api/users/search`) and Phase 2 Task 2.1 (`POST /api/devices/register`, `presence:register`, `presence:state`, `presence:updated`) are implemented. In-call `"busy"` presence, TURN credentials (`/api/rtc/ice-servers`), and all `call:*` events/endpoints below remain **PROPOSED** until Phase 3+. Existing Voice Room endpoints (`/api/voice-rooms/*`) and Socket.IO events (`voice-room:*`, `webrtc:*`) remain unchanged.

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

## 3. 1-to-1 Call Session State Machine (`PROPOSED`)
Each call creates a server-issued `callId` (UUID / `ObjectId`) with explicit server-controlled transitions:
- `ringing` -> `accepted` | `rejected` | `cancelled` | `missed` (server timeout, e.g., 35s)
- `accepted` -> `connecting` -> `active` (WebRTC connected) -> `ended` | `failed`
- `active` -> `reconnecting` -> `active` | `failed`

### REST Endpoints (`IMPLEMENTED` vs `PROPOSED`)
- `PATCH /api/auth/tag` **`[IMPLEMENTED]`** — Auth required; claims or updates the authenticated user's `@tag`.
- `GET /api/users/search?q=<query>&limit=<1..20>` **`[IMPLEMENTED]`** — Auth required; returns `{ query, count, users: [{ id, tag, displayTag, name }] }` excluding caller and tagless accounts (`availability` field is a **`[PROPOSED — Phase 2]`** extension).
- `GET /api/rtc/ice-servers` **`[PROPOSED]`** — Auth required; returns server-configured STUN + short-lived TURN credentials (never hardcoded in client binaries).
- `GET /api/calls/history` **`[PROPOSED]`** — Auth required; returns paginated call history bound to `req.userId`.
- `POST /api/devices/register` **`[IMPLEMENTED]`** — Auth required (`20/min`); registers `deviceId`, `platform` (`"web" | "windows" | "android" | "test"`), optional `deviceName`/`appVersion`, returning `{ device }`; rejects cross-owner collisions with `409`.

## 4. Socket.IO Calling Events (`PROPOSED`)
All `call:*` events require an authenticated user socket (`socket.data.userId` + bound `socket.data.deviceId`; guest `roomToken` sockets are rejected). **The server NEVER trusts a client-supplied `callerId`, `fromUserId`, or another device's `deviceId`.**

| Event | Direction | Payload & Server Validation |
| :--- | :--- | :--- |
| `call:invite` | Caller -> Server | `{ callType: "human" \| "ai", targetTag?, clientRequestId }` -> For `"human"`, requires `targetTag`, verifies target exists, is not self, and neither caller (`CALLER_BUSY`) nor target (`CALL_BUSY`) is in an active/ringing session; deduplicates retries by `(callerUserId, clientRequestId)`. For `"ai"`, `targetTag` is omitted (or `"@callbuddy"`) and requires explicit user consent without human ringing. Locks `callerUserId` and `callerDeviceId` from `socket.data`; creates `CallSession` (`status: "ringing"`), emits `call:incoming` to callee's active devices and `call:ringing` (`{ callId, callee: { tag, name } }`) to caller device. |
| `call:incoming` | Server -> Callee Devices | `{ callId, caller: { tag, name }, callType, createdAt, expiresAt }` |
| `call:accept` | Callee -> Server | `{ callId }` -> Verifies `socket.data.userId === session.calleeUserId`, bound `socket.data.deviceId`, and `status === "ringing"`. Atomically transitions to `accepted`, locks `calleeDeviceId = socket.data.deviceId`, emits `call:accepted` to caller device and `call:cancelled_elsewhere` `{ callId, reason: "accepted_elsewhere" }` to callee's other devices. |
| `call:reject` | Callee -> Server | `{ callId, reason?: "declined" \| "busy" }` -> Atomically transitions `ringing -> rejected`; emits `call:rejected` to caller device and `call:cancelled_elsewhere` `{ callId, reason: "rejected_elsewhere" }` to callee's other ringing devices. |
| `call:cancel` | Caller -> Server | `{ callId }` -> Verifies `callerUserId` + `callerDeviceId`; atomically transitions `ringing -> cancelled`; emits `call:cancelled` `{ callId }` to all callee ringing devices. |
| `call:missed` | Server -> Both Peers | Emitted when the 35s ringing timer expires (`ringing -> missed`); sends `call:missed` `{ callId }` to caller and `call:cancelled_elsewhere` `{ callId, reason: "missed" }` to all callee ringing devices. |
| `call:cancelled_elsewhere` | Server -> Callee Devices | `{ callId, reason: "accepted_elsewhere" \| "rejected_elsewhere" \| "missed" }` -> Stops ringing on secondary callee devices. |
| `call:signal:offer` | Peer -> Server -> Peer | `{ callId, sdp }` -> Verifies `socket.data.userId` + `socket.data.deviceId` match `(callerUserId, callerDeviceId)` or `(calleeUserId, calleeDeviceId)` and session is in `accepted \| connecting \| active \| reconnecting`; validates `sdp` type/length; relays to the active socket currently mapped to `(otherUserId, otherDeviceId)`. |
| `call:signal:answer` | Peer -> Server -> Peer | `{ callId, sdp }` -> Same strict session + device validation; relays SDP answer to `(otherUserId, otherDeviceId)` socket. |
| `call:signal:ice` | Peer -> Server -> Peer | `{ callId, candidate }` -> Same strict session + device validation; validates candidate length; relays to `(otherUserId, otherDeviceId)` socket. |
| `call:mute` | Peer -> Server -> Peer | `{ callId, muted: boolean }` -> Verifies session + bound device membership; relays mute indicator (`call:peer_muted`) without mutating call lifecycle state. |
| `call:reconnect` | Peer -> Server | `{ callId }` -> After Socket.IO reconnect (new `socket.id` re-bound to `(userId, deviceId)`), verifies active/reconnecting `CallSession` ownership and bound `deviceId`, resets grace timer, and notifies peer via `call:state` to permit ICE restart. |
| `call:state` | Server -> Peers | `{ callId, state: "connecting" \| "active" \| "reconnecting" \| "ended" \| "failed", updatedAt }` -> Server-authoritative lifecycle notifications only; clients cannot arbitrarily push lifecycle state transitions. |
| `call:hangup` | Either Peer -> Server | `{ callId, reason?: "normal" \| "network" }` -> Verifies participant + device membership; records `endedAt` and duration; emits `call:ended` to peer. |
| `call:error` | Server -> Client | `{ callId?, code, message }` -> Structured error (`USER_OFFLINE`, `CALLER_BUSY`, `CALL_BUSY`, `EXPIRED`, `UNAUTHORIZED`, `ICE_FAILED`). |

## 5. Edge Cases, Races & Security Rules
- **Glare / Cancel-Accept & Mutual Invite Races:** Server uses atomic MongoDB state transitions (`findOneAndUpdate` conditioned on `status: "ringing"`) so simultaneous `call:cancel` and `call:accept` resolve deterministically. If `A` and `B` call each other simultaneously, active-ringing user checks reject the overlapping invite with `CALL_BUSY` rather than creating dual sessions.
- **Reconnect Socket Re-Binding:** Socket.IO issues a new `socket.id` on reconnect; routing targets `(userId, deviceId)` lookup rather than stale initial `socket.id` values stored at invite time.
- **AI Calling Parity (`PROPOSED` Phase 5):** Direct and scheduled AI calls reuse `CallSession` with `participantType: "ai"` and explicit user consent flags (`autoAnswerAllowed: false` by default).
