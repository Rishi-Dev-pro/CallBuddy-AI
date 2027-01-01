/**
 * Reusable 1-to-1 WebRTC audio call media controller.
 *
 * Isolated from VoiceRoom.jsx so 1-to-1 calls fetch server-configured ICE servers,
 * capture microphone tracks only on explicit user action, manage a single peer connection
 * per active call, and release all media + signaling listeners idempotently on cleanup.
 */
function instantiatePeerConnection(PeerConnectionClass, config) {
  try {
    return new PeerConnectionClass(config);
  } catch (err) {
    if (err instanceof TypeError) {
      return PeerConnectionClass(config);
    }
    throw err;
  }
}

export function createOneToOneCallRtcClient({
  apiBaseUrl = "",
  getAuthToken,
  socket,
  fetchFn = (...args) => globalThis.fetch(...args),
  PeerConnectionClass = globalThis.RTCPeerConnection,
  getMediaDevices = () => globalThis.navigator?.mediaDevices,
  disconnectGraceMs = 8000,
  onRemoteStream = () => {},
  onConnectionStateChange = () => {},
  onEnded = () => {},
  onError = () => {},
} = {}) {
  let activeCallId = null;
  let currentAttemptToken = 0;
  let peerConnection = null;
  let localStream = null;
  let remoteStream = null;
  let pendingOffer = null;
  let pendingIceCandidates = [];
  let transientDisconnectTimer = null;
  let listenersBound = false;
  let isCleaningUp = false;
  let isMuted = false;

  function applyMuteToStream(stream, muted) {
    if (!stream) return;
    for (const track of stream.getTracks()) {
      if (!track.kind || track.kind === "audio") {
        track.enabled = !muted;
      }
    }
  }

  function clearDisconnectTimer() {
    if (transientDisconnectTimer !== null) {
      globalThis.clearTimeout(transientDisconnectTimer);
      transientDisconnectTimer = null;
    }
  }

  function stopTracks(stream) {
    if (!stream) return;
    for (const track of stream.getTracks()) {
      track.stop();
    }
  }

  function classifyMicrophoneError(err) {
    const name = err?.name || "";
    if (name === "NotAllowedError" || name === "PermissionDeniedError") {
      return {
        code: "MIC_PERMISSION_DENIED",
        message: "Microphone permission was denied. Please allow access to join the call.",
      };
    }
    if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      return {
        code: "MIC_NOT_FOUND",
        message: "No microphone device was found on this device.",
      };
    }
    return {
      code: "MIC_ERROR",
      message: err?.message || "Could not access microphone.",
    };
  }

  async function fetchIceServers() {
    const token = typeof getAuthToken === "function" ? getAuthToken() : null;
    if (!token) {
      throw Object.assign(new Error("Authentication token is required to load ICE configuration."), {
        code: "UNAUTHENTICATED",
      });
    }

    const res = await fetchFn(`${apiBaseUrl}/api/rtc/ice-servers`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw Object.assign(new Error(errBody.error || "Could not load ICE configuration."), {
        code: "ICE_CONFIG_ERROR",
      });
    }

    const data = await res.json();
    if (!Array.isArray(data?.iceServers)) {
      throw Object.assign(new Error("Malformed ICE server configuration received."), {
        code: "ICE_CONFIG_ERROR",
      });
    }

    return data;
  }

  async function requestMicrophone() {
    const mediaDevices = typeof getMediaDevices === "function" ? getMediaDevices() : null;
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function") {
      throw Object.assign(new Error("Audio capture is unavailable in this environment."), {
        code: "MIC_NOT_FOUND",
      });
    }

    try {
      const stream = await mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
      return stream;
    } catch (err) {
      const classified = classifyMicrophoneError(err);
      throw Object.assign(new Error(classified.message), { code: classified.code });
    }
  }

  function isSameActivePc(targetPc, targetCallId) {
    return (
      Boolean(targetPc) &&
      peerConnection === targetPc &&
      activeCallId === targetCallId &&
      targetPc.connectionState !== "closed"
    );
  }

  async function flushPendingIceCandidates(targetPc = peerConnection, targetCallId = activeCallId) {
    if (!isSameActivePc(targetPc, targetCallId) || !targetPc.remoteDescription) {
      return;
    }
    const queued = pendingIceCandidates;
    pendingIceCandidates = [];
    for (const candidate of queued) {
      if (!isSameActivePc(targetPc, targetCallId)) return;
      try {
        await targetPc.addIceCandidate(candidate);
      } catch (err) {
        if (!isSameActivePc(targetPc, targetCallId)) return;
        onError({
          code: "ICE_APPLY_ERROR",
          message: err?.message || "Could not apply buffered ICE candidate.",
        });
      }
    }
  }

  async function handleIncomingOffer(payload) {
    if (!payload || payload.callId !== activeCallId || !payload.description) return;

    // Buffer offers arriving while getUserMedia() / fetchIceServers() is still pending
    if (!peerConnection) {
      pendingOffer = payload.description;
      return;
    }

    const targetPc = peerConnection;
    const targetCallId = activeCallId;

    try {
      await targetPc.setRemoteDescription(payload.description);
      if (!isSameActivePc(targetPc, targetCallId)) return;

      await flushPendingIceCandidates(targetPc, targetCallId);
      if (!isSameActivePc(targetPc, targetCallId)) return;

      const answer = await targetPc.createAnswer();
      if (!isSameActivePc(targetPc, targetCallId)) return;

      await targetPc.setLocalDescription(answer);
      if (!isSameActivePc(targetPc, targetCallId)) return;

      socket?.emit("call:signal:answer", {
        callId: targetCallId,
        description: { type: answer.type, sdp: answer.sdp },
      });
    } catch (err) {
      if (!isSameActivePc(targetPc, targetCallId)) return;
      onError({
        code: "SDP_ANSWER_ERROR",
        message: err?.message || "Failed to process incoming SDP offer.",
      });
    }
  }

  async function handleIncomingAnswer(payload) {
    if (!peerConnection || !payload || payload.callId !== activeCallId || !payload.description) {
      return;
    }
    const targetPc = peerConnection;
    const targetCallId = activeCallId;

    try {
      await targetPc.setRemoteDescription(payload.description);
      if (!isSameActivePc(targetPc, targetCallId)) return;

      await flushPendingIceCandidates(targetPc, targetCallId);
    } catch (err) {
      if (!isSameActivePc(targetPc, targetCallId)) return;
      onError({
        code: "SDP_REMOTE_ERROR",
        message: err?.message || "Failed to apply remote SDP answer.",
      });
    }
  }

  async function handleIncomingIceCandidate(payload) {
    if (!payload || payload.callId !== activeCallId || !payload.candidate) {
      return;
    }

    if (!peerConnection || !peerConnection.remoteDescription) {
      pendingIceCandidates.push(payload.candidate);
      return;
    }

    const targetPc = peerConnection;
    const targetCallId = activeCallId;
    if (targetPc.connectionState === "closed") {
      return;
    }

    try {
      await targetPc.addIceCandidate(payload.candidate);
    } catch {
      if (!isSameActivePc(targetPc, targetCallId)) return;
      // Ignore stale ICE candidates that race closing or negotiation state
    }
  }

  function handleCallEnded(payload) {
    if (!payload?.call?.id || payload.call.id !== activeCallId) return;
    cleanup();
    onEnded(payload);
  }

  function handleCallError(payload) {
    if (payload?.callId && activeCallId && payload.callId !== activeCallId) return;
    onError(payload);
  }

  function bindSocketListeners() {
    if (!socket || listenersBound) return;
    socket.on("call:signal:offer", handleIncomingOffer);
    socket.on("call:signal:answer", handleIncomingAnswer);
    socket.on("call:signal:ice-candidate", handleIncomingIceCandidate);
    socket.on("call:ended", handleCallEnded);
    socket.on("call:error", handleCallError);
    listenersBound = true;
  }

  function unbindSocketListeners() {
    if (!socket || !listenersBound) return;
    socket.off("call:signal:offer", handleIncomingOffer);
    socket.off("call:signal:answer", handleIncomingAnswer);
    socket.off("call:signal:ice-candidate", handleIncomingIceCandidate);
    socket.off("call:ended", handleCallEnded);
    socket.off("call:error", handleCallError);
    listenersBound = false;
  }

  function cleanup() {
    if (isCleaningUp) return;
    isCleaningUp = true;
    try {
      currentAttemptToken += 1;
      clearDisconnectTimer();
      unbindSocketListeners();
      pendingOffer = null;
      pendingIceCandidates = [];

      if (localStream) {
        stopTracks(localStream);
        localStream = null;
      }
      isMuted = false;

      if (remoteStream) {
        remoteStream = null;
        onRemoteStream(null);
      }

      if (peerConnection) {
        peerConnection.ontrack = null;
        peerConnection.onicecandidate = null;
        peerConnection.onconnectionstatechange = null;
        peerConnection.oniceconnectionstatechange = null;
        peerConnection.close();
        peerConnection = null;
      }

      activeCallId = null;
    } finally {
      isCleaningUp = false;
    }
  }

  function hangup(reason = "hangup") {
    const callToEnd = activeCallId;
    if (callToEnd && socket?.connected) {
      socket.emit("call:hangup", { callId: callToEnd, reason });
    }
    cleanup();
  }

  async function startCall({ callId, isCaller = false } = {}) {
    if (!callId) {
      throw Object.assign(new Error("callId is required to start WebRTC media."), {
        code: "CALL_NOT_FOUND",
      });
    }

    if (peerConnection || activeCallId) {
      throw Object.assign(new Error("A call peer connection is already active."), {
        code: "DUPLICATE_PEER_CONNECTION",
      });
    }

    const attemptToken = ++currentAttemptToken;
    activeCallId = callId;
    bindSocketListeners();

    try {
      const iceConfig = await fetchIceServers();
      if (attemptToken !== currentAttemptToken || activeCallId !== callId) {
        return { callId, cancelled: true };
      }

      const capturedStream = await requestMicrophone();
      if (attemptToken !== currentAttemptToken || activeCallId !== callId) {
        stopTracks(capturedStream);
        return { callId, cancelled: true };
      }

      localStream = capturedStream;
      applyMuteToStream(localStream, isMuted);

      const pc = instantiatePeerConnection(PeerConnectionClass, {
        iceServers: iceConfig.iceServers,
        iceTransportPolicy: iceConfig.iceTransportPolicy || "all",
      });
      peerConnection = pc;

      for (const track of localStream.getTracks()) {
        pc.addTrack(track, localStream);
      }

      pc.onicecandidate = (event) => {
        if (event?.candidate && isSameActivePc(pc, callId) && socket?.connected) {
          socket.emit("call:signal:ice-candidate", {
            callId,
            candidate: {
              candidate: event.candidate.candidate,
              sdpMid: event.candidate.sdpMid ?? null,
              sdpMLineIndex: event.candidate.sdpMLineIndex ?? null,
              usernameFragment: event.candidate.usernameFragment ?? null,
            },
          });
        }
      };

      pc.ontrack = (event) => {
        if (!isSameActivePc(pc, callId)) return;
        const stream =
          event?.streams?.[0] ||
          (event?.track && typeof globalThis.MediaStream === "function"
            ? new globalThis.MediaStream([event.track])
            : null);
        remoteStream = stream;
        onRemoteStream(stream);
        handleTransportStateUpdate();
      };

      let lastReportedState = null;

      function resolveEffectiveConnectionState() {
        const pcState = pc.connectionState;
        const iceState = pc.iceConnectionState;

        if (pcState === "failed" || iceState === "failed") return "failed";
        if (pcState === "closed" || iceState === "closed") return "closed";
        if (pcState === "connected") return "connected";
        if (
          (iceState === "connected" || iceState === "completed") &&
          pcState !== "disconnected" &&
          (typeof pcState !== "string" ||
            (iceState === "completed" && Boolean(pc.localDescription && pc.remoteDescription)))
        ) {
          return "connected";
        }
        if (pcState === "disconnected" || iceState === "disconnected") {
          return "disconnected";
        }
        if (pcState) return pcState;
        if (iceState === "checking") return "connecting";
        return "new";
      }

      function handleTransportStateUpdate() {
        if (!isSameActivePc(pc, callId)) return;
        const nextState = resolveEffectiveConnectionState();
        if (nextState !== lastReportedState) {
          lastReportedState = nextState;
          onConnectionStateChange({
            callId,
            state: nextState,
            transient: nextState === "disconnected",
          });
        }

        if (nextState === "connected") {
          clearDisconnectTimer();
        } else if (nextState === "disconnected") {
          clearDisconnectTimer();
          transientDisconnectTimer = globalThis.setTimeout(() => {
            if (isSameActivePc(pc, callId) && resolveEffectiveConnectionState() === "disconnected") {
              hangup("network");
              onError({
                code: "PEER_DISCONNECTED",
                message: "Call connection interrupted and did not recover.",
              });
            }
          }, disconnectGraceMs);
        } else if (nextState === "failed" || nextState === "closed") {
          clearDisconnectTimer();
          if (nextState === "failed") {
            hangup("network");
            onError({
              code: "PEER_CONNECTION_FAILED",
              message: "WebRTC peer connection failed.",
            });
          }
        }
      }

      pc.onconnectionstatechange = handleTransportStateUpdate;
      pc.oniceconnectionstatechange = handleTransportStateUpdate;

      if (isCaller) {
        const offer = await pc.createOffer();
        if (!isSameActivePc(pc, callId)) {
          return { callId, cancelled: true };
        }
        await pc.setLocalDescription(offer);
        if (!isSameActivePc(pc, callId)) {
          return { callId, cancelled: true };
        }
        socket?.emit("call:signal:offer", {
          callId,
          description: { type: offer.type, sdp: offer.sdp },
        });
      } else if (pendingOffer) {
        const bufferedOffer = pendingOffer;
        pendingOffer = null;
        await handleIncomingOffer({ callId, description: bufferedOffer });
      }

      return { callId, iceMode: iceConfig.mode };
    } catch (err) {
      cleanup();
      onError({ code: err?.code || "RTC_START_ERROR", message: err?.message || "Failed to start call." });
      throw err;
    }
  }

  function setMuted(muted) {
    isMuted = Boolean(muted);
    applyMuteToStream(localStream, isMuted);
    return isMuted;
  }

  async function hasInboundAudio(callId) {
    const pc = peerConnection;
    if (!pc || !isSameActivePc(pc, callId)) return false;
    async function packets() {
      let count = 0;
      for (const stat of (await pc.getStats()).values()) {
        if (stat.type === "inbound-rtp" && (stat.kind || stat.mediaType) === "audio") {
          count += stat.packetsReceived || 0;
        }
      }
      return count;
    }
    try {
      const before = await packets();
      for (let i = 0; i < 8 && isSameActivePc(pc, callId); i++) {
        await new Promise(resolve => setTimeout(resolve, 250));
        if (await packets() > before && isSameActivePc(pc, callId) && pc.connectionState === "connected") return true;
      }
    } catch {
      // Closing or replacing the peer invalidates this sample.
    }
    return false;
  }

  function getState() {
    return {
      activeCallId,
      hasPeerConnection: Boolean(peerConnection),
      hasLocalStream: Boolean(localStream),
      hasRemoteStream: Boolean(remoteStream),
      hasPendingOffer: Boolean(pendingOffer),
      pendingIceCandidateCount: pendingIceCandidates.length,
      listenersBound,
      isMuted,
      connectionState: peerConnection?.connectionState || "closed",
    };
  }

  return {
    fetchIceServers,
    requestMicrophone,
    startCall,
    hangup,
    cleanup,
    setMuted,
    hasInboundAudio,
    getState,
  };
}
