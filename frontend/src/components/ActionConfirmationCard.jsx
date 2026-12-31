import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, Clock, Loader2, ShieldAlert, XCircle } from "lucide-react";
import { formatActionCountdown, getActionStatusMeta } from "../services/actionsApi.js";

function ActionConfirmationCard({
  action,
  isSubmitting = false,
  submittingMode = "",
  actionError = "",
  onConfirm,
  onCancel,
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const initialMeta = getActionStatusMeta(action, nowMs);

  useEffect(() => {
    if (!initialMeta.isPending) return undefined;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [initialMeta.isPending, action?.expiresAt]);

  if (!action) return null;

  const statusMeta = getActionStatusMeta(action, nowMs);
  const countdownText = statusMeta.isPending ? formatActionCountdown(action.expiresAt, nowMs) : "";
  const showControls = statusMeta.isPending && !isSubmitting;
  const riskLabel =
    action.riskLevel === "high"
      ? "HIGH RISK · CONFIRM REQUIRED"
      : action.riskLevel === "medium"
        ? "MEDIUM RISK · CONFIRM REQUIRED"
        : "LOW RISK";

  return (
    <section
      className={`action-card tone-${statusMeta.tone}`}
      aria-label={`Action confirmation for ${action.actionTitle}`}
      data-action-id={action.actionId}
      data-action-state={statusMeta.state}
    >
      <div className="action-card-top">
        <div className="action-card-badges">
          <span className="action-kind-pill">
            <ShieldAlert size={12} />
            ACTION REQUEST
          </span>
          <span className={`action-risk-pill risk-${action.riskLevel || "medium"}`}>
            {riskLabel}
          </span>
        </div>

        <span className={`action-state-pill tone-${statusMeta.tone}`} role="status">
          {statusMeta.isExecuting && <Loader2 size={12} className="action-spin" />}
          {statusMeta.state === "succeeded" && <CheckCircle2 size={12} />}
          {(statusMeta.state === "failed" ||
            statusMeta.state === "timed_out" ||
            statusMeta.state === "rejected" ||
            statusMeta.state === "cancelled") && <XCircle size={12} />}
          {statusMeta.state === "expired" && <Clock size={12} />}
          {statusMeta.label}
        </span>
      </div>

      <div className="action-card-head">
        <h4>{action.actionTitle}</h4>
        <p>{action.description}</p>
        {action.targetSummary && (
          <div className="action-target-summary">
            <span>TARGET</span>
            <strong>{action.targetSummary}</strong>
          </div>
        )}
      </div>

      {Array.isArray(action.parametersPreview) && action.parametersPreview.length > 0 && (
        <dl className="action-params-grid">
          {action.parametersPreview.map((param, idx) => (
            <div className="action-param-row" key={`${param.label}_${idx}`}>
              <dt>{param.label}</dt>
              <dd>{param.value}</dd>
            </div>
          ))}
        </dl>
      )}

      {Array.isArray(action.consequences) && action.consequences.length > 0 && (
        <ul className="action-consequences">
          {action.consequences.map((line, idx) => (
            <li key={`${idx}_${line.slice(0, 12)}`}>
              <AlertTriangle size={12} />
              <span>{line}</span>
            </li>
          ))}
        </ul>
      )}

      {statusMeta.isPending && (
        <div className="action-card-controls">
          <div className="action-countdown">
            <Clock size={12} />
            <span>{countdownText || "Limited confirmation window"}</span>
          </div>

          <div className="action-control-buttons">
            <button
              type="button"
              className="action-btn-cancel"
              disabled={!showControls}
              onClick={() => onCancel?.(action.actionId)}
            >
              {isSubmitting && submittingMode === "cancel" ? "Cancelling..." : "Cancel"}
            </button>
            <button
              type="button"
              className="action-btn-confirm"
              disabled={!showControls}
              onClick={() => onConfirm?.(action.actionId)}
            >
              {isSubmitting && submittingMode !== "cancel" ? "Executing..." : "Confirm Action"}
            </button>
          </div>
        </div>
      )}

      {!statusMeta.isPending && statusMeta.isExecuting && (
        <div className="action-outcome-banner tone-executing" role="status">
          <Loader2 size={13} className="action-spin" />
          <span>Executing verified action on CallBuddy backend...</span>
        </div>
      )}

      {statusMeta.state === "succeeded" && (
        <div className="action-outcome-banner tone-succeeded" role="status">
          <CheckCircle2 size={14} />
          <span>{action.resultSummary || `${action.actionTitle} completed.`}</span>
        </div>
      )}

      {statusMeta.state === "cancelled" && (
        <div className="action-outcome-banner tone-muted" role="status">
          <XCircle size={14} />
          <span>{action.failureMessage || "Action cancelled. Nothing was changed."}</span>
        </div>
      )}

      {statusMeta.state === "expired" && (
        <div className="action-outcome-banner tone-warn" role="status">
          <Clock size={14} />
          <span>
            Confirmation expired without execution. Ask CallBuddy AI again if you still want to run this action.
          </span>
        </div>
      )}

      {(statusMeta.state === "failed" ||
        statusMeta.state === "timed_out" ||
        statusMeta.state === "rejected") && (
        <div className="action-outcome-banner tone-failed" role="alert">
          <XCircle size={14} />
          <span>{action.failureMessage || "Action did not complete."}</span>
        </div>
      )}

      {actionError && !statusMeta.isTerminal && (
        <p className="action-inline-error" role="alert">
          {actionError}
        </p>
      )}
    </section>
  );
}

export default ActionConfirmationCard;
