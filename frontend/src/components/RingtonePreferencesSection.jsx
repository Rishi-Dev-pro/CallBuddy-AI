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
  onSendTestPush,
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
  const backendOutdated = Boolean(pushState?.backendOutdated);
  const vapidConfigured = pushState?.vapidConfigured;

  let badgeLabel = "NOT ENABLED";
  if (perm === "unsupported") {
    badgeLabel = "UNSUPPORTED";
  } else if (perm === "denied") {
    badgeLabel = "BLOCKED";
  } else if (backendOutdated) {
    badgeLabel = "SERVER UPDATE REQUIRED";
  } else if (vapidConfigured === false) {
    badgeLabel = "VAPID NOT CONFIGURED";
  } else if (perm === "granted") {
    badgeLabel = pushState?.subscribed ? "PUSH ACTIVE" : "BROWSER GRANTED";
  }

  let statusDescription =
    "Receive OS notifications when CallBuddy is in a background tab. Live mic and audio stay in the active CallBuddy window.";
  if (perm === "unsupported") {
    statusDescription =
      "This browser does not expose background Web Push notifications. In-app banners and ringtones will still work when the tab is open.";
  } else if (perm === "denied") {
    statusDescription =
      "Notification permission is blocked in browser settings. Allow notifications for this site to receive background call alerts.";
  } else if (backendOutdated) {
    statusDescription =
      "The connected backend server does not expose the Web Push endpoints yet. Update the backend server to enable background push alerts.";
  } else if (vapidConfigured === false) {
    statusDescription =
      "The backend server has not configured VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY yet. In-app alerts work, but background OS push is inactive.";
  } else if (perm === "granted" && pushState?.subscribed) {
    statusDescription =
      "Background Web Push is active on this device. You can verify delivery at any time with a test alert.";
  }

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
          <code className="ringtone-perm-badge">{badgeLabel}</code>
        </div>

        <p className="ai-preferences-explain">{statusDescription}</p>

        {perm !== "unsupported" && (
          <div className="ringtone-preview-actions">
            {perm !== "granted" || (pushSupported && !pushState?.subscribed) ? (
              <button
                type="button"
                className="ringtone-enable-audio-btn"
                disabled={
                  Boolean(pushState?.busy) ||
                  perm === "denied" ||
                  backendOutdated ||
                  vapidConfigured === false
                }
                onClick={onEnableNotifications}
              >
                <Bell size={14} />
                {perm === "denied"
                  ? "ALLOW IN BROWSER SETTINGS"
                  : backendOutdated
                  ? "BACKEND UPDATE REQUIRED"
                  : vapidConfigured === false
                  ? "SERVER VAPID REQUIRED"
                  : pushState?.busy
                  ? "ENABLING..."
                  : "ENABLE BACKGROUND ALERTS"}
              </button>
            ) : (
              pushSupported && (
                <>
                  {typeof onSendTestPush === "function" && (
                    <button
                      type="button"
                      className="ringtone-preview-btn"
                      disabled={Boolean(pushState?.busy) || backendOutdated || vapidConfigured === false}
                      onClick={onSendTestPush}
                    >
                      <Bell size={14} />
                      {pushState?.busy ? "SENDING..." : "SEND TEST PUSH"}
                    </button>
                  )}
                  <button
                    type="button"
                    className="ringtone-preview-btn"
                    disabled={Boolean(pushState?.busy)}
                    onClick={onDisableNotifications}
                  >
                    <BellOff size={14} />
                    {pushState?.busy ? "UPDATING..." : "DISABLE PUSH ALERTS"}
                  </button>
                </>
              )
            )}
          </div>
        )}

        {pushState?.testStatus && (
          <p className="ai-pref-notice" role="status">
            {pushState.testStatus}
          </p>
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
