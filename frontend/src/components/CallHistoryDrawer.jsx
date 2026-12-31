import { useEffect } from "react";
import {
  ArrowDownLeft,
  ArrowUpRight,
  Bot,
  ChevronRight,
  Clock3,
  History,
  PhoneCall,
  RefreshCw,
  ShieldCheck,
  X,
} from "lucide-react";
import {
  CALL_DIRECTION_FILTERS,
  CALL_TYPE_FILTERS,
  formatReliableDuration,
  getCallDisplayInfo,
} from "../services/callHistoryApi.js";
import { getScheduledStatusMeta } from "../services/aiCallsApi.js";
import { AiTranscriptViewer } from "./AiTranscriptViewer.jsx";

function formatHistoryTimestamp(isoString) {
  if (!isoString) return "TIME UNAVAILABLE";
  const dt = new Date(isoString);
  if (Number.isNaN(dt.getTime())) return "TIME UNAVAILABLE";
  return dt.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatDetailTimestamp(isoString) {
  if (!isoString) return null;
  const dt = new Date(isoString);
  if (Number.isNaN(dt.getTime())) return null;
  return dt.toLocaleString([], {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function CallHistoryDrawer({
  historyState,
  onClose,
  onRefresh,
  onTypeFilterChange,
  onDirectionFilterChange,
  onLoadMore,
  onSelectCall,
  onClearSelectedCall,
  onRefreshDetail,
  onRetryTranscript,
  onRequestDeleteTranscript,
  onCancelDeleteTranscript,
  onConfirmDeleteTranscript,
}) {
  const {
    isOpen = false,
    callerTypeFilter = "all",
    directionFilter = "all",
    calls = [],
    filteredCalls = calls,
    hasMore = false,
    loading = false,
    loadingMore = false,
    listError = "",
    selectedCallId = null,
    detailLoading = false,
    detailError = "",
    selectedDetail = null,
    transcriptState = {},
  } = historyState || {};

  useEffect(() => {
    if (!isOpen) return undefined;
    const handleKeyDown = (event) => {
      if (event.key !== "Escape") return;
      if (transcriptState?.confirmDeleteOpen) {
        if (!transcriptState?.deleting) {
          onCancelDeleteTranscript?.();
        }
        return;
      }
      if (selectedCallId) {
        onClearSelectedCall?.();
        return;
      }
      onClose?.();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    isOpen,
    selectedCallId,
    transcriptState?.confirmDeleteOpen,
    transcriptState?.deleting,
    onCancelDeleteTranscript,
    onClearSelectedCall,
    onClose,
  ]);

  if (!isOpen) return null;

  const detailInfo = selectedDetail ? getCallDisplayInfo(selectedDetail) : null;
  const detailDuration = selectedDetail ? formatReliableDuration(selectedDetail.durationSeconds) : null;
  const detailTimestamps = selectedDetail
    ? [
        { label: "INITIATED", value: formatDetailTimestamp(selectedDetail.initiatedAt) },
        { label: "ACCEPTED", value: formatDetailTimestamp(selectedDetail.acceptedAt) },
        { label: "MEDIA CONNECTED", value: formatDetailTimestamp(selectedDetail.connectedAt) },
        { label: "ENDED", value: formatDetailTimestamp(selectedDetail.endedAt) },
        { label: "DECLINED", value: formatDetailTimestamp(selectedDetail.rejectedAt) },
        { label: "CANCELLED", value: formatDetailTimestamp(selectedDetail.cancelledAt) },
        { label: "MISSED", value: formatDetailTimestamp(selectedDetail.missedAt) },
      ].filter((item) => Boolean(item.value))
    : [];

  return (
    <>
      <div className="archive-overlay" onClick={onClose}>
        <aside
          className="archive-drawer call-history-drawer"
          role="dialog"
          aria-modal={selectedCallId ? undefined : "true"}
          aria-label="Unified call history"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="archive-header">
            <div>
              <span>CALL LOG</span>
              <strong>UNIFIED CALL HISTORY</strong>
            </div>

            <div className="call-history-header-actions">
              <button
                type="button"
                aria-label="Refresh call history"
                onClick={onRefresh}
                disabled={loading}
              >
                <RefreshCw size={15} />
              </button>
              <button
                type="button"
                aria-label="Close call history"
                onClick={onClose}
              >
                <X size={17} />
              </button>
            </div>
          </div>

          <div className="call-history-filters" aria-label="Call history filters">
            <div className="call-filter-group" role="group" aria-label="Filter by caller type">
              {CALL_TYPE_FILTERS.map((typeKey) => (
                <button
                  key={typeKey}
                  type="button"
                  aria-pressed={callerTypeFilter === typeKey}
                  className={`call-filter-pill ${callerTypeFilter === typeKey ? "is-active" : ""}`}
                  onClick={() => onTypeFilterChange?.(typeKey)}
                >
                  {typeKey === "all" ? "All" : typeKey === "human" ? "Human" : "AI"}
                </button>
              ))}
            </div>

            <div className="call-filter-group" role="group" aria-label="Filter by direction">
              {CALL_DIRECTION_FILTERS.map((dirKey) => (
                <button
                  key={dirKey}
                  type="button"
                  aria-pressed={directionFilter === dirKey}
                  className={`call-filter-pill ${directionFilter === dirKey ? "is-active" : ""}`}
                  onClick={() => onDirectionFilterChange?.(dirKey)}
                >
                  {dirKey === "all" ? "All Dir" : dirKey === "incoming" ? "Incoming" : "Outgoing"}
                </button>
              ))}
            </div>
          </div>

          {listError && (
            <div className="direct-call-feedback is-error" role="alert">
              <span>{listError}</span>
              <button type="button" onClick={onRefresh} aria-label="Retry loading call history">
                RETRY
              </button>
            </div>
          )}

          <div className="archive-list call-history-list">
            {loading ? (
              <p className="archive-empty">LOADING CALL HISTORY...</p>
            ) : calls.length === 0 ? (
              <div className="call-history-empty">
                <History size={22} />
                <p>NO CALL HISTORY YET</p>
                <span>
                  {callerTypeFilter === "all"
                    ? "Your 1-to-1 human and CallBuddy AI calls will appear here."
                    : `No ${callerTypeFilter === "ai" ? "AI" : "human"} calls found.`}
                </span>
              </div>
            ) : filteredCalls.length === 0 ? (
              <div className="call-history-empty">
                <History size={22} />
                <p>NO MATCHING CALLS IN LOADED RESULTS</p>
                <span>
                  {hasMore
                    ? "Try loading older calls or switching direction filters."
                    : "Adjust your call type or direction filter."}
                </span>
              </div>
            ) : (
              filteredCalls.map((call) => {
                const info = getCallDisplayInfo(call);
                return (
                  <div
                    key={call.id}
                    className={`archive-session call-history-row ${
                      selectedCallId === call.id ? "selected" : ""
                    }`}
                  >
                    <button
                      type="button"
                      className="archive-session-open call-history-row-btn"
                      onClick={() => onSelectCall?.(call.id)}
                    >
                      <div className="call-history-row-top">
                        <div className={`call-history-avatar ${info.isAi ? "is-ai" : ""}`}>
                          {info.isAi ? <Bot size={15} /> : info.initials}
                        </div>

                        <div className="call-history-row-title-wrap">
                          <strong>{info.title}</strong>
                          <span className="call-history-row-sub">
                            {info.subtitleTag ? `${info.subtitleTag} · ` : ""}
                            {info.secondaryContext}
                          </span>
                        </div>

                        <ChevronRight size={14} className="call-history-chevron" />
                      </div>

                      <div className="call-history-row-meta">
                        <span className={`call-type-badge ${info.isAi ? "is-ai" : "is-human"}`}>
                          {info.isAi ? "AI CALL" : "HUMAN"}
                        </span>

                        <span className={`call-dir-badge is-${info.direction}`}>
                          {info.direction === "incoming" ? (
                            <ArrowDownLeft size={11} />
                          ) : (
                            <ArrowUpRight size={11} />
                          )}
                          {info.directionLabel}
                        </span>

                        <span className={`call-status-badge tone-${info.statusMeta.tone}`}>
                          {info.statusMeta.label}
                        </span>

                        {info.durationText && (
                          <span className="call-duration-pill">
                            <Clock3 size={10} />
                            {info.durationText}
                          </span>
                        )}
                      </div>

                      <span className="call-history-row-date">
                        {formatHistoryTimestamp(call.initiatedAt)}
                      </span>
                    </button>
                  </div>
                );
              })
            )}

            {hasMore && !loading && (
              <button
                type="button"
                className="call-history-load-more"
                onClick={onLoadMore}
                disabled={loadingMore}
              >
                {loadingMore ? "LOADING MORE CALLS..." : "LOAD MORE CALLS"}
              </button>
            )}
          </div>
        </aside>
      </div>

      {selectedCallId && (
        <div className="voice-transcript-overlay" onClick={onClearSelectedCall}>
          <aside
            className="voice-transcript-drawer call-detail-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="Call details"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="voice-transcript-header">
              <div>
                <span>
                  {selectedDetail
                    ? detailInfo?.isAi
                      ? "AI CALL DETAILS"
                      : "HUMAN CALL DETAILS"
                    : "CALL DETAILS"}
                </span>
                <strong>{detailInfo?.title || "CALL DETAILS"}</strong>
              </div>

              <div className="call-history-header-actions">
                <button
                  type="button"
                  aria-label="Refresh call details"
                  onClick={onRefreshDetail}
                  disabled={detailLoading}
                >
                  <RefreshCw size={15} />
                </button>
                <button
                  type="button"
                  aria-label="Close call details"
                  onClick={onClearSelectedCall}
                >
                  <X size={17} />
                </button>
              </div>
            </div>

            {detailError && (
              <div className="call-detail-error-wrap">
                <div className="direct-call-feedback is-error" role="alert">
                  <span>{detailError}</span>
                  {onRefreshDetail && (
                    <button type="button" onClick={onRefreshDetail} aria-label="Retry loading call details">
                      RETRY
                    </button>
                  )}
                </div>
              </div>
            )}

            {detailLoading && !selectedDetail ? (
              <div className="voice-transcript-list">
                <p className="call-history-status-note">LOADING CALL DETAILS...</p>
              </div>
            ) : selectedDetail ? (
              <div className="voice-transcript-list call-detail-body">
                <div className="voice-transcript-summary call-detail-summary">
                  <div>
                    <span>TYPE</span>
                    <b>{detailInfo.isAi ? "AI VOICE CALL" : "HUMAN 1-TO-1"}</b>
                  </div>
                  <div>
                    <span>DIRECTION</span>
                    <b>{detailInfo.directionLabel}</b>
                  </div>
                  <div>
                    <span>STATUS</span>
                    <b>{detailInfo.statusMeta.label}</b>
                  </div>
                  <div>
                    <span>CONNECTED DURATION</span>
                    <b>{detailDuration || "NOT VERIFIED / NONE"}</b>
                  </div>
                </div>

                <section className="call-detail-card" aria-label="Participants">
                  <div className="call-detail-card-title">
                    {detailInfo.isAi ? <Bot size={14} /> : <PhoneCall size={14} />}
                    <span>PARTICIPANTS &amp; IDENTITY</span>
                  </div>

                  {detailInfo.isAi ? (
                    <div className="call-detail-rows">
                      <div>
                        <span>AI AGENT</span>
                        <b>
                          {selectedDetail.aiAgent?.displayName || "CallBuddy AI"}{" "}
                          ({selectedDetail.caller?.displayTag || "@callbuddy"})
                        </b>
                      </div>
                      {selectedDetail.onBehalfOf?.displayTag && (
                        <div>
                          <span>REQUESTED BY (SPONSOR)</span>
                          <b>
                            {selectedDetail.onBehalfOf.name
                              ? `${selectedDetail.onBehalfOf.name} (${selectedDetail.onBehalfOf.displayTag})`
                              : selectedDetail.onBehalfOf.displayTag}
                          </b>
                        </div>
                      )}
                      <div>
                        <span>RECIPIENT</span>
                        <b>
                          {selectedDetail.callee?.name ||
                            selectedDetail.callee?.displayTag ||
                            "CallBuddy User"}
                          {selectedDetail.callee?.name && selectedDetail.callee?.displayTag
                            ? ` (${selectedDetail.callee.displayTag})`
                            : ""}
                        </b>
                      </div>
                      {selectedDetail.scheduledCall?.category && (
                        <div>
                          <span>CATEGORY / MODE</span>
                          <b>
                            {selectedDetail.scheduledCall.category} ·{" "}
                            {selectedDetail.aiAgent?.mode || selectedDetail.scheduledCall.aiAgent?.mode || "voice"}
                          </b>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="call-detail-rows">
                      <div>
                        <span>CALLER</span>
                        <b>
                          {selectedDetail.caller?.name || selectedDetail.caller?.displayTag || "Caller"}
                          {selectedDetail.caller?.name && selectedDetail.caller?.displayTag
                            ? ` (${selectedDetail.caller.displayTag})`
                            : ""}
                        </b>
                      </div>
                      <div>
                        <span>CALLEE</span>
                        <b>
                          {selectedDetail.callee?.name || selectedDetail.callee?.displayTag || "Callee"}
                          {selectedDetail.callee?.name && selectedDetail.callee?.displayTag
                            ? ` (${selectedDetail.callee.displayTag})`
                            : ""}
                        </b>
                      </div>
                      {selectedDetail.endReason && (
                        <div>
                          <span>END REASON</span>
                          <b>{String(selectedDetail.endReason).toUpperCase()}</b>
                        </div>
                      )}
                    </div>
                  )}
                </section>

                {selectedDetail.scheduledCall && (
                  <section className="call-detail-card" aria-label="Linked scheduled AI call">
                    <div className="call-detail-card-title">
                      <ShieldCheck size={14} />
                      <span>SCHEDULED AI CONTEXT</span>
                    </div>
                    <div className="call-detail-rows">
                      <div>
                        <span>SCHEDULE STATUS</span>
                        <b>{getScheduledStatusMeta(selectedDetail.scheduledCall.status).label}</b>
                      </div>
                      {selectedDetail.scheduledCall.localDateTime && (
                        <div>
                          <span>SCHEDULED LOCAL TIME</span>
                          <b>
                            {selectedDetail.scheduledCall.localDateTime} (
                            {selectedDetail.scheduledCall.timezone})
                          </b>
                        </div>
                      )}
                      {selectedDetail.viewerRole === "sponsor" &&
                        selectedDetail.scheduledCall.instructions && (
                          <div>
                            <span>YOUR PROMPT INSTRUCTIONS</span>
                            <b>{selectedDetail.scheduledCall.instructions}</b>
                          </div>
                        )}
                      {selectedDetail.scheduledCall.outcome?.summary && (
                        <div>
                          <span>OUTCOME SUMMARY</span>
                          <b>{selectedDetail.scheduledCall.outcome.summary}</b>
                        </div>
                      )}
                      {selectedDetail.scheduledCall.failureReason && (
                        <div>
                          <span>NOTE / REASON</span>
                          <b>{selectedDetail.scheduledCall.failureReason}</b>
                        </div>
                      )}
                    </div>
                  </section>
                )}

                {detailTimestamps.length > 0 && (
                  <section className="call-detail-card" aria-label="Call timeline">
                    <div className="call-detail-card-title">
                      <Clock3 size={14} />
                      <span>TIMELINE</span>
                    </div>
                    <div className="call-detail-rows">
                      {detailTimestamps.map((row) => (
                        <div key={row.label}>
                          <span>{row.label}</span>
                          <b>{row.value}</b>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {detailInfo.isAi && (
                  <AiTranscriptViewer
                    transcriptState={transcriptState}
                    onRetry={onRetryTranscript}
                    onRequestDelete={onRequestDeleteTranscript}
                    onCancelDelete={onCancelDeleteTranscript}
                    onConfirmDelete={onConfirmDeleteTranscript}
                  />
                )}
              </div>
            ) : (
              <div className="voice-transcript-list">
                <p className="call-history-status-note">CALL DETAILS UNAVAILABLE.</p>
              </div>
            )}

            <p className="voice-transcript-footer">
              ACCESS ENFORCED SERVER-SIDE · SENSITIVE TRANSCRIPTS ARE NEVER STORED LOCALLY
            </p>
          </aside>
        </div>
      )}
    </>
  );
}
