# CallBuddy — Project Charter

## 1. Product Vision
CallBuddy is evolving from a browser-based WebRTC voice-room & AI chat prototype into a unified, cross-platform internet communication ecosystem connecting **Web**, **Windows Desktop**, and **Android** clients through **one shared backend, one identity system, and one calling protocol**.

### Core Identity Model
- Every registered account has an **immutable internal `userId`** (database primary key) and a **mutable, unique public CallBuddy `@tag`** (e.g., `@rishi`, `@alex`).
- Relationships, call logs, and permissions bind to internal `userId`, so changing a `@tag` never breaks history or connections.

### Primary Calling Experiences
1. **Human Calling:** App-to-app internet voice calls (`@tag` search, incoming call invite, accept/reject, mute/unmute, duration tracking, hang-up, reconnection).
2. **Direct AI Calling:** User initiates or receives a scheduled/on-demand voice call with an AI assistant under explicit consent and privacy controls.
3. **AI-Assisted Calling:** Multi-party human conversation where an AI participant can be selectively invited with explicit microphone/speaker privacy controls.

### Product Boundary
- Initial core is **internet-based app-to-app communication only**.
- Traditional PSTN/cellular carrier dialing is **out of scope** for the initial core, though future adapter extension must remain possible.

## 2. Target Architecture
- **Clients:** Web (existing React 19 + Vite 8 app), Windows (future desktop wrapper, e.g., Tauri + React), Android (future React Native client with native calling/audio integration).
- **Backend (Modular Monolith):** Node.js + Express 5 + Socket.IO + MongoDB/Mongoose organized by logical modules (Identity, Discovery, Contacts, Presence, Device Registration, Call Invitations, Call Sessions, WebRTC Signaling, Call History, AI Calling, Scheduled AI Calls, Notifications).
- **Media & Connectivity:** HTTPS REST + Socket.IO signaling/presence + WebRTC live audio using **STUN** for discovery and **TURN** relays when direct P2P fails across symmetric NATs or mobile networks.
- **Scheduled AI Calls:** Persisted in MongoDB and executed by a backend scheduler/worker (never client timers), enforcing consent, availability, retry, and failure states.
- **Portable Hosting:** Provider-agnostic design (candidates: Northflank Sandbox, Render, Oracle Cloud Always Free, Cloudflare Tunnel for local dev); never hardcode vendor-specific runtime assumptions.

## 3. First Meaningful Acceptance Milestone
1. `@rishi` (Web/desktop) searches for `@alex` (separate device/network) and initiates a 1-to-1 internet voice call.
2. `@alex` receives an incoming call invitation and accepts.
3. Both establish a real WebRTC audio connection (direct or via TURN) and converse reliably.
4. After human calling is verified across networks, implement persistent scheduled AI calls, then begin Android client development.

## 4. Development Roadmap
- **Phase 0:** Repository audit, project charter, persistent engineering docs, and calling migration/protocol planning *(Current Phase)*.
- **Phase 1:** Identity foundation (immutable `userId`, unique `@tag`, user discovery, auth).
- **Phase 2:** Presence and device registration (online/offline, multi-device lifecycle).
- **Phase 3:** Universal 1-to-1 calling core (invitations, accept/reject, WebRTC signaling, hang-up, reconnection, STUN/TURN).
- **Phase 4:** Real-world connectivity validation (cross-browser, cross-device, cross-network, TURN relay, recovery).
- **Phase 5:** Persistent scheduled & direct AI calling (DB jobs, worker, STT/LLM/TTS pipeline, consent).
- **Phase 6:** Android React Native client on shared protocol.
- **Phase 7:** Windows desktop client packaging & native audio/notification integration.
- **Phase 8:** Unified ecosystem (contacts, call history sync, AI settings, multi-device behavior).
