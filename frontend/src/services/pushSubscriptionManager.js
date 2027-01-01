import { getOrCreateWebDeviceId } from "./callStudioHelpers.js";

export function urlBase64ToUint8Array(base64String) {
  const padded = String(base64String || "").trim();
  const padding = "=".repeat((4 - (padded.length % 4)) % 4);
  const normalized = (padded + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = globalThis.atob(normalized);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export function detectDevicePlatform(nav = typeof navigator !== "undefined" ? navigator : null) {
  const hintPlatform = String(nav?.userAgentData?.platform || "").trim().toLowerCase();
  if (hintPlatform) {
    if (hintPlatform.includes("android")) return "android";
    if (hintPlatform.includes("ios") || hintPlatform.includes("iphone") || hintPlatform.includes("ipad")) {
      return "ios";
    }
    if (hintPlatform.includes("win")) return "windows";
    if (hintPlatform.includes("mac")) return "macos";
    if (hintPlatform.includes("linux") || hintPlatform.includes("chrome os") || hintPlatform.includes("chromeos")) {
      return "linux";
    }
  }

  const ua = String(nav?.userAgent || "").toLowerCase();
  if (ua.includes("android")) return "android";
  const maxTouchPoints = Number(nav?.maxTouchPoints || 0);
  if (ua.includes("iphone") || ua.includes("ipad") || ua.includes("ipod") || (ua.includes("macintosh") && maxTouchPoints > 1)) {
    return "ios";
  }
  if (ua.includes("windows")) return "windows";
  if (ua.includes("macintosh") || ua.includes("mac os x")) return "macos";
  if (ua.includes("linux") || ua.includes("cros")) return "linux";
  if (!ua && !hintPlatform) return "unknown";
  return "web";
}

function createPushError(code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  if (extra.stage) error.stage = extra.stage;
  if (extra.causeName) error.causeName = extra.causeName;
  return error;
}

function sanitizeDiagnosticText(raw) {
  const str = String(raw || "")
    .replace(/https?:\/\/[^\s]+/gi, "[url-redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)?/g, "[jwt-redacted]")
    .trim();
  return str.slice(0, 160);
}

function toUint8ArrayView(value) {
  if (!value) return null;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

function compareApplicationServerKeys(existingKeyRaw, expectedBytes) {
  const existingBytes = toUint8ArrayView(existingKeyRaw);
  if (!existingBytes || existingBytes.length === 0) return null;
  if (!expectedBytes || existingBytes.length !== expectedBytes.length) return false;
  for (let i = 0; i < existingBytes.length; i += 1) {
    if (existingBytes[i] !== expectedBytes[i]) return false;
  }
  return true;
}

async function awaitWithTimeout(promise, timeoutMs, timeoutCode, timeoutMessage, stage) {
  const boundedMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 8000;
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(createPushError(timeoutCode, timeoutMessage, { stage }));
        }, boundedMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function waitForWorkerActivated(worker, timeoutMs) {
  if (!worker) return false;
  if (worker.state === "activated") return true;
  if (worker.state === "redundant") return false;
  if (typeof worker.addEventListener !== "function") {
    return worker.state !== "installing" && worker.state !== "activating";
  }

  const boundedMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 8000;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      if (typeof worker.removeEventListener === "function") {
        worker.removeEventListener("statechange", onStateChange);
      }
    };
    const onStateChange = () => {
      if (settled) return;
      if (worker.state === "activated") {
        settled = true;
        cleanup();
        resolve(true);
      } else if (worker.state === "redundant") {
        settled = true;
        cleanup();
        resolve(false);
      }
    };
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        createPushError(
          "SW_READY_TIMEOUT",
          "Service Worker activation timed out.",
          { stage: "sw_activation" }
        )
      );
    }, boundedMs);
    worker.addEventListener("statechange", onStateChange);
    onStateChange();
  });
}

function parseHttpUrl(raw, base) {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return base ? new URL(raw, base) : new URL(raw);
  } catch {
    return null;
  }
}

function validateServiceWorkerRegistration(reg, { win, swPath, requireStrict }) {
  if (!reg || !reg.pushManager) {
    throw createPushError("SW_UNAVAILABLE", "Service Worker registration unavailable.", {
      stage: "sw_registration",
    });
  }
  if (!requireStrict) return;

  if (!reg.active) {
    throw createPushError("SW_INACTIVE", "No active Service Worker is controlling this scope.", {
      stage: "sw_activation",
    });
  }
  if (reg.active.state !== "activated") {
    throw createPushError(
      "SW_INACTIVE",
      `Service Worker is in '${reg.active.state || "unknown"}' state instead of 'activated'.`,
      { stage: "sw_activation" }
    );
  }

  const rawOrigin = win?.location?.origin;
  if (rawOrigin) {
    const parsedOriginUrl = parseHttpUrl(rawOrigin);
    if (!parsedOriginUrl) {
      throw createPushError("SW_SCOPE_MISMATCH", "Invalid application origin for Service Worker.", {
        stage: "sw_validation",
      });
    }
    const expectedOrigin = parsedOriginUrl.origin;
    const expectedScriptUrl = parseHttpUrl(swPath || "/sw.js", expectedOrigin);
    if (!expectedScriptUrl) {
      throw createPushError("SW_SCRIPT_MISMATCH", "Invalid Service Worker path.", {
        stage: "sw_validation",
      });
    }

    const parsedScope = parseHttpUrl(reg.scope);
    if (!parsedScope || parsedScope.origin !== expectedOrigin || parsedScope.pathname !== "/") {
      throw createPushError("SW_SCOPE_MISMATCH", "Service Worker scope mismatch.", {
        stage: "sw_validation",
      });
    }

    const parsedScript = parseHttpUrl(reg.active.scriptURL);
    if (
      !parsedScript ||
      parsedScript.origin !== expectedOrigin ||
      parsedScript.pathname !== expectedScriptUrl.pathname
    ) {
      throw createPushError("SW_SCRIPT_MISMATCH", "Active Service Worker scriptURL mismatch.", {
        stage: "sw_validation",
      });
    }
  }
}

export function formatPushEnableError(err) {
  const code = String(err?.code || "");
  const name = String(err?.name || "");
  const msg = String(err?.message || "");
  const lower = msg.toLowerCase();

  if (code === "SW_READY_TIMEOUT") {
    return "Background notification worker timed out while activating. Reload the page once and click Enable Background Alerts again.";
  }
  if (code === "SW_SCOPE_MISMATCH" || code === "SW_SCRIPT_MISMATCH") {
    return "Service Worker scope or script mismatch for this origin. Reload the page or clear site data for this site and try again.";
  }
  if (code === "SW_INACTIVE" || code === "SW_UNAVAILABLE" || code === "SW_REGISTER_FAILED") {
    return "Background Service Worker did not finish activating. Reload the page once and try Enable Background Alerts again.";
  }
  if (name === "NotAllowedError" || lower.includes("permission denied")) {
    return "Chrome notification permission is blocked for this site. Click the site settings icon in the address bar, set Notifications to Allow, and try again.";
  }
  if (lower.includes("no active service worker")) {
    return "Service Worker is still activating. Wait a moment or reload once, then click Enable Background Alerts again.";
  }
  if (name === "InvalidStateError" || lower.includes("different applicationserverkey")) {
    return "This browser has a conflicting push key registration. Reset notification permission in Chrome site settings for this site and try again.";
  }
  if (
    name === "AbortError" ||
    lower.includes("push service error") ||
    lower.includes("registration failed")
  ) {
    return "Chrome could not connect to the push service (FCM) to register this device. Check VPN, firewall, ad-blockers, or Chrome site/network settings blocking Google push messaging (fcm.googleapis.com / mtalk.google.com), and test outside Incognito. In-app banners and ringtones still work while CallBuddy is open.";
  }
  return sanitizeDiagnosticText(msg) || "Could not enable Web Push notifications.";
}

export function createPushSubscriptionManager({
  apiBaseUrl = "",
  getAuthToken,
  getCurrentUser,
  ensureDeviceRegistered = null,
  storage = typeof window !== "undefined" ? window.localStorage : null,
  nav = typeof navigator !== "undefined" ? navigator : null,
  win = typeof window !== "undefined" ? window : null,
  fetchFn = (...args) => globalThis.fetch(...args),
  swPath = "/sw.js",
  swReadyTimeoutMs = 8000,
  requireActivatedWorker = true,
  logger = typeof console !== "undefined" ? console : null,
} = {}) {
  const secureOk = win?.isSecureContext !== false;
  let state = {
    swRegistered: false,
    pushSupported: Boolean(nav && "serviceWorker" in nav && win && "PushManager" in win && secureOk),
    vapidConfigured: null,
    vapidReason: null,
    backendOutdated: false,
    subscribed: false,
    deviceSubscribed: false,
    activeSubscriptionCount: 0,
    deliveryOperational: false,
    lastFailureCode: null,
    diagnosticStatus: "idle",
    diagnosticsLoaded: false,
    testStatus: "",
    busy: false,
    error: "",
  };
  const listeners = new Set();
  let registrationPromise = null;
  let enableInFlightPromise = null;
  let syncInFlightPromise = null;
  let lastSyncedAtMs = 0;
  let diagnosticsEpoch = 0;

  function getPushOptOutKey(uid) {
    if (!uid) return null;
    return `callbuddy_push_optout_${String(uid).trim()}`;
  }

  function isUserOptedOut(uid) {
    const key = getPushOptOutKey(uid);
    if (!key || typeof storage?.getItem !== "function") return false;
    try {
      return storage.getItem(key) === "1";
    } catch {
      return false;
    }
  }

  function setUserOptedOut(uid, optedOut) {
    const key = getPushOptOutKey(uid);
    if (!key) return;
    try {
      if (optedOut) {
        storage?.setItem?.(key, "1");
      } else {
        storage?.removeItem?.(key);
      }
    } catch {
      // Ignore storage errors safely
    }
  }

  function emitState() {
    const snap = { ...state };
    for (const listener of listeners) {
      try {
        listener(snap);
      } catch {
        // Ignore subscriber error
      }
    }
  }

  function updateState(patch) {
    state = { ...state, ...patch };
    emitState();
  }

  function subscribeState(listener) {
    if (typeof listener !== "function") return () => {};
    listeners.add(listener);
    listener({ ...state });
    return () => {
      listeners.delete(listener);
    };
  }

  function logSanitizedFailure(stage, err) {
    if (typeof logger?.warn !== "function") return;
    logger.warn("[CallBuddy Push]", {
      stage: err?.stage || stage,
      code: err?.code || null,
      name: err?.causeName || err?.name || "Error",
      message: sanitizeDiagnosticText(err?.message),
    });
  }

  function clearRegistrationIfMatches(targetPromise) {
    if (!targetPromise || registrationPromise === targetPromise) {
      registrationPromise = null;
    }
  }

  async function resolveReadyServiceWorkerRegistration() {
    if (!nav || !("serviceWorker" in nav) || typeof nav.serviceWorker?.register !== "function") {
      throw createPushError("SW_UNAVAILABLE", "Service Worker API unavailable.", {
        stage: "sw_registration",
      });
    }

    if (registrationPromise) {
      const existing = await registrationPromise;
      const hasCachedLifecycleSurface = Boolean(
        nav.serviceWorker.ready ||
          (existing && ("active" in existing || "installing" in existing || "waiting" in existing)) ||
          win?.location?.origin
      );
      const cachedStrict = Boolean(requireActivatedWorker && hasCachedLifecycleSurface);
      if (!cachedStrict || (existing?.active && existing.active.state === "activated")) {
        return existing;
      }
      registrationPromise = null;
    }

    const totalBudgetMs =
      Number.isFinite(Number(swReadyTimeoutMs)) && Number(swReadyTimeoutMs) > 0
        ? Number(swReadyTimeoutMs)
        : 8000;
    const startedAt = Date.now();
    const pending = (async () => {
      let reg;
      try {
        reg = await awaitWithTimeout(
          nav.serviceWorker.register(swPath, { scope: "/" }),
          totalBudgetMs,
          "SW_READY_TIMEOUT",
          "Timed out waiting for Service Worker registration.",
          "sw_registration"
        );
      } catch (err) {
        if (err?.code === "SW_READY_TIMEOUT") throw err;
        throw createPushError(
          "SW_REGISTER_FAILED",
          err?.message || "Service Worker registration failed.",
          { stage: "sw_registration", causeName: err?.name }
        );
      }

      if (!reg) {
        throw createPushError("SW_UNAVAILABLE", "Service Worker registration unavailable.", {
          stage: "sw_registration",
        });
      }

      const hasLifecycleSurface = Boolean(
        nav.serviceWorker.ready ||
          "active" in reg ||
          "installing" in reg ||
          "waiting" in reg ||
          win?.location?.origin
      );

      let activeReg = reg;
      if (nav.serviceWorker.ready && typeof nav.serviceWorker.ready.then === "function") {
        const readyBudgetMs = Math.max(1, totalBudgetMs - (Date.now() - startedAt));
        activeReg = await awaitWithTimeout(
          nav.serviceWorker.ready,
          readyBudgetMs,
          "SW_READY_TIMEOUT",
          "Timed out waiting for navigator.serviceWorker.ready.",
          "sw_ready"
        );
      }

      if (activeReg?.active && activeReg.active.state && activeReg.active.state !== "activated") {
        const activateBudgetMs = Math.max(1, totalBudgetMs - (Date.now() - startedAt));
        const becameActivated = await waitForWorkerActivated(activeReg.active, activateBudgetMs);
        if (!becameActivated) {
          throw createPushError("SW_INACTIVE", "Service Worker became redundant before activation.", {
            stage: "sw_activation",
          });
        }
      }

      const strictRequired = Boolean(requireActivatedWorker && hasLifecycleSurface);
      validateServiceWorkerRegistration(activeReg, {
        win,
        swPath,
        requireStrict: strictRequired,
      });

      updateState({ swRegistered: true });
      if (typeof activeReg.update === "function") {
        void activeReg.update().catch(() => {});
      }
      return activeReg;
    })();

    registrationPromise = pending;
    try {
      return await pending;
    } catch (err) {
      clearRegistrationIfMatches(pending);
      updateState({ swRegistered: false });
      throw err;
    }
  }

  async function ensureServiceWorkerRegistration() {
    try {
      return await resolveReadyServiceWorkerRegistration();
    } catch {
      return null;
    }
  }

  async function postPushSubscriptionWithDeviceOrder({ token, deviceId, subscription }) {
    if (typeof ensureDeviceRegistered === "function") {
      try {
        await ensureDeviceRegistered();
      } catch {
        // Proceed cleanly; server validates device ownership and returns explicit code
      }
    }

    const doPost = () =>
      fetchFn(`${apiBaseUrl}/api/push/subscribe`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          deviceId,
          platform: detectDevicePlatform(nav),
          subscription: subscription.toJSON(),
        }),
      });

    let res = await doPost();
    let body = await res.json().catch(() => ({}));
    if (res.status === 403 && body?.code === "DEVICE_NOT_REGISTERED" && typeof ensureDeviceRegistered === "function") {
      try {
        const regResult = await ensureDeviceRegistered();
        if (regResult) {
          res = await doPost();
          body = await res.json().catch(() => ({}));
        }
      } catch {
        // Keep initial 403 response cleanly
      }
    }
    return { res, body };
  }

  async function syncExistingSubscription() {
    if (syncInFlightPromise) {
      return syncInFlightPromise;
    }
    const run = (async () => {
    const token = getAuthToken?.();
    const userId = getCurrentUser?.()?.id;
    if (!token || !userId || !state.pushSupported) {
      updateState({ diagnosticStatus: state.pushSupported ? "idle" : "sw_unavailable" });
      return { ok: false, reason: "unsupported" };
    }
    if (isUserOptedOut(userId)) {
      updateState({
        subscribed: false,
        deviceSubscribed: false,
        deliveryOperational: false,
        diagnosticStatus: "idle",
      });
      return { ok: true, subscribed: false, optedOut: true };
    }
    if (enableInFlightPromise) {
      await enableInFlightPromise.catch(() => {});
    }

    let reg;
    try {
      reg = await resolveReadyServiceWorkerRegistration();
    } catch {
      updateState({ diagnosticStatus: "sw_unavailable" });
      return { ok: false, reason: "no_sw" };
    }
    if (!reg?.pushManager) {
      updateState({ diagnosticStatus: "sw_unavailable" });
      return { ok: false, reason: "no_sw" };
    }

    try {
      let activeSub = await reg.pushManager.getSubscription();
      if (!activeSub) {
        updateState({
          subscribed: false,
          deviceSubscribed: false,
          deliveryOperational: false,
          diagnosticStatus: "subscription_unavailable",
        });
        return { ok: true, subscribed: false };
      }

      // Non-destructively check VAPID key parity when the browser exposes options.applicationServerKey;
      // never unsubscribe on temporary backend/network errors.
      if (activeSub.options?.applicationServerKey) {
        try {
          const keyRes = await fetchFn(`${apiBaseUrl}/api/push/vapid-public-key`, {
            method: "GET",
            headers: { Authorization: `Bearer ${token}` },
          });
          if (keyRes.ok) {
            const keyData = await keyRes.json().catch(() => ({}));
            if (keyData?.configured && keyData?.publicKey) {
              const matches = compareApplicationServerKeys(
                activeSub.options.applicationServerKey,
                urlBase64ToUint8Array(keyData.publicKey)
              );
              if (matches === false) {
                activeSub = await subscribeWithKeyVerification(reg, keyData.publicKey);
              }
            }
          }
        } catch {
          // Temporary failure checking key: keep valid browser subscription intact
        }
      }

      const deviceId = getOrCreateWebDeviceId(userId, storage);
      if (!deviceId) return { ok: false, reason: "no_device_id" };

      const { res, body: errBody } = await postPushSubscriptionWithDeviceOrder({
        token,
        deviceId,
        subscription: activeSub,
      });
      if (res.status === 404) {
        diagnosticsEpoch += 1;
        updateState({
          backendOutdated: true,
          vapidConfigured: null,
          subscribed: false,
          deviceSubscribed: false,
          deliveryOperational: false,
          diagnosticStatus: "backend_unavailable",
          error:
            "This backend server does not support background Web Push yet (missing /api/push routes).",
        });
        return { ok: false, backendOutdated: true, reason: "backend_outdated" };
      }
      if (res.status === 429 || res.status >= 500) {
        // Transient rate limit / outage must not flip a confirmed subscription into broken UI state
        return { ok: false, reason: "transient_error", transient: true };
      }
      if (!res.ok) {
        diagnosticsEpoch += 1;
        updateState({
          subscribed: false,
          deviceSubscribed: false,
          deliveryOperational: false,
          diagnosticStatus: "backend_failed",
          error: errBody?.error || state.error || "",
        });
        return { ok: false, reason: "server_rejected" };
      }
      lastSyncedAtMs = Date.now();
      updateState({
        backendOutdated: false,
        subscribed: true,
        deviceSubscribed: true,
        diagnosticStatus: "active",
      });
      await fetchPushDiagnostics();
      return { ok: true, subscribed: true };
    } catch {
      return { ok: false, reason: "sync_failed", transient: true };
    }
    })();
    syncInFlightPromise = run;
    try {
      return await run;
    } finally {
      if (syncInFlightPromise === run) {
        syncInFlightPromise = null;
      }
    }
  }

  async function syncAndEnsureSubscription({ force = false, syncCooldownMs = 60_000 } = {}) {
    const userId = getCurrentUser?.()?.id;
    const permission = win?.Notification?.permission;
    if (permission === "denied") {
      updateState({
        subscribed: false,
        deviceSubscribed: false,
        deliveryOperational: false,
        diagnosticStatus: "permission_denied",
      });
      return { ok: false, subscribed: false, reason: "permission_denied" };
    }
    if (
      !force &&
      state.subscribed &&
      state.deviceSubscribed &&
      lastSyncedAtMs > 0 &&
      Date.now() - lastSyncedAtMs < syncCooldownMs
    ) {
      return { ok: true, subscribed: true, cached: true };
    }
    const syncRes = await syncExistingSubscription();
    if (syncRes.ok && !syncRes.subscribed) {
      if (state.backendOutdated || state.vapidConfigured === false) {
        return syncRes;
      }
      if (permission === "granted" && !isUserOptedOut(userId)) {
        return enablePushNotifications();
      }
    }
    return syncRes;
  }

  async function fetchPushDiagnostics() {
    const token = getAuthToken?.();
    const userId = getCurrentUser?.()?.id;
    if (!token || !userId) {
      return { ok: false, reason: "unauthenticated" };
    }
    const reqEpoch = ++diagnosticsEpoch;
    const deviceId = getOrCreateWebDeviceId(userId, storage);
    const qs = deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : "";
    try {
      const res = await fetchFn(`${apiBaseUrl}/api/push/status${qs}`, {
        method: "GET",
        cache: "no-store",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (reqEpoch !== diagnosticsEpoch) {
        return { ok: false, reason: "stale" };
      }
      if (res.status === 404) {
        updateState({
          backendOutdated: true,
          vapidConfigured: null,
          diagnosticsLoaded: true,
          error:
            "This backend server does not support background Web Push yet (missing /api/push routes).",
        });
        return { ok: false, backendOutdated: true, status: 404 };
      }
      const data = await res.json().catch(() => ({}));
      if (reqEpoch !== diagnosticsEpoch) {
        return { ok: false, reason: "stale" };
      }
      if (!res.ok) {
        return { ok: false, status: res.status, error: data?.error || "Failed to load push status." };
      }
      const diag =
        data?.diagnostics && typeof data.diagnostics === "object"
          ? data.diagnostics
          : data || {};
      const vapidConfigured = Boolean(diag.vapidConfigured);
      const failureCode =
        diag.lastFailureCode !== null && diag.lastFailureCode !== undefined && Number.isFinite(Number(diag.lastFailureCode))
          ? Number(diag.lastFailureCode)
          : null;
      updateState({
        backendOutdated: false,
        vapidConfigured,
        vapidReason: diag.vapidReason || null,
        activeSubscriptionCount: Number(diag.activeSubscriptionCount || 0),
        deviceSubscribed: Boolean(diag.deviceSubscribed),
        deliveryOperational: Boolean(diag.deliveryOperational),
        lastFailureCode: failureCode,
        diagnosticStatus: failureCode
          ? "delivery_failed"
          : diag.deliveryOperational || diag.deviceSubscribed
          ? "active"
          : state.diagnosticStatus,
        diagnosticsLoaded: true,
        error: !vapidConfigured
          ? "Web Push requires VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, and VAPID_SUBJECT on the backend server."
          : failureCode
          ? `Last push delivery attempt returned HTTP ${failureCode}.`
          : "",
      });
      return { ok: true, diagnostics: diag };
    } catch {
      return { ok: false, reason: "network_error" };
    }
  }

  async function subscribeWithKeyVerification(reg, publicKey) {
    const expectedKeyBytes = urlBase64ToUint8Array(publicKey);
    const existingSub = await reg.pushManager.getSubscription();
    if (existingSub) {
      const keyMatches = compareApplicationServerKeys(
        existingSub.options?.applicationServerKey,
        expectedKeyBytes
      );
      if (keyMatches !== false) {
        return existingSub;
      }
      if (typeof existingSub.unsubscribe === "function") {
        await existingSub.unsubscribe().catch(() => {});
      }
    }

    try {
      return await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: expectedKeyBytes,
      });
    } catch (err) {
      const msgLower = String(err?.message || "").toLowerCase();
      if (err?.name === "InvalidStateError" || msgLower.includes("different applicationserverkey")) {
        const staleSub = await reg.pushManager.getSubscription().catch(() => null);
        if (staleSub) {
          const staleKeyMatches = compareApplicationServerKeys(
            staleSub.options?.applicationServerKey,
            expectedKeyBytes
          );
          if (
            (staleKeyMatches === false ||
              (staleKeyMatches === null && msgLower.includes("different applicationserverkey"))) &&
            typeof staleSub.unsubscribe === "function"
          ) {
            await staleSub.unsubscribe().catch(() => {});
            return await reg.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey: expectedKeyBytes,
            });
          }
        }
      }
      throw err;
    }
  }

  async function runEnablePushNotifications() {
    const token = getAuthToken?.();
    const userId = getCurrentUser?.()?.id;
    if (!token || !userId) {
      diagnosticsEpoch += 1;
      updateState({
        subscribed: false,
        deviceSubscribed: false,
        deliveryOperational: false,
      });
      return { ok: false, error: "Authentication required." };
    }
    if (!state.pushSupported) {
      diagnosticsEpoch += 1;
      const msg = "Web Push notifications are not supported in this browser.";
      updateState({
        subscribed: false,
        deviceSubscribed: false,
        deliveryOperational: false,
        error: msg,
      });
      return { ok: false, error: "Web Push is unsupported." };
    }

    updateState({ busy: true, error: "", testStatus: "" });
    try {
      const keyRes = await fetchFn(`${apiBaseUrl}/api/push/vapid-public-key`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (keyRes.status === 404) {
        diagnosticsEpoch += 1;
        const msg =
          "Backend server needs to be updated before background push notifications can be enabled (push API unavailable).";
        updateState({
          busy: false,
          backendOutdated: true,
          vapidConfigured: null,
          subscribed: false,
          deviceSubscribed: false,
          deliveryOperational: false,
          error: msg,
        });
        return { ok: false, backendOutdated: true, error: msg };
      }
      const keyData = await keyRes.json().catch(() => ({}));
      if (!keyRes.ok) {
        diagnosticsEpoch += 1;
        const msg = keyData?.error || `Server error (${keyRes.status}) checking push configuration.`;
        updateState({
          busy: false,
          subscribed: false,
          deviceSubscribed: false,
          deliveryOperational: false,
          error: msg,
        });
        return { ok: false, error: msg };
      }
      if (!keyData?.configured || !keyData?.publicKey) {
        diagnosticsEpoch += 1;
        const msg =
          "Web Push is disabled on the backend server because VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY are not configured yet (in-app alerts only).";
        updateState({
          busy: false,
          backendOutdated: false,
          vapidConfigured: false,
          subscribed: false,
          deviceSubscribed: false,
          deliveryOperational: false,
          error: msg,
        });
        return { ok: false, error: "VAPID not configured on server." };
      }

      updateState({ vapidConfigured: true });
      const reg = await resolveReadyServiceWorkerRegistration();
      const sub = await subscribeWithKeyVerification(reg, keyData.publicKey);

      const deviceId = getOrCreateWebDeviceId(userId, storage);
      const { res: saveRes, body: saveBody } = await postPushSubscriptionWithDeviceOrder({
        token,
        deviceId,
        subscription: sub,
      });
      if (!saveRes.ok) {
        diagnosticsEpoch += 1;
        const errMsg = saveBody?.error || "Could not save push subscription.";
        updateState({
          busy: false,
          subscribed: false,
          deviceSubscribed: false,
          deliveryOperational: false,
          diagnosticStatus: "backend_failed",
          error: errMsg,
        });
        return { ok: false, error: errMsg };
      }

      lastSyncedAtMs = Date.now();
      updateState({
        busy: false,
        backendOutdated: false,
        vapidConfigured: true,
        subscribed: true,
        deviceSubscribed: true,
        diagnosticStatus: "active",
        error: "",
      });
      void fetchPushDiagnostics();
      return { ok: true, subscription: saveBody.subscription };
    } catch (err) {
      diagnosticsEpoch += 1;
      const errMsgLower = String(err?.message || "").toLowerCase();
      if (err?.code === "SW_INACTIVE" || errMsgLower.includes("no active service worker")) {
        registrationPromise = null;
      }
      logSanitizedFailure("enable_push", err);
      const errMsg = formatPushEnableError(err);
      const nextDiagStatus =
        err?.name === "NotAllowedError" || errMsgLower.includes("permission denied")
          ? "permission_denied"
          : String(err?.code || "").startsWith("SW_")
          ? "sw_unavailable"
          : "subscription_unavailable";
      updateState({
        busy: false,
        subscribed: false,
        deviceSubscribed: false,
        deliveryOperational: false,
        diagnosticStatus: nextDiagStatus,
        error: errMsg,
      });
      return { ok: false, error: errMsg, code: err?.code || err?.name || "PUSH_ENABLE_FAILED" };
    }
  }

  async function enablePushNotifications() {
    const uid = getCurrentUser?.()?.id;
    if (uid) {
      setUserOptedOut(uid, false);
    }
    if (enableInFlightPromise) {
      return enableInFlightPromise;
    }
    let settleInFlight;
    const gatePromise = new Promise((resolve) => {
      settleInFlight = resolve;
    });
    enableInFlightPromise = gatePromise;
    try {
      const result = await runEnablePushNotifications();
      settleInFlight(result);
      return result;
    } catch (err) {
      const fallback = { ok: false, error: formatPushEnableError(err) };
      settleInFlight(fallback);
      throw err;
    } finally {
      if (enableInFlightPromise === gatePromise) {
        enableInFlightPromise = null;
      }
    }
  }

  async function sendTestPush() {
    const token = getAuthToken?.();
    const userId = getCurrentUser?.()?.id;
    if (!token || !userId) {
      return { ok: false, error: "Authentication required." };
    }
    updateState({ busy: true, error: "", testStatus: "" });
    try {
      const deviceId = getOrCreateWebDeviceId(userId, storage);
      const res = await fetchFn(`${apiBaseUrl}/api/push/test`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(deviceId ? { deviceId } : {}),
      });
      if (res.status === 404) {
        const msg = "Test push endpoint is unavailable on this backend version.";
        updateState({ busy: false, backendOutdated: true, error: msg });
        return { ok: false, error: msg };
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        const msg =
          data?.error ||
          (data?.configured === false
            ? "Web Push VAPID credentials are not configured on the backend."
            : data?.attempted === 0
            ? "No active push subscription is registered for this device yet."
            : "Test push delivery did not succeed.");
        updateState({ busy: false, error: msg, testStatus: "" });
        return { ok: false, error: msg, data };
      }
      updateState({
        busy: false,
        error: "",
        deliveryOperational: true,
        testStatus: `Test notification dispatched to ${data.sent || 1} device subscription.`,
      });
      return { ok: true, data };
    } catch (err) {
      const msg = err?.message || "Failed to send test push notification.";
      updateState({ busy: false, error: msg, testStatus: "" });
      return { ok: false, error: msg };
    }
  }

  async function disablePushNotifications({ unsubscribeBrowser = true, persistOptOut = true } = {}) {
    const token = getAuthToken?.();
    const userId = getCurrentUser?.()?.id;
    if (userId && persistOptOut) {
      setUserOptedOut(userId, true);
    }
    lastSyncedAtMs = 0;
    updateState({ busy: true, error: "" });

    let endpoint = "";
    try {
      const reg = await ensureServiceWorkerRegistration();
      const sub = await reg?.pushManager?.getSubscription?.();
      if (sub) {
        endpoint = sub.endpoint || "";
        if (unsubscribeBrowser && typeof sub.unsubscribe === "function") {
          await sub.unsubscribe().catch(() => {});
        }
      }
    } catch {
      // Ignore SW lookup failures during cleanup
    }

    if (token && userId) {
      const deviceId = getOrCreateWebDeviceId(userId, storage);
      if (endpoint || deviceId) {
        try {
          await fetchFn(`${apiBaseUrl}/api/push/subscribe`, {
            method: "DELETE",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              ...(endpoint ? { endpoint } : {}),
              ...(deviceId ? { deviceId } : {}),
            }),
          });
        } catch {
          // Best-effort backend removal on disable/logout
        }
      }
    }

    diagnosticsEpoch += 1;
    updateState({
      busy: false,
      subscribed: false,
      deviceSubscribed: false,
      deliveryOperational: false,
      testStatus: "",
      error: "",
    });
    return { ok: true };
  }

  return {
    getState: () => ({ ...state }),
    subscribeState,
    ensureServiceWorkerRegistration,
    fetchPushDiagnostics,
    syncExistingSubscription,
    syncAndEnsureSubscription,
    enablePushNotifications,
    disablePushNotifications,
    sendTestPush,
  };
}
