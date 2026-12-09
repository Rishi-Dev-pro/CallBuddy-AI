import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import axios from "axios";
import { io } from "socket.io-client";
import {
  CircleAlert,
  Copy,
  Mic,
  MicOff,
  PhoneOff,
  ShieldCheck,
  Users,
  Volume2,
  Waves,
} from "lucide-react";
import "./VoiceRoom.css";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:5000";

function getRoomIdFromPath() {
  const parts = window.location.pathname.split("/").filter(Boolean);
  const voiceRoomIndex = parts.indexOf("voice-room");

  return voiceRoomIndex >= 0 ? parts[voiceRoomIndex + 1] : null;
}

function formatTime(dateString) {
  if (!dateString) return "NOW";

  return new Date(dateString).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function getStoredParticipant(roomId) {
  try {
    const saved = sessionStorage.getItem(`callbuddy_voice_${roomId}`);
    return saved ? JSON.parse(saved) : null;
  } catch {
    return null;
  }
}

function saveParticipant(roomId, participant) {
  const minimalData = {
    participantId: participant.participantId,
    participantName: participant.participantName || participant.name,
    isHost: participant.isHost,
    isLoggedIn: participant.isLoggedIn || Boolean(participant.userId),
    roomToken: participant.roomToken,
  };

  sessionStorage.setItem(
    `callbuddy_voice_${roomId}`,
    JSON.stringify(minimalData)
  );
}

function getSupportedAudioMimeType() {
  if (!window.MediaRecorder) return "";

  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/aac",
    "audio/ogg;codecs=opus",
  ];

  return (
    candidates.find((mimeType) => MediaRecorder.isTypeSupported(mimeType)) || ""
  );
}

function VoiceRoom({ token, currentUser, isAuthLoading = false }) {
  const urlRoomId = useMemo(() => getRoomIdFromPath(), []);

  const [room, setRoom] = useState(null);
  const [participant, setParticipant] = useState(null);
  const [guestName, setGuestName] = useState("");
  const [status, setStatus] = useState(urlRoomId ? "CONNECTING" : "LINK ERROR");
  const [error, setError] = useState(
    urlRoomId ? "" : "This Voice Room link is incomplete."
  );
  const [isJoining, setIsJoining] = useState(false);
  const [endScreen, setEndScreen] = useState(null);
  
  const [isInitializing, setIsInitializing] = useState(true);

  const [isListening, setIsListening] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isThinking, setIsThinking] = useState(false);
  const [liveSpeech, setLiveSpeech] = useState("");
  const [friendMicEnabled, setFriendMicEnabled] = useState(true);
  const [aiSpeakerMode, setAiSpeakerMode] = useState("private");
  const [privateTranscript, setPrivateTranscript] = useState([]);
  const [privacyStates, setPrivacyStates] = useState({});
  const [roomTimeline, setRoomTimeline] = useState([]);
  const [isParticipantPanelOpen, setIsParticipantPanelOpen] = useState(false);

  const transcriptEndRef = useRef(null);
  const transcriptListRef = useRef(null);
  const mediaRecorderRef = useRef(null);
  const recordingMimeTypeRef = useRef("");
  const audioContextRef = useRef(null);
  const analyserRef = useRef(null);
  const silenceMonitorRef = useRef(null);
  const segmentChunksRef = useRef([]);
  const shouldUploadSegmentRef = useRef(false);
  const segmentHadSpeechRef = useRef(false);
  const segmentStartedAtRef = useRef(0);
  const segmentRestartTimerRef = useRef(null);
  const aiMicEnabledRef = useRef(false);
  const speechDetectedRef = useRef(false);
  const lastVoiceActivityRef = useRef(0);
  const lastFinalChunkAtRef = useRef(0);
  const socketRef = useRef(null);
  const lastSpokenAiMessageRef = useRef("");
  const localStreamRef = useRef(null);
  const aiStreamRef = useRef(null);
  const friendMicEnabledRef = useRef(true);
  const aiSpeakerModeRef = useRef("private");
  const peerConnectionsRef = useRef(new Map());
  const remoteAudioContainerRef = useRef(null);

  const participantRef = useRef(null);
  const isSpeakingRef = useRef(false);
  const isThinkingRef = useRef(false);

  const [isTranscriptAtBottom, setIsTranscriptAtBottom] = useState(true);
  const [lastReadTranscriptCount, setLastReadTranscriptCount] = useState(0);

  const canonicalRoomId = room?.id || urlRoomId;
  const canonicalRoomIdRef = useRef(canonicalRoomId);
  const effectiveToken = token || participant?.roomToken;
  const effectiveTokenRef = useRef(effectiveToken);

  useEffect(() => {
    canonicalRoomIdRef.current = canonicalRoomId;
  }, [canonicalRoomId]);

  useEffect(() => {
    effectiveTokenRef.current = effectiveToken;
  }, [effectiveToken]);

  const authHeaders = useMemo(() => {
    return effectiveToken
      ? {
          headers: {
            Authorization: `Bearer ${effectiveToken}`,
          },
        }
      : {};
  }, [effectiveToken]);

  useEffect(() => {
    participantRef.current = participant;
  }, [participant]);

  useEffect(() => {
    friendMicEnabledRef.current = friendMicEnabled;
    localStreamRef.current
      ?.getAudioTracks()
      .forEach((track) => {
        track.enabled = friendMicEnabled;
      });
  }, [friendMicEnabled]);

  useEffect(() => {
    aiSpeakerModeRef.current = aiSpeakerMode;
  }, [aiSpeakerMode]);

  const addTimelineEvent = (content) => {
    setRoomTimeline((current) =>
      [
        ...current,
        {
          id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          content,
          createdAt: new Date().toISOString(),
        },
      ].slice(-30)
    );
  };

  const publishPrivacyState = useCallback((override = {}) => {
    const activeRoomId = canonicalRoomIdRef.current;
    if (!activeRoomId || !participantRef.current?.participantId) return;

    const nextState = {
      friendMicEnabled: friendMicEnabledRef.current,
      aiMicEnabled: mediaRecorderRef.current?.state === "recording",
      aiSpeakerMode: aiSpeakerModeRef.current,
      aiMemoryEnabled: aiSpeakerModeRef.current === "shared",
      aiStatus: isThinkingRef.current
        ? "Thinking"
        : isSpeakingRef.current
        ? "Speaking"
        : "Idle",
      ...override,
    };

    setPrivacyStates((current) => ({
      ...current,
      [participantRef.current.participantId]: {
        participant: participantRef.current,
        state: nextState,
        updatedAt: new Date().toISOString(),
      },
    }));

    socketRef.current?.emit("voice-room:privacy-state", {
      roomId: activeRoomId,
      participant: participantRef.current,
      state: nextState,
    });
  }, []);

  const closePeerConnection = useCallback((peerId) => {
    const peerConnection = peerConnectionsRef.current.get(peerId);

    if (peerConnection) {
      peerConnection.ontrack = null;
      peerConnection.onicecandidate = null;
      peerConnection.close();
      peerConnectionsRef.current.delete(peerId);
    }

    const audioElement = document.getElementById(`callbuddy-peer-${peerId}`);

    if (audioElement) {
      audioElement.srcObject = null;
      audioElement.remove();
    }
  }, []);

  const createPeerConnection = useCallback(
    (peerId) => {
      const existingConnection = peerConnectionsRef.current.get(peerId);

      if (existingConnection) {
        return existingConnection;
      }

      const peerConnection = new RTCPeerConnection({
        iceServers: [
          { urls: "stun:stun.l.google.com:19302" },
          { urls: "stun:stun1.l.google.com:19302" },
        ],
      });

      localStreamRef.current?.getTracks().forEach((track) => {
        peerConnection.addTrack(track, localStreamRef.current);
      });

      peerConnection.onicecandidate = (event) => {
        if (event.candidate && socketRef.current?.connected) {
          socketRef.current.emit("webrtc:ice-candidate", {
            targetPeerId: peerId,
            candidate: event.candidate,
          });
        }
      };

      peerConnection.ontrack = (event) => {
        const remoteStream = event.streams[0];

        if (!remoteStream || !remoteAudioContainerRef.current) return;

        let audioElement = document.getElementById(`callbuddy-peer-${peerId}`);

        if (!audioElement) {
          audioElement = document.createElement("audio");
          audioElement.id = `callbuddy-peer-${peerId}`;
          audioElement.autoplay = true;
          audioElement.playsInline = true;
          remoteAudioContainerRef.current.appendChild(audioElement);
        }

        audioElement.srcObject = remoteStream;

        audioElement.play().catch(() => {});
      };

      peerConnection.onconnectionstatechange = () => {
        if (
          ["failed", "closed", "disconnected"].includes(
            peerConnection.connectionState
          )
        ) {
          closePeerConnection(peerId);
        }
      };

      peerConnectionsRef.current.set(peerId, peerConnection);

      return peerConnection;
    },
    [closePeerConnection]
  );

  const startLiveAudio = useCallback(async () => {
    if (localStreamRef.current) return true;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });

      stream.getAudioTracks().forEach((track) => {
        track.enabled = friendMicEnabledRef.current;
      });

      localStreamRef.current = stream;
      return true;
    } catch (microphoneError) {
      console.error("Live room microphone error:", microphoneError);
      window.alert(
        "Microphone access is needed for people in the room to hear you. Please allow it and join again."
      );
      return false;
    }
  }, []);

  const stopLiveAudio = useCallback(() => {
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    [...peerConnectionsRef.current.keys()].forEach(closePeerConnection);
  }, [closePeerConnection]);

  const startAiAudio = useCallback(async () => {
    if (aiStreamRef.current) return true;

    try {
      aiStreamRef.current = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });

      return true;
    } catch (microphoneError) {
      console.error("AI microphone error:", microphoneError);
      window.alert(
        "Microphone access is needed for AI listening. Please allow it and try again."
      );
      return false;
    }
  }, []);

  const stopAiAudio = useCallback(() => {
    aiStreamRef.current?.getTracks().forEach((track) => track.stop());
    aiStreamRef.current = null;
  }, []);

  const stopSilenceMonitor = useCallback(() => {
    if (silenceMonitorRef.current) {
      window.clearInterval(silenceMonitorRef.current);
      silenceMonitorRef.current = null;
    }

    if (segmentRestartTimerRef.current) {
      window.clearTimeout(segmentRestartTimerRef.current);
      segmentRestartTimerRef.current = null;
    }

    audioContextRef.current?.close().catch(() => {});
    audioContextRef.current = null;
    analyserRef.current = null;
    speechDetectedRef.current = false;
    lastVoiceActivityRef.current = 0;
  }, []);

  const speakReply = useCallback((text) => {
    if (!("speechSynthesis" in window)) {
      setIsThinking(false);
      isThinkingRef.current = false;
      return;
    }

    window.speechSynthesis.cancel();

    const utterance = new SpeechSynthesisUtterance(text);

    utterance.rate = 1;
    utterance.pitch = 1;
    utterance.volume = 1;

    utterance.onstart = () => {
      setIsThinking(false);
      isThinkingRef.current = false;
      setIsSpeaking(true);
      setStatus("CALLBUDDY SPEAKING");
    };

    const finishSpeaking = () => {
      setIsSpeaking(false);
      if (participantRef.current) {
        setStatus(
          participantRef.current.isHost ? "HOST CONNECTED" : "CONNECTED"
        );
      }
    };

    utterance.onend = finishSpeaking;
    utterance.onerror = finishSpeaking;

    window.speechSynthesis.speak(utterance);
  }, []);

  useEffect(() => {
    if (!room?.id || !participant?.participantId) return;

    const activeRoomId = room.id;
    const activeParticipantId = participant.participantId;
    const activeParticipant = participantRef.current || {
      participantId: activeParticipantId,
    };
    const authToken = effectiveTokenRef.current;

    const socket = io(API_URL, {
      transports: ["websocket", "polling"],
      auth: {
        token: authToken,
        roomToken: activeParticipant?.roomToken,
        roomId: activeRoomId,
        participantId: activeParticipantId,
      },
    });

    socketRef.current = socket;

    socket.on("connect", async () => {
      const audioReady = await startLiveAudio();

      if (!audioReady) {
        setStatus("MICROPHONE BLOCKED");
        socket.disconnect();
        return;
      }

      socket.emit("voice-room:join", {
        roomId: activeRoomId,
        participant: participantRef.current || activeParticipant,
      });

      window.setTimeout(() => publishPrivacyState(), 0);
    });

    socket.on("webrtc:existing-peers", async ({ peerIds }) => {
      for (const peerId of peerIds || []) {
        try {
          const peerConnection = createPeerConnection(peerId);
          const offer = await peerConnection.createOffer();
          await peerConnection.setLocalDescription(offer);

          socket.emit("webrtc:offer", {
            targetPeerId: peerId,
            offer,
          });
        } catch (webrtcError) {
          console.error("Could not create WebRTC offer:", webrtcError);
        }
      }
    });

    socket.on("webrtc:offer", async ({ fromPeerId, offer }) => {
      try {
        const peerConnection = createPeerConnection(fromPeerId);
        await peerConnection.setRemoteDescription(
          new RTCSessionDescription(offer)
        );

        const answer = await peerConnection.createAnswer();
        await peerConnection.setLocalDescription(answer);

        socket.emit("webrtc:answer", {
          targetPeerId: fromPeerId,
          answer,
        });
      } catch (webrtcError) {
        console.error("Could not answer WebRTC offer:", webrtcError);
      }
    });

    socket.on("webrtc:answer", async ({ fromPeerId, answer }) => {
      try {
        const peerConnection = peerConnectionsRef.current.get(fromPeerId);
        if (!peerConnection) return;
        await peerConnection.setRemoteDescription(
          new RTCSessionDescription(answer)
        );
      } catch (webrtcError) {
        console.error("Could not accept WebRTC answer:", webrtcError);
      }
    });

    socket.on("webrtc:ice-candidate", async ({ fromPeerId, candidate }) => {
      try {
        const peerConnection = peerConnectionsRef.current.get(fromPeerId);
        if (!peerConnection || !candidate) return;
        await peerConnection.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (webrtcError) {
        console.error("Could not add ICE candidate:", webrtcError);
      }
    });

    socket.on("webrtc:peer-left", ({ peerId }) => {
      if (peerId) {
        closePeerConnection(peerId);
      }
    });

    socket.on("voice-room:participant-joined", ({ participant: joined }) => {
      if (joined?.name || joined?.participantName) {
        addTimelineEvent(`${joined.name || joined.participantName} joined.`);
      }
      publishPrivacyState();
    });

    socket.on("voice-room:participant-left", ({ participant: left }) => {
      if (left?.name || left?.participantName) {
        addTimelineEvent(`${left.name || left.participantName} left.`);
      }
    });

    socket.on("voice-room:privacy-state", ({ participant: stateParticipant, state, updatedAt }) => {
      if (!stateParticipant?.participantId || !state) return;

      setPrivacyStates((current) => ({
        ...current,
        [stateParticipant.participantId]: {
          participant: stateParticipant,
          state,
          updatedAt,
        },
      }));
    });

    socket.on("voice-room:updated", ({ room: updatedRoom, event }) => {
      setRoom(updatedRoom);

      const latestLine =
        updatedRoom?.transcript?.[updatedRoom.transcript.length - 1];

      if (
        event === "ai-replied" &&
        latestLine?.speakerType === "assistant" &&
        latestLine?.content
      ) {
        const aiMessageKey = `${latestLine.createdAt}_${latestLine.content}`;

        if (lastSpokenAiMessageRef.current !== aiMessageKey) {
          lastSpokenAiMessageRef.current = aiMessageKey;
          speakReply(latestLine.content);
        }
      }
    });

    socket.on("voice-room:transcript", ({ line, room: updatedRoom, visibility }) => {
      if (updatedRoom) {
        setRoom(updatedRoom);
      }

      if (visibility === "private" && line) {
        setPrivateTranscript((current) => [...current, line].slice(-60));
      }

      setLiveSpeech("");
      setIsThinking(false);
      isThinkingRef.current = false;
      setStatus(participantRef.current?.isHost ? "HOST CONNECTED" : "CONNECTED");
    });

    socket.on("voice-room:ai-thinking", () => {
      setIsThinking(true);
      isThinkingRef.current = true;
      setStatus("CALLBUDDY THINKING");
    });

    socket.on("voice-room:ai-response", ({ line, room: updatedRoom, visibility }) => {
      if (updatedRoom) {
        setRoom(updatedRoom);
      }

      if (visibility === "private" && line) {
        setPrivateTranscript((current) => [...current, line].slice(-60));
      }

      setIsThinking(false);
      isThinkingRef.current = false;

      if (line?.content) {
        const aiMessageKey = `${line.createdAt}_${line.content}`;

        if (lastSpokenAiMessageRef.current !== aiMessageKey) {
          lastSpokenAiMessageRef.current = aiMessageKey;
          speakReply(line.content);
        }
      }
    });

    socket.on("voice-room:speech-error", ({ error: speechError }) => {
      console.error("Voice transcription error:", speechError);
      setIsThinking(false);
      isThinkingRef.current = false;
      setStatus("VOICE ERROR");
    });

    socket.on("voice-room:ended", ({ room: endedRoom }) => {
      setRoom(endedRoom);

      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
        mediaRecorderRef.current.stop();
      }
      stopSilenceMonitor();
      stopAiAudio();
      stopLiveAudio();

      if ("speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }

      setIsListening(false);
      setIsThinking(false);
      setIsSpeaking(false);
      setStatus("ROOM ENDED");

      if (!participantRef.current?.isHost) {
        sessionStorage.removeItem(`callbuddy_voice_${urlRoomId}`);
        setEndScreen("guest");
      }
    });

    return () => {
      socket.emit("voice-room:leave", {
        roomId: activeRoomId,
        participant: participantRef.current || activeParticipant,
      });

      stopLiveAudio();
      stopAiAudio();
      socket.disconnect();

      if (socketRef.current === socket) {
        socketRef.current = null;
      }

      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
        mediaRecorderRef.current.stop();
      }
      stopSilenceMonitor();
      stopAiAudio();
      if ("speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, [
    room?.id,
    urlRoomId,
    participant?.participantId,
    publishPrivacyState,
    createPeerConnection,
    closePeerConnection,
    startLiveAudio,
    stopLiveAudio,
    stopAiAudio,
    stopSilenceMonitor,
    speakReply,
  ]);

  useEffect(() => {
    isSpeakingRef.current = isSpeaking;
  }, [isSpeaking]);

  useEffect(() => {
    isThinkingRef.current = isThinking;
  }, [isThinking]);

  useEffect(() => {
    publishPrivacyState();
  }, [friendMicEnabled, isListening, isThinking, isSpeaking, aiSpeakerMode, publishPrivacyState]);

  const visibleTranscript = useMemo(
    () => [...(room?.transcript || []), ...privateTranscript],
    [room?.transcript, privateTranscript]
  );

  const hasNewTranscript =
    !isTranscriptAtBottom && visibleTranscript.length > lastReadTranscriptCount;

  useEffect(() => {
    if (!isTranscriptAtBottom) return;

    transcriptEndRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "end",
    });
  }, [visibleTranscript.length, liveSpeech, isListening, isSpeaking, isThinking, isTranscriptAtBottom]);

  const handleTranscriptScroll = () => {
    const element = transcriptListRef.current;
    if (!element) return;

    const distanceFromBottom =
      element.scrollHeight - element.scrollTop - element.clientHeight;
    const nearBottom = distanceFromBottom < 80;

    if (nearBottom) {
      setIsTranscriptAtBottom(true);
      setLastReadTranscriptCount(visibleTranscript.length);
    } else {
      if (isTranscriptAtBottom) {
        setLastReadTranscriptCount(visibleTranscript.length);
      }
      setIsTranscriptAtBottom(false);
    }
  };

  const scrollTranscriptToBottom = () => {
    setIsTranscriptAtBottom(true);
    setLastReadTranscriptCount(visibleTranscript.length);
    transcriptEndRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "end",
    });
  };

  const loadRoom = useCallback(async () => {
    if (!urlRoomId) return;

    try {
      const response = await axios.get(`${API_URL}/api/voice-rooms/${urlRoomId}`, authHeaders);
      const loadedRoom = response.data.room;

      setRoom(loadedRoom);

      if (loadedRoom.status === "ended") {
        setStatus("ROOM ENDED");
        setIsInitializing(false);
      }
    } catch (requestError) {
      console.error("Could not load Voice Room:", requestError);
      setError(
        requestError.response?.data?.error ||
          "This Voice Room could not be found."
      );
      setStatus("OFFLINE");
    }
  }, [urlRoomId, authHeaders]);

  /* UNIVERSAL INITIALIZATION ENGINE */
  useEffect(() => {
    if (!room || !urlRoomId) return;
    if (isAuthLoading || !isInitializing) return;

    let cancelled = false;

    const initializeParticipant = async () => {
      await Promise.resolve();
      if (cancelled) return;

      if (room.status === "ended") {
        setIsInitializing(false);
        return;
      }

      const storedParticipant = getStoredParticipant(urlRoomId);

      // 1. Restore from session storage only when an auth/room token is actually available
      const hasValidSessionAuth = storedParticipant?.participantId
        ? storedParticipant.isLoggedIn
          ? Boolean(token)
          : Boolean(storedParticipant.roomToken)
        : false;

      if (hasValidSessionAuth) {
        setParticipant(storedParticipant);
        setStatus(storedParticipant.isHost ? "HOST CONNECTED" : "CONNECTED");
        setIsInitializing(false);
        return;
      }

      if (storedParticipant?.participantId) {
        sessionStorage.removeItem(`callbuddy_voice_${urlRoomId}`);
      }

      // 2. Handle logged-in users (Host OR Friend)
      if (currentUser) {
        const isRoomHost = String(room.hostUserId) === String(currentUser.id);

        if (isRoomHost) {
          const hostParticipant = room.participants?.find((item) => item.isHost);

          if (hostParticipant) {
            const restoredHost = {
              ...hostParticipant,
              participantName: currentUser.name,
              isLoggedIn: true,
              isHost: true,
            };

            setParticipant(restoredHost);
            saveParticipant(urlRoomId, restoredHost);
            setStatus("HOST CONNECTED");
          }
          setIsInitializing(false);
          return;
        }

        const existingFriend = room.participants?.find(
          (item) => String(item.userId) === String(currentUser.id) && !item.isHost
        );

        if (existingFriend) {
          const restoredFriend = {
            ...existingFriend,
            participantName: existingFriend.name,
            isLoggedIn: true,
          };

          setParticipant(restoredFriend);
          saveParticipant(urlRoomId, restoredFriend);
          setStatus("CONNECTED");
          setIsInitializing(false);
          return;
        }

        try {
          setStatus("AUTO JOINING...");
          const response = await axios.post(
            `${API_URL}/api/voice-rooms/${room.id || urlRoomId}/join`,
            { name: currentUser.name },
            authHeaders
          );

          if (cancelled) return;

          const joinedParticipant = response.data.participant;
          setParticipant(joinedParticipant);
          setRoom((prev) => response.data.room || prev);
          saveParticipant(urlRoomId, joinedParticipant);
          setStatus("CONNECTED");
        } catch (requestError) {
          console.error("Auto-join failed:", requestError);
          if (!cancelled) {
            setStatus("ROOM READY");
          }
        } finally {
          if (!cancelled) {
            setIsInitializing(false);
          }
        }
        return;
      }

      // 3. Unauthenticated guest -> Drop lock, show the join form
      setStatus("ROOM READY");
      setIsInitializing(false);
    };

    initializeParticipant();

    return () => {
      cancelled = true;
    };
  }, [room, currentUser, token, urlRoomId, isInitializing, authHeaders, isAuthLoading]);

  useEffect(() => {
    let active = true;

    Promise.resolve().then(() => {
      if (active) {
        loadRoom();
      }
    });

    const refreshTimer = window.setInterval(() => {
      loadRoom();
    }, 30000);

    return () => {
      active = false;
      window.clearInterval(refreshTimer);
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
        mediaRecorderRef.current.stop();
      }
      stopSilenceMonitor();
      stopAiAudio();

      if ("speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, [loadRoom, stopSilenceMonitor, stopAiAudio]);

  const joinRoom = async (event = null) => {
    event?.preventDefault();

    const activeRoomId = room?.id || urlRoomId;
    if (isJoining || !activeRoomId || room?.status === "ended") return;

    const typedName = currentUser ? currentUser.name : guestName.trim();

    if (!typedName) {
      window.alert("Please enter your name first.");
      return;
    }

    setIsJoining(true);

    try {
      const response = await axios.post(
        `${API_URL}/api/voice-rooms/${activeRoomId}/join`,
        { name: typedName },
        authHeaders
      );

      const joinedParticipant = response.data.participant;

      setParticipant(joinedParticipant);
      setRoom(response.data.room);
      saveParticipant(urlRoomId, joinedParticipant);

      setStatus("CONNECTED");
    } catch (requestError) {
      console.error("Could not join Voice Room:", requestError);
      window.alert(
        requestError.response?.data?.error ||
          requestError.message ||
          "Could not join this Voice Room."
      );
    } finally {
      setIsJoining(false);
    }
  };

  const emitAudioSegment = useCallback(async (blob) => {
    const activeRoomId = canonicalRoomIdRef.current;
    if (
      !blob?.size ||
      !activeRoomId ||
      !participantRef.current?.participantId ||
      !socketRef.current?.connected ||
      isSpeakingRef.current
    ) {
      return;
    }

    try {
      const chunk = await blob.arrayBuffer();

      socketRef.current.emit("voice-room:audio-chunk", {
        roomId: activeRoomId,
        participantId: participantRef.current.participantId,
        mimeType: recordingMimeTypeRef.current || blob.type || "audio/webm",
        aiSpeakerMode: aiSpeakerModeRef.current,
        isFinal: true,
        chunk,
      });
    } catch (chunkError) {
      console.error("Could not upload audio segment:", chunkError);
      setStatus("VOICE ERROR");
    }
  }, []);

  const stopCurrentAiSegment = useCallback((shouldUpload = false) => {
    const recorder = mediaRecorderRef.current;

    if (!recorder || recorder.state === "inactive") return;

    shouldUploadSegmentRef.current = shouldUpload;
    recorder.stop();
  }, []);

  const startSilenceMonitor = useCallback(
    (stream, recorder) => {
      stopSilenceMonitor();

      const AudioContext = window.AudioContext || window.webkitAudioContext;

      if (!AudioContext) return;

      const audioContext = new AudioContext();
      const analyser = audioContext.createAnalyser();
      const source = audioContext.createMediaStreamSource(stream);

      analyser.fftSize = 1024;
      source.connect(analyser);
      audioContextRef.current = audioContext;
      analyserRef.current = analyser;

      const samples = new Uint8Array(analyser.fftSize);

      silenceMonitorRef.current = window.setInterval(() => {
        if (recorder.state !== "recording") return;

        analyser.getByteTimeDomainData(samples);

        let sum = 0;

        for (const sample of samples) {
          const normalized = (sample - 128) / 128;
          sum += normalized * normalized;
        }

        const volume = Math.sqrt(sum / samples.length);
        const now = Date.now();
        const segmentAge = now - segmentStartedAtRef.current;

        if (volume > 0.026) {
          speechDetectedRef.current = true;
          segmentHadSpeechRef.current = true;
          lastVoiceActivityRef.current = now;
          return;
        }

        const pausedLongEnough =
          speechDetectedRef.current &&
          lastVoiceActivityRef.current &&
          now - lastVoiceActivityRef.current > 1700 &&
          now - lastFinalChunkAtRef.current > 1900 &&
          segmentAge > 900;

        const maxSegmentReached = segmentHadSpeechRef.current && segmentAge > 18000;

        if (pausedLongEnough || maxSegmentReached) {
          lastFinalChunkAtRef.current = now;
          speechDetectedRef.current = false;
          stopCurrentAiSegment(true);
        }
      }, 180);
    },
    [stopSilenceMonitor, stopCurrentAiSegment]
  );

  const startAiSegmentRef = useRef(null);

  const scheduleNextAiSegment = useCallback(() => {
    if (!aiMicEnabledRef.current || segmentRestartTimerRef.current) return;

    segmentRestartTimerRef.current = window.setTimeout(() => {
      segmentRestartTimerRef.current = null;
      startAiSegmentRef.current?.();
    }, 140);
  }, []);

  const startAiSegment = useCallback(() => {
    if (
      !aiMicEnabledRef.current ||
      !participantRef.current ||
      !socketRef.current?.connected ||
      !aiStreamRef.current ||
      mediaRecorderRef.current?.state === "recording"
    ) {
      return;
    }

    try {
      const mimeType = getSupportedAudioMimeType();
      const recorder = new MediaRecorder(
        aiStreamRef.current,
        mimeType ? { mimeType } : undefined
      );

      recordingMimeTypeRef.current = mimeType || recorder.mimeType || "audio/webm";
      segmentChunksRef.current = [];
      shouldUploadSegmentRef.current = false;
      segmentHadSpeechRef.current = false;
      speechDetectedRef.current = false;
      lastVoiceActivityRef.current = 0;
      segmentStartedAtRef.current = Date.now();

      recorder.onstart = () => {
        setIsListening(true);
        setLiveSpeech("");
        setStatus("AI LISTENING");
      };

      recorder.ondataavailable = (event) => {
        if (event.data?.size > 0) {
          segmentChunksRef.current.push(event.data);
        }
      };

      recorder.onerror = (event) => {
        console.error("MediaRecorder error:", event.error || event);
        setStatus("VOICE ERROR");
        stopSilenceMonitor();
      };

      recorder.onstop = () => {
        stopSilenceMonitor();

        const shouldUpload = shouldUploadSegmentRef.current && segmentHadSpeechRef.current;
        const chunks = segmentChunksRef.current;
        segmentChunksRef.current = [];
        shouldUploadSegmentRef.current = false;

        if (shouldUpload && chunks.length > 0) {
          const voiceBlob = new Blob(chunks, {
            type: recordingMimeTypeRef.current || recorder.mimeType || "audio/webm",
          });
          emitAudioSegment(voiceBlob);
        }

        if (aiMicEnabledRef.current) {
          scheduleNextAiSegment();
        } else {
          mediaRecorderRef.current = null;
          stopAiAudio();
          setIsListening(false);
          setLiveSpeech("");

          if (
            participantRef.current &&
            !isSpeakingRef.current &&
            !isThinkingRef.current
          ) {
            setStatus(
              participantRef.current.isHost ? "HOST CONNECTED" : "CONNECTED"
            );
          }
        }
      };

      mediaRecorderRef.current = recorder;
      startSilenceMonitor(aiStreamRef.current, recorder);
      recorder.start();
    } catch (recordingError) {
      console.error("Could not start AI segment recording:", recordingError);
      aiMicEnabledRef.current = false;
      setIsListening(false);
      setLiveSpeech("");
      setStatus("VOICE ERROR");
      window.alert(
        "Could not start AI listening. Please check microphone permission and try again."
      );
    }
  }, [
    emitAudioSegment,
    scheduleNextAiSegment,
    startSilenceMonitor,
    stopAiAudio,
    stopSilenceMonitor,
  ]);

  useEffect(() => {
    startAiSegmentRef.current = startAiSegment;
  }, [startAiSegment]);

  const startRecording = async () => {
    if (
      !participantRef.current ||
      !socketRef.current?.connected ||
      aiMicEnabledRef.current
    ) {
      return false;
    }

    if (!window.MediaRecorder) {
      window.alert(
        "Audio recording is not supported in this browser. Please update your browser and try again."
      );
      return false;
    }

    const audioReady = await startAiAudio();

    if (!audioReady || !aiStreamRef.current) {
      setStatus("MICROPHONE BLOCKED");
      return false;
    }

    aiMicEnabledRef.current = true;
    setIsListening(true);
    publishPrivacyState({ aiMicEnabled: true });
    startAiSegment();
    return true;
  };

  const stopRecording = (uploadPending = true) => {
    aiMicEnabledRef.current = false;

    if (segmentRestartTimerRef.current) {
      window.clearTimeout(segmentRestartTimerRef.current);
      segmentRestartTimerRef.current = null;
    }

    stopCurrentAiSegment(uploadPending && segmentHadSpeechRef.current);

    if (!mediaRecorderRef.current || mediaRecorderRef.current.state === "inactive") {
      mediaRecorderRef.current = null;
      stopSilenceMonitor();
      stopAiAudio();
      setIsListening(false);
      setLiveSpeech("");
    }

    publishPrivacyState({ aiMicEnabled: false });
  };

 const toggleFriendMic = () => {
  const nextValue = !friendMicEnabled;

  setFriendMicEnabled(nextValue);
  addTimelineEvent(
    `${participantRef.current?.participantName || participantRef.current?.name || "You"} ${
      nextValue ? "enabled" : "disabled"
    } Friend Mic.`
  );
  publishPrivacyState({ friendMicEnabled: nextValue });
};

 const toggleAiMic = async () => {
  if (
    !participant ||
    room?.status === "ended" ||
    (isListening ? false : isSpeaking || isThinking)
  ) {
    return;
  }

  if (isListening) {
    stopRecording();
    addTimelineEvent(
      `${participantRef.current?.participantName || participantRef.current?.name || "You"} disabled AI Mic.`
    );
    publishPrivacyState({ aiMicEnabled: false });
  } else {
    const started = await startRecording();
    if (!started) return;
    addTimelineEvent(
      `${participantRef.current?.participantName || participantRef.current?.name || "You"} enabled AI Mic.`
    );
    publishPrivacyState({ aiMicEnabled: true });
  }
};

  const toggleAiSpeakerMode = () => {
    const nextMode = aiSpeakerMode === "shared" ? "private" : "shared";

    setAiSpeakerMode(nextMode);
    addTimelineEvent(
      `AI Speaker switched to ${nextMode === "shared" ? "Shared" : "Private"}.`
    );
    publishPrivacyState({ aiSpeakerMode: nextMode });
  };

  const leaveRoom = async () => {
    stopRecording(false);
    stopAiAudio();
    stopLiveAudio();

    if ("speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }

    const activeRoomId = canonicalRoomIdRef.current;
    if (!participant || !activeRoomId) {
      window.location.assign("/");
      return;
    }

    try {
      if (participant.isHost) {
        const confirmed = window.confirm(
          "End this Voice Room for everyone? All guests will be disconnected."
        );

        if (!confirmed) return;

        await axios.post(
          `${API_URL}/api/voice-rooms/${activeRoomId}/end`,
          {},
          authHeaders
        );

        sessionStorage.removeItem(`callbuddy_voice_${urlRoomId}`);

        setRoom((currentRoom) =>
          currentRoom
            ? {
                ...currentRoom,
                status: "ended",
              }
            : currentRoom
        );

        setEndScreen("host");
        setStatus("ROOM ENDED");
        return;
      }

      await axios.post(
        `${API_URL}/api/voice-rooms/${activeRoomId}/leave`,
        {
          participantId: participant.participantId,
          roomToken: participant.roomToken,
        },
        authHeaders
      );

      sessionStorage.removeItem(`callbuddy_voice_${urlRoomId}`);
      setParticipant(null);
      setStatus("LEFT ROOM");
      await loadRoom();
    } catch (requestError) {
      console.error("Leave Voice Room error:", requestError);
      window.alert(
        requestError.response?.data?.error ||
          "Could not leave the Voice Room properly."
      );
    }
  };

  const copyRoomLink = async () => {
    const link = `${window.location.origin}/voice-room/${room?.inviteCode || urlRoomId}`;

    try {
      await navigator.clipboard.writeText(link);
      window.alert("Voice Room link copied.");
    } catch {
      window.prompt("Copy this Voice Room link:", link);
    }
  };

  const returnToCallBuddy = () => {
    window.location.assign("/");
  };

  const viewVoiceArchive = () => {
    window.location.assign("/?section=voice-archive");
  };

  if (error) {
    return (
      <main className="voice-room-shell">
        <section className="voice-room-error-card">
          <CircleAlert size={28} />
          <span>VOICE ROOM ERROR</span>
          <h1>{error}</h1>

          <button type="button" onClick={() => window.location.assign("/")}>
            RETURN TO CALLBUDDY
          </button>
        </section>
      </main>
    );
  }

  const selfPrivacyState = {
    friendMicEnabled,
    aiMicEnabled: isListening,
    aiSpeakerMode,
    aiMemoryEnabled: aiSpeakerMode === "shared",
    aiListening: isListening,
    aiStatus: isThinking ? "Thinking" : isSpeaking ? "Speaking" : "Idle",
  };
  const participantRows = room?.participants || [];
  const recentlyLeftRows = room?.recentlyLeft || [];

  if (endScreen) {
    const isHostEndScreen = endScreen === "host";

    return (
      <main className="voice-room-shell voice-room-ended-shell">
        <section className="voice-room-ended-card">
          <div className="voice-room-ended-icon">
            <PhoneOff size={30} />
          </div>

          <span className="voice-room-ended-kicker">
            {isHostEndScreen ? "VOICE ROOM CLOSED" : "CALL ENDED"}
          </span>

          <h1>
            {isHostEndScreen
              ? "You ended this Voice Room."
              : "The host ended this Voice Room."}
          </h1>

          <p>
            {isHostEndScreen
              ? "The transcript is safely stored in your private Voice Archive."
              : currentUser
              ? "You can return to your CallBuddy home page."
              : "Thanks for joining the conversation."}
          </p>

          <div className="voice-room-ended-actions">
            {isHostEndScreen && (
              <button
                type="button"
                className="voice-ended-primary"
                onClick={viewVoiceArchive}
              >
                <Volume2 size={17} />
                VIEW VOICE ARCHIVE
              </button>
            )}

            <button
              type="button"
              className={
                isHostEndScreen
                  ? "voice-ended-secondary"
                  : "voice-ended-primary"
              }
              onClick={returnToCallBuddy}
            >
              <Waves size={17} />
              {currentUser ? "RETURN TO CALLBUDDY" : "GO TO LOGIN"}
            </button>
          </div>
        </section>
      </main>
    );
  }

  return (
    <main className="voice-room-shell">
      <div
        ref={remoteAudioContainerRef}
        className="voice-remote-audio"
        aria-hidden="true"
      />
      <header className="voice-room-topbar">
        <div className="voice-room-brand">
          <div className="voice-room-brand-mark">
            <Waves size={16} />
          </div>

          <span>CALLBUDDY</span>
          <b>/ VOICE ROOM</b>
        </div>

        <div
          className={`voice-room-status ${isListening ? "listening" : ""} ${
            isSpeaking ? "speaking" : ""
          } ${isThinking ? "thinking" : ""}`}
        >
          <i />
          {status}
        </div>
      </header>

      <section className="voice-room-main">
        <div className="voice-room-session">
          <span>LIVE TRANSMISSION</span>
          <strong>{room?.title || "LOADING VOICE ROOM..."}</strong>
          <p>
            HOSTED BY {room?.hostName || "CALLBUDDY"} · CONSENT-BASED VOICE
            EXPERIENCE
          </p>
        </div>

        <div
          className={`voice-orb ${isListening ? "is-listening" : ""} ${
            isSpeaking ? "is-speaking" : ""
          } ${isThinking ? "is-thinking" : ""} ${
            participant && !isListening && !isSpeaking && !isThinking
              ? "is-connected"
              : ""
          }`}
        >
          <div className="voice-orb-ring ring-a" />
          <div className="voice-orb-ring ring-b" />
          <div className="voice-orb-ring ring-c" />

          <div className="voice-orb-core">
            <Waves size={34} />
          </div>

          <div className="voice-bars">
            <span />
            <span />
            <span />
            <span />
            <span />
            <span />
            <span />
          </div>
        </div>

        <div className="voice-room-prompt">
          {isInitializing
            ? "Securing connection..."
            : !participant
            ? "Join the room to begin."
            : isSpeaking
            ? "CallBuddy is speaking…"
            : isThinking
            ? "Processing your voice…"
            : isListening
            ? "I’m listening…"
            : "Use Friend Mic for people, AI Mic for CallBuddy, and choose Private or Shared AI speaker."}
        </div>

        {isInitializing ? null : !participant ? (
          <form className="voice-join-form" onSubmit={joinRoom}>
            {!currentUser ? (
              <input
                value={guestName}
                onChange={(event) => setGuestName(event.target.value)}
                placeholder="What should we call you?"
                maxLength={40}
              />
            ) : (
              <div className="voice-logged-in-name">
                <Users size={15} />
                JOINING AS <strong>{currentUser.name}</strong>
              </div>
            )}

            <button
              className="join-room-button"
              type="submit"
              disabled={isJoining || room?.status === "ended"}
            >
              <Mic size={18} />
              {isJoining ? "JOINING..." : "JOIN VOICE ROOM"}
            </button>
          </form>
        ) : (
          <div className="voice-room-controls">
            <button
              className={`voice-control friend-mic-control ${
                friendMicEnabled ? "active" : ""
              }`}
              type="button"
              onClick={toggleFriendMic}
              disabled={room?.status === "ended"}
            >
              {friendMicEnabled ? <Mic size={19} /> : <MicOff size={19} />}

              <span>
                {friendMicEnabled ? "FRIEND MIC ON" : "FRIEND MIC OFF"}
              </span>
            </button>

            <button
              className={`voice-control mic-control ${
                isListening ? "active" : ""
              }`}
              type="button"
              onClick={toggleAiMic}
              disabled={
                room?.status === "ended" ||
                (isListening ? false : isSpeaking || isThinking)
              }
            >
              {isListening ? <Mic size={19} /> : <MicOff size={19} />}

              <span>
                {isThinking
                  ? "AI THINKING"
                  : isListening
                  ? "AI MIC ON"
                  : "AI MIC OFF"}
              </span>
            </button>

            <button
              className={`voice-control speaker-control ${aiSpeakerMode}`}
              type="button"
              onClick={toggleAiSpeakerMode}
              disabled={room?.status === "ended"}
            >
              <Volume2 size={19} />

              <span>
                AI SPEAKER {aiSpeakerMode === "shared" ? "SHARED" : "PRIVATE"}
              </span>
            </button>

            <button
              className="voice-control panel-control"
              type="button"
              onClick={() => setIsParticipantPanelOpen((current) => !current)}
            >
              <Users size={19} />
              <span>{isParticipantPanelOpen ? "HIDE PANEL" : "ROOM PANEL"}</span>
            </button>

            <button
              className="voice-control end-control"
              type="button"
              onClick={leaveRoom}
            >
              <PhoneOff size={19} />
              <span>
                {participant.isHost ? "END FOR EVERYONE" : "LEAVE ROOM"}
              </span>
            </button>

            {participant.isHost && (
              <button
                className="voice-control share-control"
                type="button"
                onClick={copyRoomLink}
              >
                <Copy size={17} />
                <span>SHARE LINK</span>
              </button>
            )}
          </div>
        )}

        <div className="voice-room-safety">
          <ShieldCheck size={14} />
          <span>
            {participant?.isHost
              ? "YOU ARE THE HOST · YOU CAN END THIS ROOM FOR EVERYONE"
              : "YOUR MICROPHONE IS ONLY USED AFTER YOU JOIN"}
          </span>
        </div>
      </section>

      {participant && (
        <section className="voice-privacy-dashboard">
          <div className="voice-privacy-heading">
            <ShieldCheck size={16} />
            <div>
              <span>AI PRIVACY DASHBOARD</span>
              <strong>Nothing is hidden</strong>
            </div>
          </div>

          {[
            ["Friend Mic", selfPrivacyState.friendMicEnabled ? "ON" : "OFF"],
            ["AI Mic", selfPrivacyState.aiMicEnabled ? "ON" : "OFF"],
            ["AI Speaker", selfPrivacyState.aiSpeakerMode.toUpperCase()],
            ["AI Memory", selfPrivacyState.aiMemoryEnabled ? "SHARED" : "PRIVATE"],
            ["AI Listening", selfPrivacyState.aiListening ? "ON" : "OFF"],
            ["Status", selfPrivacyState.aiStatus],
          ].map(([label, value]) => (
            <div className="voice-privacy-item" key={label}>
              <span>{label}</span>
              <strong>{value}</strong>
            </div>
          ))}
        </section>
      )}

      {participant && isParticipantPanelOpen && (
        <section className="voice-room-side-panel">
          <div className="voice-panel-column">
            <div className="voice-panel-heading">
              <span>PARTICIPANTS</span>
              <strong>{participantRows.length} ONLINE</strong>
            </div>

            {participantRows.map((item) => {
              const privacy = privacyStates[item.participantId]?.state;

              return (
                <article className="voice-participant-card" key={item.participantId}>
                  <div className="voice-participant-avatar">
                    {(item.name || "G").slice(0, 1).toUpperCase()}
                  </div>

                  <div>
                    <strong>{item.name}</strong>
                    <span>{item.isHost ? "HOST" : "GUEST"} · ONLINE</span>
                  </div>

                  <div className="voice-participant-state">
                    <b>{privacy?.friendMicEnabled ? "FRIEND ON" : "FRIEND OFF"}</b>
                    <b>{privacy?.aiMicEnabled ? "AI ON" : "AI OFF"}</b>
                    <b>{privacy?.aiSpeakerMode?.toUpperCase() || "PRIVATE"}</b>
                  </div>
                </article>
              );
            })}

            <div className="voice-panel-heading recently-left-heading">
              <span>RECENTLY LEFT</span>
              <strong>{recentlyLeftRows.length}</strong>
            </div>

            {recentlyLeftRows.length === 0 ? (
              <p className="voice-panel-empty">No one has left yet.</p>
            ) : (
              recentlyLeftRows.map((item) => (
                <article className="voice-participant-card is-left" key={item.participantId}>
                  <div className="voice-participant-avatar">
                    {(item.name || "G").slice(0, 1).toUpperCase()}
                  </div>

                  <div>
                    <strong>{item.name}</strong>
                    <span>LEFT · {formatTime(item.leftAt)}</span>
                  </div>
                </article>
              ))
            )}
          </div>

          <div className="voice-panel-column">
            <div className="voice-panel-heading">
              <span>ROOM TIMELINE</span>
              <strong>{roomTimeline.length || 0} EVENTS</strong>
            </div>

            <div className="voice-room-timeline">
              {roomTimeline.length === 0 ? (
                <p>No privacy or room events yet.</p>
              ) : (
                roomTimeline.map((event) => (
                  <article key={event.id}>
                    <span>{formatTime(event.createdAt)}</span>
                    <p>{event.content}</p>
                  </article>
                ))
              )}
            </div>
          </div>
        </section>
      )}

      <section className="voice-transcript-panel">
        <div className="voice-transcript-heading">
          <div>
            <span>LIVE TRANSCRIPT</span>
            <strong>CONVERSATION LOG</strong>
          </div>

          <Volume2 size={17} />
        </div>

        <div
          className="voice-transcript-list"
          ref={transcriptListRef}
          onScroll={handleTranscriptScroll}
        >
          {visibleTranscript.length === 0 && !liveSpeech ? (
            <div className="voice-transcript-empty">
              <Waves size={23} />
              <p>NO VOICE ACTIVITY YET</p>
              <span>
                Turn on AI Mic when you want CallBuddy to listen and respond.
              </span>
            </div>
          ) : (
            <>
              {visibleTranscript.map((line, index) => (
                <article
                  className={`voice-transcript-line ${
                    line.speakerType === "assistant" ? "assistant" : "user"
                  } ${line.isPrivate ? "is-private" : ""}`}
                  key={`${line.createdAt}_${index}`}
                >
                  <div>
                    <span>
                      {line.speakerName}
                      {line.isPrivate ? " / PRIVATE" : ""}
                    </span>
                    <time>{formatTime(line.createdAt)}</time>
                  </div>

                  <p>{line.content}</p>
                </article>
              ))}

              {liveSpeech && (
                <article className="voice-transcript-line user is-live">
                  <div>
                    <span>{participant?.participantName || "GUEST"} / LIVE</span>
                    <time>NOW</time>
                  </div>

                  <p>{liveSpeech}</p>
                </article>
              )}
            </>
          )}

          <div ref={transcriptEndRef} />
        </div>

        {hasNewTranscript && (
          <button
            className="voice-new-messages-button"
            type="button"
            onClick={scrollTranscriptToBottom}
          >
            New Messages
          </button>
        )}
      </section>
    </main>
  );
}

export default VoiceRoom;
