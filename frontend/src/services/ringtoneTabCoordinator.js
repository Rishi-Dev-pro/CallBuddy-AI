export const RINGTONE_LOCK_STALE_MS = 4500;
export const RINGTONE_HEARTBEAT_MS = 1500;
const MAX_FUTURE_HEARTBEAT_SKEW_MS = 15000;

function sanitizeLockRecord(raw, nowMs) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (typeof raw.tabId !== "string" || !raw.tabId.trim()) return null;

  const rawBeat = Number(raw.heartbeatAt);
  if (!Number.isFinite(rawBeat) || rawBeat > nowMs + MAX_FUTURE_HEARTBEAT_SKEW_MS) {
    return null;
  }

  const rawCallId = typeof raw.callId === "string" && raw.callId.trim() ? raw.callId : null;
  const rawExpiresAt =
    raw.expiresAt !== null &&
    raw.expiresAt !== undefined &&
    raw.expiresAt !== "" &&
    typeof raw.expiresAt !== "boolean" &&
    Number.isFinite(Number(raw.expiresAt))
      ? Number(raw.expiresAt)
      : null;

  return {
    tabId: raw.tabId,
    callId: rawCallId,
    heartbeatAt: rawBeat,
    expiresAt: rawExpiresAt,
  };
}

export function createRingtoneTabCoordinator({
  tabId,
  initialScope = "anon",
  storage = null,
  win = null,
  createBroadcastChannelFn = null,
  nowFn = () => Date.now(),
  setIntervalFn = (...args) => globalThis.setInterval(...args),
  clearIntervalFn = (...args) => globalThis.clearInterval(...args),
  staleLockMs = RINGTONE_LOCK_STALE_MS,
  heartbeatIntervalMs = RINGTONE_HEARTBEAT_MS,
  onPreempted = () => {},
  onReleasedByClosedTab = () => {},
  onPageHide = () => {},
} = {}) {
  let destroyed = false;
  let scope = initialScope || "anon";
  let ownsLock = false;
  let ownedCallId = null;
  let heartbeatTimerId = null;
  let channel = null;
  let channelScope = null;
  const remoteClaims = new Map(); // callId -> sanitized claim

  function getLockKey() {
    return `callbuddy_ringtone_lock_${scope}`;
  }

  function getChannelName() {
    return `callbuddy_ringtone_coord_${scope}`;
  }

  function pruneStaleClaims(now = nowFn()) {
    for (const [key, claim] of remoteClaims.entries()) {
      if (now - claim.heartbeatAt >= staleLockMs) {
        remoteClaims.delete(key);
      }
    }
  }

  function readStorageLock() {
    if (!storage || typeof storage.getItem !== "function") return null;
    try {
      const raw = storage.getItem(getLockKey());
      if (!raw) return null;
      return sanitizeLockRecord(JSON.parse(raw), nowFn());
    } catch {
      return null;
    }
  }

  function isLockActive(record, targetCallId) {
    if (!record || record.tabId === tabId) return false;
    const now = nowFn();
    if (now - record.heartbeatAt >= staleLockMs) {
      return false;
    }
    if (record.callId && targetCallId && record.callId !== String(targetCallId)) {
      return false;
    }
    return true;
  }

  function isSuppressed(targetCallId) {
    const callKey = String(targetCallId);
    pruneStaleClaims();
    if (isLockActive(readStorageLock(), callKey)) {
      return true;
    }
    if (isLockActive(remoteClaims.get(callKey), callKey)) {
      return true;
    }
    return false;
  }

  function writeStorageLock(callId, expiresAt) {
    if (!storage || typeof storage.setItem !== "function") return;
    try {
      storage.setItem(
        getLockKey(),
        JSON.stringify({
          tabId,
          callId: String(callId),
          heartbeatAt: nowFn(),
          expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
        })
      );
    } catch {
      // Ignore storage write errors
    }
  }

  function clearStorageLockIfOwned(expectedCallId = null) {
    if (!storage || typeof storage.getItem !== "function") return;
    try {
      const current = readStorageLock();
      if (!current || current.tabId !== tabId) return;
      if (expectedCallId && current.callId !== String(expectedCallId)) return;
      storage.removeItem?.(getLockKey());
    } catch {
      // Ignore storage errors
    }
  }

  function postMessage(payload) {
    if (!channel || typeof channel.postMessage !== "function") return;
    try {
      channel.postMessage(payload);
    } catch {
      // Channel may be closing during unload
    }
  }

  function stopHeartbeat() {
    if (heartbeatTimerId !== null) {
      clearIntervalFn(heartbeatTimerId);
      heartbeatTimerId = null;
    }
  }

  function handleMessage(event) {
    if (destroyed) return;
    const msg = event?.data;
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    if (typeof msg.tabId !== "string" || !msg.tabId.trim() || msg.tabId === tabId) return;
    if (typeof msg.callId !== "string" || !msg.callId.trim()) return;

    const msgCallId = msg.callId;
    if (msg.type === "ringtone_claimed" || msg.type === "ringtone_heartbeat") {
      const sanitized = sanitizeLockRecord(
        {
          tabId: msg.tabId,
          callId: msgCallId,
          heartbeatAt: msg.heartbeatAt ?? nowFn(),
          expiresAt: msg.expiresAt,
        },
        nowFn()
      );
      if (!sanitized) return;

      pruneStaleClaims();
      remoteClaims.set(msgCallId, sanitized);

      if (ownsLock && ownedCallId === msgCallId && msg.tabId < String(tabId)) {
        ownsLock = false;
        ownedCallId = null;
        stopHeartbeat();
        clearStorageLockIfOwned(msgCallId);
        onPreempted(msgCallId);
      }
      return;
    }

    if (msg.type === "ringtone_released") {
      const existing = remoteClaims.get(msgCallId);
      if (!existing || existing.tabId === msg.tabId) {
        remoteClaims.delete(msgCallId);
      }
      if (msg.reason === "tab_closed") {
        onReleasedByClosedTab(msgCallId);
      }
    }
  }

  function closeChannel() {
    if (channel) {
      try {
        channel.close?.();
      } catch {
        // Ignore close failure
      }
      channel = null;
      channelScope = null;
    }
  }

  function ensureChannel() {
    if (destroyed) return;
    if (channel && channelScope === scope) return;
    closeChannel();
    const factory =
      typeof createBroadcastChannelFn === "function"
        ? createBroadcastChannelFn
        : win && typeof (win.BroadcastChannel || globalThis.BroadcastChannel) === "function"
        ? (name) => {
            const Ctor = win.BroadcastChannel || globalThis.BroadcastChannel;
            return new Ctor(name);
          }
        : null;
    if (!factory) return;
    try {
      const next = factory(getChannelName());
      if (next) {
        next.unref?.();
        next.onmessage = handleMessage;
        channel = next;
        channelScope = scope;
      }
    } catch {
      channel = null;
      channelScope = null;
    }
  }

  function claim(callId, expiresAt = null) {
    const callKey = String(callId);
    ensureChannel();
    if (isSuppressed(callKey)) {
      return false;
    }

    ownsLock = true;
    ownedCallId = callKey;
    writeStorageLock(callKey, expiresAt);
    postMessage({
      type: "ringtone_claimed",
      tabId,
      callId: callKey,
      heartbeatAt: nowFn(),
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
    });

    // Synchronous BroadcastChannel test mocks may trigger a losing tie-breaker inside postMessage
    if (!ownsLock || ownedCallId !== callKey) {
      return false;
    }

    stopHeartbeat();
    heartbeatTimerId = setIntervalFn(() => {
      if (destroyed || !ownsLock || ownedCallId !== callKey) {
        stopHeartbeat();
        return;
      }
      writeStorageLock(callKey, expiresAt);
      postMessage({
        type: "ringtone_heartbeat",
        tabId,
        callId: callKey,
        heartbeatAt: nowFn(),
        expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
      });
    }, heartbeatIntervalMs);

    return true;
  }

  function release({ reason = "resolved", targetCallId = null } = {}) {
    stopHeartbeat();
    const releaseId = targetCallId || ownedCallId;
    if (!ownsLock) {
      clearStorageLockIfOwned(releaseId);
      ownedCallId = null;
      return;
    }
    ownsLock = false;
    ownedCallId = null;
    clearStorageLockIfOwned(releaseId);
    if (releaseId) {
      postMessage({
        type: "ringtone_released",
        tabId,
        callId: String(releaseId),
        reason,
      });
    }
  }

  function setScope(nextScope) {
    release({ reason: "resolved" });
    remoteClaims.clear();
    closeChannel();
    scope = nextScope || "anon";
    ensureChannel();
  }

  function handleWindowUnload() {
    if (!destroyed) {
      onPageHide();
    }
  }

  if (win && typeof win.addEventListener === "function") {
    win.addEventListener("pagehide", handleWindowUnload);
    win.addEventListener("beforeunload", handleWindowUnload);
  }

  ensureChannel();

  function destroy() {
    if (destroyed) return;
    release({ reason: "tab_closed" });
    destroyed = true;
    remoteClaims.clear();
    closeChannel();
    if (win && typeof win.removeEventListener === "function") {
      win.removeEventListener("pagehide", handleWindowUnload);
      win.removeEventListener("beforeunload", handleWindowUnload);
    }
  }

  return {
    claim,
    release,
    isSuppressed,
    isLockedBySelf: () => ownsLock,
    setScope,
    destroy,
  };
}
