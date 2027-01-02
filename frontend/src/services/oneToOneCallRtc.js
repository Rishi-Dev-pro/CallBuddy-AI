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
  const MAX_BUFFERED_REMOTE_CANDIDATES = 64;
  let listenersBound = false;
  let isCleaningUp = false;
  let isMuted = false;
  let isPolite = false;
  let currentSdpEpoch = 0;
  let makingOffer = false;
  let isSettingRemoteAnswerPending = false;
  let incomingOfferInFlight = false;
  let iceRestartInFlight = false;
  let awaitingRestartAckEpoch = false;
  let hasOrphanedTentativeOffer = false;
  let awaitingAnswerForEpoch = false;
  let currentRestartToken = 0;
  let pendingAuthoritativeOfferEpoch = 0;
  let pendingRestartLocalCandidates = [];
  let activeRestartAbort = null;
  let lastAppliedAnswerEpoch = -1;
  let lastAppliedIncomingRestartEpoch = 0;
  let restartStateWaiters = new Set();

  function notifyRestartWaiters() {
    for (const wake of restartStateWaiters) {
      wake();
    }
  }

  function abortActiveRestart(reason = "RESTART_CANCELLED") {
    currentRestartToken += 1;
    if (awaitingRestartAckEpoch) {
      hasOrphanedTentativeOffer = true;
    }
    iceRestartInFlight = false;
    awaitingRestartAckEpoch = false;
    pendingRestartLocalCandidates = [];
    if (typeof activeRestartAbort === "function") {
      const cancelFn = activeRestartAbort;
      activeRestartAbort = null;
      cancelFn(reason);
    }
    notifyRestartWaiters();
  }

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
    for (const entry of queued) {
      if (!isSameActivePc(targetPc, targetCallId)) return;
      const cand = entry && Object.prototype.hasOwnProperty.call(entry, "candidate") && Object.prototype.hasOwnProperty.call(entry, "sdpEpoch")
        ? entry.candidate
        : entry;
      const candEpoch = entry && Object.prototype.hasOwnProperty.call(entry, "sdpEpoch") ? entry.sdpEpoch : null;
      if (currentSdpEpoch > 0 && candEpoch !== currentSdpEpoch) {
        continue;
      }
      try {
        await targetPc.addIceCandidate(cand);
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

    const incomingEpoch =
      typeof payload.sdpEpoch === "number" && Number.isSafeInteger(payload.sdpEpoch)
        ? payload.sdpEpoch
        : null;
    if (currentSdpEpoch > 0 && (incomingEpoch === null || incomingEpoch <= currentSdpEpoch)) {
      return;
    }
    if (incomingEpoch !== null && incomingEpoch < currentSdpEpoch) {
      return;
    }

    // Buffer offers arriving while getUserMedia() / fetchIceServers() is still pending
    if (!peerConnection) {
      if (
        !pendingOffer ||
        (incomingEpoch !== null && (pendingOffer.sdpEpoch === null || incomingEpoch > pendingOffer.sdpEpoch))
      ) {
        pendingOffer = { description: payload.description, sdpEpoch: incomingEpoch };
      }
      return;
    }

    const targetPc = peerConnection;
    const targetCallId = activeCallId;
    const attemptToken = currentAttemptToken;
    const isAuthoritativeHigherEpoch = incomingEpoch !== null && incomingEpoch > currentSdpEpoch;
    if (isAuthoritativeHigherEpoch) {
      pendingAuthoritativeOfferEpoch = Math.max(pendingAuthoritativeOfferEpoch, incomingEpoch);
      if (awaitingRestartAckEpoch) {
        awaitingRestartAckEpoch = false;
        pendingRestartLocalCandidates = [];
      }
    }
    const offerCollision =
      makingOffer ||
      isSettingRemoteAnswerPending ||
      (typeof targetPc.signalingState === "string" && targetPc.signalingState !== "stable");

    if (offerCollision && !isPolite && !isAuthoritativeHigherEpoch) {
      return;
    }

    incomingOfferInFlight = true;
    try {
      if (
        offerCollision &&
        (isPolite || isAuthoritativeHigherEpoch) &&
        typeof targetPc.signalingState === "string" &&
        targetPc.signalingState !== "stable"
      ) {
        await targetPc.setLocalDescription({ type: "rollback" });
        if (!isSameActivePc(targetPc, targetCallId) || attemptToken !== currentAttemptToken) return;
      }

      await targetPc.setRemoteDescription(payload.description);
      if (!isSameActivePc(targetPc, targetCallId) || attemptToken !== currentAttemptToken) return;

      if (incomingEpoch !== null && incomingEpoch > currentSdpEpoch) {
        currentSdpEpoch = incomingEpoch;
        awaitingAnswerForEpoch = false;
        pendingIceCandidates = pendingIceCandidates.filter((e) => e.sdpEpoch === currentSdpEpoch);
      }

      await flushPendingIceCandidates(targetPc, targetCallId);
      if (!isSameActivePc(targetPc, targetCallId) || attemptToken !== currentAttemptToken) return;

      const answer = await targetPc.createAnswer();
      if (!isSameActivePc(targetPc, targetCallId) || attemptToken !== currentAttemptToken) return;

      await targetPc.setLocalDescription(answer);
      if (!isSameActivePc(targetPc, targetCallId) || attemptToken !== currentAttemptToken) return;

      const answerEpoch = incomingEpoch !== null ? incomingEpoch : currentSdpEpoch > 0 ? currentSdpEpoch : undefined;
      socket?.emit("call:signal:answer", {
        callId: targetCallId,
        description: { type: answer.type, sdp: answer.sdp },
        ...(answerEpoch !== undefined ? { sdpEpoch: answerEpoch } : {}),
      });
      if (incomingEpoch !== null && incomingEpoch > 0) {
        lastAppliedIncomingRestartEpoch = Math.max(lastAppliedIncomingRestartEpoch, incomingEpoch);
        notifyRestartWaiters();
      }
    } catch (err) {
      if (!isSameActivePc(targetPc, targetCallId) || attemptToken !== currentAttemptToken) return;
      onError({
        code: "SDP_ANSWER_ERROR",
        message: err?.message || "Failed to process incoming SDP offer.",
      });
    } finally {
      if (attemptToken === currentAttemptToken) {
        incomingOfferInFlight = false;
        notifyRestartWaiters();
      }
    }
  }

  async function handleIncomingAnswer(payload) {
    if (!peerConnection || !payload || payload.callId !== activeCallId || !payload.description) {
      return;
    }
    const answerEpoch =
      typeof payload.sdpEpoch === "number" && Number.isSafeInteger(payload.sdpEpoch)
        ? payload.sdpEpoch
        : null;
    if (currentSdpEpoch > 0 && (answerEpoch !== currentSdpEpoch || answerEpoch <= lastAppliedAnswerEpoch)) {
      return;
    }
    if (currentSdpEpoch === 0 && answerEpoch !== null && answerEpoch !== 0) {
      return;
    }

    const targetPc = peerConnection;
    const targetCallId = activeCallId;
    const attemptToken = currentAttemptToken;
    if (
      isSettingRemoteAnswerPending ||
      (typeof targetPc.signalingState === "string" && targetPc.signalingState !== "have-local-offer")
    ) {
      return;
    }

    isSettingRemoteAnswerPending = true;
    try {
      await targetPc.setRemoteDescription(payload.description);
      if (!isSameActivePc(targetPc, targetCallId) || attemptToken !== currentAttemptToken) return;

      awaitingAnswerForEpoch = false;
      lastAppliedAnswerEpoch = Math.max(
        lastAppliedAnswerEpoch,
        answerEpoch !== null ? answerEpoch : currentSdpEpoch
      );
      await flushPendingIceCandidates(targetPc, targetCallId);
      notifyRestartWaiters();
    } catch (err) {
      if (!isSameActivePc(targetPc, targetCallId) || attemptToken !== currentAttemptToken) return;
      onError({
        code: "SDP_REMOTE_ERROR",
        message: err?.message || "Failed to apply remote SDP answer.",
      });
    } finally {
      if (attemptToken === currentAttemptToken) {
        isSettingRemoteAnswerPending = false;
      }
    }
  }

  async function handleIncomingIceCandidate(payload) {
    if (!payload || payload.callId !== activeCallId || !payload.candidate) {
      return;
    }
    const candEpoch =
      typeof payload.sdpEpoch === "number" && Number.isSafeInteger(payload.sdpEpoch)
        ? payload.sdpEpoch
        : null;
    if (currentSdpEpoch > 0 && candEpoch === null) {
      return;
    }
    if (candEpoch !== null && candEpoch < currentSdpEpoch) {
      return;
    }
    if (candEpoch !== null && candEpoch > currentSdpEpoch + 1) {
      return;
    }

    const shouldBufferForNextOrPendingEpoch =
      (candEpoch !== null && candEpoch > currentSdpEpoch) ||
      (currentSdpEpoch > 0 && awaitingAnswerForEpoch && candEpoch === currentSdpEpoch);

    if (!peerConnection || !peerConnection.remoteDescription || shouldBufferForNextOrPendingEpoch) {
      if (pendingIceCandidates.length < MAX_BUFFERED_REMOTE_CANDIDATES) {
        pendingIceCandidates.push({ candidate: payload.candidate, sdpEpoch: candEpoch });
      }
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

  function handleSocketDisconnect() {
    abortActiveRestart("SOCKET_DISCONNECTED");
  }

  function bindSocketListeners() {
    if (!socket || listenersBound) return;
    socket.on("call:signal:offer", handleIncomingOffer);
    socket.on("call:signal:answer", handleIncomingAnswer);
    socket.on("call:signal:ice-candidate", handleIncomingIceCandidate);
    socket.on("call:ended", handleCallEnded);
    socket.on("call:error", handleCallError);
    socket.on("disconnect", handleSocketDisconnect);
    listenersBound = true;
  }

  function unbindSocketListeners() {
    if (!socket || !listenersBound) return;
    socket.off("call:signal:offer", handleIncomingOffer);
    socket.off("call:signal:answer", handleIncomingAnswer);
    socket.off("call:signal:ice-candidate", handleIncomingIceCandidate);
    socket.off("call:ended", handleCallEnded);
    socket.off("call:error", handleCallError);
    socket.off("disconnect", handleSocketDisconnect);
    listenersBound = false;
  }

  function cleanup() {
    if (isCleaningUp) return;
    isCleaningUp = true;
    try {
      currentAttemptToken += 1;
      clearDisconnectTimer();
      abortActiveRestart("CLEANUP");
      unbindSocketListeners();
      pendingOffer = null;
      pendingIceCandidates = [];
      isPolite = false;
      currentSdpEpoch = 0;
      makingOffer = false;
      isSettingRemoteAnswerPending = false;
      incomingOfferInFlight = false;
      iceRestartInFlight = false;
      awaitingRestartAckEpoch = false;
      hasOrphanedTentativeOffer = false;
      awaitingAnswerForEpoch = false;
      pendingAuthoritativeOfferEpoch = 0;
      pendingRestartLocalCandidates = [];
      lastAppliedAnswerEpoch = -1;
      lastAppliedIncomingRestartEpoch = 0;
      restartStateWaiters.clear();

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
    isPolite = !isCaller;
    currentSdpEpoch = 0;
    makingOffer = false;
    isSettingRemoteAnswerPending = false;
    incomingOfferInFlight = false;
    iceRestartInFlight = false;
    awaitingRestartAckEpoch = false;
    hasOrphanedTentativeOffer = false;
    awaitingAnswerForEpoch = false;
    pendingAuthoritativeOfferEpoch = 0;
    pendingRestartLocalCandidates = [];
    activeRestartAbort = null;
    currentRestartToken += 1;
    lastAppliedAnswerEpoch = -1;
    lastAppliedIncomingRestartEpoch = 0;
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
          const candidateObj = {
            candidate: event.candidate.candidate,
            sdpMid: event.candidate.sdpMid ?? null,
            sdpMLineIndex: event.candidate.sdpMLineIndex ?? null,
            usernameFragment: event.candidate.usernameFragment ?? null,
          };
          if (awaitingRestartAckEpoch) {
            pendingRestartLocalCandidates.push(candidateObj);
            return;
          }
          socket.emit("call:signal:ice-candidate", {
            callId,
            ...(currentSdpEpoch > 0 ? { sdpEpoch: currentSdpEpoch } : {}),
            candidate: candidateObj,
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
          notifyRestartWaiters();
        } else if (iceRestartInFlight) {
          // Single-owner teardown: defer disconnect/failed teardown while ICE restart owns recovery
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
          if (nextState === "closed") {
            notifyRestartWaiters();
          }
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
        makingOffer = true;
        try {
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
        } finally {
          if (attemptToken === currentAttemptToken) {
            makingOffer = false;
          }
        }
      } else if (pendingOffer) {
        const bufferedOffer = pendingOffer;
        pendingOffer = null;
        await handleIncomingOffer({
          callId,
          description: bufferedOffer.description || bufferedOffer,
          ...(bufferedOffer.sdpEpoch !== undefined && bufferedOffer.sdpEpoch !== null
            ? { sdpEpoch: bufferedOffer.sdpEpoch }
            : {}),
        });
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

  async function hasInboundAudio(callId, { timeoutMs = 2000 } = {}) {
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
      const stepMs = 250;
      const maxSteps = Math.max(1, Math.ceil(timeoutMs / stepMs));
      const deadline = Date.now() + timeoutMs;
      for (let i = 0; i < maxSteps && isSameActivePc(pc, callId); i++) {
        const waitMs = Math.min(stepMs, Math.max(25, deadline - Date.now()));
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        if (await packets() > before && isSameActivePc(pc, callId) && pc.connectionState === "connected") {
          return true;
        }
        if (Date.now() >= deadline) break;
      }
    } catch {
      // Closing or replacing the peer invalidates this sample.
    }
    return false;
  }

  async function restartIce(callId = activeCallId, { postRestartConnectTimeoutMs = 5000 } = {}) {
    const pc = peerConnection;
    if (!pc || !isSameActivePc(pc, callId) || !socket?.connected || iceRestartInFlight || makingOffer) {
      return { ok: false, code: "INVALID_CALL_STATE" };
    }

    const attemptToken = currentAttemptToken;
    const restartToken = ++currentRestartToken;
    const baseEpoch = currentSdpEpoch;
    iceRestartInFlight = true;
    awaitingRestartAckEpoch = false;
    pendingRestartLocalCandidates = [];
    clearDisconnectTimer();
    const budgetMs = Math.max(400, Number(postRestartConnectTimeoutMs) || 5000);
    const deadline = Date.now() + budgetMs;

    const isCurrentAttempt = () =>
      attemptToken === currentAttemptToken && restartToken === currentRestartToken;
    const isCurrentAndActive = () =>
      isCurrentAttempt() && isSameActivePc(pc, callId);

    const isTransportConnected = () =>
      pc.connectionState !== "failed" &&
      pc.connectionState !== "disconnected" &&
      (pc.connectionState === "connected" ||
        pc.iceConnectionState === "connected" ||
        pc.iceConnectionState === "completed");

    async function waitForRestartCondition(predicate) {
      if (predicate()) return true;
      await new Promise((resolve) => {
        const onCheck = () => {
          if (!isCurrentAndActive() || predicate() || Date.now() >= deadline) {
            cleanupWaiter();
            resolve();
          }
        };
        const timer = globalThis.setTimeout(onCheck, Math.max(20, deadline - Date.now()));
        const cleanupWaiter = () => {
          globalThis.clearTimeout(timer);
          restartStateWaiters.delete(onCheck);
        };
        restartStateWaiters.add(onCheck);
      });
      return isCurrentAndActive() && predicate();
    }

    async function joinSupersededRemoteEpoch() {
      const readyRemote = await waitForRestartCondition(
        () =>
          currentSdpEpoch > baseEpoch &&
          !incomingOfferInFlight &&
          lastAppliedIncomingRestartEpoch >= currentSdpEpoch &&
          isTransportConnected()
      );
      if (!isCurrentAndActive()) return { ok: false, code: "RESTART_CANCELLED" };
      if (!readyRemote) return { ok: false, code: "ICE_RESTART_TIMEOUT" };
      const flowing = await hasInboundAudio(callId, { timeoutMs: Math.max(300, deadline - Date.now()) });
      if (!isCurrentAndActive()) return { ok: false, code: "RESTART_CANCELLED" };
      if (!flowing) return { ok: false, code: "NO_INBOUND_AUDIO" };
      return { ok: true, sdpEpoch: currentSdpEpoch, supersededByRemoteOffer: true };
    }

    try {
      if (hasOrphanedTentativeOffer) {
        hasOrphanedTentativeOffer = false;
        if (!incomingOfferInFlight && pc.signalingState === "have-local-offer") {
          await pc.setLocalDescription({ type: "rollback" }).catch(() => {});
          if (!isCurrentAndActive()) {
            return { ok: false, code: "RESTART_CANCELLED" };
          }
        }
      }

      let offer;
      makingOffer = true;
      try {
        offer = await pc.createOffer({ iceRestart: true });
      } finally {
        if (attemptToken === currentAttemptToken) {
          makingOffer = false;
        }
      }

      if (!isCurrentAndActive()) {
        return { ok: false, code: "RESTART_CANCELLED" };
      }

      // If a higher CAS epoch arrived or is being applied while createOffer was pending, join it cleanly
      const knownHigherBeforeLocal = Math.max(currentSdpEpoch, pendingAuthoritativeOfferEpoch);
      if (knownHigherBeforeLocal > baseEpoch || incomingOfferInFlight) {
        if (knownHigherBeforeLocal > baseEpoch || pendingAuthoritativeOfferEpoch > baseEpoch) {
          return joinSupersededRemoteEpoch();
        }
        return { ok: false, code: "INVALID_CALL_STATE" };
      }
      if (typeof pc.signalingState === "string" && pc.signalingState !== "stable") {
        return { ok: false, code: "INVALID_CALL_STATE" };
      }

      awaitingRestartAckEpoch = true;
      await pc.setLocalDescription(offer);
      if (!isCurrentAndActive()) {
        if (isCurrentAttempt()) {
          awaitingRestartAckEpoch = false;
          pendingRestartLocalCandidates = [];
        }
        return { ok: false, code: "RESTART_CANCELLED" };
      }

      const offerAck = await new Promise((resolve) => {
        let settled = false;
        let ackTimeout = null;
        const finishAck = (val) => {
          if (ackTimeout !== null) {
            globalThis.clearTimeout(ackTimeout);
            ackTimeout = null;
          }
          if (activeRestartAbort === abortAck) {
            activeRestartAbort = null;
          }
          if (!settled) {
            settled = true;
            resolve(val);
          }
        };
        const abortAck = (reason) => finishAck({ ok: false, code: reason || "RESTART_CANCELLED" });
        activeRestartAbort = abortAck;
        ackTimeout = globalThis.setTimeout(() => {
          finishAck({ ok: false, code: "ICE_RESTART_TIMEOUT" });
        }, Math.max(200, deadline - Date.now()));
        try {
          socket.emit(
            "call:signal:offer",
            {
              callId,
              iceRestart: true,
              sdpEpoch: baseEpoch,
              description: { type: offer.type, sdp: offer.sdp },
            },
            (ack) => {
              finishAck(ack || { ok: false, code: "ICE_RESTART_REJECTED" });
            }
          );
        } catch (emitErr) {
          finishAck({ ok: false, code: "SOCKET_EMIT_ERROR", error: emitErr?.message });
        }
      });

      if (!isCurrentAttempt()) {
        return { ok: false, code: offerAck?.code || "RESTART_CANCELLED" };
      }

      awaitingRestartAckEpoch = false;

      if (!offerAck?.ok || !isSameActivePc(pc, callId)) {
        const ackServerEpoch =
          typeof offerAck?.currentSdpEpoch === "number" && Number.isSafeInteger(offerAck.currentSdpEpoch)
            ? offerAck.currentSdpEpoch
            : 0;
        const authoritativeHigherEpoch = Math.max(
          currentSdpEpoch,
          pendingAuthoritativeOfferEpoch,
          ackServerEpoch
        );

        if (pendingAuthoritativeOfferEpoch <= baseEpoch && !incomingOfferInFlight) {
          pendingRestartLocalCandidates = [];
          if (isSameActivePc(pc, callId) && pc.signalingState === "have-local-offer") {
            await pc.setLocalDescription({ type: "rollback" }).catch(() => {});
          }
        }
        if (!isCurrentAndActive()) {
          return { ok: false, code: "RESTART_CANCELLED" };
        }
        if (offerAck?.code === "STALE_NEGOTIATION" && authoritativeHigherEpoch > baseEpoch) {
          return joinSupersededRemoteEpoch();
        }
        return { ok: false, code: offerAck?.code || "STALE_NEGOTIATION", error: offerAck?.error };
      }

      if (
        typeof offerAck.sdpEpoch !== "number" ||
        !Number.isSafeInteger(offerAck.sdpEpoch) ||
        offerAck.sdpEpoch <= baseEpoch
      ) {
        pendingRestartLocalCandidates = [];
        return { ok: false, code: "INVALID_SDP_EPOCH" };
      }

      const targetEpoch = offerAck.sdpEpoch;
      currentSdpEpoch = targetEpoch;
      awaitingAnswerForEpoch = lastAppliedAnswerEpoch < targetEpoch;

      const queuedLocal = pendingRestartLocalCandidates;
      pendingRestartLocalCandidates = [];
      for (const candidateObj of queuedLocal) {
        if (!isCurrentAndActive() || !socket?.connected) break;
        socket.emit("call:signal:ice-candidate", {
          callId,
          sdpEpoch: targetEpoch,
          candidate: candidateObj,
        });
      }

      const readyPostRestart = await waitForRestartCondition(
        () => lastAppliedAnswerEpoch >= targetEpoch && isTransportConnected()
      );
      if (!isCurrentAndActive()) return { ok: false, code: "RESTART_CANCELLED" };
      if (!readyPostRestart) {
        return { ok: false, code: "ICE_RESTART_TIMEOUT" };
      }

      const remainingAudioBudgetMs = Math.max(300, deadline - Date.now());
      const flowing = await hasInboundAudio(callId, { timeoutMs: remainingAudioBudgetMs });
      if (!isCurrentAndActive()) return { ok: false, code: "RESTART_CANCELLED" };
      if (!flowing) {
        return { ok: false, code: "NO_INBOUND_AUDIO" };
      }

      return { ok: true, sdpEpoch: currentSdpEpoch };
    } catch (err) {
      return { ok: false, code: err?.code || "ICE_RESTART_FAILED", error: err?.message };
    } finally {
      if (attemptToken === currentAttemptToken && restartToken === currentRestartToken) {
        awaitingRestartAckEpoch = false;
        pendingRestartLocalCandidates = [];
        iceRestartInFlight = false;
      }
    }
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
      sdpEpoch: currentSdpEpoch,
      iceRestartInFlight,
      connectionState: peerConnection?.connectionState || "closed",
    };
  }

  return {
    fetchIceServers,
    requestMicrophone,
    startCall,
    restartIce,
    hangup,
    cleanup,
    setMuted,
    hasInboundAudio,
    getState,
  };
}
