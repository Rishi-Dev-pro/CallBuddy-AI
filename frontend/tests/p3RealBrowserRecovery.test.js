import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build as viteBuild } from "vite";
import { io as ioClient } from "socket.io-client";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function findLocalChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function stubMethods(target, overrides) {
  const originals = [];
  for (const [key, fn] of Object.entries(overrides)) {
    if (typeof fn !== "function") continue;
    const hadOwn = Object.prototype.hasOwnProperty.call(target, key);
    originals.push({ key, hadOwn, value: target[key] });
    target[key] = fn;
  }
  return () => {
    for (const entry of originals) {
      if (entry.hadOwn) {
        target[entry.key] = entry.value;
      } else {
        delete target[entry.key];
      }
    }
  };
}

function createInMemoryStore(initialDocs = []) {
  const map = new Map();
  let seq = 1;

  function attachDocMethods(doc) {
    const wrapped = {
      ...doc,
      async save() {
        map.set(String(this._id), { ...this });
        return this;
      },
      toObject() {
        const copy = { ...this };
        delete copy.save;
        delete copy.toObject;
        return copy;
      },
    };
    return wrapped;
  }

  for (const doc of initialDocs) {
    map.set(String(doc._id), { ...doc });
  }

  function match(doc, filter = {}) {
    for (const [key, cond] of Object.entries(filter)) {
      if (key === "$or") {
        if (!cond.some((sub) => match(doc, sub))) return false;
        continue;
      }
      const val = doc[key];
      if (cond && typeof cond === "object" && !Array.isArray(cond) && !(cond instanceof Date)) {
        if ("$in" in cond && !cond.$in.some((v) => String(v) === String(val))) return false;
        if ("$ne" in cond && String(val) === String(cond.$ne)) return false;
        if (
          "$gt" in cond &&
          !(cond.$gt instanceof Date
            ? val !== null && val !== undefined && new Date(val) > cond.$gt
            : typeof val === "number" && val > cond.$gt)
        ) {
          return false;
        }
        if (
          "$lte" in cond &&
          !(cond.$lte instanceof Date
            ? val !== null && val !== undefined && new Date(val) <= cond.$lte
            : typeof val === "number" && val <= cond.$lte)
        ) {
          return false;
        }
      } else if (cond === null) {
        if (val !== null && val !== undefined) return false;
      } else if (String(val) !== String(cond)) {
        return false;
      }
    }
    return true;
  }

  function wrapQuery(result) {
    let items = Array.isArray(result) ? result.map((d) => attachDocMethods(d)) : result ? [attachDocMethods(result)] : [];
    const chain = {
      select() {
        return chain;
      },
      sort() {
        return chain;
      },
      limit(n) {
        items = items.slice(0, n);
        return chain;
      },
      lean() {
        return chain;
      },
      async exec() {
        return Array.isArray(result) ? items : items[0] || null;
      },
      then(resolve, reject) {
        return this.exec().then(resolve, reject);
      },
    };
    return chain;
  }

  return {
    map,
    find(filter = {}) {
      return wrapQuery(Array.from(map.values()).filter((d) => match(d, filter)));
    },
    findOne(filter = {}) {
      const found = Array.from(map.values()).find((d) => match(d, filter)) || null;
      return wrapQuery(found);
    },
    findById(id) {
      return wrapQuery(map.get(String(id)) || null);
    },
    async create(payload) {
      const id = payload?._id ? String(payload._id) : `507f1f77bcf86cd79944${String(seq++).padStart(4, "0")}`;
      const doc = { ...payload, _id: id, createdAt: payload?.createdAt || new Date() };
      map.set(id, doc);
      return attachDocMethods(doc);
    },
    async findOneAndUpdate(filter, update) {
      const target = Array.from(map.values()).find((d) => match(d, filter)) || null;
      if (!target) return null;
      if (update?.$set) Object.assign(target, update.$set);
      map.set(String(target._id), target);
      return attachDocMethods(target);
    },
    async updateOne(filter, update) {
      const target = Array.from(map.values()).find((d) => match(d, filter)) || null;
      if (!target) return { matchedCount: 0, modifiedCount: 0 };
      if (update?.$set) Object.assign(target, update.$set);
      map.set(String(target._id), target);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async updateMany(filter, update) {
      let modifiedCount = 0;
      for (const [id, d] of map.entries()) {
        if (match(d, filter)) {
          if (update?.$set) Object.assign(d, update.$set);
          map.set(id, d);
          modifiedCount += 1;
        }
      }
      return { matchedCount: modifiedCount, modifiedCount };
    },
  };
}

async function waitForCondition(predicate, { timeoutMs = 15000, intervalMs = 50, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

test(
  "P3 real product-stack integration: two sandboxed Chrome browsers execute callStudioController + oneToOneCallRtc over real Socket.IO with disconnect recovery & sibling rejection",
  { timeout: 60000 },
  async (t) => {
    const chromeBin = findLocalChromeBinary();
    if (!chromeBin) {
      t.skip("No local Chrome/Chromium binary available");
      return;
    }

    const prevJwtSecret = process.env.JWT_SECRET;
    const prevStunUrls = process.env.RTC_STUN_URLS;
    process.env.JWT_SECRET = "test_jwt_secret_for_p3_browser_integration_32!";
    process.env.RTC_STUN_URLS = "stun:127.0.0.1:19302";

    const require = createRequire(import.meta.url);
    const backend = require("../../backend/server.js");
    const User = require("../../backend/models/User.js");
    const Device = require("../../backend/models/Device.js");
    const CallSession = require("../../backend/models/CallSession.js");
    const PushSubscription = require("../../backend/models/PushSubscription.js");
    const AiCallPreferences = require("../../backend/models/AiCallPreferences.js");

    const aliceId = "507f1f77bcf86cd799440101";
    const bobId = "507f1f77bcf86cd799440102";
    const bobSiblingDeviceId = "sib_bob_p3_dev2";

    const restorers = [];
    let tempDir = null;
    let uiServer = null;
    let aliceProc = null;
    let bobProc = null;
    let siblingSocket = null;
    let startedBackendServer = false;

    try {
      const aliceToken = backend.createToken(aliceId);
      const bobToken = backend.createToken(bobId);

      const userStore = createInMemoryStore([
        { _id: aliceId, name: "Alice", tag: "alice", email: "alice@example.com" },
        { _id: bobId, name: "Bob", tag: "bob", email: "bob@example.com" },
      ]);
      const deviceStore = createInMemoryStore([
        { _id: "507f1f77bcf86cd799440202", userId: bobId, deviceId: bobSiblingDeviceId, platform: "web", isActive: true },
      ]);
      const callStore = createInMemoryStore();
      const pushStore = createInMemoryStore();
      const prefStore = createInMemoryStore();

      restorers.push(
        stubMethods(User, userStore),
        stubMethods(Device, deviceStore),
        stubMethods(CallSession, callStore),
        stubMethods(PushSubscription, pushStore),
        stubMethods(AiCallPreferences, prefStore)
      );

      backend.presenceRegistry.clear();
      backend.ownedAcceptedCallSessions.clear();
      backend.callInviteRateLimits.clear();
      backend.callSignalRateLimits.clear();

      // Build real CallStudioController + oneToOneCallRtc + socket.io-client bundle into temp directory
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "callbuddy-p3-stack-"));
      const buildDir = path.join(tempDir, "dist");
      const entryFile = path.join(tempDir, "entry.js");
      const chromeDirAlice = path.join(tempDir, "chrome-alice");
      const chromeDirBob = path.join(tempDir, "chrome-bob");
      fs.mkdirSync(chromeDirAlice, { recursive: true });
      fs.mkdirSync(chromeDirBob, { recursive: true });

      fs.writeFileSync(
        entryFile,
        [
          `import { io } from ${JSON.stringify(path.resolve(__dirname, "../node_modules/socket.io-client/dist/socket.io.esm.min.js"))};`,
          `import { CALL_STATES, createCallStudioController } from ${JSON.stringify(path.resolve(__dirname, "../src/services/callStudioController.js"))};`,
          `import { createOneToOneCallRtcClient } from ${JSON.stringify(path.resolve(__dirname, "../src/services/oneToOneCallRtc.js"))};`,
          `window.__CallBuddyP3 = { io, CALL_STATES, createCallStudioController, createOneToOneCallRtcClient };`,
        ].join("\n"),
        "utf8"
      );
      await viteBuild({
        root: tempDir,
        logLevel: "silent",
        build: {
          outDir: buildDir,
          emptyOutDir: true,
          minify: false,
          lib: {
            entry: entryFile,
            formats: ["es"],
            fileName: () => "p3-bundle.mjs",
          },
        },
      });

      const bundleCode = fs.readFileSync(path.join(buildDir, "p3-bundle.mjs"), "utf8");

      await new Promise((resolve) => backend.server.listen(0, "127.0.0.1", resolve));
      startedBackendServer = true;
      const backendPort = backend.server.address().port;
      const backendUrl = `http://127.0.0.1:${backendPort}`;

      const clientTelemetry = {
        alice: { events: [], state: null, stats: null, errors: [] },
        bob: { events: [], state: null, stats: null, errors: [] },
      };
      const queuedCommands = { alice: [], bob: [] };

      const makePageHtml = (role) => `<!doctype html>
<html>
<head><meta charset="utf-8"><title>CallBuddy P3 Integration (${role})</title></head>
<body>
<script type="module">
import "/p3-bundle.mjs";

const params = new URLSearchParams(location.search);
const role = params.get("role");
const backendUrl = params.get("backendUrl");
const token = params.get("token");
const userId = params.get("userId");
const displayTag = params.get("displayTag");

window.__livePcs = [];
const OriginalRTCPeerConnection = window.RTCPeerConnection;
window.RTCPeerConnection = class TrackedRTCPeerConnection extends OriginalRTCPeerConnection {
  constructor(config) {
    super(config);
    window.__livePcs.push(this);
  }
};

const { io, CALL_STATES, createCallStudioController } = window.__CallBuddyP3;
const socket = io(backendUrl, {
  transports: ["websocket"],
  reconnection: false,
  auth: { token },
});

const memStorageMap = new Map();
const memStorage = {
  getItem: (k) => (memStorageMap.has(k) ? memStorageMap.get(k) : null),
  setItem: (k, v) => memStorageMap.set(k, String(v)),
  removeItem: (k) => memStorageMap.delete(k),
};

const report = async (pathSuffix, payload) => {
  await fetch(pathSuffix, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }).catch(() => {});
};

async function collectStats() {
  const pc = window.__livePcs.at(-1);
  if (!pc) return { hasPc: false, packetsReceived: 0, connectionState: "none", iceConnectionState: "none" };
  let packetsReceived = 0;
  let bytesReceived = 0;
  try {
    for (const s of (await pc.getStats()).values()) {
      if (s.type === "inbound-rtp" && (s.kind || s.mediaType) === "audio") {
        packetsReceived += Number(s.packetsReceived || 0);
        bytesReceived += Number(s.bytesReceived || 0);
      }
    }
  } catch {
    // Ignore stats error if peer connection is closing
  }
  return {
    hasPc: true,
    pcCount: window.__livePcs.length,
    connectionState: pc.connectionState,
    iceConnectionState: pc.iceConnectionState,
    packetsReceived,
    bytesReceived,
  };
}

let lastSnapshotSig = "";
const controller = createCallStudioController({
  apiBaseUrl: backendUrl,
  getAuthToken: () => token,
  getCurrentUser: () => ({ id: userId, displayTag, name: displayTag }),
  socket,
  storage: memStorage,
  ringtoneManager: { getState: () => ({ playbackStatus: "idle" }), subscribe: () => () => {}, startIncoming() {}, stop() {}, destroy() {} },
  titleManager: { start() {}, stop() {} },
  notificationAdapter: { notifyIncomingCall() {}, closeIncomingNotification() {}, clearAll() {}, destroy() {} },
  onStateChange: (next) => {
    const sig = JSON.stringify({
      callState: next.callState,
      connectionStatus: next.connectionStatus,
      socketConnected: next.socketConnected,
      callId: next.activeCall?.id || null,
      notice: next.notice || "",
      callError: next.callError || "",
    });
    if (sig !== lastSnapshotSig) {
      lastSnapshotSig = sig;
      void report("/telemetry?role=" + role, {
        type: "state",
        state: JSON.parse(sig),
      });
    }
  },
});

async function handleCommand(cmd) {
  if (!cmd || !cmd.type) return;
  if (cmd.type === "startCall") {
    await controller.initiateCall({ id: cmd.targetUserId, displayTag: cmd.targetTag, name: "Bob" });
  } else if (cmd.type === "accept") {
    await controller.acceptIncomingCall();
  } else if (cmd.type === "dropSocket") {
    socket.io.engine.close();
  } else if (cmd.type === "reconnectSocket") {
    socket.connect();
  } else if (cmd.type === "hangup") {
    controller.hangupCall("hangup");
  } else if (cmd.type === "sampleStats") {
    const stats = await collectStats();
    const cur = controller.getState();
    await report("/telemetry?role=" + role, {
      type: "stats",
      reqId: cmd.reqId || "",
      stats,
      state: {
        callState: cur.callState,
        connectionStatus: cur.connectionStatus,
        socketConnected: cur.socketConnected,
        callId: cur.activeCall?.id || null,
      },
    });
  }
}

setInterval(async () => {
  try {
    const res = await fetch("/commands?role=" + role);
    const list = await res.json();
    for (const cmd of list) {
      await handleCommand(cmd);
    }
  } catch (err) {
    await report("/telemetry?role=" + role, { type: "error", message: String(err?.message || err) });
  }
}, 40);

window.addEventListener("error", (e) => {
  void report("/telemetry?role=" + role, { type: "error", message: String(e?.message || "window error") });
});
window.addEventListener("unhandledrejection", (e) => {
  void report("/telemetry?role=" + role, { type: "error", message: String(e?.reason?.message || e?.reason || "unhandled rejection") });
});
</script>
</body>
</html>`;

      uiServer = http.createServer(async (req, res) => {
        const parsed = new URL(req.url, "http://127.0.0.1");
        if (parsed.pathname === "/p3-bundle.mjs") {
          res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
          res.end(bundleCode);
          return;
        }
        if (parsed.pathname === "/") {
          const role = parsed.searchParams.get("role") || "unknown";
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(makePageHtml(role));
          return;
        }
        if (parsed.pathname === "/commands") {
          const role = parsed.searchParams.get("role");
          const batch = queuedCommands[role] ? queuedCommands[role].splice(0) : [];
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(batch));
          return;
        }
        if (parsed.pathname === "/telemetry" && req.method === "POST") {
          const role = parsed.searchParams.get("role");
          let body = "";
          for await (const ch of req) body += ch;
          const msg = JSON.parse(body || "{}");
          if (clientTelemetry[role]) {
            if (msg.type === "state") {
              clientTelemetry[role].state = msg.state;
              clientTelemetry[role].events.push(msg.state);
            } else if (msg.type === "stats") {
              clientTelemetry[role].stats = msg;
            } else if (msg.type === "error") {
              clientTelemetry[role].errors.push(msg.message);
            }
          }
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise((resolve) => uiServer.listen(0, "127.0.0.1", resolve));
      const uiPort = uiServer.address().port;

      function launchChrome(userDataDir, role, token, userId, displayTag) {
        const pageUrl =
          `http://127.0.0.1:${uiPort}/?role=${encodeURIComponent(role)}` +
          `&backendUrl=${encodeURIComponent(backendUrl)}` +
          `&token=${encodeURIComponent(token)}` +
          `&userId=${encodeURIComponent(userId)}` +
          `&displayTag=${encodeURIComponent(displayTag)}`;
        return spawn(
          chromeBin,
          [
            "--headless=new",
            "--no-first-run",
            "--no-default-browser-check",
            "--autoplay-policy=no-user-gesture-required",
            "--disable-gpu",
            "--disable-background-networking",
            "--allow-loopback-in-peer-connection",
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
            ...(process.platform === "win32" ? ["--in-process-gpu"] : []),
            `--user-data-dir=${userDataDir}`,
            pageUrl,
          ],
          { stdio: "ignore" }
        );
      }

      aliceProc = launchChrome(chromeDirAlice, "alice", aliceToken, aliceId, "@alice");
      bobProc = launchChrome(chromeDirBob, "bob", bobToken, bobId, "@bob");

      // Connect real authenticated sibling Socket.IO connection for Bob on device 2
      siblingSocket = ioClient(backendUrl, {
        transports: ["websocket"],
        reconnection: false,
        auth: { token: bobToken, deviceId: bobSiblingDeviceId },
      });
      await new Promise((resolve, reject) => {
        siblingSocket.once("connect", resolve);
        siblingSocket.once("connect_error", reject);
      });

      // Wait until both real Chrome controllers connect + register devices in presenceRegistry
      await waitForCondition(
        () =>
          clientTelemetry.alice.state?.socketConnected === true &&
          clientTelemetry.bob.state?.socketConnected === true &&
          backend.presenceRegistry.getUserPresence(aliceId)?.devices?.some((d) => !d.deviceId.startsWith("web_default:")) &&
          backend.presenceRegistry.getUserPresence(bobId)?.devices?.some((d) => !d.deviceId.startsWith("web_default:") && d.deviceId !== bobSiblingDeviceId),
        { timeoutMs: 15000, label: "Chrome Alice and Bob Socket.IO connect + device registration" }
      );

      // 1. Establish human call: Chrome Alice calls Bob, Chrome Bob accepts
      queuedCommands.alice.push({ type: "startCall", targetUserId: bobId, targetTag: "@bob" });
      await waitForCondition(() => clientTelemetry.bob.state?.callState === "incoming", {
        timeoutMs: 10000,
        label: "Chrome Bob receiving incoming call",
      });

      queuedCommands.bob.push({ type: "accept" });
      await waitForCondition(
        () =>
          clientTelemetry.alice.state?.callState === "connected" &&
          clientTelemetry.bob.state?.callState === "connected",
        { timeoutMs: 15000, label: "Both Chrome peers reaching CONNECTED after real WebRTC + call:media-connected" }
      );

      const callId = clientTelemetry.bob.state.callId;
      assert.ok(callId, "Active callId must be established");
      assert.equal(clientTelemetry.alice.state.callId, callId);

      // 2. Confirm exact server endpoint ownership
      const metaBefore = backend.ownedAcceptedCallSessions.get(callId);
      assert.ok(metaBefore, "Server must track accepted call session");
      assert.equal(metaBefore.mediaEstablished, true);
      assert.equal(metaBefore.endpoints.callee.recovering, false);
      const bobPrimaryDeviceId = metaBefore.endpoints.callee.deviceId;
      assert.ok(bobPrimaryDeviceId && bobPrimaryDeviceId !== bobSiblingDeviceId);
      const initialRecoveryKey = metaBefore.endpoints.callee.key;
      assert.ok(initialRecoveryKey);

      // Sample real browser RTCPeerConnection getStats() inbound-rtp packets before transport drop
      async function requestStats(role, reqId) {
        clientTelemetry[role].stats = null;
        queuedCommands[role].push({ type: "sampleStats", reqId });
        return waitForCondition(
          () => (clientTelemetry[role].stats?.reqId === reqId ? clientTelemetry[role].stats : null),
          { timeoutMs: 5000, label: `${role} stats ${reqId}` }
        );
      }

      await new Promise((r) => setTimeout(r, 400));
      const statsBeforeDrop = await requestStats("bob", "pre_drop_1");
      assert.equal(statsBeforeDrop.stats.hasPc, true);
      assert.equal(statsBeforeDrop.stats.pcCount, 1);
      assert.equal(statsBeforeDrop.stats.connectionState, "connected");
      assert.ok(
        statsBeforeDrop.stats.packetsReceived > 0,
        `Expected real Chrome inbound-rtp audio packets > 0 before drop, got ${statsBeforeDrop.stats.packetsReceived}`
      );
      const aliceStatsBeforeDrop = await requestStats("alice", "pre_drop_alice_1");
      assert.equal(aliceStatsBeforeDrop.stats.hasPc, true);
      assert.equal(aliceStatsBeforeDrop.stats.pcCount, 1);
      assert.ok(
        aliceStatsBeforeDrop.stats.packetsReceived > 0,
        `Expected Alice inbound-rtp audio packets > 0 before drop, got ${aliceStatsBeforeDrop.stats.packetsReceived}`
      );

      // 3. Interrupt Bob's Socket.IO transport while keeping Chrome RTCPeerConnection media untouched
      queuedCommands.bob.push({ type: "dropSocket" });
      await waitForCondition(
        () =>
          clientTelemetry.bob.state?.socketConnected === false &&
          clientTelemetry.bob.state?.callState === "connecting" &&
          clientTelemetry.bob.state?.connectionStatus === "reconnecting" &&
          metaBefore.endpoints.callee.socket === null,
        { timeoutMs: 10000, label: "Chrome Bob Socket.IO disconnected & controller in reconnecting state" }
      );

      // 4. Unauthorized sibling socket B2 CANNOT reconcile, hijack, signal, confirm media, or hang up
      const sibReconcileWithKey = await new Promise((r) =>
        siblingSocket.emit("call:reconcile", { activeCallId: callId, recoveryKey: initialRecoveryKey }, r)
      );
      assert.equal(sibReconcileWithKey.ok, false);
      assert.equal(sibReconcileWithKey.code, "NOT_ACTIVE_ENDPOINT");

      const sibReconcileWrongKey = await new Promise((r) =>
        siblingSocket.emit("call:reconcile", { activeCallId: callId, recoveryKey: "wrong-key" }, r)
      );
      assert.equal(sibReconcileWrongKey.ok, false);
      assert.equal(sibReconcileWrongKey.code, "NOT_ACTIVE_ENDPOINT");

      const validMinimalSdp =
        "v=0\r\no=- 123456 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\n";

      const sibOffer = await new Promise((r) =>
        siblingSocket.emit("call:signal:offer", { callId, description: { type: "offer", sdp: validMinimalSdp } }, r)
      );
      assert.equal(sibOffer.ok, false);
      assert.equal(sibOffer.code, "NOT_ACTIVE_ENDPOINT");

      const sibAnswer = await new Promise((r) =>
        siblingSocket.emit("call:signal:answer", { callId, description: { type: "answer", sdp: validMinimalSdp } }, r)
      );
      assert.equal(sibAnswer.ok, false);
      assert.equal(sibAnswer.code, "NOT_ACTIVE_ENDPOINT");

      const sibIce = await new Promise((r) =>
        siblingSocket.emit("call:signal:ice-candidate", { callId, candidate: { candidate: "candidate:1 1 UDP 2122252543 127.0.0.1 12345 typ host", sdpMid: "0", sdpMLineIndex: 0 } }, r)
      );
      assert.equal(sibIce.ok, false);
      assert.equal(sibIce.code, "NOT_ACTIVE_ENDPOINT");

      const sibMedia = await new Promise((r) =>
        siblingSocket.emit("call:media-connected", { callId }, r)
      );
      assert.equal(sibMedia.ok, false);
      assert.equal(sibMedia.code, "NOT_ACTIVE_ENDPOINT");

      const sibHangup = await new Promise((r) =>
        siblingSocket.emit("call:hangup", { callId, reason: "hangup" }, r)
      );
      assert.equal(sibHangup.ok, false);
      assert.equal(sibHangup.code, "NOT_ACTIVE_ENDPOINT");
      assert.equal(metaBefore.endpoints.callee.deviceId, bobPrimaryDeviceId);

      // 5. Reconnect Chrome Bob's real Socket.IO transport -> reconcile -> real getStats() -> call:media-connected -> CONNECTED
      const bobEventsCountBeforeReconnect = clientTelemetry.bob.events.length;
      queuedCommands.bob.push({ type: "reconnectSocket" });

      await waitForCondition(
        () =>
          clientTelemetry.bob.state?.socketConnected === true &&
          clientTelemetry.bob.state?.callState === "connected" &&
          clientTelemetry.bob.state?.connectionStatus === "connected" &&
          metaBefore.endpoints.callee.recovering === false,
        { timeoutMs: 15000, label: "Chrome Bob recovered to CONNECTED after real call:reconcile + inbound RTP check" }
      );

      // Confirm call:reconcile rotated key and retained original primary endpoint ownership
      assert.notEqual(metaBefore.endpoints.callee.key, initialRecoveryKey);
      assert.equal(metaBefore.endpoints.callee.deviceId, bobPrimaryDeviceId);
      assert.ok(metaBefore.endpoints.callee.socket && !metaBefore.endpoints.callee.socket.disconnected);

      // Confirm intermediate post-reconnect connecting/reconnecting state preceded CONNECTED restoration
      const postReconnectStates = clientTelemetry.bob.events.slice(bobEventsCountBeforeReconnect);
      const idxReconnecting = postReconnectStates.findIndex(
        (e) => e.socketConnected === true && e.callState === "connecting" && e.connectionStatus === "reconnecting"
      );
      const idxConnectedAfterReconnect = postReconnectStates.findIndex(
        (e) => e.socketConnected === true && e.callState === "connected"
      );
      assert.ok(idxReconnecting >= 0, "Expected post-reconnect CONNECTING/reconnecting state prior to recovery completion");
      assert.ok(idxConnectedAfterReconnect > idxReconnecting, "Expected CONNECTED only after reconnecting + media verification");

      // Confirm Chrome's real RTCPeerConnection inbound-rtp packet counter actually increased across recovery
      const statsAfterRecovery = await requestStats("bob", "post_recover_1");
      assert.equal(statsAfterRecovery.stats.pcCount, 1);
      assert.equal(statsAfterRecovery.stats.connectionState, "connected");
      assert.ok(
        statsAfterRecovery.stats.packetsReceived > statsBeforeDrop.stats.packetsReceived,
        `Expected Chrome inbound-rtp packetsReceived to increase (${statsAfterRecovery.stats.packetsReceived} > ${statsBeforeDrop.stats.packetsReceived})`
      );
      assert.ok(statsAfterRecovery.stats.bytesReceived > statsBeforeDrop.stats.bytesReceived);
      const aliceStatsAfterRecovery = await requestStats("alice", "post_recover_alice_1");
      assert.equal(aliceStatsAfterRecovery.stats.pcCount, 1);
      assert.ok(
        aliceStatsAfterRecovery.stats.packetsReceived > aliceStatsBeforeDrop.stats.packetsReceived,
        `Expected Alice inbound-rtp packetsReceived to increase (${aliceStatsAfterRecovery.stats.packetsReceived} > ${aliceStatsBeforeDrop.stats.packetsReceived})`
      );
      console.info(
        `[p3-browser-integration] preDropPackets=${statsBeforeDrop.stats.packetsReceived} postRecoverPackets=${statsAfterRecovery.stats.packetsReceived} postRecoverBytes=${statsAfterRecovery.stats.bytesReceived}`
      );

      // Sibling still cannot replay old/wrong keys, confirm media, signal, or hang up after owner recovery
      const sibReplayOldKey = await new Promise((r) =>
        siblingSocket.emit("call:reconcile", { activeCallId: callId, recoveryKey: initialRecoveryKey }, r)
      );
      assert.equal(sibReplayOldKey.ok, false);
      assert.equal(sibReplayOldKey.code, "NOT_ACTIVE_ENDPOINT");

      const sibPostWrongKey = await new Promise((r) =>
        siblingSocket.emit("call:reconcile", { activeCallId: callId, recoveryKey: "wrong-key-post" }, r)
      );
      assert.equal(sibPostWrongKey.ok, false);
      assert.equal(sibPostWrongKey.code, "NOT_ACTIVE_ENDPOINT");

      const sibPostEmptyKey = await new Promise((r) =>
        siblingSocket.emit("call:reconcile", { activeCallId: callId, recoveryKey: "" }, r)
      );
      assert.equal(sibPostEmptyKey.activeCallState?.recoveryKey, undefined);
      assert.equal(metaBefore.endpoints.callee.deviceId, bobPrimaryDeviceId);

      const sibPostOffer = await new Promise((r) =>
        siblingSocket.emit("call:signal:offer", { callId, description: { type: "offer", sdp: validMinimalSdp } }, r)
      );
      assert.equal(sibPostOffer.ok, false);
      assert.equal(sibPostOffer.code, "NOT_ACTIVE_ENDPOINT");

      const sibPostMedia = await new Promise((r) =>
        siblingSocket.emit("call:media-connected", { callId }, r)
      );
      assert.equal(sibPostMedia.ok, false);
      assert.equal(sibPostMedia.code, "NOT_ACTIVE_ENDPOINT");

      const sibPostHangup = await new Promise((r) =>
        siblingSocket.emit("call:hangup", { callId, reason: "hangup" }, r)
      );
      assert.equal(sibPostHangup.ok, false);
      assert.equal(sibPostHangup.code, "NOT_ACTIVE_ENDPOINT");

      // 6. Clean hangup closes CallSession and clears server ownership on both browsers
      queuedCommands.bob.push({ type: "hangup" });
      await waitForCondition(
        () =>
          clientTelemetry.bob.state?.callState === "idle" &&
          clientTelemetry.alice.state?.callState === "idle" &&
          !backend.ownedAcceptedCallSessions.has(callId),
        { timeoutMs: 10000, label: "Clean hangup transitions both Chrome peers to idle and removes server ownership" }
      );

      const finalSession = callStore.map.get(callId);
      assert.equal(finalSession.status, "ended");
      assert.equal(clientTelemetry.alice.errors.length, 0);
      assert.equal(clientTelemetry.bob.errors.length, 0);
    } finally {
      if (siblingSocket) {
        try {
          siblingSocket.close();
        } catch {
          // Ignore close cleanup errors
        }
      }
      await Promise.all(
        [aliceProc, bobProc].map(async (proc) => {
          if (!proc) return;
          const exited =
            proc.exitCode !== null || proc.signalCode !== null
              ? Promise.resolve()
              : new Promise((resolve) => {
                  const timer = setTimeout(resolve, 1500);
                  proc.once("exit", () => {
                    clearTimeout(timer);
                    resolve();
                  });
                });
          if (!proc.killed && proc.exitCode === null && proc.signalCode === null) {
            try {
              proc.kill("SIGKILL");
            } catch {
              // Ignore process kill cleanup errors
            }
          }
          await exited;
        })
      );
      if (uiServer) {
        uiServer.closeAllConnections?.();
        await new Promise((resolve) => uiServer.close(() => resolve()));
      }
      if (startedBackendServer) {
        backend.io.disconnectSockets(true);
        backend.server.closeAllConnections?.();
        await new Promise((resolve) => backend.server.close(() => resolve()));
      }
      backend.presenceRegistry.clear();
      backend.ownedAcceptedCallSessions.clear();
      backend.callInviteRateLimits.clear();
      backend.callSignalRateLimits.clear();
      for (const restore of restorers.reverse()) {
        restore();
      }
      if (prevJwtSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevJwtSecret;
      if (prevStunUrls === undefined) delete process.env.RTC_STUN_URLS;
      else process.env.RTC_STUN_URLS = prevStunUrls;
      if (tempDir) {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch {
          // Avoid masking test assertions on Windows file lock delay
        }
      }
    }
  }
);
