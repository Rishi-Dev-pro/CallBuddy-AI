import {
  getOrCreateWebDeviceId,
  translateCallError,
  validateClientSearchQuery,
} from "./callStudioHelpers.js";

/**
 * Registers the browser installation as a persistent Device for the current account.
 */
export async function registerWebBrowserDevice({
  apiBaseUrl = "",
  fetchFn,
  token,
  userId,
  storage,
}) {
  if (!token || !userId || !storage) return null;
  const deviceId = getOrCreateWebDeviceId(userId, storage);
  if (!deviceId) return null;

  try {
    const res = await fetchFn(`${apiBaseUrl}/api/devices/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        deviceId,
        platform: "web",
        deviceName: "CallBuddy Web Browser",
      }),
    });
    return res.ok ? deviceId : null;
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
