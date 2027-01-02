# CallBuddy AI implementation progress

Last checkpoint 2027-01-01, Asia/Kolkata. **0% complete** by verified phase exits (0/10). Local work only. No release authorization.

## Baseline

- Audit and actual HEAD both `dad6c7abee6e2824e058b6d90b6cb16859df3cef` on `main`. Initial status `## main...origin/main` with only `?? docs/CALL_HISTORY_ARCHITECTURE_AUDIT.md`. Preserve this pre-existing file. No tracked diff.
- Forensic baseline available at `%TEMP%\cb-audit-dad6c7a-1798798660881\CallBuddy-Forensic-Audit.md`. Keep it immutable. The temporary path may not survive cleanup.
- Approved direction is the existing single-process Node/Express, MongoDB, Socket.IO and WebRTC stack, server-authoritative ownership and one shared human/AI lifecycle. Preserve Call Studio and Voice Rooms. Native Kotlin with Core-Telecom, CallStyle, FCM and native WebRTC follows accepted-owner recovery. Windows uses the existing React controller with persistent presentation and user-initiated Document PiP where supported. No PSTN, replicas or new desktop runtime.
- Ponytail 4.10.0 is installed at ~/.gemini/config/plugins/ponytail. Its implementation and review skills were read directly and are active as guidance in the resumed session. Codex automatic hooks are not registered. No reinstall or hook execution.
- Relevant available tools include Codex CLI 0.167.2, Node v24.16.0, Git, PowerShell, web documentation search, plugin management, browser automation and independent Codex reviewers. Gravitas is under `~/.gemini/config/skills/gravitas/SKILL.md`. Local 21st UI review/build/explore, Codex skill installer and creator are available. Plugin management was used for discovery. No specialized Kotlin, WebRTC or profiling skill identified. Java, Gradle and adb were not found on PATH and the default Android SDK directory was absent. Recheck nonstandard installations before F.

## Phase checklist

Section 14 governs the order where earlier section headings differ. Every phase requires implementation, executed tests, independent review, recorded defects and an evaluated exit gate.

| Phase | Description | Status |
|---|---|---|
| A | Identity, consent and presence correctness | IN_PROGRESS |
| B | Notification delivery and call lifecycle | NOT_STARTED |
| C | AI voice correctness | NOT_STARTED |
| D | AI latency optimization | NOT_STARTED |
| E | Resource, security and recovery | NOT_STARTED |
| F | Native Android foundation | NOT_STARTED |
| G | Native Android calling | NOT_STARTED |
| H | Windows persistent calling experience | NOT_STARTED |
| I | Integration and device validation | NOT_STARTED |
| J | Release evidence and documentation | NOT_STARTED |

## Chronological activity

Times are IST on 2027-01-01. No application files modified or tests run in these preflight steps.

| Time | Phase / action and command | Result and evidence | Outstanding work and next action |
|---|---|---|---|
| 18:22 | Preflight. Read the new implementation brief. Ran `git status --short --branch` and `git rev-parse HEAD` | Baseline matched. All phases initially NOT_STARTED. No prior implementation journal found | Preserve the untracked audit. Check required skills |
| 18:22:57 | A preflight IN_PROGRESS. Rechecked AGENTS.md and development status. Ran `Get-Command ponytail,gradle,adb,java -ErrorAction SilentlyContinue` and inventoried local skills and plugin cache | No Ponytail command or skill found. Gravitas present. No hardware verified | Confirm plugin availability and official installation procedure |
| 18:23 | A prerequisite. Plugin directory search for Ponytail, then checked [upstream Codex installation](https://github.com/DietrichGebert/ponytail/blob/main/INSTALL.md#codex) | No directory match. Upstream supplies a separate Codex marketplace and two lifecycle hooks | Check local Codex CLI and configuration |
| 18:23:21 | A baseline. Ran `git diff --stat`, `git branch --show-current`, `node -v` and checked local Codex configuration, skill and hook manifests for Ponytail. Reopened the forensic brief and implementation sequence and checked README, frontend README, architecture, decisions, prior audits, calling protocol and AI media documentation | No tracked diff, branch main, Node available, no local Ponytail references found. Prior audit remains historical evidence | Verify CLI plugin inventory. Re-read relevant source and tests after prerequisite |
| 18:23:31 | A BLOCKED. Ran `codex --version`, `codex plugin --help` and the inventory command below | CLI supports plugin installation. List exited 0 with no matching plugin. No hooks installed or approved by this session | Create journal, then stop before application changes as required |
| 18:24:26 | A checkpoint. Created `docs/IMPLEMENTATION_PROGRESS.md` via apply_patch. Ran `git status --short --branch` and `git diff --stat`. Checked phase row count and resume heading | Ten phase rows and resume section present. Only new file is this journal alongside the original untracked audit. No tracked changes. Adjusted table formatting | Ponytail remains required. Follow RESUME HERE |

Inventory command executed at 18:23:31

```powershell
codex plugin list 2>&1 | Select-String 'ponytail|error:|unknown|unrecognized'
```

## Test and release evidence

No tests, builds, benchmarks or code/security reviews ran in the original preflight session. No new failures or fixes. Historical forensic results only:

- Frontend 71/71, lint and build passed. Backend serial isolated suite 215/218. The executor missed the expected offer at `backend/tests/ai-media-executor.test.js:377`. The two werift peer and headless Chrome checks in `backend/tests/ai-media-peer-poc.test.js:83,179` timed out waiting for connection. Separate targeted run passed 8/8. Cause unresolved. No clean complete run established.
- Earlier scheduler assertion in `backend/tests/ai-call-scheduler.test.js:480` expected one claim and saw zero. Not reproduced in serial rerun. Check selected fixture due time against the simulated clock. No fix verified. The first audit attempt also lacked SDK configuration. Use synthetic credentials, an isolated loopback database and deterministic mocks. Never load production settings or run real providers, pushes or calls.
- **NEEDS_DEVICE_VERIFICATION** for Android cold start, lock screen, Doze, DND, permission denial, process recreation, force-stop, FCM rotation, Telecom actions, network transitions and Bluetooth, wired, speaker and earpiece routing. Windows navigation, minimized/background behavior, PiP, audio, reconnection and cross-device human and AI calling also remain unverified.
- No commit, push, deployment, credential or infrastructure change. Only this journal was created. No other implementation documents are due before the corresponding engineering work begins.

## Resumed session — 2027-01-01 IST

18:29:19 · Read journal first, git branch --show-current, git rev-parse HEAD, git status --short --branch, git diff --stat and git diff --cached --stat. Baseline unchanged, both audit and journal untracked. No code changes or tests. Next verify skills.

18:29:39 · codex plugin list and manifest search found Ponytail under Gemini only. Read skills/ponytail/SKILL.md, skills/ponytail-review/SKILL.md and docs/agent-portability.md there. Direct skill use supported. No installation. Resuming A IN_PROGRESS. Next inspect S1.

## Phase A work log

2027-01-01 18:30:13 IST · A · S1 inspection via rg -n 'socket.data|bindAuthenticatedSocketPresence|requireAuthenticatedCallSocket' backend/server.js and Get-Content backend/tests/device-presence.test.js. Signed room users pass current guards. No code or tests yet. Next exercise real middleware and handlers.
2027-01-01 18:30:38 IST · A · S1 test added in backend/tests/device-presence.test.js using real middleware and fake sockets for both signed roles. No server edits yet. Next node --test backend/tests/device-presence.test.js with isolated working directory and synthetic environment.
2027-01-01 18:31:40 IST · A · S1 red test. Initial file output not captured, --test-name-pattern=signed host did not select the parent. node --test --test-name-pattern="middleware & presence" backend/tests/device-presence.test.js reproduced signed host and member room credentials cannot access account events or bind devices at :565 (2 joined vs 0, parent also failed). Added shared hasAccountScope and scoped room match in backend/server.js. Next isolated node --test backend/tests/device-presence.test.js backend/tests/socket-auth.test.js backend/tests/call-invitations.test.js backend/tests/webrtc-signaling.test.js.
2027-01-01 18:31:59 IST · A · S1 targeted isolated run 52/52 passed, no skips. git diff --check and independent review next. Remaining A work S2, S3, P1–P5.
2027-01-01 18:32:40 IST · A · S1 diff check clean except line ending notice. Gravitas reviewer flagged REST room membership via signed room credentials at server.js GET and join. S2 inspected preference schema, serializer, UI draft and tests. Next close REST gap before S2.
2027-01-01 18:33:07 IST · A · S1 review fixes in backend/server.js and backend/tests/phase4-voice-room-remediation.test.js. Account identity fallback restricted on room read, join, leave, message and socket participant lookup. Added cross-room regressions. Next run isolated Mongo tests and re-review.
2027-01-01 18:33:46 IST · A · Started node --test --test-concurrency=1 tests/{phase4-voice-room-remediation,device-presence,socket-auth,call-invitations,webrtc-signaling}.test.js in disposable copy with private loopback Mongo and nonlocal fetch disabled. Reviewer asked to verify S1 fixes. Next S2 defaults and consent gate.
2027-01-01 18:34:17 IST · A · S1 isolated Mongo 58/58 passed and Gravitas re-review PASS. S2 changed backend/services/aiCallPreferences.js, frontend/src/components/AiCallPreferencesPanel.jsx, frontend/src/services/aiCallsApi.js and tests aiCallsUi, ai-call-preferences-api, ai-call-scheduler and phase8-interactive-actions. Explicit opt-in and unchanged-switch omission. Next targeted regression tests.
2027-01-01 18:34:24 IST · A · S2 retained existing confirmed timestamp on repeated enable. Next isolated serial AI preference, scheduler, worker, API and actions suite, frontend tests.
2027-01-01 18:35:00 IST · A · S2 isolated serial node --test --test-concurrency=1 tests/{ai-call-preferences-api,ai-call-scheduler,ai-call-worker,ai-call-api,phase8-interactive-actions}.test.js 9/9 passed, no skips, DB stopped. S3 traced preflight, digest, handler and scheduler. Next frontend validation in disposable consent snapshot.
2027-01-01 18:35:28 IST · A · S2 frontend node --test tests/*.test.js 71/71, node node_modules/eslint/bin/eslint.js . exit 0 and node node_modules/vite/bin/vite.js build exit 0 (chunk over 500 kB warning) in disposable snapshot. Next S3 signed recipient binding and reviewer.
2027-01-01 18:36:14 IST · A · S3 modified backend/services/tools/{actionLifecycleService,actionTools,toolOrchestrator}.js, aiCallScheduler.js and phase8-interactive-actions.test.js with server-bound signed recipient ID. Scheduler test edit stopped on mismatched comment anchor. Inspect real fixture before retry. No tests yet.
2027-01-01 18:36:23 IST · A · S3 corrected insertion in backend/tests/ai-call-scheduler.test.js. Running isolated serial node --test --test-concurrency=1 tests/{ai-call-scheduler,phase7-tool-registry,phase8-interactive-actions}.test.js. Next inspect result.
2027-01-01 18:36:49 IST · A · S3 isolated scheduler, registry and action tests 12/12 passed. Requested Gravitas S2/S3 review. Next inspect P1–P5 admission and reconciliation.
2027-01-01 18:38:02 IST · A · S2/S3 independent review found stale preference overwrite and direct scheduling selection drift. Updated frontend AI preference diff, tests and ScheduledAiCallPanel, backend/routes/aiCalls.js, aiCallScheduler.js and ai-call-api tests. Next retest changes and review.
2027-01-01 18:38:51 IST · A · P2 inspected presenceRegistry, callSessions, lifecycle runtime, webPushService, AI executor, lease handling and tests. Consolidated invite eligibility in backend/services/callSessions.js, removed duplicate gate in aiMediaExecutor.js, enabled strict error reporting for invitations via webPushService.js and server.js. Next regression tests.
2027-01-01 18:39:23 IST · A · P1/P2/P4 added per-device foreground/background in presenceRegistry, resume/pageshow reconciliation in App.jsx and bounded stale-hint reconnect in callStudioController. Tests device-presence, call-lifecycle-push-10 and pushNotificationLifecycle. Next full verification and remaining ownership/privacy.
2027-01-01 18:39:37 IST · A · Updated synthetic opted-in fixtures in ai-media-executor and call-transcripts-h2 for S2. Starting disposable backend node --test --test-concurrency=1 tests/*.test.js with nonlocal fetch blocked and fresh Mongo. Snapshot precedes P3/P5.
2027-01-01 18:41:28 IST · A · Reopened checkpoint after context rollover. Requested independent S2/S3 and routing re-review.
## RESUME HERE

Phase A IN_PROGRESS. Main dad6c7a. Preserve audit, journal and all local edits. Ponytail loaded directly. S1 passed review. S2/S3 and P1/P2/P4 pending full validation and review. Check isolated aphase second.log, rerun frontend. Next P3 accepted lease recovery and P5 audience scope, diagnostics, documentation, review and tests. B through J pending. No commit, push, deployment, live services or Android calling.
2027-01-01 18:42:53 IST · A · Pre-P3 frontend tests 71/71 lint/build pass (chunk warning). Backend 214/219, three peer failures plus offline assertion and parent. S2/S3 review cleared. P2 addressed reviewer findings in server, lifecycle runtime and device test. Skip unnecessary preference lookup when no push route in webPushService. Next rerun.

## RESUME HERE — 2027-01-01T23:16:11.6840370+05:30 Phase A IN_PROGRESS
User confirmed Desktop restart. Ponytail 5.4.0 available and enabled, manual trust recorded for all three hooks. Automatic execution unverified (daemon persisted). main dad6c7a, unstaged inventory follows. Recheck S3, P3/P5, route loss, authentication and isolated regressions.
~~~
 M backend/routes/aiCalls.js
 M backend/server.js
 M backend/services/aiCallPreferences.js
 M backend/services/aiCallScheduler.js
 M backend/services/aiMediaExecutor.js
 M backend/services/callLifecycleRuntime.js
 M backend/services/callSessions.js
 M backend/services/presenceRegistry.js
 M backend/services/tools/actionLifecycleService.js
 M backend/services/tools/actionTools.js
 M backend/services/tools/toolOrchestrator.js
 M backend/services/webPushService.js
 M backend/tests/ai-call-api.test.js
 M backend/tests/ai-call-preferences-api.test.js
 M backend/tests/ai-call-scheduler.test.js
 M backend/tests/ai-media-executor.test.js
 M backend/tests/call-lifecycle-push-10.test.js
 M backend/tests/call-transcripts-h2.test.js
 M backend/tests/device-presence.test.js
 M backend/tests/phase4-voice-room-remediation.test.js
 M backend/tests/phase8-interactive-actions.test.js
 M frontend/src/App.jsx
 M frontend/src/components/AiCallPreferencesPanel.jsx
 M frontend/src/components/ScheduledAiCallPanel.jsx
 M frontend/src/services/aiCallsApi.js
 M frontend/src/services/callStudioController.js
 M frontend/tests/aiCallsUi.test.js
 M frontend/tests/pushNotificationLifecycle.test.js
?? docs/CALL_HISTORY_ARCHITECTURE_AUDIT.md
?? docs/IMPLEMENTATION_PROGRESS.md

~~~
2027-01-01T23:20:06.2324341+05:30 A TESTING. Isolated node --test tests/<name>.test.js per ai-call-scheduler (3/3), ai-media-peer-poc (1/3 then 2/3 after loopback; Chrome GPU subprocess fatal), ai-media-executor (missing synthetic API key, corrected harness). Scheduler exhaustTime uses selected scheduledAtUtc. S2 preferences copy, P4 typed middleware + controller, S3 action digest/name and Phase 8 tag reassignment test pending rerun.
2027-01-01T23:24:14.2866381+05:30 S3 Phase 8 2/2; executor 5/5, invitations 11/11, scheduler 3/3 isolated. P3 callEndpoints, lifecycle, server and controller/RTP recovery; P5 self + current peer, versioned presence; P4 real namespace regression. TESTING node --test --test-concurrency=1 tests/*.test.js in disposable loopback Mongo copy with synthetic credentials, no .env. npm test, npm run lint, npm run build in frontend copy.
2027-01-01T23:28:54.9752443+05:30 A REVIEW_REQUIRED. First serial 220/221, no skips, Chrome connected timeout only. Frontend 71/71, lint and Vite passed (chunk warning). Gravitas code/security FAIL P3 media gate, partial renewals, missing accepted, case handling, P4/P5 revocation and S3 typed-only selection. Fixes in server.js, devices.js, callSessions.js, webrtcSignaling.js, callEndpoints.js, controller and preferences/schedule forms. Added consent and recovery tests. Retest pending.
2027-01-01T23:31:25.8621143+05:30 A TESTING. Controller and RTC recovery tests and savedAiConsent added. Frontend npm test 73/73, npm run lint clean, npm run build passed with >500 kB warning. git diff --check 0. Reran isolated node --test tests/<name>.test.js for call-endpoints 1/1, call-history-h1 4/4, webrtc-signaling 11/11, device-presence 23/23, call-invitations 11/11, call-lifecycle-push-10 11/11, ai-media-peer-poc 2/3. Real namespace test now exercises failed binding, registration, pending reconciliation and fresh authenticated connection. Updated docs/DEVELOPMENT_STATUS.md, docs/ARCHITECTURE.md and docs/DECISIONS.md ADR-012. Re-review requested. Full serial rerun in cbLocal-full-1575077830.

### 2027-01-01T23:32:17.6600139+05:30 · A · REVIEW_REQUIRED
Security re-review PASS. Code re-review cleared P3 and identified cross-user snapshot ordering in P5. Fixed queryUserPresence and handlePresenceUpdated with per-user revisions and scoped snapshot merges. Updated frontend/tests/callStudioController.test.js. Frontend npm test 73/73 on final client. Independent final checks requested.

### Working tree inventory relative to dad6c7a
Includes prior work, updated journal and preserved, untouched call history audit. No staged files.
~~~
 M backend/routes/aiCalls.js
 M backend/server.js
 M backend/services/aiCallPreferences.js
 M backend/services/aiCallScheduler.js
 M backend/services/aiMediaExecutor.js
 M backend/services/callLifecycleRuntime.js
 M backend/services/callSessions.js
 M backend/services/devices.js
 M backend/services/presenceRegistry.js
 M backend/services/tools/actionLifecycleService.js
 M backend/services/tools/actionTools.js
 M backend/services/tools/toolOrchestrator.js
 M backend/services/webPushService.js
 M backend/services/webrtcSignaling.js
 M backend/tests/ai-call-api.test.js
 M backend/tests/ai-call-preferences-api.test.js
 M backend/tests/ai-call-scheduler.test.js
 M backend/tests/ai-media-executor.test.js
 M backend/tests/ai-media-peer-poc.test.js
 M backend/tests/call-lifecycle-push-10.test.js
 M backend/tests/call-transcripts-h2.test.js
 M backend/tests/device-presence.test.js
 M backend/tests/phase4-voice-room-remediation.test.js
 M backend/tests/phase8-interactive-actions.test.js
 M docs/ARCHITECTURE.md
 M docs/DECISIONS.md
 M docs/DEVELOPMENT_STATUS.md
 M frontend/src/App.jsx
 M frontend/src/components/AiCallPreferencesPanel.jsx
 M frontend/src/components/ScheduledAiCallPanel.jsx
 M frontend/src/services/aiCallsApi.js
 M frontend/src/services/callDiscoveryService.js
 M frontend/src/services/callStudioController.js
 M frontend/src/services/oneToOneCallRtc.js
 M frontend/tests/aiCallsUi.test.js
 M frontend/tests/callStudioController.test.js
 M frontend/tests/pushNotificationLifecycle.test.js
?? backend/services/callEndpoints.js
?? backend/tests/call-endpoints.test.js
?? docs/CALL_HISTORY_ARCHITECTURE_AUDIT.md
?? docs/IMPLEMENTATION_PROGRESS.md
~~~

## RESUME HERE · 2027-01-01T23:33:12.8673135+05:30 · Phase A IN_PROGRESS

Main dad6c7a. No staging, commit, push or deployment. Mobile scrolling commit c1ddb30 is an ancestor. The inventory above is the complete local Git status. The call history audit predates this work. Both independent Gravitas reviews returned PASS on the revised code after the fixes above. They were read-only. Automatic Ponytail hook invocation remains unverified.

| Finding | Status | Evidence and outstanding checks |
|---|---|---|
| P1 | NEEDS_DEVICE_VERIFICATION | Foreground/activity and routing are separate. Test hidden, frozen, discarded and resumed tabs. |
| P2 | NEEDS_DEVICE_VERIFICATION | Live socket or eligible push, separate lookup errors, disconnect grace and expiry sweep. Validate transient failures and opt-outs on hardware. Submission does not prove receipt. |
| P3 | BLOCKED | Server ownership, rotating keys, original-device checks, expiry, inbound RTP sampling and terminal cleanup implemented. Browser audio and real network recovery remain unverified. No takeover. Failed negotiation ends or expires. |
| P4 | IMPLEMENTED | Namespace errors, failed binding, registration, pending sync, fresh handshake and bounded controller retry tested. Namespace and controller tests run separately. |
| P5 | IMPLEMENTED | Self and accepted human peer only, per-user ordering, scoped snapshots. Idle bindings checked every 60 seconds. |
| S1 | IMPLEMENTED | Account scope guards, signed-in and guest room isolation tested. |
| S2 | IMPLEMENTED | Affirmative saved consent, separate notifications, stale patch protection. Verify cross-device settings visually. |
| S3 | IMPLEMENTED | Reassigned tag rejected at real confirmation with zero schedules, followed by fresh successful confirmation. No account-disabled field in User. Recipient opt-out enforced separately. Legacy direct REST scheduling still accepts a bare tag. |

Verification used copies without .env, fresh loopback MongoDB 7.0.24, synthetic credentials, external Node fetch blocked and RTC_STUN_URLS set to loopback. Temporary helper %TEMP%/cbPhaseRun.ps1 and logs are local only. Check the test summaries in the logs because the wrapper does not propagate Node failure exit codes.

- Backend node --test --test-concurrency=1 tests/*.test.js in the backend copy, 220 passed of 221 in 108.68 seconds, one failed, zero skipped. Backend JS/JSON hashes matched the final worktree. Log %TEMP%/cbLocal-full-1575077830/full.log.
- Frontend npm test 73/73, npm run lint clean, npm run build passed with a chunk warning above 500 kB. Logs %TEMP%/cbLocal-ui-239438933/. git diff --check passed.
- Scheduler isolated 3/3. Executor isolated 5/5. Werift synthetic Opus exchange passes after disabling implicit default STUN and selecting loopback in tests only. Chrome peer test alone and in both serial runs missed the unchanged 10000 ms connected event. Chrome initially reported a GPU subprocess fatal error. In-process GPU allowed the page request, but no browser signaling was observed in a diagnostic run. Root cause after launch remains unconfirmed. No skip or timeout extension.

Next Phase A action is node --test --test-name-pattern=Chrome tests/ai-media-peer-poc.test.js in a clean isolated backend copy with a functioning Chrome renderer. Inspect page script startup, audio context, offer polling, answer and ICE in that order. Keep the browser sandbox and both audio assertions. Repeat the serial suite and re-review any fixes. On two physical devices, verify first answer, sibling disconnect, owner transport interruption with audio resumption, failed media, late reconnect, expired login, revoked device and background push.

Phase B remains NOT_STARTED. Only after Phase A exit, begin notification delivery and call lifecycle by tracing one invitation through push submission, receipt, acceptance or expiry and sibling dismissal.

## Chrome blocker continuation — 2027-01-01 IST

Initial state: `main` at `dad6c7abee6e2824e058b6d90b6cb16859df3cef`; prior tracked and untracked work preserved, no staged changes. `git diff --stat` and `git diff --cached --stat` inspected. Phase A remains IN_PROGRESS. This unit diagnoses the existing real Chrome peer test, fixes only its first verified failure, retains both audio assertions and sandboxing, and runs isolated regressions. No commit, push or deployment.

RESUME HERE: Reproduce the exact Chrome test using the prior isolated backend setup, then instrument launch, navigation, bootstrap and signaling in order. The test currently creates the offer on the Node peer; the browser answers it.

The exact Chrome test reproduced the 10000 ms `connected` timeout (1 failed, no skips). Temporary test-only milestones showed: Node ICE completed and offer created; Chrome process launched; loopback `GET /` reached the HTTP server; DevTools listed the page and its WebSocket opened; DevTools then emitted `Inspector.targetCrashed`. No page bootstrap marker, `/poll`, `/signal`, answer, ICE exchange or RTP activity occurred. Inline page script passed `node --check`. Chrome `159.0.8154.113` at `C:\Program Files\Google\Chrome\Application\chrome.exe`; Microsoft Edge via `CHROME_PATH` independently reported the same `Inspector.targetCrashed` after the page request. Both launches retained browser sandboxing; no `--no-sandbox`. The Google Update registry access error is incidental evidence, not an established cause. Classification: **2. Browser page startup failure**, specifically renderer target crash before script execution. Chrome process itself and loopback server are operational; neither Werift nor product signaling has been implicated. The precise OS-level renderer crash mechanism is undetermined in this restricted Windows execution environment.

Temporary CDP and page instrumentation was removed after diagnosis; no media or product code changed in this continuation. Next: three unchanged Chrome runs, isolated full backend and frontend validation, independent review of the journal/test baseline, then keep P3 blocked until a sandboxed browser renderer works on a supported Windows test runner or device.

Validation on the unchanged post-diagnostic snapshot: the independent Chrome test failed on each of three consecutive runs (10,618.6071 ms; 10,651.4722 ms; 10,584.4049 ms), all at the existing `connected` deadline, zero skipped. The isolated serial backend suite ran `node --test --test-concurrency=1 tests/*.test.js`: **220 passed / 221 total, one failed, zero skipped**, 114,374.5374 ms, solely this Chrome test. Log: `%TEMP%\cbLocal-full-3693569\full.log`. Isolated frontend `npm test`: 73/73; `npm run lint`: clean; `npm run build`: passed with the existing >500 kB chunk warning. Logs: `%TEMP%\cbLocal-ui-212572968\{ui,lint,build}.log`. `git diff --check` exited 0 (Git emitted line-ending notices). Three temporary per-run logs were removed. The media peer test diff matches its incoming working-tree state; this continuation retains no test instrumentation or product change.

P1 and P2 still require device verification; P3 remains **BLOCKED** on real browser renderer execution and subsequent audio/network checks. P4, P5 and S1–S3 retain the previous implemented state and independent review, but Phase A exit is not met. A sandboxed Chrome/Chromium run on a standard Windows test runner or physical desktop with a working renderer is the next exact action: run the existing Chrome test, verify both audio assertions, repeat three times, rerun all suites, then perform physical device ownership and audio recovery checks. No Phase B work started.

RESUME HERE — 2027-01-02 IST: Await independent Gravitas review of the actual journal and test state; record findings. Then move the unchanged snapshot to a supported sandboxed browser environment for the P3 check. Do not label Phase A complete from the 220/221 result.

Review checkpoint: an independent Gravitas review subagent was requested for the actual test/journal state. It remained `pending_init` during this run, so no new review finding or PASS is claimed. Earlier Phase A code and security reviews remain recorded above, but they do not review this diagnostic conclusion. `git diff --check` confirmed exit 0 again; no staged changes; HEAD unchanged.

RESUME HERE — 2027-01-02 IST: Collect the pending independent review if it starts. Verify a sandboxed Chrome renderer on a supported desktop/test runner, then run the real WebRTC audio test three times and the complete backend/frontend regressions. Preserve physical device verification as a separate exit gate. Phase A IN_PROGRESS, P3 BLOCKED, Phase B NOT_STARTED.

## Phase A runner search - 2027-01-02 IST

Initial state remains `main` at `dad6c7abee6e2824e058b6d90b6cb16859df3cef` with all prior local edits and the call history audit preserved. No product or WebRTC test edits. Current browser launch in `backend/tests/ai-media-peer-poc.test.js` uses `--headless=new`, `--no-first-run`, `--no-default-browser-check`, `--autoplay-policy=no-user-gesture-required`, `--disable-gpu`, `--disable-background-networking`, `--allow-loopback-in-peer-connection`, Windows `--in-process-gpu`, an isolated user-data directory and a loopback HTTP URL; stdio is ignored. Binary discovery prefers `CHROME_PATH`, then installed Chrome paths and Linux Chromium paths. No Puppeteer or Playwright dependency; the test uses Node HTTP and the installed `werift`/`opusscript` packages.

Local runner inventory: this host has Windows Chrome and Edge (both previously crashed the renderer). No Docker, Podman, Chromium, or remote runner CLI was found on PATH. `wsl.exe --list --quiet` exited 1 and displayed usage rather than a distro list; no usable WSL distribution is established. No configured alternate desktop or dedicated test runner is exposed in the current execution tools. Next: temporary preflight on this host with the exact launch flags plus a loopback DevTools port, to verify the renderer outcome without touching CallBuddy tests. If it fails, retain P3 BLOCKED and stop before CallBuddy regressions.

Preflight runner: Windows NT `10.0.22621.0` (host-reported), installed Chrome `159.0.8154.113` at `C:\Program Files\Google\Chrome\Application\chrome.exe`; installed Edge `154.0.4258.53` at `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`. Temporary Node HTTP/DevTools preflight used the test's exact launch flags listed above, plus `--remote-debugging-port=0` solely to read `document.title`. An isolated profile and `127.0.0.1` page served inline JavaScript setting `document.title="cb-renderer-ok"` and requesting `/marker`. Default browser sandbox settings were retained; no sandbox-disabling flag was used. The preflight script and profiles were deleted afterward.

Chrome preflight: browser launched and stayed alive until cleanup, DevTools listed the loopback page, but `/marker` was not requested, `Runtime.evaluate` returned no marker, and `Inspector.targetCrashed` occurred. Exit 1; browser then terminated by cleanup. Edge preflight had the same result and exit 1. Edge's separate `--version` invocation could not create its default profile singleton; its executable version was read from file metadata. Neither preflight demonstrated a live renderer or working JavaScript. The registry errors captured on stderr do not establish the crash's root mechanism. Sandbox process-token state was not separately inspectable, but no sandbox bypass was introduced.

No alternate runner with a verified sandboxed Chromium renderer is accessible in this session. A physical desktop or dedicated runner that permits Chromium's default sandbox and loopback DevTools is needed; preflight it first, then set `CHROME_PATH` if its binary is outside the test's discovery paths. No CallBuddy browser test or regressions were rerun after these failed preflights, so the last recorded results remain Chrome 0/3, backend 220/221, frontend 73/73, lint/build passing. No actual code changes; no new Gravitas code-review result is claimed. `git diff --check` exit 0. Existing uncommitted work and the audit were preserved; no commit, push, deployment or Phase B work.

RESUME HERE — 2027-01-02 IST: Phase A IN_PROGRESS, P3 BLOCKED. Obtain an accessible desktop/dedicated runner with functioning sandboxed Chromium. Run the temporary loopback/DevTools JavaScript preflight under the same launch flags. Only after it passes, run the unchanged real browser WebRTC test three consecutive times; if all pass, rerun the full backend/frontend/lint/build checks and device verification. Do not infer a pass from the current host's crashed renderer.

## Authorized Phase A checkpoint and Phase B handoff — 2027-01-02 IST

Verified main at dad6c7abee6e2824e058b6d90b6cb16859df3cef with an empty index. The exact inventory under "Working tree inventory relative to dad6c7a" still matches. Inspected diff hunk scope and untracked file roles. Intended checkpoint includes the 37 modified files plus backend/services/callEndpoints.js, backend/tests/call-endpoints.test.js and docs/IMPLEMENTATION_PROGRESS.md. Exclude docs/CALL_HISTORY_ARCHITECTURE_AUDIT.md. Only this journal was edited in this attempt.

git switch -c phase-a/renderer-validation failed before switching because Git could not create the ref directory under .git/refs/heads. The workspace grants read-only access to .git. No conflicting local phase-a branch was listed. git ls-remote --heads origin for main and the requested branch failed to connect to github.com on port 443. Remote state remains unverified. No staging, staged review, commit, push, merge or deployment occurred.

P3 remains BLOCKED. Windows Chrome 159 and Edge 154 reported Inspector.targetCrashed before the JavaScript marker. A working sandboxed Chromium runner and physical-device verification remain required. Prior results only — backend 220/221 with zero skipped, frontend 73/73, lint, build and diff check passed. No repeated renderer tests or code changes.

## RESUME HERE — checkpoint pending

Superseded by the user's main-only correction below. No branch was created.

## Main-only correction and current checkpoint — 2027-01-02 IST

Use only the existing main branch. Once Git metadata is writable, review and commit the intended Phase A files directly to main, excluding docs/CALL_HISTORY_ARCHITECTURE_AUDIT.md. Continue Phase B on main after that checkpoint, keeping Phase A and Phase B in separate commits. Push main to origin/main when connectivity returns and remote history has been checked. Do not create branches, cherry-pick, rebase, merge, reset, discard work or deploy. This instruction supersedes every earlier branch handoff in this journal. P3 remains BLOCKED and physical-device verification remains required.

Rechecked main at dad6c7abee6e2824e058b6d90b6cb16859df3cef and the preserved inventory. The index is empty. A direct attempt to stage the journal failed with permission denied creating .git/index.lock. git ls-remote --heads origin main again failed to connect to github.com port 443. No staging or commit succeeded. No new code or regression runs in this correction.

## RESUME HERE — main only

Restore writable Git metadata and GitHub connectivity. Recheck main, HEAD, the 40 intended Phase A files and remote history. Review and stage explicit intended paths, excluding the pre-existing audit, then review the staged diff and commit Phase A on main with P3 still BLOCKED. Begin the authorized Phase B lifecycle trace and focused fixes on main, using independent implementation/security review and relevant regressions. Commit Phase B separately. Push main when connectivity permits. No branch creation or production deployment.

## Phase B local implementation — 2027-01-02 IST

Git diagnosis found no visible active Git process and no existing .git/index.lock. Directory and index attributes have no read-only flag. Get-Acl .git shows explicit Deny Write/Delete entries for sandbox identities, despite Allow entries. The previous exact failure was permission denied creating .git/index.lock. This matches the environment's read-only Git metadata restriction. No lock deletion, ACL modification, ownership change, staging retry or network retry occurred.

Phase boundaries remain the 40 previously inventoried Phase A paths. The audit stays excluded. Phase B adds frontend/tests/invitationDelivery.test.js and modifies frontend/public/sw.js only, plus this appended journal section. Selectively stage the journal through the main-only correction for Phase A, then include the Phase B journal section in its second commit. No product file overlaps Phase A.

Delivery trace found backend webPushService builds incoming payloads with expiresAt and dispatches push with TTL. The service worker validates call IDs and deduplicates existing tags, closes terminal alerts, then routes accept/decline to the page for authenticated handling. Its incoming path did not inspect expiresAt, so delayed push could display a ringing notification after expiry. Focused Phase B fix checks finite expiry before presentation and closes any matching stale alert. Missing expiry retains existing compatibility. No ICE or media changes.

Executed node --test tests/invitationDelivery.test.js tests/pushNotificationLifecycle.test.js in frontend. Actual result 23/23, zero failures or skips. New regression delivers an expired synthetic incoming push and verifies zero presentations and closure of an existing alert. Independent Gravitas code/security review requested for these two files. Broader delivery lifecycle trace and additional fixes remain pending. Phase A P3 remains BLOCKED.

RESUME HERE — remain on main. Collect Phase B independent review, resolve findings and run relevant frontend regressions. Finish tracing server routing/failures, actions, sibling dismissal and reconnect behavior with concrete defects only. Once Git writes are restored, selective staging must commit Phase A first and Phase B second. Push main only after connectivity and remote history checks. No branches or deployment.
Phase B verification checkpoint: independent Gravitas code/security review found no blocking findings in the two-file change and independently passed its regression 1/1. Frontend npm test exited 0 with zero skipped, npm run lint exited 0, npm run build exited 0 with the existing chunk-size warning. git diff --check passed. Browser notifications and physical devices remain unverified. No backend changes or backend rerun in this unit.

## Phase A Git Recovery, Checkpoint & Push Conflict — 2027-01-02 IST

- **Permission diagnosis:** `.git` is a normal directory (not a worktree pointer), no `.git/index.lock` file existed, and no active `git` processes were running. `icacls .git` and `icacls .git\index` show explicit NTFS `(DENY)(W,D,Rc,DC)` ACEs scoped to two Codex sandbox SIDs (`S-1-5-21-252503127-949758259-2843654584-249646137` and `S-1-5-21-3361605447-2698172879-383473738-2842737916`), while `NT AUTHORITY\Authenticated Users` retains Modify (`M`). Under this unsandboxed interactive Windows account (`desktop-ldu5qht\rishi shaw`, SID `S-1-5-21-2512115663-123248545-1206155917-1001`), Git write operations (`git add`, `git commit`) succeeded without modifying NTFS ACLs, taking ownership, or removing any locks.
- **Network diagnosis:** `Resolve-DnsName github.com` resolved `20.207.73.82`, `Test-NetConnection github.com -Port 443` returned `TcpTestSucceeded : True`, WinHTTP reported direct access (no proxy), Git config contained only `http.sslbackend schannel` with no proxy overrides, and `git ls-remote origin refs/heads/main` returned `dad6c7abee6e2824e058b6d90b6cb16859df3cef`. Earlier port 443 failures were isolated to Codex's network-restricted sandbox rather than host DNS, firewall, or proxy rules.
- **Repairs made:** Zero ACL, ownership, hook, or network/proxy changes were required. Temporarily held the pre-existing uncommitted Phase B journal lines aside, selectively staged all 40 intended Phase A paths cleanly on `main`, passed `git diff --cached --check` with zero secrets, committed Phase A, and restored the uncommitted Phase B journal section plus this handoff entry.
- **Exact Phase A commit SHA:** `7c14a419946b2acd1df3a0920fbf96c539e40675` (`feat(calls): checkpoint phase A identity, consent, and presence (P3 blocked)`, `40 files changed, 1204 insertions(+), 218 deletions(-)`).
- **Push result:** **STOPPED BEFORE PUSH (`NOT_PUSHED`)**. `origin/main` at `dad6c7abee6e2824e058b6d90b6cb16859df3cef` can fast-forward cleanly (`origin/main...HEAD` = `0	1`), and root `.github` workflows are absent (`Test-Path .github` = `False`), **but** GitHub Deployments API confirms every push to `main` (`3075749`, `76d0ce6`, `dad6c7a`) automatically triggers a `vercel[bot]` `Production` deployment for `call-buddy-ai` (`https://call-buddy-ai.vercel.app`). Because production deployment is NOT authorized and `P3` remains `BLOCKED`, pushing to `main` was halted to avoid triggering an unauthorized Vercel production release.
- **Files committed (40 Phase A files in `7c14a41`):**
  - 37 modified tracked files: `backend/routes/aiCalls.js`, `backend/server.js`, `backend/services/aiCallPreferences.js`, `backend/services/aiCallScheduler.js`, `backend/services/aiMediaExecutor.js`, `backend/services/callLifecycleRuntime.js`, `backend/services/callSessions.js`, `backend/services/devices.js`, `backend/services/presenceRegistry.js`, `backend/services/tools/{actionLifecycleService,actionTools,toolOrchestrator}.js`, `backend/services/webPushService.js`, `backend/services/webrtcSignaling.js`, `backend/tests/{ai-call-api,ai-call-preferences-api,ai-call-scheduler,ai-media-executor,ai-media-peer-poc,call-lifecycle-push-10,call-transcripts-h2,device-presence,phase4-voice-room-remediation,phase8-interactive-actions}.test.js`, `docs/{ARCHITECTURE,DECISIONS,DEVELOPMENT_STATUS}.md`, `frontend/src/App.jsx`, `frontend/src/components/{AiCallPreferencesPanel,ScheduledAiCallPanel}.jsx`, `frontend/src/services/{aiCallsApi,callDiscoveryService,callStudioController,oneToOneCallRtc}.js`, `frontend/tests/{aiCallsUi,callStudioController,pushNotificationLifecycle}.test.js`.
  - 3 newly added Phase A files: `backend/services/callEndpoints.js`, `backend/tests/call-endpoints.test.js`, `docs/IMPLEMENTATION_PROGRESS.md` (Phase A lines 1–258 only).
- **Files deliberately excluded (preserved in local working tree):**
  - `docs/CALL_HISTORY_ARCHITECTURE_AUDIT.md` (pre-existing untracked audit — untouched and uncommitted).
  - `frontend/public/sw.js` (modified in uncommitted Phase B expired-push guard).
  - `frontend/tests/invitationDelivery.test.js` (untracked Phase B regression test).
  - Uncommitted Phase B + Phase A recovery journal sections in `docs/IMPLEMENTATION_PROGRESS.md`.
- **Remaining blockers:**
  - `P3: BLOCKED` — Windows Chrome `159.0.8154.113` and Edge `154.0.4258.53` both suffer `Inspector.targetCrashed` before page JavaScript executes; physical-device WebRTC verification also remains required. Preserved historical Phase A checks: Backend `220/221` (0 skipped), Frontend `73/73`, ESLint PASS, Vite build PASS (chunk-size warning), `git diff --check` PASS.
  - Pushing `main` automatically triggers Vercel `Production` deployment unless Vercel Production Branch auto-deploy is temporarily paused, Ignored Build Step is configured, or production push is explicitly authorized.
- **Exact next action:**
  1. Decide push policy: either authorize pushing `7c14a41` knowing `vercel[bot]` will deploy `main` to Vercel Production, or pause/guard Vercel Git auto-production-deployments before pushing `origin/main`.
  2. Complete remaining Phase B lifecycle tracing/fixes locally in a separate commit (already started locally in `frontend/public/sw.js` and `frontend/tests/invitationDelivery.test.js`), and verify `P3` on a working sandboxed Chromium runner + physical Android/Windows devices.

## Phase B invitation-delivery tracing & fixes — 2027-01-02 IST

- **Baseline preserved:** Remaining on `main` above Phase A commit `7c14a419946b2acd1df3a0920fbf96c539e40675` (not amended or rewritten), `origin/main` at `dad6c7abee6e2824e058b6d90b6cb16859df3cef` (no push, no Vercel/Azure production deployment), `docs/CALL_HISTORY_ARCHITECTURE_AUDIT.md` preserved untouched/untracked, `P3` retained as `BLOCKED` until physical browser/two-device verification.
- **Concrete defects identified & fixed (on top of preserved `sw.js` finite `expiresAt` guard):**
  1. **Malformed `expiresAt` fail-closed hardening (`frontend/public/sw.js:186-193`):** Missing/`null` `expiresAt` stays compatible; present-but-malformed or non-string `expiresAt` now fails closed (`closeCallNotifications(callId)` without presenting).
  2. **Focused `/voice-room` tab suppressing incoming Web Push (`frontend/public/sw.js:203-211`):** Scoped `hasFocusedVisibleClient` via existing `isCallStudioWindowClient(c)` (`origin === base && pathname === "/"`), so focused `/voice-room/...` tabs no longer suppress incoming call push notifications while focused `/` Call Studio tabs still deduplicate OS popups.
  3. **Sibling notification dismissal gaps (`frontend/src/services/callStudioController.js:931-939, 972-984`):** `handleCallAccepted` (callee sibling branch) and `handleCallTerminated` now always clear `pendingColdStartCallIds` and call `notificationAdapter?.closeIncomingNotification?.(callId)` even when `state.activeCall?.id !== callId`, plus added non-empty `currentUserId` / participant guards.
  4. **HTTP notification accept + socket binding & reconnect (`frontend/src/services/callStudioController.js:861-922, 1118-1129`; `backend/server.js:2695-2714`):**
     - `reconcile` (`!active.mediaRequired`, i.e., `connectedAt === null`): restored `connectionStatus` from `"reconnecting"` to `"connecting"`, cleared `verifyingMedia` & `disconnectGraceTimer`, and started `startWebRtcSession` without prematurely running `hasInboundAudio()` / `failRecovery()`.
     - Mid-HTTP-accept `socket.connected`: human calls route through `handleSocketConnect()` to bind the callee socket via `call:reconcile`; AI calls (`callerType === "ai"`) preserve `await flushPendingPresenceRegister(); startWebRtcSession({ call: res.call, isCaller: false });` so AI calls never stall in `CONNECTING`. Wrapped HTTP accept with `inFlightAcceptCallId` + `if (destroyed)` + explicit `remoteParticipant` / `isCaller: false` / `notice: ""` guards to eliminate premature `call:accepted` reset races.
     - Same-device idempotent `POST /api/calls/:id/accept` (`backend/server.js`): returns `recoveryKey` strictly for never-bound, live, non-AI, non-connected sessions owned by `SERVER_INSTANCE_ID` (`!calleeEndpoint.socket && !calleeEndpoint.socketId && existing.callerType !== "ai" && existing.activeOwnerId === SERVER_INSTANCE_ID && !existing.connectedAt && meta?.leaseUntil > Date.now() && !meta.mediaEstablished`); never leaks `recoveryKey` after a socket binds or transiently disconnects.
- **Verification after final code/test edit:**
  - `cd frontend && npm test`: **78/78 passed** (`0` failed, `0` skipped), including new regression suites in `frontend/tests/invitationDelivery.test.js`.
  - `cd frontend && npm run lint`: **PASS** (`0` errors, `0` warnings).
  - `cd frontend && npm run build`: **PASS** (`442ms`, existing >500 kB chunk-size warning).
  - `cd backend && node --test --test-concurrency=1 tests/*.test.js`: **221/221 passed** (`0` failed, `0` skipped), including disconnect non-leak coverage in `backend/tests/call-lifecycle-push-10.test.js`.
  - `git diff --check`: **PASS** (`0`).
- **Independent Gravitas Reviews:**
  - Security re-verification (`security-reviewer`, read-only): **VERDICT: PASS** (`0` CRITICAL, `0` HIGH, `0` MEDIUM, `2` LOW non-blocking residual notes; initial `[HIGH-1]` disconnect `recoveryKey` leak resolved).
  - Code re-verification (`code-reviewer`, read-only): **VERDICT: PASS** (`0` CRITICAL, `0` HIGH, `0` MEDIUM, `2` LOW non-blocking notes; initial `HIGH` AI-call stall and `MEDIUM` disconnect/`inFlightAcceptCallId` findings resolved).
- **Phase B local changes (ready for separate second commit on `main`, NOT pushed):**
  - Modified tracked: `backend/server.js`, `backend/tests/call-lifecycle-push-10.test.js`, `frontend/public/sw.js`, `frontend/src/services/callStudioController.js`, `docs/IMPLEMENTATION_PROGRESS.md`.
  - New untracked: `frontend/tests/invitationDelivery.test.js`.
  - Excluded & preserved untracked: `docs/CALL_HISTORY_ARCHITECTURE_AUDIT.md`.
- **Remaining Phase B / Exit Gates:** Physical Android Chrome & two-device hardware verification of background Web Push delivery, notification accept/decline cold-start wakeups, and sibling dismissal across real devices; P3 ownership/media recovery remains tracked separately below.

## P3 closure investigation & two-device verification matrix — 2027-01-02 IST

- **Boundary:** Kept strictly separate from background Web Push / cold-start notification verification. No product or test code rewritten; Phase A commit `7c14a419946b2acd1df3a0920fbf96c539e40675` untouched; `docs/CALL_HISTORY_ARCHITECTURE_AUDIT.md` preserved untracked; no push or production deployment.
- **Automated headless browser proof verified (no longer blocked by earlier Codex-sandbox renderer crash on this host):**
  - Full serial run log (`steps/10102/output.txt`, line 65 & lines 428–435): `aiMediaPeer exchanges bidirectional Opus RTP audio with real headless Chrome RTCPeerConnection` **PASS** (`3058.9816ms`); total backend serial suite **221/221 passed**, **0 failed**, **0 skipped** (`94535.0887ms`).
  - Independent unchanged execution (`cd backend; node --test tests/ai-media-peer-poc.test.js`, 3 consecutive runs with sandboxed `--headless=new` Chrome):
    - Run 1: **3/3 passed** (`aiMediaPeer` default ICE init `271.4085ms`; werift-to-werift Opus `784.7925ms`; Chrome RTCPeerConnection bidirectional Opus `3034.6736ms`; total `5671.8592ms`, exit `0`).
    - Run 2: **3/3 passed** (`186.2966ms`; `772.0039ms`; `2695.0438ms`; total `4517.6831ms`, exit `0`).
    - Run 3: **3/3 passed** (`138.4116ms`; `773.3264ms`; `2499.4944ms`; total `4256.2452ms`, exit `0`).
  - Exact Chrome POC assertions verified (`backend/tests/ai-media-peer-poc.test.js:436-445`):
    - Browser connection: `serverPeer "connected"` event within `10000ms` and `browserResult.connectionState === "connected"`.
    - Chrome remote audio & Web Audio energy: `browserResult.remoteTrackSeen === true` (`pc.ontrack`) and `browserResult.remoteEnergyPeak > 0.01` via Chrome `AudioContext` + `AnalyserNode` from 660 Hz server Opus frames.
    - Inbound Opus RTP & PCM energy at server: `serverDecodedRms.length >= 10 && Math.max(...serverDecodedRms) > 1000` decoded from Chrome 440 Hz Web Audio Opus RTP stream.
- **Automated coverage vs. real P3 media recovery — remaining gaps (`P3` remains `BLOCKED` until physical two-device check passes):**
  1. `ai-media-peer-poc.test.js` validates desktop Chrome `<->` Node `werift` over `127.0.0.1` loopback HTTP signaling — it does **not** exercise CallBuddy's frontend `oneToOneCallRtc` (`getStats()` `inbound-rtp` audio packet-delta loop at `frontend/src/services/oneToOneCallRtc.js:496-518`) or real Socket.IO `call:reconcile` -> `call:media-connected`.
  2. `frontend/tests/callStudioController.test.js` (`owner recovery requires fresh inbound audio and a server acknowledgement`) and `backend/tests/call-endpoints.test.js` verify `callEndpoints.js` CAS rotation, sibling rejection, and gating via fake sockets and mocked `rtcClientFactory` (`hasInboundAudio: async () => true`/`false`), not real `RTCPeerConnection.getStats()`.
  3. During transient Socket.IO reconnect, `callStudioController.js:1108-1143` verifies whether inbound RTP continues on the existing `RTCPeerConnection` (`hasInboundAudio`); there is no ICE-restart renegotiation if an underlying network interface switch drops the peer UDP path alongside Socket.IO (`failRecovery()` hangs up with `media_error`).
  4. Real multi-device STUN/TURN traversal, 15s `renewOwnedAcceptedCallLeases` / 5s `sweepOrphanedAcceptedCallSessions` interaction across real disconnects, credential revocation, and actual microphone/speaker hardware playback require live two-device verification.

### Physical Two-Device Verification Matrix (Pending Hardware Execution — Separate from Background Web Push)

*(Use two logged-in endpoints in foreground browser tabs/apps — e.g., Device A: `@alice` Desktop Chrome; Device B1: `@bob` Android Chrome primary; Device B2: `@bob` secondary sibling browser/tab. Pre-conditions: active accounts, mic permission granted, live Socket.IO connections before background push.)*

| # | Scenario | Live Procedure | Expected Verifiable Pass Criteria | Status |
|---|---|---|---|---|
| 1 | **Initial call acceptance** | Alice (`A`) dials Bob (`B1` & `B2` both open & online). Accept ONLY on `B1`. | `B1` accepts (`200`/ack), binds `endpoints.callee`, negotiates SDP/ICE -> `call:media-connected` -> `CONNECTED`, two-way audio heard, call timer runs; `B2` resets to idle (`Call answered on another device.`) and closes alert/ringtone. | `UNVERIFIED_ON_HARDWARE` |
| 2 | **Active owner network interruption** | While `A <-> B1` is `CONNECTED` with live audio, momentarily drop `B1`'s Socket.IO transport (short Wi-Fi blip <=5s keeping same network path, then test full interface switch). | UI enters `reconnecting` without resetting duration timer to 0 permanently; caller (`A`) does not falsely terminate mid-grace; same-path blip keeps RTP flowing (`endpointsLive` resumes `true` on renew once `recovering=false`). Document whether interface IP switch drops RTP -> `failRecovery()`. | `UNVERIFIED_ON_HARDWARE` |
| 3 | **Unauthorized sibling socket reconciliation** | During active call or brief `B1` disconnect (before `B1` reconnects), have sibling `B2` emit `call:reconcile` (with empty, stale, or wrong `recoveryKey`) or direct `webrtc:offer`/`call:hangup`/`call:media-connected`. | Server rejects sibling `B2` with `NOT_ACTIVE_ENDPOINT` / `null` recovery; `B2` cannot steal `endpoints.callee`, inject SDP/ICE, or hang up `A <-> B1`. | `UNVERIFIED_ON_HARDWARE` |
| 4 | **Original owner reconnection and audio recovery** | Following `B1` brief Socket.IO drop (`connectedAt` already set), `B1` reconnects with its stored `recoveryKey`. | Server `call:reconcile` rotates `recoveryKey` (`K1 -> K2`), returns `mediaRequired: true`; `B1` stays `CONNECTING`, measures real `pc.getStats()` `inbound-rtp` audio packet increase, emits `call:media-connected`, returns to `CONNECTED`, and bidirectional audio resumes cleanly. | `UNVERIFIED_ON_HARDWARE` |
| 5 | **Failed media negotiation** | Start `A -> B1` where ICE/media fails (block UDP/TURN on `B1` or deny/revoke mic mid-setup before `call:connected`). | `B1` & `A` never enter `CONNECTED`, `durationSeconds` stays `0`, UI reports media/ICE error cleanly, server cleans up `ownedAcceptedCallSessions` without orphan lease. | `UNVERIFIED_ON_HARDWARE` |
| 6 | **Expired / revoked credentials** | During or before reconnect on `B1`: (a) deactivate `B1`'s `Device` record / revoke device, or (b) use expired/invalid JWT on `B1` reconnect / `call:reconcile` / signaling. | Middleware/`checkDeviceBinding` rejects revoked/expired `B1` cleanly (`DEVICE_NOT_REGISTERED` / auth error); stale socket cannot renew `renewOwnedAcceptedCallLeases` or continue signaling; UI stops zombie retries cleanly. | `UNVERIFIED_ON_HARDWARE` |
| 7 | **Terminal state and sibling notification dismissal** | (a) `A` hangs up `A <-> B1`; (b) repeat where `A` cancels ringing call before `B1`/`B2` accept; (c) let ring expire unattended (`expiresAt`). | Both `A` and `B1` transition to `ENDED`/idle cleanly with final duration on answered hangup; `B1` and sibling `B2` dismiss active banners, stop ringtone, close OS/SW notifications (`closeIncomingNotification`), and subsequent late `accept`/`reconcile` fails cleanly (`CALL_EXPIRED` / `INVALID_CALL_STATE`). | `UNVERIFIED_ON_HARDWARE` |

## P3 final integration & ICE restart design — 2027-01-02 IST

- **Recovered Phase B Git State (`main`, no push, no production deploy):**
  - Local `HEAD` remains Phase A checkpoint commit `7c14a419946b2acd1df3a0920fbf96c539e40675` (`origin/main` at `dad6c7abee6e2824e058b6d90b6cb16859df3cef`). Phase A commit was never rewritten or amended.
  - Phase B work remains intact in the working tree for a separate second commit: modified `backend/server.js`, `backend/tests/call-lifecycle-push-10.test.js`, `frontend/public/sw.js`, `frontend/src/services/callStudioController.js`, and `docs/IMPLEMENTATION_PROGRESS.md`, plus untracked `frontend/tests/invitationDelivery.test.js` and `frontend/tests/p3RealBrowserRecovery.test.js`. Pre-existing untracked `docs/CALL_HISTORY_ARCHITECTURE_AUDIT.md` remains preserved and unstaged.
- **Real Product-Stack P3 Browser Integration (`frontend/tests/p3RealBrowserRecovery.test.js`):**
  - Loads real `backend/server.js` HTTP + Socket.IO handlers (`createRequire`, `RTC_STUN_URLS="stun:127.0.0.1:19302"`, isolated in-memory `User`/`Device`/`CallSession`/`PushSubscription`/`AiCallPreferences` stores) without running `server.listen` outside `require.main === module`.
  - Bundles real `frontend/src/services/callStudioController.js`, `frontend/src/services/oneToOneCallRtc.js`, and `socket.io-client` with `viteBuild` and launches two separate sandboxed `--headless=new` Chrome instances (`dev_alice_p3` and `dev_bob_p3_dev1`, fake WebRTC media devices + `--allow-loopback-in-peer-connection`) alongside a real `socket.io-client` sibling socket (`sib_bob_p3_dev2`).
  - **Observed Browser & RTP Recovery Evidence (`[p3-browser-integration]`):**
    - Verified `preDropPackets=24`, `postRecoverPackets=50`, and `postRecoverBytes=2303` via live `RTCPeerConnection.getStats()` `inbound-rtp` audio counters on Bob's browser (plus live inbound RTP growth on Alice's browser, `pcCount === 1` on both peers) across a simulated Socket.IO transport drop on Bob's browser while preserving the underlying `RTCPeerConnection`.
    - Confirmed initial `ownedAcceptedCallSessions` ownership binding, `reconnecting -> connected` UI state transition ordering (`socketConnected === true && callState === "connecting" && connectionStatus === "reconnecting"` post-reconnect before `CONNECTED`), sibling `sib_bob_p3_dev2` rejection (`NOT_ACTIVE_ENDPOINT`) on `call:reconcile` (old key & wrong key), `call:signal:offer`/`answer`/`ice-candidate`, `call:media-connected`, and `call:hangup` both mid-drop and post-recovery (plus non-leak/non-hijack verification on empty `recoveryKey`), and clean hangup clearing `ownedAcceptedCallSessions` and setting `CallSession.status === "ended"`.
  - **Observed Test & Build Suite Totals:**
    - `cd backend && node --test --test-concurrency=1 tests/*.test.js`: **221/221 passed**, **0 failed**, **0 skipped** (`97005.4164ms`).
    - `cd frontend && npm test`: **79/79 passed**, **0 failed**, **0 skipped** (`6018.7049ms`, including `frontend/tests/p3RealBrowserRecovery.test.js`).
    - `cd frontend && npm run lint`: **0 errors**, **0 warnings**.
    - `cd frontend && npm run build`: **passed** (`412ms`).
- **Minimal ICE Restart Architecture Design (Design Only — Not Implemented Yet):**
  - **Current Inspected Gaps:** `frontend/src/services/oneToOneCallRtc.js` (`handleIncomingOffer`, `handleIncomingAnswer`, `handleIncomingIceCandidate`, `hasInboundAudio`) has no `restartIce()`, `createOffer({ iceRestart: true })`, glare `rollback`, or SDP epoch fence; `backend/services/webrtcSignaling.js` (`validateSdpSignalPayload`) strips signaling payloads to `{ callId, description }` with no generation metadata; `backend/server.js` (`relaySdpSignal`, `ownedAcceptedCallSessions`) enforces active-endpoint ownership on `call:signal:offer`/`answer` without monotonic negotiation epoch checking. Consequently, an interface IP change that severs peer UDP alongside Socket.IO currently exhausts `hasInboundAudio()` and exits safely via `failRecovery()` -> `hangup("media_error")` rather than falsely entering `CONNECTED`.
  - **Proposed Minimal Design (Design Only — Hardened per Gravitas Security & Code Review):**
    1. **Owner-Only Authorization, `checkDeviceBinding` & Strict Schema Validation:** Restrict ICE-restart `call:signal:offer`/`answer` relay in `relaySdpSignal` (`backend/server.js`) strictly to already-`accepted` human calls (`session.status === "accepted"`, `callerType !== "ai"`, `!auth.targetIsAi`) where `checkDeviceBinding(socket)` passes, DB `activeLeaseExpiresAt > new Date()` is valid, and `meta = ownedAcceptedCallSessions.get(callId)` exists and passes `ownsEndpoint(meta, socket)` — failing closed (`NOT_ACTIVE_ENDPOINT` / `INVALID_CALL_STATE`) when `meta` is missing, AI-targeted, expired, or from a revoked device. Extend `validateSdpSignalPayload` (`backend/services/webrtcSignaling.js`) with strict bounds: optional `typeof iceRestart === "boolean"` (forbidden as `true` on `"answer"`), `Number.isSafeInteger(sdpEpoch) && sdpEpoch >= 0 && sdpEpoch <= 1000`, forbid `iceRestart`/`sdpEpoch` on AI calls, require valid changed `a=ice-ufrag`/`a=ice-pwd` credentials on restart offers, and strip unexpected keys.
    2. **CAS Monotonic Server `sdpEpoch` Fence, Single-Initiator / Glare Ordering & Candidate Fencing:** Initialize `sdpEpoch: 0`, `lastAnsweredEpoch: 0`, `pendingOfferFromUserId: null`, and a per-call restart attempt/cooldown guard (max `3` restarts, `2000ms` cooldown, separate from `240/10s` `checkCallSignalRate`) in `trackAcceptedCallSession` (`backend/server.js`). Use caller-initiated restart (or strict CAS base-epoch gating `payload.sdpEpoch === meta.sdpEpoch` rather than unconditional increments): only *after* `auth.ok && endpointAllowed && checkDeviceBinding && !auth.targetIsAi && signalRoom !== null`, the server unilaterally computes `nextEpoch = meta.sdpEpoch + 1` on authorized restart offers, records `pendingOfferFromUserId = auth.senderUserId`, and attaches authoritative `sdpEpoch: nextEpoch` to both the relayed `call:signal:offer` event and sender ack callback. Reject missing `sdpEpoch` whenever `meta.sdpEpoch > 0 || iceRestart === true`, reject stale/equal/future offers (`payload.sdpEpoch !== meta.sdpEpoch`) with `STALE_NEGOTIATION` (no dual-increment deadlock; `oneToOneCallRtc.js` adds `makingOffer`/`isSettingRemoteAnswerPending`/`signalingState` rollback guards), require answers to echo exact `sdpEpoch === meta.sdpEpoch` from the opposite peer of `meta.pendingOfferFromUserId` at most once (`meta.lastAnsweredEpoch < meta.sdpEpoch`), and fence `call:signal:ice-candidate` with `sdpEpoch` matching `meta.sdpEpoch` + strict `usernameFragment`.
    3. **Truthful Recovery Gate, Lease Expiry & Single-Owner Teardown Coordination:** `call:media-connected` (`backend/server.js`) must reject completion while `meta.lastAnsweredEpoch < meta.sdpEpoch` (never accepting initial `callLifecycleRuntime.hasVerifiedSignaling` alone to clear `owner.recovering`). Client `oneToOneCallRtc.js` snapshots `hasInboundAudio()` baseline `before` strictly *after* post-restart `setRemoteDescription(answer)` + connected state (within the remaining `disconnectGraceTimer` budget) and coordinates `transientDisconnectTimer` / immediate `"failed"` teardown with `callStudioController.js` (`clearDisconnectGraceTimer()` before arming; single-owner teardown so `oneToOneCallRtc.js` does not abort mid-restart). If the `60_000ms` DB lease expires while `owner.recovering === true` (`endpointsLive()` false), fail closed, abort the restart, and tear down cleanly (`hangup("media_error")`).
- **Boundary & Exit Status:** The 7-row Physical Two-Device Verification Matrix above remains **`UNVERIFIED_ON_HARDWARE`** and strictly separate from background Web Push / cold-start notification tests. **`P3` stays `BLOCKED`** for final hardware sign-off until physical two-device verification (and, when authorized for cellular/Wi-Fi handoff, the reviewed ICE restart phase) completes.

## ICE restart implementation & verification — 2027-01-02 IST

- **Phase B Commit Preserved on `main` (unpushed, no deploy, Phase A `7c14a419` untouched):**
  - Phase B checkpoint committed as `0e08ced52bc40e6a685fdcb612aed92dd97eb88f` (`feat(calls): preserve phase B delivery hardening and p3 browser recovery tests`) across the 7 Phase B files; `docs/CALL_HISTORY_ARCHITECTURE_AUDIT.md` remains preserved untracked.
- **ICE Restart Implementation (Implemented Post-`0e08ced`, Local Uncommitted):**
  - [backend/services/webrtcSignaling.js](backend/services/webrtcSignaling.js): Added `MAX_SDP_EPOCH = 1000`, `MAX_SDP_MEDIA_SECTIONS = 8`, `isValidIceCredentialToken`, `extractAllIceCredentials(sdpText)` (rejecting duplicate `a=ice-ufrag`/`a=ice-pwd` attributes per session/section and `> 8` `m=` sections), `extractIceCredentials(sdpText)`, strict `iceRestart` boolean & offer-only validation, strict integer bounds `0..1000` for `sdpEpoch`, control-char validation on ICE candidates, and key stripping.
  - [backend/services/callEndpoints.js](backend/services/callEndpoints.js): Implemented `initIceRestartState`, `prepareSdpSignalEpoch`, `commitSdpSignalState`, `validateIceCandidateFence`, and `canConfirmMediaConnected` (`MAX_ICE_RESTARTS_PER_CALL = 3`, `ICE_RESTART_COOLDOWN_MS = 2000` per user, non-evicting `MAX_TRACKED_UFRAGS = 128`), enforcing fail-closed `!(meta.leaseUntil > now)`, owner-only human CAS gating (`payload.sdpEpoch === meta.sdpEpoch` with authoritative `currentSdpEpoch` on `STALE_NEGOTIATION`), per-user `seenUfragsByUser` uniqueness across both restart offers and restart answers, opposite-peer single-answer lock (`pendingOfferFromUserId`, `lastAnsweredEpoch`, `epoch0Answered`, bypassing cleanly for `isAiCall`), fail-closed `validateIceCandidateFence` (`expectedUfrags` required + bounded `sdpMLineIndex` `0..64` end-of-candidates binding), and post-restart media confirmation blocking.
  - [backend/services/callSessions.js](backend/services/callSessions.js) & [backend/server.js](backend/server.js): Initialized ICE restart metadata with fail-closed `leaseUntil` parsing in `trackAcceptedCallSession`; enforced `checkDeviceBinding(socket)` and live DB `activeLeaseExpiresAt` check BEFORE re-fetching `ownedAcceptedCallSessions` post-`await` (eliminating `trackedMeta` TOCTOU) alongside atomic synchronous `prepareSdpSignalEpoch`/`commitSdpSignalState` ordering (`signalRoom !== null`) in `relaySdpSignal` and `call:signal:ice-candidate` (returning `callId` on `NOT_ACTIVE_ENDPOINT` errors and `currentSdpEpoch` on `STALE_NEGOTIATION` ack callbacks); gated `confirmCallMediaConnected` (`canConfirmMedia` + DB lease check BEFORE `markCallSessionConnected` so `connectedAt` is not stamped prematurely) and `call:media-connected` (`checkDeviceBinding(socket)` + pre/post-`await` `ownsEndpoint` + `canConfirmMediaConnected` + untracked `activeOwnerId` rejection).
  - [frontend/src/services/oneToOneCallRtc.js](frontend/src/services/oneToOneCallRtc.js): Added `restartIce()` (`baseEpoch` snapshot, orphaned tentative offer rollback via `hasOrphanedTentativeOffer`, `createOffer({ iceRestart: true })`, queued local candidate epoch-tagging during `awaitingRestartAckEpoch`, server ack `sdpEpoch > baseEpoch` check, `socket.emit` sync error guard, post-restart answer + connected waiting excluding `failed`/`disconnected`, post-restart `hasInboundAudio()` baseline snapshot), Perfect Negotiation glare guards + authoritative server-higher-epoch CAS handoff (`pendingAuthoritativeOfferEpoch`, `incomingOfferInFlight`, `joinSupersededRemoteEpoch` handling both offer-before-ack and ack-before-offer), next-epoch + pending-answer remote ICE candidate buffering (`MAX_BUFFERED_REMOTE_CANDIDATES = 64`), `disconnect` / `cleanup()` abort cancellation, `attemptToken` / `restartToken` guards across all async phases & `finally`, and single-owner disconnect/failed suppression while `iceRestartInFlight` is active.
  - [frontend/src/services/callStudioController.js](frontend/src/services/callStudioController.js): Cleared stale `disconnectGraceTimer` before re-arming during recovery, invoked `rtcClient.restartIce()` within remaining recovery budget when existing-path `hasInboundAudio()` returns `false`, added bounded retry (`2x`, `150ms`) on transient `INVALID_CALL_STATE` for recovery `call:media-connected` within `recoveryDeadlineMs`, and fell through to `failRecovery()` whenever restart fails.
  - **Tests Added:** [backend/tests/ice-restart-signaling.test.js](backend/tests/ice-restart-signaling.test.js) and [frontend/tests/iceRestartRtc.test.js](frontend/tests/iceRestartRtc.test.js).
- **Observed Verification Results (Post-Final-Remediation):**
  - `node --test frontend/tests/p3RealBrowserRecovery.test.js` (**3 consecutive runs**, `ALL_3_CHROME_RUNS=0`):
    - Run 1: `1/1 pass` (`6084.7835ms`, `preDropPackets=23 postRecoverPackets=49 postRecoverBytes=2173`)
    - Run 2: `1/1 pass` (`6388.7815ms`, `preDropPackets=24 postRecoverPackets=50 postRecoverBytes=2202`)
    - Run 3: `1/1 pass` (`7003.9617ms`, `preDropPackets=23 postRecoverPackets=50 postRecoverBytes=2291`)
  - `cd backend; node --test --test-concurrency=1 tests/*.test.js`: **224/224 passed**, **0 failed**, **0 skipped** (`95412.9278ms`).
  - `cd frontend && npm test`: **82/82 passed**, **0 failed**, **0 skipped** (`7969.7279ms`, includes Chrome `[p3-browser-integration] preDropPackets=24 postRecoverPackets=50 postRecoverBytes=2253`).
  - `cd frontend && npm run lint`: **0 errors**, **0 warnings**.
  - `cd frontend && npm run build`: **passed** (`598ms`).
  - **Independent Read-Only Gravitas Re-Verification (`VERDICT: PASS`):**
    - Fresh Security Re-Verification (`security-reviewer`, read-only): **`VERDICT: PASS`** (`0` CRITICAL, `0` HIGH, `0` MEDIUM; 3 non-blocking LOW notes). Resolved all prior `HIGH-1..3`, `MEDIUM-4..7`, and round-2 `MEDIUM-1..3` + `LOW-2..5`.
    - Fresh Code Re-Verification (`code-reviewer`, read-only): **`VERDICT: PASS`** (`0` CRITICAL, `0` HIGH, `0` MEDIUM; minor informational test-hygiene notes only). Resolved round-2 `HIGH-1..2` and `MEDIUM-3..5`.
- **Remaining Gates:** Physical two-device verification across real networks/audio hardware in the 7-row matrix above stays **`UNVERIFIED_ON_HARDWARE`**; **`P3` remains `BLOCKED`** for production hardware sign-off (and live cross-interface Chrome ICE restart recovery across actual network swap remains unverified on physical hardware).
