# CallBuddy — Server-Side AI Media Architecture

> **Phase A Decision Record (Task 4.3):** Defines the selected server-side WebRTC media transport, Opus <-> PCM pipeline, Voice Activity Detection (VAD), Whisper STT integration, Groq LLM conversation engine, Server-Side TTS provider abstraction, resource bounds, and failure recovery.

---

## 1. Selected Media Architecture

CallBuddy preserves 1-to-1 human-to-human P2P WebRTC untouched and adds an isolated server-side **AI Media Engine** inside the Node.js modular monolith using:
- **WebRTC Transport:** `werift` (`^0.29.4`, pure TypeScript WebRTC for Node `>=22`, `engines: { node: ">=22" }`)
- **Opus Codec Engine:** `opusscript` (`^0.1.1`, Emscripten libopus `1.4` WASM/JS bindings)
- **Speech-to-Text (STT):** Existing `WhisperProvider` (`whisper-large-v3-turbo` via Groq OpenAI-compatible audio endpoint, WAV-encapsulated 16kHz mono PCM)
- **LLM Conversation:** Existing Groq LLM (`getLlmModel()`, default `qwen/qwen3.8-27b`) with strict untrusted `<caller_instructions>` XML escaping
- **Text-to-Speech (TTS):** Configurable `aiTextToSpeech` provider abstraction (`openai_compatible` for Groq Orpheus `canopylabs/orpheus-v1-english` / OpenAI Speech, optional `piper` local ONNX binary, and offline `mock` synthesizer for CI tests)

---

## 2. Media Technology Alternatives Evaluated

| Option | Language / Build | Node 24 Windows + Linux | Bidirectional Opus RTP Audio | Tradeoffs & Decision |
| :--- | :--- | :--- | :--- | :--- |
| **`werift` (`0.29.4`) + `opusscript` (`0.1.1`)** | Pure TypeScript + Emscripten WASM | **Yes — zero native C++ toolchain needed** | **Yes:** `useOPUS()`, `track.onReceiveRtp`, `track.writeRtp()` | **SELECTED.** Runs natively in Node `v24.16.0` on Windows and Linux containers without `node-gyp`, exposes raw Opus payloads per 20ms RTP packet, supports ICE/STUN/TURN/DTLS/SRTP cleanly. |
| `@roamhq/wrtc` (`0.10.0`) | C++ libwebrtc prebuilds | Fragile across Node ABI / libc variants | Yes (`RTCAudioSink` / `RTCAudioSource` 10ms fixed) | *Rejected:* Heavy native binaries (~100MB+), strict C++ 10ms pacing thread coupling, brittle ABI rebuilds across Docker base images. |
| `mediasoup` (`3.40.0`) | C++ SFU worker | Complex native build on Windows | Yes via SFU `PlainTransport` | *Deferred:* Requires migrating P2P clients into SFU rooms and opening large UDP port ranges; remains future path for multi-human + AI conference rooms. |
| External Go (`pion`) / Python Gateway | Separate runtime | Multi-language process ops | Yes over IPC / RTP | *Rejected:* Adds deployment/supervision overhead while `werift` satisfies real-time 1-to-1 AI audio inside Node directly. |

---

## 3. Real-Time Audio Data Flow

```text
Human Mic (Browser RTCPeerConnection)
   │ Opus 48kHz RTP (20ms frames, PT=111/96, SRTP/DTLS over ICE)
   ▼
aiMediaPeer.js (werift RTCPeerConnection + ICE/STUN/TURN)
   │ onReceiveRtp(RtpPacket)
   ▼
aiAudioInput.js (opusscript decode -> 48kHz Int16 PCM -> downsample 16kHz + energy VAD)
   │ Bounded speech utterance buffer (max 15s, RMS threshold + silence end-of-turn)
   ▼
aiSpeechRecognition.js (WAV header wrapper -> WhisperProvider STT, timeout + dedupe)
   │ Transcript text (raw audio discarded immediately)
   ▼
aiConversationEngine.js (System rules + escaped <caller_instructions> + bounded history -> Groq LLM)
   │ Spoken response + optional graceful_end signal
   ▼
aiTextToSpeech.js (Server TTS -> WAV/PCM -> resample 48kHz mono Int16)
   │ Cancellable 20ms PCM pacer (960 samples/frame -> opusscript encode -> writeRtp)
   ▼
aiAudioOutput.js -> werift MediaStreamTrack (Opus RTP) -> Browser <audio> Speaker
```

**Interruption (Barge-In) Loop:**
Whenever `aiAudioInput.js` detects sustained user speech frames (`consecutiveSpeechFrames >= interruptSpeechFrames`) during active TTS playback (after a brief echo-guard warmup window), it immediately invokes `aiAudioOutput.interrupt()` and aborts any active TTS HTTP/generation `AbortController`, stops enqueuing obsolete RTP frames within `<= 20ms`, and captures the human's interrupting utterance cleanly.

---

## 4. Audio Format, Codec & Timing Specifications
- **RTP Codec:** `Opus` (`48000 Hz`, `2` channels negotiated in SDP `opus/48000/2`; mono encoding/decoding handled cleanly by `opusscript(48000, 1, VOIP)`).
- **RTP Frame Pacing:** Standard `20 ms` frames (`960` samples @ `48kHz`, `1920` bytes Int16 LE PCM per frame), incrementing RTP `timestamp` by `960` and monotonic `sequenceNumber` (`uint16` wrap).
- **Upstream & Output Resampling:** `48kHz` -> `16kHz` mono `16-bit` RIFF WAV uses a 3-sample averaging decimation filter (`downsample48kTo16k`); TTS WAV (`8kHz–192kHz`, mono or stereo) is downmixed to mono and resampled via linear interpolation (`resampleTo48k`) into `48kHz` mono Int16 PCM for Opus RTP emission.
- **Buffer Bounds:** Max utterance capture `<= 15 seconds` (`480 KB` @ `16kHz`); max TTS output payload `<= 4 MB` (`MAX_TTS_OUTPUT_BYTES` / `MAX_WAV_BYTES`); jitter/frame ring queue bounded so slow consumers cannot accumulate unbounded RAM.

---

## 5. Server-Side TTS Provider & Cost Considerations (`AGENTS.md` Rule 11)

| Provider Option | Mode ID | Operational Cost | Latency & Tradeoffs |
| :--- | :--- | :--- | :--- |
| **OpenAI-Compatible Speech (`canopylabs/orpheus-v1-english` on Groq / OpenAI `tts-1`)** | `openai_compatible` | **Groq Orpheus:** `$22 / 1M chars` (chunks `<= 200` chars). **OpenAI `tts-1`:** `$15 / 1M chars`. | Configured via env (`TTS_PROVIDER`, `TTS_MODEL`, `TTS_VOICE`, `TTS_API_KEY`, `TTS_BASE_URL`). Reuses existing `openai` SDK with WAV output; bounded by max conversation turns (`8` turns) & daily call quotas (`<= 20/day`). |
| **Local Piper CLI Binary** | `piper` | **`$0` API cost** | Requires local `piper` executable (`PIPER_BIN_PATH`) + `.onnx` voice model (`PIPER_MODEL_PATH`); lowest privacy exposure when self-hosted on Linux/Windows. |
| **Deterministic Offline Mock / Test Synthesizer** | `mock` | **`$0`** | Built-in offline PCM/WAV generator for automated CI tests so zero paid API calls or credentials are required during `npm test`. |

*(Security rule: Never read or write `backend/.env` programmatically in tests, never commit API keys, and allow turning off billed TTS safely in test environments.)*

---

## 6. Concurrency, Resource Limits & Security
- **Resource Bounds (Process-Local Config):**
  - `AI_MAX_CONCURRENT_MEDIA_SESSIONS` (default `5`) — synchronous slot reservation & graceful retry/rejection when exhausted
  - `MAX_CALL_DURATION_MS` (`300_000` / 5 min), `DEFAULT_MEDIA_CONNECT_TIMEOUT_MS` (`20_000` / 20s ICE/media handshake timeout), and `DEFAULT_MAX_TURNS` (`8` assistant turns)
  - `MAX_UTTERANCE_MS` (`15_000`), `STT_TIMEOUT_MS` (`15_000`), `LLM_TIMEOUT_MS` (`15_000`), `TTS_TIMEOUT_MS` (`15_000`)
  - Structured provider failure classification (`TTS_MODEL_TERMS_REQUIRED`, `TTS_AUTH_INVALID`, `TTS_FORBIDDEN`, `TTS_RATE_LIMITED`, `TTS_BAD_REQUEST`, `TTS_NETWORK_ERROR`, `TTS_TIMEOUT`, `TTS_INVALID_RESPONSE`, `TTS_INVALID_AUDIO`, `TTS_UNCONFIGURED`) ensures provider errors terminate the single call cleanly (`ScheduledAiCall -> failed`, `CallSession -> ended/media_error`) without unhandled EventEmitter/promise crashes or credential leakage.
  - Strict cleanup (`pc.close()`, `opusEncoder.delete()`, `opusDecoder.delete()`, abort controllers, timer clears, `endedHandlerPromise`/`activeTransitionPromise` awaiting) in idempotent `finally`/teardown hooks on hangup, disconnect, shutdown, or ICE failure.
- **Multi-Instance Limitation:** Process-local session counters and `werift` UDP sockets live inside one backend Node instance. Horizontal scaling across nodes later requires sticky worker ownership or external SFU/media nodes.
- **Security & Prompt Boundaries:**
  - `CallSession` uses `callerType: "ai"`, `callerId: null`, `aiAgent: { agentKey: "callbuddy_ai", displayName: "CallBuddy AI" }`, `onBehalfOfUserId`, and `scheduledAiCallId` — never spoofing human `callerId` or creating fake `User` rows.
  - Only the designated recipient (`calleeId`) receives `call:incoming` and can `call:accept`, `call:reject`, or `call:signal:*` to the AI peer; signaling payloads are validated with existing bounded SDP/ICE guards.
  - Stored `instructions` are XML-escaped (`<` -> `&lt;`, `>` -> `&gt;`) inside `<caller_instructions>` and never exposed in logs, raw errors, or pre-call recipient previews.
- **ICE / NAT Limitations:** `werift` consumes `getIceServerConfig()` (`RTC_STUN_URLS` + optional `RTC_TURN_*`). Local LAN browser-to-server transport uses STUN/host ICE candidates; internet-wide symmetric-NAT traversal requires a configured TURN relay (not yet provisioned in repo env).
- **Windows vs. Linux Considerations:** Both `werift` (TypeScript) and `opusscript` (WASM) run identically on Windows dev (`v24.16.0`) and Linux production without native C++ toolchains. Single-threaded JS audio pacing stays lightweight (`1–2ms` per 20ms frame per session); CPU-bound multi-session scaling on Linux would offload `opusscript` encoding to worker threads if `>10` concurrent AI calls are needed later.
