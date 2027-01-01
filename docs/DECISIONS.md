# CallBuddy â€” Architecture Decisions (ADRs)

## ADR-001: Modular Monolith Backend
- **Decision:** Keep a single Node.js + Express 5 + Socket.IO modular monolith with clean service/model boundaries (`backend/models/`, `backend/services/`, `backend/routes/` as modules grow) rather than splitting into microservices.
- **Rationale:** Minimizes deployment complexity, avoids cross-service auth/latency overhead on free/portable hosting, and keeps one shared signaling + REST origin for Web, Windows, and Android clients.

## ADR-002: Immutable Internal `userId` + Mutable Public `@tag`
- **Decision:** Use MongoDB `User._id` as the permanent internal primary key for all relationships, call history, contacts, and tokens, while adding a unique lowercase `tag` (e.g., `@rishi`) for public discovery.
- **Rationale:** Allows users to update their `@tag` without corrupting call records, contacts, or active sessions, and avoids exposing raw database IDs as human-facing handles.

## ADR-003: Distinct 1-to-1 Calling Core vs. Existing Mesh Voice Room
- **Decision:** Introduce a dedicated 1-to-1 call session model and `call:*` signaling protocol alongside existing `VoiceRoom` (`voice-room:*`) rather than forcing 1-to-1 ringing/accept/reject flows into `VoiceRoom` or deleting Voice Rooms.
- **Rationale:** Voice Rooms are link-based multi-user rooms with host/guest join screens and shared room transcripts; 1-to-1 calling requires user-targeted ringing, accept/reject/busy/timeout state machines, and device-aware notifications. Shared WebRTC/ICE/media helpers can be extracted into reusable adapters once both flows are proven.

## ADR-004: STUN + TURN Relay Support for Real-World Connectivity
- **Decision:** Support configurable ICE server lists (`STUN` + `TURN` credentials issued dynamically by the backend) instead of relying solely on public Google STUN (`stun.l.google.com:19302`).
- **Rationale:** Direct P2P WebRTC fails behind symmetric NATs, strict mobile carrier NATs, and corporate firewalls. A TURN relay fallback is mandatory for reliable Web-to-Android and cross-network calling. Per `AGENTS.md` Rule 11, any paid TURN infrastructure must have its cost implications documented and approved before adoption.

## ADR-005: Persistent Database-Backed Scheduled AI Calls
- **Decision:** Store scheduled AI calls in MongoDB and trigger them via a server-side scheduler/worker loop rather than client timers.
- **Rationale:** Browser and mobile timers stop when tabs close or OS background restrictions sleep the app. Server-side persistence allows reliable due-job dispatch, permission validation, retry tracking, and offline handling.

## ADR-006: Portable Hosting & Zero Vendor Lock-In
- **Decision:** Keep infrastructure dependencies standard (Node.js, Express, Socket.IO, MongoDB, standard HTTPS/WSS) without provider-specific SDK coupling in core business logic.
- **Rationale:** Enables running across local development (with Cloudflare Tunnel), Northflank, Render, or Oracle Cloud Always Free without rewriting core code. Note: in-memory rate limits/presence must eventually support Redis or sticky single-instance limits when scaling horizontally.

## ADR-007: Single-Owner Persistent `Device` + Generation-Safe In-Memory Presence Registry
- **Decision:** Separate persistent MongoDB device registrations (`Device` with globally unique `deviceId` bound to immutable `userId`) from live WebSocket presence (`createPresenceRegistry()` in-memory `(userId -> deviceId -> socketId)` store with monotonic `connectionSeq` guards and stale-socket pruning), while assigning isolated in-memory default web keys (`web_default:<userId>`) to authenticated sockets omitting `auth.deviceId`.
- **Rationale:** Prevents one account from overwriting or hijacking another account's `deviceId` (`409 Conflict`), ensures server restarts never leave stale DB registrations falsely `online`, prevents late old-socket disconnect events from clearing newer tabs/devices, and keeps existing web Voice Room clients working without mandatory device-registration changes.
- **Limitation:** The initial in-memory presence store is single-instance only and must be backed by a shared pub/sub / Redis adapter before horizontal multi-process deployment.

## ADR-008: Server-Authoritative `CallSession` Invitations With Fixed-Interval Timeout Sweeps
- **Decision:** Persist 1-to-1 calls in `CallSession` (`callerId`, `calleeId`, `status`, `expiresAt`, NO TTL index), guard `ringing -> accepted | rejected | cancelled | missed` with atomic MongoDB `findOneAndUpdate({ _id, status: "ringing", expiresAt: ... })`, unify `call:*` events onto `user:<userId>` multi-device Socket.IO rooms (`call:outgoing` on invite, `call:ended` for `missed` timeouts, `call:accepted`/`call:rejected`/`call:cancelled` broadcast to both participants' authenticated rooms), and expire timed-out invitations via startup recovery + a single `5s` `.unref()` sweep interval + lazy per-call expiration checks rather than allocating per-call timers.
- **Rationale:** Atomic conditional transitions eliminate dual-device accept races and accept/cancel/timeout glares without distributed locks; fixed-interval sweeps bound server timer memory and survive process restarts cleanly; preserving `CallSession` rows supports auditability and `GET /api/calls/history`.
- **Limitation:** Multi-instance deployments would need a shared Socket.IO adapter and coordinated sweep worker, and terminating `accepted` calls (`call:hangup`) plus WebRTC signaling (`call:signal:*`) remain deferred to Task 3.2.

## ADR-009: Endpoint-Locked 1-to-1 WebRTC Signaling & Isolated Client Media Controller
- **Decision:** Lock WebRTC signaling (`call:signal:offer`, `call:signal:answer`, `call:signal:ice-candidate`) strictly to the verified `CallSession` endpoints (`callerDeviceId` and `calleeDeviceId` when bound, rejecting secondary devices with `NOT_ACTIVE_ENDPOINT`), validate SDP/ICE structures server-side (`backend/services/webrtcSignaling.js`), expose STUN/TURN configuration solely via authenticated `GET /api/rtc/ice-servers`, and isolate the client WebRTC state/media controller inside `frontend/src/services/oneToOneCallRtc.js` rather than modifying `VoiceRoom.jsx`.
- **Rationale:** Prevents secondary logged-in devices from silently negotiating conflicting `RTCPeerConnection`s, keeps TURN credentials off frontend source bundles, avoids regressions in working mesh Voice Rooms, and guarantees idempotent microphone/connection/listener teardown on hangup or failure.
- **Limitation:** Device handoff (`call:reconnect`/endpoint transfer), live ICE restart across IP changes, deployed managed TURN credentials (env supports temporary static TURN credentials when configured), and live two-way audio on physical devices remain deferred until Task 3.3 / Phase 4.

## ADR-010: App-Level Authenticated Socket Lifecycle & Strict Endpoint Ownership in Call Studio
- **Decision:** Mount one authenticated `socket.io-client` connection and `createCallStudioController()` instance at the authenticated `App` shell level (coupled with per-user `localStorage` `deviceId` registration via `POST /api/devices/register` + `presence:register`, deferred whenever a call or invitation is active/in-flight so `socket.data.deviceId` never mutates mid-call), track endpoint ownership strictly per initiating/accepting socket (`call:invite` / `call:accept` ack + `activeEndpointCallId`), render `GlobalCallBanner` outside Call Studio, and keep `CallStudioCallingPanel` + Voice Room creation + locked future AI form cleanly separated from `VoiceRoom.jsx`.
- **Rationale:** Ensures incoming 1-to-1 calls reach logged-in users even while browsing Chat or Archive views, guarantees secondary logged-in devices never capture microphone tracks or emit competing WebRTC offers (`NOT_ACTIVE_ENDPOINT`), prevents mid-call `deviceId` swaps from triggering false `NOT_ACTIVE_ENDPOINT` disconnects on the active socket, avoids premature `io.use` rejection by connecting first and registering `deviceId` cleanly, and releases media/timers/sockets on hangup, unmount, or logout.
- **Limitation:** Presence defaults to `UNKNOWN` until a real-time `presence:updated` event is received during the current socket session, and physical two-device network audio verification remains unperformed (`PHYSICAL-DEVICE AUDIO VERIFICATION NOT PERFORMED`).

## ADR-011: Scheduled AI Calling Identity, MongoDB Lease Scheduler & Headless Server Media Agent
- **Decision:** Identify AI-initiated calls explicitly as `"CallBuddy AI"` (`agentKey: "callbuddy_ai"`, linked to human sponsor `onBehalfOfUserId` without synthetic `User` rows), persist schedules in MongoDB (`ScheduledAiCall` + `AiCallPreferences`, NO TTL index) using standard JS `Intl.DateTimeFormat` IANA timezone/DST conversion and atomic worker lease claims (`aiCallScheduler.js`), enforce recipient consent at both schedule and claim time, keep human 1-to-1 calling on direct WebRTC P2P untouched, and target a headless server-side WebRTC AI Media Worker + Server TTS (instead of browser `window.speechSynthesis`) for live AI call execution.
- **Rationale & Details:** Detailed tradeoff analysis, rejected alternatives, and open questions are recorded in [AI_CALLING_DECISIONS.md](AI_CALLING_DECISIONS.md), [AI_CALLING_ARCHITECTURE.md](AI_CALLING_ARCHITECTURE.md), and [AI_CALLING_FLOW.md](AI_CALLING_FLOW.md).

## ADR-012 · Local Phase A endpoint recovery and presence privacy

An accepted human call stays with its original two endpoints. The single server holds per-call endpoint records for the authenticated user, device and winning socket. A private random key rotates when a replacement socket binds. No device takeover is supported. Never put keys in public call objects, logs, broadcasts or persistent browser storage. A lost key or restart leaves the call subject to lease expiry.

Tag discovery grants no presence access. In the absence of a contact ACL, scope presence to self and the peer of an unexpired accepted human call. Other search results retain their public identity and show unknown availability. No new social graph is stored. Direct invitation admission checks signaling and eligible push independently.

Scheduled AI calls require affirmative recipient consent. A privileged preview signs the recipient ID and displayed name with the arguments. A changed target requires a fresh preview. Direct scheduling in the browser requires selecting a search result. Legacy direct REST clients can still submit a tag without an expected ID and cannot confirm a privileged action through that route.
