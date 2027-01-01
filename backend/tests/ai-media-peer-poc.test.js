const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const OpusScript = require("opusscript");

const { createAiMediaPeer: createPeer } = require("../services/aiMediaPeer");

// Empty iceServers alone still enables Werift's public fallback STUN.
function createAiMediaPeer(options) {
  if (!options) return createPeer();
  return createPeer({
    ...options,
    peerConnectionOptions: {
      iceUseDefaultStunServer: false,
      iceInterfaceAddresses: { udp4: "127.0.0.1" },
      iceUseIpv6: false,
    },
  });
}

const SAMPLE_RATE = 48000;
const CHANNELS = 1;
const FRAME_SAMPLES = 960; // 20ms @ 48kHz

function generateSineFramePcm(freqHz, frameIndex, amplitude = 12000) {
  const pcm = new Int16Array(FRAME_SAMPLES);
  const startSample = frameIndex * FRAME_SAMPLES;
  for (let i = 0; i < FRAME_SAMPLES; i += 1) {
    const t = (startSample + i) / SAMPLE_RATE;
    pcm[i] = Math.round(amplitude * Math.sin(2 * Math.PI * freqHz * t));
  }
  return pcm;
}

function computeRms(int16Array) {
  if (!int16Array || int16Array.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < int16Array.length; i += 1) {
    const val = int16Array[i];
    sumSq += val * val;
  }
  return Math.sqrt(sumSq / int16Array.length);
}

function waitForEvent(emitter, eventName, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(eventName, onEvent);
      reject(new Error(`Timed out waiting for event "${eventName}" after ${timeoutMs}ms`));
    }, timeoutMs);

    function onEvent(payload) {
      clearTimeout(timer);
      emitter.off(eventName, onEvent);
      resolve(payload);
    }

    emitter.on(eventName, onEvent);
  });
}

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

test("aiMediaPeer initializes cleanly with default getIceServerConfig() and closes cleanly", async () => {
  const peer = createAiMediaPeer();
  try {
    const offer = await peer.createOffer();
    assert.equal(offer.type, "offer");
    assert.ok(typeof offer.sdp === "string" && offer.sdp.includes("m=audio"));
  } finally {
    await peer.close();
    assert.equal(peer.getStats().closed, true);
  }
});

test("aiMediaPeer exchanges bidirectional Opus RTP audio between two werift peers and cleans up", async () => {
  const serverPeer = createAiMediaPeer({ iceServers: [] });
  const clientPeer = createAiMediaPeer({ iceServers: [] });

  const serverEncoder = new OpusScript(SAMPLE_RATE, CHANNELS, OpusScript.Application.VOIP);
  const serverDecoder = new OpusScript(SAMPLE_RATE, CHANNELS, OpusScript.Application.VOIP);
  const clientEncoder = new OpusScript(SAMPLE_RATE, CHANNELS, OpusScript.Application.VOIP);
  const clientDecoder = new OpusScript(SAMPLE_RATE, CHANNELS, OpusScript.Application.VOIP);

  const serverDecodedRms = [];
  const clientDecodedRms = [];

  serverPeer.on("opusPacket", ({ payload }) => {
    const decodedBuf = serverDecoder.decode(payload);
    const samples = new Int16Array(
      decodedBuf.buffer,
      decodedBuf.byteOffset,
      decodedBuf.byteLength / 2
    );
    serverDecodedRms.push(computeRms(samples));
  });

  clientPeer.on("opusPacket", ({ payload }) => {
    const decodedBuf = clientDecoder.decode(payload);
    const samples = new Int16Array(
      decodedBuf.buffer,
      decodedBuf.byteOffset,
      decodedBuf.byteLength / 2
    );
    clientDecodedRms.push(computeRms(samples));
  });

  serverPeer.on("iceCandidate", (candidate) => {
    void clientPeer.addIceCandidate(candidate).catch(() => {});
  });
  clientPeer.on("iceCandidate", (candidate) => {
    void serverPeer.addIceCandidate(candidate).catch(() => {});
  });

  try {
    const connectedBoth = Promise.all([
      waitForEvent(serverPeer, "connected", 8000),
      waitForEvent(clientPeer, "connected", 8000),
    ]);

    const offer = await serverPeer.createOffer();
    const answer = await clientPeer.acceptOffer(offer);
    await serverPeer.acceptAnswer(answer);
    await connectedBoth;

    // Stream 12 real Opus frames (240ms) both directions
    for (let i = 0; i < 12; i += 1) {
      const clientPcm = generateSineFramePcm(440, i, 12000);
      const clientOpus = clientEncoder.encode(
        Buffer.from(clientPcm.buffer, clientPcm.byteOffset, clientPcm.byteLength),
        FRAME_SAMPLES
      );
      clientPeer.sendOpusFrame(clientOpus, { marker: i === 0 });

      const serverPcm = generateSineFramePcm(880, i, 12000);
      const serverOpus = serverEncoder.encode(
        Buffer.from(serverPcm.buffer, serverPcm.byteOffset, serverPcm.byteLength),
        FRAME_SAMPLES
      );
      serverPeer.sendOpusFrame(serverOpus, { marker: i === 0 });

      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    await new Promise((resolve) => setTimeout(resolve, 150));

    assert.ok(serverDecodedRms.length >= 8, `expected server to receive >=8 Opus frames, got ${serverDecodedRms.length}`);
    assert.ok(clientDecodedRms.length >= 8, `expected client to receive >=8 Opus frames, got ${clientDecodedRms.length}`);

    const maxServerRms = Math.max(...serverDecodedRms);
    const maxClientRms = Math.max(...clientDecodedRms);
    assert.ok(maxServerRms > 1500, `expected strong decoded PCM energy at server peer, got RMS ${maxServerRms}`);
    assert.ok(maxClientRms > 1500, `expected strong decoded PCM energy at client peer, got RMS ${maxClientRms}`);

    const stats = serverPeer.getStats();
    assert.ok(stats.packetsSent >= 12);
    assert.ok(stats.packetsReceived >= 8);
  } finally {
    await serverPeer.close();
    await clientPeer.close();
    await serverPeer.close(); // idempotent check
    assert.equal(serverPeer.getStats().closed, true);
    assert.equal(serverPeer.sendOpusFrame(Buffer.from([1, 2, 3])), false);

    serverEncoder.delete();
    serverDecoder.delete();
    clientEncoder.delete();
    clientDecoder.delete();
  }
});

test(
  "aiMediaPeer exchanges bidirectional Opus RTP audio with real headless Chrome RTCPeerConnection",
  { timeout: 25000 },
  async (t) => {
    const chromeBin = findLocalChromeBinary();
    if (!chromeBin) {
      t.skip("No local Chrome/Chromium binary available");
      return;
    }

    const serverPeer = createAiMediaPeer({ iceServers: [] });
    const encoder = new OpusScript(SAMPLE_RATE, CHANNELS, OpusScript.Application.VOIP);
    const decoder = new OpusScript(SAMPLE_RATE, CHANNELS, OpusScript.Application.VOIP);

    const serverDecodedRms = [];
    const serverIceQueue = [];
    let sendTimer = null;
    let readyToQueue = false;

    serverPeer.on("opusPacket", ({ payload }) => {
      try {
        const pcmBuf = decoder.decode(payload);
        const samples = new Int16Array(pcmBuf.buffer, pcmBuf.byteOffset, pcmBuf.byteLength / 2);
        serverDecodedRms.push(computeRms(samples));
      } catch {
        // Ignore transient decode artifacts
      }
    });

    serverPeer.on("iceCandidate", (candidate) => {
      if (readyToQueue) {
        toBrowserMessages.push({ type: "ice", candidate });
      } else {
        serverIceQueue.push(candidate);
      }
    });

    // Lightweight HTTP signaling + POC Web Audio test page served over localhost (secure context)
    let resolveBrowserResult;
    let rejectBrowserResult;
    const browserResultPromise = new Promise((resolve, reject) => {
      resolveBrowserResult = resolve;
      rejectBrowserResult = reject;
    });

    const htmlPage = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>CallBuddy AI WebRTC POC</title></head>
<body>
<script>
(async () => {
  try {
    const ctx = new AudioContext({ sampleRate: 48000 });
    await ctx.resume();

    // Outgoing synthetic tone -> WebRTC peer
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 440;
    gain.gain.value = 0.25;
    const dest = ctx.createMediaStreamDestination();
    osc.connect(gain);
    gain.connect(dest);
    osc.start();

    const pc = new RTCPeerConnection({ iceServers: [] });
    dest.stream.getAudioTracks().forEach(track => pc.addTrack(track, dest.stream));

    let remoteEnergyPeak = 0;
    let remoteTrackSeen = false;
    pc.ontrack = (event) => {
      remoteTrackSeen = true;
      const remoteStream = event.streams[0] || new MediaStream([event.track]);
      const audioEl = new Audio();
      audioEl.srcObject = remoteStream;
      audioEl.muted = false;
      audioEl.play().catch(() => {});

      const src = ctx.createMediaStreamSource(remoteStream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      src.connect(analyser);
      const data = new Float32Array(analyser.fftSize);
      const timer = setInterval(() => {
        analyser.getFloatTimeDomainData(data);
        let sumSq = 0;
        for (let i = 0; i < data.length; i += 1) {
          sumSq += data[i] * data[i];
        }
        const rms = Math.sqrt(sumSq / data.length);
        if (rms > remoteEnergyPeak) remoteEnergyPeak = rms;
      }, 40);
      setTimeout(() => clearInterval(timer), 8000);
    };

    const postSignal = async (payload) => {
      await fetch('/signal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    };

    pc.onicecandidate = (e) => {
      if (e.candidate) postSignal({ type: 'ice', candidate: e.candidate.toJSON() });
    };

    const pollState = async () => {
      const res = await fetch('/poll');
      const messages = await res.json();
      for (const msg of messages) {
        if (msg.type === 'offer') {
          await pc.setRemoteDescription(msg.offer);
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          await postSignal({ type: 'answer', answer: { type: answer.type, sdp: answer.sdp } });
        } else if (msg.type === 'ice') {
          await pc.addIceCandidate(msg.candidate);
        }
      }
    };

    const pollInterval = setInterval(() => { void pollState(); }, 50);

    await new Promise((resolve) => {
      const check = setInterval(() => {
        if (pc.connectionState === 'connected') {
          clearInterval(check);
          resolve();
        }
      }, 50);
      setTimeout(() => { clearInterval(check); resolve(); }, 7000);
    });

    await new Promise(r => setTimeout(r, 900));
    clearInterval(pollInterval);

    await postSignal({
      type: 'done',
      connectionState: pc.connectionState,
      remoteTrackSeen,
      remoteEnergyPeak,
    });
    pc.close();
    await ctx.close();
  } catch (err) {
    await fetch('/signal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'error', message: String(err && err.message || err) }),
    });
  }
})();
</script>
</body>
</html>`;

    const toBrowserMessages = [];
    const httpServer = http.createServer(async (req, res) => {
      if (req.url === "/") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(htmlPage);
        return;
      }
      if (req.url === "/poll") {
        const batch = toBrowserMessages.splice(0, toBrowserMessages.length);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(batch));
        return;
      }
      if (req.url === "/signal" && req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += chunk;
        const msg = JSON.parse(body || "{}");
        res.writeHead(204);
        res.end();

        if (msg.type === "answer") {
          await serverPeer.acceptAnswer(msg.answer);
        } else if (msg.type === "ice") {
          await serverPeer.addIceCandidate(msg.candidate);
        } else if (msg.type === "done") {
          resolveBrowserResult(msg);
        } else if (msg.type === "error") {
          rejectBrowserResult(new Error(`Browser error: ${msg.message}`));
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = httpServer.address();
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "callbuddy-chrome-poc-"));
    let chromeProc = null;

    try {
      const offer = await serverPeer.createOffer();
      toBrowserMessages.push({ type: "offer", offer });
      while (serverIceQueue.length > 0) {
        toBrowserMessages.push({ type: "ice", candidate: serverIceQueue.shift() });
      }
      readyToQueue = true;

      const connectedPromise = waitForEvent(serverPeer, "connected", 10000);

      chromeProc = spawn(
        chromeBin,
        [
          "--headless=new",
          "--no-first-run",
          "--no-default-browser-check",
          "--autoplay-policy=no-user-gesture-required",
          "--disable-gpu",
          "--disable-background-networking",
          "--allow-loopback-in-peer-connection",
          ...(process.platform === "win32" ? ["--in-process-gpu"] : []),
          `--user-data-dir=${userDataDir}`,
          `http://127.0.0.1:${port}/`,
        ],
        { stdio: "ignore" }
      );

      await connectedPromise;

      // Pump 35 frames (700ms) of 660Hz Opus audio from server aiMediaPeer -> Chrome
      let frameIdx = 0;
      sendTimer = setInterval(() => {
        if (frameIdx >= 35 || serverPeer.getStats().closed) {
          clearInterval(sendTimer);
          sendTimer = null;
          return;
        }
        const pcm = generateSineFramePcm(660, frameIdx, 14000);
        const opus = encoder.encode(
          Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength),
          FRAME_SAMPLES
        );
        serverPeer.sendOpusFrame(opus, { marker: frameIdx === 0 });
        frameIdx += 1;
      }, 20);

      const browserResult = await browserResultPromise;
      assert.equal(browserResult.connectionState, "connected");
      assert.equal(browserResult.remoteTrackSeen, true);
      assert.ok(
        browserResult.remoteEnergyPeak > 0.01,
        `expected Chrome AnalyserNode to detect real audio from Node aiMediaPeer, got peak ${browserResult.remoteEnergyPeak}`
      );
      assert.ok(
        serverDecodedRms.length >= 10 && Math.max(...serverDecodedRms) > 1000,
        `expected Node aiMediaPeer to decode real Chrome Web Audio Opus RTP frames (count=${serverDecodedRms.length}, maxRms=${serverDecodedRms.length ? Math.max(...serverDecodedRms) : 0})`
      );
    } finally {
      if (sendTimer) clearInterval(sendTimer);
      await serverPeer.close();
      encoder.delete();
      decoder.delete();
      if (chromeProc && !chromeProc.killed) {
        chromeProc.kill("SIGKILL");
      }
      await new Promise((resolve) => httpServer.close(() => resolve()));
      await new Promise((resolve) => setTimeout(resolve, 250));
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  }
);
