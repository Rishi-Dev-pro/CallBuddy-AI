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
      icon: "/icon-192.png",
      badge: "/badge-96.png",
      vibrate: [240, 120, 240, 120, 320],
      data: {
        callId: String(call.id),
        callerType: isAi ? "ai" : "human",
      },
    },
  };
}

export const COLD_START_CLAIM_TIMEOUT_MS = 600;

export async function claimColdStartNotificationAction({
  swContainer = typeof navigator !== "undefined" ? navigator.serviceWorker : null,
  win = typeof window !== "undefined" ? window : null,
  callId = "",
  timeoutMs = COLD_START_CLAIM_TIMEOUT_MS,
  signal = null,
  MessageChannelCtor = typeof MessageChannel !== "undefined" ? MessageChannel : null,
  setTimeoutFn = (...args) => globalThis.setTimeout(...args),
  clearTimeoutFn = (...args) => globalThis.clearTimeout(...args),
} = {}) {
  const cleanCallId = typeof callId === "string" ? callId.trim().toLowerCase() : "";
  if (!/^[a-f0-9]{24}$/i.test(cleanCallId) || !swContainer || signal?.aborted) {
    return {
      action: "focus",
      claimed: false,
      timedOut: false,
      cancelled: Boolean(signal?.aborted),
      source: signal?.aborted ? "cancelled" : "unavailable",
    };
  }

  const safeTimeoutMs = Number.isFinite(Number(timeoutMs))
    ? Math.max(20, Math.min(Number(timeoutMs), 5000))
    : COLD_START_CLAIM_TIMEOUT_MS;
  const requestId = `cs_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

  return new Promise((resolve) => {
    let settled = false;
    let timerId = null;
    let port1 = null;

    const cleanup = () => {
      if (timerId !== null) {
        clearTimeoutFn(timerId);
        timerId = null;
      }
      if (port1) {
        try {
          port1.onmessage = null;
          port1.close?.();
        } catch {
          // Ignore port cleanup error
        }
        port1 = null;
      }
      swContainer?.removeEventListener?.("message", onContainerMessage);
      signal?.removeEventListener?.("abort", onAbort);
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const normalizeResponse = (msg, { requireRequestId = false } = {}) => {
      if (!msg || typeof msg !== "object" || msg.type !== "callbuddy:notification-action") {
        return false;
      }
      const msgCallId = typeof msg.callId === "string" ? msg.callId.trim().toLowerCase() : "";
      if (msgCallId !== cleanCallId) return false;
      if (requireRequestId) {
        if (msg.requestId !== requestId) return false;
      } else if (msg.requestId && msg.requestId !== requestId) {
        return false;
      }
      const safeAction =
        msg.action === "accept" || msg.action === "reject" || msg.action === "focus"
          ? msg.action
          : "focus";
      finish({
        action: safeAction,
        claimed: Boolean(msg.claimed ?? (safeAction === "accept" || safeAction === "reject")),
        timedOut: false,
        cancelled: false,
        source: "worker",
      });
      return true;
    };

    const onContainerMessage = (event) => {
      const expectedOrigin = win?.location?.origin;
      if (expectedOrigin && (!event?.origin || event.origin !== expectedOrigin)) {
        return;
      }
      normalizeResponse(event?.data);
    };

    const onAbort = () => {
      finish({
        action: "focus",
        claimed: false,
        timedOut: false,
        cancelled: true,
        source: "cancelled",
      });
    };

    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    swContainer?.addEventListener?.("message", onContainerMessage);

    timerId = setTimeoutFn(() => {
      finish({
        action: "focus",
        claimed: false,
        timedOut: true,
        cancelled: false,
        source: "timeout",
      });
    }, safeTimeoutMs);

    const claimMsg = {
      type: "callbuddy:claim-notification-action",
      requestId,
      callId: cleanCallId,
    };

    const sendToTarget = (target) => {
      if (!target || typeof target.postMessage !== "function") {
        finish({
          action: "focus",
          claimed: false,
          timedOut: false,
          cancelled: false,
          source: "unavailable",
        });
        return;
      }
      try {
        if (typeof MessageChannelCtor === "function") {
          const channel = new MessageChannelCtor();
          port1 = channel.port1;
          port1.onmessage = (portEvent) => {
            normalizeResponse(portEvent?.data, { requireRequestId: true });
          };
          target.postMessage(claimMsg, [channel.port2]);
          return;
        }
        target.postMessage(claimMsg);
      } catch {
        // Fallback without transferable ports if mock/host postMessage rejects transfer array
        try {
          if (port1) {
            port1.onmessage = null;
            port1.close?.();
            port1 = null;
          }
          target.postMessage(claimMsg);
        } catch {
          finish({
            action: "focus",
            claimed: false,
            timedOut: false,
            cancelled: false,
            source: "unavailable",
          });
        }
      }
    };

    if (swContainer.controller?.postMessage) {
      sendToTarget(swContainer.controller);
    } else if (swContainer.ready && typeof swContainer.ready.then === "function") {
      void Promise.resolve(swContainer.ready)
        .then((readyReg) => {
          if (settled) return;
          sendToTarget(readyReg?.active || swContainer.controller || null);
        })
        .catch(() => {
          finish({
            action: "focus",
            claimed: false,
            timedOut: false,
            cancelled: false,
            source: "unavailable",
          });
        });
    } else {
      finish({
        action: "focus",
        claimed: false,
        timedOut: false,
        cancelled: false,
        source: "unavailable",
      });
    }
  });
}

export function createNotificationAdapter({
  win = typeof window !== "undefined" ? window : null,
  doc = typeof document !== "undefined" ? document : null,
  nav = typeof navigator !== "undefined" ? navigator : null,
  getRegistration = null,
  onNotificationSelect = () => {},
  onStateChange = () => {},
} = {}) {
  const activeNotifications = new Map(); // callId -> Notification
  const shownCallIds = new Set();
  const closedCallIds = new Set();
  let cachedRegistration = null;
  let destroyed = false;

  function setRegistration(reg) {
    cachedRegistration = reg && typeof reg.showNotification === "function" ? reg : null;
  }

  function resolveCachedRegistration() {
    if (cachedRegistration && typeof cachedRegistration.showNotification === "function") {
      return cachedRegistration;
    }
    if (typeof getRegistration === "function") {
      try {
        const direct = getRegistration();
        if (direct && typeof direct.showNotification === "function") {
          cachedRegistration = direct;
          return direct;
        }
      } catch {
        // Ignore lookup error
      }
    }
    return null;
  }

  async function resolveAsyncRegistration() {
    const syncReg = resolveCachedRegistration();
    if (syncReg) return syncReg;
    if (typeof getRegistration === "function") {
      try {
        const awaited = await getRegistration();
        if (awaited && typeof awaited.showNotification === "function") {
          cachedRegistration = awaited;
          return awaited;
        }
      } catch {
        // Fall through
      }
    }
    if (typeof nav?.serviceWorker?.getRegistration === "function") {
      try {
        const swReg = await nav.serviceWorker.getRegistration("/");
        if (swReg && typeof swReg.showNotification === "function") {
          cachedRegistration = swReg;
          return swReg;
        }
      } catch {
        // Ignore
      }
    }
    return null;
  }

  function recordShownCallId(callId) {
    shownCallIds.add(callId);
    if (shownCallIds.size > 100) {
      shownCallIds.delete(shownCallIds.values().next().value);
    }
  }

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

  function showViaServiceWorker(swReg, callId, formatted) {
    try {
      recordShownCallId(callId);
      const pending = Promise.resolve(swReg.showNotification(formatted.title, formatted.options));
      pending.catch(() => {
        shownCallIds.delete(callId);
      });
      return { shown: true, callId, via: "service_worker" };
    } catch {
      shownCallIds.delete(callId);
      return { shown: false, reason: "notification_error" };
    }
  }

  function notifyIncomingCall(call, { forceIfVisible = false } = {}) {
    if (destroyed || !call?.id) return { shown: false, reason: "invalid_call" };
    const callId = String(call.id);

    if (shownCallIds.has(callId) || activeNotifications.has(callId)) {
      return { shown: false, reason: "deduplicated" };
    }
    closedCallIds.delete(callId);

    const caps = getCapabilities();
    if (!caps.notificationSupported || caps.permission !== "granted") {
      return { shown: false, reason: "permission_unavailable" };
    }

    if (!forceIfVisible && !isPageHiddenOrBackgrounded()) {
      return { shown: false, reason: "page_focused" };
    }

    const formatted = buildSafeIncomingNotificationContent(call);
    if (!formatted) return { shown: false, reason: "invalid_call" };

    // Prefer ServiceWorkerRegistration.showNotification() (required on Android Chrome & works on desktop)
    const syncReg = resolveCachedRegistration();
    if (syncReg) {
      return showViaServiceWorker(syncReg, callId, formatted);
    }

    // Fallback to direct Notification constructor on desktop when SW is not active yet;
    // if Android Chrome throws Illegal constructor TypeError, attempt async SW lookup instead of poisoning shownCallIds.
    try {
      const NotificationCtor = win.Notification;
      const notif = new NotificationCtor(formatted.title, formatted.options);
      recordShownCallId(callId);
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

      return { shown: true, callId, via: "window" };
    } catch {
      if (typeof nav?.serviceWorker?.getRegistration === "function" || typeof getRegistration === "function") {
        void resolveAsyncRegistration().then((asyncReg) => {
          if (destroyed || !asyncReg || shownCallIds.has(callId) || closedCallIds.has(callId)) return;
          showViaServiceWorker(asyncReg, callId, formatted);
        });
        return { shown: false, reason: "service_worker_fallback" };
      }
      return { shown: false, reason: "notification_error" };
    }
  }

  function closeIncomingNotification(callId, { releaseDedupe = false } = {}) {
    if (!callId) return;
    const key = String(callId);
    closedCallIds.add(key);
    if (closedCallIds.size > 100) {
      closedCallIds.delete(closedCallIds.values().next().value);
    }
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
    const closeSwNotifications = (reg) => {
      if (!reg || typeof reg.getNotifications !== "function") return;
      try {
        void Promise.resolve(reg.getNotifications({ tag: `${CALL_NOTIFICATION_TAG_PREFIX}${key}` }))
          .then((list) => {
            for (const item of list || []) {
              item?.close?.();
            }
          })
          .catch(() => {});
      } catch {
        // Ignore SW notification cleanup errors
      }
    };
    const syncReg = resolveCachedRegistration();
    if (syncReg) {
      closeSwNotifications(syncReg);
    } else if (typeof nav?.serviceWorker?.getRegistration === "function") {
      void resolveAsyncRegistration().then(closeSwNotifications).catch(() => {});
    }
  }

  function clearAll() {
    for (const key of Array.from(activeNotifications.keys())) {
      closeIncomingNotification(key);
    }
    shownCallIds.clear();
    closedCallIds.clear();
  }

  function destroy() {
    destroyed = true;
    clearAll();
  }

  return {
    getCapabilities,
    setRegistration,
    requestPermissionFromGesture,
    notifyIncomingCall,
    closeIncomingNotification,
    clearAll,
    destroy,
  };
}
