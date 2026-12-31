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
  const ua = String(nav?.userAgent || "").toLowerCase();
  if (ua.includes("android")) return "android";
  if (ua.includes("windows")) return "windows";
  return "web";
}

export function createPushSubscriptionManager({
  apiBaseUrl = "",
  getAuthToken,
  getCurrentUser,
  storage = typeof window !== "undefined" ? window.localStorage : null,
  nav = typeof navigator !== "undefined" ? navigator : null,
  win = typeof window !== "undefined" ? window : null,
  fetchFn = (...args) => globalThis.fetch(...args),
  swPath = "/sw.js",
} = {}) {
  let state = {
    swRegistered: false,
    pushSupported: Boolean(nav && "serviceWorker" in nav && win && "PushManager" in win),
    vapidConfigured: null,
    vapidReason: null,
    backendOutdated: false,
    subscribed: false,
    deviceSubscribed: false,
    activeSubscriptionCount: 0,
    deliveryOperational: false,
    lastFailureCode: null,
    diagnosticsLoaded: false,
    testStatus: "",
    busy: false,
    error: "",
  };
  const listeners = new Set();
  let registrationPromise = null;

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

  async function ensureServiceWorkerRegistration() {
    if (!nav || !("serviceWorker" in nav)) {
      return null;
    }
    if (!registrationPromise) {
      registrationPromise = nav.serviceWorker
        .register(swPath, { scope: "/" })
        .then((reg) => {
          updateState({ swRegistered: true });
          if (typeof reg.update === "function") {
            void reg.update().catch(() => {});
          }
          return reg;
        })
        .catch(() => {
          registrationPromise = null;
          updateState({ swRegistered: false });
          return null;
        });
    }
    return registrationPromise;
  }

  async function syncExistingSubscription() {
    const token = getAuthToken?.();
    const userId = getCurrentUser?.()?.id;
    if (!token || !userId || !state.pushSupported) return { ok: false, reason: "unsupported" };

    const reg = await ensureServiceWorkerRegistration();
    if (!reg?.pushManager) return { ok: false, reason: "no_sw" };

    try {
      const existing = await reg.pushManager.getSubscription();
      if (!existing) {
        updateState({
          subscribed: false,
          deviceSubscribed: false,
          deliveryOperational: false,
        });
        return { ok: true, subscribed: false };
      }

      const deviceId = getOrCreateWebDeviceId(userId, storage);
      if (!deviceId) return { ok: false, reason: "no_device_id" };

      const res = await fetchFn(`${apiBaseUrl}/api/push/subscribe`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          deviceId,
          platform: detectDevicePlatform(nav),
          subscription: existing.toJSON(),
        }),
      });
      if (res.status === 404) {
        updateState({
          backendOutdated: true,
          vapidConfigured: null,
          error:
            "This backend server does not support background Web Push yet (missing /api/push routes).",
        });
        return { ok: false, backendOutdated: true, reason: "backend_outdated" };
      }
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        updateState({ error: errBody?.error || state.error || "" });
        return { ok: false, reason: "server_rejected" };
      }
      updateState({
        backendOutdated: false,
        subscribed: true,
        deviceSubscribed: true,
      });
      await fetchPushDiagnostics();
      return { ok: true, subscribed: true };
    } catch {
      return { ok: false, reason: "sync_failed" };
    }
  }

  async function fetchPushDiagnostics() {
    const token = getAuthToken?.();
    const userId = getCurrentUser?.()?.id;
    if (!token || !userId) {
      return { ok: false, reason: "unauthenticated" };
    }
    const deviceId = getOrCreateWebDeviceId(userId, storage);
    const qs = deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : "";
    try {
      const res = await fetchFn(`${apiBaseUrl}/api/push/status${qs}`, {
        method: "GET",
        cache: "no-store",
        headers: { Authorization: `Bearer ${token}` },
      });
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

  async function enablePushNotifications() {
    const token = getAuthToken?.();
    const userId = getCurrentUser?.()?.id;
    if (!token || !userId) {
      return { ok: false, error: "Authentication required." };
    }
    if (!state.pushSupported) {
      updateState({ error: "Web Push notifications are not supported in this browser." });
      return { ok: false, error: "Web Push is unsupported." };
    }

    updateState({ busy: true, error: "", testStatus: "" });
    try {
      const keyRes = await fetchFn(`${apiBaseUrl}/api/push/vapid-public-key`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (keyRes.status === 404) {
        const msg =
          "Backend server needs to be updated before background push notifications can be enabled (push API unavailable).";
        updateState({
          busy: false,
          backendOutdated: true,
          vapidConfigured: null,
          error: msg,
        });
        return { ok: false, backendOutdated: true, error: msg };
      }
      const keyData = await keyRes.json().catch(() => ({}));
      if (!keyRes.ok) {
        const msg = keyData?.error || `Server error (${keyRes.status}) checking push configuration.`;
        updateState({ busy: false, error: msg });
        return { ok: false, error: msg };
      }
      if (!keyData?.configured || !keyData?.publicKey) {
        const msg =
          "Web Push is disabled on the backend server because VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY are not configured yet (in-app alerts only).";
        updateState({
          busy: false,
          backendOutdated: false,
          vapidConfigured: false,
          error: msg,
        });
        return { ok: false, error: "VAPID not configured on server." };
      }

      updateState({ vapidConfigured: true });
      const reg = await ensureServiceWorkerRegistration();
      if (!reg?.pushManager) {
        updateState({ busy: false, error: "Service Worker registration unavailable." });
        return { ok: false, error: "Service Worker unavailable." };
      }

      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(keyData.publicKey),
        });
      }

      const deviceId = getOrCreateWebDeviceId(userId, storage);
      const saveRes = await fetchFn(`${apiBaseUrl}/api/push/subscribe`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          deviceId,
          platform: detectDevicePlatform(nav),
          subscription: sub.toJSON(),
        }),
      });
      const saveBody = await saveRes.json().catch(() => ({}));
      if (!saveRes.ok) {
        const errMsg = saveBody?.error || "Could not save push subscription.";
        updateState({ busy: false, subscribed: false, error: errMsg });
        return { ok: false, error: errMsg };
      }

      updateState({
        busy: false,
        backendOutdated: false,
        vapidConfigured: true,
        subscribed: true,
        deviceSubscribed: true,
        error: "",
      });
      void fetchPushDiagnostics();
      return { ok: true, subscription: saveBody.subscription };
    } catch (err) {
      const errMsg = err?.message || "Could not enable Web Push notifications.";
      updateState({ busy: false, error: errMsg });
      return { ok: false, error: errMsg };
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

  async function disablePushNotifications({ unsubscribeBrowser = true } = {}) {
    const token = getAuthToken?.();
    const userId = getCurrentUser?.()?.id;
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
    enablePushNotifications,
    disablePushNotifications,
    sendTestPush,
  };
}
