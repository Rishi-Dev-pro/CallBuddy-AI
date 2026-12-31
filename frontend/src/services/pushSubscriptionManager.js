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
    subscribed: false,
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
        updateState({ subscribed: false });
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
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        updateState({ error: errBody?.error || "" });
        return { ok: false, reason: "server_rejected" };
      }
      updateState({ subscribed: true, error: "" });
      return { ok: true, subscribed: true };
    } catch {
      return { ok: false, reason: "sync_failed" };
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

    updateState({ busy: true, error: "" });
    try {
      const keyRes = await fetchFn(`${apiBaseUrl}/api/push/vapid-public-key`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      const keyData = await keyRes.json().catch(() => ({}));
      if (!keyRes.ok || !keyData?.configured || !keyData?.publicKey) {
        updateState({
          busy: false,
          vapidConfigured: false,
          error: "Push notifications are not configured on the server yet (browser alerts only).",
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

      updateState({ busy: false, subscribed: true, error: "" });
      return { ok: true, subscription: saveBody.subscription };
    } catch (err) {
      const errMsg = err?.message || "Could not enable Web Push notifications.";
      updateState({ busy: false, error: errMsg });
      return { ok: false, error: errMsg };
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

    updateState({ busy: false, subscribed: false, error: "" });
    return { ok: true };
  }

  return {
    getState: () => ({ ...state }),
    subscribeState,
    ensureServiceWorkerRegistration,
    syncExistingSubscription,
    enablePushNotifications,
    disablePushNotifications,
  };
}
