/* CallBuddy AI Service Worker (Phase 10.2)
 * Scoped strictly to incoming call push alerts and safe authenticated page handoff.
 * Never caches private API responses and never stores raw authentication tokens.
 */

const CALL_NOTIFICATION_TAG_PREFIX = "callbuddy-call-";
const COLD_START_ACTION_TTL_MS = 90_000;
const MAX_PENDING_COLD_START_ACTIONS = 50;
const pendingColdStartActions = new Map(); // callId -> { action, createdAt }

function isValidCallId(callId) {
  return typeof callId === "string" && /^[a-f0-9]{24}$/i.test(callId.trim());
}

function recordColdStartAction(callId, action) {
  const keyId = typeof callId === "string" ? callId.trim().toLowerCase() : "";
  if (!keyId || (action !== "accept" && action !== "reject")) return;
  const now = Date.now();
  for (const [key, entry] of pendingColdStartActions.entries()) {
    if (!entry || now - entry.createdAt > COLD_START_ACTION_TTL_MS) {
      pendingColdStartActions.delete(key);
    }
  }
  if (pendingColdStartActions.size >= MAX_PENDING_COLD_START_ACTIONS) {
    pendingColdStartActions.delete(pendingColdStartActions.keys().next().value);
  }
  pendingColdStartActions.set(keyId, { action, createdAt: now });
}

function claimColdStartAction(callId) {
  const keyId = typeof callId === "string" ? callId.trim().toLowerCase() : "";
  if (!keyId) return null;
  const entry = pendingColdStartActions.get(keyId);
  if (!entry) return null;
  pendingColdStartActions.delete(keyId);
  if (Date.now() - entry.createdAt > COLD_START_ACTION_TTL_MS) {
    return null;
  }
  return entry.action;
}

function buildCallTag(callId) {
  return `${CALL_NOTIFICATION_TAG_PREFIX}${String(callId).trim()}`;
}

function parsePushPayload(event) {
  if (!event || !event.data) return null;
  try {
    const raw = event.data.json();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return null;
    }
    if (typeof raw.type !== "string") {
      return null;
    }
    if (raw.type === "test_notification") {
      return {
        type: "test_notification",
        sentAt: typeof raw.sentAt === "string" ? raw.sentAt.slice(0, 64) : "",
        url: "/",
      };
    }
    if (!isValidCallId(raw.callId)) {
      return null;
    }
    return { ...raw, callId: raw.callId.trim() };
  } catch {
    return null;
  }
}

function sanitizeSafeTargetUrl(rawUrl, callId) {
  const cleanId = isValidCallId(callId) ? callId.trim() : "";
  const fallback = cleanId ? `/?view=calls&incomingCallId=${encodeURIComponent(cleanId)}` : "/";
  if (
    typeof rawUrl !== "string" ||
    !rawUrl.startsWith("/") ||
    rawUrl.startsWith("//") ||
    rawUrl.includes("\\")
  ) {
    return fallback;
  }
  try {
    const base = self?.location?.origin || "https://callbuddy.invalid";
    const parsed = new URL(rawUrl, base);
    if (parsed.origin !== base || parsed.pathname !== "/") {
      return fallback;
    }
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return fallback;
  }
}

function buildIncomingNotificationOptions(payload) {
  const isAi = payload.callerType === "ai";
  const safeName =
    typeof payload.callerName === "string" && payload.callerName.trim()
      ? payload.callerName.trim().slice(0, 64)
      : isAi
      ? "CallBuddy AI"
      : "CallBuddy User";
  const safeTag =
    typeof payload.callerTag === "string" && payload.callerTag.trim()
      ? payload.callerTag.trim().slice(0, 32)
      : "";
  const safeSponsor =
    isAi && typeof payload.sponsorTag === "string" && payload.sponsorTag.trim()
      ? ` · On behalf of ${payload.sponsorTag.trim().slice(0, 32)}`
      : "";

  const title = isAi ? `Incoming AI Call — ${safeName}` : `Incoming Call — ${safeName}`;
  const body = isAi
    ? `CallBuddy AI voice call${safeSponsor}`
    : safeTag
    ? `${safeTag} is calling you on CallBuddy`
    : "Tap to answer or decline this call";

  return {
    title,
    options: {
      body,
      tag: buildCallTag(payload.callId),
      renotify: false,
      requireInteraction: true,
      icon: "/icon-192.png",
      badge: "/badge-96.png",
      vibrate: [240, 120, 240, 120, 320],
      actions: [
        { action: "accept", title: "Accept" },
        { action: "decline", title: "Decline" },
      ],
      data: {
        callId: String(payload.callId),
        callerType: isAi ? "ai" : "human",
        url: sanitizeSafeTargetUrl(payload.url, payload.callId),
      },
    },
  };
}

async function closeCallNotifications(callId) {
  if (!callId) return;
  pendingColdStartActions.delete(String(callId).trim().toLowerCase());
  if (!self.registration?.getNotifications) return;
  try {
    const existing = await self.registration.getNotifications({ tag: buildCallTag(callId) });
    for (const notif of existing) {
      notif.close();
    }
  } catch {
    // Ignore notification enumeration failures
  }
}

async function handlePushEvent(event) {
  const payload = parsePushPayload(event);
  if (!payload) return;

  if (payload.type === "test_notification") {
    await self.registration.showNotification("CallBuddy — Background Alerts Ready", {
      body: "Push notifications are active and delivering to this device.",
      tag: "callbuddy-push-test",
      renotify: true,
      requireInteraction: false,
      icon: "/icon-192.png",
      badge: "/badge-96.png",
      data: {
        type: "test_notification",
        url: sanitizeSafeTargetUrl(payload.url, ""),
      },
    });
    return;
  }

  const callId = String(payload.callId).trim();
  if (payload.type === "call_ended") {
    await closeCallNotifications(callId);
    return;
  }

  if (payload.type !== "incoming_call") {
    return;
  }

  // Push delivery can outlive the invitation's ringing window; fail closed on present-but-malformed expiry.
  if (payload.expiresAt != null) {
    const expiresAt = typeof payload.expiresAt === "string" ? Date.parse(payload.expiresAt) : NaN;
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      await closeCallNotifications(callId);
      return;
    }
  }

  // Deduplicate existing notification with matching tag AND suppress noisy OS popup if user is focused on app
  if (self.registration?.getNotifications) {
    const existing = await self.registration.getNotifications({ tag: buildCallTag(callId) });
    if (existing && existing.length > 0) {
      return;
    }
  }

  if (self.clients?.matchAll) {
    const allClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const hasFocusedVisibleClient = allClients.some(
      (c) => isCallStudioWindowClient(c) && c.focused && c.visibilityState === "visible"
    );
    if (hasFocusedVisibleClient) {
      return;
    }
  }

  const { title, options } = buildIncomingNotificationOptions(payload);
  await self.registration.showNotification(title, options);
}

function isCallStudioWindowClient(client) {
  if (!client || typeof client.url !== "string" || !client.url) {
    return false;
  }
  const base = self?.location?.origin;
  if (!base) {
    return false;
  }
  try {
    const parsed = new URL(client.url, base);
    return parsed.origin === base && parsed.pathname === "/";
  } catch {
    return false;
  }
}

function selectPreferredCallClients(clientsList = []) {
  const candidates = (Array.isArray(clientsList) ? clientsList : []).filter(isCallStudioWindowClient);
  return candidates.sort((a, b) => {
    const score = (c) => (c?.focused ? 4 : 0) + (c?.visibilityState === "visible" ? 2 : 0) + (typeof c?.focus === "function" ? 1 : 0);
    return score(b) - score(a);
  });
}

async function handleNotificationClickEvent(event) {
  const notif = event.notification;
  const data = notif?.data && typeof notif.data === "object" ? notif.data : {};
  if (notif && typeof notif.close === "function") {
    notif.close();
  }
  if (data.type === "test_notification") {
    if (!self.clients?.matchAll) return;
    const windowClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const preferred = selectPreferredCallClients(windowClients);
    if (preferred.length > 0) {
      const target = preferred[0];
      if (typeof target.focus === "function") {
        try {
          await target.focus();
        } catch {
          // Ignore focus restriction cleanly
        }
      }
      return;
    }
    if (typeof self.clients.openWindow === "function") {
      await self.clients.openWindow("/");
    }
    return;
  }
  const callId = isValidCallId(data.callId) ? data.callId.trim() : "";
  if (!callId) return;

  const action =
    event.action === "accept"
      ? "accept"
      : event.action === "decline"
      ? "reject"
      : "focus";

  // When launching a new tab/window, open focus-only URL so URL parameters never auto-accept/reject a call;
  // genuine accept/reject taps are persisted safely in SW memory for single-claim handoff once authenticated.
  const targetPath = `/?view=calls&incomingCallId=${encodeURIComponent(callId)}`;

  if (!self.clients?.matchAll) return;
  const windowClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const preferredClients = selectPreferredCallClients(windowClients);

  // Prefer messaging and focusing an existing Call Studio client window cleanly (avoiding /voice-room tabs)
  for (const client of preferredClients) {
    if (action !== "reject" && typeof client.focus === "function") {
      try {
        await client.focus();
      } catch {
        // Ignore focus restriction
      }
    }
    try {
      client.postMessage({
        type: "callbuddy:notification-action",
        callId,
        action,
      });
      if (action === "reject" || typeof client.focus === "function") {
        return;
      }
    } catch {
      // Fall back to opening window below
    }
  }

  recordColdStartAction(callId, action);
  if (typeof self.clients.openWindow === "function") {
    try {
      await self.clients.openWindow(targetPath);
    } catch {
      pendingColdStartActions.delete(callId.toLowerCase());
    }
  }
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  event.waitUntil(handlePushEvent(event));
});

self.addEventListener("message", (event) => {
  if (!self?.location?.origin || !event?.origin || event.origin !== self.location.origin) {
    return;
  }
  if (!event.source || !isCallStudioWindowClient(event.source)) {
    return;
  }
  const msg = event?.data;
  if (!msg || typeof msg !== "object" || msg.type !== "callbuddy:claim-notification-action") {
    return;
  }
  const cleanCallId = isValidCallId(msg.callId) ? msg.callId.trim().toLowerCase() : "";
  if (!cleanCallId) return;
  let safeRequestId = "";
  if (msg.requestId !== undefined) {
    if (typeof msg.requestId !== "string" || !/^[a-zA-Z0-9_:-]{1,64}$/.test(msg.requestId.trim())) {
      return;
    }
    safeRequestId = msg.requestId.trim();
  }
  const replyPort =
    event.ports && event.ports[0] && typeof event.ports[0].postMessage === "function"
      ? event.ports[0]
      : null;
  try {
    const claimedAction = claimColdStartAction(cleanCallId);
    if (!claimedAction && !replyPort && !safeRequestId) return;

    const responsePayload = {
      type: "callbuddy:notification-action",
      ...(safeRequestId ? { requestId: safeRequestId } : {}),
      callId: cleanCallId,
      action: claimedAction || "focus",
      claimed: Boolean(claimedAction),
    };
    if (replyPort) {
      replyPort.postMessage(responsePayload);
    } else {
      event.source?.postMessage?.(responsePayload);
    }
  } catch {
    // Ignore client message delivery failure cleanly
  } finally {
    try {
      replyPort?.close?.();
    } catch {
      // Ignore port close error cleanly
    }
  }
});

self.addEventListener("notificationclick", (event) => {
  event.waitUntil(handleNotificationClickEvent(event));
});

self.addEventListener("notificationclose", () => {
  // Intentional dismissal leaves call session intact until explicit accept/reject/expiry
});
