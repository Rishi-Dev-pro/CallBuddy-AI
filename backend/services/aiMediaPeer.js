const { EventEmitter } = require("node:events");
const crypto = require("node:crypto");
const {
  RTCPeerConnection,
  MediaStreamTrack,
  RtpPacket,
  RtpHeader,
  useOPUS,
} = require("werift");
const { getIceServerConfig } = require("./webrtcSignaling");

const DEFAULT_SAMPLE_RATE = 48000;
const DEFAULT_FRAME_SAMPLES = 960; // 20ms @ 48kHz
const DEFAULT_OPUS_PT = 111;

function toPlainIceCandidate(candidate) {
  if (!candidate || typeof candidate.candidate !== "string" || !candidate.candidate) {
    return null;
  }
  const plain = {
    candidate: candidate.candidate,
  };
  if (candidate.sdpMid !== undefined && candidate.sdpMid !== null) {
    plain.sdpMid = String(candidate.sdpMid);
  }
  if (candidate.sdpMLineIndex !== undefined && candidate.sdpMLineIndex !== null) {
    plain.sdpMLineIndex = Number(candidate.sdpMLineIndex);
  }
  if (candidate.usernameFragment) {
    plain.usernameFragment = String(candidate.usernameFragment);
  }
  return plain;
}

/**
 * Headless server-side WebRTC audio peer backed by werift.
 * Transports bidirectional Opus RTP packets without browser globals.
 */
function createAiMediaPeer({
  iceServers = null,
  peerConnectionOptions = {},
  codecProps = {},
  PeerConnectionClass = RTCPeerConnection,
  TrackClass = MediaStreamTrack,
} = {}) {
  const emitter = new EventEmitter();
  let resolvedIceServers;
  let resolvedTransportPolicy;
  if (Array.isArray(iceServers)) {
    resolvedIceServers = iceServers;
  } else {
    const iceResult = getIceServerConfig();
    if (!iceResult?.valid || !iceResult.config) {
      throw new Error(iceResult?.error || "Invalid WebRTC ICE server configuration.");
    }
    resolvedIceServers = iceResult.config.iceServers || [];
    resolvedTransportPolicy = iceResult.config.iceTransportPolicy;
  }

  const pc = new PeerConnectionClass({
    iceServers: resolvedIceServers,
    ...(resolvedTransportPolicy ? { iceTransportPolicy: resolvedTransportPolicy } : {}),
    codecs: {
      audio: [useOPUS(codecProps)],
    },
    ...peerConnectionOptions,
  });

  const localTrack = new TrackClass({ kind: "audio" });
  const transceiver = pc.addTransceiver(localTrack, { direction: "sendrecv" });

  let closed = false;
  let hasRemoteDescription = false;
  const pendingIceCandidates = [];
  const attachedTracks = new Set();
  const subscriptions = [];
  const defaultSsrc = crypto.randomInt(0x10000000, 0x7fffffff);
  let sequenceNumber = crypto.randomInt(1, 0x7fff);
  let timestamp = crypto.randomInt(0, 0x7fffffff);
  let packetsReceived = 0;
  let packetsSent = 0;
  let lastConnectionState = pc.connectionState || "new";

  function attachRemoteTrack(track) {
    if (closed || !track || track === localTrack || attachedTracks.has(track)) {
      return;
    }
    if (track.kind && track.kind !== "audio") {
      return;
    }
    attachedTracks.add(track);
    emitter.emit("remoteTrack", track);

    if (track.onReceiveRtp && typeof track.onReceiveRtp.subscribe === "function") {
      const sub = track.onReceiveRtp.subscribe((rtp) => {
        if (closed || !rtp || !rtp.payload || rtp.payload.length === 0) {
          return;
        }
        packetsReceived += 1;
        emitter.emit("opusPacket", {
          payload: Buffer.isBuffer(rtp.payload) ? rtp.payload : Buffer.from(rtp.payload),
          timestamp: rtp.header?.timestamp ?? 0,
          sequenceNumber: rtp.header?.sequenceNumber ?? 0,
          payloadType: rtp.header?.payloadType ?? DEFAULT_OPUS_PT,
          marker: Boolean(rtp.header?.marker),
          ssrc: rtp.header?.ssrc ?? 0,
        });
      });
      if (sub && typeof sub.unSubscribe === "function") {
        subscriptions.push(() => sub.unSubscribe());
      }
    }
  }

  pc.ontrack = (event) => {
    attachRemoteTrack(event?.track || event?.streams?.[0]?.getAudioTracks?.()?.[0]);
  };

  if (transceiver?.onTrack && typeof transceiver.onTrack.subscribe === "function") {
    const sub = transceiver.onTrack.subscribe((track) => {
      attachRemoteTrack(track);
    });
    if (sub && typeof sub.unSubscribe === "function") {
      subscriptions.push(() => sub.unSubscribe());
    }
  }

  pc.onicecandidate = (event) => {
    if (closed || !event?.candidate) return;
    const plain = toPlainIceCandidate(event.candidate);
    if (plain) {
      emitter.emit("iceCandidate", plain);
    }
  };

  function handleStateUpdate(state) {
    if (!state || state === lastConnectionState) return;
    lastConnectionState = state;
    emitter.emit("connectionStateChange", state);
    if (state === "connected") {
      emitter.emit("connected");
    } else if (state === "disconnected") {
      emitter.emit("disconnected");
    } else if (state === "failed") {
      emitter.emit("failed");
    } else if (state === "closed") {
      void close();
    }
  }

  pc.onconnectionstatechange = () => {
    handleStateUpdate(pc.connectionState);
  };

  pc.oniceconnectionstatechange = () => {
    const iceState = pc.iceConnectionState;
    emitter.emit("iceConnectionStateChange", iceState);
    if (iceState === "failed") {
      handleStateUpdate("failed");
    } else if (iceState === "closed") {
      handleStateUpdate("closed");
    }
  };

  const onPcInternalError = (err) => {
    if (closed) return;
    if (emitter.listenerCount("error") > 0) {
      emitter.emit("error", err);
    }
    handleStateUpdate("failed");
  };
  if (typeof pc.on === "function") {
    pc.on("error", onPcInternalError);
  }

  async function flushPendingIceCandidates() {
    while (pendingIceCandidates.length > 0 && !closed) {
      const candidate = pendingIceCandidates.shift();
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        // Ignore stale candidates racing with connection close or restart
      }
    }
  }

  async function createOffer() {
    if (closed) {
      throw new Error("AI media peer is closed");
    }
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    return {
      type: offer.type,
      sdp: offer.sdp,
    };
  }

  async function acceptOffer(description) {
    if (closed) {
      throw new Error("AI media peer is closed");
    }
    await pc.setRemoteDescription(description);
    hasRemoteDescription = true;
    await flushPendingIceCandidates();
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    return {
      type: answer.type,
      sdp: answer.sdp,
    };
  }

  async function acceptAnswer(description) {
    if (closed) {
      throw new Error("AI media peer is closed");
    }
    await pc.setRemoteDescription(description);
    hasRemoteDescription = true;
    await flushPendingIceCandidates();
  }

  async function addIceCandidate(candidate) {
    if (closed || !candidate || typeof candidate.candidate !== "string" || !candidate.candidate) {
      return;
    }
    if (!hasRemoteDescription) {
      if (pendingIceCandidates.length < 128) {
        pendingIceCandidates.push(candidate);
      }
      return;
    }
    await pc.addIceCandidate(candidate);
  }

  function sendOpusFrame(
    opusPayload,
    {
      durationSamples = DEFAULT_FRAME_SAMPLES,
      marker = false,
      payloadType = DEFAULT_OPUS_PT,
    } = {}
  ) {
    if (closed || !opusPayload || opusPayload.length === 0) {
      return false;
    }
    const buf = Buffer.isBuffer(opusPayload) ? opusPayload : Buffer.from(opusPayload);
    const negotiatedPt =
      transceiver?.sender?.codec?.payloadType ??
      localTrack?.codec?.payloadType ??
      payloadType;

    const header = new RtpHeader({
      payloadType: negotiatedPt,
      sequenceNumber,
      timestamp,
      marker: Boolean(marker),
      ssrc: localTrack.ssrc || defaultSsrc,
    });

    sequenceNumber = (sequenceNumber + 1) & 0xffff;
    timestamp = (timestamp + Math.max(1, Number(durationSamples) || DEFAULT_FRAME_SAMPLES)) >>> 0;

    localTrack.writeRtp(new RtpPacket(header, buf));
    packetsSent += 1;
    return true;
  }

  function getStats() {
    return {
      closed,
      connectionState: pc.connectionState || lastConnectionState,
      iceConnectionState: pc.iceConnectionState || "new",
      packetsReceived,
      packetsSent,
    };
  }

  async function close() {
    if (closed) {
      return;
    }
    closed = true;
    pendingIceCandidates.length = 0;

    while (subscriptions.length > 0) {
      const unsub = subscriptions.pop();
      try {
        unsub();
      } catch {
        // Ignore teardown unsubscribe errors
      }
    }
    attachedTracks.clear();

    pc.ontrack = null;
    pc.onicecandidate = null;
    pc.onconnectionstatechange = null;
    pc.oniceconnectionstatechange = null;
    if (typeof pc.off === "function") {
      pc.off("error", onPcInternalError);
    } else if (typeof pc.removeListener === "function") {
      pc.removeListener("error", onPcInternalError);
    }

    try {
      if (typeof localTrack.stop === "function") {
        localTrack.stop();
      }
    } catch {
      // Ignore track stop errors
    }

    try {
      if (typeof pc.close === "function") {
        pc.close();
      }
    } catch {
      // Ignore peer connection close errors
    }

    emitter.emit("closed");
  }

  return Object.assign(emitter, {
    DEFAULT_SAMPLE_RATE,
    DEFAULT_FRAME_SAMPLES,
    peerConnection: pc,
    localTrack,
    transceiver,
    createOffer,
    acceptOffer,
    acceptAnswer,
    addIceCandidate,
    sendOpusFrame,
    getStats,
    close,
  });
}

module.exports = {
  createAiMediaPeer,
  toPlainIceCandidate,
  DEFAULT_SAMPLE_RATE,
  DEFAULT_FRAME_SAMPLES,
  DEFAULT_OPUS_PT,
};
