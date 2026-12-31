import { Bell, BellOff, Volume2, VolumeX } from "lucide-react";
import {
  DEFAULT_RINGTONE_PREFERENCES,
  loadRingtonePreferences,
} from "../services/ringtonePreferences.js";

export function RingtonePreferencesSection({
  userId,
  ringtoneState = null,
  notificationCapabilities = null,
  pushState = null,
  onUpdatePreferences,
  onStartPreview,
  onStopPreview,
  onUnlockAudio,
  onEnableNotifications,
  onDisableNotifications,
}) {
  const prefs =
    ringtoneState?.preferences ||
    loadRingtonePreferences(userId) ||
    DEFAULT_RINGTONE_PREFERENCES;

  const isIncomingActive = ringtoneState?.mode === "incoming";
  const isPreviewHuman =
    ringtoneState?.mode === "preview" &&
    ringtoneState?.isPlaying &&
    ringtoneState?.activeCallerType !== "ai";
  const isPreviewAi =
    ringtoneState?.mode === "preview" &&
    ringtoneState?.isPlaying &&
    ringtoneState?.activeCallerType === "ai";
  const volumePercent = Math.round((Number(prefs.volume ?? 0.7) || 0) * 100);

  const perm = notificationCapabilities?.permission || "unsupported";
  const pushSupported = Boolean(pushState?.pushSupported && notificationCapabilities?.notificationSupported);

  return (
    <section
      className="ai-preferences-section ringtone-preferences-section"
      aria-label="Incoming call ringtone and background notification settings"
    >
      <div className="ai-preferences-header">
        <span>INCOMING CALL AUDIO &amp; ALERTS</span>
        <strong>RINGTONE &amp; BACKGROUND ALERTS</strong>
      </div>

      <p className="ai-preferences-explain">
        Play the original &ldquo;CallBuddy — Little Moments&rdquo; music-box ringtone for human
        and AI calls. Saved per CallBuddy account on this device.
      </p>

      <label className="ai-pref-toggle-row">
        <span>INCOMING CALL RINGTONE</span>
        <input
          type="checkbox"
          checked={Boolean(prefs.enabled)}
          onChange={(event) =>
            onUpdatePreferences?.({ enabled: event.target.checked })
          }
        />
      </label>

      <label className="ai-pref-toggle-row">
        <span>DISTINCT AI CALL CHIME</span>
        <input
          type="checkbox"
          checked={Boolean(prefs.aiDistinctCadence)}
          disabled={!prefs.enabled}
          onChange={(event) =>
            onUpdatePreferences?.({ aiDistinctCadence: event.target.checked })
          }
        />
      </label>

      <label className="ai-pref-field ringtone-volume-field">
        <span>RINGTONE VOLUME · {volumePercent}%</span>
        <input
          type="range"
          min="0"
          max="100"
          step="5"
          value={volumePercent}
          onChange={(event) => {
            const nextVolume = Number(event.target.value) / 100;
            onUpdatePreferences?.({ volume: nextVolume });
          }}
        />
      </label>

      <div className="ringtone-preview-actions">
        <button
          type="button"
          className="ringtone-preview-btn"
          disabled={isIncomingActive}
          onClick={() =>
            isPreviewHuman
              ? onStopPreview?.()
              : onStartPreview?.({ callerType: "human" })
          }
        >
          <Volume2 size={14} />
          {isPreviewHuman ? "STOP TEST" : "TEST RINGTONE"}
        </button>

        <button
          type="button"
          className="ringtone-preview-btn"
          disabled={isIncomingActive || !prefs.aiDistinctCadence}
          onClick={() =>
            isPreviewAi
              ? onStopPreview?.()
              : onStartPreview?.({ callerType: "ai" })
          }
        >
          <Volume2 size={14} />
          {isPreviewAi ? "STOP TEST" : "TEST AI CHIME"}
        </button>
      </div>

      {ringtoneState?.autoplayBlocked && (
        <div className="ringtone-settings-blocked" role="status">
          <VolumeX size={14} />
          <span>Browser muted ringtone audio until you interact with the page.</span>
          {typeof onUnlockAudio === "function" && (
            <button
              type="button"
              className="ringtone-enable-audio-btn"
              onClick={onUnlockAudio}
            >
              ENABLE AUDIO
            </button>
          )}
        </div>
      )}

      <div className="ringtone-notification-card">
        <div className="ringtone-notification-row">
          <span>BACKGROUND CALL NOTIFICATIONS</span>
          <code className="ringtone-perm-badge">
            {perm === "granted"
              ? pushState?.subscribed
                ? "PUSH ACTIVE"
                : "BROWSER GRANTED"
              : perm === "denied"
              ? "BLOCKED"
              : perm === "unsupported"
              ? "UNSUPPORTED"
              : "NOT ENABLED"}
          </code>
        </div>

        <p className="ai-preferences-explain">
          Receive OS notifications when CallBuddy is in a background tab. Live mic and audio stay in
          the active CallBuddy window.
        </p>

        {perm !== "unsupported" && (
          <div className="ringtone-preview-actions">
            {perm !== "granted" || (pushSupported && !pushState?.subscribed) ? (
              <button
                type="button"
                className="ringtone-enable-audio-btn"
                disabled={Boolean(pushState?.busy) || perm === "denied"}
                onClick={onEnableNotifications}
              >
                <Bell size={14} />
                {perm === "denied"
                  ? "ALLOW IN BROWSER SETTINGS"
                  : pushState?.busy
                  ? "ENABLING..."
                  : "ENABLE BACKGROUND ALERTS"}
              </button>
            ) : (
              pushSupported && (
                <button
                  type="button"
                  className="ringtone-preview-btn"
                  disabled={Boolean(pushState?.busy)}
                  onClick={onDisableNotifications}
                >
                  <BellOff size={14} />
                  {pushState?.busy ? "UPDATING..." : "DISABLE PUSH ALERTS"}
                </button>
              )
            )}
          </div>
        )}

        {pushState?.error && (
          <p className="ai-preferences-explain" role="status">
            {pushState.error}
          </p>
        )}
      </div>
    </section>
  );
}
