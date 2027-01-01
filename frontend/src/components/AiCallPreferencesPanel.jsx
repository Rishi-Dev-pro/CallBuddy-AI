import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ShieldCheck, X } from "lucide-react";
import {
  AI_CALL_CATEGORIES,
  AI_PERMISSION_MODES,
  buildPreferencesPatchPayload,
  savedAiConsent,
  detectLocalTimezone,
  getAiCallPreferencesRequest,
  getTimezoneOptions,
  minutesToTimeInput,
  normalizeTagInput,
  updateAiCallPreferencesRequest,
  validateTagFormat,
} from "../services/aiCallsApi.js";

function extractTagsFromProfiles(profiles = []) {
  return (Array.isArray(profiles) ? profiles : [])
    .map((p) => p?.displayTag || (p?.tag ? `@${p.tag}` : ""))
    .filter(Boolean);
}

export function AiCallPreferencesPanel({ token, onPreferencesSynced = null }) {
  const detectedTimezone = useMemo(() => detectLocalTimezone(), []);
  const timezoneOptions = useMemo(() => getTimezoneOptions(), []);

  const [loading, setLoading] = useState(Boolean(token));
  const [hasLoadedFromServer, setHasLoadedFromServer] = useState(false);
  const [loadedToken, setLoadedToken] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const activeTokenRef = useRef(token);
  const onPreferencesSyncedRef = useRef(onPreferencesSynced);
  useEffect(() => {
    onPreferencesSyncedRef.current = onPreferencesSynced;
  }, [onPreferencesSynced]);

  const [aiCallsEnabled, setAiCallsEnabled] = useState(false);
  const [inAppNotificationsEnabled, setInAppNotificationsEnabled] = useState(true);
  const [permissionMode, setPermissionMode] = useState("anyone");
  const [timezone, setTimezone] = useState(detectedTimezone);
  const [maxCallsPerDay, setMaxCallsPerDay] = useState(3);
  const [recordSummary, setRecordSummary] = useState(false);
  const [recordTranscript, setRecordTranscript] = useState(false);
  const [shareTranscriptWithSender, setShareTranscriptWithSender] = useState(false);
  const [savedConsentState, setSavedConsentState] = useState(null);
  const [allowedCategories, setAllowedCategories] = useState(["reminder", "check_in", "custom"]);
  const [quietHoursEnabled, setQuietHoursEnabled] = useState(false);
  const [quietHoursStartTime, setQuietHoursStartTime] = useState("22:00");
  const [quietHoursEndTime, setQuietHoursEndTime] = useState("07:00");

  const [allowedSenderTags, setAllowedSenderTags] = useState([]);
  const [blockedSenderTags, setBlockedSenderTags] = useState([]);
  const [allowTagInput, setAllowTagInput] = useState("");
  const [blockTagInput, setBlockTagInput] = useState("");

  const applyServerPreferences = useCallback((prefs, sourceToken = token) => {
    prefs = { ...prefs, ...savedAiConsent(prefs) };
    setAiCallsEnabled(prefs.aiCallsEnabled);
    setInAppNotificationsEnabled(prefs.inAppNotificationsEnabled !== false);
    setPermissionMode(prefs.permissionMode || "anyone");
    setTimezone(prefs.timezone || "UTC");
    setMaxCallsPerDay(Number.isFinite(prefs.maxCallsPerDay) ? prefs.maxCallsPerDay : 3);
    setRecordSummary(Boolean(prefs.recordSummary));
    const savedRecordTranscript = Boolean(prefs.recordTranscript === true);
    const savedShareTranscript = Boolean(prefs.shareTranscriptWithSender === true);
    setRecordTranscript(savedRecordTranscript);
    setShareTranscriptWithSender(savedShareTranscript);
    setSavedConsentState({
      ...prefs,
      allowedSenderTags: extractTagsFromProfiles(prefs.allowedSenders),
      blockedSenderTags: extractTagsFromProfiles(prefs.blockedSenders),
      recordTranscript: savedRecordTranscript,
      shareTranscriptWithSender: savedShareTranscript,
    });
    setLoadedToken(sourceToken || null);
    setHasLoadedFromServer(true);
    setAllowedCategories(
      Array.isArray(prefs.allowedCategories) ? prefs.allowedCategories : ["reminder", "check_in", "custom"]
    );
    setQuietHoursEnabled(Boolean(prefs.quietHours?.enabled));
    setQuietHoursStartTime(minutesToTimeInput(prefs.quietHours?.startMinute ?? 1320));
    setQuietHoursEndTime(minutesToTimeInput(prefs.quietHours?.endMinute ?? 420));
    setAllowedSenderTags(extractTagsFromProfiles(prefs.allowedSenders));
    setBlockedSenderTags(extractTagsFromProfiles(prefs.blockedSenders));
    onPreferencesSyncedRef.current?.(prefs);
  }, [token]);

  const handleRetryLoad = async () => {
    if (!token) return;
    const requestToken = token;
    setLoading(true);
    setError("");
    try {
      const res = await getAiCallPreferencesRequest({ token: requestToken });
      if (activeTokenRef.current !== requestToken) return;
      applyServerPreferences(res.preferences, requestToken);
      setError("");
    } catch (err) {
      if (activeTokenRef.current !== requestToken) return;
      setHasLoadedFromServer(false);
      setLoadedToken(null);
      setError(err.message || "Could not load AI call privacy settings.");
    } finally {
      if (activeTokenRef.current === requestToken) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    activeTokenRef.current = token;
    if (!token) return undefined;
    const requestToken = token;
    let cancelled = false;

    getAiCallPreferencesRequest({ token: requestToken })
      .then((res) => {
        if (cancelled || activeTokenRef.current !== requestToken) return;
        applyServerPreferences(res.preferences, requestToken);
        setError("");
      })
      .catch((err) => {
        if (cancelled || activeTokenRef.current !== requestToken) return;
        setHasLoadedFromServer(false);
        setLoadedToken(null);
        setError(err.message || "Could not load AI call privacy settings.");
      })
      .finally(() => {
        if (!cancelled && activeTokenRef.current === requestToken) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [applyServerPreferences, token]);

  const isLoadedForToken = Boolean(token) && hasLoadedFromServer && loadedToken === token;
  const visibleSavedConsent = isLoadedForToken ? savedConsentState : null;

  const toggleCategory = (categoryValue) => {
    setNotice("");
    setAllowedCategories((prev) =>
      prev.includes(categoryValue)
        ? prev.filter((item) => item !== categoryValue)
        : [...prev, categoryValue]
    );
  };

  const addTag = (rawInput, currentList, setList, clearInput) => {
    setError("");
    setNotice("");
    const formatted = normalizeTagInput(rawInput);
    if (!validateTagFormat(formatted)) {
      setError("Enter a valid CallBuddy @tag (3-24 lowercase letters, numbers, underscores).");
      return;
    }
    if (!currentList.includes(formatted)) {
      setList([...currentList, formatted]);
    }
    clearInput("");
  };

  const handleSave = async (event) => {
    event.preventDefault();
    if (saving || !isLoadedForToken || !token) return;

    const requestToken = token;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const updates = buildPreferencesPatchPayload({
        aiCallsEnabled,
        inAppNotificationsEnabled,
        permissionMode,
        timezone,
        allowedCategories,
        maxCallsPerDay: Number(maxCallsPerDay),
        recordSummary,
        recordTranscript,
        shareTranscriptWithSender,
        allowedSenderTags,
        blockedSenderTags,
        quietHoursEnabled,
        quietHoursStartTime,
        quietHoursEndTime,
      }, visibleSavedConsent);
      const res = Object.keys(updates).length
        ? await updateAiCallPreferencesRequest({ token: requestToken, updates })
        : await getAiCallPreferencesRequest({ token: requestToken });
      if (activeTokenRef.current !== requestToken) return;
      applyServerPreferences(res.preferences, requestToken);
      setNotice(
        savedAiConsent(res.preferences).aiCallsEnabled
          ? "Saved. Scheduled CallBuddy AI calls are now opted in with your consent rules."
          : "Saved. Scheduled AI calls remain disabled—pending AI calls will be blocked at execution time."
      );
    } catch (err) {
      if (activeTokenRef.current !== requestToken) return;
      const rawMessage = err?.message || "Could not save AI call privacy settings.";
      if (rawMessage.includes("Unsupported preference field(s)")) {
        setError(
          `${rawMessage} Your connected backend server is running an older API version that needs to be updated to persist consent and transcript preferences.`
        );
      } else {
        setError(rawMessage);
      }
    } finally {
      if (activeTokenRef.current === requestToken) {
        setSaving(false);
      }
    }
  };

  return (
    <form className="ai-preferences-section" onSubmit={handleSave} aria-label="AI call privacy preferences">
      <div className="ai-preferences-header">
        <span>
          <ShieldCheck size={12} style={{ display: "inline", marginRight: 5 }} />
          RECIPIENT CONSENT
        </span>
        <strong>AI CALL PRIVACY PREFERENCES</strong>
      </div>

      <p className="ai-preferences-explain">
        Scheduled AI calls require your explicit consent. In-app alerts are a separate setting.
        {visibleSavedConsent && !error && (
          <span role="status">
            {" "}Last saved AI consent {visibleSavedConsent.aiCallsEnabled ? "ON" : "OFF"}.
            {" "}In-app alerts {visibleSavedConsent.inAppNotificationsEnabled === false ? "OFF" : "ON"}.
          </span>
        )}
      </p>

      {error && (
        <div className="direct-call-feedback is-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setError("")} aria-label="Dismiss preference error">
            <X size={13} />
          </button>
        </div>
      )}

      {notice && (
        <div className="direct-call-feedback is-notice" role="status">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice("")} aria-label="Dismiss preference notice">
            <X size={13} />
          </button>
        </div>
      )}

      {loading ? (
        <p className="tag-search-state">LOADING AI PRIVACY PREFERENCES...</p>
      ) : !isLoadedForToken ? (
        <div className="ai-pref-unavailable-box">
          <p className="tag-search-state">
            SAVED SETTINGS COULD NOT BE LOADED. SAVING IS DISABLED TO PROTECT EXISTING CONSENT RULES.
          </p>
          <button
            type="button"
            className="call-action-studio"
            onClick={() => void handleRetryLoad()}
          >
            RETRY LOADING SETTINGS
          </button>
        </div>
      ) : (
        <>
          <label className="ai-pref-toggle-row">
            <div>
              <span>ALLOW SCHEDULED CALLBUDDY AI CALLS</span>
              <small className="ai-pref-subnote">
                Other users can schedule an AI voice call to you. If you answer, your speech
                is processed to generate replies. Turn this on and save to agree across devices.
                You can turn it off at any time. Human calls are separate.
              </small>
            </div>
            <input
              type="checkbox"
              checked={aiCallsEnabled}
              onChange={(e) => {
                setAiCallsEnabled(e.target.checked);
                setNotice("");
              }}
            />
          </label>

          <label className="ai-pref-toggle-row">
            <div>
              <span>INCOMING CALL ALERTS (IN-APP & SYNCED ACROSS DEVICES)</span>
              {inAppNotificationsEnabled &&
                typeof Notification !== "undefined" &&
                Notification.permission !== "granted" && (
                  <small className="ai-pref-subnote">
                    {Notification.permission === "denied"
                      ? "Browser notifications are blocked in site settings; enable them in Call Studio -> Background Alerts when ready."
                      : "Enable browser notification permission in Call Studio -> Background Alerts to also receive lock-screen/background alerts."}
                  </small>
                )}
            </div>
            <input
              type="checkbox"
              checked={inAppNotificationsEnabled}
              onChange={(e) => {
                setInAppNotificationsEnabled(e.target.checked);
                setNotice("");
              }}
            />
          </label>

          <label className="ai-pref-field">
            <span>WHO CAN SCHEDULE AI CALLS TO YOU</span>
            <select
              value={permissionMode}
              onChange={(e) => {
                setPermissionMode(e.target.value);
                setNotice("");
              }}
            >
              {AI_PERMISSION_MODES.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <label className="ai-pref-field">
            <span>YOUR TIMEZONE (FOR QUIET HOURS & DAILY LIMIT)</span>
            <select
              value={timezone}
              onChange={(e) => {
                setTimezone(e.target.value);
                setNotice("");
              }}
            >
              {getTimezoneOptions([timezone, ...timezoneOptions]).map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </select>
          </label>

          <label className="ai-pref-field">
            <span>MAX AI CALLS PER DAY (1-20)</span>
            <input
              type="number"
              min={1}
              max={20}
              value={maxCallsPerDay}
              onChange={(e) => {
                setMaxCallsPerDay(e.target.value);
                setNotice("");
              }}
            />
          </label>

          <div className="ai-pref-field">
            <span>ALLOWED CATEGORIES</span>
            <div className="ai-pref-category-grid">
              {AI_CALL_CATEGORIES.map((cat) => (
                <label className="ai-pref-category-chip" key={cat.value}>
                  <input
                    type="checkbox"
                    checked={allowedCategories.includes(cat.value)}
                    onChange={() => toggleCategory(cat.value)}
                  />
                  <span>{cat.label}</span>
                </label>
              ))}
            </div>
          </div>

          <label className="ai-pref-toggle-row">
            <span>ALLOW AI CALL OUTCOME SUMMARIES FOR CALLER</span>
            <input
              type="checkbox"
              checked={recordSummary}
              onChange={(e) => {
                setRecordSummary(e.target.checked);
                setNotice("");
              }}
            />
          </label>

          <div className="ai-pref-consent-group">
            <div className="ai-pref-consent-heading">
              <span>AI CALL TRANSCRIPT CONSENT (DISABLED BY DEFAULT)</span>
              {visibleSavedConsent ? (
                <small>
                  SAVED: RECORD{" "}
                  <b>{visibleSavedConsent.recordTranscript ? "ON" : "OFF"}</b> · SHARE{" "}
                  <b>{visibleSavedConsent.shareTranscriptWithSender ? "ON" : "OFF"}</b>
                  {(recordTranscript !== visibleSavedConsent.recordTranscript ||
                    shareTranscriptWithSender !== visibleSavedConsent.shareTranscriptWithSender) && (
                    <button
                      type="button"
                      className="ai-pref-revert-btn"
                      onClick={() => {
                        setRecordTranscript(visibleSavedConsent.recordTranscript);
                        setShareTranscriptWithSender(visibleSavedConsent.shareTranscriptWithSender);
                        setError("");
                        setNotice("");
                      }}
                    >
                      REVERT UNSAVED
                    </button>
                  )}
                </small>
              ) : (
                <small>SAVED ON SERVER: UNAVAILABLE</small>
              )}
            </div>

            <label className="ai-pref-toggle-row">
              <div>
                <span>RECORD AI CALL TRANSCRIPT</span>
                <small className="ai-pref-subnote">
                  Allow CallBuddy to persist the conversation transcript for authorized viewing
                  within the retention window.
                </small>
              </div>
              <input
                type="checkbox"
                checked={recordTranscript}
                onChange={(e) => {
                  setRecordTranscript(e.target.checked);
                  setNotice("");
                }}
              />
            </label>

            <label className="ai-pref-toggle-row">
              <div>
                <span>SHARE AI CALL TRANSCRIPT WITH SENDER</span>
                <small className="ai-pref-subnote">
                  Allow the sender/sponsor to read transcripts only when transcript recording is
                  also enabled.
                </small>
              </div>
              <input
                type="checkbox"
                checked={shareTranscriptWithSender}
                onChange={(e) => {
                  setShareTranscriptWithSender(e.target.checked);
                  setNotice("");
                }}
              />
            </label>

            <p className="ai-pref-subnote">
              Consent choices are independent and are snapshotted when each AI call starts—updating
              preferences applies to future calls only.
            </p>
          </div>

          <label className="ai-pref-toggle-row">
            <span>QUIET HOURS ({timezone})</span>
            <input
              type="checkbox"
              checked={quietHoursEnabled}
              onChange={(e) => {
                setQuietHoursEnabled(e.target.checked);
                setNotice("");
              }}
            />
          </label>

          {quietHoursEnabled && (
            <div className="ai-schedule-fields">
              <label>
                <span>QUIET START</span>
                <input
                  type="time"
                  value={quietHoursStartTime}
                  onChange={(e) => {
                    setQuietHoursStartTime(e.target.value);
                    setNotice("");
                  }}
                />
              </label>
              <label>
                <span>QUIET END</span>
                <input
                  type="time"
                  value={quietHoursEndTime}
                  onChange={(e) => {
                    setQuietHoursEndTime(e.target.value);
                    setNotice("");
                  }}
                />
              </label>
            </div>
          )}

          {permissionMode === "allowlist" && (
            <div className="ai-pref-field">
              <span>ALLOWED SENDERS (@TAG)</span>
              <div className="ai-pref-tag-row">
                <input
                  type="text"
                  value={allowTagInput}
                  onChange={(e) => setAllowTagInput(e.target.value)}
                  placeholder="@friend_tag"
                />
                <button
                  type="button"
                  className="call-action-studio"
                  onClick={() =>
                    addTag(allowTagInput, allowedSenderTags, setAllowedSenderTags, setAllowTagInput)
                  }
                >
                  ADD
                </button>
              </div>
              <div className="ai-pref-tag-chips">
                {allowedSenderTags.map((tag) => (
                  <span className="ai-pref-tag-chip" key={tag}>
                    {tag}
                    <button
                      type="button"
                      aria-label={`Remove ${tag} from allowlist`}
                      onClick={() => setAllowedSenderTags((prev) => prev.filter((t) => t !== tag))}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}

          <div className="ai-pref-field">
            <span>BLOCKED SENDERS (@TAG · ALWAYS OVERRIDES ALLOWLIST)</span>
            <div className="ai-pref-tag-row">
              <input
                type="text"
                value={blockTagInput}
                onChange={(e) => setBlockTagInput(e.target.value)}
                placeholder="@blocked_tag"
              />
              <button
                type="button"
                className="call-action-reject"
                onClick={() =>
                  addTag(blockTagInput, blockedSenderTags, setBlockedSenderTags, setBlockTagInput)
                }
              >
                BLOCK
              </button>
            </div>
            <div className="ai-pref-tag-chips">
              {blockedSenderTags.map((tag) => (
                <span className="ai-pref-tag-chip is-blocked" key={tag}>
                  {tag}
                  <button
                    type="button"
                    aria-label={`Unblock ${tag}`}
                    onClick={() => setBlockedSenderTags((prev) => prev.filter((t) => t !== tag))}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          </div>

          <button type="submit" className="ai-pref-save-btn" disabled={saving || !isLoadedForToken}>
            {saving ? "SAVING PRIVACY SETTINGS..." : "SAVE AI PRIVACY SETTINGS"}
          </button>
        </>
      )}
    </form>
  );
}
