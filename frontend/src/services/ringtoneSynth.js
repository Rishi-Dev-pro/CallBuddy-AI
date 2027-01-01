export const RINGTONE_THEME_NAME = "CallBuddy - Little Moments";
export const RINGTONE_CADENCE_INTERVAL_MS = 3400;
export const RINGTONE_FADE_DURATION_SEC = 0.035;
const FALLBACK_DISCONNECT_DELAY_MS = 80;

// Original "Little Moments" music-box motifs (F major warmth; distinct Human chime vs luminous AI chime)
export const LITTLE_MOMENTS_HUMAN_NOTES = Object.freeze([
  Object.freeze({ frequency: 349.23, startOffsetSec: 0.0, durationSec: 0.28, gainLevel: 0.25 }), // F4
  Object.freeze({ frequency: 440.0, startOffsetSec: 0.17, durationSec: 0.28, gainLevel: 0.25 }), // A4
  Object.freeze({ frequency: 523.25, startOffsetSec: 0.34, durationSec: 0.36, gainLevel: 0.27 }), // C5
  Object.freeze({ frequency: 587.33, startOffsetSec: 0.55, durationSec: 0.26, gainLevel: 0.25 }), // D5
  Object.freeze({ frequency: 523.25, startOffsetSec: 0.74, durationSec: 0.28, gainLevel: 0.24 }), // C5
  Object.freeze({ frequency: 440.0, startOffsetSec: 0.94, durationSec: 0.52, gainLevel: 0.26 }), // A4 warm bell tail
]);

export const LITTLE_MOMENTS_AI_NOTES = Object.freeze([
  Object.freeze({ frequency: 349.23, startOffsetSec: 0.0, durationSec: 0.24, gainLevel: 0.24 }), // F4
  Object.freeze({ frequency: 523.25, startOffsetSec: 0.15, durationSec: 0.24, gainLevel: 0.25, shimmer: true }), // C5 fifth leap
  Object.freeze({ frequency: 659.25, startOffsetSec: 0.31, durationSec: 0.30, gainLevel: 0.26, shimmer: true }), // E5 lift
  Object.freeze({ frequency: 783.99, startOffsetSec: 0.49, durationSec: 0.26, gainLevel: 0.25, shimmer: true }), // G5 shimmer
  Object.freeze({ frequency: 880.0, startOffsetSec: 0.68, durationSec: 0.28, gainLevel: 0.24, shimmer: true }), // A5 crest
  Object.freeze({ frequency: 698.46, startOffsetSec: 0.88, durationSec: 0.56, gainLevel: 0.27, shimmer: true }), // F5 crystalline bloom
]);

export function createRingtoneSynth({
  win = null,
  createAudioContextFn = null,
  initialVolume = 0.7,
  resumeTimeoutMs = 150,
  setTimeoutFn = (...args) => globalThis.setTimeout(...args),
  clearTimeoutFn = (...args) => globalThis.clearTimeout(...args),
} = {}) {
  const safeResumeTimeoutMs =
    Number.isFinite(Number(resumeTimeoutMs)) && Number(resumeTimeoutMs) > 0
      ? Math.floor(Number(resumeTimeoutMs))
      : 150;
  let audioCtx = null;
  let masterGain = null;
  let masterCompressor = null;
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
    if (audioCtx) {
      if (audioCtx.state !== "closed") {
        return audioCtx;
      }
      // Browser tore down the old AudioContext across background suspension; recreate cleanly
      stopAllNodes({ immediate: true });
      try {
        masterCompressor?.disconnect?.();
        masterGain?.disconnect?.();
      } catch {
        // Ignore disconnect errors during closed-context teardown
      }
      audioCtx = null;
      masterGain = null;
      masterCompressor = null;
      audioUnlocked = false;
    }
    const factory = resolveAudioContextConstructor();
    if (!factory) return null;
    try {
      const ctx = factory();
      if (!ctx || typeof ctx.createOscillator !== "function" || typeof ctx.createGain !== "function") {
        return null;
      }
      audioCtx = ctx;
      masterGain = ctx.createGain();
      const now = Number(ctx.currentTime || 0);
      const targetVol = Math.max(0.0001, Math.min(1, volume));
      masterGain.gain?.setValueAtTime?.(targetVol, now);

      // Protective master limiter/compressor prevents multi-harmonic clipping at high volume
      if (typeof ctx.createDynamicsCompressor === "function") {
        try {
          masterCompressor = ctx.createDynamicsCompressor();
          masterCompressor.threshold?.setValueAtTime?.(-14, now);
          masterCompressor.knee?.setValueAtTime?.(18, now);
          masterCompressor.ratio?.setValueAtTime?.(6, now);
          masterCompressor.attack?.setValueAtTime?.(0.005, now);
          masterCompressor.release?.setValueAtTime?.(0.18, now);
          masterGain.connect?.(masterCompressor);
          masterCompressor.connect?.(ctx.destination);
        } catch {
          try {
            masterGain?.disconnect?.();
            masterCompressor?.disconnect?.();
          } catch {
            // Ignore cleanup failure during compressor fallback
          }
          masterCompressor = null;
          masterGain.connect?.(ctx.destination);
        }
      } else {
        masterGain.connect?.(ctx.destination);
      }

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

  function schedulePartial({
    frequency,
    startOffsetSec,
    durationSec,
    gainLevel,
    waveType = "sine",
  }) {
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
      osc.type = waveType;
      if (osc.frequency?.setValueAtTime) {
        osc.frequency.setValueAtTime(frequency, startTime);
      } else if (osc.frequency) {
        osc.frequency.value = frequency;
      }

      // Soft music-box / celesta attack and warm bell exponential/linear release
      const attack = Math.min(0.022, durationSec * 0.2);
      const decayAnchor = startTime + attack + Math.min(0.05, durationSec * 0.25);

      if (gain.gain?.setValueAtTime && gain.gain?.linearRampToValueAtTime) {
        gain.gain.setValueAtTime(0.0001, startTime);
        gain.gain.linearRampToValueAtTime(gainLevel, startTime + attack);
        if (typeof gain.gain.exponentialRampToValueAtTime === "function") {
          gain.gain.linearRampToValueAtTime(gainLevel * 0.72, decayAnchor);
          gain.gain.exponentialRampToValueAtTime(0.0001, endTime);
        } else {
          gain.gain.setValueAtTime(gainLevel * 0.85, decayAnchor);
          gain.gain.linearRampToValueAtTime(0.0001, endTime);
        }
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
      osc.stop?.(endTime + 0.015);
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

  function scheduleMusicBoxNote({ frequency, startOffsetSec, durationSec, gainLevel, shimmer = false }) {
    // Warm sub-octave body helps audibility on small laptop & phone speakers without harshness
    schedulePartial({
      frequency: frequency * 0.5,
      startOffsetSec,
      durationSec: durationSec * 0.9,
      gainLevel: gainLevel * 0.22,
      waveType: "triangle",
    });

    // Fundamental sine tone for warm bell body
    schedulePartial({
      frequency,
      startOffsetSec,
      durationSec,
      gainLevel,
      waveType: "sine",
    });

    // Octave triangle overtone gives rich celesta/music-box character
    schedulePartial({
      frequency: frequency * 2,
      startOffsetSec,
      durationSec: durationSec * 0.72,
      gainLevel: gainLevel * (shimmer ? 0.32 : 0.24),
      waveType: "triangle",
    });

    // Delicate 3x crystalline harmonic shimmer for clarity
    schedulePartial({
      frequency: frequency * 3,
      startOffsetSec,
      durationSec: durationSec * 0.45,
      gainLevel: gainLevel * (shimmer ? 0.14 : 0.08),
      waveType: "sine",
    });
  }

  function playCadenceCycle(callerType, aiDistinctCadence = true) {
    if (!audioCtx || destroyed) return;
    const useAiPattern = callerType === "ai" && aiDistinctCadence !== false;
    const motif = useAiPattern ? LITTLE_MOMENTS_AI_NOTES : LITTLE_MOMENTS_HUMAN_NOTES;
    for (const note of motif) {
      scheduleMusicBoxNote(note);
    }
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
    let targetCtx = ctx;
    if (!targetCtx || targetCtx.state === "closed") {
      targetCtx = ensureAudioContext();
    }
    if (!targetCtx || targetCtx.state === "closed") {
      audioUnlocked = false;
      return false;
    }
    if (targetCtx.state === "running") {
      audioUnlocked = true;
      return true;
    }
    if (typeof targetCtx.resume === "function") {
      let timeoutId = null;
      try {
        const resumePromise = Promise.resolve(targetCtx.resume()).then(
          () => "resolved",
          () => "rejected"
        );
        const timeoutPromise = new Promise((resolve) => {
          timeoutId = setTimeoutFn(() => resolve("timeout"), safeResumeTimeoutMs);
        });
        const outcome = await Promise.race([resumePromise, timeoutPromise]);
        if (outcome !== "resolved") {
          audioUnlocked = false;
          return false;
        }
      } catch {
        audioUnlocked = false;
        return false;
      } finally {
        if (timeoutId !== null) {
          clearTimeoutFn(timeoutId);
        }
      }
    }
    const unlocked = targetCtx.state === "running";
    audioUnlocked = unlocked;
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

    try {
      masterCompressor?.disconnect?.();
      masterGain?.disconnect?.();
    } catch {
      // Ignore disconnect errors during destroy
    }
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
    masterCompressor = null;
  }

  return {
    ensureAudioContext,
    setVolume,
    playCadenceCycle,
    stopAllNodes,
    resumeIfNeeded,
    isAudioUnlocked: () => Boolean(audioCtx ? audioCtx.state === "running" : audioUnlocked),
    destroy,
  };
}
