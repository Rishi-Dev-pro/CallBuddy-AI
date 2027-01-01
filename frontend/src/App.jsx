import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import axios from "axios";
import { io } from "socket.io-client";
import {
  Archive,
  ArrowLeft,
  Bot,
  Brain,
  ChevronRight,
  Clock3,
  Cpu,
  FileText,
  History,
  LogOut,
  Mail,
  Mic,
  PhoneCall,
  Plus,
  Radio,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
  Trash2,
  Pencil,
  Waves,
  X,
} from "lucide-react";
import "./App.css";
import { API_URL, PUBLIC_APP_URL } from "./config/api";
import { CALL_STATES, createCallStudioController } from "./services/callStudioController";
import { createCallHistoryController } from "./services/callHistoryController.js";
import { createRingtoneManager, RINGTONE_STATUS } from "./services/ringtoneManager.js";
import {
  loadAudioOutputPreference,
  loadRingtonePreferences,
  saveAudioOutputPreference,
} from "./services/ringtonePreferences.js";
import { createIncomingCallTitleManager } from "./services/titleAlertManager.js";
import {
  claimColdStartNotificationAction,
  createNotificationAdapter,
  detectNotificationCapabilities,
} from "./services/notificationAdapter.js";
import { getOrCreateWebDeviceId } from "./services/callStudioHelpers.js";
import {
  hasRegisteredDeviceLocally,
  registerWebBrowserDevice,
} from "./services/callDiscoveryService.js";
import { createPushSubscriptionManager } from "./services/pushSubscriptionManager.js";
import { CallStudioCallingPanel, GlobalCallBanner } from "./components/CallStudioCallingPanel.jsx";
import { CallHistoryDrawer } from "./components/CallHistoryDrawer.jsx";
import { ScheduledAiCallPanel } from "./components/ScheduledAiCallPanel.jsx";
import { AiCallPreferencesPanel } from "./components/AiCallPreferencesPanel.jsx";
import { MemoryPreferencesSection } from "./components/MemoryPreferencesSection.jsx";
import { RingtonePreferencesSection } from "./components/RingtonePreferencesSection.jsx";
import ActionConfirmationCard from "./components/ActionConfirmationCard.jsx";
import { detectLocalTimezone, getAiCallPreferencesRequest } from "./services/aiCallsApi.js";
import {
  cancelActionRequest,
  confirmActionRequest,
  createClientActionRequestId,
  fetchUserActionsRequest,
  getActionStatusRequest,
  getRenderableTranscriptActions,
  mergeActionsById,
  shouldMergeSessionAction,
} from "./services/actionsApi.js";

function formatTime(dateString) {
  if (!dateString) return "NOW";

  return new Date(dateString).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatSessionDate(dateString) {
  if (!dateString) return "JUST NOW";

  return new Date(dateString)
    .toLocaleDateString([], {
      month: "short",
      day: "numeric",
    })
    .toUpperCase();
}

function makeUiMessage(role, text, userName, extra = {}) {
  return {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    role,
    time: formatTime(extra.createdAt),
    label: role === "user" ? userName?.toUpperCase() || "YOU" : "CALLBUDDY AI",
    text,
    ...extra,
  };
}

function createGreetingMessage(userName) {
  return makeUiMessage(
    "assistant",
    `Hey ${userName || "there"}. Your new transmission is ready. What are we building today?`,
    userName,
    {
      id: "welcome_initial",
      active: true,
    }
  );
}

function App({ token, currentUser, initialSession, onLogout }) {
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [isThinking, setIsThinking] = useState(false);
  const [isChatRecording, setIsChatRecording] = useState(false);

  const [sessionId, setSessionId] = useState(initialSession?.id || null);
  const [currentSession, setCurrentSession] = useState(initialSession || null);
  const [sessions, setSessions] = useState([]);

  const [isArchiveOpen, setIsArchiveOpen] = useState(false);
  const [isVoiceArchiveOpen, setIsVoiceArchiveOpen] = useState(
    () =>
      new URLSearchParams(window.location.search).get("section") ===
      "voice-archive"
  );
  const [isMemoryOpen, setIsMemoryOpen] = useState(false);
  const [isActionsOpen, setIsActionsOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);

  const [sessionActions, setSessionActions] = useState([]);
  const [allActionsHistory, setAllActionsHistory] = useState([]);
  const [submittingActions, setSubmittingActions] = useState({});
  const [actionErrors, setActionErrors] = useState({});
  const submittingActionIdsRef = useRef(new Set());
  const sessionIdRef = useRef(initialSession?.id || null);

  const [isCreatingSession, setIsCreatingSession] = useState(false);
  const [editingSessionId, setEditingSessionId] = useState(null);
  const [editingTitle, setEditingTitle] = useState("");

  const [memorySnapshot, setMemorySnapshot] = useState([]);
  const [isGeneratingMemory, setIsGeneratingMemory] = useState(false);

  const [activeView, setActiveView] = useState("chat");

  const [voiceRoomName, setVoiceRoomName] = useState("");
  const [selectedVoiceRoom, setSelectedVoiceRoom] = useState(null);
  const [isLoadingVoiceTranscript, setIsLoadingVoiceTranscript] = useState(false);
  const [createdVoiceRoom, setCreatedVoiceRoom] = useState(null);
  const [isCreatingVoiceRoom, setIsCreatingVoiceRoom] = useState(false);
  const [voiceRooms, setVoiceRooms] = useState([]);

  const chatEndRef = useRef(null);
  const chatRecorderRef = useRef(null);
  const chatRecordChunksRef = useRef([]);

  const [callStateData, setCallStateData] = useState(() => ({
    callState: CALL_STATES.IDLE,
    socketConnected: false,
    searchQuery: "",
    searchStatus: "idle",
    searchResults: [],
    searchError: "",
    searchHint: "",
    presenceByUserId: {},
    activeCall: null,
    remoteParticipant: null,
    isCaller: false,
    connectionStatus: "idle",
    durationSeconds: 0,
    isMuted: false,
    callError: "",
    notice: "",
    remoteStream: null,
    ringtoneState: {
      mode: "idle",
      activeCallId: null,
      activeCallerType: null,
      playbackStatus: RINGTONE_STATUS.IDLE,
      autoplayBlocked: false,
      suppressedByOtherTab: false,
      audioUnlocked: false,
      preferences: loadRingtonePreferences(currentUser?.id),
      isPlaying: false,
    },
  }));

  const callControllerRef = useRef(null);
  const ringtoneManagerRef = useRef(null);
  const titleManagerRef = useRef(null);
  const notificationAdapterRef = useRef(null);
  const pushManagerRef = useRef(null);
  const historyControllerRef = useRef(null);
  const [notificationCapabilities, setNotificationCapabilities] = useState(() =>
    detectNotificationCapabilities()
  );
  const [pushState, setPushState] = useState(() => ({
    swRegistered: false,
    pushSupported: false,
    vapidConfigured: null,
    vapidReason: null,
    backendOutdated: false,
    subscribed: false,
    deviceSubscribed: false,
    activeSubscriptionCount: 0,
    deliveryOperational: false,
    lastFailureCode: null,
    diagnosticsLoaded: false,
    testStatus: "",
    busy: false,
    error: "",
  }));
  const [audioOutputs, setAudioOutputs] = useState([]);
  const [selectedAudioOutputId, setSelectedAudioOutputId] = useState("");
  const selectedAudioOutputIdRef = useRef("");
  const remoteCallAudioRef = useRef(null);
  const tokenRef = useRef(token);
  const currentUserRef = useRef(currentUser);
  const onLogoutRef = useRef(onLogout);
  const [callHistoryState, setCallHistoryState] = useState({
    isOpen: false,
    callerTypeFilter: "all",
    directionFilter: "all",
    calls: [],
    filteredCalls: [],
    hasMore: false,
    nextCursor: null,
    loading: false,
    loadingMore: false,
    listError: "",
    selectedCallId: null,
    detailLoading: false,
    detailError: "",
    selectedDetail: null,
    transcriptState: { status: "idle" },
  });

  const authHeaders = useMemo(
    () => ({
      headers: {
        Authorization: `Bearer ${token}`,
      },
    }),
    [token]
  );

  const isCreatingSessionRef = useRef(false);
  const isThinkingRef = useRef(false);
  const actionsFetchSeqRef = useRef(0);
  const sessionActionsRef = useRef([]);
  const currentUserNameRef = useRef(currentUser?.name);
  const prevSocketConnectedRef = useRef(false);
  const hasConnectedOnceRef = useRef(false);
  const [reconnectSeq, setReconnectSeq] = useState(0);

  useEffect(() => {
    isThinkingRef.current = isThinking;
  }, [isThinking]);

  useEffect(() => {
    currentUserNameRef.current = currentUser?.name;
  }, [currentUser?.name]);

  useEffect(() => {
    tokenRef.current = token;
    currentUserRef.current = currentUser;
    onLogoutRef.current = onLogout;
  }, [token, currentUser, onLogout]);

  useEffect(() => {
    if (!token || !currentUser?.id) {
      historyControllerRef.current?.destroy?.();
      historyControllerRef.current = null;
      return undefined;
    }

    const historyCtrl = createCallHistoryController({
      getAuthToken: () => tokenRef.current,
      getCurrentUserId: () => currentUserRef.current?.id || null,
      onAuthExpired: () => {
        onLogoutRef.current?.();
      },
      onStateChange: (nextState) => {
        setCallHistoryState(nextState);
      },
    });
    historyControllerRef.current = historyCtrl;

    return () => {
      historyCtrl.destroy();
      if (historyControllerRef.current === historyCtrl) {
        historyControllerRef.current = null;
      }
    };
  }, [token, currentUser?.id]);

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  useEffect(() => {
    sessionActionsRef.current = sessionActions;
  }, [sessionActions]);

  useEffect(() => {
    const savedSinkId = currentUser?.id
      ? loadAudioOutputPreference(currentUser.id, window.localStorage)
      : "";
    selectedAudioOutputIdRef.current = savedSinkId;
    setSelectedAudioOutputId(savedSinkId);
    const audioEl = remoteCallAudioRef.current;
    if (audioEl && typeof audioEl.setSinkId === "function") {
      audioEl.setSinkId(savedSinkId || "").catch(() => {});
    }
  }, [currentUser?.id]);

  useEffect(() => {
    if (!token || !currentUser?.id) return undefined;

    const ringtoneManager = createRingtoneManager({
      userId: currentUser.id,
      storage: window.localStorage,
    });
    const titleManager = createIncomingCallTitleManager();
    const notificationAdapter = createNotificationAdapter({
      onNotificationSelect: ({ callId, action }) => {
        setActiveView("calls");
        void callControllerRef.current?.handleNotificationAction?.({ callId, action });
      },
      onStateChange: (caps) => {
        setNotificationCapabilities(caps);
      },
    });
    const initialDeviceId = getOrCreateWebDeviceId(currentUser.id, window.localStorage);
    const hasConfirmedDevice =
      initialDeviceId &&
      hasRegisteredDeviceLocally(currentUser.id, initialDeviceId, window.localStorage);
    const pushManager = createPushSubscriptionManager({
      apiBaseUrl: API_URL,
      getAuthToken: () => tokenRef.current,
      getCurrentUser: () => currentUserRef.current,
      ensureDeviceRegistered: () =>
        registerWebBrowserDevice({
          apiBaseUrl: API_URL,
          fetchFn: (...args) => window.fetch(...args),
          token: tokenRef.current,
          userId: currentUserRef.current?.id,
          storage: window.localStorage,
        }),
      storage: window.localStorage,
    });

    ringtoneManagerRef.current = ringtoneManager;
    titleManagerRef.current = titleManager;
    notificationAdapterRef.current = notificationAdapter;
    pushManagerRef.current = pushManager;

    const unsubscribePush = pushManager.subscribeState((nextPush) => {
      setPushState(nextPush);
    });

    const socket = io(API_URL, {
      auth: {
        token,
        ...(hasConfirmedDevice ? { deviceId: initialDeviceId } : {}),
        activity:
          typeof document !== "undefined" && document.visibilityState === "hidden"
            ? "away"
            : "active",
      },
      transports: ["websocket", "polling"],
    });

    const controller = createCallStudioController({
      apiBaseUrl: API_URL,
      getAuthToken: () => tokenRef.current,
      getCurrentUser: () => currentUserRef.current,
      socket,
      storage: window.localStorage,
      ringtoneManager,
      titleManager,
      notificationAdapter,
      onStateChange: (nextState) => {
        setCallStateData(nextState);
      },
    });

    callControllerRef.current = controller;
    setCallStateData(controller.getState());

    void getAiCallPreferencesRequest({ token })
      .then((res) => {
        if (callControllerRef.current === controller && res?.preferences) {
          controller.setInAppAlertsEnabled?.(res.preferences.inAppNotificationsEnabled !== false);
        }
      })
      .catch(() => {});

    // URL query deep-links are focus-only (never auto-accept/reject from untrusted URL parameters);
    // genuine cold-start accept/reject button taps are safely claimed once from the Service Worker.
    let pendingColdStartCallId = "";
    let activeColdStartClaimCallId = "";
    const coldStartAbortController =
      typeof AbortController !== "undefined" ? new AbortController() : null;
    let coldStartAborted = false;
    try {
      const params = new URLSearchParams(window.location.search);
      const deepView = params.get("view");
      const incomingCallId = params.get("incomingCallId");
      if (deepView === "calls" || incomingCallId) {
        setActiveView("calls");
      }
      if (incomingCallId && /^[a-f0-9]{24}$/i.test(incomingCallId.trim())) {
        pendingColdStartCallId = incomingCallId.trim().toLowerCase();
        activeColdStartClaimCallId = pendingColdStartCallId;
      }
      if (params.has("incomingCallId") || params.has("callAction")) {
        params.delete("incomingCallId");
        params.delete("callAction");
        const cleanQuery = params.toString();
        const nextUrl = `${window.location.pathname}${cleanQuery ? `?${cleanQuery}` : ""}${window.location.hash || ""}`;
        window.history.replaceState({}, "", nextUrl);
      }
    } catch {
      // Ignore query parse failures cleanly
    }

    if (pendingColdStartCallId) {
      controller.beginColdStartResolution?.(pendingColdStartCallId);
    } else {
      void controller.reconcilePendingCalls();
    }
    void pushManager.fetchPushDiagnostics();
    void pushManager.ensureServiceWorkerRegistration().then((reg) => {
      if (reg) {
        notificationAdapter.setRegistration?.(reg);
      }
      const caps = notificationAdapter.getCapabilities();
      setNotificationCapabilities(caps);
      if (caps.permission === "granted") {
        void pushManager.syncAndEnsureSubscription();
      }
    });

    const swContainer = typeof navigator !== "undefined" ? navigator.serviceWorker : null;

    const handleServiceWorkerMessage = (event) => {
      if (!event?.origin || event.origin !== window.location.origin) {
        return;
      }
      const msg = event?.data;
      if (!msg || typeof msg !== "object" || msg.type !== "callbuddy:notification-action") {
        return;
      }
      const rawCallId = typeof msg.callId === "string" ? msg.callId.trim().toLowerCase() : "";
      if (!/^[a-f0-9]{24}$/i.test(rawCallId)) return;
      if (msg.requestId || (activeColdStartClaimCallId && rawCallId === activeColdStartClaimCallId)) {
        return;
      }
      const safeAction =
        msg.action === "accept" || msg.action === "reject" || msg.action === "focus"
          ? msg.action
          : "focus";
      if (safeAction !== "reject") {
        setActiveView("calls");
      }
      void controller.handleNotificationAction({
        callId: rawCallId,
        action: safeAction,
      });
    };

    swContainer?.addEventListener?.("message", handleServiceWorkerMessage);
    if (pendingColdStartCallId) {
      void claimColdStartNotificationAction({
        swContainer,
        win: window,
        callId: pendingColdStartCallId,
        signal: coldStartAbortController?.signal || null,
      }).then((claimResult) => {
        if (activeColdStartClaimCallId === pendingColdStartCallId) {
          activeColdStartClaimCallId = "";
        }
        if (coldStartAborted || claimResult?.cancelled || callControllerRef.current !== controller) {
          return;
        }
        const safeAction = claimResult?.action || "focus";
        if (safeAction !== "reject") {
          setActiveView("calls");
        }
        void controller.resolveColdStartAction({
          callId: pendingColdStartCallId,
          action: safeAction,
        });
      });
    }

    let lastGestureUnlockAt = 0;
    const handleGestureUnlock = () => {
      const rm = ringtoneManagerRef.current;
      if (!rm || rm !== ringtoneManager) return;
      const now = Date.now();
      if (now - lastGestureUnlockAt < 250) {
        return;
      }
      const snapshot = rm.getState();
      if (
        (snapshot.audioUnlocked && !snapshot.autoplayBlocked) ||
        snapshot.playbackStatus === RINGTONE_STATUS.UNSUPPORTED ||
        !snapshot.preferences?.enabled
      ) {
        return;
      }
      lastGestureUnlockAt = now;
      void rm.primeFromUserGesture();
    };

    const handlePageHide = (event) => {
      if (event?.persisted) {
        // Mobile browser background/bfcache suspension must not cancel active ringing invitations
        controller.reportVisibilityActivity?.(false);
        return;
      }
      const currentState = controller.getState();
      if (
        currentState.callState === CALL_STATES.OUTGOING &&
        currentState.activeCall?.id &&
        tokenRef.current
      ) {
        try {
          void fetch(`${API_URL}/api/calls/${encodeURIComponent(currentState.activeCall.id)}/cancel`, {
            method: "POST",
            keepalive: true,
            headers: {
              Authorization: `Bearer ${tokenRef.current}`,
              "Content-Type": "application/json",
            },
            body: "{}",
          });
        } catch {
          // Ignore unload keepalive errors cleanly
        }
      }
      ringtoneManager.stop({ reason: "resolved", immediate: true });
      titleManager.stop();
    };

    const handleVisibilityChange = () => {
      const visible = typeof document !== "undefined" ? document.visibilityState === "visible" : true;
      controller.reportVisibilityActivity?.(visible);
      if (visible) {
        void pushManager.syncAndEnsureSubscription?.();
      }
    };

    document.addEventListener("pointerdown", handleGestureUnlock, {
      capture: true,
      passive: true,
    });
    document.addEventListener("keydown", handleGestureUnlock, {
      capture: true,
      passive: true,
    });
    document.addEventListener("visibilitychange", handleVisibilityChange);
    const handlePageShow = (event) => {
      if (event.persisted) handleVisibilityChange();
    };
    window.addEventListener("pageshow", handlePageShow);
    document.addEventListener("resume", handleVisibilityChange);
    window.addEventListener("pagehide", handlePageHide);

    return () => {
      coldStartAborted = true;
      activeColdStartClaimCallId = "";
      coldStartAbortController?.abort?.();
      swContainer?.removeEventListener?.("message", handleServiceWorkerMessage);
      unsubscribePush();
      window.removeEventListener("pageshow", handlePageShow);
      document.removeEventListener("resume", handleVisibilityChange);
      window.removeEventListener("pagehide", handlePageHide);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      document.removeEventListener("pointerdown", handleGestureUnlock, { capture: true });
      document.removeEventListener("keydown", handleGestureUnlock, { capture: true });
      controller.destroy({ reason: "peer_disconnected" });
      if (callControllerRef.current === controller) {
        callControllerRef.current = null;
      }
      ringtoneManager.destroy();
      if (ringtoneManagerRef.current === ringtoneManager) {
        ringtoneManagerRef.current = null;
      }
      titleManager.destroy();
      if (titleManagerRef.current === titleManager) {
        titleManagerRef.current = null;
      }
      notificationAdapter.destroy();
      if (notificationAdapterRef.current === notificationAdapter) {
        notificationAdapterRef.current = null;
      }
      if (pushManagerRef.current === pushManager) {
        pushManagerRef.current = null;
      }
      socket.disconnect();
    };
  }, [token, currentUser?.id]);

  useEffect(() => {
    const isInCall =
      callStateData.callState === CALL_STATES.CONNECTING ||
      callStateData.callState === CALL_STATES.CONNECTED;
    const audioEl = remoteCallAudioRef.current;
    const canRouteOutput = Boolean(
      isInCall &&
        audioEl &&
        typeof audioEl.setSinkId === "function" &&
        typeof navigator !== "undefined" &&
        navigator.mediaDevices &&
        typeof navigator.mediaDevices.enumerateDevices === "function"
    );
    if (!canRouteOutput) return undefined;

    let cancelled = false;
    const refreshOutputs = async () => {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        if (cancelled) return;
        const outputs = (devices || []).filter((d) => d.kind === "audiooutput");
        setAudioOutputs(outputs);
      } catch {
        // Ignore unsupported enumeration errors
      }
    };
    void refreshOutputs();
    navigator.mediaDevices.addEventListener?.("devicechange", refreshOutputs);
    return () => {
      cancelled = true;
      navigator.mediaDevices.removeEventListener?.("devicechange", refreshOutputs);
    };
  }, [callStateData.callState]);

  const handleEnableBackgroundNotifications = useCallback(async () => {
    const adapter = notificationAdapterRef.current;
    const pushMgr = pushManagerRef.current;
    if (!adapter) return;
    const permRes = await adapter.requestPermissionFromGesture();
    setNotificationCapabilities(adapter.getCapabilities());
    if (permRes.ok && pushMgr) {
      await pushMgr.enablePushNotifications();
    }
  }, []);

  const handleDisableBackgroundNotifications = useCallback(async () => {
    const pushMgr = pushManagerRef.current;
    if (pushMgr) {
      await pushMgr.disablePushNotifications({ unsubscribeBrowser: true });
    }
  }, []);

  const handleSendTestPush = useCallback(async () => {
    const pushMgr = pushManagerRef.current;
    if (pushMgr) {
      await pushMgr.sendTestPush();
    }
  }, []);

  const handlePreferencesSynced = useCallback((prefs) => {
    callControllerRef.current?.setInAppAlertsEnabled?.(
      prefs?.inAppNotificationsEnabled !== false
    );
  }, []);

  const handleSelectAudioOutput = useCallback(async (sinkId) => {
    const persistedId = saveAudioOutputPreference(
      currentUserRef.current?.id,
      sinkId,
      window.localStorage
    );
    selectedAudioOutputIdRef.current = persistedId;
    setSelectedAudioOutputId(persistedId);
    const audioEl = remoteCallAudioRef.current;
    if (audioEl && typeof audioEl.setSinkId === "function") {
      try {
        await audioEl.setSinkId(persistedId);
      } catch {
        // Ignore OS device switch denial cleanly
      }
    }
  }, []);

  useEffect(() => {
    const audioEl = remoteCallAudioRef.current;
    if (!audioEl) return;

    if (callStateData.remoteStream) {
      audioEl.srcObject = callStateData.remoteStream;
      if (selectedAudioOutputIdRef.current && typeof audioEl.setSinkId === "function") {
        audioEl.setSinkId(selectedAudioOutputIdRef.current).catch(() => {});
      }
      audioEl.play?.().catch(() => {});
    } else {
      audioEl.pause?.();
      audioEl.srcObject = null;
    }

    return () => {
      audioEl.pause?.();
      audioEl.srcObject = null;
    };
  }, [callStateData.remoteStream]);

  const railItems = [
    { icon: Bot, label: "Chat", key: "chat" },
    { icon: PhoneCall, label: "Call Studio", key: "calls" },
    { icon: History, label: "Call History", key: "call-history" },
    { icon: Cpu, label: "Memory", key: "memory" },
    { icon: ShieldCheck, label: "Actions", key: "actions" },
    { icon: Archive, label: "Archive", key: "archive" },
    { icon: Radio, label: "Voice Archive", key: "voice-archive" },
    { icon: Settings, label: "Settings", key: "settings" },
  ];

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "end",
    });
  }, [messages, sessionActions, isThinking]);

  const loadConversationActions = useCallback(
    async (targetSessionId) => {
      if (!targetSessionId || !token) return;
      const reqSeq = ++actionsFetchSeqRef.current;
      try {
        const data = await fetchUserActionsRequest({
          token,
          conversationId: targetSessionId,
          limit: 30,
        });
        if (sessionIdRef.current === targetSessionId && actionsFetchSeqRef.current === reqSeq) {
          const items = Array.isArray(data?.items)
            ? data.items.filter((item) => shouldMergeSessionAction(item, targetSessionId))
            : [];
          setSessionActions((curr) =>
            mergeActionsById(
              curr.filter((item) => shouldMergeSessionAction(item, targetSessionId)),
              items
            )
          );
        }
      } catch (error) {
        console.error("Could not load conversation actions:", error);
      }
    },
    [token]
  );

  const loadAllActionsHistory = useCallback(async () => {
    if (!token) return;
    try {
      const data = await fetchUserActionsRequest({
        token,
        limit: 30,
      });
      const items = Array.isArray(data?.items) ? data.items : [];
      setAllActionsHistory((curr) => mergeActionsById(curr, items, { order: "desc" }));
    } catch (error) {
      console.error("Could not load action history:", error);
    }
  }, [token]);

  const loadSessions = useCallback(async () => {
    try {
      const response = await axios.get(`${API_URL}/api/sessions`, authHeaders);
      setSessions(response.data.sessions || []);
    } catch (error) {
      console.error("Could not load sessions:", error);
    }
  }, [authHeaders]);

  const loadVoiceRooms = useCallback(async () => {
    try {
      const response = await axios.get(
        `${API_URL}/api/voice-archive`,
        authHeaders
      );

      setVoiceRooms(response.data.archive || []);
    } catch (error) {
      console.error("Could not load Voice Archive:", error);
    }
  }, [authHeaders]);

  useEffect(() => {
    const wasConnected = prevSocketConnectedRef.current;
    prevSocketConnectedRef.current = callStateData.socketConnected;
    if (!wasConnected && callStateData.socketConnected) {
      if (!hasConnectedOnceRef.current) {
        hasConnectedOnceRef.current = true;
        return;
      }
      setReconnectSeq((n) => n + 1);
      void loadSessions();
      void loadVoiceRooms();
      if (sessionIdRef.current) {
        void loadConversationActions(sessionIdRef.current);
      }
    }
  }, [callStateData.socketConnected, loadSessions, loadVoiceRooms, loadConversationActions]);

  const openVoiceArchiveRoom = async (roomId) => {
    setIsLoadingVoiceTranscript(true);

    try {
      const response = await axios.get(
        `${API_URL}/api/voice-archive/${roomId}`,
        authHeaders
      );

      setSelectedVoiceRoom(response.data.room);
    } catch (error) {
      console.error("Could not open Voice Archive transcript:", error);

      window.alert(
        error.response?.data?.error ||
          "Could not open this Voice Room record."
      );
    } finally {
      setIsLoadingVoiceTranscript(false);
    }
  };

  const createNewSession = useCallback(async () => {
    if (isCreatingSessionRef.current || isThinkingRef.current) return;

    isCreatingSessionRef.current = true;
    setIsCreatingSession(true);

    try {
      const response = await axios.post(
        `${API_URL}/api/sessions`,
        {},
        authHeaders
      );

      const newSession = response.data.session;

      setSessionId(newSession.id);
      sessionIdRef.current = newSession.id;
      setCurrentSession(newSession);
      setMemorySnapshot([]);
      setSessionActions([]);
      setActionErrors({});
      setMessages([createGreetingMessage(currentUserNameRef.current)]);
      setInput("");

      setIsArchiveOpen(false);
      setIsVoiceArchiveOpen(false);
      setIsMemoryOpen(false);
      setIsActionsOpen(false);

      await loadSessions();
    } catch (error) {
      console.error("Could not create session:", error);
    } finally {
      isCreatingSessionRef.current = false;
      setIsCreatingSession(false);
    }
  }, [authHeaders, loadSessions]);

  const openSession = useCallback(
    async (selectedSessionId, closeDrawer = true) => {
      if (isThinkingRef.current) return;

      try {
        const response = await axios.get(
          `${API_URL}/api/sessions/${selectedSessionId}`,
          authHeaders
        );

        const loadedSession = response.data.session;

        const loadedMessages = (loadedSession.messages || []).map(
          (message, index) =>
            makeUiMessage(
              message.role,
              message.content,
              currentUserNameRef.current,
              {
                id: `${selectedSessionId}_${index}`,
                createdAt: message.createdAt,
                memory: message.role === "assistant",
                actionIds: Array.isArray(message.actionIds) ? message.actionIds : [],
              }
            )
        );

        setSessionId(loadedSession.id);
        sessionIdRef.current = loadedSession.id;
        setCurrentSession(loadedSession);
        setMemorySnapshot(loadedSession.memorySnapshot || []);
        setSessionActions([]);
        setActionErrors({});
        setMessages(
          loadedMessages.length
            ? loadedMessages
            : [createGreetingMessage(currentUserNameRef.current)]
        );
        void loadConversationActions(loadedSession.id);

        if (closeDrawer) {
          setIsArchiveOpen(false);
          setIsMemoryOpen(false);
          setIsActionsOpen(false);
        }
      } catch (error) {
        console.error("Could not open session:", error);
      }
    },
    [authHeaders, loadConversationActions]
  );

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("section") === "voice-archive") {
      window.history.replaceState({}, "", "/");
    }

    loadSessions();
    loadVoiceRooms();

    if (initialSession?.id) {
      openSession(initialSession.id, false);
    } else {
      createNewSession();
    }
  }, [initialSession?.id, loadSessions, loadVoiceRooms, openSession, createNewSession]);

  const saveSessionTitle = async (event, selectedSessionId) => {
    event.preventDefault();

    const cleanTitle = editingTitle.trim();

    if (!cleanTitle) return;

    try {
      const response = await axios.patch(
        `${API_URL}/api/sessions/${selectedSessionId}`,
        { title: cleanTitle },
        authHeaders
      );

      const updatedSession = response.data.session;

      setSessions((current) =>
        current.map((session) =>
          session.id === selectedSessionId ? updatedSession : session
        )
      );

      if (sessionId === selectedSessionId) {
        setCurrentSession((current) => ({
          ...current,
          ...updatedSession,
        }));
      }

      setEditingSessionId(null);
      setEditingTitle("");
    } catch (error) {
      console.error("Could not rename session:", error);
    }
  };

  const deleteSession = async (selectedSessionId) => {
    const sessionToDelete = sessions.find(
      (session) => session.id === selectedSessionId
    );

    const confirmed = window.confirm(
      `Delete "${sessionToDelete?.title || "this session"}"? This cannot be undone.`
    );

    if (!confirmed) return;

    try {
      await axios.delete(
        `${API_URL}/api/sessions/${selectedSessionId}`,
        authHeaders
      );

      const remainingSessions = sessions.filter(
        (session) => session.id !== selectedSessionId
      );

      setSessions(remainingSessions);

      if (selectedSessionId === sessionId) {
        await createNewSession();
      }

      setEditingSessionId(null);
    } catch (error) {
      console.error("Could not delete session:", error);
    }
  };

  const handleSend = async (event) => {
    event.preventDefault();

    const cleanMessage = input.trim();

    if (!cleanMessage || isThinking || !sessionId) return;

    const userMessage = makeUiMessage(
      "user",
      cleanMessage,
      currentUser?.name,
      {
        createdAt: new Date().toISOString(),
      }
    );

    const targetSessionId = sessionId;
    setMessages((current) => [...current, userMessage]);
    setInput("");
    setIsThinking(true);

    try {
      const response = await axios.post(
        `${API_URL}/api/chat`,
        {
          sessionId: targetSessionId,
          message: cleanMessage,
          timezone: detectLocalTimezone(),
        },
        authHeaders
      );

      if (sessionIdRef.current !== targetSessionId) {
        return;
      }

      const responseActions = Array.isArray(response.data.pendingActions)
        ? response.data.pendingActions
        : [];
      const linkedActionIds = Array.isArray(response.data.assistantMessage?.actionIds)
        ? response.data.assistantMessage.actionIds
        : responseActions.map((a) => a.actionId);

      const aiReply = makeUiMessage(
        "assistant",
        response.data.reply,
        currentUser?.name,
        {
          createdAt: response.data.assistantMessage?.createdAt,
          memory: true,
          active: true,
          actionIds: linkedActionIds,
        }
      );

      setMessages((current) => [...current, aiReply]);
      setCurrentSession(response.data.session);
      setMemorySnapshot(response.data.session?.memorySnapshot || []);
      if (responseActions.length > 0) {
        setSessionActions((current) =>
          mergeActionsById(
            current,
            responseActions.filter((a) => shouldMergeSessionAction(a, targetSessionId))
          )
        );
      }

      await loadSessions();
    } catch (error) {
      console.error("CallBuddy backend error:", error);

      if (error.response?.status === 401) {
        window.alert("Your login session expired. Please log in again.");
        onLogout();
        return;
      }

      if (error.response?.status === 404) {
        await createNewSession();

        setMessages([
          makeUiMessage(
            "assistant",
            "That transmission could not be found, so I opened a fresh permanent session for you.",
            currentUser?.name,
            {
              active: true,
            }
          ),
        ]);

        return;
      }

      setMessages((current) => [
        ...current,
        makeUiMessage(
          "assistant",
          error.response?.data?.error ||
            "I could not reach my cloud brain. Please make sure the CallBuddy backend is running.",
          currentUser?.name,
          { active: true }
        ),
      ]);
    } finally {
      setIsThinking(false);
    }
  };

  const getChatAudioMimeType = () => {
    if (!window.MediaRecorder) return "";

    return (
      [
        "audio/webm;codecs=opus",
        "audio/webm",
        "audio/mp4",
        "audio/aac",
      ].find((mimeType) => MediaRecorder.isTypeSupported(mimeType)) || ""
    );
  };

  const blobToBase64 = (blob) =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();

      reader.onloadend = () => {
        const result = String(reader.result || "");
        resolve(result.includes(",") ? result.split(",")[1] : result);
      };

      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });

  const toggleChatMic = async () => {
    if (isThinking || !sessionId) return;

    if (chatRecorderRef.current?.state === "recording") {
      chatRecorderRef.current.stop();
      return;
    }

    if (!window.MediaRecorder) {
      window.alert("Voice input is not supported in this browser yet.");
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      const mimeType = getChatAudioMimeType();
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);

      chatRecordChunksRef.current = [];

      recorder.ondataavailable = (event) => {
        if (event.data?.size) {
          chatRecordChunksRef.current.push(event.data);
        }
      };

      recorder.onstop = async () => {
        setIsChatRecording(false);
        stream.getTracks().forEach((track) => track.stop());

        const voiceBlob = new Blob(chatRecordChunksRef.current, {
          type: mimeType || recorder.mimeType || "audio/webm",
        });

        chatRecordChunksRef.current = [];

        if (!voiceBlob.size) return;

        try {
          const audioBase64 = await blobToBase64(voiceBlob);
          const response = await axios.post(
            `${API_URL}/api/speech/transcribe`,
            {
              audioBase64,
              mimeType: voiceBlob.type,
            },
            authHeaders
          );

          const transcript = response.data.text?.trim();

          if (transcript) {
            setInput((current) =>
              current.trim() ? `${current.trim()} ${transcript}` : transcript
            );
          }
        } catch (error) {
          console.error("Chat mic transcription error:", error);
          window.alert("Could not transcribe your voice. Please try again.");
        }
      };

      chatRecorderRef.current = recorder;
      recorder.start();
      setIsChatRecording(true);
    } catch (error) {
      console.error("Chat mic error:", error);
      setIsChatRecording(false);
      window.alert("Please allow microphone access to use voice input.");
    }
  };

  const generateMemorySnapshot = async () => {
    if (!sessionId || isGeneratingMemory) return;

    setIsGeneratingMemory(true);

    try {
      const response = await axios.post(
        `${API_URL}/api/sessions/${sessionId}/memory`,
        {},
        authHeaders
      );

      setMemorySnapshot(response.data.memorySnapshot || []);
      setCurrentSession(response.data.session);

      await loadSessions();
    } catch (error) {
      console.error("Could not generate memory:", error);

      window.alert(
        error.response?.data?.error ||
          "Could not generate session memory yet."
      );
    } finally {
      setIsGeneratingMemory(false);
    }
  };

  const createVoiceRoom = async (event) => {
    event.preventDefault();

    const cleanName = voiceRoomName.trim();

    if (!cleanName) {
      window.alert("Give your Voice Room a name first.");
      return;
    }

    setIsCreatingVoiceRoom(true);
    setCreatedVoiceRoom(null);

    try {
      const response = await axios.post(
        `${API_URL}/api/voice-rooms`,
        {
          roomName: cleanName,
        },
        authHeaders
      );

      const room = response.data.room;

      const publicAppUrl = PUBLIC_APP_URL;

      const roomLink = `${publicAppUrl}/voice-room/${room.inviteCode || room.id}`;

      setCreatedVoiceRoom({
        ...room,
        link: roomLink,
      });

setVoiceRoomName("");

await loadVoiceRooms();

/* Host enters the room immediately after creating it */
window.location.assign(roomLink);
    } catch (error) {
      console.error("Voice Room error:", error);

      window.alert(
        error.response?.data?.error ||
          "Could not create the Voice Room. Please try again."
      );
    } finally {
      setIsCreatingVoiceRoom(false);
    }
  };

  const handleConfirmAction = useCallback(
    async (actionId) => {
      if (!actionId || !token || submittingActionIdsRef.current.has(actionId)) return;
      actionsFetchSeqRef.current += 1;
      submittingActionIdsRef.current.add(actionId);
      setSubmittingActions((curr) => ({ ...curr, [actionId]: "confirm" }));
      setActionErrors((curr) => {
        const next = { ...curr };
        delete next[actionId];
        return next;
      });
      const prevAction = sessionActionsRef.current.find((item) => item.actionId === actionId);
      const previousSessionState =
        prevAction?.state === "awaiting_confirmation" ? prevAction.state : null;
      setSessionActions((curr) =>
        curr.map((item) =>
          item.actionId === actionId && item.state === "awaiting_confirmation"
            ? { ...item, state: "executing" }
            : item
        )
      );

      try {
        const data = await confirmActionRequest({
          token,
          actionId,
          clientRequestId: createClientActionRequestId("confirm"),
        });

        if (data?.action) {
          if (shouldMergeSessionAction(data.action, sessionIdRef.current)) {
            setSessionActions((curr) => mergeActionsById(curr, [data.action]));
          }
          setAllActionsHistory((curr) => mergeActionsById(curr, [data.action], { order: "desc" }));
        }
        if (data?.session) {
          setCurrentSession((curr) => (curr?.id === data.session.id ? { ...curr, ...data.session } : curr));
          void loadSessions();
        }
        if (data?.outcomeMessage && shouldMergeSessionAction(data?.action, sessionIdRef.current)) {
          setMessages((curr) => {
            const msgId = `action_out_${actionId}`;
            if (curr.some((m) => m.id === msgId)) return curr;
            return [
              ...curr,
              makeUiMessage("assistant", data.outcomeMessage.content, currentUserNameRef.current, {
                id: msgId,
                createdAt: data.outcomeMessage.createdAt,
                memory: true,
                active: true,
              }),
            ];
          });
        }
      } catch (error) {
        if (error.status === 401) {
          window.alert("Your login session expired. Please log in again.");
          onLogout();
          return;
        }
        if (error.action) {
          if (shouldMergeSessionAction(error.action, sessionIdRef.current)) {
            setSessionActions((curr) => mergeActionsById(curr, [error.action]));
          }
          setAllActionsHistory((curr) => mergeActionsById(curr, [error.action], { order: "desc" }));
        } else {
          // Resynchronize authoritative server state so transient network/429 failures never lock the card
          let reconciled = null;
          try {
            const statusData = await getActionStatusRequest({ token, actionId });
            reconciled = statusData?.action || null;
          } catch {
            reconciled = null;
          }
          if (reconciled) {
            if (shouldMergeSessionAction(reconciled, sessionIdRef.current)) {
              setSessionActions((curr) => mergeActionsById(curr, [reconciled]));
            }
            setAllActionsHistory((curr) => mergeActionsById(curr, [reconciled], { order: "desc" }));
          } else if (previousSessionState) {
            setSessionActions((curr) =>
              curr.map((item) =>
                item.actionId === actionId && item.state === "executing"
                  ? { ...item, state: previousSessionState }
                  : item
              )
            );
          }
        }
        if (error.outcomeMessage && shouldMergeSessionAction(error.action, sessionIdRef.current)) {
          setMessages((curr) => {
            const msgId = `action_out_${actionId}`;
            if (curr.some((m) => m.id === msgId)) return curr;
            return [
              ...curr,
              makeUiMessage("assistant", error.outcomeMessage.content, currentUserNameRef.current, {
                id: msgId,
                createdAt: error.outcomeMessage.createdAt,
                memory: false,
                active: true,
              }),
            ];
          });
        }
        setActionErrors((curr) => ({
          ...curr,
          [actionId]: error.message || "Could not complete this action.",
        }));
      } finally {
        submittingActionIdsRef.current.delete(actionId);
        setSubmittingActions((curr) => {
          const next = { ...curr };
          delete next[actionId];
          return next;
        });
      }
    },
    [token, loadSessions, onLogout]
  );

  const handleCancelAction = useCallback(
    async (actionId) => {
      if (!actionId || !token || submittingActionIdsRef.current.has(actionId)) return;
      actionsFetchSeqRef.current += 1;
      submittingActionIdsRef.current.add(actionId);
      setSubmittingActions((curr) => ({ ...curr, [actionId]: "cancel" }));
      setActionErrors((curr) => {
        const next = { ...curr };
        delete next[actionId];
        return next;
      });

      try {
        const data = await cancelActionRequest({ token, actionId });
        if (data?.action) {
          if (shouldMergeSessionAction(data.action, sessionIdRef.current)) {
            setSessionActions((curr) => mergeActionsById(curr, [data.action]));
          }
          setAllActionsHistory((curr) => mergeActionsById(curr, [data.action], { order: "desc" }));
        }
      } catch (error) {
        if (error.status === 401) {
          window.alert("Your login session expired. Please log in again.");
          onLogout();
          return;
        }
        if (error.action) {
          if (shouldMergeSessionAction(error.action, sessionIdRef.current)) {
            setSessionActions((curr) => mergeActionsById(curr, [error.action]));
          }
          setAllActionsHistory((curr) => mergeActionsById(curr, [error.action], { order: "desc" }));
        }
        setActionErrors((curr) => ({
          ...curr,
          [actionId]: error.message || "Could not cancel action.",
        }));
      } finally {
        submittingActionIdsRef.current.delete(actionId);
        setSubmittingActions((curr) => {
          const next = { ...curr };
          delete next[actionId];
          return next;
        });
      }
    },
    [token, onLogout]
  );

  const actionByIdMap = useMemo(() => {
    const map = new Map();
    for (const act of sessionActions) {
      if (act?.actionId) map.set(act.actionId, act);
    }
    return map;
  }, [sessionActions]);

  const transcriptActionsPlan = useMemo(
    () => getRenderableTranscriptActions(messages, actionByIdMap),
    [messages, actionByIdMap]
  );

  const orphanSessionActions = useMemo(
    () => sessionActions.filter((act) => !transcriptActionsPlan.seenActionIds.has(act.actionId)),
    [sessionActions, transcriptActionsPlan]
  );

  const handleRailClick = (itemKey) => {
    if (itemKey === "chat") {
      setActiveView("chat");
      setIsArchiveOpen(false);
      setIsVoiceArchiveOpen(false);
      setIsMemoryOpen(false);
      setIsActionsOpen(false);
      setIsSettingsOpen(false);
      historyControllerRef.current?.closeDrawer();
      return;
    }

    if (itemKey === "calls") {
      setActiveView("calls");
      setIsArchiveOpen(false);
      setIsVoiceArchiveOpen(false);
      setIsMemoryOpen(false);
      setIsActionsOpen(false);
      setIsSettingsOpen(false);
      historyControllerRef.current?.closeDrawer();
      return;
    }

    if (itemKey === "call-history") {
      setIsArchiveOpen(false);
      setIsVoiceArchiveOpen(false);
      setIsMemoryOpen(false);
      setIsActionsOpen(false);
      setIsSettingsOpen(false);
      if (historyControllerRef.current?.getState()?.isOpen) {
        historyControllerRef.current?.closeDrawer();
      } else {
        void historyControllerRef.current?.openDrawer();
      }
      return;
    }

    if (itemKey === "archive") {
      setActiveView("chat");
      setIsArchiveOpen((current) => !current);
      setIsVoiceArchiveOpen(false);
      setIsMemoryOpen(false);
      setIsActionsOpen(false);
      setIsSettingsOpen(false);
      historyControllerRef.current?.closeDrawer();
      loadSessions();
      return;
    }

    if (itemKey === "voice-archive") {
      setActiveView("chat");
      setIsVoiceArchiveOpen((current) => !current);
      setIsArchiveOpen(false);
      setIsMemoryOpen(false);
      setIsActionsOpen(false);
      setIsSettingsOpen(false);
      historyControllerRef.current?.closeDrawer();
      loadVoiceRooms();
      return;
    }

    if (itemKey === "memory") {
      setActiveView("chat");
      setIsMemoryOpen((current) => !current);
      setIsArchiveOpen(false);
      setIsVoiceArchiveOpen(false);
      setIsActionsOpen(false);
      setIsSettingsOpen(false);
      historyControllerRef.current?.closeDrawer();
      return;
    }

    if (itemKey === "actions") {
      setActiveView("chat");
      setIsActionsOpen((current) => !current);
      setIsArchiveOpen(false);
      setIsVoiceArchiveOpen(false);
      setIsMemoryOpen(false);
      setIsSettingsOpen(false);
      historyControllerRef.current?.closeDrawer();
      void loadAllActionsHistory();
      return;
    }

    if (itemKey === "settings") {
      setIsSettingsOpen((current) => !current);
      setIsArchiveOpen(false);
      setIsVoiceArchiveOpen(false);
      setIsMemoryOpen(false);
      setIsActionsOpen(false);
      historyControllerRef.current?.closeDrawer();
    }
  };

  const copyVoiceRoomLink = async (link) => {
    try {
      await navigator.clipboard.writeText(link);
      window.alert("Voice Room link copied.");
    } catch {
      window.prompt("Copy this Voice Room link:", link);
    }
  };

  return (
    <main className="app-shell">
      <audio ref={remoteCallAudioRef} autoPlay playsInline style={{ display: "none" }} />

      {activeView !== "calls" && (
        <GlobalCallBanner
          callStateData={callStateData}
          onAcceptIncoming={() => callControllerRef.current?.acceptIncomingCall()}
          onRejectIncoming={(reason) => callControllerRef.current?.rejectIncomingCall(reason)}
          onCancelOutgoing={() => callControllerRef.current?.cancelOutgoingCall()}
          onToggleMute={() => callControllerRef.current?.toggleMute()}
          onHangup={(reason) => callControllerRef.current?.hangupCall(reason)}
          onDismissError={() => callControllerRef.current?.dismissError()}
          onOpenCallStudio={() => handleRailClick("calls")}
          onUnlockAudio={() => callControllerRef.current?.unlockRingtoneAudio()}
        />
      )}

      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">
            <Waves size={15} strokeWidth={2.5} />
          </div>

          <span>CALLBUDDY</span>
          <b>/ AI</b>
        </div>

        <div className="system-strip">
          <span>
            <i /> SYSTEM ONLINE
          </span>
          <span>
            <i /> MEMORY LINKED
          </span>
          <span>
            <i /> GROQ CLOUD
          </span>
        </div>

        <div className="top-actions">
          <button
            className="new-session-button"
            type="button"
            onClick={createNewSession}
            disabled={isCreatingSession || isThinking}
          >
            <Plus size={14} />
            NEW TRANSMISSION
          </button>

          <button
            className="top-settings-button"
            type="button"
            onClick={() => handleRailClick("settings")}
            aria-label="Open settings"
          >
            <Settings size={15} />
          </button>

          <button
            className="avatar"
            type="button"
            onClick={() => handleRailClick("settings")}
            title={currentUser?.name || "Account"}
          >
            {(currentUser?.name || "CB")
              .split(" ")
              .map((part) => part[0])
              .join("")
              .slice(0, 2)
              .toUpperCase()}
          </button>
        </div>
      </header>

      <div className="workspace">
        <aside className="mode-rail">
          {railItems.map(({ icon: Icon, label, key }) => (
            <button
              className={`rail-button ${
                activeView === key ||
                (key === "call-history" && callHistoryState.isOpen) ||
                (key === "archive" && isArchiveOpen) ||
                (key === "voice-archive" && isVoiceArchiveOpen) ||
                (key === "memory" && isMemoryOpen) ||
                (key === "actions" && isActionsOpen) ||
                (key === "settings" && isSettingsOpen)
                  ? "active"
                  : ""
              }`}
              key={key}
              title={label}
              type="button"
              onClick={() => handleRailClick(key)}
            >
              <Icon size={16} />
              <span>{label}</span>
            </button>
          ))}
        </aside>

        {activeView === "chat" ? (
          <section className="conversation-zone">
            <div className="session-label">
              <strong>{currentSession?.title || "NEW TRANSMISSION"}</strong>

              <span>
                SESSION /{" "}
                {sessionId ? sessionId.slice(-10).toUpperCase() : "CONNECTING"}
              </span>
            </div>

            <div className="signal-spine">
              {messages.map((message) => (
                <article
                  className={`transcript ${message.role} ${
                    message.active ? "is-active" : ""
                  }`}
                  key={message.id}
                >
                  <div className="spine-node" />

                  <div className="transcript-content">
                    <div className="message-meta">
                      <span>{message.label}</span>

                      {message.memory && (
                        <em>
                          <Waves size={12} />
                          MEMORY ACTIVE
                        </em>
                      )}

                      <time>{message.time}</time>
                    </div>

                    <p>{message.text}</p>

                    <div className="message-actions">
                      <button
                        type="button"
                        onClick={() => navigator.clipboard?.writeText(message.text)}
                      >
                        COPY
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setIsMemoryOpen(true);
                          window.alert(
                            "Open the Memory panel and generate a memory snapshot to save important context."
                          );
                        }}
                      >
                        PIN TO MEMORY
                      </button>
                    </div>

                    {(transcriptActionsPlan.perMessageActions.get(message.id) || []).map((act) => (
                      <ActionConfirmationCard
                        key={act.actionId}
                        action={act}
                        isSubmitting={Boolean(submittingActions[act.actionId])}
                        submittingMode={typeof submittingActions[act.actionId] === "string" ? submittingActions[act.actionId] : ""}
                        actionError={actionErrors[act.actionId] || ""}
                        onConfirm={handleConfirmAction}
                        onCancel={handleCancelAction}
                      />
                    ))}
                  </div>
                </article>
              ))}

              {orphanSessionActions.map((act) => (
                <div className="orphan-action-wrap" key={act.actionId}>
                  <ActionConfirmationCard
                    action={act}
                    isSubmitting={Boolean(submittingActions[act.actionId])}
                    submittingMode={typeof submittingActions[act.actionId] === "string" ? submittingActions[act.actionId] : ""}
                    actionError={actionErrors[act.actionId] || ""}
                    onConfirm={handleConfirmAction}
                    onCancel={handleCancelAction}
                  />
                </div>
              ))}

              {isThinking && (
                <article className="transcript assistant is-processing">
                  <div className="spine-node" />

                  <div className="transcript-content processing-content">
                    <div className="message-meta">
                      <span>CALLBUDDY AI</span>

                      <em>
                        <Waves size={12} />
                        SIGNAL PROCESSING
                      </em>
                    </div>

                    <div className="thinking-line">
                      <span />
                      <span />
                      <span />
                      <span />
                      <span />
                    </div>
                  </div>
                </article>
              )}

              <div ref={chatEndRef} />
            </div>

            <form className="transmit-bar" onSubmit={handleSend}>
              <span className="transmit-label">TRANSMIT MESSAGE</span>

              <input
                value={input}
                onChange={(event) => setInput(event.target.value)}
                placeholder={
                  sessionId
                    ? `Speak to CallBuddy, ${currentUser?.name || "there"}...`
                    : "Connecting transmission..."
                }
                disabled={!sessionId || isThinking}
              />

              <button
                className={`mic-button ${isChatRecording ? "is-recording" : ""}`}
                type="button"
                aria-label="Use microphone"
                onClick={toggleChatMic}
                disabled={!sessionId || isThinking}
              >
                <Mic size={16} />
              </button>

              <button
                className="send-button"
                type="submit"
                aria-label="Send message"
                disabled={!sessionId || isThinking}
              >
                <Send size={21} fill="currentColor" />
              </button>
            </form>

            <p className="memory-footer">
              CONTEXT MEMORY ENABLED · THIS SESSION HAS ITS OWN MEMORY
            </p>
          </section>
        ) : (
          <section className="call-studio">
            <div className="call-studio-topline">
              <button
                className="back-to-chat"
                type="button"
                onClick={() => setActiveView("chat")}
              >
                <ArrowLeft size={15} />
                BACK TO CONVERSATION
              </button>

              <div className="call-studio-topline-actions">
                <button
                  type="button"
                  className="call-studio-history-btn"
                  onClick={() => handleRailClick("call-history")}
                >
                  <History size={14} />
                  CALL HISTORY
                </button>
                <span>CALL STUDIO / DEMO MODE</span>
              </div>
            </div>

            <div className="call-studio-grid">
              <div className="call-studio-intro">
                <span className="eyebrow">VOICE AGENT CONTROL</span>

                <h1>
                  Prepare a live
                  <br />
                  CallBuddy transmission.
                </h1>

                <p>
                  Create a browser Voice Room for a free demonstration, or
                  prepare a consent-based future phone-call flow.
                </p>

                <div className="call-status-card">
                  <div className="call-status-orb">
                    <Radio size={23} />
                  </div>

                  <div>
                    <span>VOICE UPLINK</span>
                    <strong>BROWSER MODE READY</strong>
                    <p>Phone-call provider integration pending</p>
                  </div>
                </div>

                <div className="call-studio-notes">
                  <div>
                    <Clock3 size={15} />
                    <span>SHORT DEMO CALLS ARE BEST FOR TESTING</span>
                  </div>

                  <div>
                    <FileText size={15} />
                    <span>ONLY CALL PEOPLE WHO HAVE GIVEN CONSENT</span>
                  </div>
                </div>
              </div>

              <div className="call-studio-stack">
                <CallStudioCallingPanel
                  callStateData={callStateData}
                  currentUser={currentUser}
                  onSearchChange={(q) => callControllerRef.current?.setSearchQuery(q)}
                  onInitiateCall={(targetUser) => callControllerRef.current?.initiateCall(targetUser)}
                  onCancelOutgoing={() => callControllerRef.current?.cancelOutgoingCall()}
                  onAcceptIncoming={() => callControllerRef.current?.acceptIncomingCall()}
                  onRejectIncoming={(reason) => callControllerRef.current?.rejectIncomingCall(reason)}
                  onToggleMute={() => callControllerRef.current?.toggleMute()}
                  onHangup={(reason) => callControllerRef.current?.hangupCall(reason)}
                  onDismissError={() => callControllerRef.current?.dismissError()}
                  onUnlockAudio={() => callControllerRef.current?.unlockRingtoneAudio()}
                  notificationCapabilities={notificationCapabilities}
                  pushState={pushState}
                  onEnableNotifications={handleEnableBackgroundNotifications}
                  audioOutputs={
                    callStateData.callState === CALL_STATES.CONNECTING ||
                    callStateData.callState === CALL_STATES.CONNECTED
                      ? audioOutputs
                      : []
                  }
                  selectedAudioOutputId={selectedAudioOutputId}
                  onSelectAudioOutput={handleSelectAudioOutput}
                />

                <form className="voice-room-create-card" onSubmit={createVoiceRoom}>
                <div className="voice-room-create-heading">
                  <div>
                    <span>FREE MODE</span>
                    <strong>CREATE VOICE ROOM</strong>
                  </div>

                  <Radio size={17} />
                </div>

                <p>
                  Create a browser-based voice room. Share its link on
                  WhatsApp, then open it on another phone after logging in.
                </p>

                <label>
                  <span>ROOM NAME</span>

                  <input
                    value={voiceRoomName}
                    onChange={(event) => setVoiceRoomName(event.target.value)}
                    placeholder="e.g. Rahul CallBuddy Demo"
                    maxLength={60}
                  />
                </label>

                <button
                  className="create-voice-room-button"
                  type="submit"
                  disabled={isCreatingVoiceRoom}
                >
                  <Waves size={17} />
                  {isCreatingVoiceRoom ? "CREATING ROOM..." : "CREATE VOICE ROOM"}
                  <ChevronRight size={16} />
                </button>

                {createdVoiceRoom && (
                  <div className="voice-room-created">
                    <div className="voice-room-created-status">
                      <span />
                      ROOM READY
                    </div>

                    <strong>{createdVoiceRoom.title}</strong>

                    <div className="voice-room-link-box">
                      <code>{createdVoiceRoom.link}</code>

                      <button
                        type="button"
                        onClick={() => copyVoiceRoomLink(createdVoiceRoom.link)}
                      >
                        COPY
                      </button>
                    </div>

                    <p>
                      Keep your backend and frontend tunnels running while
                      testing from another device.
                    </p>
                  </div>
                )}
              </form>

                <ScheduledAiCallPanel
                  token={token}
                  currentUser={currentUser}
                  onOpenPreferences={() => setIsSettingsOpen(true)}
                  onOpenCallHistory={(callId) => void historyControllerRef.current?.openCallById(callId)}
                  refreshSignal={reconnectSeq}
                />
              </div>
            </div>
          </section>
        )}

        <aside className="transmission-module">
          <div className="module-heading">
            <span>TRANSMISSION MODULE</span>
            <span>/ 01</span>
          </div>

          <div className={`audio-dial ${isThinking ? "is-speaking" : ""}`}>
            <div className="dial-ring ring-one" />
            <div className="dial-ring ring-two" />

            <div className={`dial-wave ${isThinking ? "is-speaking" : ""}`}>
              <span />
              <span />
              <span />
              <span />
              <span />
              <span />
              <span />
            </div>
          </div>

          <div className="signal-readings">
            <div>
              <span>UPLINK</span>
              <b>STABLE</b>
            </div>

            <div>
              <span>CONTEXT</span>
              <b>{messages.length} MESSAGES</b>
            </div>

            <div>
              <span>LATENCY</span>
              <b>0.18s</b>
            </div>

            <div>
              <span>MODE</span>
              <b>{activeView === "calls" ? "CALL STUDIO" : "CONVERSATION"}</b>
            </div>
          </div>

          <div className="voice-link">
            <div>
              <strong>VOICE LINK</strong>
              <span>● BROWSER READY</span>
            </div>

            <button type="button" onClick={() => handleRailClick("calls")}>
              ENTER CALL STUDIO <ChevronRight size={14} />
            </button>
          </div>
        </aside>
      </div>

      {isMemoryOpen && (
        <div className="memory-overlay" onClick={() => setIsMemoryOpen(false)}>
          <aside
            className="memory-drawer"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="memory-header">
              <div>
                <span>MEMORY LAYER</span>
                <strong>SESSION RECALL</strong>
              </div>

              <button
                type="button"
                aria-label="Close memory"
                onClick={() => setIsMemoryOpen(false)}
              >
                <X size={17} />
              </button>
            </div>

            <div className="memory-session-name">
              <Brain size={15} />
              <span>{currentSession?.title || "NEW TRANSMISSION"}</span>
            </div>

            <button
              className="generate-memory-button"
              type="button"
              onClick={generateMemorySnapshot}
              disabled={isGeneratingMemory || messages.length <= 1}
            >
              <Sparkles size={15} />
              {isGeneratingMemory
                ? "ANALYZING SESSION..."
                : "GENERATE MEMORY SNAPSHOT"}
            </button>

            <div className="memory-list">
              {memorySnapshot.length > 0 ? (
                memorySnapshot.map((memory, index) => (
                  <div className="memory-item" key={`${memory}_${index}`}>
                    <span>{String(index + 1).padStart(2, "0")}</span>
                    <p>{memory}</p>
                  </div>
                ))
              ) : (
                <div className="memory-empty">
                  <Brain size={24} />
                  <p>NO SAVED SESSION MEMORY</p>
                  <span>
                    Send a few messages, then generate a compact recall snapshot.
                  </span>
                </div>
              )}
            </div>

            <p className="memory-drawer-footer">
              MEMORY IS ISOLATED TO THIS TRANSMISSION
            </p>
          </aside>
        </div>
      )}

      {isArchiveOpen && (
        <div className="archive-overlay" onClick={() => setIsArchiveOpen(false)}>
          <aside
            className="archive-drawer"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="archive-header">
              <div>
                <span>ARCHIVE</span>
                <strong>RECENT CHAT TRANSMISSIONS</strong>
              </div>

              <button
                type="button"
                aria-label="Close archive"
                onClick={() => setIsArchiveOpen(false)}
              >
                <X size={17} />
              </button>
            </div>

            <button
              className="archive-new-button"
              type="button"
              onClick={createNewSession}
            >
              <Plus size={15} />
              NEW TRANSMISSION
            </button>

            <div className="archive-list">
              {sessions.length === 0 ? (
                <p className="archive-empty">NO TRANSMISSIONS YET</p>
              ) : (
                sessions.map((session) => (
                  <div
                    className={`archive-session ${
                      session.id === sessionId ? "selected" : ""
                    }`}
                    key={session.id}
                  >
                    {editingSessionId === session.id ? (
                      <form
                        className="rename-form"
                        onSubmit={(event) => saveSessionTitle(event, session.id)}
                      >
                        <input
                          autoFocus
                          value={editingTitle}
                          onChange={(event) => setEditingTitle(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Escape") {
                              setEditingSessionId(null);
                            }
                          }}
                        />

                        <button type="submit">SAVE</button>
                      </form>
                    ) : (
                      <>
                        <button
                          className="archive-session-open"
                          type="button"
                          onClick={() => openSession(session.id)}
                        >
                          <strong>{session.title}</strong>
                          <span>
                            {formatSessionDate(session.updatedAt)} ·{" "}
                            {session.messageCount} MESSAGES
                          </span>
                        </button>

                        <div className="archive-session-actions">
                          <button
                            type="button"
                            aria-label="Rename session"
                            onClick={() => {
                              setEditingSessionId(session.id);
                              setEditingTitle(session.title);
                            }}
                          >
                            <Pencil size={13} />
                          </button>

                          <button
                            className="delete-session-button"
                            type="button"
                            aria-label="Delete session"
                            onClick={() => deleteSession(session.id)}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                ))
              )}
            </div>
          </aside>
        </div>
      )}

      {isVoiceArchiveOpen && (
        <div
          className="archive-overlay"
          onClick={() => setIsVoiceArchiveOpen(false)}
        >
          <aside
            className="archive-drawer"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="archive-header">
              <div>
                <span>VOICE ARCHIVE</span>
                <strong>VOICE ROOM RECORDS</strong>
              </div>

              <button
                type="button"
                aria-label="Close Voice Archive"
                onClick={() => setIsVoiceArchiveOpen(false)}
              >
                <X size={17} />
              </button>
            </div>

            <button
              className="archive-new-button"
              type="button"
              onClick={() => {
                setIsVoiceArchiveOpen(false);
                setActiveView("calls");
              }}
            >
              <Plus size={15} />
              CREATE VOICE ROOM
            </button>

            <div className="archive-list">
              {voiceRooms.length === 0 ? (
                <p className="archive-empty">NO VOICE ROOMS YET</p>
              ) : (
                voiceRooms.map((room) => {
                

                  return (
                    <div className="archive-session" key={room.id}>
                      <button
                        className="archive-session-open"
                        type="button"
                        onClick={() => openVoiceArchiveRoom(room.id)}
                      >
                        <strong>
  {room.title || "VOICE ROOM"}
  {isLoadingVoiceTranscript ? " · LOADING..." : ""}
</strong>
                        <span>
  {formatSessionDate(room.updatedAt || room.createdAt)} ·{" "}
  {room.participantCount || 0} PARTICIPANTS ·{" "}
  {room.messageCount || 0} LINES
</span>
                      </button>

                      <div className="archive-session-actions">
  <span className="archive-voice-count">
    {room.messageCount || 0}
  </span>
</div>
                    </div>
                  );
                })
              )}
            </div>
          </aside>
        </div>
      )}

      {selectedVoiceRoom && (
  <div
    className="voice-transcript-overlay"
    onClick={() => setSelectedVoiceRoom(null)}
  >
    <aside
      className="voice-transcript-drawer"
      onClick={(event) => event.stopPropagation()}
    >
      <div className="voice-transcript-header">
        <div>
          <span>VOICE ROOM TRANSCRIPT</span>
          <strong>{selectedVoiceRoom.title || "VOICE ROOM"}</strong>
        </div>

        <button
          type="button"
          aria-label="Close Voice Room transcript"
          onClick={() => setSelectedVoiceRoom(null)}
        >
          <X size={17} />
        </button>
      </div>

      <div className="voice-transcript-summary">
        <div>
          <span>HOST</span>
          <b>{selectedVoiceRoom.hostName || currentUser?.name || "YOU"}</b>
        </div>

        <div>
          <span>STATUS</span>
          <b>{selectedVoiceRoom.status?.toUpperCase() || "UNKNOWN"}</b>
        </div>

        <div>
          <span>PARTICIPANTS</span>
          <b>
            {selectedVoiceRoom.totalParticipantCount ??
              ((selectedVoiceRoom.participants?.length || 0) +
                (selectedVoiceRoom.recentlyLeft?.length || 0))}
          </b>
        </div>

        <div>
          <span>LINES</span>
          <b>{selectedVoiceRoom.transcript?.length || 0}</b>
        </div>
      </div>

      <div className="voice-transcript-list">
        {(selectedVoiceRoom.transcript || []).length === 0 ? (
          <div className="voice-transcript-empty">
            <Radio size={24} />
            <p>NO VOICE TRANSCRIPT WAS RECORDED</p>
            <span>Spoken lines will appear here after participants use the room.</span>
          </div>
        ) : (
          selectedVoiceRoom.transcript.map((line, index) => {
            const isAi = line.speakerType === "assistant";
            const isSystem = line.speakerType === "system";
            const isHost =
              line.speakerType === "host" ||
              (Boolean(selectedVoiceRoom.hostParticipantId) &&
                line.participantId === selectedVoiceRoom.hostParticipantId);

            return (
              <article
                className={`voice-transcript-line ${
                  isAi ? "assistant" : isHost ? "host" : "guest"
                }`}
                key={`${line.createdAt || "line"}_${index}`}
              >
                <div className="voice-transcript-line-meta">
                  <span>
                    {isAi
                      ? "CALLBUDDY AI"
                      : isSystem
                      ? line.speakerName || "SYSTEM"
                      : line.speakerName ||
                        line.participantName ||
                        (isHost ? "HOST" : "GUEST")}
                  </span>

                  <time>{formatTime(line.createdAt)}</time>
                </div>

                <p>{line.content}</p>
              </article>
            );
          })
        )}
      </div>

      <p className="voice-transcript-footer">
        PRIVATE RECORD · VISIBLE ONLY TO THE ROOM HOST
      </p>
    </aside>
  </div>
)}

      {isActionsOpen && (
        <div className="memory-overlay" onClick={() => setIsActionsOpen(false)}>
          <aside
            className="memory-drawer actions-history-drawer"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="memory-header">
              <div>
                <span>ACTION LOG</span>
                <strong>CONFIRMED &amp; PENDING ACTIONS</strong>
              </div>

              <button
                type="button"
                aria-label="Close action log"
                onClick={() => setIsActionsOpen(false)}
              >
                <X size={17} />
              </button>
            </div>

            <div className="actions-drawer-list">
              {allActionsHistory.length === 0 ? (
                <div className="memory-empty">
                  <ShieldCheck size={24} />
                  <p>NO ACTION REQUESTS YET</p>
                  <span>
                    Ask CallBuddy AI to schedule or cancel an AI call, rename a chat, or manage saved memories.
                  </span>
                </div>
              ) : (
                allActionsHistory.map((act) => (
                  <ActionConfirmationCard
                    key={act.actionId}
                    action={act}
                    isSubmitting={Boolean(submittingActions[act.actionId])}
                    submittingMode={typeof submittingActions[act.actionId] === "string" ? submittingActions[act.actionId] : ""}
                    actionError={actionErrors[act.actionId] || ""}
                    onConfirm={handleConfirmAction}
                    onCancel={handleCancelAction}
                  />
                ))
              )}
            </div>

            <p className="memory-drawer-footer">
              ALL STATE-CHANGING ACTIONS REQUIRE YOUR EXPLICIT CONFIRMATION
            </p>
          </aside>
        </div>
      )}

      <CallHistoryDrawer
        historyState={callHistoryState}
        onClose={() => historyControllerRef.current?.closeDrawer()}
        onRefresh={() => void historyControllerRef.current?.reload()}
        onTypeFilterChange={(type) => void historyControllerRef.current?.setCallerTypeFilter(type)}
        onDirectionFilterChange={(dir) => historyControllerRef.current?.setDirectionFilter(dir)}
        onLoadMore={() => void historyControllerRef.current?.loadMore()}
        onSelectCall={(callId) => void historyControllerRef.current?.selectCall(callId)}
        onClearSelectedCall={() => historyControllerRef.current?.clearSelectedCall()}
        onRefreshDetail={() => void historyControllerRef.current?.refreshSelectedDetail()}
        onRetryTranscript={() => void historyControllerRef.current?.reloadTranscript()}
        onRequestDeleteTranscript={() => historyControllerRef.current?.openDeleteConfirmation()}
        onCancelDeleteTranscript={() => historyControllerRef.current?.cancelDeleteConfirmation()}
        onConfirmDeleteTranscript={() => void historyControllerRef.current?.confirmDeleteTranscript()}
      />

      {isSettingsOpen && (
        <div className="settings-overlay" onClick={() => setIsSettingsOpen(false)}>
          <aside
            className="settings-drawer"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="memory-header">
              <div>
                <span>ACCOUNT SETTINGS</span>
                <strong>YOUR CALLBUDDY PROFILE</strong>
              </div>

              <button
                type="button"
                aria-label="Close settings"
                onClick={() => setIsSettingsOpen(false)}
              >
                <X size={17} />
              </button>
            </div>

            <div className="settings-profile-card">
              <div className="settings-avatar">
                {(currentUser?.name || "CB")
                  .split(" ")
                  .map((part) => part[0])
                  .join("")
                  .slice(0, 2)
                  .toUpperCase()}
              </div>

              <div>
                <strong>{currentUser?.name || "CallBuddy User"}</strong>

                <span>
                  <Mail size={13} />
                  {currentUser?.email || "No email found"}
                </span>

                {currentUser?.displayTag && (
                  <span className="settings-tag">{currentUser.displayTag}</span>
                )}
              </div>
            </div>

            <div className="settings-info">
              <div>
                <span>CHAT MEMORY</span>
                <b>PRIVATE TO YOUR ACCOUNT</b>
              </div>

              <div>
                <span>VOICE ROOMS</span>
                <b>{voiceRooms.length} CREATED</b>
              </div>

              <div>
                <span>TRANSMISSIONS</span>
                <b>{sessions.length} SAVED</b>
              </div>
            </div>

            <AiCallPreferencesPanel
              key={currentUser?.id || token || "anon"}
              token={token}
              onPreferencesSynced={handlePreferencesSynced}
            />

            <MemoryPreferencesSection
              key={`memory-${currentUser?.id || token || "anon"}`}
              apiBaseUrl={API_URL}
              token={token}
            />

            <RingtonePreferencesSection
              key={`ringtone-${currentUser?.id || "anon"}`}
              userId={currentUser?.id || null}
              ringtoneState={callStateData.ringtoneState}
              notificationCapabilities={notificationCapabilities}
              pushState={pushState}
              onUpdatePreferences={(patch) => ringtoneManagerRef.current?.updatePreferences(patch)}
              onStartPreview={({ callerType }) =>
                void ringtoneManagerRef.current?.startPreview({ callerType })
              }
              onStopPreview={() => ringtoneManagerRef.current?.stopPreview()}
              onUnlockAudio={() => void ringtoneManagerRef.current?.primeFromUserGesture()}
              onEnableNotifications={handleEnableBackgroundNotifications}
              onDisableNotifications={handleDisableBackgroundNotifications}
              onSendTestPush={handleSendTestPush}
            />

            <button
              className="logout-button"
              type="button"
              onClick={() => {
                const confirmed = window.confirm(
                  "Log out from CallBuddy on this device?"
                );

                if (confirmed) {
                  void pushManagerRef.current?.disablePushNotifications({
                    unsubscribeBrowser: true,
                    persistOptOut: false,
                  });
                  notificationAdapterRef.current?.destroy();
                  ringtoneManagerRef.current?.stop({ reason: "resolved", immediate: true });
                  titleManagerRef.current?.stop();
                  callControllerRef.current?.destroy({ reason: "peer_disconnected" });
                  historyControllerRef.current?.resetForAccountChange();
                  onLogout();
                }
              }}
            >
              <LogOut size={16} />
              LOG OUT
            </button>

            <p className="memory-drawer-footer">
              YOUR CHATS AND VOICE ROOMS STAY PRIVATE TO YOUR ACCOUNT
            </p>
          </aside>
        </div>
      )}
    </main>
  );
}

export default App;
