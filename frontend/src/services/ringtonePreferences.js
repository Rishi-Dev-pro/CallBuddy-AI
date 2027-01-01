export const DEFAULT_RINGTONE_PREFERENCES = Object.freeze({
  enabled: true,
  aiDistinctCadence: true,
  volume: 0.7,
});

const STORAGE_KEY_PREFIX = "callbuddy_ringtone_prefs_";

export function getRingtonePreferencesStorageKey(userId) {
  if (userId === null || userId === undefined) return null;
  const normalized = String(userId).trim();
  if (!normalized) return null;
  return `${STORAGE_KEY_PREFIX}${normalized}`;
}

export function sanitizeRingtoneVolume(value, fallback = DEFAULT_RINGTONE_PREFERENCES.volume) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") {
    return fallback;
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return fallback;
  }
  const clamped = Math.min(1, Math.max(0, numeric));
  return Math.round(clamped * 100) / 100;
}

export function sanitizeRingtonePreferences(raw) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    enabled:
      typeof source.enabled === "boolean"
        ? source.enabled
        : DEFAULT_RINGTONE_PREFERENCES.enabled,
    aiDistinctCadence:
      typeof source.aiDistinctCadence === "boolean"
        ? source.aiDistinctCadence
        : DEFAULT_RINGTONE_PREFERENCES.aiDistinctCadence,
    volume: sanitizeRingtoneVolume(source.volume, DEFAULT_RINGTONE_PREFERENCES.volume),
  };
}

function resolveStorage(storage) {
  if (storage !== undefined) return storage;
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function readStoredRingtonePreferences(userId, storage) {
  const key = getRingtonePreferencesStorageKey(userId);
  const store = resolveStorage(storage);
  if (!key || !store || typeof store.getItem !== "function") {
    return { readable: false, found: false, prefs: { ...DEFAULT_RINGTONE_PREFERENCES } };
  }

  try {
    const raw = store.getItem(key);
    if (!raw) {
      return { readable: true, found: false, prefs: { ...DEFAULT_RINGTONE_PREFERENCES } };
    }
    const parsed = JSON.parse(raw);
    return { readable: true, found: true, prefs: sanitizeRingtonePreferences(parsed) };
  } catch {
    return { readable: false, found: false, prefs: { ...DEFAULT_RINGTONE_PREFERENCES } };
  }
}

export function loadRingtonePreferences(userId, storage) {
  return readStoredRingtonePreferences(userId, storage).prefs;
}

export function saveRingtonePreferences(userId, nextOrPatch, storage) {
  const read = readStoredRingtonePreferences(userId, storage);
  const patch =
    nextOrPatch && typeof nextOrPatch === "object" && !Array.isArray(nextOrPatch)
      ? nextOrPatch
      : {};
  const merged = sanitizeRingtonePreferences({
    ...read.prefs,
    ...patch,
  });

  const isFullReplacement =
    typeof patch.enabled === "boolean" &&
    typeof patch.aiDistinctCadence === "boolean" &&
    patch.volume !== undefined;

  if (!read.readable && !isFullReplacement) {
    // Fail-closed: transient storage read/parse error must not overwrite existing saved toggles with defaults
    return merged;
  }

  const key = getRingtonePreferencesStorageKey(userId);
  const store = resolveStorage(storage);
  if (key && store && typeof store.setItem === "function") {
    try {
      store.setItem(key, JSON.stringify(merged));
    } catch {
      // Ignore storage quota / restricted environment errors safely
    }
  }

  return merged;
}

/**
 * Persists default ringtone preferences ONLY for newly created / uninitialized user records.
 * Never overwrites existing saved preferences (including explicit enabled: false).
 */
export function ensureRingtonePreferencesInitialized(userId, storage) {
  const key = getRingtonePreferencesStorageKey(userId);
  const store = resolveStorage(storage);
  if (!key || !store || typeof store.getItem !== "function") {
    return { ...DEFAULT_RINGTONE_PREFERENCES };
  }

  try {
    const existingRaw = store.getItem(key);
    if (existingRaw !== null && existingRaw !== undefined && existingRaw !== "") {
      return loadRingtonePreferences(userId, store);
    }
    const defaults = { ...DEFAULT_RINGTONE_PREFERENCES };
    if (typeof store.setItem === "function") {
      store.setItem(key, JSON.stringify(defaults));
    }
    return defaults;
  } catch {
    return { ...DEFAULT_RINGTONE_PREFERENCES };
  }
}

const AUDIO_OUTPUT_STORAGE_KEY_PREFIX = "callbuddy_audio_output_v1";

export function getAudioOutputStorageKey(userId) {
  const cleanUserId = typeof userId === "string" ? userId.trim() : "";
  if (!cleanUserId) return null;
  return `${AUDIO_OUTPUT_STORAGE_KEY_PREFIX}:${cleanUserId}`;
}

export function loadAudioOutputPreference(userId, storage) {
  const key = getAudioOutputStorageKey(userId);
  if (!key) return "";
  const store = resolveStorage(storage);
  if (!store || typeof store.getItem !== "function") return "";
  try {
    const raw = store.getItem(key);
    return typeof raw === "string" ? raw.trim().slice(0, 256) : "";
  } catch {
    return "";
  }
}

export function saveAudioOutputPreference(userId, deviceId, storage) {
  const cleanDeviceId = typeof deviceId === "string" ? deviceId.trim().slice(0, 256) : "";
  const key = getAudioOutputStorageKey(userId);
  const store = resolveStorage(storage);
  if (!key || !store) return cleanDeviceId;
  try {
    if (!cleanDeviceId) {
      store.removeItem?.(key);
      return "";
    }
    store.setItem?.(key, cleanDeviceId);
  } catch {
    // Ignore storage quota / privacy mode errors cleanly
  }
  return cleanDeviceId;
}
