import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_RINGTONE_PREFERENCES,
  ensureRingtonePreferencesInitialized,
  getAudioOutputStorageKey,
  getRingtonePreferencesStorageKey,
  loadAudioOutputPreference,
  loadRingtonePreferences,
  saveAudioOutputPreference,
  saveRingtonePreferences,
} from "../src/services/ringtonePreferences.js";
import { createRingtoneSynth } from "../src/services/ringtoneSynth.js";
import { createIncomingCallTitleManager } from "../src/services/titleAlertManager.js";
import {
  createRingtoneManager,
  RINGTONE_LOCK_STALE_MS,
  RINGTONE_STATUS,
} from "../src/services/ringtoneManager.js";
import {
  CALL_STATES,
  computeIncomingWatchdogDelayMs,
  createCallStudioController,
  INCOMING_WATCHDOG_FALLBACK_MS,
  INCOMING_WATCHDOG_MAX_MS,
  INCOMING_WATCHDOG_MIN_MS,
} from "../src/services/callStudioController.js";

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
    dump() {
      return new Map(store);
    },
  };
}

function createFakeTimerHarness() {
  let nextId = 1;
  const timers = new Map();
  let nowMs = 1_700_000_000_000;

  return {
    nowFn: () => nowMs,
    advanceBy(ms) {
      nowMs += ms;
      const snapshot = Array.from(timers.entries());
      for (const [id, entry] of snapshot) {
        if (!timers.has(id)) continue;
        if (nowMs >= entry.runAt) {
          if (entry.repeating) {
            entry.runAt = nowMs + entry.delay;
            entry.fn();
          } else {
            timers.delete(id);
            entry.fn();
          }
        }
      }
    },
    setTimeoutFn(fn, delay = 0) {
      const id = nextId++;
      timers.set(id, { fn, delay, runAt: nowMs + delay, repeating: false });
      return id;
    },
    clearTimeoutFn(id) {
      timers.delete(id);
    },
    setIntervalFn(fn, delay = 0) {
      const id = nextId++;
      timers.set(id, { fn, delay, runAt: nowMs + delay, repeating: true });
      return id;
    },
    clearIntervalFn(id) {
      timers.delete(id);
    },
    activeCount() {
      return timers.size;
    },
  };
}

function createMockAudioContext({
  initialState = "running",
  resumeSucceeds = true,
  manualOnended = false,
} = {}) {
  const createdOscillators = [];
  const createdGains = [];
  let closed = false;

  const ctx = {
    state: initialState,
    currentTime: 10,
    destination: { kind: "destination" },
    resumeCalled: 0,
    closeCalled: 0,
    async resume() {
      ctx.resumeCalled += 1;
      if (!resumeSucceeds) {
        throw new Error("NotAllowedError: play() failed because user didn't interact");
      }
      ctx.state = "running";
    },
    async close() {
      closed = true;
      ctx.closeCalled += 1;
      ctx.state = "closed";
    },
    isClosed() {
      return closed;
    },
    createGain() {
      const gainNode = {
        connectedTo: [],
        disconnected: false,
        gain: {
          value: 1,
          valuesSet: [],
          ramps: [],
          cancelledAt: [],
          setValueAtTime(v, t) {
            gainNode.gain.value = v;
            gainNode.gain.valuesSet.push({ v, t });
          },
          linearRampToValueAtTime(v, t) {
            gainNode.gain.ramps.push({ v, t });
          },
          cancelScheduledValues(t) {
            gainNode.gain.cancelledAt.push(t);
          },
        },
        connect(dest) {
          gainNode.connectedTo.push(dest);
        },
        disconnect() {
          gainNode.disconnected = true;
        },
      };
      createdGains.push(gainNode);
      return gainNode;
    },
    createOscillator() {
      const osc = {
        type: "sine",
        startedAt: null,
        stoppedAt: null,
        disconnected: false,
        onended: null,
        frequency: {
          value: 440,
          setValueAtTime(v) {
            osc.frequency.value = v;
          },
        },
        connect(dest) {
          osc.connectedTo = dest;
        },
        disconnect() {
          osc.disconnected = true;
        },
        start(t) {
          osc.startedAt = t;
        },
        stop(t) {
          osc.stoppedAt = t;
          if (!manualOnended && typeof osc.onended === "function") {
            osc.onended();
          }
        },
        triggerEnded() {
          if (typeof osc.onended === "function") {
            osc.onended();
          }
        },
      };
      createdOscillators.push(osc);
      return osc;
    },
    getCreatedOscillators() {
      return createdOscillators;
    },
    getCreatedGains() {
      return createdGains;
    },
  };

  return ctx;
}

function createBroadcastBus() {
  const rooms = new Map();
  return function createMockChannel(name) {
    if (!rooms.has(name)) rooms.set(name, new Set());
    const peers = rooms.get(name);
    const ch = {
      name,
      onmessage: null,
      postMessage(data) {
        for (const peer of peers) {
          if (peer !== ch && typeof peer.onmessage === "function") {
            peer.onmessage({ data });
          }
        }
      },
      close() {
        peers.delete(ch);
        ch.onmessage = null;
      },
    };
    peers.add(ch);
    return ch;
  };
}

function createMockSocket({ connected = true } = {}) {
  const handlers = new Map();
  const emitted = [];
  const socket = {
    connected,
    emitted,
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(handler);
    },
    off(event, handler) {
      handlers.get(event)?.delete(handler);
    },
    emit(event, payload, ack) {
      emitted.push({ event, payload, ack });
      if (event === "presence:register" && typeof ack === "function") {
        ack({ ok: true, deviceId: payload.deviceId });
      }
    },
    trigger(event, payload) {
      for (const h of handlers.get(event) || []) {
        h(payload);
      }
    },
  };
  return socket;
}

function createStubRtcFactory() {
  return () => ({
    start: async () => {},
    cleanup: () => {},
    hangup: () => {},
    setMuted: (m) => m,
    getState: () => ({ phase: "idle", activeCallId: null }),
  });
}

test("ringtonePreferences isolates per user, clamps volume, and handles malformed JSON", () => {
  const storage = createMemoryStorage();
  assert.equal(getRingtonePreferencesStorageKey("user_1"), "callbuddy_ringtone_prefs_user_1");
  assert.equal(getRingtonePreferencesStorageKey(null), null);

  assert.deepEqual(loadRingtonePreferences("user_1", storage), DEFAULT_RINGTONE_PREFERENCES);

  const saved = saveRingtonePreferences(
    "user_1",
    { enabled: false, aiDistinctCadence: false, volume: 1.8 },
    storage
  );
  assert.deepEqual(saved, { enabled: false, aiDistinctCadence: false, volume: 1 });
  assert.deepEqual(loadRingtonePreferences("user_1", storage), saved);

  // Other account remains unaffected at defaults
  assert.deepEqual(loadRingtonePreferences("user_2", storage), DEFAULT_RINGTONE_PREFERENCES);

  // Corrupt JSON fails safe back to defaults
  storage.setItem("callbuddy_ringtone_prefs_user_1", "{bad-json");
  assert.deepEqual(loadRingtonePreferences("user_1", storage), DEFAULT_RINGTONE_PREFERENCES);

  const clampedLow = saveRingtonePreferences("user_2", { volume: -0.5 }, storage);
  assert.equal(clampedLow.volume, 0);

  // Explicit null disables storage fallback cleanly while omitted uses fallback cleanly when window absent
  assert.deepEqual(loadRingtonePreferences("user_1", null), DEFAULT_RINGTONE_PREFERENCES);
  assert.deepEqual(loadRingtonePreferences("user_1"), DEFAULT_RINGTONE_PREFERENCES);

  // Bug 5: New user records initialize enabled by default; returning explicit disabled preferences remain preserved
  const freshUserPrefs = ensureRingtonePreferencesInitialized("brand_new_user", storage);
  assert.deepEqual(freshUserPrefs, { enabled: true, aiDistinctCadence: true, volume: 0.7 });
  assert.deepEqual(
    JSON.parse(storage.getItem("callbuddy_ringtone_prefs_brand_new_user")),
    DEFAULT_RINGTONE_PREFERENCES
  );

  saveRingtonePreferences("brand_new_user", { enabled: false, volume: 0.3 }, storage);
  const returningPrefs = ensureRingtonePreferencesInitialized("brand_new_user", storage);
  assert.equal(returningPrefs.enabled, false);
  assert.equal(returningPrefs.volume, 0.3);
  assert.equal(returningPrefs.aiDistinctCadence, true);
});

test("titleAlertManager restores original title and respects prefers-reduced-motion", () => {
  const timers = createFakeTimerHarness();
  const doc = { title: "CallBuddy AI" };

  const animated = createIncomingCallTitleManager({
    doc,
    matchMediaFn: () => ({ matches: false }),
    intervalMs: 1000,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });

  animated.start({ callerType: "ai" });
  assert.equal(doc.title, "Incoming AI Call - CallBuddy AI");
  timers.advanceBy(1000);
  assert.equal(doc.title, "CallBuddy AI");
  timers.advanceBy(1000);
  assert.equal(doc.title, "Incoming AI Call - CallBuddy AI");
  animated.stop();
  assert.equal(doc.title, "CallBuddy AI");
  assert.equal(timers.activeCount(), 0);
  animated.destroy();

  // Reduced motion: static non-blinking alert title, zero interval timers
  const docReduced = { title: "CallBuddy AI" };
  const reduced = createIncomingCallTitleManager({
    doc: docReduced,
    matchMediaFn: () => ({ matches: true }),
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  reduced.start({ callerType: "human" });
  assert.equal(docReduced.title, "Incoming Call - CallBuddy AI");
  assert.equal(timers.activeCount(), 0);
  reduced.destroy();
  assert.equal(docReduced.title, "CallBuddy AI");
});

test("ringtoneManager uses human vs distinct AI cadences, is idempotent, and swaps cleanly on overlap", async (t) => {
  const timers = createFakeTimerHarness();
  const storage = createMemoryStorage();
  const ctx = createMockAudioContext({ initialState: "running" });

  const rm = createRingtoneManager({
    userId: "u_callee",
    storage,
    win: null,
    createAudioContextFn: () => ctx,
    nowFn: timers.nowFn,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  t.after(() => rm.destroy());

  await rm.startIncoming({ callId: "call_h1", callerType: "human" });
  assert.equal(rm.getState().playbackStatus, RINGTONE_STATUS.PLAYING);
  const humanOscs = [...ctx.getCreatedOscillators()];
  const humanFreqs = humanOscs.map((o) => o.frequency.value);
  assert.ok(humanFreqs.includes(349.23) && humanFreqs.includes(440) && humanFreqs.includes(523.25));
  const countBeforeDup = humanOscs.length;

  // Duplicate startIncoming for same callId is idempotent
  await rm.startIncoming({ callId: "call_h1", callerType: "human" });
  assert.equal(ctx.getCreatedOscillators().length, countBeforeDup);

  // Overlapping incoming AI call stops ALL previous oscillators cleanly before starting AI shimmer variation
  await rm.startIncoming({ callId: "call_ai2", callerType: "ai" });
  assert.equal(rm.getState().activeCallId, "call_ai2");
  assert.ok(humanOscs.every((o) => o.disconnected === true));
  const allFreqs = ctx.getCreatedOscillators().map((o) => o.frequency.value);
  assert.ok(allFreqs.includes(659.25) && allFreqs.includes(698.46));

  rm.stop();
  assert.equal(rm.getState().playbackStatus, RINGTONE_STATUS.IDLE);
  assert.equal(timers.activeCount(), 0);
  rm.destroy();
  assert.equal(ctx.isClosed(), true);
});

test("ringtoneSynth fades out playing nodes without premature disconnect and stops future pulses immediately", (t) => {
  const timers = createFakeTimerHarness();
  const storage = createMemoryStorage();
  const ctx = createMockAudioContext({ initialState: "running", manualOnended: true });

  const rm = createRingtoneManager({
    userId: "u_fade",
    storage,
    win: null,
    createAudioContextFn: () => ctx,
    nowFn: timers.nowFn,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  t.after(() => rm.destroy());

  rm.startIncoming({ callId: "call_fade", callerType: "human" });
  const oscs = ctx.getCreatedOscillators();
  const playingOscs = oscs.filter((o) => o.startedAt <= ctx.currentTime);
  const futureOscs = oscs.filter((o) => o.startedAt > ctx.currentTime);
  assert.ok(playingOscs.length >= 2);
  assert.ok(futureOscs.length >= 2);

  // Non-immediate stop ramps playing nodes down and defers disconnect until onended
  rm.stop({ immediate: false });
  assert.ok(playingOscs.every((o) => o.disconnected === false && o.stoppedAt > ctx.currentTime));
  assert.ok(futureOscs.every((o) => o.disconnected === true && o.stoppedAt === ctx.currentTime));

  // Verify fade-out ramp values were scheduled
  const playingGains = ctx.getCreatedGains().slice(1, 1 + playingOscs.length);
  assert.ok(playingGains.every((g) => g.gain.ramps.some((r) => r.v === 0.0001)));

  // Trigger onended completes deferred disconnect cleanly
  for (const osc of playingOscs) osc.triggerEnded();
  assert.ok(playingOscs.every((o) => o.disconnected === true));

  // Verify 80ms fallback cleanup timer disconnects nodes when onended never fires
  const beforeFallbackCount = ctx.getCreatedOscillators().length;
  rm.startIncoming({ callId: "call_fade_fallback", callerType: "human" });
  const fallbackOscs = ctx.getCreatedOscillators().slice(beforeFallbackCount);
  const fallbackPlaying = fallbackOscs.filter((o) => o.startedAt <= ctx.currentTime);
  rm.stop({ immediate: false });
  assert.ok(fallbackPlaying.every((o) => o.disconnected === false));
  timers.advanceBy(100);
  assert.ok(fallbackPlaying.every((o) => o.disconnected === true));
});

test("ringtoneManager async resume() cancellation guard ignores aborted/replaced incoming attempts", async (t) => {
  const timers = createFakeTimerHarness();
  const storage = createMemoryStorage();
  let resolveResume;
  const deferredCtx = createMockAudioContext({ initialState: "suspended" });
  deferredCtx.resume = () =>
    new Promise((resolve) => {
      deferredCtx.resumeCalled += 1;
      resolveResume = () => {
        deferredCtx.state = "running";
        resolve();
      };
    });

  const rm = createRingtoneManager({
    userId: "u_race",
    storage,
    win: null,
    createAudioContextFn: () => deferredCtx,
    nowFn: timers.nowFn,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  t.after(() => rm.destroy());

  const startPromise = rm.startIncoming({ callId: "call_race_1", callerType: "human" });
  assert.equal(deferredCtx.resumeCalled, 1);

  // Stop arrives before slow resume() finishes
  rm.stop({ reason: "resolved" });
  resolveResume();
  await startPromise;

  assert.equal(rm.getState().playbackStatus, RINGTONE_STATUS.IDLE);
  assert.equal(rm.getState().isPlaying, false);
  assert.equal(deferredCtx.getCreatedOscillators().length, 0);
});

test("ringtoneManager handles blocked autoplay, resumes via user gesture, and handles missing AudioContext", async (t) => {
  const timers = createFakeTimerHarness();
  const storage = createMemoryStorage();
  let allowResume = false;

  const suspendedCtx = createMockAudioContext({
    initialState: "suspended",
    resumeSucceeds: true,
  });
  suspendedCtx.resume = async () => {
    suspendedCtx.resumeCalled += 1;
    if (!allowResume) {
      throw new Error("NotAllowedError");
    }
    suspendedCtx.state = "running";
  };

  const rm = createRingtoneManager({
    userId: "u_blocked",
    storage,
    win: null,
    createAudioContextFn: () => suspendedCtx,
    nowFn: timers.nowFn,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  t.after(() => rm.destroy());

  await rm.startIncoming({ callId: "call_blk_1", callerType: "human" });
  assert.equal(rm.getState().playbackStatus, RINGTONE_STATUS.BLOCKED);
  assert.equal(rm.getState().autoplayBlocked, true);
  assert.equal(suspendedCtx.getCreatedOscillators().length, 0);

  // Preference update while blocked still updates preferences AND notifies subscribers cleanly
  const emittedStates = [];
  const unsub = rm.subscribe((snap) => emittedStates.push(snap));
  const afterPref = rm.updatePreferences({ volume: 0.4 });
  assert.equal(afterPref.preferences.volume, 0.4);
  assert.equal(afterPref.playbackStatus, RINGTONE_STATUS.BLOCKED);
  assert.equal(emittedStates.at(-1)?.preferences.volume, 0.4);
  unsub();

  // Explicit user gesture unlocks and immediately plays still-active incoming call
  allowResume = true;
  const unlockRes = await rm.primeFromUserGesture();
  assert.equal(unlockRes.ok, true);
  assert.equal(rm.getState().playbackStatus, RINGTONE_STATUS.PLAYING);
  assert.equal(rm.getState().autoplayBlocked, false);
  assert.ok(suspendedCtx.getCreatedOscillators().length > 0);
  rm.destroy();

  // Missing Web Audio API degrades safely without throwing
  const noAudioRm = createRingtoneManager({
    userId: "u_noaudio",
    storage,
    win: {},
    nowFn: timers.nowFn,
  });
  t.after(() => noAudioRm.destroy());
  await noAudioRm.startIncoming({ callId: "call_unsupported", callerType: "ai" });
  assert.equal(noAudioRm.getState().playbackStatus, RINGTONE_STATUS.UNSUPPORTED);
  assert.equal(noAudioRm.getState().autoplayBlocked, false);
  noAudioRm.destroy();
});

test("ringtoneManager multi-tab coordination enforces single ringer, handles mid-ring tab_closed takeover, heartbeat, tie-break & poisoned lock", async (t) => {
  const timers = createFakeTimerHarness();
  const storage = createMemoryStorage();
  const bus = createBroadcastBus();
  const ctx1 = createMockAudioContext();
  const ctx2 = createMockAudioContext();

  const tab1 = createRingtoneManager({
    userId: "u_multi",
    tabId: "tab_a_first",
    storage,
    win: null,
    createAudioContextFn: () => ctx1,
    createBroadcastChannelFn: bus,
    nowFn: timers.nowFn,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  const tab2 = createRingtoneManager({
    userId: "u_multi",
    tabId: "tab_b_second",
    storage,
    win: null,
    createAudioContextFn: () => ctx2,
    createBroadcastChannelFn: bus,
    nowFn: timers.nowFn,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  t.after(() => {
    tab1.destroy();
    tab2.destroy();
  });

  await tab1.startIncoming({ callId: "call_mt_1", callerType: "human" });
  await tab2.startIncoming({ callId: "call_mt_1", callerType: "human" });

  assert.equal(tab1.getState().playbackStatus, RINGTONE_STATUS.PLAYING);
  assert.equal(tab2.getState().playbackStatus, RINGTONE_STATUS.SUPPRESSED_BY_OTHER_TAB);
  assert.equal(tab2.getState().suppressedByOtherTab, true);
  assert.equal(ctx2.getCreatedOscillators().length, 0);

  const initialBeat = JSON.parse(storage.getItem("callbuddy_ringtone_lock_u_multi")).heartbeatAt;
  // Heartbeats keep tab1's lock healthy past initial stale window and renew storage timestamp
  timers.advanceBy(2000);
  timers.advanceBy(2000);
  timers.advanceBy(2000);
  assert.equal(tab1.getState().playbackStatus, RINGTONE_STATUS.PLAYING);
  const renewedLock = JSON.parse(storage.getItem("callbuddy_ringtone_lock_u_multi"));
  assert.equal(renewedLock.heartbeatAt, timers.nowFn());
  assert.ok(renewedLock.heartbeatAt > initialBeat);

  // Owner tab closes mid-ring -> suppressed tab2 takes over immediately for the same active call
  tab1.destroy();
  assert.equal(tab2.getState().playbackStatus, RINGTONE_STATUS.PLAYING);
  assert.ok(ctx2.getCreatedOscillators().length > 0);
  tab2.stop();

  // Poisoned far-future timestamp in storage is ignored rather than permanently suppressing tabs
  storage.setItem(
    "callbuddy_ringtone_lock_u_multi",
    JSON.stringify({
      tabId: "evil_tab",
      callId: "call_mt_poison",
      heartbeatAt: timers.nowFn() + 86_400_000,
    })
  );
  await tab2.startIncoming({ callId: "call_mt_poison", callerType: "human" });
  assert.equal(tab2.getState().playbackStatus, RINGTONE_STATUS.PLAYING);
  tab2.stop();

  // Simulate crashed dead tab leaving stale lock in localStorage
  storage.setItem(
    "callbuddy_ringtone_lock_u_multi",
    JSON.stringify({
      tabId: "dead_crashed_tab",
      callId: "call_mt_3",
      heartbeatAt: timers.nowFn() - (RINGTONE_LOCK_STALE_MS + 500),
    })
  );
  await tab2.startIncoming({ callId: "call_mt_3", callerType: "human" });
  assert.equal(tab2.getState().playbackStatus, RINGTONE_STATUS.PLAYING);
});

test("ringtoneManager preview, blocked preview unlock, incoming collision, and user switch work safely", async (t) => {
  const timers = createFakeTimerHarness();
  const storage = createMemoryStorage();
  let allowResume = false;
  const ctx = createMockAudioContext({ initialState: "suspended" });
  ctx.resume = async () => {
    if (!allowResume) throw new Error("NotAllowedError");
    ctx.state = "running";
  };

  const rm = createRingtoneManager({
    userId: "u_one",
    storage,
    win: null,
    createAudioContextFn: () => ctx,
    nowFn: timers.nowFn,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  t.after(() => rm.destroy());

  // Blocked preview sets autoplayBlocked, then primeFromUserGesture clears it cleanly
  const blockedPreview = await rm.startPreview({ callerType: "human" });
  assert.equal(blockedPreview.ok, false);
  assert.equal(rm.getState().autoplayBlocked, true);
  allowResume = true;
  await rm.primeFromUserGesture();
  assert.equal(rm.getState().autoplayBlocked, false);
  assert.equal(rm.getState().playbackStatus, RINGTONE_STATUS.IDLE);
  assert.equal(rm.getState().mode, "idle");

  // Preview succeeds and auto-stops after previewDurationMs
  const previewRes = await rm.startPreview({ callerType: "ai" });
  assert.equal(previewRes.ok, true);
  assert.equal(rm.getState().mode, "preview");
  assert.equal(rm.getState().isPlaying, true);
  timers.advanceBy(2500);
  assert.equal(rm.getState().isPlaying, false);
  assert.equal(rm.getState().mode, "idle");

  // Disabling preferences stops active preview too
  await rm.startPreview({ callerType: "human" });
  assert.equal(rm.getState().isPlaying, true);
  rm.updatePreferences({ enabled: false, volume: 0.25 });
  assert.equal(rm.getState().isPlaying, false);

  // Switch user -> restores enabled defaults, blocks preview during active incoming call, stops on setUserId
  rm.setUserId("u_two");
  assert.equal(rm.getState().preferences.enabled, true);
  assert.equal(rm.getState().preferences.volume, 0.7);
  await rm.startIncoming({ callId: "call_u2", callerType: "human" });
  assert.equal(rm.getState().isPlaying, true);
  const blockedByIncoming = await rm.startPreview({ callerType: "human" });
  assert.equal(blockedByIncoming.ok, false);
  assert.equal(blockedByIncoming.reason, "incoming_call_active");
  rm.setUserId("u_three");
  assert.equal(rm.getState().isPlaying, false);
  assert.equal(rm.getState().playbackStatus, RINGTONE_STATUS.IDLE);
});

test("callStudioController starts ringtone/title ONLY on incoming calls and stops cleanly on all terminal outcomes", async (t) => {
  const timers = createFakeTimerHarness();
  const storage = createMemoryStorage();
  const doc = { title: "CallBuddy AI" };
  const ctx = createMockAudioContext();
  const socket = createMockSocket();

  const ringtoneManager = createRingtoneManager({
    userId: "u_callee",
    storage,
    win: null,
    createAudioContextFn: () => ctx,
    nowFn: timers.nowFn,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  const titleManager = createIncomingCallTitleManager({
    doc,
    matchMediaFn: () => ({ matches: true }),
  });

  const controller = createCallStudioController({
    getAuthToken: () => "tok",
    getCurrentUser: () => ({ id: "u_callee", displayTag: "@callee" }),
    socket,
    fetchFn: async () => ({
      ok: true,
      json: async () => ({ device: { deviceId: "web_test" } }),
    }),
    storage,
    rtcClientFactory: createStubRtcFactory(),
    ringtoneManager,
    titleManager,
    nowFn: timers.nowFn,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  t.after(() => {
    controller.destroy();
    ringtoneManager.destroy();
  });

  // 1. Outgoing call must NOT start ringtone or title alert
  socket.emit = (ev, payload, ack) => {
    if (ev === "call:invite") {
      ack?.({
        ok: true,
        call: { id: "out_1", callerId: "u_callee", calleeId: "u_other", status: "ringing" },
      });
    } else if (ev === "presence:register") {
      ack?.({ ok: true, deviceId: payload?.deviceId });
    } else if (ev === "call:reject") {
      ack?.({ ok: true, call: { id: payload?.callId, status: "rejected" } });
    } else if (ev === "call:accept") {
      ack?.({
        ok: true,
        call: { id: payload?.callId, callerId: "u_caller", calleeId: "u_callee", status: "accepted" },
      });
    }
  };
  await controller.initiateCall({ id: "u_other", tag: "other", displayTag: "@other" });
  assert.equal(controller.getState().callState, CALL_STATES.OUTGOING);
  assert.equal(ringtoneManager.getState().isPlaying, false);
  assert.equal(doc.title, "CallBuddy AI");
  socket.trigger("call:cancelled", { callId: "out_1", status: "cancelled" });
  assert.equal(controller.getState().callState, CALL_STATES.IDLE);

  // 2. Incoming AI call starts AI ringtone & title alert; client watchdog stops it even without terminal socket event
  socket.trigger("call:incoming", {
    call: {
      id: "in_watchdog_1",
      callerType: "ai",
      callerId: null,
      calleeId: "u_callee",
      status: "ringing",
      expiresAt: new Date(timers.nowFn() + 8000).toISOString(),
    },
  });
  assert.equal(controller.getState().callState, CALL_STATES.INCOMING);
  assert.equal(ringtoneManager.getState().isPlaying, true);
  assert.equal(doc.title, "Incoming AI Call - CallBuddy AI");

  timers.advanceBy(8001);
  assert.equal(controller.getState().callState, CALL_STATES.IDLE);
  assert.equal(ringtoneManager.getState().isPlaying, false);
  assert.equal(doc.title, "CallBuddy AI");

  // 3. Answered on another device stops alerts cleanly
  socket.trigger("call:incoming", {
    call: { id: "in_other_dev", callerId: "u_caller", calleeId: "u_callee", status: "ringing" },
  });
  assert.equal(ringtoneManager.getState().isPlaying, true);
  socket.trigger("call:accepted", {
    call: { id: "in_other_dev", callerId: "u_caller", calleeId: "u_callee", status: "accepted" },
  });
  assert.equal(ringtoneManager.getState().isPlaying, false);
  assert.equal(doc.title, "CallBuddy AI");

  // 4. Local reject stops alerts immediately
  socket.trigger("call:incoming", {
    call: { id: "in_reject", callerId: "u_caller", calleeId: "u_callee", status: "ringing" },
  });
  assert.equal(ringtoneManager.getState().isPlaying, true);
  void controller.rejectIncomingCall("declined");
  assert.equal(ringtoneManager.getState().isPlaying, false);
  assert.equal(doc.title, "CallBuddy AI");
  socket.trigger("call:rejected", { callId: "in_reject", status: "rejected" });

  // 5. Local accept, remote call:cancelled, call:ended, and call:error CALL_EXPIRED all stop alerts immediately
  socket.trigger("call:incoming", {
    call: { id: "in_accept_local", callerId: "u_caller", calleeId: "u_callee", status: "ringing" },
  });
  assert.equal(ringtoneManager.getState().isPlaying, true);
  assert.equal(doc.title, "Incoming Call - CallBuddy AI");
  await controller.acceptIncomingCall();
  assert.equal(ringtoneManager.getState().isPlaying, false);
  assert.equal(doc.title, "CallBuddy AI");
  socket.trigger("call:ended", { callId: "in_accept_local", status: "ended" });

  socket.trigger("call:incoming", {
    call: { id: "in_remote_cancel", callerId: "u_caller", calleeId: "u_callee", status: "ringing" },
  });
  assert.equal(ringtoneManager.getState().isPlaying, true);
  socket.trigger("call:cancelled", { callId: "in_remote_cancel", status: "cancelled" });
  assert.equal(ringtoneManager.getState().isPlaying, false);
  assert.equal(doc.title, "CallBuddy AI");

  socket.trigger("call:incoming", {
    call: { id: "in_call_expired", callerId: "u_caller", calleeId: "u_callee", status: "ringing" },
  });
  assert.equal(ringtoneManager.getState().isPlaying, true);
  socket.trigger("call:error", { callId: "in_call_expired", code: "CALL_EXPIRED" });
  assert.equal(ringtoneManager.getState().isPlaying, false);
  assert.equal(doc.title, "CallBuddy AI");

  // 6. Short disconnect during incoming stops audio while preserving reconnect re-delivery
  socket.trigger("call:incoming", {
    call: { id: "in_disc", callerId: "u_caller", calleeId: "u_callee", status: "ringing" },
  });
  assert.equal(ringtoneManager.getState().isPlaying, true);
  socket.trigger("disconnect");
  assert.equal(controller.getState().callState, CALL_STATES.ERROR);
  assert.equal(ringtoneManager.getState().isPlaying, false);
  assert.equal(doc.title, "CallBuddy AI");

  socket.connected = true;
  socket.trigger("connect");
  socket.trigger("call:incoming", {
    call: { id: "in_disc", callerId: "u_caller", calleeId: "u_callee", status: "ringing" },
  });
  assert.equal(controller.getState().callState, CALL_STATES.INCOMING);
  assert.equal(ringtoneManager.getState().isPlaying, true);

  // 7. Destroy cleanly stops ringtone, title alert, and timers
  controller.destroy();
  assert.equal(ringtoneManager.getState().isPlaying, false);
  assert.equal(doc.title, "CallBuddy AI");
  ringtoneManager.destroy();
});

test("computeIncomingWatchdogDelayMs enforces safe min, max, and fallback bounds", () => {
  const now = 1_000_000;
  assert.equal(computeIncomingWatchdogDelayMs(null, now), INCOMING_WATCHDOG_FALLBACK_MS);
  assert.equal(computeIncomingWatchdogDelayMs("not-a-date", now), INCOMING_WATCHDOG_FALLBACK_MS);
  assert.equal(computeIncomingWatchdogDelayMs(now - 5000, now), INCOMING_WATCHDOG_MIN_MS);
  assert.equal(computeIncomingWatchdogDelayMs(now + 600_000, now), INCOMING_WATCHDOG_MAX_MS);
  assert.equal(computeIncomingWatchdogDelayMs(now + 22_000, now), 22_000);
});

test("audioOutputPreference persists per CallBuddy account and isolates accounts cleanly", () => {
  const storage = createMemoryStorage();
  assert.equal(getAudioOutputStorageKey(""), null);
  assert.equal(loadAudioOutputPreference("", storage), "");
  assert.equal(loadAudioOutputPreference("u_alpha", storage), "");
  assert.equal(getAudioOutputStorageKey("u_alpha"), "callbuddy_audio_output_v1:u_alpha");

  saveAudioOutputPreference("", "should_not_persist", storage);
  assert.equal(storage.dump().size, 0);

  saveAudioOutputPreference("u_alpha", "speaker_usb_1", storage);
  saveAudioOutputPreference("u_beta", "headset_bt_2", storage);

  assert.equal(loadAudioOutputPreference("u_alpha", storage), "speaker_usb_1");
  assert.equal(loadAudioOutputPreference("u_beta", storage), "headset_bt_2");

  saveAudioOutputPreference("u_alpha", "", storage);
  assert.equal(loadAudioOutputPreference("u_alpha", storage), "");
  assert.equal(loadAudioOutputPreference("u_beta", storage), "headset_bt_2");
});

test("Phase 4 premium ringtone synth wires DynamicsCompressor, falls back cleanly, and cleans up", () => {
  const compressors = [];
  const connectedDestinations = [];
  const disconnectedNodes = [];
  const oscillators = [];
  const synth = createRingtoneSynth({
    initialVolume: 1.5,
    createAudioContextFn: () => ({
      state: "running",
      currentTime: 2,
      destination: { id: "speakers" },
      createGain() {
        const gainNode = {
          gain: {
            value: 0.7,
            setValueAtTime() {},
            linearRampToValueAtTime() {},
            exponentialRampToValueAtTime() {},
            cancelScheduledValues() {},
          },
          connect(target) {
            connectedDestinations.push({ from: "gain", target });
          },
          disconnect() {
            disconnectedNodes.push(gainNode);
          },
        };
        return gainNode;
      },
      createDynamicsCompressor() {
        const node = {
          threshold: { setValueAtTime() {} },
          knee: { setValueAtTime() {} },
          ratio: { setValueAtTime() {} },
          attack: { setValueAtTime() {} },
          release: { setValueAtTime() {} },
          connect(target) {
            connectedDestinations.push({ from: "compressor", target });
          },
          disconnect() {
            disconnectedNodes.push(node);
          },
        };
        compressors.push(node);
        return node;
      },
      createOscillator() {
        const osc = {
          type: "sine",
          frequency: { setValueAtTime() {} },
          onended: null,
          connect() {},
          disconnect() {},
          start() {},
          stop() {},
        };
        oscillators.push(osc);
        return osc;
      },
      close() {},
    }),
  });

  const ctx = synth.ensureAudioContext();
  assert.ok(ctx);
  assert.equal(compressors.length, 1);
  assert.equal(connectedDestinations[0].from, "gain");
  assert.equal(connectedDestinations[0].target, compressors[0]);
  assert.equal(connectedDestinations[1].from, "compressor");
  assert.equal(connectedDestinations[1].target, ctx.destination);

  synth.playCadenceCycle("ai", true);
  // 6 notes * 4 harmonic partials each = 24 oscillators (0.5x warm body, 1x fundamental, 2x octave, 3x sparkle)
  assert.equal(oscillators.length, 24);
  synth.setVolume(0);
  synth.stopAllNodes({ immediate: true });
  synth.destroy();
  assert.ok(disconnectedNodes.includes(compressors[0]));

  // Fallback when createDynamicsCompressor throws mid-wiring disconnects & connects directly
  const fallbackTargets = [];
  const fallbackSynth = createRingtoneSynth({
    createAudioContextFn: () => ({
      state: "running",
      currentTime: 0,
      destination: { id: "direct_speakers" },
      createGain() {
        return {
          gain: { setValueAtTime() {} },
          connect(t) {
            fallbackTargets.push(t);
          },
          disconnect() {},
        };
      },
      createDynamicsCompressor() {
        return {
          connect() {
            throw new Error("compressor unsupported");
          },
          disconnect() {},
        };
      },
      createOscillator() {
        return { connect() {}, disconnect() {}, start() {}, stop() {} };
      },
    }),
  });
  assert.ok(fallbackSynth.ensureAudioContext());
  assert.equal(fallbackTargets.at(-1).id, "direct_speakers");
  fallbackSynth.destroy();
});

test("Phase 5 & 6: transient read failure preserves ringtone opt-out, hung ctx.resume() unblocks to BLOCKED, suspended/closed context recovers, and duplicate incoming rings safely", async () => {
  // 1. Transient storage read failure must not overwrite persisted enabled: false on partial volume patch
  let backingRaw = JSON.stringify({ enabled: false, aiDistinctCadence: false, volume: 0.8 });
  let throwRead = false;
  const writes = [];
  const flakyStorage = {
    getItem() {
      if (throwRead) throw new Error("Transient storage read lock");
      return backingRaw;
    },
    setItem(_k, v) {
      writes.push(v);
      backingRaw = v;
    },
  };
  throwRead = true;
  saveRingtonePreferences("u_prefs_safe", { volume: 0.45 }, flakyStorage);
  assert.equal(writes.length, 0, "Transient read failure must fail closed without overwriting stored enabled:false");
  throwRead = false;
  assert.equal(loadRingtonePreferences("u_prefs_safe", flakyStorage).enabled, false);

  // 2. Hung ctx.resume() resolves false after bounded 150ms timeout -> BLOCKED + autoplayBlocked = true
  let ctxCount = 0;
  let currentCtx = null;
  const mgr = createRingtoneManager({
    userId: "u_ring_p6",
    storage: createMemoryStorage(),
    win: {
      addEventListener() {},
      removeEventListener() {},
      document: { title: "CallBuddy AI" },
    },
    createAudioContextFn: () => {
      ctxCount += 1;
      currentCtx = {
        state: "suspended",
        currentTime: 0,
        destination: {},
        resume() {
          // Hang indefinitely when suspended outside gesture
          return new Promise(() => {});
        },
        close() {
          this.state = "closed";
          return Promise.resolve();
        },
        createGain() {
          return { gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {} }, connect() {}, disconnect() {} };
        },
        createOscillator() {
          return { frequency: { setValueAtTime() {} }, connect() {}, disconnect() {}, start() {}, stop() {} };
        },
      };
      return currentCtx;
    },
  });

  mgr.startIncoming({ callId: "call_hang_1", callerType: "human" });
  await new Promise((r) => setTimeout(r, 190));
  assert.equal(mgr.getState().playbackStatus, RINGTONE_STATUS.BLOCKED);
  assert.equal(mgr.getState().autoplayBlocked, true);
  assert.equal(mgr.getState().audioUnlocked, false);

  // Duplicate callId while ringing stays in single session without resetting state
  mgr.startIncoming({ callId: "call_hang_1", callerType: "human" });

  // 3. Re-enabling via live resume recovers from BLOCKED -> PLAYING, and later OS suspend updates isAudioUnlocked() live
  currentCtx.resume = async function () {
    this.state = "running";
  };
  const primeRes = await mgr.primeFromUserGesture();
  assert.equal(primeRes.ok, true);
  assert.equal(mgr.getState().playbackStatus, RINGTONE_STATUS.PLAYING);
  assert.equal(mgr.getState().audioUnlocked, true);

  currentCtx.state = "suspended";
  assert.equal(mgr.getState().audioUnlocked, false);

  // 4. Closed context recreates cleanly on next primeFromUserGesture
  currentCtx.state = "closed";
  await mgr.primeFromUserGesture();
  assert.equal(ctxCount, 2);

  mgr.destroy();
});
