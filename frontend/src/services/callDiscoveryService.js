import {
  getOrCreateWebDeviceId,
  translateCallError,
  validateClientSearchQuery,
} from "./callStudioHelpers.js";
import { detectDevicePlatform } from "./pushSubscriptionManager.js";

function getRegisteredDeviceMarkerKey(userId, deviceId) {
  if (!userId || !deviceId) return null;
  return `callbuddy_device_registered_${String(userId).trim()}_${String(deviceId).trim()}`;
}

export function hasRegisteredDeviceLocally(userId, deviceId, storage) {
  const key = getRegisteredDeviceMarkerKey(userId, deviceId);
  if (!key || typeof storage?.getItem !== "function") return false;
  try {
    return storage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function markDeviceRegisteredLocally(userId, deviceId, storage) {
  const key = getRegisteredDeviceMarkerKey(userId, deviceId);
  if (!key || typeof storage?.setItem !== "function") return;
  try {
    storage.setItem(key, "1");
  } catch {
    // Ignore storage quota errors safely
  }
}

export function clearDeviceRegisteredLocally(userId, deviceId, storage) {
  const key = getRegisteredDeviceMarkerKey(userId, deviceId);
  if (!key || typeof storage?.removeItem !== "function") return;
  try {
    storage.removeItem(key);
  } catch {
    // Ignore storage removal errors safely
  }
}

/**
 * Registers the browser installation as a persistent Device for the current account.
 */
export async function registerWebBrowserDevice({
  apiBaseUrl = "",
  fetchFn,
  token,
  userId,
  storage,
  nav = typeof navigator !== "undefined" ? navigator : null,
}) {
  if (!token || !userId || !storage) return null;
  const deviceId = getOrCreateWebDeviceId(userId, storage);
  if (!deviceId) return null;

  const platform = detectDevicePlatform(nav);
  const deviceNameByPlatform = {
    android: "CallBuddy Android Browser",
    ios: "CallBuddy iOS Browser",
    windows: "CallBuddy Windows Browser",
    macos: "CallBuddy macOS Browser",
    linux: "CallBuddy Linux Browser",
  };
  const deviceName = deviceNameByPlatform[platform] || "CallBuddy Web Browser";

  try {
    const res = await fetchFn(`${apiBaseUrl}/api/devices/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        deviceId,
        platform,
        deviceName,
      }),
    });
    if (res.ok) {
      markDeviceRegisteredLocally(userId, deviceId, storage);
      return deviceId;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Debounced @tag search helper with AbortController cancellation and monotonic sequence guard.
 */
export function createTagSearchManager({
  apiBaseUrl = "",
  getAuthToken,
  getCurrentUser,
  fetchFn,
  debounceMs = 250,
  onSearchState = () => {},
} = {}) {
  let debounceTimer = null;
  let requestSeq = 0;
  let abortController = null;
  let destroyed = false;

  async function executeSearch(rawQuery) {
    if (destroyed) return;

    const check = validateClientSearchQuery(rawQuery);
    if (!check.ready) {
      abortController?.abort?.();
      requestSeq += 1;
      onSearchState({
        searchStatus: "idle",
        searchResults: [],
        searchError: "",
        searchHint: check.hint,
      });
      return;
    }

    const token = getAuthToken?.();
    if (!token) {
      onSearchState({
        searchStatus: "error",
        searchResults: [],
        searchError: translateCallError("UNAUTHENTICATED"),
        searchHint: "",
      });
      return;
    }

    abortController?.abort?.();
    const nextAbort =
      typeof globalThis.AbortController === "function" ? new globalThis.AbortController() : null;
    abortController = nextAbort;
    const seq = ++requestSeq;

    onSearchState({
      searchStatus: "searching",
      searchError: "",
      searchHint: "",
    });

    try {
      const res = await fetchFn(
        `${apiBaseUrl}/api/users/search?q=${encodeURIComponent(check.normalized)}&limit=10`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
          },
          ...(nextAbort ? { signal: nextAbort.signal } : {}),
        }
      );

      if (destroyed || seq !== requestSeq) return;
      const body = await res.json().catch(() => ({}));
      if (destroyed || seq !== requestSeq) return;

      if (!res.ok) {
        onSearchState({
          searchStatus: "error",
          searchResults: [],
          searchError: translateCallError(
            res.status === 401 ? "UNAUTHENTICATED" : res.status === 429 ? "RATE_LIMITED" : null,
            body?.error || "Could not search CallBuddy users."
          ),
        });
        return;
      }

      const selfId = String(getCurrentUser?.()?.id || "");
      const filteredUsers = Array.isArray(body?.users)
        ? body.users.filter((u) => u && String(u.id) !== selfId)
        : [];

      onSearchState({
        searchStatus: "success",
        searchResults: filteredUsers,
        searchError: "",
        searchHint: "",
      });
    } catch (err) {
      if (err?.name === "AbortError" || destroyed || seq !== requestSeq) {
        return;
      }
      onSearchState({
        searchStatus: "error",
        searchResults: [],
        searchError: "Could not reach CallBuddy user search. Please try again.",
      });
    }
  }

  function setSearchQuery(rawQuery) {
    const value = typeof rawQuery === "string" ? rawQuery : "";
    if (debounceTimer !== null) {
      globalThis.clearTimeout(debounceTimer);
      debounceTimer = null;
    }

    const check = validateClientSearchQuery(value);
    onSearchState({
      searchQuery: value,
      searchError: "",
      searchHint: check.hint,
      ...(!check.ready ? { searchStatus: "idle", searchResults: [] } : {}),
    });

    if (!check.ready) {
      abortController?.abort?.();
      requestSeq += 1;
      return;
    }

    if (debounceMs <= 0) {
      executeSearch(value);
      return;
    }

    debounceTimer = globalThis.setTimeout(() => {
      debounceTimer = null;
      executeSearch(value);
    }, debounceMs);
  }

  function destroy() {
    destroyed = true;
    if (debounceTimer !== null) {
      globalThis.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    abortController?.abort?.();
  }

  return {
    setSearchQuery,
    executeSearch,
    destroy,
  };
}

export async function fetchPendingIncomingCalls({
  apiBaseUrl = "",
  fetchFn = (...args) => globalThis.fetch(...args),
  token,
}) {
  if (!token) return [];
  try {
    const res = await fetchFn(`${apiBaseUrl}/api/calls/pending`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
      },
      cache: "no-store",
    });
    if (!res.ok) return [];
    const data = await res.json().catch(() => null);
    return Array.isArray(data?.calls) ? data.calls : [];
  } catch {
    return [];
  }
}

export async function postCallNotificationActionRequest({
  apiBaseUrl = "",
  fetchFn = (...args) => globalThis.fetch(...args),
  token,
  callId,
  action,
  deviceId = "",
}) {
  if (!token || !callId || (action !== "accept" && action !== "reject")) {
    return { ok: false, error: "Invalid call notification action." };
  }
  try {
    const res = await fetchFn(
      `${apiBaseUrl}/api/calls/${encodeURIComponent(String(callId))}/${action}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(
          action === "accept"
            ? { ...(deviceId ? { deviceId } : {}) }
            : { reason: "declined" }
        ),
      }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.ok) {
      return {
        ok: false,
        status: res.status,
        code: data?.code || "INVALID_CALL_STATE",
        error: data?.error || "Could not complete call action.",
      };
    }
    return {
      ok: true,
      recoveryKey: data.recoveryKey || null,
      idempotent: Boolean(data.idempotent),
      call: data.call || null,
    };
  } catch {
    return { ok: false, code: "NETWORK_ERROR", error: "Network error contacting server." };
  }
}
