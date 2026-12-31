import {
  DEFAULT_RINGTONE_PREFERENCES,
  ensureRingtonePreferencesInitialized,
  loadRingtonePreferences,
  saveRingtonePreferences,
} from "./ringtonePreferences.js";
import { createRingtoneSynth, RINGTONE_CADENCE_INTERVAL_MS } from "./ringtoneSynth.js";
import {
  createRingtoneTabCoordinator,
  RINGTONE_HEARTBEAT_MS,
  RINGTONE_LOCK_STALE_MS,
} from "./ringtoneTabCoordinator.js";

export { RINGTONE_LOCK_STALE_MS, RINGTONE_HEARTBEAT_MS, RINGTONE_CADENCE_INTERVAL_MS };

export const RINGTONE_STATUS = Object.freeze({
  IDLE: "idle",
  PLAYING: "playing",
  BLOCKED: "blocked",
  UNSUPPORTED: "unsupported",
  SUPPRESSED_BY_OTHER_TAB: "suppressed_by_other_tab",
  DISABLED: "disabled",
});

export const RINGTONE_PREVIEW_DURATION_MS = 2200;

function generateTabId() {
  if (globalThis.crypto?.randomUUID) {
    return `tab_${globalThis.crypto.randomUUID()}`;
  }
  return `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function resolveDefaultStorage(storage) {
  if (storage !== undefined) return storage;
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function resolveDefaultWindow(win) {
  if (win !== undefined) return win;
  return typeof window !== "undefined" ? window : null;
}

function parseExpiresAtMs(expiresAt) {
  if (expiresAt === null || expiresAt === undefined || expiresAt === "") return null;
  const parsed = typeof expiresAt === "number" ? expiresAt : Date.parse(expiresAt);
  return Number.isFinite(parsed) ? parsed : null;
}

export function createRingtoneManager({
  userId = null,
  storage,
  win,
  tabId = null,
  createAudioContextFn = null,
  createBroadcastChannelFn = null,
  nowFn = () => Date.now(),
  setIntervalFn = (...args) => globalThis.setInterval(...args),
  clearIntervalFn = (...args) => globalThis.clearInterval(...args),
  setTimeoutFn = (...args) => globalThis.setTimeout(...args),
  clearTimeoutFn = (...args) => globalThis.clearTimeout(...args),
  cadenceIntervalMs = RINGTONE_CADENCE_INTERVAL_MS,
  previewDurationMs = RINGTONE_PREVIEW_DURATION_MS,
  staleLockMs = RINGTONE_LOCK_STALE_MS,
  heartbeatIntervalMs = RINGTONE_HEARTBEAT_MS,
  onStateChange = () => {},
} = {}) {
  const resolvedStorage = resolveDefaultStorage(storage);
  const resolvedWindow = resolveDefaultWindow(win);
  const instanceTabId = typeof tabId === "string" && tabId.trim() ? tabId.trim() : generateTabId();

  let destroyed = false;
  let currentUserId = userId ? String(userId).trim() || null : null;
  let preferences = currentUserId
    ? ensureRingtonePreferencesInitialized(currentUserId, resolvedStorage)
    : loadRingtonePreferences(currentUserId, resolvedStorage);

  const stateSubscribers = new Set();
  let cadenceTimerId = null;
  let previewTimerId = null;

  let opSeq = 0;
  let activeMode = "idle"; // "idle" | "incoming" | "preview"
  let activeCallId = null;
  let activeCallerType = null;
  let activeExpiresAt = null;
  let playbackStatus = RINGTONE_STATUS.IDLE;
  let autoplayBlocked = false;
  let suppressedByOtherTab = false;

  const synth = createRingtoneSynth({
    win: resolvedWindow,
    createAudioContextFn,
    initialVolume: preferences.volume,
    setTimeoutFn,
    clearTimeoutFn,
  });

  function clearTimers() {
    if (cadenceTimerId !== null) {
      clearIntervalFn(cadenceTimerId);
      cadenceTimerId = null;
    }
    if (previewTimerId !== null) {
      clearTimeoutFn(previewTimerId);
      previewTimerId = null;
    }
  }

  function getStateSnapshot() {
    return {
      mode: activeMode,
      activeCallId,
      activeCallerType,
      playbackStatus,
      autoplayBlocked,
      suppressedByOtherTab,
      audioUnlocked: synth.isAudioUnlocked(),
      preferences: { ...preferences },
      isPlaying: playbackStatus === RINGTONE_STATUS.PLAYING,
    };
  }

  function emitState() {
    if (destroyed) return;
    const snapshot = getStateSnapshot();
    try {
      onStateChange(snapshot);
    } catch {
      // Never propagate UI listener errors back into calling lifecycle
    }
    for (const listener of Array.from(stateSubscribers)) {
      try {
        listener(snapshot);
      } catch {
        // Never propagate UI listener errors back into calling lifecycle
      }
    }
  }

  function setStatus(nextStatus, extra = {}) {
    playbackStatus = nextStatus;
    autoplayBlocked = Boolean(extra.autoplayBlocked);
    suppressedByOtherTab = Boolean(extra.suppressedByOtherTab);
    emitState();
  }

  const coordinator = createRingtoneTabCoordinator({
    tabId: instanceTabId,
    initialScope: currentUserId || "anon",
    storage: resolvedStorage,
    win: resolvedWindow,
    createBroadcastChannelFn,
    nowFn,
    setIntervalFn,
    clearIntervalFn,
    staleLockMs,
    heartbeatIntervalMs,
    onPreempted(preemptedCallId) {
      if (destroyed || activeMode !== "incoming" || activeCallId !== preemptedCallId) return;
      opSeq += 1;
      clearTimers();
      synth.stopAllNodes({ immediate: false });
      setStatus(RINGTONE_STATUS.SUPPRESSED_BY_OTHER_TAB, {
        suppressedByOtherTab: true,
      });
    },
    onReleasedByClosedTab(releasedCallId) {
      if (
        !destroyed &&
        activeMode === "incoming" &&
        activeCallId === releasedCallId &&
        playbackStatus === RINGTONE_STATUS.SUPPRESSED_BY_OTHER_TAB &&
        preferences.enabled &&
        preferences.volume > 0
      ) {
        void startIncomingAudioSyncOrAsync(++opSeq);
      }
    },
    onPageHide() {
      stop({ reason: "tab_closed", immediate: true });
    },
  });

  function subscribe(listener) {
    if (typeof listener !== "function") {
      return () => {};
    }
    stateSubscribers.add(listener);
    return () => {
      stateSubscribers.delete(listener);
    };
  }

  async function startIncomingAudioAttempt(expectedSeq) {
    if (
      destroyed ||
      expectedSeq !== opSeq ||
      activeMode !== "incoming" ||
      !activeCallId
    ) {
      return getStateSnapshot();
    }

    if (!preferences.enabled || preferences.volume <= 0) {
      clearTimers();
      synth.stopAllNodes({ immediate: false });
      coordinator.release({ reason: "resolved" });
      setStatus(RINGTONE_STATUS.DISABLED);
      return getStateSnapshot();
    }

    if (coordinator.isSuppressed(activeCallId)) {
      clearTimers();
      synth.stopAllNodes({ immediate: false });
      coordinator.release({ reason: "resolved" });
      setStatus(RINGTONE_STATUS.SUPPRESSED_BY_OTHER_TAB, {
        suppressedByOtherTab: true,
      });
      return getStateSnapshot();
    }

    const ctx = synth.ensureAudioContext();
    if (!ctx) {
      setStatus(RINGTONE_STATUS.UNSUPPORTED);
      return getStateSnapshot();
    }

    const unlocked = await synth.resumeIfNeeded(ctx);

    if (
      destroyed ||
      expectedSeq !== opSeq ||
      activeMode !== "incoming" ||
      !activeCallId
    ) {
      return getStateSnapshot();
    }

    if (!unlocked) {
      coordinator.release({ reason: "resolved" });
      setStatus(RINGTONE_STATUS.BLOCKED, { autoplayBlocked: true });
      return getStateSnapshot();
    }

    if (!coordinator.claim(activeCallId, activeExpiresAt) || !coordinator.isLockedBySelf()) {
      clearTimers();
      synth.stopAllNodes({ immediate: false });
      setStatus(RINGTONE_STATUS.SUPPRESSED_BY_OTHER_TAB, {
        suppressedByOtherTab: true,
      });
      return getStateSnapshot();
    }

    synth.setVolume(preferences.volume);
    clearTimers();
    synth.stopAllNodes({ immediate: true });
    synth.playCadenceCycle(activeCallerType, preferences.aiDistinctCadence);
    cadenceTimerId = setIntervalFn(() => {
      if (
        destroyed ||
        expectedSeq !== opSeq ||
        activeMode !== "incoming" ||
        playbackStatus !== RINGTONE_STATUS.PLAYING
      ) {
        return;
      }
      synth.playCadenceCycle(activeCallerType, preferences.aiDistinctCadence);
    }, cadenceIntervalMs);

    setStatus(RINGTONE_STATUS.PLAYING);
    return getStateSnapshot();
  }

  function startIncomingAudioSyncOrAsync(expectedSeq) {
    // Keep fast path synchronous when AudioContext is already unlocked/running
    const ctxPrecheck = synth.ensureAudioContext();
    if (
      ctxPrecheck &&
      ctxPrecheck.state === "running" &&
      preferences.enabled &&
      preferences.volume > 0 &&
      !coordinator.isSuppressed(activeCallId)
    ) {
      void synth.resumeIfNeeded(ctxPrecheck); // sets audioUnlocked = true synchronously
      if (coordinator.claim(activeCallId, activeExpiresAt) && coordinator.isLockedBySelf()) {
        synth.setVolume(preferences.volume);
        clearTimers();
        synth.stopAllNodes({ immediate: true });
        synth.playCadenceCycle(activeCallerType, preferences.aiDistinctCadence);
        cadenceTimerId = setIntervalFn(() => {
          if (
            destroyed ||
            expectedSeq !== opSeq ||
            activeMode !== "incoming" ||
            playbackStatus !== RINGTONE_STATUS.PLAYING
          ) {
            return;
          }
          synth.playCadenceCycle(activeCallerType, preferences.aiDistinctCadence);
        }, cadenceIntervalMs);
        setStatus(RINGTONE_STATUS.PLAYING);
        return Promise.resolve(getStateSnapshot());
      }
    }
    return startIncomingAudioAttempt(expectedSeq);
  }

  function startIncoming({ callId, callerType = "human", expiresAt = null } = {}) {
    if (destroyed || !callId) {
      return Promise.resolve(getStateSnapshot());
    }

    const normalizedCallId = String(callId);
    const normalizedCallerType = callerType === "ai" ? "ai" : "human";
    const resolvedExpiresAt = parseExpiresAtMs(expiresAt);

    if (activeMode === "incoming" && activeCallId === normalizedCallId) {
      return Promise.resolve(getStateSnapshot());
    }

    if (activeMode !== "idle") {
      stop({ reason: "resolved", immediate: true });
    }

    const mySeq = ++opSeq;
    activeMode = "incoming";
    activeCallId = normalizedCallId;
    activeCallerType = normalizedCallerType;
    activeExpiresAt = resolvedExpiresAt;

    return startIncomingAudioSyncOrAsync(mySeq);
  }

  function stop({ reason = "resolved", immediate = false } = {}) {
    opSeq += 1;
    clearTimers();
    synth.stopAllNodes({ immediate });
    coordinator.release({ reason });
    activeMode = "idle";
    activeCallId = null;
    activeCallerType = null;
    activeExpiresAt = null;
    playbackStatus = RINGTONE_STATUS.IDLE;
    autoplayBlocked = false;
    suppressedByOtherTab = false;
    emitState();
    return getStateSnapshot();
  }

  function stopPreview() {
    if (activeMode !== "preview") {
      return getStateSnapshot();
    }
    return stop({ reason: "resolved", immediate: false });
  }

  async function startPreview({ callerType = "human" } = {}) {
    if (destroyed) {
      return { ok: false, state: getStateSnapshot() };
    }
    if (activeMode === "incoming") {
      return { ok: false, reason: "incoming_call_active", state: getStateSnapshot() };
    }
    if (activeMode === "preview") {
      stop({ reason: "resolved", immediate: true });
    }

    const ctx = synth.ensureAudioContext();
    if (!ctx) {
      setStatus(RINGTONE_STATUS.UNSUPPORTED);
      return { ok: false, reason: "unsupported", state: getStateSnapshot() };
    }

    const mySeq = ++opSeq;
    activeMode = "preview";
    activeCallId = null;
    activeCallerType = callerType === "ai" ? "ai" : "human";
    activeExpiresAt = null;

    const unlocked = await synth.resumeIfNeeded(ctx);
    if (destroyed || mySeq !== opSeq || activeMode !== "preview") {
      return { ok: false, state: getStateSnapshot() };
    }

    if (!unlocked) {
      setStatus(RINGTONE_STATUS.BLOCKED, { autoplayBlocked: true });
      return { ok: false, reason: "autoplay_blocked", state: getStateSnapshot() };
    }

    const previewVol = preferences.volume > 0 ? preferences.volume : 0.45;
    synth.setVolume(previewVol);
    clearTimers();
    synth.stopAllNodes({ immediate: true });
    synth.playCadenceCycle(activeCallerType, preferences.aiDistinctCadence);
    setStatus(RINGTONE_STATUS.PLAYING);

    previewTimerId = setTimeoutFn(() => {
      if (destroyed || mySeq !== opSeq || activeMode !== "preview") return;
      stopPreview();
    }, previewDurationMs);

    return { ok: true, state: getStateSnapshot() };
  }

  async function primeFromUserGesture() {
    if (destroyed) {
      return { ok: false, status: playbackStatus, state: getStateSnapshot() };
    }

    const userAtStart = currentUserId;
    const ctx = synth.ensureAudioContext();
    if (!ctx) {
      if (activeMode === "incoming") {
        setStatus(RINGTONE_STATUS.UNSUPPORTED);
      }
      return { ok: false, status: RINGTONE_STATUS.UNSUPPORTED, state: getStateSnapshot() };
    }

    const unlocked = await synth.resumeIfNeeded(ctx);
    if (destroyed || currentUserId !== userAtStart) {
      return { ok: false, status: playbackStatus, state: getStateSnapshot() };
    }

    if (!unlocked) {
      if (activeMode === "incoming") {
        setStatus(RINGTONE_STATUS.BLOCKED, { autoplayBlocked: true });
      }
      return { ok: false, status: RINGTONE_STATUS.BLOCKED, state: getStateSnapshot() };
    }

    if (
      activeMode === "incoming" &&
      activeCallId &&
      preferences.enabled &&
      preferences.volume > 0 &&
      (playbackStatus === RINGTONE_STATUS.BLOCKED ||
        playbackStatus === RINGTONE_STATUS.UNSUPPORTED ||
        playbackStatus === RINGTONE_STATUS.IDLE)
    ) {
      const nextState = await startIncomingAudioAttempt(++opSeq);
      return {
        ok: nextState.playbackStatus === RINGTONE_STATUS.PLAYING,
        status: nextState.playbackStatus,
        state: nextState,
      };
    }

    if (activeMode !== "incoming" && playbackStatus === RINGTONE_STATUS.BLOCKED) {
      activeMode = "idle";
      activeCallerType = null;
      setStatus(RINGTONE_STATUS.IDLE);
      return { ok: true, status: playbackStatus, state: getStateSnapshot() };
    }

    emitState();
    return { ok: true, status: playbackStatus, state: getStateSnapshot() };
  }

  function updatePreferences(patch = {}) {
    if (destroyed) return getStateSnapshot();
    preferences = saveRingtonePreferences(currentUserId, patch, resolvedStorage);
    synth.setVolume(preferences.volume);

    if (activeMode === "incoming") {
      if (!preferences.enabled || preferences.volume <= 0) {
        opSeq += 1;
        clearTimers();
        synth.stopAllNodes({ immediate: false });
        coordinator.release({ reason: "resolved" });
        setStatus(RINGTONE_STATUS.DISABLED);
      } else if (playbackStatus === RINGTONE_STATUS.DISABLED) {
        void startIncomingAudioAttempt(++opSeq);
      } else {
        emitState();
      }
    } else if (activeMode === "preview" && (!preferences.enabled || preferences.volume <= 0)) {
      stop({ reason: "resolved", immediate: false });
    } else {
      emitState();
    }

    return getStateSnapshot();
  }

  function setUserId(nextUserId) {
    if (destroyed) return getStateSnapshot();
    const normalizedNext = nextUserId ? String(nextUserId).trim() || null : null;
    if (normalizedNext === currentUserId) {
      return getStateSnapshot();
    }

    stop({ reason: "resolved", immediate: true });
    currentUserId = normalizedNext;
    preferences = currentUserId
      ? ensureRingtonePreferencesInitialized(currentUserId, resolvedStorage)
      : { ...DEFAULT_RINGTONE_PREFERENCES };
    synth.setVolume(preferences.volume);
    coordinator.setScope(currentUserId || "anon");
    emitState();
    return getStateSnapshot();
  }

  function destroy() {
    if (destroyed) return;
    stop({ reason: "tab_closed", immediate: true });
    destroyed = true;
    stateSubscribers.clear();
    clearTimers();
    coordinator.destroy();
    synth.destroy();
  }

  return {
    startIncoming,
    stop,
    startPreview,
    stopPreview,
    primeFromUserGesture,
    updatePreferences,
    setUserId,
    subscribe,
    getState: getStateSnapshot,
    destroy,
  };
}
