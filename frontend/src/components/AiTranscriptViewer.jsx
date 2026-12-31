import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Clock3,
  FileText,
  Lock,
  RefreshCw,
  ShieldAlert,
  Trash2,
  UserRound,
} from "lucide-react";
import {
  filterDeliveredTranscriptTurns,
  getTranscriptTurnMeta,
} from "../services/callHistoryApi.js";

function formatDateTime(isoString) {
  if (!isoString) return "";
  const dt = new Date(isoString);
  if (Number.isNaN(dt.getTime())) return "";
  return dt.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatTurnTime(isoString) {
  if (!isoString) return "";
  const dt = new Date(isoString);
  if (Number.isNaN(dt.getTime())) return "";
  return dt.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function AiTranscriptViewer({
  transcriptState,
  onRetry,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
}) {
  const {
    status = "idle",
    viewerRole = null,
    transcript = null,
    error = "",
    confirmDeleteOpen = false,
    deleting = false,
    deleteError = "",
  } = transcriptState || {};

  if (status === "idle") {
    return null;
  }

  if (status === "loading") {
    return (
      <section className="call-transcript-section" aria-label="AI call transcript">
        <div className="call-transcript-header">
          <span>AI CONVERSATION TRANSCRIPT</span>
        </div>
        <p className="call-history-status-note">LOADING AUTHORIZED TRANSCRIPT...</p>
      </section>
    );
  }

  if (status === "deleted") {
    return (
      <section className="call-transcript-section" aria-label="AI call transcript">
        <div className="call-transcript-header">
          <span>AI CONVERSATION TRANSCRIPT</span>
        </div>
        <div className="call-transcript-empty" role="status">
          <CheckCircle2 size={20} />
          <p>PERSISTED TRANSCRIPT DELETED</p>
          <span>
            This AI call transcript was permanently removed. The call history record itself remains intact.
          </span>
        </div>
      </section>
    );
  }

  if (status === "expired") {
    return (
      <section className="call-transcript-section" aria-label="AI call transcript">
        <div className="call-transcript-header">
          <span>AI CONVERSATION TRANSCRIPT</span>
        </div>
        <div className="call-transcript-empty" role="status">
          <Clock3 size={20} />
          <p>TRANSCRIPT EXPIRED</p>
          <span>
            This transcript passed its retention expiration window and is no longer available.
          </span>
        </div>
      </section>
    );
  }

  if (status === "unavailable") {
    return (
      <section className="call-transcript-section" aria-label="AI call transcript">
        <div className="call-transcript-header">
          <span>AI CONVERSATION TRANSCRIPT</span>
        </div>
        <div className="call-transcript-empty">
          <Lock size={20} />
          <p>NO TRANSCRIPT AVAILABLE</p>
          <span>
            {viewerRole === "sponsor"
              ? "No transcript is accessible for this call. Recording or sender-sharing may be disabled, expired, or deleted."
              : "No transcript was saved for this call, or it has expired or been deleted."}
          </span>
        </div>
      </section>
    );
  }

  if (status === "error") {
    return (
      <section className="call-transcript-section" aria-label="AI call transcript">
        <div className="call-transcript-header">
          <span>AI CONVERSATION TRANSCRIPT</span>
          {onRetry && (
            <button type="button" className="call-history-mini-btn" onClick={onRetry}>
              <RefreshCw size={12} />
              RETRY
            </button>
          )}
        </div>
        <div className="direct-call-feedback is-error" role="alert">
          <span>{error || "Could not load AI call transcript."}</span>
        </div>
      </section>
    );
  }

  const deliveredTurns = filterDeliveredTranscriptTurns(transcript?.turns);
  const canDelete = viewerRole === "recipient";

  return (
    <section className="call-transcript-section" aria-label="AI call transcript">
      <div className="call-transcript-header">
        <div>
          <span>AI CONVERSATION TRANSCRIPT</span>
          <small>
            {transcript?.persistenceState === "complete"
              ? "COMPLETE RECORD"
              : transcript?.persistenceState === "active"
                ? "CAPTURE IN PROGRESS"
                : "PARTIAL CAPTURE"}
            {transcript?.expiresAt ? ` · EXPIRES ${formatDateTime(transcript.expiresAt)}` : ""}
          </small>
        </div>

        {canDelete && !confirmDeleteOpen && (
          <button
            type="button"
            className="call-action-reject"
            onClick={onRequestDelete}
            disabled={deleting}
          >
            <Trash2 size={13} />
            DELETE TRANSCRIPT
          </button>
        )}
      </div>

      {transcript?.capturePolicy && (
        <div className="call-transcript-policy-strip">
          <span>
            CONSENT SNAPSHOT:{" "}
            <b>{transcript.capturePolicy.recipientOptedIn ? "RECORDING ENABLED" : "DISABLED"}</b>
          </span>
          <span>
            SENDER ACCESS:{" "}
            <b>{transcript.capturePolicy.shareWithSender ? "SHARED WITH SENDER" : "RECIPIENT ONLY"}</b>
          </span>
        </div>
      )}

      {transcript?.persistenceState === "partial" && (
        <div className="call-transcript-banner is-warn" role="status">
          <AlertTriangle size={14} />
          <span>
            Partial transcript: the call ended or persistence was interrupted before all audio turns finished finalizing.
          </span>
        </div>
      )}

      {transcript?.truncated && (
        <div className="call-transcript-banner is-warn" role="status">
          <ShieldAlert size={14} />
          <span>
            Truncated record: this conversation exceeded persistence capacity limits, so later or overflow turns were capped.
          </span>
        </div>
      )}

      {deleteError && (
        <div className="direct-call-feedback is-error" role="alert">
          <span>{deleteError}</span>
        </div>
      )}

      {canDelete && confirmDeleteOpen && (
        <div className="call-transcript-delete-confirm" role="alertdialog" aria-label="Confirm transcript deletion">
          <p>
            Permanently delete this persisted AI call transcript? This removes the saved conversation
            lines immediately while keeping the call history entry intact.
          </p>
          <div className="call-transcript-delete-actions">
            <button
              type="button"
              className="call-action-reject"
              onClick={onConfirmDelete}
              disabled={deleting}
            >
              {deleting ? "DELETING..." : "CONFIRM PERMANENT DELETE"}
            </button>
            <button
              type="button"
              className="call-action-studio"
              onClick={onCancelDelete}
              disabled={deleting}
            >
              KEEP TRANSCRIPT
            </button>
          </div>
        </div>
      )}

      {deliveredTurns.length === 0 ? (
        <div className="call-transcript-empty">
          <FileText size={20} />
          <p>NO DELIVERED CONVERSATION LINES</p>
          <span>No spoken user or delivered AI turns were recorded for this call.</span>
        </div>
      ) : (
        <div className="call-transcript-turns">
          {deliveredTurns.map((turn, idx) => {
            const isAi = turn.speaker === "ai";
            const meta = getTranscriptTurnMeta(turn);
            return (
              <article
                key={turn.turnId || `${turn.seq || idx}_${idx}`}
                className={`voice-transcript-line ${isAi ? "assistant" : "host"}`}
              >
                <div className="voice-transcript-line-meta">
                  <span className="call-transcript-speaker">
                    {isAi ? <Bot size={12} /> : <UserRound size={12} />}
                    {isAi ? "CALLBUDDY AI" : viewerRole === "sponsor" ? "RECIPIENT" : "YOU"}
                  </span>
                  <div className="call-transcript-turn-right">
                    <span className={`call-turn-delivery-badge tone-${meta.tone}`}>
                      {meta.label}
                      {meta.frameProgress ? ` (${meta.frameProgress})` : ""}
                    </span>
                    {turn.timestamp && <time>{formatTurnTime(turn.timestamp)}</time>}
                  </div>
                </div>
                <p>{turn.content}</p>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
