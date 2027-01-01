# CallBuddy AI — Cross-Device Calling, Presence, Default Preferences & Mobile Push Audit

**Date:** 2027-01-01
**Baseline Commit:** `76d0ce613101c1e3680ada27bcf4db25bddaa122` (Frontend Web Push remediation live on `https://call-buddy-ai.vercel.app`) / Backend live at `https://callbuddy-ai.duckdns.org`
**Audit Mode:** Strictly read-only code, architecture, and sanitized production-metadata inspection. Zero source files, environment variables, PM2 services, VAPID keys, or database records modified.

**Evidence Labels Used Throughout:**
- **`[CONFIRMED]`** — Directly observed in repository source code or sanitized production VM metadata.
- **`[LIKELY]`** — Supported by observed architecture and documented platform behavior, awaiting live Android device instrumentation.
- **`[UNCONFIRMED]`** — Possible runtime/OS-level factor not directly observable from static code or desktop checks.
- **`[NOT REPRODUCED]`** — Could not be reproduced locally without a physical Android Chrome session.

---

## 1. Executive Summary

| Area | Primary Findings | Windows Impact | Android Chrome Impact |
|---|---|---|---|
| **Presence Reliability** | Immediate `0ms` offline transition on `disconnect`, no `"away"`/`"in_call"`/`"reconnecting"` states, no peer presence snapshot on connect/search, frontend `handleSocketDisconnect` wipes `presenceByUserId` and tears down active/ringing calls immediately, and `USER_OFFLINE` blocks call creation before Web Push can fire. | Rare unless laptop sleeps or network drops; `visibilitychange` alone does not drop WS. | **Severe:** Mobile OS app-switching/screen-lock suspends JS/WebSocket -> Engine.IO timeout/TCP drop flips callee `"offline"`, cancelling ringing calls after `4s` (`callee_disconnected`) and preventing subsequent calls (`USER_OFFLINE`) + Web Push. |
| **Default Preferences** | In-app banners & Web Audio ringtones default to enabled (`localStorage`), **but** AI calling availability defaults to `false` (`opt-in`), there is no cross-device synced `inAppNotificationsEnabled` field, and login sync only re-POSTs *already existing* push subscriptions (`syncExistingSubscription`) rather than subscribing when `permission === "granted"`. | Users who allowed permission manually stay in `"BROWSER GRANTED"` until clicking Enable, or hit a `403 DEVICE_NOT_REGISTERED` startup race. | Same gaps, compounded by slower mobile networks making the `POST /api/devices/register` vs `POST /api/push/subscribe` race worse (`0` Android subs recorded in production DB). |
| **Android Web Push Pipeline** | `notificationAdapter.js` uses `new Notification(...)` instead of `ServiceWorkerRegistration.showNotification(...)` (throws `TypeError` on Android Chrome), `push` cannot wake `offline` mobile devices (`USER_OFFLINE` gate), `sw.js` uses blurred multi-color SVG for `icon`/`badge` & drops `accept`/`decline` on cold start, `aiMediaExecutor.js` skips `call_ended` push on `ringTimer`, and `webPushService.js` omits `topic` coalescing. | Working (`1` active `"windows"` Chrome sub in production MongoDB with `failureCount: 0` after `76d0ce6`). | **Broken end-to-end:** Foreground/hidden tab notifications throw `TypeError`; closed/backgrounded Chrome becomes uncallable (`USER_OFFLINE`); `0` Android subscriptions exist in production MongoDB. |

---

## 2. Live Production Snapshot (Read-Only Sanitized Inspection)

Inspected production MongoDB (`PushSubscription`, `Device`) and Reverse Proxy (`Caddyfile`) on `172.128.40.14` without exposing credentials, endpoints, `p256dh`/`auth` keys, or user IDs:

- **`PushSubscription` count & metadata:** **1 active record total** — `platform: "windows"`, Chrome desktop `userAgent`, `active: true`, `failureCount: 0`, `lastFailureCode: null`, `lastSuccessAt: 2026-12-31T19:58:08.202Z` (`updatedAt: 2026-12-31T20:00:30.050Z`). **`0` Android records exist (`[CONFIRMED]`).**
- **`Device` records (`DEVS_META`):** All 6 recent active device records share `platform: "web"` (`[CONFIRMED]`), because `registerWebBrowserDevice()` in `frontend/src/services/callDiscoveryService.js:30` hardcodes `platform: "web"`, whereas `detectDevicePlatform()` in `frontend/src/services/pushSubscriptionManager.js:15-20` sends `"windows"` / `"android"` / `"web"`.
- **Caddy Proxy (`/etc/caddy/Caddyfile`):** Plain `reverse_proxy 127.0.0.1:5000` (`encode gzip`). No short proxy WebSocket idle timeout override is configured (`[CONFIRMED]`).

---

## 3. Presence Reliability Analysis

### 3.1 Observed Findings & Root Causes

1. **Backgrounding via `visibilitychange` / `blur` does NOT directly mark users offline `[CONFIRMED]`**
   - Searched `App.jsx`, `callStudioController.js`, `oneToOneCallRtc.js`, `ringtoneTabCoordinator.js`, `notificationAdapter.js`, `pushSubscriptionManager.js`, and `VoiceRoom.jsx`. None attach `visibilitychange` or `blur` handlers to disconnect Socket.IO or emit offline status.
   - `App.jsx:445-468` and `ringtoneTabCoordinator.js:307-316` bind `pagehide`/`beforeunload`, which stop ringtones/title alerts and send a `keepalive` `POST /api/calls/:id/cancel` **only** when `callState === OUTGOING`.

2. **Zero-millisecond presence offline transition on Socket.IO disconnect `[CONFIRMED]`**
   - `backend/server.js:227-234` initializes `new Server(server, { cors: ... })` with Engine.IO defaults (`backend/node_modules/engine.io/build/server.js:48-52`: `pingInterval: 25000`, `pingTimeout: 20000`, `transports: ["polling", "websocket"]`).
   - When a mobile browser switches apps or locks the screen, Android suspends JS timers and/or closes background network sockets (`[LIKELY]` trigger timing varies by OEM/Doze). Once TCP closes or ping times out (~45s), `disconnect` (`backend/server.js:1157-1187`) calls `presenceRegistry.unregisterConnection(socket.id, ...)` (`backend/services/presenceRegistry.js:119-143`) with **0ms grace period**.
   - If the user has no other connected socket, `server.js:1164-1170` immediately broadcasts `presence:updated { userId, status: "offline" }` to all authenticated peers.

3. **Binary `"online"` / `"offline"` model lacks `"away"`, `"in_call"`, and `"reconnecting"` states `[CONFIRMED]`**
   - `presenceRegistry.js:30, 139, 161-194` supports only `"online"` and `"offline"`.
   - Switching apps (`document.visibilityState === "hidden"`), reconnecting after transient transport interruption, or speaking in an active `CallSession` (`status: "accepted" | "connected"`) are indistinguishable from active foreground availability vs dead offline.

4. **Frontend `handleSocketDisconnect` immediately wipes peer presence & destroys calls `[CONFIRMED]`**
   - `frontend/src/services/callStudioController.js:900-932`:
     - Line `:916` immediately clears `presenceByUserId: {}` (every peer reverts to `"UNKNOWN"` in `CallStudioCallingPanel.jsx:588-595`).
     - Lines `:910-912, :917-930` immediately invoke `rtcClient.cleanup()` (which does not emit `call:hangup`), stop duration timers, and transition non-`IDLE` calls to `CALL_STATES.ERROR` (`REALTIME_DISCONNECT_ERROR`) — **bypassing** both the 8s WebRTC grace timer (`oneToOneCallRtc.js:26, 437-447`) and the server's 4s ringing grace timer (`callLifecycleRuntime.js:1`).
     - On immediate reconnect, `handleSocketConnect` (`callStudioController.js:881-896`) emits `call:reconcile` with `activeOutgoingCallId: null` (already cleared!), causing `markCallerReconciled` (`callLifecycleRuntime.js:110-122`) to cancel an in-flight outgoing invite as `"caller_reloaded"`.

5. **Missing initial peer presence & active-session signaling leaks `[CONFIRMED]`**
   - `GET /api/users/search` (`backend/server.js:1841-1848, 2236-2275`) returns only `{ id, tag, displayTag, name }`.
   - On connect, `server.js:784-789` emits `presence:state` only for *self*, and `callStudioController.js:958-974` does not listen to `presence:state`. Peers show `"UNKNOWN"` until they connect or disconnect later.
   - Frontend lacks a `visibilitychange` handler (`visible`) to check/re-open the socket or call `reconcilePendingCalls()` when returning from another app.
   - `App.jsx:348-351` omits `deviceId` from `io(API_URL, { auth: { token } })`, so sockets initially bind under `web_default:<userId>` (`presenceRegistry.js:19-21`) until `POST /api/devices/register` + `presence:register` completes.
   - **Call-blocking coupling:** Because `createCallInvitation` (`callSessions.js:550-558`) and `createAiCallInvitation` / `aiMediaExecutor` (`callSessions.js:887-895`, `aiMediaExecutor.js:290-303`) reject calls when `presence.status !== "online"`, temporary mobile socket suspension blocks **all incoming calls and Web Push wakeups**.
   - **Disconnect grace during ringing:** `callLifecycleRuntime.js:1, 179-244` waits only `4000ms` (`CALL_DISCONNECT_GRACE_MS`) before marking a ringing call `missed` (`"callee_disconnected"`); when a callee's phone wakes from Web Push, `4s` is frequently too short to launch Chrome, restore auth, connect Socket.IO, and emit `presence:register`.
   - **Same-instance orphaned `accepted` call sweep quirk:** `server.js:505-527` passes `excludeOwnerId: SERVER_INSTANCE_ID` (`callSessions.js:1509`), skipping orphaned accepted sessions owned by the live process until lease ticks expire (`renewOwnedAcceptedCallLeases` runs every `15000ms`, dropping after `offlineTicks >= 4` at `:547-549`) or the server restarts (`server.js:4148`).

### 3.2 Presence & Reconnect Lifecycle Diagram

```mermaid
stateDiagram-v2
    [*] --> Unknown: Search / Before Connect
    Unknown --> Online: Socket connect + presenceRegistry.registerConnection()
    Online --> Away: Page hidden / app switched (PROPOSED - WS still up or soft-idle)
    Away --> Online: Page visible / activity heartbeat (PROPOSED)
    Online --> Reconnecting: Socket disconnect + bounded presence grace (e.g. 15-30s, PROPOSED)
    Away --> Reconnecting: Mobile OS suspends WebSocket (PROPOSED)
    Online --> InCall: CallSession status accepted / connected (PROPOSED)
    Away --> InCall: Call accepted
    InCall --> Online: Call ended (terminal state)
    Reconnecting --> Online: Socket reconnect + deviceId rebind within grace
    Reconnecting --> Offline: Grace expired & remainingDevices == 0 (broadcast presence:updated)
    Online --> Offline: CURRENT CODE - 0ms grace on Socket.IO disconnect
```

> **Note:** `"Away"`, `"InCall"`, and `"Reconnecting"` above represent the target presence model; today only `"Online"` and `"Offline"` exist in `presenceRegistry.js`, transitioning with `0ms` delay on socket `disconnect`.

---

## 4. Default Preferences Audit

### 4.1 Current Behavior vs. Product Requirements

| Preference | Current Default (`HEAD 76d0ce6`) | Target Product Requirement | Compliance & Gap |
|---|---|---|---|
| **In-app call banners & title flash** | Always active (`App.jsx`, `titleAlertManager.js`, no opt-out toggle) | Enabled by default for new accounts | **Compliant** locally; no cross-device preference record `[CONFIRMED]` |
| **In-app Web Audio ringtone** | `DEFAULT_RINGTONE_PREFERENCES` `{ enabled: true, aiDistinctCadence: true, volume: 0.7 }` in `ringtonePreferences.js:1-5` (`localStorage` per `userId`) | Enabled by default for new accounts | **Partially Compliant:** Per-device only (not synced across devices); `saveRingtonePreferences` (`:71-93`) falls back to defaults if `getItem` transiently throws `[CONFIRMED]` |
| **Browser OS / Background Push** | `subscribed: false` (`pushSubscriptionManager.js:238`); `syncExistingSubscription()` (`:411-485`) only re-syncs if `getSubscription()` already exists | Explain permission needed when not granted; auto-attempt SW + push subscribe once permission is granted | **Gap:** When `Notification.permission === "granted"` and no `PushSubscription` exists yet, login flow leaves user at `"BROWSER GRANTED"` without auto-subscribing; also races `registerWebBrowserDevice()` (`403 DEVICE_NOT_REGISTERED`) `[CONFIRMED]` |
| **AI Calling Availability** | **`aiCallsEnabled: false`** (`AiCallPreferences.js:17-20`, `aiCallPreferences.js:61`, `aiCallConsent.js:33-39`, `migrateLegacyDefaultAiPreferences` `:98-109`, `AiCallPreferencesPanel.jsx:34`) | Enabled by default for new accounts while preserving explicit opt-outs | **Not Met (`[CONFIRMED]`):** New users reject all AI calls (`AI_CALLS_DISABLED`) unless they open Settings -> toggle ON -> Save (`PATCH /api/ai-calls/preferences`). Explicit user opt-outs (`policyVersion: 2, aiCallsEnabled: false`) must remain respected! |

### 4.2 Preference Persistence & Non-Overwrite Verification
- **Backend AI & Memory defaults (`[CONFIRMED]`):** `POST /api/auth/register` (`server.js:1955-2067`) creates `User` + initial chat `Session` only; `AiCallPreferences` and `UserMemoryPreferences` remain absent until first `PATCH`. Existing `AiCallPreferences` with `policyVersion: 2` are never modified by `migrateLegacyDefaultAiPreferences()` (`aiCallPreferences.js:98-109`, which queries `{ policyVersion: { $exists: false } }`).
- **Frontend save safety (`[CONFIRMED]`):** `AiCallPreferencesPanel.jsx:89-93, 158, 188-197, 527` and `MemoryPreferencesSection.jsx:32-36, 69-91` fail closed on `GET` errors (blocking Save until loaded) and keep baseline state on `PATCH` errors.
- **Migration Caution (`[CONFIRMED]`):** Changing `AiCallPreferences.aiCallsEnabled` default from `false` to `true` for **new** accounts requires careful distinction between:
  1. New user (never saved an `AiCallPreferences` doc, or created after release): defaults to `aiCallsEnabled: true` (or doc seeded at `POST /api/auth/register` with `aiCallsEnabled: true, policyVersion: 3` while `getSafeAiCallPreferences` / `checkRecipientConsent` preserves legacy `policyVersion <= 2` or existing `User` opt-outs!). **Do NOT** flip existing opted-out users (`aiCallsEnabled: false` saved in DB or legacy `policyVersion: 2` accounts without an explicit product migration decision)!
- **Consent / Permission Distinction:** Browser `Notification.permission` cannot and must not be bypassed; defaults apply to app preferences (`inAppNotificationsEnabled`, ringtone, and AI call availability), while OS push attempts SW registration + `pushManager.subscribe()` only when `Notification.permission === "granted"`.

---

## 5. Android Chrome Web Push End-to-End Audit (Stages A–N)

### 5.1 Stage-by-Stage Pipeline Trace (Windows Desktop Chrome vs. Android Chrome)

| Stage | Current Implementation | Windows Desktop Chrome | Android Chrome | Finding & Label |
|---|---|---|---|---|
| **A. Capability Detection** | `notificationAdapter.js:3-24`, `pushSubscriptionManager.js:238` | `Notification`, `serviceWorker`, `PushManager` present | Present on Chrome 42+ HTTPS, **except** `pushSubscriptionManager.js:238` omits `isSecureContext` check (`detectNotificationCapabilities` checks it at `:14`) | Minor inconsistency **`[CONFIRMED]`** |
| **B. Permission** | `requestPermissionFromGesture()` (`notificationAdapter.js:81-104`) | Click prompts or grants cleanly | Must be inside user gesture; works when triggered by button tap; **UI gap**: if granted outside button click, app never auto-subscribes **`[CONFIRMED]`** | UI/trigger gap **`[CONFIRMED]`** |
| **C. SW Registration & Activation** | `resolveReadyServiceWorkerRegistration()` (`pushSubscriptionManager.js:298-401`), `sw.js:244-250` | `/sw.js` HTTP `200`, activates cleanly (fixed in `76d0ce6`) | Same HTTPS origin `/sw.js` HTTP `200`; `sw.js` `skipWaiting()` + `clients.claim()` valid; `8000ms` timeout generous on desktop, tight on slow mobile 3G | Adequate (`8s`->`12-15s` safer on mobile) **`[CONFIRMED]`** |
| **D. `navigator.serviceWorker.ready`** | Awaited with shared timeout + `statechange` (`pushSubscriptionManager.js:358-377`) | Works in `76d0ce6` | Same browser spec | Works in `76d0ce6` **`[CONFIRMED]`** |
| **E. `PushManager` Availability** | Validated in `validateServiceWorkerRegistration` (`:132-135`) | Available | Available on normal Android Chrome (unavailable only in WebViews/Custom Tabs) | Works on standard Android Chrome **`[CONFIRMED]`** |
| **F. VAPID Public Key** | `GET /api/push/vapid-public-key`, `urlBase64ToUint8Array` (`:3-13`) | Valid 65-byte P-256 `0x04...` key (verified on prod VM) | Same key format required by Android FCM (`SubtleCrypto` / GCM) | Verified valid **`[CONFIRMED]`** |
| **G. Push Subscription Creation** | `subscribeWithKeyVerification` (`:552-597`) | Subscribes to `fcm.googleapis.com` (`SUBS_META` proves active) | Works on Android Chrome **only if** triggered cleanly; `syncExistingSubscription()` does **not** subscribe if `getSubscription()` is `null` even when `permission === "granted"`, and omits key-rotation check **`[CONFIRMED]`** | Auto-subscribe & key-sync gap **`[CONFIRMED]`** |
| **H. Backend Registration (`POST /api/push/subscribe`)** | `pushSubscriptionManager.js:433, 678`; `webPushService.js:341-434` (`verifyDeviceOwnedByUser`) | Usually succeeds unless race hits | **Startup race (`403 DEVICE_NOT_REGISTERED`):** `App.jsx:372-377` runs `syncExistingSubscription()` before Socket.IO connects & runs `registerWebBrowserDevice()` (`callStudioController.js:879`); `enablePushNotifications()` also omits ensuring `Device` exists first **`[CONFIRMED]`**. Also `0` Android subs in prod DB **`[CONFIRMED]`** | Confirming startup race **`[CONFIRMED]`**; reason `0` prod Android subs **`[LIKELY]`** |
| **I. MongoDB Persistence** | `PushSubscription.js` + `Device.js` | Stored with `platform: "windows"` in `PushSubscription` | Would store `platform: "android"` in `PushSubscription`, **but** `Device.js` gets `platform: "web"` (`callDiscoveryService.js:30`) and `PushSubscription` has no TTL cleanup index | Platform taxonomy mismatch **`[CONFIRMED]`** |
| **J. Backend `web-push` Dispatch** | `callSessions.js:550` / `aiMediaExecutor.js:290` -> `server.js:1324, 4090` -> `webPushService.js:541-553` | Fires when callee socket is online (`TTL: 5..120`, `urgency: "high"`) | **Blocked when backgrounded/locked/closed:** `USER_OFFLINE` rejects invite before `onIncomingCall` runs (`[CONFIRMED]`). **Missing `topic` header** (`webPushService.js:547-552`) prevents collapsing stale `incoming_call` notifications. **`aiMediaExecutor.js:461-468`** omits `call_ended` push on `ringTimer` timeout **`[CONFIRMED]`** | Primary background failure **`[CONFIRMED]`** |
| **K. FCM Delivery & Error Handling** | `webPushService.js:566-581` (`404`/`410` delete, others record `lastFailureCode`) | `failureCount: 0`, `lastFailureCode: null` on prod | `web-push` handles `404`/`410`, but `401`/`403`/`429` never deactivate or trigger re-subscribe; `upsertSubscription` wipes `lastFailureCode` on every login sync (`:391-392`) | Incomplete error classification **`[CONFIRMED]`** |
| **L. Service Worker `push` Event** | `sw.js:123-173` (`showNotification` vs `call_ended` close) | Runs cleanly | Runs cleanly if browser wakes up; if user is looking at an open tab when `call:incoming` arrives via WS instead, in-page fallback hits Stage M bug | Works on push wake **`[CONFIRMED]`** |
| **M. Notification Display & UI** | **Two paths:** `notificationAdapter.js:139-140` (`new Notification()`) vs `sw.js:89-108` (`showNotification()`) | `new Notification()` works; multi-color `/favicon.svg` renders in desktop toast | **1. `notificationAdapter.js:139` throws `TypeError` on `new Notification()` in Android Chrome** (must use `ServiceWorkerRegistration.showNotification()`) & poisons `shownCallIds` **`[CONFIRMED]`**.<br>**2. `/favicon.svg` has `<mask>` & `<feGaussianBlur>`** used for both `icon` and monochrome `badge` (`sw.js:96-97`), degrading on Android tray/status bar **`[CONFIRMED]`**.<br>**3. `manifest.webmanifest` lacks `192x192`/`512x512` PNGs** **`[CONFIRMED]`**. | **Broken** in-page Android notification **`[CONFIRMED]`**; icon degradation **`[LIKELY]`** |
| **N. Notification Click, Cold Start & Background/Lock Screen** | `sw.js:175-242`, `App.jsx:380-429`, `callStudioController.js:708-757` | Usually focuses existing desktop tab | **1. Early-return bug (`sw.js:231-233`):** focuses `windowClients[0]` (could be `/voice-room`, unauth, or frozen mobile tab) and returns without opening/recovering.<br>**2. Cold-start action drop (`sw.js:211`):** tapping `"Accept"` or `"Decline"` when Chrome was closed drops the action (`/?view=calls&incomingCallId=...`).<br>**3. 4s `callee_disconnected` abort (`callLifecycleRuntime.js:1`):** mid-ring background disconnect aborts call before notification tap completes **`[CONFIRMED]`**.<br>**4. Android Doze / Battery Saver** throttling FCM wakeup **`[UNCONFIRMED]`** | Multi-factor failure **`[CONFIRMED]`** + OS throttling **`[UNCONFIRMED]`** |

### 5.2 Push Notification Pipeline Diagram (Current Bugs Highlighted)

```mermaid
flowchart TD
    A["Caller invokes call:invite or AI scheduler"] --> B{"Callee in presenceRegistry? (status == online)"}
    B -- "NO (Android backgrounded/locked/closed)" --> C["HARD FAIL: USER_OFFLINE / RECIPIENT_OFFLINE - NO Web Push sent!"]
    B -- "YES (at least 1 socket up)" --> D["Create CallSession (30s invite) + Emit socket call:incoming"]
    D --> E["dispatchPayloadToUser(): web-push to all active PushSubscriptions (missing topic header)"]
    D --> F["Active/Hidden Tab JS: notificationAdapter.notifyIncomingCall()"]
    F --> G{"Browser?"}
    G -- "Windows Chrome" --> H["new Notification() succeeds"]
    G -- "Android Chrome" --> I["TypeError: Illegal constructor! Silently caught + callId trapped in shownCallIds"]
    E --> J["Android FCM -> sw.js push handler -> showNotification(/favicon.svg icon & badge)"]
    J --> K{"User taps notification / Accept / Decline"}
    K -- "Existing tab in windowClients[0]" --> L["Focuses first client (ignores auth/route) & returns early"]
    K -- "Browser closed (cold start)" --> M["openWindow(/?view=calls&incomingCallId=...) drops Accept/Decline action"]
    D -. "Callee Android WS drops mid-ring" .-> N["4000ms CALL_DISCONNECT_GRACE_MS -> Call aborted as missed BEFORE tap"]
```

---

## 6. Android Requirements Checklist & Failure Coverage Analysis

| Test Scenario | Current Code Outcome | Expected Behavior | Status |
|---|---|---|---|
| **First visit** | No `Device` row until WS connects; `syncExistingSubscription()` skipped if permission `"default"`; AI calls disabled (`false`); in-app ringtone enabled (`true`). | In-app notifications & AI availability active cleanly (per opt-out rules); clear banner/prompt explains permission enables background push. | `[CONFIRMED]` |
| **Existing permission granted (no sub yet)** | `App.jsx:375` calls `syncExistingSubscription()` (sees `getSubscription() === null`, does nothing); badge stays `"BROWSER GRANTED"`. | Automatically register device, ensure SW activated, subscribe via `PushManager`, and `POST /api/push/subscribe`. | `[CONFIRMED]` |
| **Permission denied** | `notificationAdapter` returns `{ ok: false, permission: "denied" }`; UI shows `"BLOCKED"`; in-app alerts stay active. | Preserved cleanly with clear Chrome Site Settings guidance; never loops prompts. | `[CONFIRMED]` |
| **SW not yet active** | Fixed on `enablePushNotifications()` in `76d0ce6`; desktop verified on `call-buddy-ai.vercel.app`. `syncExistingSubscription()` still catches/drops silently (`:476`). | Both auto-sync and manual enable await active SW cleanly within bounded budget. | `[CONFIRMED]` |
| **Existing subscription (login/reopen)** | `App.jsx:372-377` calls `syncExistingSubscription()`, racing `registerWebBrowserDevice()` -> risk of `403 DEVICE_NOT_REGISTERED` on slow mobile links; skips VAPID key parity check. | Ensure `registerWebBrowserDevice()` finishes before `POST /api/push/subscribe`; verify VAPID key match. | `[CONFIRMED]` |
| **Expired / invalid subscription (`404`/`410`/`401`/`403`)** | Backend deletes `404`/`410`; `401`/`403` increment `failureCount` without deactivating; next `syncExistingSubscription()` wipes `lastFailureCode: null`. | Deactivate or clean stale invalid subs on permanent auth/key errors; detect mismatch client-side on sync. | `[CONFIRMED]` |
| **Browser backgrounded (switched app)** | `new Notification()` fails with `TypeError` on Android if WS alive; once OS suspends WS (~0–45s), `USER_OFFLINE` blocks all new calls & push; mid-ring call dies in `4s`. | User stays `"away"`/`reachable-by-push` instead of hard `"offline"`; `showNotification` works via SW; push wakes device. | `[CONFIRMED]` |
| **Screen locked** | WebSocket eventually suspends -> `"offline"` -> calls fail `USER_OFFLINE` before Web Push runs; if `PushSubscription` already stale/unregistered (`0` in prod DB), nothing rings. | Push-capable reachable user receives `urgency: "high"` FCM push with PNG icon/badge, sound/vibration & call `topic`; call waits for wake/ring timeout. | `[LIKELY]` / `[UNCONFIRMED]` |
| **Browser reopened** | Cold start via notification strips `accept`/`decline` (`sw.js:211`); socket connects without `deviceId`; stale focus vs `reconcilePendingCalls` duplicate fetch. | Restores session, checks `/api/calls/pending` (and preserves safe user intent / notification banner), immediately reconnects & reconciles presence. | `[CONFIRMED]` |
| **Multiple devices for one account** | Socket count aggregates correctly in `presenceRegistry.js` while connected; push fans out to all devices; all `Device` rows labeled `"web"` (`callDiscoveryService.js:30`). Stopping ringing on one device sends `call_ended` (except AI `ringTimer`). | Each device keeps distinct `deviceId` & true platform (`windows`/`android`/`web`), receives push when asleep, and dismisses notifications everywhere on accept/reject/cancel/timeout. | `[CONFIRMED]` |

---

## 7. Security & Privacy Implications

1. **Authentication & Ownership Boundaries:**
   - **Must preserve:** Keep `verifyDeviceOwnedByUser` (`server.js:371-376`), `409 PUSH_ENDPOINT_IN_USE` (`webPushService.js:367-374`), SSRF DNS public-IP + host allowlist (`:102-163, 524-540`), and `Cache-Control: no-store` on `/api/push/*` & preferences. Fix the startup race on the client (`await registerWebBrowserDevice()` before `POST /api/push/subscribe`), **never** by disabling `verifyDeviceOwnedByUser`.
   - **`sw.js` Token Isolation:** Keep auth tokens out of `sw.js` and `CacheStorage` (`sw.js:3`); any cold-start action handoff via URL or client storage must still require an authenticated session and explicit user confirmation or authenticated API action in `App` (never allow an untrusted URL query parameter to auto-accept/auto-reject a call without an authenticated notification tap / `postMessage` or signed short-lived intent; notice `sw.js:210` explicitly warns against trusting raw query params!).
2. **Notification Payload Privacy:**
   - Preserve `buildIncomingNotificationPayload` (`webPushService.js:462-478`) and `buildSafeIncomingNotificationContent` (`notificationAdapter.js:26-55`): never embed AI call instructions, prompts, transcripts, or internal metadata in OS push payloads or notification text.
3. **Consent & Opt-Out Integrity:**
   - When changing default AI calling availability to **enabled** for newly registered/unconfigured accounts, **explicit user opt-outs (`aiCallsEnabled: false` or `permissionMode: "disabled"`) must never be overwritten**. Existing opted-out users and per-sender blocklists (`blockedSenderIds`) must be preserved across updates and migrations.
4. **Presence Information Disclosure:**
   - Only emit `presence:updated` / `presence:state` to `presence:authenticated` sockets (and search results only to authenticated callers); never leak user device IDs, user-agents, or push endpoints in broadcast presence payloads.
   - Distinguish `"away"` / `"reconnecting"` / `"in_call"` carefully without exposing exact OS state or private call partner details (`presence` broadcasts only coarse user status `{ userId, status, updatedAt }`).

---

## 8. Minimal Phased Remediation Plan

> **Guiding Rule:** Preserve the currently working Windows desktop Chrome Web Push and Voice Room flows cleanly at every step. Changes are grouped into four small, independently testable atomic phases.

### Phase 1 — Android Notification Display, Assets, Push Topic & Lifecycle Fixes (Low Risk)
- **`frontend/src/services/notificationAdapter.js`:** Accept a Service Worker registration resolver (`getRegistration`); when `typeof reg?.showNotification === "function"`, use `await reg.showNotification(title, options)` (fixes Android Chrome `TypeError` and aligns notification closing via `reg.getNotifications({ tag })`), falling back cleanly to `new win.Notification(...)` only when `showNotification` is unavailable. Move `shownCallIds.add(callId)` after display succeeds.
- **`frontend/public/icons/` + `sw.js` + `manifest.webmanifest` + `index.html`:** Add clean static PNG app icons (`192x192`, `512x512`) and a monochrome alpha notification badge PNG (`96x96` `badge.png`) for Android Chrome status bar & tray compatibility (falling back cleanly, keeping `/favicon.svg` working).
- **`frontend/public/sw.js`:** Fix `handleNotificationClickEvent` client routing so it prefers an authenticated/Call-Studio-capable visible client (don't early-return on a `/voice-room/...` or unauthenticated tab when `openWindow` is needed), and keep existing safe focus handoff cleanly.
- **`backend/services/webPushService.js` + `backend/services/aiMediaExecutor.js`:**
  - Pass `topic: \`callbuddy-${String(call.id)}\`` in `webPushLib.sendNotification(...)` options when `payloadObj.callId` exists (safe 32-char Web Push topic header supported by FCM/Mozilla/WNS; wait — ensure topic <= 32 chars `[A-Za-z0-9_-]`: `cb_${String(call.id)}` is 27 chars!).
  - Emit `onIncomingCallTerminated` in `aiMediaExecutor.js` `emitTerminatedCallSession` so AI `ringTimer` expiration also sends `call_ended` push.
  - Detect client-side `detectDevicePlatform` properly inside `frontend/src/services/callDiscoveryService.js` (`registerWebBrowserDevice` sends `"android"` / `"windows"` / `"web"` matching `DEVICE_PLATFORMS`, aligning `Device.platform` with `PushSubscription.platform`).

### Phase 2 — Startup Race, Auto-Subscribe on Granted Permission & `PushSubscription` Hardening
- **`frontend/src/App.jsx` & `frontend/src/services/pushSubscriptionManager.js`:**
  - Include `deviceId` in Socket.IO handshake `auth: { token, deviceId }` (`App.jsx:348-351`) so sockets register directly under the persistent device ID without the `web_default:<userId>` transition window.
  - Serialize device registration before push registration (`ensureDeviceRegistered` helper calling `registerWebBrowserDevice()` inside `syncExistingSubscription()` and `enablePushNotifications()`) to eliminate `403 DEVICE_NOT_REGISTERED` on mobile logins.
  - When `Notification.permission === "granted"` after login (`App.jsx:375`) and `getSubscription()` is `null` (user already granted OS permission previously or in browser settings), call `enablePushNotifications()` cleanly (`[idempotent/coalesced]`) AND add `applicationServerKey` parity check inside `syncExistingSubscription()`.
  - Check `isSecureContext` cleanly in `pushSubscriptionManager.js` capability detection.
  - Add bounded retry/backoff or deactivation handling in `webPushService.js` for `401`/`403` VAPID/sender mismatches (without masking legitimate failure counts).

### Phase 3 — Presence Grace, Multi-State Presence (`online` / `away` / `in_call` / `reconnecting` / `offline`) & Offline Push-Reachable Calling
- **`backend/services/presenceRegistry.js` & `backend/server.js`:**
  - Introduce **disconnect grace timers** per socket/user (e.g., `PRESENCE_DISCONNECT_GRACE_MS` = `15_000–25_000ms` configurable) so brief mobile network/background drops report `"reconnecting"` internally/externally rather than flashing immediate `"offline"`.
  - Distinguish coarse presence states cleanly (`online`, `away`, `in_call`, `reconnecting`, `offline`):
    - Frontend emits lightweight `presence:activity` (`"active" | "away"`) on `visibilitychange` (while socket remains open — does **not** disconnect WS!).
    - Server marks users `"in_call"` during `accepted`/`connected` `CallSession`s without changing disconnect cleanup.
    - Send compact initial peer presence lookup/state on search/demand (authenticated only) rather than leaving peers stuck on `"UNKNOWN"`.
  - Adjust `CALL_DISCONNECT_GRACE_MS` / mobile ring resilience carefully (e.g., longer callee ring grace when `PushSubscription` exists + client `visibilitychange` recovery).
- **`backend/services/callSessions.js` & `backend/services/aiMediaExecutor.js`:**
  - **Enable Push-Reachable Calling:** Allow human and scheduled AI call invitations to succeed (`ringing`) when `presence.status === "online" || "away" || "reconnecting"` **OR** when the recipient has at least one active, non-expired `PushSubscription` (`isPushReachable`), instead of hard-failing with `USER_OFFLINE`! Only reject with `USER_OFFLINE` when neither active sockets nor active push subscriptions exist.
  - Ensure `callStudioController.js` `handleSocketDisconnect` uses a bounded reconnect grace window before killing `activeCall` / wiping `presenceByUserId`, and attaches `visibilitychange` (`visible`) to reconcile pending calls & reconnect cleanly.

### Phase 4 — Default Preferences Alignment (In-App Notifications + AI Calling Availability Enabled for New Accounts)
- **Backend (`backend/models/AiCallPreferences.js`, `backend/services/aiCallPreferences.js`, `backend/server.js`):**
  - Clarify and apply product migration carefully:
    - Update new-account default AI calling availability (`aiCallsEnabled: true`, `policyVersion: 3`) via `POST /api/auth/register` (creating initial `AiCallPreferences` with `aiCallsEnabled: true` for new accounts) OR updated default policy that **explicitly preserves existing `policyVersion: 2` / `aiCallsEnabled: false` user records**.
    - Add optional server-backed `inAppNotificationsEnabled` / notification preference sync (defaulting to `true`) alongside `ringtonePreferences.js` fix so `saveRingtonePreferences` fails closed on `localStorage.getItem` error instead of overwriting sibling fields with defaults.
- **Frontend (`AiCallPreferencesPanel.jsx`, `RingtonePreferencesSection.jsx`, `App.jsx`):**
  - Default `AiCallPreferencesPanel` fallback UI cleanly to match backend defaults, preserve existing explicit opt-outs cleanly, and surface explicit permission-needed banner when `inAppNotificationsEnabled` / OS background alerts preference is enabled (`true`) while `Notification.permission !== "granted"`.

---

## 9. Likely Files to Change (No Edits Authorized Yet)

- **Frontend:**
  - `frontend/src/App.jsx` (WS `auth.deviceId`, login/visibility reconnect + auto-subscribe when granted, client SW listener alignment)
  - `frontend/src/services/callDiscoveryService.js` (report real `detectDevicePlatform` on device registration)
  - `frontend/src/services/notificationAdapter.js` (use `swRegistration.showNotification` on Android/SW environments, fix `shownCallIds` ordering, close SW notifications cleanly)
  - `frontend/src/services/pushSubscriptionManager.js` (device registration sequencing before `/api/push/subscribe`, key-rotation sync check, auto-subscribe helper)
  - `frontend/src/services/callStudioController.js` (`visibilitychange` / foreground reconcile, graceful `handleSocketDisconnect` preserving peer presence & RTC grace window)
  - `frontend/src/services/ringtonePreferences.js` (fail-closed `saveRingtonePreferences` merge + optional synced in-app pref)
  - `frontend/public/sw.js` (PNG `icon`/`badge`, smart `windowClients` selection, cold-start call action safety)
  - `frontend/public/manifest.webmanifest` + new static PNGs (`frontend/public/icon-192.png`, `icon-512.png`, `badge-96.png`)
  - `frontend/src/components/AiCallPreferencesPanel.jsx` / `frontend/src/components/RingtonePreferencesSection.jsx`
- **Backend:**
  - `backend/services/presenceRegistry.js` & `backend/server.js` (disconnect grace, `online`/`away`/`in_call`/`reconnecting`/`offline`, peer presence lookup, auth `deviceId` usage)
  - `backend/services/callSessions.js` & `backend/services/callLifecycleRuntime.js` (push-reachable callee allowance when sockets suspended, callee wakeup grace)
  - `backend/services/webPushService.js` & `backend/services/aiMediaExecutor.js` (`cb_<callId>` 27-char `topic`, `emitTerminatedCallSession` `call_ended` push dispatch, permanent auth-error deactivation)
  - `backend/models/AiCallPreferences.js`, `backend/services/aiCallPreferences.js` (new-user AI default `true` without overwriting existing opt-outs, optional notification pref)

---

## 10. Required Verification Plan (Once Approved & Implemented)

### 10.1 Automated Tests (Backend & Frontend)
1. **Presence & Socket grace:** Socket disconnect starts grace timer -> reconnect cancels offline transition; full expiry emits `offline`; `visibilitychange` emits `away`/`online`; active call transitions to `in_call` & restores cleanly; multi-device aggregation keeps user reachable while 1+ device or active push sub exists.
2. **Offline push-reachable calling:** Callee with `presence: offline` and active `PushSubscription` allows `createCallInvitation` & AI call dispatch -> `sendIncomingCallPush` runs with `topic: "cb_<callId>"`; callee without socket OR active push still returns `USER_OFFLINE`.
3. **Android notification adapter & SW:** `notifyIncomingCall` uses `reg.showNotification` (mocking Chrome Android without `new Notification()` constructor support); failed constructor/display does not poison `shownCallIds`; `sw.js` prefers Call Studio window over `/voice-room` tab on notification click; AI `ringTimer` triggers `call_ended` push.
4. **Device/Push sequencing & auto-subscribe:** `syncExistingSubscription` and `enablePushNotifications` register `Device` (`platform: "android"`) *before* `POST /api/push/subscribe` (zero `403 DEVICE_NOT_REGISTERED`), check `applicationServerKey` mismatch on sync, and auto-subscribe when `permission === "granted"`.
5. **Default preferences & Windows regression:** New user gets AI calling enabled + in-app notifications enabled; existing `policyVersion: 2` / `aiCallsEnabled: false` opted-out users remain disabled; transient fetch/storage errors never overwrite saved choices; existing 19/19 Windows Web Push lifecycle tests continue passing (`65+` frontend tests & backend suite green).

### 10.2 Real-Device Matrix (Android Chrome & Windows Desktop Chrome)
Because headless desktop tests cannot simulate Android Doze, OEM notification channels, or real FCM wakeups, mobile fixes **must** be verified on a real Android phone running Chrome before declaring mobile push fixed:

1. **Windows Desktop Chrome regression:** Receive call in focused tab, unfocused tab, minimized browser, and closed tab (`PushSubscription` `platform: "windows"`); verify accept, decline, and caller-cancel dismiss notification cleanly.
2. **Android Chrome — First visit & defaults:** Sign up a fresh account -> confirm in-app alerts & AI calling default ON, permission explanation shows if ungranted, tap `"ENABLE BACKGROUND ALERTS"` -> grant -> confirm `Device` (`android`) and `PushSubscription` (`android`) persisted in MongoDB.
3. **Android Chrome — Permission already granted vs denied:** Revoke in Chrome Site Settings -> `"BLOCKED"`; re-allow in Site Settings and reload -> auto-subscribes without extra error.
4. **Android Chrome — Backgrounded (`Home` / another app):** Switch from CallBuddy to YouTube/Settings for 10s and 90s -> place both human call and AI call from Windows PC -> verify Android shows high-priority notification with clean PNG icon/badge, presence remains reachable (not falsely offline on app switch), tapping opens/answers cleanly.
5. **Android Chrome — Screen locked & Browser swiped away (closed):** Lock screen (`Doze` wait 2–5 min) -> trigger human + AI call -> verify FCM wakes lock screen & notification arrives; swipe Chrome from Recents -> trigger call -> tap notification -> verify CallBuddy reopens, restores auth, reconciles pending call cleanly, and connects audio.
6. **Android Chrome — Expiration & multi-device:** Expire/unsubscribe on Chrome -> verify backend removes `404`/`410` cleanly; test 1 account signed into Windows Chrome + Android Chrome simultaneously -> verify accept on Android dismisses Windows notification and vice versa.

---

## 11. Risk Assessment

| Change Area | Risk Level | Key Risk & Mitigation |
|---|---|---|
| **Presence grace & push-reachable calls** | **Medium-High** | Ghost ringing toward genuinely unreachable users (`PushSubscription` stale after uninstall/clear-data). Mitigate with strict push-health gating (exclude subs failing `404`/`410`/`401`/`403` or `failureCount >= 3`), bounded `15–25s` WS grace, and `topic` coalescing. |
| **Default AI calling opt-in change** | **Medium** | Accidental opt-in of existing users who never consented or opted out. Mitigate by preserving all existing `policyVersion <= 2` / `aiCallsEnabled: false` records unless explicitly updated, applying `aiCallsEnabled: true` strictly to new registrations created after rollout. |
| **Android `showNotification` & SW routing** | **Low-Medium** | Breaking desktop Windows Chrome notifications or introducing focus-stealing regressions. Mitigate by keeping desktop regression tests strict and using `reg.showNotification` (Chrome's standard across both Windows & Android) with `new Notification` fallback only where `showNotification` is absent. |

---

## 12. Implemented Remediation & Verification Status (Local Uncommitted)

All engineering Phases 1–6 (plus independent Gravitas code & security review fixes) have been implemented locally without deploying, pushing, or modifying production MongoDB/VAPID/`.env`:

1. **Android Notification & Web Push Hardening:** Added static PNG icons (`frontend/public/icon-192.png`, `icon-512.png`) and monochrome badge (`badge-96.png`); updated `notificationAdapter.js` to prefer `ServiceWorkerRegistration.showNotification` with Android `TypeError` SW fallback and async `closedCallIds` guard; hardened `sw.js` with `/` Call Studio routing, fail-closed origin & `isCallStudioWindowClient` checks, single-claim cold-start action handoff (cleared on `call_ended`), and `cb_<callId>` topic coalescing + repeated `401`/`403` deactivation (`webPushService.js`); added `aiMediaExecutor.js` `onIncomingCallTerminated` & `onCallSessionEnded`; aligned `Device.js` `DEVICE_PLATFORMS` (`web`, `windows`, `android`, `ios`, `macos`, `linux`, `unknown`, `test`).
2. **Startup Ordering & Auto-Sync Fixes:** Eliminated the Socket.IO `auth.deviceId` unregistered-device deadlock via `hasRegisteredDeviceLocally` (`callDiscoveryService.js`) + `connect_error` stale-marker recovery (`callStudioController.js`); added `403 DEVICE_NOT_REGISTERED` single retry in `pushSubscriptionManager.js`; added per-user `disablePushNotifications` opt-out persistence (`persistOptOut: false` on logout), `visibilitychange` 60s sync cooldown, VAPID parity check, and transient `429`/5xx state preservation.
3. **5-State Presence & Transient Reconnect Grace:** Implemented `online`, `away`, `in_call`, `reconnecting`, and `offline` in `presenceRegistry.js` with configurable `PRESENCE_DISCONNECT_GRACE_MS` (`20000ms`), `presence:activity` / `presence:query` Socket.IO handlers (`server.js`), live search presence querying + transient reconnect grace + stale `call:reconcile` cleanup (`callStudioController.js`), and `visibilitychange` / bfcache-safe `pagehide` (`App.jsx`).
4. **Push-Reachable Incoming Calling:** Enabled human and AI call invitations (`callSessions.js`, `aiMediaExecutor.js`, `callLifecycleRuntime.js`) to ring and wake via Web Push when a callee is `away`/`reconnecting` or holds an active, non-opted-out URL-validated `PushSubscription` (`isUserPushReachable`), suppressing premature 4s `callee_disconnected` aborts during push wakeup.
5. **Default Preferences:** Seeded `aiCallsEnabled: true`, `inAppNotificationsEnabled: true`, `policyVersion: 3`, `optInConfirmedAt: null` idempotently via `seedNewUserDefaultPreferences` at `POST /api/auth/register` while preserving all legacy `policyVersion: 2` / `aiCallsEnabled: false` records (`AiCallPreferences.js`, `aiCallPreferences.js`); enforced `inAppNotificationsEnabled === false` in backend push dispatch (`server.js`) and frontend call alerts (`callStudioController.js`, `AiCallPreferencesPanel.jsx`); made `saveRingtonePreferences` fail closed on transient storage read errors (`ringtonePreferences.js`).
6. **Ringtone Resume Hang Fix:** Added bounded `resumeTimeoutMs` (`150ms`) around `AudioContext.resume()` in `ringtoneSynth.js`, live `audioCtx.state === "running"` tracking in `isAudioUnlocked()`, closed-context recreation, and gesture-unlock throttling (`App.jsx`).

### Automated & Review Verification (Post-Final Edit)
- **Backend (`cd backend && node --test --test-concurrency=1 tests/*.test.js`):** Executed serially across all backend modules (covering `ai-call-preferences-api`, `identity`, `device-presence`, `ai-media-executor`, and `call-lifecycle-push-10`, including `Issue 1`–`Issue 5`, `FIX 1` `authFailureCount`, and `FINAL ABA CONCURRENCY CLOSURE` `authFailureVersion` tests). *(Default parallel `npm test` previously hit an unrelated Windows Chromium temp-dir `rmSync EPERM` cleanup flake in `ai-media-peer-poc.test.js` that passes cleanly serially.)*
- **Frontend (`cd frontend && npm test`):** Executed across all frontend modules (covering `callStudioController`, `pushNotificationLifecycle`, `aiCallsUi`, and `ringtoneLifecycle`, including `Issue 3`, `Issue 4`, and `FIX 2` `sw.js` `finally` port-close cleanup tests).
- **Frontend Lint & Production Build (`cd frontend && npm run lint && npm run build`):** `eslint .` and `vite build` run post-final edit.
- **Independent Gravitas Reviews:** Code Review and Security Review executed read-only against the complete final diff (no pending security re-verification remains; final verdict and exact counts are recorded in the final acceptance report).
- **Physical Real-Device Android Chrome Matrix:** **NOT TESTED** locally (no physical Android Chrome device attached in this environment; real FCM wakeups, Doze mode, lock-screen notifications, Android monochrome badge rendering, and OS WebSocket suspension remain unverified until tested on an actual Android device after deployment).

---

## 13. Final Cross-Device Reliability Remediation (Issues 1–5)

| Issue | Original Root Cause | Exact Remediation | Regression Tests Added | Verification Type |
|---|---|---|---|---|
| **1. Push Reachability Ignores Opt-Out** (`MEDIUM`) | `isCalleePushReachable` checked only `webPushService.hasActivePushSubscription()` while `inAppNotificationsEnabled === false` suppressed push later in `server.js`, causing offline opted-out callees to ring silently until `expiresAt`. | Added single shared `isIncomingPushEnabledForUser(userId)` + `isUserPushReachable(userId)` in `backend/services/webPushService.js` (`hasActivePushSubscription && inAppNotificationsEnabled !== false`); wired consistently across `callLifecycleRuntime`, `call:invite`, and `aiMediaExecutor` (reusing the offline push check inside `aiMediaExecutor.js` to avoid duplicate queries) and removed duplicate preference lookup from `server.js` `callNotificationHooks`. Valid subscriptions remain active (never deleted) and online sockets stay callable via `presenceRegistry`. | `backend/tests/call-lifecycle-push-10.test.js` (`Issue 1 Remediation`): offline+enabled, offline+disabled (`USER_OFFLINE` human & AI, push suppressed, sub retained), online socket+disabled, offline+no-sub, re-enable recovery, and single-query AI check. | Automated Node/unit & mocked stores |
| **2. Signup Preference Seeding Failure** (`LOW`) | `POST /api/auth/register` swallowed errors from `seedNewUserDefaultPreferences(user._id)` and still issued a JWT + `201`, silently leaving accounts on legacy `policyVersion: 2` (`false`) defaults on standalone or transient DB failures. | Ordered `POST /api/auth/register` to run `seedNewUserDefaultPreferences(user._id)` and verify `seedResult?.ok` before issuing any JWT, and added compensating rollback `rollbackPartialRegistration(userId)` deleting partial `User`, `Session`, and unconfirmed `AiCallPreferences` before returning `500` so retries succeed with clean `policyVersion: 3` defaults without replica-set transaction assumptions. | `backend/tests/ai-call-preferences-api.test.js` (`Issue 2 Remediation`): failed seeding rolls back (`500`, no JWT, no orphan user), retry succeeds `201` with `policyVersion: 3`, duplicate returns `409` preserving opt-outs, and `User.create` failure leaves no orphans. Updated mocked DB unit tests in `backend/tests/identity.test.js` to stub `AiCallPreferences.findOneAndUpdate`. | Integration against local/configured MongoDB + stubbed failure tests |
| **3. Hidden-Tab Reconnect Activity** (`LOW`) | Socket reconnect while hidden defaulted server presence to `"active"` until a subsequent `visibilitychange`, and `presence:register` could overwrite `"away"` back to `"active"`; `socket.data.presenceActivity` was also mutated before `setSocketActivity` succeeded. | `App.jsx` sets `socket.auth.activity` from `document.visibilityState`; `callStudioController.js` reads current visibility (`getDocumentVisibility`/`doc.visibilityState`), updates `socket.auth.activity`, sends `{ deviceId, activity }` on `presence:register`, syncs `presence:activity` on hidden or reconnect `connect`, and reconciles mid-flight visibility flips on ack. `presenceRegistry.js` supports optional explicit `activity` while preserving `prevStatus` across rebinds; `backend/server.js` reads handshake/register activity and only sets `socket.data.presenceActivity` after `setSocketActivity` succeeds. | `backend/tests/device-presence.test.js` (`Issue 3 Remediation`) & `frontend/tests/callStudioController.test.js` (`Issue 3 Remediation`): hidden handshake/reconnect stays `away` (zero `online` flash), visible/hidden transitions, rapid toggles mid-register, `in_call` preservation, stale socket isolation, and destroyed cleanup. | Automated backend + frontend controller mocks |
| **4. Cold-Start Ringtone Fallback Timing** (`LOW`) | Blind `120ms` focus timeout in `App.jsx` could start a ringtone via early `call:incoming` or timeout before a delayed cold-start Service Worker `accept`/`reject` reply arrived (`>120ms`), and `sw.js` ignored claim requests with no stored override. | Upgraded `sw.js` `message` handler with strict fail-closed `!event.source || !isCallStudioWindowClient(event.source)`, origin check, `requestId` validation, explicit `MessageChannel` `ports[0]` reply, and guaranteed `replyPort?.close?.()` inside `finally`; added bounded `claimColdStartNotificationAction()` with `AbortSignal`, timer, listener, and `MessagePort` cleanup in `notificationAdapter.js`, and added `beginColdStartResolution` / `resolveColdStartAction` gating in `callStudioController.js` + `App.jsx`. | `frontend/tests/pushNotificationLifecycle.test.js` (`Issue 4 Remediation`): `sw.js` `MessageChannel` replies (`reject`, unclaimed `focus`, thrown `postMessage`/`close` `finally` cleanup), immediate/delayed (`140ms > 120ms`) accept & reject with zero ringtone flash, timeout fallback, unavailable worker, ended call while pending, and unaffected subsequent calls. | Automated `node:vm` SW harness & mocked browser APIs |
| **5. Concurrent Push 401/403 Failure-Count Race, Shared Counter & ABA Closure** (`LOW`) | `dispatchPayloadToUser` previously used a two-step `.lean()` read/increment, shared `failureCount` across transient (`429`/`5xx`) and permanent auth (`401`/`403`) failures, and lacked a monotonic version guard against ABA stale-success resets or `userId` takeover guards. | Added `authFailureCount` and monotonic `authFailureVersion` (`default: 0`) on `PushSubscription`; replaced two-step deactivation with one atomic MongoDB aggregation-pipeline `findOneAndUpdate({ _id, userId, active: true }, [{ $set: ... }], { updatePipeline: true })` incrementing `authFailureCount` + `authFailureVersion` strictly on `401`/`403` and setting `active: false` at `>= 3`; `successResetFilter` requires `userId`, `active: true`, and `authFailureVersion === captured` without ever resetting `authFailureVersion` (`deleteOne` also scopes `userId`); legacy docs missing `authFailureCount` preserve prior `401`/`403` threshold counts via `getEffectiveAuthFailureCount()` in JS and `effectiveAuthBaseExpr` in the MongoDB pipeline; diagnostics exposes both `authFailureCount` and `authFailureVersion`. | `backend/tests/call-lifecycle-push-10.test.js` (`Issue 5`, `FIX 1`, `Tasks 1–3`, & `FINAL ABA CONCURRENCY CLOSURE`): exact ABA stale-success guard, 2 successes racing with `403`, concurrent `401`/`403`, legacy blocked doc threshold preservation on `401` and `429`, cross-user endpoint takeover protection, `diagnostics.authFailureCount` & `authFailureVersion`, plus conditional local-only (`localhost`/`127.0.0.1`) MongoDB pipeline test against isolated DB `callbuddy_push_pipeline_test`. | Automated mocked + conditional isolated local MongoDB (`callbuddy_push_pipeline_test`) pipeline tests |

### Known Remaining Limitations (Unchanged Environment Boundaries)
- **Physical Android Hardware Verification:** Live FCM background wakeup under Android Doze, lock-screen heads-up display, monochrome `badge-96.png` OEM rendering, Notification Channel sound/importance, and OS WebSocket suspension have **not** been tested on physical Android hardware (mocked/headless desktop tests only).
- **Multi-Tab/Multi-Instance Edge Notes:** As previously noted, coarse presence states (`away`, `reconnecting`) are visible to authenticated peers without PII/device details, and real client WS disconnect > `8s` vs server grace `20s` remains bounded by active-call lease renewal.
