export const RINGTONE_CADENCE_INTERVAL_MS = 2800;
export const RINGTONE_FADE_DURATION_SEC = 0.035;
const FALLBACK_DISCONNECT_DELAY_MS = 80;

export function createRingtoneSynth({
  win = null,
  createAudioContextFn = null,
  initialVolume = 0.7,
  setTimeoutFn = (...args) => globalThis.setTimeout(...args),
  clearTimeoutFn = (...args) => globalThis.clearTimeout(...args),
} = {}) {
  let audioCtx = null;
  let masterGain = null;
  let audioUnlocked = false;
  let destroyed = false;
  let volume = Math.max(0, Math.min(1, Number(initialVolume) || 0));
  const activeNodes = new Set();
  const deferredCleanupTimers = new Set();

  function resolveAudioContextConstructor() {
    if (typeof createAudioContextFn === "function") {
      return createAudioContextFn;
    }
    const Ctor =
      win?.AudioContext ||
      win?.webkitAudioContext ||
      globalThis.AudioContext ||
      globalThis.webkitAudioContext ||
      null;
    return typeof Ctor === "function" ? () => new Ctor() : null;
  }

  function ensureAudioContext() {
    if (destroyed) return null;
    if (audioCtx) return audioCtx;
    const factory = resolveAudioContextConstructor();
    if (!factory) return null;
    try {
      const ctx = factory();
      if (!ctx || typeof ctx.createOscillator !== "function" || typeof ctx.createGain !== "function") {
        return null;
      }
      audioCtx = ctx;
      masterGain = ctx.createGain();
      const targetVol = Math.max(0.0001, Math.min(1, volume));
      masterGain.gain?.setValueAtTime?.(targetVol, Number(ctx.currentTime || 0));
      masterGain.connect?.(ctx.destination);
      if (ctx.state === "running") {
        audioUnlocked = true;
      }
      return audioCtx;
    } catch {
      return null;
    }
  }

  function setVolume(nextVolume) {
    volume = Math.max(0, Math.min(1, Number(nextVolume) || 0));
    if (!audioCtx || !masterGain?.gain) return;
    const now = Number(audioCtx.currentTime || 0);
    const clamped = Math.max(0.0001, volume);
    try {
      masterGain.gain.cancelScheduledValues?.(now);
      masterGain.gain.setValueAtTime?.(clamped, now);
    } catch {
      // Ignore mock AudioParam differences
    }
  }

  function cleanupNodeRecord(record) {
    activeNodes.delete(record);
    if (record.cleanupTimer !== null && record.cleanupTimer !== undefined) {
      clearTimeoutFn(record.cleanupTimer);
      deferredCleanupTimers.delete(record.cleanupTimer);
      record.cleanupTimer = null;
    }
    record.osc.onended = null;
    try {
      record.osc.disconnect?.();
      record.gain.disconnect?.();
    } catch {
      // Safe disconnect
    }
  }

  function scheduleToneBurst({ frequency, startOffsetSec, durationSec, gainLevel = 0.2 }) {
    if (!audioCtx || !masterGain || destroyed) return;
    const baseTime = Number(audioCtx.currentTime || 0);
    const startTime = baseTime + startOffsetSec;
    const endTime = startTime + durationSec;

    let osc = null;
    let gain = null;
    let nodeRecord = null;
    try {
      osc = audioCtx.createOscillator();
      gain = audioCtx.createGain();
      osc.type = "sine";
      if (osc.frequency?.setValueAtTime) {
        osc.frequency.setValueAtTime(frequency, startTime);
      } else if (osc.frequency) {
        osc.frequency.value = frequency;
      }

      const attack = Math.min(0.02, durationSec * 0.25);
      const release = Math.min(0.045, durationSec * 0.35);
      const sustainStart = Math.max(startTime + attack, endTime - release);

      if (gain.gain?.setValueAtTime && gain.gain?.linearRampToValueAtTime) {
        gain.gain.setValueAtTime(0.0001, startTime);
        gain.gain.linearRampToValueAtTime(gainLevel, startTime + attack);
        gain.gain.setValueAtTime(gainLevel, sustainStart);
        gain.gain.linearRampToValueAtTime(0.0001, endTime);
      } else if (gain.gain) {
        gain.gain.value = gainLevel;
      }

      osc.connect?.(gain);
      gain.connect?.(masterGain);

      nodeRecord = { osc, gain, startTime, cleanupTimer: null };
      activeNodes.add(nodeRecord);
      osc.onended = () => {
        cleanupNodeRecord(nodeRecord);
      };

      osc.start?.(startTime);
      osc.stop?.(endTime + 0.01);
    } catch {
      if (nodeRecord) {
        cleanupNodeRecord(nodeRecord);
      } else {
        try {
          if (osc) osc.onended = null;
          osc?.disconnect?.();
          gain?.disconnect?.();
        } catch {
          // Ignore partial cleanup failure
        }
      }
    }
  }

  function playCadenceCycle(callerType, aiDistinctCadence = true) {
    if (!audioCtx || destroyed) return;
    const useAiPattern = callerType === "ai" && aiDistinctCadence !== false;

    if (useAiPattern) {
      // Subtle warm ascending 3-note chime distinguishing AI-initiated calls
      scheduleToneBurst({ frequency: 523.25, startOffsetSec: 0.0, durationSec: 0.19, gainLevel: 0.16 });
      scheduleToneBurst({ frequency: 659.25, startOffsetSec: 0.2, durationSec: 0.19, gainLevel: 0.16 });
      scheduleToneBurst({ frequency: 783.99, startOffsetSec: 0.4, durationSec: 0.28, gainLevel: 0.17 });
      return;
    }

    // Classic gentle dual-tone ring cadence (two crisp pulses per cycle)
    scheduleToneBurst({ frequency: 440, startOffsetSec: 0.0, durationSec: 0.38, gainLevel: 0.13 });
    scheduleToneBurst({ frequency: 480, startOffsetSec: 0.0, durationSec: 0.38, gainLevel: 0.11 });
    scheduleToneBurst({ frequency: 440, startOffsetSec: 0.52, durationSec: 0.38, gainLevel: 0.13 });
    scheduleToneBurst({ frequency: 480, startOffsetSec: 0.52, durationSec: 0.38, gainLevel: 0.11 });
  }

  function stopAllNodes({ immediate = false } = {}) {
    const now = Number(audioCtx?.currentTime || 0);
    for (const record of Array.from(activeNodes)) {
      const { osc, gain, startTime } = record;
      const isAlreadyPlaying = startTime <= now;
      const shouldFadeOut =
        !immediate &&
        isAlreadyPlaying &&
        audioCtx?.state === "running" &&
        typeof gain?.gain?.linearRampToValueAtTime === "function";

      if (shouldFadeOut) {
        if (record.cleanupTimer !== null) {
          continue;
        }
        try {
          gain.gain.cancelScheduledValues?.(now);
          const currentGain = Number.isFinite(gain.gain.value) ? gain.gain.value : 0.12;
          gain.gain.setValueAtTime?.(Math.max(0.0001, currentGain), now);
          gain.gain.linearRampToValueAtTime(0.0001, now + RINGTONE_FADE_DURATION_SEC);
          // Fallback timer ensures node cleanup even if mock/host omits onended
          record.cleanupTimer = setTimeoutFn(() => {
            cleanupNodeRecord(record);
          }, FALLBACK_DISCONNECT_DELAY_MS);
          deferredCleanupTimers.add(record.cleanupTimer);
          osc.stop?.(now + RINGTONE_FADE_DURATION_SEC + 0.005);
        } catch {
          cleanupNodeRecord(record);
        }
      } else {
        try {
          osc.stop?.(now);
        } catch {
          try {
            osc.stop?.();
          } catch {
            // Oscillator may have already stopped
          }
        }
        cleanupNodeRecord(record);
      }
    }
  }

  async function resumeIfNeeded(ctx) {
    if (!ctx) return false;
    if (ctx.state === "running") {
      audioUnlocked = true;
      return true;
    }
    if (typeof ctx.resume === "function") {
      try {
        await ctx.resume();
      } catch {
        return false;
      }
    }
    const unlocked = ctx.state === "running";
    if (unlocked) {
      audioUnlocked = true;
    }
    return unlocked;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    stopAllNodes({ immediate: true });
    for (const timerId of Array.from(deferredCleanupTimers)) {
      clearTimeoutFn(timerId);
    }
    deferredCleanupTimers.clear();

    if (audioCtx && typeof audioCtx.close === "function") {
      try {
        const res = audioCtx.close();
        if (res && typeof res.catch === "function") {
          res.catch(() => {});
        }
      } catch {
        // Ignore AudioContext close failure
      }
    }
    audioCtx = null;
    masterGain = null;
  }

  return {
    ensureAudioContext,
    setVolume,
    playCadenceCycle,
    stopAllNodes,
    resumeIfNeeded,
    isAudioUnlocked: () => audioUnlocked,
    destroy,
  };
}
