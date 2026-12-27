import axios from "axios";

export const TOKEN_STORAGE_KEY = "callbuddy_token";

/**
 * Returns true ONLY when the backend explicitly rejects credentials or the account no longer exists.
 * Network outages, timeouts, and 5xx errors return false so valid local tokens are preserved.
 */
export function isExplicitAuthInvalidation(error) {
  const status = error?.response?.status;
  return status === 401 || status === 403 || status === 404;
}

export async function restoreAuthSession({
  apiBaseUrl = "",
  storage = globalThis.localStorage,
  getFn = axios.get,
  timeoutMs = 10_000,
} = {}) {
  const token = storage?.getItem?.(TOKEN_STORAGE_KEY) || null;
  if (!token) {
    return {
      status: "unauthenticated",
      token: null,
      user: null,
      session: null,
      errorMessage: "",
    };
  }

  try {
    const response = await getFn(`${apiBaseUrl}/api/auth/me`, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
      timeout: timeoutMs,
    });

    if (!response?.data?.user) {
      return {
        status: "connection_error",
        token,
        user: null,
        session: null,
        errorMessage: "Received incomplete session response from CallBuddy server. Retrying...",
      };
    }

    return {
      status: "authenticated",
      token,
      user: response.data.user,
      session: response.data.session || null,
      errorMessage: "",
    };
  } catch (error) {
    if (isExplicitAuthInvalidation(error)) {
      storage?.removeItem?.(TOKEN_STORAGE_KEY);
      return {
        status: "unauthenticated",
        token: null,
        user: null,
        session: null,
        errorMessage: "",
      };
    }

    return {
      status: "connection_error",
      token,
      user: null,
      session: null,
      errorMessage:
        "CallBuddy server is temporarily unreachable. Your login session was preserved and will reconnect automatically.",
    };
  }
}
