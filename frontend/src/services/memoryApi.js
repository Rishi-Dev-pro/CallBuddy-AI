export const DEFAULT_MEMORY_PREFERENCES = Object.freeze({
  memoryEnabled: false,
  allowAutoExtraction: true,
  allowVoiceRoomRetrieval: false,
  allowScheduledCallRetrieval: false,
});

const EXPECTED_BOOLEAN_FIELDS = [
  "memoryEnabled",
  "allowAutoExtraction",
  "allowVoiceRoomRetrieval",
  "allowScheduledCallRetrieval",
];

function createApiError(message, status, code = "", payload = null) {
  const err = new Error(message || "Memory preferences request failed.");
  err.status = status;
  if (code) err.code = code;
  if (payload) err.payload = payload;
  return err;
}

async function readJsonSafe(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function assertValidPreferencesPayload(body, fallbackError = "Unexpected server response.") {
  const prefs = body?.preferences;
  if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) {
    throw createApiError(fallbackError, 502, "INVALID_RESPONSE", body);
  }
  const hasAllBooleans = EXPECTED_BOOLEAN_FIELDS.every(
    (field) => typeof prefs[field] === "boolean"
  );
  if (!hasAllBooleans) {
    throw createApiError(fallbackError, 502, "INVALID_RESPONSE", body);
  }
  return {
    memoryEnabled: prefs.memoryEnabled,
    allowAutoExtraction: prefs.allowAutoExtraction,
    allowVoiceRoomRetrieval: prefs.allowVoiceRoomRetrieval,
    allowScheduledCallRetrieval: prefs.allowScheduledCallRetrieval,
  };
}

export async function getMemoryPreferencesRequest(
  apiBaseUrl,
  token,
  { fetchFn = (...args) => globalThis.fetch(...args) } = {}
) {
  if (typeof token !== "string" || !token.trim()) {
    throw createApiError("Authentication required to load AI memory settings.", 401, "UNAUTHENTICATED");
  }
  const res = await fetchFn(`${apiBaseUrl}/api/memory/preferences`, {
    method: "GET",
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw createApiError(
      body?.error || "Could not load persistent AI memory preferences.",
      res.status,
      body?.code,
      body
    );
  }
  return assertValidPreferencesPayload(
    body,
    "Server returned an invalid persistent memory preferences response."
  );
}

export async function updateMemoryPreferencesRequest(
  apiBaseUrl,
  token,
  updates,
  { fetchFn = (...args) => globalThis.fetch(...args) } = {}
) {
  if (typeof token !== "string" || !token.trim()) {
    throw createApiError("Authentication required to save AI memory settings.", 401, "UNAUTHENTICATED");
  }
  const res = await fetchFn(`${apiBaseUrl}/api/memory/preferences`, {
    method: "PATCH",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(updates || {}),
  });
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw createApiError(
      body?.error || "Could not save persistent AI memory preferences.",
      res.status,
      body?.code,
      body
    );
  }
  return assertValidPreferencesPayload(
    body,
    "Server returned an invalid response when saving memory preferences."
  );
}
