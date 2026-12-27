import { useEffect, useMemo, useState } from "react";
import { ShieldCheck, X } from "lucide-react";
import {
  AI_CALL_CATEGORIES,
  AI_PERMISSION_MODES,
  buildPreferencesPatchPayload,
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

export function AiCallPreferencesPanel({ token }) {
  const detectedTimezone = useMemo(() => detectLocalTimezone(), []);
  const timezoneOptions = useMemo(() => getTimezoneOptions(), []);

  const [loading, setLoading] = useState(Boolean(token));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const [aiCallsEnabled, setAiCallsEnabled] = useState(false);
  const [permissionMode, setPermissionMode] = useState("anyone");
  const [timezone, setTimezone] = useState(detectedTimezone);
  const [maxCallsPerDay, setMaxCallsPerDay] = useState(3);
  const [recordSummary, setRecordSummary] = useState(false);
  const [allowedCategories, setAllowedCategories] = useState(["reminder", "check_in", "custom"]);
  const [quietHoursEnabled, setQuietHoursEnabled] = useState(false);
  const [quietHoursStartTime, setQuietHoursStartTime] = useState("22:00");
  const [quietHoursEndTime, setQuietHoursEndTime] = useState("07:00");

  const [allowedSenderTags, setAllowedSenderTags] = useState([]);
  const [blockedSenderTags, setBlockedSenderTags] = useState([]);
  const [allowTagInput, setAllowTagInput] = useState("");
  const [blockTagInput, setBlockTagInput] = useState("");

  const applyServerPreferences = (prefs) => {
    if (!prefs) return;
    setAiCallsEnabled(Boolean(prefs.aiCallsEnabled));
    setPermissionMode(prefs.permissionMode || "anyone");
    setTimezone(prefs.timezone || "UTC");
    setMaxCallsPerDay(Number.isFinite(prefs.maxCallsPerDay) ? prefs.maxCallsPerDay : 3);
    setRecordSummary(Boolean(prefs.recordSummary));
    setAllowedCategories(
      Array.isArray(prefs.allowedCategories) ? prefs.allowedCategories : ["reminder", "check_in", "custom"]
    );
    setQuietHoursEnabled(Boolean(prefs.quietHours?.enabled));
    setQuietHoursStartTime(minutesToTimeInput(prefs.quietHours?.startMinute ?? 1320));
    setQuietHoursEndTime(minutesToTimeInput(prefs.quietHours?.endMinute ?? 420));
    setAllowedSenderTags(extractTagsFromProfiles(prefs.allowedSenders));
    setBlockedSenderTags(extractTagsFromProfiles(prefs.blockedSenders));
  };

  useEffect(() => {
    if (!token) return undefined;
    let cancelled = false;

    getAiCallPreferencesRequest({ token })
      .then((res) => {
        if (cancelled) return;
        applyServerPreferences(res.preferences);
        setError("");
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err.message || "Could not load AI call privacy settings.");
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [token]);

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
    if (saving) return;

    setSaving(true);
    setError("");
    setNotice("");
    try {
      const updates = buildPreferencesPatchPayload({
        aiCallsEnabled,
        permissionMode,
        timezone,
        allowedCategories,
        maxCallsPerDay: Number(maxCallsPerDay),
        recordSummary,
        allowedSenderTags,
        blockedSenderTags,
        quietHoursEnabled,
        quietHoursStartTime,
        quietHoursEndTime,
      });
      const res = await updateAiCallPreferencesRequest({ token, updates });
      applyServerPreferences(res.preferences);
      setNotice(
        res.preferences?.aiCallsEnabled
          ? "Saved. Scheduled CallBuddy AI calls are now opted in with your consent rules."
          : "Saved. Scheduled AI calls remain disabled—pending AI calls will be blocked at execution time."
      );
    } catch (err) {
      setError(err.message || "Could not save AI call privacy settings.");
    } finally {
      setSaving(false);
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
        Scheduled AI calls start <b>disabled by default</b>. Enabling this lets approved accounts
        schedule calls placed by <b>CallBuddy AI</b> on their behalf. You can block callers, set
        server-enforced quiet hours, cap daily calls, or disable AI calls at any time (blocking
        pending future calls immediately at execution time).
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
      ) : (
        <>
          <label className="ai-pref-toggle-row">
            <span>ALLOW SCHEDULED CALLBUDDY AI CALLS</span>
            <input
              type="checkbox"
              checked={aiCallsEnabled}
              onChange={(e) => {
                setAiCallsEnabled(e.target.checked);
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

          <button type="submit" className="ai-pref-save-btn" disabled={saving}>
            {saving ? "SAVING PRIVACY SETTINGS..." : "SAVE AI PRIVACY SETTINGS"}
          </button>
        </>
      )}
    </form>
  );
}
