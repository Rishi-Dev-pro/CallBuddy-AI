# CallBuddy-AI

> **An AI-assisted real-time voice communication platform built with WebRTC, Socket.IO, Express, MongoDB, and Groq Cloud AI.**

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-Express%205-339933?logo=nodedotjs&logoColor=white)](backend/package.json)
[![React](https://img.shields.io/badge/React-19%20%2B%20Vite%208-61DAFB?logo=react&logoColor=black)](frontend/package.json)
[![Socket.IO](https://img.shields.io/badge/Realtime-Socket.IO%20%2B%20WebRTC-010101?logo=socketdotio&logoColor=white)](backend/server.js)
[![MongoDB](https://img.shields.io/badge/Database-MongoDB%20%2B%20Mongoose-47A248?logo=mongodb&logoColor=white)](backend/models/VoiceRoom.js)

**Repository:** [https://github.com/Rishi-Dev-pro/CallBuddy-AI](https://github.com/Rishi-Dev-pro/CallBuddy-AI)

---

## Overview

**CallBuddy-AI** is an AI-assisted communication platform where multiple participants can talk directly over browser-based WebRTC peer-to-peer audio while selectively involving an AI assistant in the conversation—alongside a persistent, session-isolated AI text workspace.

Unlike a traditional single-user text chatbot, CallBuddy-AI treats the AI as an **explicitly controlled room participant**. Each person in a Voice Room has independent controls over what human peers hear (**Friend Mic**), when speech is captured for AI transcription (**AI Mic**), and whether AI transcripts and replies stay **Private** to their own browser or are **Shared** into the room's persistent log.

> [!NOTE]
> **Implementation Scope:** CallBuddy-AI v3 is an operational browser-based WebRTC and text-session application. A locked **Call Studio** UI prototype and script-preview endpoint (`POST /api/call-preview`) exist for a planned outbound telephone workflow, while **PSTN phone dialing, background job scheduling, and server-side telephony TTS are not implemented**. See [Current Capabilities and Future Scope](docs/CURRENT_CAPABILITIES_AND_FUTURE_SCOPE.md) for the full boundary specification.

---

## Preview

All screenshots below were captured directly from the locally running CallBuddy-AI application using a synthetic demo account (`1440×900` desktop and `390×844` mobile viewports).

| Entry & Authentication | Authenticated Workspace | Live AI Chat Response |
| :---: | :---: | :---: |
| ![CallBuddy-AI Authentication Page](docs/screenshots/landing-page.png) | ![CallBuddy-AI Chat Workspace Dashboard](docs/screenshots/dashboard.png) | ![CallBuddy-AI Live Response](docs/screenshots/ai-response.png) |
| *JWT login and registration view (`AuthPage.jsx`)* | *Persistent chat timeline and Transmission Module (`App.jsx`)* | *Contextual Groq LLM reply inside an active session* |

| Voice Room (Communication Interface) | Active AI Listening & Smart Room Panel |
| :---: | :---: |
| ![CallBuddy-AI Voice Room](docs/screenshots/communication-room.png) | ![CallBuddy-AI Assistant and Room Panel](docs/screenshots/ai-assistant.png) |
| *Triple Audio Controls, AI Privacy Dashboard, and Live Transcript (`VoiceRoom.jsx`)* | *Shared AI mode, active AI Mic visualizer, participant roster, and room timeline* |

| Call Studio & Voice Room Launcher | Account Settings | Mobile Responsive Layout |
| :---: | :---: | :---: |
| ![CallBuddy-AI Call Studio](docs/screenshots/call-studio.png) | ![CallBuddy-AI Account Settings](docs/screenshots/settings.png) | ![CallBuddy-AI Mobile View](docs/screenshots/mobile-view.png) |
| *Live Voice Room creator alongside locked future PSTN form* | *Profile summary, saved counts, and logout drawer* | *Voice Room stacked controls at `390×844` viewport* |

---

## About the Project

### Problem It Explores
Most LLM interfaces confine AI to isolated, single-user text boxes, while standard voice/video calls offer no native, privacy-scoped way to bring an AI assistant into a live group conversation without exposing every spoken word.

### What Differentiates CallBuddy-AI
- **Triple Audio Separation:** Human-to-human voice transport (WebRTC `RTCPeerConnection`) is decoupled from AI speech capture (`MediaRecorder` + Web Audio RMS VAD over Socket.IO). Muting **Friend Mic** mutes you to peers without stopping AI listening; disabling **AI Mic** stops AI audio capture completely.
- **Per-Turn Privacy Scoping (`private` vs. `shared`):** In `private` mode, speech transcripts and AI responses are emitted only to the speaker's socket and never written to MongoDB. In `shared` mode, turns are broadcast to all room members and saved to the host's Voice Archive.
- **No-Account Guest Joining:** Hosts authenticate with JWT to create shareable `/voice-room/:inviteCode` links; invited friends can auto-join if logged in or enter as anonymous guests with just a display name.
- **Live Privacy Transparency:** The **AI Privacy Dashboard** and **Room Panel** display each participant's current Friend Mic, AI Mic, and AI Speaker mode in real time.

---

## Key Features

### Implemented
- **User Authentication & Session Restoration:** Email/password registration and login (`bcryptjs` with 12 salt rounds, 30-day JWTs), automatic session restoration via `GET /api/auth/me`, and scoped 24-hour room tokens for guests and hosts.
- **Persistent Text Chat Workspace (`App.jsx`):** Multi-session text conversations stored in MongoDB (`Session`), automatic session titling from the first user prompt, inline session renaming, deletion, message copying, and a slide-out chat archive.
- **Chat Voice-Note Transcription:** Browser `MediaRecorder` audio capture encoded to Base64 and transcribed via `POST /api/speech/transcribe` using Groq Whisper (`whisper-large-v3-turbo`).
- **Session Memory Snapshots:** On-demand extraction of 2–5 concise bullet points from the latest 30 turns of a text session (`POST /api/sessions/:sessionId/memory`), persisted on `Session.memorySnapshot`.
- **WebRTC Mesh Voice Rooms (`VoiceRoom.jsx`):** Full-mesh peer-to-peer audio calling using native `RTCPeerConnection`, Google STUN (`stun.l.google.com:19302`), and Socket.IO signaling (`webrtc:offer`, `webrtc:answer`, `webrtc:ice-candidate`).
- **Client-Side Voice Activity Detection (VAD):** Browser Web Audio API (`AudioContext` + `AnalyserNode`) RMS amplitude monitoring (`0.026` threshold, `180ms` sampling interval, `1700ms` silence confirmation window, `18s` max segment cap).
- **Server-Side Audio Pipeline (`voiceRoomAudioPipeline.js`):** Chunk buffering, rate limiting (16 STT calls/min per participant, 36/min per room), duplicate/short-hallucination filtering, and prompt-injection delimiter sanitization (`voiceRoomAi.js`).
- **Browser Speech Synthesis:** Client-side vocalization of AI replies via `window.speechSynthesis` (`SpeechSynthesisUtterance`) with automatic local cancellation when leaving or ending a room.
- **Smart Participant Panel & Host Voice Archive:** Live online/recently-left participant lists, local room event timeline, host-only room termination (`POST /api/voice-rooms/:roomId/end`), and host-only Voice Archive transcript retrieval (`GET /api/voice-archive`).

### Prototype / Partial
- **Call Studio Outbound Phone UI:** An interface in `App.jsx` (`Call Studio`) containing a disabled/locked form (`call-form is-locked`) illustrating future outbound phone call fields (recipient, phone number, purpose, target duration, opening script).
- **AI Call Script Preview Endpoint (`POST /api/call-preview`):** Backend endpoint that asks the LLM for a 4-step JSON call outline (`01 / OPENING` through `04 / CLOSING`); the submit button in the locked UI is currently disabled.

### Planned / Not Implemented
- **Outbound PSTN / Telephone Calling:** No Twilio, Exotel, Plivo, Vonage, or SIP trunk integration exists.
- **Scheduled Call Queue & Worker:** No Redis, BullMQ, or background job scheduler is present.
- **Server-Side Telephony Audio Bridge & Streaming TTS:** Audio output currently relies exclusively on browser `window.speechSynthesis`.

---

## Application Workflow

1. **Authenticate (`/`):** New users register (`POST /api/auth/register`) or existing users sign in (`POST /api/auth/login`) on `AuthPage.jsx`. The backend issues a JWT stored in `localStorage` (`callbuddy_token`) and creates/restores an active text `Session`.
2. **Text & Voice-Note Chat (`App.jsx`):** Users converse in isolated text sessions (`POST /api/chat`), optionally dictate prompts with the microphone button (`POST /api/speech/transcribe`), generate memory snapshots (`POST /api/sessions/:sessionId/memory`), or browse past sessions in **Archive**.
3. **Create a Voice Room (`Call Studio`):** From the sidebar rail, the user opens **Call Studio**, enters a room name, and submits `POST /api/voice-rooms`. The backend generates a unique `inviteCode`, signs a host `roomToken`, and redirects to `/voice-room/:inviteCode`.
4. **Join & Connect (`VoiceRoom.jsx`):**
   - Logged-in friends auto-join via `POST /api/voice-rooms/:roomId/join`; unauthenticated guests enter a display name and receive a guest `roomToken`.
   - The browser requests microphone access (`getUserMedia`), connects to Socket.IO with the JWT/`roomToken`, emits `voice-room:join`, and negotiates direct `RTCPeerConnection` audio tracks with existing peers.
5. **Control AI Participation:**
   - **Friend Mic** mutes/unmutes the local WebRTC audio track sent to peers.
   - **AI Mic** starts/stops the separate Web Audio VAD + `MediaRecorder` stream that uploads WebM/Opus segments over Socket.IO (`voice-room:audio-chunk`).
   - **AI Speaker (`PRIVATE` / `SHARED`)** controls whether the transcript and AI reply stay local to the speaker's socket or are broadcast to the room and saved to MongoDB.
6. **End & Archive:** Guests leave individually (`POST /api/voice-rooms/:roomId/leave`). Only the host can terminate the room for everyone (`POST /api/voice-rooms/:roomId/end`) and review saved shared transcripts later in **Voice Archive**.

---

## Architecture

```mermaid
flowchart TB
    subgraph Clients["Client Browsers (React 19 + Vite 8)"]
        Host["Host Browser (Auth / Dashboard / VoiceRoom)"]
        Guest["Guest Browser (VoiceRoom)"]
    end

    subgraph Realtime["Real-Time Transport & Signaling"]
        WebRTC["WebRTC Audio Mesh (DTLS/SRTP)"]
        STUN["Google STUN (stun.l.google.com:19302)"]
        SocketIO["Socket.IO Server (JWT / roomToken Auth)"]
    end

    subgraph Backend["Backend Server (Node.js + Express 5)"]
        REST["REST API Routes (/api/auth, /api/sessions, /api/voice-rooms, /api/speech)"]
        Pipeline["voiceRoomAudioPipeline.js (Buffering, Rate Limits, Filters)"]
        AI["voiceRoomAi.js + voiceRoomMemory.js (Context & Delimiter Guard)"]
        STT["speechProvider.js (Whisper Wrapper)"]
    end

    subgraph External["External Services & Persistence"]
        GroqSTT["Groq Whisper API (whisper-large-v3-turbo)"]
        GroqLLM["Groq Chat Completions API"]
        Mongo["MongoDB via Mongoose (User, Session, VoiceRoom)"]
    end

    Host <-->|"Direct P2P Audio"| WebRTC
    Guest <-->|"Direct P2P Audio"| WebRTC
    Host -.->|"ICE Discovery"| STUN
    Guest -.->|"ICE Discovery"| STUN

    Host -->|"Signaling & Audio Chunks"| SocketIO
    Guest -->|"Signaling & Audio Chunks"| SocketIO
    Host -->|"HTTPS REST (Axios)"| REST
    Guest -->|"Join / Leave REST"| REST

    SocketIO -->|"voice-room:audio-chunk"| Pipeline
    Pipeline --> STT
    STT --> GroqSTT
    Pipeline --> AI
    AI --> GroqLLM
    REST --> GroqSTT
    REST --> GroqLLM

    REST <--> Mongo
    Pipeline <--> Mongo
    SocketIO -->|"voice-room:ai-response + Transcripts"| Host
    SocketIO -->|"voice-room:ai-response + Transcripts"| Guest
```

For sequence diagrams and deep subsystem specifications, see [Technical Architecture and System Flow](docs/TECHNICAL_ARCHITECTURE_AND_SYSTEM_FLOW.md).

---

## Technology Stack

| Layer | Technologies Used |
| :--- | :--- |
| **Frontend** | React 19 (`^19.2.7`), Vite 8 (`^8.1.0`), Axios (`^1.18.1`), Socket.IO Client (`^4.8.3`), Lucide React (`^1.21.0`), CSS3 |
| **Browser APIs** | WebRTC (`RTCPeerConnection`), Web Audio API (`AudioContext`, `AnalyserNode`), `MediaRecorder`, Web Speech API (`window.speechSynthesis`) |
| **Backend** | Node.js, Express 5 (`^5.2.1`), Socket.IO (`^4.8.3`), `dotenv` (`^17.4.2`), `cors` (`^2.8.6`) |
| **Database** | MongoDB with Mongoose (`^9.7.2`) |
| **Authentication & Security** | `jsonwebtoken` (`^9.0.3`), `bcryptjs` (`^3.0.3`), custom HTTP security headers, in-memory rate limiters |
| **AI Services** | Groq Cloud API via `openai` Node SDK (`^6.44.0`, `baseURL: "https://api.groq.com/openai/v1"`) — Whisper (`whisper-large-v3-turbo`, configurable via `STT_MODEL`) and Qwen (`qwen/qwen3.8-27b`, configurable via `LLM_MODEL`) |
| **Testing & Tooling** | Node.js built-in test runner (`node --test`), ESLint 10 (`frontend`), `nodemon`, Vercel SPA rewrite config (`frontend/vercel.json`) |

---

## Project Structure

```text
callbuddy-ai/
├── backend/
│   ├── models/
│   │   ├── Session.js                 # Text/voice chat sessions and memorySnapshot array
│   │   ├── User.js                    # Registered user accounts and lastActiveSessionId
│   │   └── VoiceRoom.js               # Voice rooms, invite codes, participants, transcripts
│   ├── services/
│   │   ├── llmConfig.js               # Configurable Groq LLM model & error formatting helper
│   │   ├── speechProvider.js          # Groq Whisper audio transcription adapter
│   │   ├── voiceRoomAi.js             # Prompt builder, XML delimiter guard, LLM completion
│   │   ├── voiceRoomAudioPipeline.js  # Socket audio chunk buffering, rate limits, private/shared routing
│   │   └── voiceRoomMemory.js         # Formats last 28 non-system room turns for LLM context
│   ├── tests/
│   │   ├── ai-security.test.js        # Prompt injection boundary & STT rate-limit tests
│   │   ├── auth.test.js               # User JWT & roomToken signing/verification tests
│   │   ├── llm-config.test.js         # Groq LLM env config & error formatting tests
│   │   ├── room-security.test.js      # Non-member shielding, archive totals & leave authorization tests
│   │   ├── socket-auth.test.js        # Socket.IO handshake & signaling target validation tests
│   │   ├── speech-provider.test.js    # Whisper artifact/prompt-leakage filtering tests
│   │   └── voice-room-pipeline.test.js # Room identity resolution, private/shared mode & STT pipeline tests
│   ├── .env.example                   # Sample backend environment file
│   ├── package.json
│   └── server.js                      # Express 5 REST API, Socket.IO signaling, MongoDB startup
├── docs/
│   ├── screenshots/                   # Authentic captured UI screenshots
│   ├── CURRENT_CAPABILITIES_AND_FUTURE_SCOPE.md
│   └── TECHNICAL_ARCHITECTURE_AND_SYSTEM_FLOW.md
├── frontend/
│   ├── public/                        # Static assets (favicon.svg, icons.svg, robots.txt)
│   ├── src/
│   │   ├── App.jsx                    # Authenticated dashboard (Chat, Call Studio, drawers)
│   │   ├── App.css
│   │   ├── AuthPage.jsx               # Login & registration page
│   │   ├── AuthPage.css
│   │   ├── RootRouter.jsx             # Pathname router (/, /voice-room/:roomId) & auth restoration
│   │   ├── VoiceRoom.jsx              # WebRTC mesh room, VAD, triple audio controls, transcript
│   │   ├── VoiceRoom.css
│   │   ├── index.css
│   │   └── main.jsx                   # React DOM root mount
│   ├── .env.example                   # Sample frontend environment file
│   ├── eslint.config.js
│   ├── index.html
│   ├── package.json
│   ├── vercel.json                    # SPA fallback rewrite rule for Vercel hosting
│   └── vite.config.js                 # Vite config (allows .trycloudflare.com dev hosts)
├── LICENSE                            # MIT License
└── README.md
```

---

## Getting Started

### Prerequisites
- **Node.js** (v20+ recommended; `server.js` also includes a DNS workaround for Node 24 on Windows)
- **MongoDB** (local instance or MongoDB Atlas connection string)
- **Groq API Key** ([Groq Console](https://console.groq.com/))

### 1. Clone the Repository

```bash
git clone https://github.com/Rishi-Dev-pro/CallBuddy-AI.git
cd CallBuddy-AI
```

### 2. Backend Setup

```bash
cd backend
npm install
```

Create `backend/.env` (see [Environment Variables](#environment-variables) below) and start the server:

```bash
# Development (with nodemon auto-reload)
npm run dev

# Or production start
npm start
```

The backend listens on `http://localhost:5000` by default (`GET /` returns server and MongoDB connection status).

### 3. Frontend Setup

In a separate terminal:

```bash
cd frontend
npm install
```

Create `frontend/.env` (see [Environment Variables](#environment-variables) below) and start the Vite dev server:

```bash
npm run dev
```

Open `http://localhost:5173` in a modern browser (Chrome, Edge, or Firefox with microphone permissions for Voice Rooms).

---

## Environment Variables

### Backend (`backend/.env`)

| Variable | Required | Default | Description |
| :--- | :---: | :--- | :--- |
| `MONGODB_URI` | **Yes** | — | MongoDB connection string passed to `mongoose.connect()`. |
| `JWT_SECRET` | **Yes** | — | Secret key for signing user and room JWTs (must be ≥ 32 chars in `production`). |
| `GROQ_API_KEY` | **Yes** | — | API key for Groq Whisper STT and chat completions. |
| `LLM_MODEL` | No | `qwen/qwen3.8-27b` | Groq chat completion model ID (`llmConfig.js`). |
| `PORT` | No | `5000` | HTTP and Socket.IO server port. |
| `CORS_ORIGINS` | No | `""` | Comma-separated allowed origins (e.g., `http://localhost:5173`). `localhost`, `127.0.0.1`, and `*.trycloudflare.com` (non-production) are also allowed by `isOriginAllowed()`. |
| `NODE_ENV` | No | — | Set to `production` to enforce strict `JWT_SECRET` length checks and disable `trycloudflare.com` wildcard CORS. |
| `STT_MODEL` | No | `whisper-large-v3-turbo` | Groq speech-to-text model ID (`speechProvider.js`). |
| `STT_PROMPT` | No | `"Natural English, Hindi, and Hinglish conversation."` | Short Whisper vocabulary/style hint (`speechProvider.js`). |
| `JSON_BODY_LIMIT` | No | `8mb` | Express JSON payload limit (supports Base64 voice-note uploads). |
| `API_RATE_WINDOW_MS` | No | `60000` | Global `/api/*` rate-limit window in milliseconds. |
| `API_RATE_MAX_REQUESTS` | No | `180` | Max `/api/*` requests per IP per window. |
| `VOICE_CHUNK_MAX_BYTES` | No | `2000000` | Maximum single audio chunk payload size in bytes. |
| `VOICE_CHUNK_MIN_INTERVAL_MS` | No | `500` | Minimum interval between non-final audio chunks per socket. |
| `VOICE_BUFFER_WINDOW_MS` | No | `2000` | Audio buffer window configuration constant. |
| `VOICE_BUFFER_MAX_WINDOW_MS` | No | `15000` | Maximum buffering duration before forced flush. |
| `VOICE_BUFFER_MAX_BYTES` | No | `4000000` | Maximum accumulated audio buffer per speaker in bytes. |

> [!NOTE]
> See [`backend/.env.example`](backend/.env.example) for a starter template. [`backend/server.js`](backend/server.js) reads `MONGODB_URI` (with a fallback to `MONGO_URI` for backward compatibility).

### Frontend (`frontend/.env`)

| Variable | Required | Default | Description |
| :--- | :---: | :--- | :--- |
| `VITE_API_URL` | No | `http://localhost:5000` | Backend REST and Socket.IO base URL. |
| `VITE_PUBLIC_APP_URL` | No | `window.location.origin` | Public frontend base URL used when building shareable Voice Room links. |

---

## Security & Privacy

### Implemented Safeguards
- **Password & Token Security:** Passwords are hashed with `bcryptjs` (12 salt rounds). REST endpoints validate 30-day user JWTs; Socket.IO connections require either a user JWT or a 24-hour room-scoped `roomToken` during handshake (`io.use`).
- **Room Membership & Anti-Spoofing:** Non-members querying `GET /api/voice-rooms/:roomId` receive only room metadata (`title`, `hostName`, `status`, `participantCount`)—transcripts and participant details are withheld until joined. Socket signaling verifies `socket.data.verifiedRoomId` and `socket.data.verifiedParticipantId` and rejects targets outside the room.
- **Private AI Mode:** When **AI Speaker** is set to `private`, audio transcripts and AI responses are emitted only to the speaker's socket and are not persisted to MongoDB.
- **Prompt Injection Boundary:** `voiceRoomAi.js` strips delimiter tags (`<voice_room_context>`, `<recent_memory>`, `<current_speech>`, `<system_instructions>`) and instructs the LLM to treat speech transcripts as untrusted user data.
- **HTTP Headers & Rate Limiting:** Injects `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, and `Cross-Origin-Resource-Policy`, plus per-route rate limiters (`/api/speech/transcribe`, `/api/chat`, `/api/sessions/:id/memory`, `/api/voice-rooms`, `/api/voice-rooms/:id/message`) and per-participant/per-room STT limits.

### Known Limitations
- **Hardware-Dependent WebRTC Audio & NAT Traversal:** Peer-to-peer WebRTC audio depends on browser microphone hardware permissions and network NAT traversal using public Google STUN servers (`stun.l.google.com:19302`); restrictive corporate symmetric NATs without a TURN relay may fail to establish direct media paths, and automated QA verified signaling/peer discovery rather than physical microphone hardware between separate devices.
- **Browser-Side Client Limitations:** User JWTs are stored in `localStorage`; rate-limiting stores live in single-process Node memory (resetting on restart); and full-mesh WebRTC scales at $O(N^2)$ peer connections, making Voice Rooms suited for small groups rather than large conferences.
- **Local Browser TTS Dependency:** AI voice playback uses `window.speechSynthesis`, which depends on OS/browser voices and cannot stream audio to external telephony endpoints.
- **Ephemeral Room Timeline:** `ROOM TIMELINE` events inside a Voice Room are client-session-only and reset on page reload.
- **Unused Text Message Room Endpoint:** `POST /api/voice-rooms/:roomId/message` exists on the backend for text-based room messages, while `VoiceRoom.jsx` currently interacts exclusively via audio chunks.

---

## Testing

### Backend Unit & Security Tests
The backend includes 46 tests using Node's built-in `node --test` runner across `backend/tests/` (unit and mocked-client suites; live Groq/MongoDB integration is verified separately against a running server):

```bash
cd backend
npm test
```

Verified test suites (`46/46` passing):
- `ai-security.test.js` — Prompt injection delimiter stripping, XML boundary formatting, per-participant and per-room STT rate limits.
- `auth.test.js` — User JWT and room token generation, guest role defaults, forged/expired token rejection.
- `llm-config.test.js` — `LLM_MODEL` environment override/defaulting and safe `model_not_found` / `401` / `429` error mapping.
- `room-security.test.js` — Non-member transcript/participant shielding, historical archive participant counts, and leave/host authorization checks.
- `socket-auth.test.js` — Socket.IO handshake token validation, anti-spoofing, and WebRTC signaling room boundary checks.
- `speech-provider.test.js` — Whisper prompt-leakage and silence artifact filtering (`sanitizeTranscriptOutput`).
- `voice-room-pipeline.test.js` — Canonical `room._id` and `inviteCode` audio-chunk validation, private vs. shared speaker routing, hallucination filtering, and error emission.

### Frontend Build & Lint
```bash
cd frontend
npm run lint    # Verified passing (0 errors, 0 warnings)
npm run build   # Verified passing (Vite production bundle)
```

---

## Roadmap

### Completed (v1 – v3)
- JWT authentication, persistent multi-session text chat, and session memory snapshots.
- Shareable WebRTC audio rooms with host/guest access, Smart Participant Panel, and Host Voice Archive.
- Triple Audio Control System (**Friend Mic**, **AI Mic**, **AI Speaker Private/Shared**) with Web Audio VAD and Whisper STT.

### Immediate Maintenance & Scaling Improvements
- Migrate in-memory rate-limiting stores to Redis for multi-instance deployments.
- Add end-to-end automated browser tests (Playwright) covering WebRTC audio track negotiation across two live browser contexts.

### Planned Future Scope
- Provider-agnostic telephony adapter layer for outbound PSTN calling (e.g., Twilio, Exotel, Plivo).
- Persistent delayed-job scheduler (Redis + BullMQ) for scheduled calls.
- Bidirectional telephony WebSocket media bridge and server-side streaming TTS.
- SFU migration (e.g., LiveKit / mediasoup) for larger multi-party rooms.

---

## Contributing

1. Fork the repository and create a feature branch (`git checkout -b feat/your-feature`).
2. Follow the existing codebase conventions and avoid committing `.env` files or secrets.
3. Run `cd backend && npm test` and `cd frontend && npm run build` to verify changes.
4. Open a pull request with a clear description of the change and verification steps.

---

## License

This project is licensed under the **MIT License** — see the [LICENSE](LICENSE) file for details.

---

## Author & Links

- **Author:** Rishi Kumar Shaw (Brainware University)
- **GitHub:** [https://github.com/Rishi-Dev-pro/CallBuddy-AI](https://github.com/Rishi-Dev-pro/CallBuddy-AI)
- **Additional Documentation:**
  - [Current Capabilities & Future Scope](docs/CURRENT_CAPABILITIES_AND_FUTURE_SCOPE.md)
  - [Technical Architecture & System Flow](docs/TECHNICAL_ARCHITECTURE_AND_SYSTEM_FLOW.md)
