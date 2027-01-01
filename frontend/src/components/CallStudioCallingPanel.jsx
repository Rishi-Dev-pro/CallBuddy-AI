import {
  AlertCircle,
  Bell,
  Bot,
  Check,
  Mic,
  MicOff,
  Phone,
  PhoneCall,
  PhoneIncoming,
  PhoneOff,
  Search,
  UserRound,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import {
  CALL_STATES,
  formatCallDuration,
  getAvailabilityStatus,
} from "../services/callStudioController";
import { getAiStateLabel } from "../services/callStudioHelpers";

function getDisplayIdentity(participant, activeCall) {
  if (activeCall?.callerType === "ai" || participant?.type === "ai") {
    const sponsorTag =
      activeCall?.onBehalfOf?.displayTag || participant?.onBehalfOf?.displayTag || null;
    return {
      isAi: true,
      name: activeCall?.aiAgent?.displayName || participant?.name || "CallBuddy AI",
      tag: participant?.displayTag || "@callbuddy",
      sponsorTag,
    };
  }
  if (!participant) {
    return { isAi: false, name: "CallBuddy User", tag: "@unknown", sponsorTag: null };
  }
  const tag = participant.displayTag || (participant.tag ? `@${participant.tag}` : "@callbuddy");
  const name = participant.name || tag;
  return { isAi: false, name, tag, sponsorTag: null };
}

function getAvailabilityMeta(status) {
  if (status === "online") {
    return { label: "ONLINE", className: "is-online" };
  }
  if (status === "away") {
    return { label: "AWAY", className: "is-away" };
  }
  if (status === "in_call") {
    return { label: "IN CALL", className: "is-in-call" };
  }
  if (status === "reconnecting") {
    return { label: "RECONNECTING", className: "is-reconnecting" };
  }
  if (status === "offline") {
    return { label: "OFFLINE", className: "is-offline" };
  }
  return { label: "UNKNOWN", className: "is-unknown" };
}

export function GlobalCallBanner({
  callStateData,
  onAcceptIncoming,
  onRejectIncoming,
  onCancelOutgoing,
  onToggleMute,
  onHangup,
  onDismissError,
  onOpenCallStudio,
  onUnlockAudio,
}) {
  const {
    callState,
    activeCall,
    remoteParticipant,
    connectionStatus,
    durationSeconds,
    isMuted,
    callError,
    aiCallState,
    ringtoneState,
  } = callStateData || {};

  const showBanner =
    callState === CALL_STATES.INCOMING ||
    callState === CALL_STATES.OUTGOING ||
    callState === CALL_STATES.CONNECTING ||
    callState === CALL_STATES.CONNECTED ||
    callState === CALL_STATES.ENDING ||
    Boolean(callError);

  if (!showBanner) return null;

  const peer = getDisplayIdentity(remoteParticipant, activeCall);
  const aiLabel = peer.isAi ? getAiStateLabel(aiCallState) : "";

  return (
    <div
      className={`global-call-banner state-${callState} ${peer.isAi ? "is-ai-call" : ""}`}
      role="region"
      aria-label="Active call controls"
    >
      <div className="global-call-banner-info">
        <div className="global-call-banner-badge">
          {peer.isAi ? (
            <Bot size={15} />
          ) : callState === CALL_STATES.INCOMING ? (
            <PhoneIncoming size={15} />
          ) : callError ? (
            <AlertCircle size={15} />
          ) : (
            <PhoneCall size={15} />
          )}
        </div>

        <div>
          <span className="global-call-banner-kicker">
            {callState === CALL_STATES.INCOMING &&
              (peer.isAi ? "INCOMING CALLBUDDY AI CALL" : "INCOMING 1-TO-1 AUDIO CALL")}
            {callState === CALL_STATES.OUTGOING && "OUTGOING CALL · RINGING"}
            {callState === CALL_STATES.CONNECTING &&
              (connectionStatus === "reconnecting" ? "AUDIO RECONNECTING..." : "CONNECTING AUDIO...")}
            {callState === CALL_STATES.CONNECTED &&
              (connectionStatus === "reconnecting"
                ? "AUDIO RECONNECTING..."
                : `CONNECTED · ${formatCallDuration(durationSeconds)}${aiLabel ? ` · ${aiLabel}` : ""}`)}
            {callState === CALL_STATES.ENDING && "ENDING CALL..."}
            {callState !== CALL_STATES.INCOMING &&
              callState !== CALL_STATES.OUTGOING &&
              callState !== CALL_STATES.CONNECTING &&
              callState !== CALL_STATES.CONNECTED &&
              callState !== CALL_STATES.ENDING &&
              "CALL STATUS"}
          </span>

          <strong>
            {callError
              ? callError
              : peer.isAi && peer.sponsorTag
              ? `${peer.name} (on behalf of ${peer.sponsorTag})`
              : `${peer.name} (${peer.tag})`}
          </strong>

          {callState === CALL_STATES.INCOMING && ringtoneState?.suppressedByOtherTab && (
            <span className="ringtone-tab-note">Ringing in another CallBuddy tab</span>
          )}
        </div>
      </div>

      <div className="global-call-banner-actions">
        {callState === CALL_STATES.INCOMING &&
          ringtoneState?.autoplayBlocked &&
          typeof onUnlockAudio === "function" && (
            <button
              type="button"
              className="ringtone-enable-audio-btn"
              onClick={onUnlockAudio}
              aria-label="Enable ringtone audio alert"
            >
              <Volume2 size={14} />
              ENABLE AUDIO
            </button>
          )}
        {callState === CALL_STATES.INCOMING && (
          <>
            <button
              type="button"
              className="call-action-accept"
              onClick={onAcceptIncoming}
              aria-label={`Accept incoming call from ${peer.name}`}
            >
              <Check size={14} />
              ACCEPT
            </button>
            <button
              type="button"
              className="call-action-reject"
              onClick={() => onRejectIncoming("declined")}
              aria-label={`Reject incoming call from ${peer.name}`}
            >
              <PhoneOff size={14} />
              REJECT
            </button>
          </>
        )}

        {callState === CALL_STATES.OUTGOING && (
          <button
            type="button"
            className="call-action-reject"
            onClick={onCancelOutgoing}
            aria-label={`Cancel call to ${peer.name}`}
          >
            <PhoneOff size={14} />
            CANCEL
          </button>
        )}

        {(callState === CALL_STATES.CONNECTING || callState === CALL_STATES.CONNECTED) && (
          <>
            <button
              type="button"
              className={`call-action-mute ${isMuted ? "is-muted" : ""}`}
              onClick={onToggleMute}
              aria-pressed={isMuted}
              aria-label={isMuted ? "Unmute microphone" : "Mute microphone"}
            >
              {isMuted ? <MicOff size={14} /> : <Mic size={14} />}
              {isMuted ? "UNMUTE" : "MUTE"}
            </button>
            <button
              type="button"
              className="call-action-reject"
              onClick={() => onHangup("hangup")}
              aria-label="Hang up call"
            >
              <PhoneOff size={14} />
              HANG UP
            </button>
          </>
        )}

        {onOpenCallStudio && (
          <button
            type="button"
            className="call-action-studio"
            onClick={onOpenCallStudio}
          >
            CALL STUDIO
          </button>
        )}

        {callError && (callState === CALL_STATES.ERROR || callState === CALL_STATES.IDLE) && (
          <button
            type="button"
            className="call-action-dismiss"
            onClick={onDismissError}
            aria-label="Dismiss call error"
          >
            <X size={14} />
          </button>
        )}
      </div>
    </div>
  );
}

export function CallStudioCallingPanel({
  callStateData,
  currentUser,
  onSearchChange,
  onInitiateCall,
  onCancelOutgoing,
  onAcceptIncoming,
  onRejectIncoming,
  onToggleMute,
  onHangup,
  onDismissError,
  onUnlockAudio,
  notificationCapabilities = null,
  pushState = null,
  onEnableNotifications = null,
  audioOutputs = [],
  selectedAudioOutputId = "",
  onSelectAudioOutput = null,
}) {
  const {
    callState,
    activeCall,
    socketConnected,
    searchQuery,
    searchStatus,
    searchResults,
    searchError,
    searchHint,
    presenceByUserId,
    remoteParticipant,
    connectionStatus,
    durationSeconds,
    isMuted,
    callError,
    notice,
    aiCallState,
    ringtoneState,
  } = callStateData;

  const isBusy =
    callState === CALL_STATES.OUTGOING ||
    callState === CALL_STATES.INCOMING ||
    callState === CALL_STATES.CONNECTING ||
    callState === CALL_STATES.CONNECTED ||
    callState === CALL_STATES.ENDING;

  const peer = getDisplayIdentity(remoteParticipant, activeCall);
  const aiLabel = peer.isAi ? getAiStateLabel(aiCallState) : "";

  return (
    <section className="direct-call-card" aria-label="One-to-one CallBuddy audio calling">
      <div className="direct-call-heading">
        <div>
          <span>DIRECT AUDIO CALLING</span>
          <strong>CALL BY @TAG</strong>
        </div>

        <div className="direct-call-meta-badges">
          {currentUser?.displayTag && (
            <span className="self-tag-pill" title="Your CallBuddy tag">
              YOU: {currentUser.displayTag}
            </span>
          )}
          <span className={`socket-pill ${socketConnected ? "is-online" : "is-offline"}`}>
            {socketConnected ? "SIGNAL READY" : "SIGNAL CONNECTING"}
          </span>
          {notificationCapabilities?.notificationSupported &&
            (notificationCapabilities.permission === "default" ||
              (notificationCapabilities.permission === "granted" &&
                pushState?.pushSupported &&
                pushState?.vapidConfigured !== false &&
                !pushState?.subscribed)) &&
            typeof onEnableNotifications === "function" && (
              <button
                type="button"
                className="ringtone-enable-audio-btn"
                disabled={Boolean(pushState?.busy)}
                onClick={onEnableNotifications}
              >
                <Bell size={12} />
                {pushState?.busy ? "ENABLING..." : "ENABLE BACKGROUND ALERTS"}
              </button>
            )}
        </div>
      </div>

      <p className="direct-call-subtitle">
        Search authenticated CallBuddy users by unique <code>@tag</code> to place an encrypted
        WebRTC audio call. Live presence reflects real-time connections seen during this session.
      </p>

      {(callError || notice) && (
        <div
          className={`direct-call-feedback ${callError ? "is-error" : "is-notice"}`}
          role={callError ? "alert" : "status"}
        >
          <span>{callError || notice}</span>
          <button
            type="button"
            onClick={onDismissError}
            aria-label="Dismiss status message"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {callState === CALL_STATES.INCOMING && (
        <div
          className={`call-stage-card is-incoming ${peer.isAi ? "is-ai-call" : ""}`}
          role="status"
          aria-live="polite"
        >
          <div className="call-stage-identity">
            <span className="call-stage-label">
              {peer.isAi ? <Bot size={14} /> : <PhoneIncoming size={14} />}
              {peer.isAi ? "INCOMING AI AGENT CALL" : "INCOMING AUDIO CALL"}
            </span>
            <strong>{peer.name}</strong>
            <div className="call-stage-subrow">
              <code>{peer.tag}</code>
              {peer.isAi && peer.sponsorTag && (
                <span className="ai-call-pill">ON BEHALF OF {peer.sponsorTag}</span>
              )}
              {ringtoneState?.suppressedByOtherTab && (
                <span className="ringtone-tab-note">Ringing in another tab</span>
              )}
              {ringtoneState?.autoplayBlocked && (
                <span className="ringtone-audio-blocked-chip">
                  <VolumeX size={12} />
                  RINGTONE MUTED BY BROWSER
                </span>
              )}
            </div>
          </div>

          <div className="call-stage-actions">
            {ringtoneState?.autoplayBlocked && typeof onUnlockAudio === "function" && (
              <button
                type="button"
                className="ringtone-enable-audio-btn"
                onClick={onUnlockAudio}
                aria-label="Enable ringtone audio alert"
              >
                <Volume2 size={14} />
                ENABLE AUDIO ALERT
              </button>
            )}
            <button
              type="button"
              className="call-btn-accept"
              onClick={onAcceptIncoming}
              aria-label={`Accept call from ${peer.name}`}
            >
              <Check size={15} />
              ACCEPT
            </button>
            <button
              type="button"
              className="call-btn-reject"
              onClick={() => onRejectIncoming("declined")}
              aria-label={`Reject call from ${peer.name}`}
            >
              <PhoneOff size={15} />
              REJECT
            </button>
          </div>
        </div>
      )}

      {callState === CALL_STATES.OUTGOING && (
        <div className="call-stage-card is-outgoing" role="status" aria-live="polite">
          <div className="call-stage-identity">
            <span className="call-stage-label">
              <PhoneCall size={14} />
              RINGING RECIPIENT...
            </span>
            <strong>{peer.name}</strong>
            <code>{peer.tag}</code>
          </div>

          <div className="call-stage-actions">
            <button
              type="button"
              className="call-btn-reject"
              onClick={onCancelOutgoing}
              aria-label={`Cancel call to ${peer.name}`}
            >
              <PhoneOff size={15} />
              CANCEL CALL
            </button>
          </div>
        </div>
      )}

      {(callState === CALL_STATES.CONNECTING ||
        callState === CALL_STATES.CONNECTED ||
        callState === CALL_STATES.ENDING) && (
        <div
          className={`call-stage-card is-active ${peer.isAi ? "is-ai-call" : ""}`}
          role="status"
          aria-live="polite"
        >
          <div className="call-stage-identity">
            <span className="call-stage-label">
              {peer.isAi ? <Bot size={14} /> : <Phone size={14} />}
              {callState === CALL_STATES.ENDING
                ? "ENDING CALL..."
                : callState === CALL_STATES.CONNECTED
                ? connectionStatus === "reconnecting"
                  ? "RECONNECTING AUDIO..."
                  : peer.isAi
                  ? "CALLBUDDY AI CONNECTED"
                  : "AUDIO CONNECTED"
                : "ESTABLISHING WEBRTC AUDIO..."}
            </span>
            <strong>{peer.name}</strong>
            <div className="call-stage-subrow">
              <code>{peer.tag}</code>
              {peer.isAi && peer.sponsorTag && (
                <span className="ai-call-pill">SPONSOR {peer.sponsorTag}</span>
              )}
              {aiLabel && <span className="ai-call-pill is-live">{aiLabel}</span>}
              {callState === CALL_STATES.CONNECTED && (
                <span className="call-duration-readout" aria-label="Call duration">
                  {formatCallDuration(durationSeconds)}
                </span>
              )}
              <span className={`call-mic-badge ${isMuted ? "is-muted" : ""}`}>
                {isMuted ? "MIC MUTED" : "MIC LIVE"}
              </span>
            </div>
          </div>

          <div className="call-stage-actions">
            {Array.isArray(audioOutputs) &&
              audioOutputs.length > 1 &&
              typeof onSelectAudioOutput === "function" && (
                <label className="call-output-select-wrap">
                  <Volume2 size={13} aria-hidden="true" />
                  <select
                    aria-label="Audio output speaker"
                    value={selectedAudioOutputId}
                    onChange={(event) => onSelectAudioOutput(event.target.value)}
                  >
                    {audioOutputs.map((dev, index) => (
                      <option key={dev.deviceId || index} value={dev.deviceId}>
                        {dev.label || `Speaker ${index + 1}`}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            <button
              type="button"
              className={`call-btn-mute ${isMuted ? "is-muted" : ""}`}
              onClick={onToggleMute}
              disabled={callState === CALL_STATES.ENDING}
              aria-pressed={isMuted}
              aria-label={isMuted ? "Unmute microphone" : "Mute microphone"}
            >
              {isMuted ? <MicOff size={15} /> : <Mic size={15} />}
              {isMuted ? "UNMUTE" : "MUTE"}
            </button>
            <button
              type="button"
              className="call-btn-reject"
              onClick={() => onHangup("hangup")}
              disabled={callState === CALL_STATES.ENDING}
              aria-label="Hang up call"
            >
              <PhoneOff size={15} />
              HANG UP
            </button>
          </div>
        </div>
      )}

      <div className="tag-search-box">
        <label htmlFor="callbuddy-tag-search">
          <span>FIND USER BY @TAG</span>
        </label>

        <div className="tag-search-input-wrap">
          <Search size={15} />
          <input
            id="callbuddy-tag-search"
            type="search"
            value={searchQuery}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder="Type @alex or alex..."
            autoComplete="off"
            maxLength={32}
            aria-label="Search users by CallBuddy tag"
          />
          {searchQuery && (
            <button
              type="button"
              className="tag-search-clear"
              onClick={() => onSearchChange("")}
              aria-label="Clear user search"
            >
              <X size={14} />
            </button>
          )}
        </div>

        {searchHint && <p className="tag-search-hint">{searchHint}</p>}
        {searchError && (
          <p className="tag-search-error" role="alert">
            {searchError}
          </p>
        )}
      </div>

      <div className="tag-search-results" aria-label="Search results">
        {searchStatus === "searching" && (
          <p className="tag-search-state">SEARCHING DIRECTORY...</p>
        )}

        {searchStatus === "success" && searchResults.length === 0 && (
          <p className="tag-search-state">
            NO MATCHING CALLBUDDY USERS FOR &ldquo;{searchQuery.trim()}&rdquo;
          </p>
        )}

        {searchResults.map((user) => {
          const identity = getDisplayIdentity(user);
          const availability = getAvailabilityStatus(presenceByUserId, user.id);
          const availabilityMeta = getAvailabilityMeta(availability);
          const callDisabled = isBusy || !socketConnected;

          return (
            <div className="tag-result-row" key={user.id}>
              <div className="tag-result-user">
                <div className="tag-result-avatar">
                  <UserRound size={15} />
                </div>

                <div>
                  <strong>{identity.name}</strong>
                  <span>{identity.tag}</span>
                </div>
              </div>

              <div className="tag-result-actions">
                <span
                  className={`availability-badge ${availabilityMeta.className}`}
                  title={
                    availability === "unknown"
                      ? "Live presence has not changed since you connected"
                      : availability === "offline"
                      ? "Currently offline (calls still wake push-enabled devices)"
                      : `Live status: ${availabilityMeta.label}`
                  }
                >
                  {availabilityMeta.label}
                </span>

                <button
                  type="button"
                  className="tag-call-button"
                  disabled={callDisabled}
                  onClick={() => onInitiateCall(user)}
                  aria-label={`Call ${identity.name} (${identity.tag})`}
                >
                  <PhoneCall size={14} />
                  CALL
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
