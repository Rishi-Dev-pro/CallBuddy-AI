import {
  CALL_HISTORY_DEFAULT_LIMIT,
  clampHistoryLimit,
  deleteAiCallTranscriptRequest,
  fetchAiCallTranscriptRequest,
  fetchCallDetailRequest,
  fetchCallHistoryRequest,
  isTranscriptExpiredClient,
  matchesDirectionFilter,
  mergeCallHistoryPages,
  normalizeCallerTypeFilter,
  normalizeDirectionFilter,
  sanitizeHistoryError,
} from "./callHistoryApi.js";

const MAX_DETAIL_CACHE_ENTRIES = 50;
const TERMINAL_CALL_STATUSES = new Set(["rejected", "cancelled", "missed", "ended"]);
const TERMINAL_SCHEDULE_STATUSES = new Set(["completed", "cancelled", "missed", "rejected", "failed"]);

const INITIAL_TRANSCRIPT_STATE = Object.freeze({
  status: "idle", // idle | loading | ready | unavailable | expired | deleted | error
  viewerRole: null,
  transcript: null,
  error: "",
  confirmDeleteOpen: false,
  deleting: false,
  deleteError: "",
});

function createInitialState() {
  return {
    isOpen: false,
    callerTypeFilter: "all",
    directionFilter: "all",
    calls: [],
    hasMore: false,
    nextCursor: null,
    loading: false,
    loadingMore: false,
    listError: "",
    selectedCallId: null,
    detailLoading: false,
    detailError: "",
    selectedDetail: null,
    transcriptState: { ...INITIAL_TRANSCRIPT_STATE },
  };
}

/**
 * Stateful, framework-agnostic controller for Unified Call History, Call Details,
 * AI Call Transcripts, and Transcript Deletion.
 * Keeps all sensitive transcript state strictly in memory and wipes it on logout/account switch.
 */
export function createCallHistoryController({
  getAuthToken,
  getCurrentUserId,
  onAuthExpired = null,
  onStateChange = null,
  apiClient = {},
  pageLimit = CALL_HISTORY_DEFAULT_LIMIT,
  nowFn = () => Date.now(),
} = {}) {
  const safeLimit = clampHistoryLimit(pageLimit);
  const fetchHistory = apiClient.fetchCallHistory || fetchCallHistoryRequest;
  const fetchDetail = apiClient.fetchCallDetail || fetchCallDetailRequest;
  const fetchTranscript = apiClient.fetchAiCallTranscript || fetchAiCallTranscriptRequest;
  const deleteTranscript = apiClient.deleteAiCallTranscript || deleteAiCallTranscriptRequest;

  let state = createInitialState();
  let boundUserId = null;
  let boundToken = null;
  let historyRequestSeq = 0;
  let detailRequestSeq = 0;
  let transcriptRequestSeq = 0;
  let historyInFlightMode = null; // null | "initial" | "loadMore"
  let historyAbortController = null;
  let detailAbortController = null;
  let transcriptAbortController = null;

  // Bounded session-scoped cache for call detail metadata (NEVER stores transcript text).
  const detailCache = new Map();

  function cloneState(next = state) {
    return {
      ...next,
      calls: [...next.calls],
      filteredCalls: next.calls.filter((call) => matchesDirectionFilter(call, next.directionFilter)),
      transcriptState: { ...next.transcriptState },
    };
  }

  function emit() {
    onStateChange?.(cloneState(state));
  }

  function setState(patch) {
    state = { ...state, ...patch };
    emit();
  }

  function abortController(ctrl) {
    try {
      ctrl?.abort?.();
    } catch {
      // Ignore abort errors on cleanup
    }
  }

  function abortDetailAndTranscript() {
    detailRequestSeq += 1;
    transcriptRequestSeq += 1;
    abortController(detailAbortController);
    abortController(transcriptAbortController);
    detailAbortController = null;
    transcriptAbortController = null;
  }

  function resetAllState({ keepOpen = false } = {}) {
    historyRequestSeq += 1;
    abortController(historyAbortController);
    historyAbortController = null;
    historyInFlightMode = null;
    abortDetailAndTranscript();
    detailCache.clear();
    boundUserId = getCurrentUserId?.() || null;
    boundToken = getAuthToken?.() || null;
    state = {
      ...createInitialState(),
      isOpen: keepOpen ? state.isOpen : false,
    };
    emit();
  }

  function syncAccountBoundary() {
    const activeUserId = getCurrentUserId?.() || null;
    const activeToken = getAuthToken?.() || null;
    if (boundUserId !== activeUserId || (boundToken && boundToken !== activeToken)) {
      resetAllState({ keepOpen: false });
      boundUserId = activeUserId;
      boundToken = activeToken;
    } else if (!boundToken && activeToken) {
      boundToken = activeToken;
    }
  }

  function cacheDetailIfEligible(detail) {
    if (!detail?.id || !TERMINAL_CALL_STATUSES.has(detail.status)) return;
    if (
      detail.callerType === "ai" &&
      detail.scheduledCall?.status &&
      !TERMINAL_SCHEDULE_STATUSES.has(detail.scheduledCall.status)
    ) {
      return;
    }
    if (detailCache.has(detail.id)) {
      detailCache.delete(detail.id);
    }
    detailCache.set(detail.id, detail);
    if (detailCache.size > MAX_DETAIL_CACHE_ENTRIES) {
      const oldestKey = detailCache.keys().next().value;
      if (oldestKey) detailCache.delete(oldestKey);
    }
  }

  function handlePotentialAuthExpiry(info) {
    if (info?.isAuthExpired) {
      resetAllState({ keepOpen: false });
      onAuthExpired?.();
      return true;
    }
    return false;
  }

  async function loadHistory({ reset = true, targetCallerType = state.callerTypeFilter } = {}) {
    syncAccountBoundary();
    const token = getAuthToken?.();
    const activeUserId = getCurrentUserId?.() || null;
    if (!token || !activeUserId) {
      setState({
        loading: false,
        loadingMore: false,
        listError: "Please log in to view call history.",
      });
      return;
    }

    if (!reset) {
      if (historyInFlightMode || !state.hasMore || !state.nextCursor) {
        return;
      }
    } else if (historyAbortController) {
      abortController(historyAbortController);
    }

    const requestSeq = ++historyRequestSeq;
    const mode = reset ? "initial" : "loadMore";
    historyInFlightMode = mode;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    historyAbortController = controller;

    const normalizedType = normalizeCallerTypeFilter(targetCallerType);
    const cursorToSend = reset ? null : state.nextCursor;

    setState({
      callerTypeFilter: normalizedType,
      ...(reset
        ? {
            loading: true,
            loadingMore: false,
            listError: "",
            hasMore: false,
            nextCursor: null,
          }
        : {
            loadingMore: true,
            listError: "",
          }),
    });

    try {
      const data = await fetchHistory({
        token,
        limit: safeLimit,
        cursor: cursorToSend,
        callerType: normalizedType,
        signal: controller?.signal,
      });

      if (
        requestSeq !== historyRequestSeq ||
        getCurrentUserId?.() !== activeUserId ||
        getAuthToken?.() !== token
      ) {
        return;
      }

      const incoming = Array.isArray(data?.calls) ? data.calls : [];
      const mergedCalls = reset ? mergeCallHistoryPages([], incoming) : mergeCallHistoryPages(state.calls, incoming);

      setState({
        calls: mergedCalls,
        hasMore: Boolean(data?.hasMore && data?.nextCursor),
        nextCursor: data?.hasMore ? data?.nextCursor || null : null,
        loading: false,
        loadingMore: false,
        listError: "",
      });
    } catch (error) {
      if (
        requestSeq !== historyRequestSeq ||
        getCurrentUserId?.() !== activeUserId ||
        getAuthToken?.() !== token
      ) {
        return;
      }
      const info = sanitizeHistoryError(error, "Could not load call history.");
      if (info.isAbort) return;
      if (handlePotentialAuthExpiry(info)) return;

      setState({
        loading: false,
        loadingMore: false,
        listError: info.message,
      });
    } finally {
      if (requestSeq === historyRequestSeq) {
        historyInFlightMode = null;
        if (historyAbortController === controller) {
          historyAbortController = null;
        }
      }
    }
  }

  async function openDrawer() {
    syncAccountBoundary();
    setState({ isOpen: true });
    await loadHistory({ reset: true, targetCallerType: state.callerTypeFilter });
  }

  async function openCallById(callId) {
    syncAccountBoundary();
    const cleanId = String(callId || "").trim();
    const needsFilterReset = state.callerTypeFilter !== "all" || state.directionFilter !== "all";
    setState({
      isOpen: true,
      ...(needsFilterReset ? { callerTypeFilter: "all", directionFilter: "all", calls: [] } : {}),
    });
    if (!cleanId) {
      await loadHistory({ reset: true, targetCallerType: "all" });
      return;
    }
    await Promise.all([
      loadHistory({ reset: true, targetCallerType: "all" }),
      selectCall(cleanId),
    ]);
  }

  function closeDrawer() {
    abortDetailAndTranscript();
    abortController(historyAbortController);
    historyAbortController = null;
    historyInFlightMode = null;
    historyRequestSeq += 1;
    setState({
      isOpen: false,
      loading: false,
      loadingMore: false,
      selectedCallId: null,
      selectedDetail: null,
      detailLoading: false,
      detailError: "",
      transcriptState: { ...INITIAL_TRANSCRIPT_STATE },
    });
  }

  async function setCallerTypeFilter(callerType) {
    const nextType = normalizeCallerTypeFilter(callerType);
    if (nextType === state.callerTypeFilter && !state.listError && state.calls.length > 0) {
      return;
    }
    abortDetailAndTranscript();
    setState({
      callerTypeFilter: nextType,
      calls: nextType !== state.callerTypeFilter ? [] : state.calls,
      selectedCallId: null,
      selectedDetail: null,
      detailLoading: false,
      detailError: "",
      transcriptState: { ...INITIAL_TRANSCRIPT_STATE },
    });
    await loadHistory({ reset: true, targetCallerType: nextType });
  }

  function setDirectionFilter(direction) {
    const nextDir = normalizeDirectionFilter(direction);
    setState({ directionFilter: nextDir });
  }

  async function loadMore() {
    await loadHistory({ reset: false, targetCallerType: state.callerTypeFilter });
  }

  async function loadTranscriptForCall(callDetail) {
    if (!callDetail || callDetail.callerType !== "ai") {
      setState({ transcriptState: { ...INITIAL_TRANSCRIPT_STATE } });
      return;
    }

    const token = getAuthToken?.();
    const activeUserId = getCurrentUserId?.() || null;
    const lookupId = callDetail.id || callDetail.scheduledAiCallId;
    if (!token || !activeUserId || !lookupId) {
      setState({
        transcriptState: {
          ...INITIAL_TRANSCRIPT_STATE,
          status: "unavailable",
          viewerRole: callDetail.viewerRole || null,
        },
      });
      return;
    }

    const reqSeq = ++transcriptRequestSeq;
    abortController(transcriptAbortController);
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    transcriptAbortController = controller;

    setState({
      transcriptState: {
        ...INITIAL_TRANSCRIPT_STATE,
        status: "loading",
      },
    });

    try {
      const res = await fetchTranscript({
        token,
        callId: lookupId,
        signal: controller?.signal,
      });

      if (
        reqSeq !== transcriptRequestSeq ||
        getCurrentUserId?.() !== activeUserId ||
        getAuthToken?.() !== token
      ) {
        return;
      }

      const transcript = res?.transcript || null;
      if (!transcript) {
        setState({
          transcriptState: {
            ...INITIAL_TRANSCRIPT_STATE,
            status: "unavailable",
            viewerRole: callDetail.viewerRole || null,
          },
        });
        return;
      }

      const authoritativeRole = res?.viewerRole || transcript.viewerRole || null;
      if (isTranscriptExpiredClient(transcript, nowFn())) {
        setState({
          transcriptState: {
            ...INITIAL_TRANSCRIPT_STATE,
            status: "expired",
            viewerRole: authoritativeRole,
          },
        });
        return;
      }

      setState({
        transcriptState: {
          ...INITIAL_TRANSCRIPT_STATE,
          status: "ready",
          viewerRole: authoritativeRole,
          transcript,
        },
      });
    } catch (error) {
      if (
        reqSeq !== transcriptRequestSeq ||
        getCurrentUserId?.() !== activeUserId ||
        getAuthToken?.() !== token
      ) {
        return;
      }
      const info = sanitizeHistoryError(error, "Could not load transcript.");
      if (info.isAbort) return;
      if (handlePotentialAuthExpiry(info)) return;

      setState({
        transcriptState: {
          ...INITIAL_TRANSCRIPT_STATE,
          status: info.isNotFound || info.isForbidden ? "unavailable" : "error",
          viewerRole: info.isNotFound || info.isForbidden ? (callDetail.viewerRole || null) : null,
          error: info.isNotFound || info.isForbidden ? "" : info.message,
        },
      });
    } finally {
      if (reqSeq === transcriptRequestSeq && transcriptAbortController === controller) {
        transcriptAbortController = null;
      }
    }
  }

  async function selectCall(callId, { forceRefresh = false } = {}) {
    syncAccountBoundary();
    const cleanId = String(callId || "").trim();
    if (!cleanId) return;

    const token = getAuthToken?.();
    const activeUserId = getCurrentUserId?.() || null;
    if (!token || !activeUserId) return;

    abortDetailAndTranscript();

    const cachedDetail =
      !forceRefresh &&
      detailCache.has(cleanId) &&
      TERMINAL_CALL_STATUSES.has(detailCache.get(cleanId)?.status)
        ? detailCache.get(cleanId)
        : null;
    const preservedDetail =
      forceRefresh && state.selectedDetail?.id === cleanId
        ? state.selectedDetail
        : state.calls.find((c) => c.id === cleanId) || null;

    if (cachedDetail) {
      setState({
        selectedCallId: cleanId,
        selectedDetail: cachedDetail,
        detailLoading: false,
        detailError: "",
        transcriptState: { ...INITIAL_TRANSCRIPT_STATE },
      });
      if (cachedDetail.callerType === "ai") {
        await loadTranscriptForCall(cachedDetail);
      }
      return;
    }

    const reqSeq = ++detailRequestSeq;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    detailAbortController = controller;

    setState({
      selectedCallId: cleanId,
      selectedDetail: preservedDetail,
      detailLoading: true,
      detailError: "",
      transcriptState: { ...INITIAL_TRANSCRIPT_STATE },
    });

    try {
      const res = await fetchDetail({
        token,
        callId: cleanId,
        signal: controller?.signal,
      });

      if (
        reqSeq !== detailRequestSeq ||
        getCurrentUserId?.() !== activeUserId ||
        getAuthToken?.() !== token
      ) {
        return;
      }

      if (res?.call) {
        cacheDetailIfEligible(res.call);
      }
      const detail = res?.call || preservedDetail;

      setState({
        selectedDetail: detail,
        detailLoading: false,
        detailError: "",
      });

      if (detail?.callerType === "ai") {
        await loadTranscriptForCall(detail);
      }
    } catch (error) {
      if (
        reqSeq !== detailRequestSeq ||
        getCurrentUserId?.() !== activeUserId ||
        getAuthToken?.() !== token
      ) {
        return;
      }
      const info = sanitizeHistoryError(error, "Could not load call details.");
      if (info.isAbort) return;
      if (handlePotentialAuthExpiry(info)) return;

      const accessDeniedOrMissing = info.isForbidden || info.isNotFound;
      if (accessDeniedOrMissing) {
        detailCache.delete(cleanId);
      }

      setState({
        detailLoading: false,
        detailError: info.message,
        ...(accessDeniedOrMissing
          ? {
              selectedDetail: null,
              transcriptState: { ...INITIAL_TRANSCRIPT_STATE },
            }
          : {}),
      });
    } finally {
      if (reqSeq === detailRequestSeq && detailAbortController === controller) {
        detailAbortController = null;
      }
    }
  }

  function clearSelectedCall() {
    abortDetailAndTranscript();
    setState({
      selectedCallId: null,
      selectedDetail: null,
      detailLoading: false,
      detailError: "",
      transcriptState: { ...INITIAL_TRANSCRIPT_STATE },
    });
  }

  function openDeleteConfirmation() {
    if (
      state.transcriptState.status !== "ready" ||
      state.transcriptState.viewerRole !== "recipient" ||
      state.transcriptState.deleting
    ) {
      return;
    }
    setState({
      transcriptState: {
        ...state.transcriptState,
        confirmDeleteOpen: true,
        deleteError: "",
      },
    });
  }

  function cancelDeleteConfirmation() {
    if (state.transcriptState.deleting) return;
    setState({
      transcriptState: {
        ...state.transcriptState,
        confirmDeleteOpen: false,
        deleteError: "",
      },
    });
  }

  async function confirmDeleteTranscript() {
    const activeUserId = getCurrentUserId?.() || null;
    const token = getAuthToken?.();
    const { transcriptState, selectedDetail } = state;

    if (
      !token ||
      !activeUserId ||
      transcriptState.deleting ||
      transcriptState.status !== "ready" ||
      transcriptState.viewerRole !== "recipient"
    ) {
      return;
    }

    const targetId =
      transcriptState.transcript?.callSessionId ||
      selectedDetail?.id ||
      transcriptState.transcript?.scheduledAiCallId;
    if (!targetId) return;

    const reqSeq = ++transcriptRequestSeq;
    setState({
      transcriptState: {
        ...state.transcriptState,
        deleting: true,
        deleteError: "",
      },
    });

    try {
      await deleteTranscript({
        token,
        callId: targetId,
      });

      if (
        reqSeq !== transcriptRequestSeq ||
        getCurrentUserId?.() !== activeUserId ||
        getAuthToken?.() !== token
      ) {
        return;
      }

      setState({
        transcriptState: {
          ...INITIAL_TRANSCRIPT_STATE,
          status: "deleted",
          viewerRole: "recipient",
        },
      });
    } catch (error) {
      if (
        reqSeq !== transcriptRequestSeq ||
        getCurrentUserId?.() !== activeUserId ||
        getAuthToken?.() !== token
      ) {
        return;
      }
      const info = sanitizeHistoryError(error, "Could not delete transcript.");
      if (handlePotentialAuthExpiry(info)) return;

      if (info.isNotFound) {
        setState({
          transcriptState: {
            ...INITIAL_TRANSCRIPT_STATE,
            status: "deleted",
            viewerRole: "recipient",
          },
        });
        return;
      }

      setState({
        transcriptState: {
          ...state.transcriptState,
          deleting: false,
          deleteError: info.message,
        },
      });
    }
  }

  function destroy() {
    resetAllState({ keepOpen: false });
  }

  return {
    getState: () => cloneState(state),
    openDrawer,
    openCallById,
    closeDrawer,
    reload: () => loadHistory({ reset: true, targetCallerType: state.callerTypeFilter }),
    loadMore,
    setCallerTypeFilter,
    setDirectionFilter,
    selectCall,
    refreshSelectedDetail: () =>
      state.selectedCallId ? selectCall(state.selectedCallId, { forceRefresh: true }) : Promise.resolve(),
    reloadTranscript: () =>
      state.selectedDetail ? loadTranscriptForCall(state.selectedDetail) : Promise.resolve(),
    clearSelectedCall,
    openDeleteConfirmation,
    cancelDeleteConfirmation,
    confirmDeleteTranscript,
    resetForAccountChange: () => resetAllState({ keepOpen: false }),
    destroy,
  };
}
