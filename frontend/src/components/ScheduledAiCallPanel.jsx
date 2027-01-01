import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  CalendarClock,
  CheckCircle2,
  Clock3,
  FileText,
  RefreshCw,
  Search,
  ShieldAlert,
  Trash2,
  UserRound,
  X,
} from "lucide-react";
import {
  AI_CALL_CATEGORIES,
  AI_CALL_MODES,
  RAW_INSTRUCTION_MAX_LENGTH,
  canCancelScheduledCall,
  cancelScheduledAiCallRequest,
  createScheduledAiCallRequest,
  detectLocalTimezone,
  getScheduledStatusMeta,
  getTimezoneOptions,
  listScheduledAiCallsRequest,
  normalizeTagInput,
  searchDiscoveryTags,
  validateScheduleFormDraft,
} from "../services/aiCallsApi.js";

function getDefaultScheduleDate() {
  const dt = new Date(Date.now() + 86_400_000);
  const yyyy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, "0");
  const dd = String(dt.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function generateIdempotencyKey() {
  if (globalThis.crypto?.randomUUID) {
    return `sched_${globalThis.crypto.randomUUID().slice(0, 32)}`;
  }
  return `sched_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function ScheduledAiCallPanel({
  token,
  currentUser,
  onOpenPreferences,
  onOpenCallHistory,
  refreshSignal = 0,
}) {
  const detectedTimezone = useMemo(() => detectLocalTimezone(), []);
  const timezoneOptions = useMemo(() => getTimezoneOptions(), []);

  const [recipientQuery, setRecipientQuery] = useState("");
  const [selectedRecipient, setSelectedRecipient] = useState(null);
  const [searchResults, setSearchResults] = useState([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState("");
  const searchSeqRef = useRef(0);

  const [date, setDate] = useState(getDefaultScheduleDate);
  const [time, setTime] = useState("10:30");
  const [timezone, setTimezone] = useState(detectedTimezone);
  const [mode, setMode] = useState("scripted_reminder");
  const [category, setCategory] = useState("reminder");
  const [instructions, setInstructions] = useState(
    `Remind the recipient about the upcoming milestone and ask if anything remains unfinished.`
  );

  const idempotencyKeyRef = useRef(generateIdempotencyKey());
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [submitNotice, setSubmitNotice] = useState("");

  const [calls, setCalls] = useState([]);
  const [totalCalls, setTotalCalls] = useState(0);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [statusFilter, setStatusFilter] = useState("");
  const [loadingCalls, setLoadingCalls] = useState(false);
  const [listError, setListError] = useState("");
  const [cancellingId, setCancellingId] = useState(null);

  const effectiveRecipientTag = selectedRecipient?.displayTag || normalizeTagInput(recipientQuery);

  const loadScheduledCalls = useCallback(
    async ({ targetPage = 1, targetStatus = statusFilter } = {}) => {
      if (!token) return;
      setLoadingCalls(true);
      setListError("");
      try {
        const res = await listScheduledAiCallsRequest({
          token,
          status: targetStatus,
          page: targetPage,
          limit: 6,
        });
        setCalls(res.items || []);
        setTotalCalls(res.total || 0);
        setPage(res.page || 1);
        setHasMore(Boolean(res.hasMore));
      } catch (err) {
        setListError(err.message || "Could not load scheduled AI calls.");
      } finally {
        setLoadingCalls(false);
      }
    },
    [token, statusFilter]
  );

  useEffect(() => {
    if (!token) return undefined;
    let cancelled = false;
    listScheduledAiCallsRequest({
      token,
      status: statusFilter,
      page: 1,
      limit: 6,
    })
      .then((res) => {
        if (cancelled) return;
        setCalls(res.items || []);
        setTotalCalls(res.total || 0);
        setPage(res.page || 1);
        setHasMore(Boolean(res.hasMore));
        setListError("");
      })
      .catch((err) => {
        if (!cancelled) {
          setListError(err.message || "Could not load scheduled AI calls.");
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingCalls(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [token, statusFilter, refreshSignal]);

  // Debounced recipient discovery search using GET /api/users/search with stale-response prevention
  useEffect(() => {
    const clean = recipientQuery.trim().replace(/^@+/, "");
    if (selectedRecipient || clean.length < 2) {
      return undefined;
    }

    const reqId = ++searchSeqRef.current;
    const timer = setTimeout(async () => {
      setSearchLoading(true);
      try {
        const users = await searchDiscoveryTags({ token, query: clean, limit: 6 });
        if (reqId !== searchSeqRef.current) return;
        setSearchResults(users);
        setSearchError("");
      } catch (err) {
        if (reqId !== searchSeqRef.current) return;
        setSearchResults([]);
        setSearchError(err.message || "Could not search CallBuddy users.");
      } finally {
        if (reqId === searchSeqRef.current) {
          setSearchLoading(false);
        }
      }
    }, 260);

    return () => clearTimeout(timer);
  }, [recipientQuery, selectedRecipient, token]);

  // Reset idempotency key whenever form content changes meaningfully
  const resetIdempotency = () => {
    idempotencyKeyRef.current = generateIdempotencyKey();
  };

  const handleSubmitSchedule = async (event) => {
    event.preventDefault();
    if (submitting) return;

    setSubmitError("");
    setSubmitNotice("");

    if (!selectedRecipient?.id) {
      setSubmitError("Select a recipient from the search results before scheduling.");
      return;
    }
    const validation = validateScheduleFormDraft({
      recipientTag: effectiveRecipientTag,
      date,
      time,
      timezone,
      instructions,
      mode,
      category,
    });

    if (!validation.valid) {
      const firstError = Object.values(validation.errors)[0] || "Check schedule fields.";
      setSubmitError(firstError);
      return;
    }

    setSubmitting(true);
    try {
      const res = await createScheduledAiCallRequest({
        token,
        payload: {
          recipientTag: effectiveRecipientTag,
          expectedRecipientId: selectedRecipient?.id,
          date,
          time,
          timezone,
          instructions: instructions.trim(),
          mode,
          category,
          idempotencyKey: idempotencyKeyRef.current,
        },
      });
      setSubmitNotice(
        res.deduplicated
          ? `Already scheduled for ${res.scheduledCall?.recipient?.displayTag || effectiveRecipientTag} at ${res.scheduledCall?.localDateTime} (${res.scheduledCall?.timezone}).`
          : `Scheduled CallBuddy AI call for ${res.scheduledCall?.recipient?.displayTag || effectiveRecipientTag} at ${res.scheduledCall?.localDateTime} (${res.scheduledCall?.timezone}).`
      );
      idempotencyKeyRef.current = generateIdempotencyKey();
      await loadScheduledCalls({ targetPage: 1, targetStatus: statusFilter });
    } catch (err) {
      setSubmitError(err.message || "Could not schedule AI call.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelCall = async (callId) => {
    if (!callId || cancellingId) return;
    setCancellingId(callId);
    setListError("");
    try {
      await cancelScheduledAiCallRequest({ token, callId });
      await loadScheduledCalls({ targetPage: page, targetStatus: statusFilter });
    } catch (err) {
      setListError(err.message || "Could not cancel scheduled call.");
    } finally {
      setCancellingId(null);
    }
  };

  return (
    <div className="scheduled-ai-wrapper">
      <form className="direct-call-card scheduled-ai-form" onSubmit={handleSubmitSchedule}>
        <div className="direct-call-heading">
          <div>
            <span>SCHEDULED AI REMINDERS</span>
            <strong>SCHEDULE CALLBUDDY AI BY @TAG</strong>
          </div>

          <button
            type="button"
            className="ai-privacy-shortcut"
            onClick={onOpenPreferences}
          >
            <ShieldAlert size={13} />
            AI PRIVACY SETTINGS
          </button>
        </div>

        <div className="ai-boundary-banner" role="note">
          <Bot size={15} />
          <span>
            Schedules persist in MongoDB and require the recipient to opt in under{" "}
            <b>AI Call Privacy</b>. When due, the backend initiates a live{" "}
            <code>CallBuddy AI</code> WebRTC voice call and records the truthful call outcome.
          </span>
        </div>

        {submitError && (
          <div className="direct-call-feedback is-error" role="alert">
            <span>{submitError}</span>
            <button type="button" onClick={() => setSubmitError("")} aria-label="Dismiss schedule error">
              <X size={14} />
            </button>
          </div>
        )}

        {submitNotice && (
          <div className="direct-call-feedback is-notice" role="status">
            <span>
              <CheckCircle2 size={14} style={{ display: "inline", marginRight: 6 }} />
              {submitNotice}
            </span>
            <button type="button" onClick={() => setSubmitNotice("")} aria-label="Dismiss schedule notice">
              <X size={14} />
            </button>
          </div>
        )}

        <div className="tag-search-box">
          <label htmlFor="ai-schedule-tag-search">
            <span>RECIPIENT @TAG</span>
          </label>

          {selectedRecipient ? (
            <div className="selected-recipient-chip">
              <UserRound size={14} />
              <strong>{selectedRecipient.name || selectedRecipient.displayTag}</strong>
              <code>{selectedRecipient.displayTag}</code>
              <button
                type="button"
                aria-label="Clear selected recipient"
                onClick={() => {
                  searchSeqRef.current += 1;
                  setSelectedRecipient(null);
                  setRecipientQuery("");
                  setSearchResults([]);
                  setSearchError("");
                  setSearchLoading(false);
                  resetIdempotency();
                }}
              >
                <X size={14} />
              </button>
            </div>
          ) : (
            <div className="tag-search-input-wrap">
              <Search size={14} />
              <input
                id="ai-schedule-tag-search"
                type="text"
                value={recipientQuery}
                onChange={(e) => {
                  const nextVal = e.target.value;
                  setRecipientQuery(nextVal);
                  resetIdempotency();
                  const clean = nextVal.trim().replace(/^@+/, "");
                  if (clean.length < 2) {
                    setSearchResults([]);
                    setSearchError("");
                    setSearchLoading(false);
                  } else {
                    setSearchLoading(true);
                  }
                }}
                placeholder="Search recipient @tag (e.g. @alex)..."
                autoComplete="off"
              />
              {recipientQuery && (
                <button
                  type="button"
                  className="tag-search-clear"
                  aria-label="Clear recipient query"
                  onClick={() => {
                    searchSeqRef.current += 1;
                    setRecipientQuery("");
                    setSearchResults([]);
                    setSearchError("");
                    setSearchLoading(false);
                    resetIdempotency();
                  }}
                >
                  <X size={13} />
                </button>
              )}
            </div>
          )}

          {!selectedRecipient && searchLoading && (
            <p className="tag-search-state">SEARCHING CALLBUDDY TAGS...</p>
          )}
          {!selectedRecipient && searchError && <p className="tag-search-error">{searchError}</p>}
          {!selectedRecipient &&
            !searchLoading &&
            !searchError &&
            recipientQuery.trim().replace(/^@+/, "").length >= 2 &&
            searchResults.length === 0 && (
              <p className="tag-search-state">NO MATCHING @TAG FOUND (YOU CAN STILL TYPE EXACT @TAG)</p>
            )}
          {!selectedRecipient && searchResults.length > 0 && (
            <div className="tag-search-results">
              {searchResults.map((user) => (
                <div className="tag-result-row" key={user.id}>
                  <div className="tag-result-user">
                    <div className="tag-result-avatar">
                      <UserRound size={15} />
                    </div>
                    <div>
                      <strong>{user.name || user.displayTag}</strong>
                      <span>{user.displayTag}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="tag-call-button"
                    onClick={() => {
                      searchSeqRef.current += 1;
                      setSelectedRecipient(user);
                      setSearchResults([]);
                      setSearchError("");
                      setSearchLoading(false);
                      resetIdempotency();
                    }}
                  >
                    SELECT
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="ai-schedule-fields">
          <label>
            <span>
              <CalendarClock size={13} />
              DATE
            </span>
            <input
              type="date"
              value={date}
              onChange={(e) => {
                setDate(e.target.value);
                resetIdempotency();
              }}
              required
            />
          </label>

          <label>
            <span>
              <Clock3 size={13} />
              TIME (24H)
            </span>
            <input
              type="time"
              value={time}
              onChange={(e) => {
                setTime(e.target.value);
                resetIdempotency();
              }}
              required
            />
          </label>

          <label>
            <span>TIMEZONE (IANA)</span>
            <select
              value={timezone}
              onChange={(e) => {
                setTimezone(e.target.value);
                resetIdempotency();
              }}
            >
              {timezoneOptions.map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </select>
          </label>

          <label>
            <span>AI CALL MODE</span>
            <select
              value={mode}
              onChange={(e) => {
                setMode(e.target.value);
                resetIdempotency();
              }}
            >
              {AI_CALL_MODES.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <label>
            <span>CATEGORY</span>
            <select
              value={category}
              onChange={(e) => {
                setCategory(e.target.value);
                resetIdempotency();
              }}
            >
              {AI_CALL_CATEGORIES.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        <label className="ai-instructions-field">
          <span>
            <FileText size={13} />
            AI INSTRUCTIONS ({instructions.length}/{RAW_INSTRUCTION_MAX_LENGTH} RAW · UP TO 1000 STORED)
          </span>
          <textarea
            value={instructions}
            maxLength={RAW_INSTRUCTION_MAX_LENGTH}
            onChange={(e) => {
              setInstructions(e.target.value);
              resetIdempotency();
            }}
            placeholder="Describe what CallBuddy AI should ask or remind the recipient..."
            rows={3}
            required
          />
        </label>

        <div className="ai-schedule-review">
          <span>SCHEDULE SUMMARY</span>
          <p>
            <b>CallBuddy AI</b> (sponsored by {currentUser?.displayTag || "you"}) &rarr;{" "}
            <code>{effectiveRecipientTag || "@recipient"}</code> on{" "}
            <b>
              {date || "YYYY-MM-DD"} {time || "HH:mm"}
            </b>{" "}
            (<code>{timezone}</code>)
          </p>
        </div>

        <button
          className="prepare-call-button"
          type="submit"
          disabled={submitting}
        >
          <CalendarClock size={16} />
          {submitting ? "SCHEDULING AI CALL..." : "SCHEDULE AI CALL"}
        </button>
      </form>

      <section className="direct-call-card scheduled-ai-list-card" aria-label="Your scheduled AI calls">
        <div className="direct-call-heading">
          <div>
            <span>OUTGOING QUEUE ({totalCalls})</span>
            <strong>YOUR SCHEDULED AI CALLS</strong>
          </div>

          <div className="scheduled-list-controls">
            <select
              aria-label="Filter scheduled calls by status"
              value={statusFilter}
              onChange={(e) => {
                setPage(1);
                setStatusFilter(e.target.value);
              }}
            >
              <option value="">All statuses</option>
              <option value="scheduled">Scheduled</option>
              <option value="ringing">Ringing</option>
              <option value="active">In Progress</option>
              <option value="completed">Completed</option>
              <option value="missed">Missed</option>
              <option value="rejected">Declined</option>
              <option value="waiting_for_media_agent">Awaiting Media Worker</option>
              <option value="cancelled">Cancelled</option>
              <option value="failed">Skipped / Failed</option>
            </select>

            <button
              type="button"
              className="call-action-studio"
              onClick={() => void loadScheduledCalls({ targetPage: page, targetStatus: statusFilter })}
              disabled={loadingCalls}
              aria-label="Refresh scheduled AI calls"
            >
              <RefreshCw size={13} />
              REFRESH
            </button>
          </div>
        </div>

        {listError && <p className="tag-search-error">{listError}</p>}

        {loadingCalls ? (
          <p className="tag-search-state">LOADING SCHEDULED AI CALLS...</p>
        ) : calls.length === 0 ? (
          <p className="tag-search-state">NO SCHEDULED AI CALLS MATCH THIS FILTER YET.</p>
        ) : (
          <div className="scheduled-calls-list">
            {calls.map((item) => {
              const statusMeta = getScheduledStatusMeta(item.status);
              const cancellable = canCancelScheduledCall(item.status);
              return (
                <article className="scheduled-call-item" key={item.id}>
                  <div className="scheduled-call-item-head">
                    <div>
                      <strong>{item.recipient?.displayTag || "@recipient"}</strong>
                      <span>
                        {item.localDateTime} ({item.timezone}) · {item.category}
                      </span>
                    </div>
                    <span className={`schedule-status-badge tone-${statusMeta.tone}`}>
                      {statusMeta.label}
                    </span>
                  </div>

                  {item.instructions && (
                    <p className="scheduled-call-instructions">{item.instructions}</p>
                  )}

                  {(item.failureReason || item.outcome?.summary || item.outcome?.durationSeconds > 0) &&
                    item.status !== "scheduled" && (
                      <p className="scheduled-call-reason">
                        {item.outcome?.durationSeconds > 0 ? `[${item.outcome.durationSeconds}s] ` : ""}
                        {item.failureReason || item.outcome?.summary}
                      </p>
                    )}

                  {(cancellable || (item.callSessionId && onOpenCallHistory)) && (
                    <div className="scheduled-call-item-actions">
                      {item.callSessionId && onOpenCallHistory && (
                        <button
                          type="button"
                          className="call-action-studio"
                          onClick={() => onOpenCallHistory(item.callSessionId)}
                        >
                          <FileText size={13} />
                          VIEW CALL &amp; TRANSCRIPT
                        </button>
                      )}
                      {cancellable && (
                        <button
                          type="button"
                          className="call-action-reject"
                          disabled={cancellingId === item.id}
                          onClick={() => void handleCancelCall(item.id)}
                        >
                          <Trash2 size={13} />
                          {cancellingId === item.id ? "CANCELLING..." : "CANCEL SCHEDULE"}
                        </button>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}

        {(page > 1 || hasMore) && (
          <div className="scheduled-pagination">
            <button
              type="button"
              className="call-action-studio"
              disabled={page <= 1 || loadingCalls}
              onClick={() => void loadScheduledCalls({ targetPage: page - 1, targetStatus: statusFilter })}
            >
              PREV
            </button>
            <span>PAGE {page}</span>
            <button
              type="button"
              className="call-action-studio"
              disabled={!hasMore || loadingCalls}
              onClick={() => void loadScheduledCalls({ targetPage: page + 1, targetStatus: statusFilter })}
            >
              NEXT
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
