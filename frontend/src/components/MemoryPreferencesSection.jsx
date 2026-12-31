import { useCallback, useEffect, useRef, useState } from "react";
import {
  getMemoryPreferencesRequest,
  updateMemoryPreferencesRequest,
} from "../services/memoryApi.js";

export function MemoryPreferencesSection({
  apiBaseUrl,
  token,
}) {
  const [preferences, setPreferences] = useState(null);
  const [loadedToken, setLoadedToken] = useState(null);
  const [loading, setLoading] = useState(() => Boolean(token));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const activeTokenRef = useRef(token);
  const reqSeqRef = useRef(0);

  const loadPreferences = useCallback(
    async (reqToken) => {
      if (!reqToken) return;
      const reqSeq = ++reqSeqRef.current;
      setLoading(true);
      setError("");
      setNotice("");
      try {
        const prefs = await getMemoryPreferencesRequest(apiBaseUrl, reqToken);
        if (activeTokenRef.current !== reqToken || reqSeqRef.current !== reqSeq) return;
        setPreferences(prefs);
        setLoadedToken(reqToken);
      } catch (err) {
        if (activeTokenRef.current !== reqToken || reqSeqRef.current !== reqSeq) return;
        setPreferences(null);
        setLoadedToken(null);
        setError(err.message || "Could not load persistent AI memory preferences.");
      } finally {
        if (activeTokenRef.current === reqToken && reqSeqRef.current === reqSeq) {
          setLoading(false);
        }
      }
    },
    [apiBaseUrl]
  );

  useEffect(() => {
    activeTokenRef.current = token;
    const reqSeq = ++reqSeqRef.current;
    let cancelled = false;

    Promise.resolve().then(() => {
      if (cancelled || activeTokenRef.current !== token || reqSeqRef.current !== reqSeq) return;
      setSaving(false);
      setError("");
      setNotice("");
      if (!token) {
        setPreferences(null);
        setLoadedToken(null);
        setLoading(false);
        return;
      }
      setLoading(true);
      return getMemoryPreferencesRequest(apiBaseUrl, token)
        .then((prefs) => {
          if (cancelled || activeTokenRef.current !== token || reqSeqRef.current !== reqSeq) return;
          setPreferences(prefs);
          setLoadedToken(token);
        })
        .catch((err) => {
          if (cancelled || activeTokenRef.current !== token || reqSeqRef.current !== reqSeq) return;
          setPreferences(null);
          setLoadedToken(null);
          setError(err.message || "Could not load persistent AI memory preferences.");
        })
        .finally(() => {
          if (!cancelled && activeTokenRef.current === token && reqSeqRef.current === reqSeq) {
            setLoading(false);
          }
        });
    });

    return () => {
      cancelled = true;
    };
  }, [apiBaseUrl, token]);

  const visiblePreferences =
    Boolean(token) && loadedToken === token ? preferences : null;

  const applyUpdate = async (patch) => {
    if (!token || !visiblePreferences || saving) return;
    const reqToken = token;
    const reqSeq = ++reqSeqRef.current;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const saved = await updateMemoryPreferencesRequest(apiBaseUrl, reqToken, patch);
      if (activeTokenRef.current !== reqToken || reqSeqRef.current !== reqSeq) return;
      setPreferences(saved);
      setLoadedToken(reqToken);
      setNotice("Memory privacy settings saved.");
    } catch (err) {
      if (activeTokenRef.current !== reqToken || reqSeqRef.current !== reqSeq) return;
      setError(err.message || "Could not update AI memory preferences.");
    } finally {
      if (activeTokenRef.current === reqToken) {
        setSaving(false);
      }
    }
  };

  return (
    <section
      className="ai-preferences-section memory-preferences-section"
      aria-label="Persistent AI memory preferences"
    >
      <div className="ai-preferences-header">
        <span>ACCOUNT PRIVACY &amp; RECALL</span>
        <strong>PERSISTENT AI MEMORY</strong>
      </div>

      <p className="ai-preferences-explain">
        Control whether CallBuddy AI remembers your preferences across separate sessions. Disabled by
        default until you opt in.
      </p>

      {loading && (
        <p className="ai-preferences-explain" role="status">
          Loading AI memory settings...
        </p>
      )}

      {error && (
        <div className="ai-pref-error" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="ringtone-preview-btn"
            onClick={() => void loadPreferences(token)}
            disabled={loading}
          >
            RETRY
          </button>
        </div>
      )}

      {notice && (
        <p className="ai-pref-notice" role="status">
          {notice}
        </p>
      )}

      {visiblePreferences && (
        <div className="ai-pref-controls">
          <label className="ai-pref-toggle-row">
            <span>REMEMBER PREFERENCES ACROSS CHATS</span>
            <input
              type="checkbox"
              checked={Boolean(visiblePreferences.memoryEnabled)}
              disabled={saving}
              onChange={(event) =>
                void applyUpdate({ memoryEnabled: event.target.checked })
              }
            />
          </label>

          <label className="ai-pref-toggle-row">
            <span>AUTO-SAVE NEW FACTS FROM CHATS</span>
            <input
              type="checkbox"
              checked={Boolean(visiblePreferences.memoryEnabled && visiblePreferences.allowAutoExtraction)}
              disabled={saving || !visiblePreferences.memoryEnabled}
              onChange={(event) =>
                void applyUpdate({ allowAutoExtraction: event.target.checked })
              }
            />
          </label>

          <label className="ai-pref-toggle-row">
            <span>USE MEMORY IN VOICE ROOMS</span>
            <input
              type="checkbox"
              checked={Boolean(visiblePreferences.allowVoiceRoomRetrieval)}
              disabled={saving || !visiblePreferences.memoryEnabled}
              onChange={(event) =>
                void applyUpdate({ allowVoiceRoomRetrieval: event.target.checked })
              }
            />
          </label>

          <label className="ai-pref-toggle-row">
            <span>USE MEMORY IN SCHEDULED AI CALLS</span>
            <input
              type="checkbox"
              checked={Boolean(visiblePreferences.allowScheduledCallRetrieval)}
              disabled={saving || !visiblePreferences.memoryEnabled}
              onChange={(event) =>
                void applyUpdate({ allowScheduledCallRetrieval: event.target.checked })
              }
            />
          </label>
        </div>
      )}
    </section>
  );
}
