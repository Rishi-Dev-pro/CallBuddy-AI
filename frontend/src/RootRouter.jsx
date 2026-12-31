import { useCallback, useEffect, useRef, useState } from "react";
import App from "./App.jsx";
import VoiceRoom from "./VoiceRoom.jsx";
import AuthPage from "./AuthPage.jsx";

import { API_URL } from "./config/api";
import { restoreAuthSession, TOKEN_STORAGE_KEY } from "./services/authSession";

function RootRouter() {
  const isVoiceRoomPage = window.location.pathname.startsWith("/voice-room/");

  const [authState, setAuthState] = useState({
    checking: true,
    connectionError: "",
    token: localStorage.getItem(TOKEN_STORAGE_KEY),
    user: null,
    session: null,
  });

  const authEpochRef = useRef(0);
  const retryTimerRef = useRef(null);
  const retryAttemptRef = useRef(0);
  const isMountedRef = useRef(true);
  const [restoreTick, setRestoreTick] = useState(0);

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    const requestEpoch = ++authEpochRef.current;
    clearRetryTimer();

    const runRestore = async () => {
      const result = await restoreAuthSession({
        apiBaseUrl: API_URL,
        storage: window.localStorage,
      });

      if (!isMountedRef.current || authEpochRef.current !== requestEpoch) {
        return;
      }

      if (result.status === "authenticated") {
        retryAttemptRef.current = 0;
        setAuthState({
          checking: false,
          connectionError: "",
          token: result.token,
          user: result.user,
          session: result.session,
        });
      } else if (result.status === "connection_error") {
        setAuthState({
          checking: false,
          connectionError: result.errorMessage,
          token: result.token,
          user: null,
          session: null,
        });
        const attempt = retryAttemptRef.current;
        retryAttemptRef.current = attempt + 1;
        const delayMs = Math.min(30000, 3000 * 2 ** Math.min(attempt, 4));
        retryTimerRef.current = window.setTimeout(() => {
          if (isMountedRef.current && authEpochRef.current === requestEpoch) {
            void runRestore();
          }
        }, delayMs);
      } else {
        retryAttemptRef.current = 0;
        setAuthState({
          checking: false,
          connectionError: "",
          token: null,
          user: null,
          session: null,
        });
      }
    };

    void runRestore();

    return () => {
      isMountedRef.current = false;
      authEpochRef.current += 1;
      clearRetryTimer();
    };
  }, [clearRetryTimer, restoreTick]);

  const handleAuthenticated = ({ token, user, session }) => {
    authEpochRef.current += 1;
    retryAttemptRef.current = 0;
    clearRetryTimer();
    setAuthState({
      checking: false,
      connectionError: "",
      token,
      user,
      session,
    });
  };

  const handleLogout = () => {
    authEpochRef.current += 1;
    retryAttemptRef.current = 0;
    clearRetryTimer();
    localStorage.removeItem(TOKEN_STORAGE_KEY);

    setAuthState({
      checking: false,
      connectionError: "",
      token: null,
      user: null,
      session: null,
    });

    window.history.replaceState({}, "", "/");
  };

  /*
    IMPORTANT:
    Voice Room links are public.
    Guests can enter with only their name.
    Logged-in users still get their token + account name automatically.
  */
  if (isVoiceRoomPage) {
    return (
      <VoiceRoom
        token={authState.token}
        currentUser={authState.user}
        isAuthLoading={authState.checking}
      />
    );
  }

  if (authState.checking) {
    return (
      <main
        style={{
          minHeight: "100dvh",
          display: "grid",
          placeItems: "center",
          background: "#10110f",
          color: "#b7ff36",
          fontFamily: '"DM Mono", monospace',
          fontSize: "11px",
          letterSpacing: "0.12em",
        }}
      >
        RESTORING TRANSMISSION...
      </main>
    );
  }

  if (authState.connectionError && authState.token && !authState.user) {
    return (
      <main
        style={{
          minHeight: "100dvh",
          display: "grid",
          placeItems: "center",
          padding: "24px",
          background: "#10110f",
          color: "#eff6e8",
          fontFamily: '"DM Mono", monospace',
        }}
      >
        <div
          role="status"
          style={{
            maxWidth: "440px",
            width: "100%",
            padding: "24px",
            border: "1px solid rgba(183, 255, 54, 0.35)",
            borderRadius: "10px",
            background: "rgba(22, 24, 20, 0.96)",
            display: "grid",
            gap: "14px",
          }}
        >
          <span style={{ color: "#b7ff36", fontSize: "11px", letterSpacing: "0.12em" }}>
            RECONNECTING TO CALLBUDDY
          </span>
          <p style={{ margin: 0, fontSize: "13px", lineHeight: 1.5, color: "#cfd8c8" }}>
            {authState.connectionError}
          </p>
          <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
            <button
              type="button"
              onClick={() => {
                retryAttemptRef.current = 0;
                clearRetryTimer();
                setAuthState((prev) => ({ ...prev, checking: true }));
                setRestoreTick((t) => t + 1);
              }}
              style={{
                padding: "9px 14px",
                background: "#b7ff36",
                color: "#10110f",
                border: 0,
                borderRadius: "6px",
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              RETRY CONNECTION
            </button>
            <button
              type="button"
              onClick={handleLogout}
              style={{
                padding: "9px 14px",
                background: "transparent",
                color: "#cfd8c8",
                border: "1px solid rgba(255,255,255,0.22)",
                borderRadius: "6px",
                cursor: "pointer",
              }}
            >
              SIGN OUT
            </button>
          </div>
        </div>
      </main>
    );
  }

  if (!authState.token || !authState.user) {
    return <AuthPage onAuthenticated={handleAuthenticated} />;
  }

  return (
    <App
      key={authState.user.id || authState.token}
      token={authState.token}
      currentUser={authState.user}
      initialSession={authState.session}
      onLogout={handleLogout}
    />
  );
}

export default RootRouter;
