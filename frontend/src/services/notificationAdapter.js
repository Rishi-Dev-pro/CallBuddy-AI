export const CALL_NOTIFICATION_TAG_PREFIX = "callbuddy-call-";

export function detectNotificationCapabilities({
  win = typeof window !== "undefined" ? window : null,
  nav = typeof navigator !== "undefined" ? navigator : null,
} = {}) {
  const notificationSupported = Boolean(win && typeof win.Notification === "function");
  const serviceWorkerSupported = Boolean(nav && "serviceWorker" in nav);
  const pushSupported = Boolean(
    serviceWorkerSupported &&
      win &&
      ("PushManager" in win || typeof win.PushManager === "function")
  );
  const secureContext = Boolean(win?.isSecureContext ?? true);
  const permission = notificationSupported ? String(win.Notification.permission || "default") : "unsupported";

  return {
    notificationSupported,
    serviceWorkerSupported,
    pushSupported,
    secureContext,
    permission,
  };
}

export function buildSafeIncomingNotificationContent(call) {
  if (!call?.id) return null;
  const isAi = call.callerType === "ai";
  const displayName = isAi
    ? call.aiAgent?.displayName || "CallBuddy AI"
    : call.caller?.name || call.caller?.displayTag || "CallBuddy User";
  const sponsorTag = isAi ? call.onBehalfOf?.displayTag || "" : "";

  // Privacy invariant: NEVER place AI instructions, prompts, transcripts, or internal metadata in OS notifications
  return {
    title: isAi ? `Incoming AI Call — ${displayName}` : `Incoming Call — ${displayName}`,
    options: {
      body: isAi
        ? sponsorTag
          ? `CallBuddy AI voice call · On behalf of ${sponsorTag}`
          : "CallBuddy AI voice call"
        : call.caller?.displayTag
        ? `${call.caller.displayTag} is calling on CallBuddy`
        : "Incoming audio call on CallBuddy",
      tag: `${CALL_NOTIFICATION_TAG_PREFIX}${String(call.id)}`,
      renotify: false,
      requireInteraction: true,
      icon: "/favicon.svg",
      data: {
        callId: String(call.id),
        callerType: isAi ? "ai" : "human",
      },
    },
  };
}

export function createNotificationAdapter({
  win = typeof window !== "undefined" ? window : null,
  doc = typeof document !== "undefined" ? document : null,
  nav = typeof navigator !== "undefined" ? navigator : null,
  onNotificationSelect = () => {},
  onStateChange = () => {},
} = {}) {
  const activeNotifications = new Map(); // callId -> Notification
  const shownCallIds = new Set();
  let destroyed = false;

  function getCapabilities() {
    return detectNotificationCapabilities({ win, nav });
  }

  function emitState() {
    if (destroyed) return;
    try {
      onStateChange(getCapabilities());
    } catch {
      // Ignore UI subscriber errors
    }
  }

  async function requestPermissionFromGesture() {
    const caps = getCapabilities();
    if (!caps.notificationSupported) {
      return { ok: false, permission: "unsupported" };
    }
    if (caps.permission === "granted") {
      emitState();
      return { ok: true, permission: "granted" };
    }
    if (caps.permission === "denied") {
      emitState();
      return { ok: false, permission: "denied" };
    }
    try {
      const nextPermission = await win.Notification.requestPermission();
      emitState();
      return {
        ok: nextPermission === "granted",
        permission: nextPermission,
      };
    } catch {
      return { ok: false, permission: getCapabilities().permission };
    }
  }

  function isPageHiddenOrBackgrounded() {
    if (!doc) return true;
    const hidden = Boolean(doc.hidden || doc.visibilityState === "hidden");
    const hasFocus = typeof doc.hasFocus === "function" ? doc.hasFocus() : true;
    return hidden || !hasFocus;
  }

  function notifyIncomingCall(call, { forceIfVisible = false } = {}) {
    if (destroyed || !call?.id) return { shown: false, reason: "invalid_call" };
    const callId = String(call.id);

    if (shownCallIds.has(callId) || activeNotifications.has(callId)) {
      return { shown: false, reason: "deduplicated" };
    }

    const caps = getCapabilities();
    if (!caps.notificationSupported || caps.permission !== "granted") {
      return { shown: false, reason: "permission_unavailable" };
    }

    if (!forceIfVisible && !isPageHiddenOrBackgrounded()) {
      return { shown: false, reason: "page_focused" };
    }

    const formatted = buildSafeIncomingNotificationContent(call);
    if (!formatted) return { shown: false, reason: "invalid_call" };

    shownCallIds.add(callId);
    if (shownCallIds.size > 100) {
      shownCallIds.delete(shownCallIds.values().next().value);
    }

    try {
      const NotificationCtor = win.Notification;
      const notif = new NotificationCtor(formatted.title, formatted.options);
      activeNotifications.set(callId, notif);

      notif.onclick = () => {
        try {
          win.focus?.();
        } catch {
          // Ignore focus restrictions
        }
        closeIncomingNotification(callId);
        onNotificationSelect({ callId, action: "focus" });
      };

      notif.onclose = () => {
        if (activeNotifications.get(callId) === notif) {
          activeNotifications.delete(callId);
        }
      };

      return { shown: true, callId };
    } catch {
      return { shown: false, reason: "notification_error" };
    }
  }

  function closeIncomingNotification(callId, { releaseDedupe = false } = {}) {
    if (!callId) return;
    const key = String(callId);
    if (releaseDedupe) {
      shownCallIds.delete(key);
    }
    const existing = activeNotifications.get(key);
    if (existing) {
      activeNotifications.delete(key);
      try {
        existing.close?.();
      } catch {
        // Safe cleanup
      }
    }
  }

  function clearAll() {
    for (const key of Array.from(activeNotifications.keys())) {
      closeIncomingNotification(key);
    }
    shownCallIds.clear();
  }

  function destroy() {
    destroyed = true;
    clearAll();
  }

  return {
    getCapabilities,
    requestPermissionFromGesture,
    notifyIncomingCall,
    closeIncomingNotification,
    clearAll,
    destroy,
  };
}
