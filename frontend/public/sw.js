/* CallBuddy AI Service Worker (Phase 10.2)
 * Scoped strictly to incoming call push alerts and safe authenticated page handoff.
 * Never caches private API responses and never stores raw authentication tokens.
 */

const CALL_NOTIFICATION_TAG_PREFIX = "callbuddy-call-";

function isValidCallId(callId) {
  return typeof callId === "string" && /^[a-f0-9]{24}$/i.test(callId.trim());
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
      icon: "/favicon.svg",
      badge: "/favicon.svg",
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
  if (!callId || !self.registration?.getNotifications) return;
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
      icon: "/favicon.svg",
      badge: "/favicon.svg",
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
      (c) => c.focused && c.visibilityState === "visible"
    );
    if (hasFocusedVisibleClient) {
      return;
    }
  }

  const { title, options } = buildIncomingNotificationOptions(payload);
  await self.registration.showNotification(title, options);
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
    if (windowClients.length > 0) {
      const target = windowClients.find((c) => c.focused) || windowClients[0];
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

  // When launching a new tab/window, open focus-only URL so URL parameters never auto-accept/reject a call
  const targetPath = `/?view=calls&incomingCallId=${encodeURIComponent(callId)}`;

  if (!self.clients?.matchAll) return;
  const windowClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });

  // Prefer messaging and focusing an existing authenticated client window cleanly
  for (const client of windowClients) {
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

  if (typeof self.clients.openWindow === "function") {
    await self.clients.openWindow(targetPath);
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

self.addEventListener("notificationclick", (event) => {
  event.waitUntil(handleNotificationClickEvent(event));
});

self.addEventListener("notificationclose", () => {
  // Intentional dismissal leaves call session intact until explicit accept/reject/expiry
});
