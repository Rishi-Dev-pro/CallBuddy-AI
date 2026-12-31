import { Volume2, VolumeX } from "lucide-react";
import {
  DEFAULT_RINGTONE_PREFERENCES,
  loadRingtonePreferences,
} from "../services/ringtonePreferences.js";

export function RingtonePreferencesSection({
  userId,
  ringtoneState = null,
  onUpdatePreferences,
  onStartPreview,
  onStopPreview,
  onUnlockAudio,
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

  return (
    <section
      className="ai-preferences-section ringtone-preferences-section"
      aria-label="Incoming call ringtone settings"
    >
      <div className="ai-preferences-header">
        <span>INCOMING CALL AUDIO</span>
        <strong>RINGTONE &amp; ALERT SETTINGS</strong>
      </div>

      <p className="ai-preferences-explain">
        Play synthesized incoming-call ringtones for human and AI calls. Saved per
        CallBuddy account on this device.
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
    </section>
  );
}
