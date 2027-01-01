const dns = require("node:dns");
const net = require("node:net");
const mongoose = require("mongoose");
const webPush = require("web-push");
const PushSubscription = require("../models/PushSubscription");
const AiCallPreferences = require("../models/AiCallPreferences");
const { DEVICE_PLATFORMS } = require("../models/Device");
const {
  hasDangerousKeys,
  isPlainObject,
  validateObjectId,
  withScheduleLocks,
} = require("./aiCallLocks");
const { isValidDeviceId } = require("./devices");

const PLATFORM_SET = new Set(DEVICE_PLATFORMS);
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+={0,2}$/;
const UNPADDED_BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;
const MAX_PUSH_SUBSCRIPTIONS_PER_USER = 20;
const PUSH_DEDUPE_CACHE_LIMIT = 500;
const DEFAULT_PUSH_SEND_TIMEOUT_MS = 10_000;

function getEffectiveAuthFailureCount(sub) {
  if (sub?.authFailureCount !== undefined && sub?.authFailureCount !== null) {
    return Number(sub.authFailureCount || 0);
  }
  if (sub?.lastFailureCode === 401 || sub?.lastFailureCode === 403) {
    return Number(sub?.failureCount || 0);
  }
  return 0;
}

const ALLOWED_PUSH_EXACT_HOSTS = new Set([
  "fcm.googleapis.com",
  "android.googleapis.com",
  "updates.push.services.mozilla.com",
  "push.services.mozilla.com",
  "push.apple.com",
]);

const ALLOWED_PUSH_SUFFIXES = [
  ".notify.windows.com",
  ".push.apple.com",
  ".push.samsungosp.com",
  ".push.services.mozilla.com",
];

function isPublicIpv4(ip) {
  const parts = String(ip).split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return false;
  const nums = parts.map((n) => Number(n));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = nums;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && c === 0) return false;
  if (a === 192 && b === 0 && c === 2) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;
  return true;
}

function extractEmbeddedIpv4FromIpv6(lower) {
  const mappedDotted = lower.match(/^(?:::ffff:|::|64:ff9b::)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (mappedDotted) {
    return mappedDotted[1];
  }
  const mappedHex = lower.match(/^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = Number.parseInt(mappedHex[1], 16);
    const lo = Number.parseInt(mappedHex[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

function canonicalizeIpv6(raw) {
  try {
    return new URL(`http://[${raw}]`).hostname.slice(1, -1);
  } catch {
    return raw;
  }
}

function isPublicIpAddress(ip = "") {
  const raw = String(ip || "").trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (!raw) return false;
  const ver = net.isIP(raw);
  if (ver === 4) {
    return isPublicIpv4(raw);
  }
  if (ver === 6) {
    const canon = canonicalizeIpv6(raw);
    if (canon === "::" || canon === "::1") return false;
    const embedded = extractEmbeddedIpv4FromIpv6(canon);
    if (embedded) {
      return isPublicIpv4(embedded);
    }
    if (canon.startsWith("::ffff:") || canon.startsWith("64:ff9b:")) return false;
    if (/^fe[89ab][0-9a-f]:/i.test(canon)) return false;
    if (/^(fc|fd)[0-9a-f]{2}:/i.test(canon)) return false;
    if (/^ff[0-9a-f]{2}:/i.test(canon)) return false;
    if (canon.startsWith("100::") || canon.startsWith("2001:db8:")) return false;
    return true;
  }
  return false;
}

function isAllowedPushServiceHostname(hostname = "", env = process.env) {
  const lower = String(hostname || "").trim().toLowerCase().replace(/\.$/, "");
  if (!lower) return false;
  if (ALLOWED_PUSH_EXACT_HOSTS.has(lower)) return true;
  if (ALLOWED_PUSH_SUFFIXES.some((suffix) => lower.endsWith(suffix) && lower.length > suffix.length)) {
    return true;
  }
  const customHosts = String(env.PUSH_ALLOWED_HOSTS || "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return customHosts.includes(lower);
}

function isPrivateOrLocalHostname(hostname = "") {
  const lower = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!lower) return true;
  if (
    lower === "localhost" ||
    lower === "metadata.google.internal" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower.endsWith(".nip.io") ||
    lower.endsWith(".sslip.io") ||
    lower.endsWith(".xip.io")
  ) {
    return true;
  }
  if (net.isIP(lower) !== 0) {
    return !isPublicIpAddress(lower);
  }
  return false;
}

function validatePushEndpointUrl(rawEndpoint, { env = process.env } = {}) {
  if (typeof rawEndpoint !== "string") return null;
  const trimmed = rawEndpoint.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.port && parsed.port !== "443") {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    const cleanHost = parsed.hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(cleanHost) !== 0 || isPrivateOrLocalHostname(cleanHost)) {
      return null;
    }
    if (!isAllowedPushServiceHostname(cleanHost, env)) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function validatePushSubscriptionPayload(body = {}, userAgent = "", { env = process.env } = {}) {
  if (!isPlainObject(body) || hasDangerousKeys(body)) {
    return { valid: false, error: "Invalid push subscription payload." };
  }

  const subObj = body.subscription;
  if (!isPlainObject(subObj) || hasDangerousKeys(subObj)) {
    return { valid: false, error: "Push subscription object is required." };
  }

  const endpoint = validatePushEndpointUrl(subObj.endpoint, { env });
  if (!endpoint) {
    return { valid: false, error: "A valid public HTTPS push endpoint URL is required." };
  }

  if (!isPlainObject(subObj.keys) || hasDangerousKeys(subObj.keys)) {
    return { valid: false, error: "Push subscription encryption keys are required." };
  }

  const p256dh = typeof subObj.keys.p256dh === "string" ? subObj.keys.p256dh.trim() : "";
  const auth = typeof subObj.keys.auth === "string" ? subObj.keys.auth.trim() : "";
  if (
    p256dh.length < 32 ||
    p256dh.length > 256 ||
    !BASE64URL_REGEX.test(p256dh) ||
    auth.length < 12 ||
    auth.length > 128 ||
    !BASE64URL_REGEX.test(auth)
  ) {
    return { valid: false, error: "Invalid push subscription key encoding." };
  }

  const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
  if (!isValidDeviceId(deviceId)) {
    return { valid: false, error: "Valid deviceId is required for push registration." };
  }

  const platform =
    typeof body.platform === "string" && body.platform.trim()
      ? body.platform.trim().toLowerCase()
      : "web";
  if (!PLATFORM_SET.has(platform)) {
    return { valid: false, error: "Unsupported device platform." };
  }

  let expiresAt = null;
  if (subObj.expirationTime !== undefined && subObj.expirationTime !== null) {
    const expMs = Number(subObj.expirationTime);
    if (!Number.isFinite(expMs) || expMs <= 0) {
      return { valid: false, error: "Invalid push expirationTime." };
    }
    expiresAt = new Date(expMs);
  }

  const safeUa =
    typeof userAgent === "string"
      ? userAgent.replace(/[\r\n]+/g, " ").trim().slice(0, 200)
      : "";

  return {
    valid: true,
    value: {
      deviceId,
      platform,
      endpoint,
      keys: { p256dh, auth },
      expiresAt,
      userAgent: safeUa,
    },
  };
}

function getSafePushSubscription(doc) {
  let endpointOrigin = "";
  try {
    endpointOrigin = new URL(doc.endpoint).origin;
  } catch {
    endpointOrigin = "";
  }
  return {
    id: doc._id ? String(doc._id) : null,
    deviceId: doc.deviceId,
    platform: doc.platform,
    endpointOrigin,
    active: Boolean(doc.active),
    expiresAt: doc.expiresAt ? new Date(doc.expiresAt).toISOString() : null,
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
  };
}

function resolveVapidConfig(env = process.env) {
  const publicKey = String(env.VAPID_PUBLIC_KEY || "").trim();
  const privateKey = String(env.VAPID_PRIVATE_KEY || "").trim();
  const subject = String(env.VAPID_SUBJECT || "").trim();

  if (!publicKey && !privateKey && !subject) {
    return { configured: false, reason: "unset", publicKey: null, privateKey: null, subject: null };
  }
  if (!publicKey || !privateKey || !subject) {
    return { configured: false, reason: "incomplete", publicKey: null, privateKey: null, subject: null };
  }

  let validSubject = false;
  if (subject.startsWith("mailto:")) {
    const emailPart = subject.slice("mailto:".length);
    validSubject = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailPart);
  } else if (subject.startsWith("https://")) {
    try {
      const parsed = new URL(subject);
      validSubject =
        parsed.protocol === "https:" &&
        Boolean(parsed.hostname) &&
        !isPrivateOrLocalHostname(parsed.hostname);
    } catch {
      validSubject = false;
    }
  }

  const formatValid =
    UNPADDED_BASE64URL_REGEX.test(publicKey) &&
    UNPADDED_BASE64URL_REGEX.test(privateKey);
  const pubBytes = formatValid ? Buffer.from(publicKey, "base64url") : null;
  const privBytes = formatValid ? Buffer.from(privateKey, "base64url") : null;
  const lengthsValid = Boolean(pubBytes && privBytes && pubBytes.length >= 65 && privBytes.length >= 32);

  if (!validSubject || !formatValid || !lengthsValid) {
    return { configured: false, reason: "invalid_format", publicKey: null, privateKey: null, subject: null };
  }

  return {
    configured: true,
    reason: "ok",
    publicKey,
    privateKey,
    subject,
  };
}

function createWebPushService({
  env = process.env,
  webPushLib = webPush,
  PushSubscriptionModel = PushSubscription,
  AiCallPreferencesModel = AiCallPreferences,
  verifyDeviceOwnedByUser = null,
  dnsLookupFn = (hostname, opts) => dns.promises.lookup(hostname, opts),
  nowFn = () => Date.now(),
  logger = console,
} = {}) {
  const sentIncomingCallIds = new Set();
  const sentTerminalCallKeys = new Set();

  function trackBounded(set, key) {
    set.add(key);
    if (set.size > PUSH_DEDUPE_CACHE_LIMIT) {
      set.delete(set.values().next().value);
    }
  }

  function getVapidStatus() {
    const cfg = resolveVapidConfig(env);
    return {
      configured: cfg.configured,
      publicKey: cfg.publicKey,
      reason: cfg.reason,
    };
  }

  function getVapidDetailsOrNull() {
    const cfg = resolveVapidConfig(env);
    if (!cfg.configured) return null;
    return {
      subject: cfg.subject,
      publicKey: cfg.publicKey,
      privateKey: cfg.privateKey,
    };
  }

  async function upsertSubscription({ userId, body, userAgent = "" }) {
    const cleanUserId = validateObjectId(userId);
    if (!cleanUserId) {
      return { ok: false, statusCode: 401, code: "UNAUTHENTICATED", error: "Authentication required." };
    }

    const validation = validatePushSubscriptionPayload(body, userAgent, { env });
    if (!validation.valid) {
      return { ok: false, statusCode: 400, code: "INVALID_PUSH_SUBSCRIPTION", error: validation.error };
    }

    const { deviceId, platform, endpoint, keys, expiresAt, userAgent: safeUa } = validation.value;
    if (typeof verifyDeviceOwnedByUser === "function") {
      const owned = await verifyDeviceOwnedByUser({ userId: cleanUserId, deviceId });
      if (!owned) {
        return {
          ok: false,
          statusCode: 403,
          code: "DEVICE_NOT_REGISTERED",
          error: "Device is not actively registered to this account.",
        };
      }
    }

    return withScheduleLocks([`push_sub:${cleanUserId}:${deviceId}`], async () => {
      const existing = await PushSubscriptionModel.findOne({ endpoint });
      if (existing && existing.active !== false && String(existing.userId) !== cleanUserId) {
        return {
          ok: false,
          statusCode: 409,
          code: "PUSH_ENDPOINT_IN_USE",
          error: "Push subscription endpoint is currently registered to another account.",
        };
      }

      const saved = await PushSubscriptionModel.findOneAndUpdate(
        {
          endpoint,
          $or: [{ userId: cleanUserId }, { active: false }],
        },
        {
          $set: {
            userId: cleanUserId,
            deviceId,
            platform,
            endpoint,
            keys,
            expiresAt,
            userAgent: safeUa,
            active: true,
            lastFailureCode: null,
            failureCount: 0,
            authFailureCount: 0,
          },
          $setOnInsert: {
            authFailureVersion: 0,
          },
        },
        { upsert: !existing, returnDocument: "after", runValidators: true }
      );
      if (!saved) {
        return {
          ok: false,
          statusCode: 409,
          code: "PUSH_ENDPOINT_IN_USE",
          error: "Push subscription endpoint is currently registered to another account.",
        };
      }

      // Replace older endpoints belonging to the exact same (userId, deviceId) pair cleanly
      try {
        await PushSubscriptionModel.deleteMany({
          userId: cleanUserId,
          deviceId,
          _id: { $ne: saved._id },
          endpoint: { $ne: endpoint },
        });
      } catch {
        // Non-fatal cleanup
      }

      // Enforce bounded per-user active subscription count without blocking current save
      try {
        const userSubs = await PushSubscriptionModel.find({ userId: cleanUserId, active: true })
          .sort({ updatedAt: -1 })
          .select("_id")
          .lean();
        if (Array.isArray(userSubs) && userSubs.length > MAX_PUSH_SUBSCRIPTIONS_PER_USER) {
          const pruneIds = userSubs.slice(MAX_PUSH_SUBSCRIPTIONS_PER_USER).map((s) => s._id);
          await PushSubscriptionModel.deleteMany({ _id: { $in: pruneIds }, userId: cleanUserId });
        }
      } catch {
        // Non-fatal pruning
      }

      return { ok: true, subscription: getSafePushSubscription(saved) };
    });
  }

  async function removeSubscription({ userId, endpoint = "", deviceId = "" }) {
    const cleanUserId = validateObjectId(userId);
    if (!cleanUserId) {
      return { ok: false, statusCode: 401, code: "UNAUTHENTICATED", error: "Authentication required." };
    }

    const cleanEndpoint = typeof endpoint === "string" ? endpoint.trim() : "";
    const cleanDeviceId = typeof deviceId === "string" ? deviceId.trim() : "";
    if (!cleanEndpoint && !cleanDeviceId) {
      return {
        ok: false,
        statusCode: 400,
        code: "INVALID_PUSH_UNSUBSCRIBE",
        error: "Either endpoint or deviceId is required.",
      };
    }

    const filter = {
      userId: cleanUserId,
      ...(cleanEndpoint ? { endpoint: cleanEndpoint } : {}),
      ...(!cleanEndpoint && cleanDeviceId ? { deviceId: cleanDeviceId } : {}),
    };
    const res = await PushSubscriptionModel.deleteMany(filter);
    return { ok: true, deletedCount: Number(res?.deletedCount || 0) };
  }

  function buildIncomingNotificationPayload(safeCall) {
    const isAi = safeCall.callerType === "ai";
    // Strictly omit any private AI instructions, prompts, transcripts, or internal metadata
    return {
      type: "incoming_call",
      callId: String(safeCall.id),
      callerType: isAi ? "ai" : "human",
      callerName: isAi
        ? safeCall.aiAgent?.displayName || "CallBuddy AI"
        : safeCall.caller?.name || safeCall.caller?.displayTag || "CallBuddy User",
      callerTag: isAi ? "@callbuddy" : safeCall.caller?.displayTag || "",
      sponsorTag: isAi ? safeCall.onBehalfOf?.displayTag || null : null,
      initiatedAt: safeCall.initiatedAt || null,
      expiresAt: safeCall.expiresAt || null,
      url: `/?view=calls&incomingCallId=${encodeURIComponent(String(safeCall.id))}`,
    };
  }

  function buildTerminalNotificationPayload(safeCall, status, reason = "") {
    return {
      type: "call_ended",
      callId: String(safeCall.id),
      status: String(status || safeCall.status || "ended"),
      reason: String(reason || safeCall.endReason || ""),
    };
  }

  async function dispatchPayloadToUser({ userId, payloadObj, ttlSeconds = 30, deviceId = "" }) {
    const vapidDetails = getVapidDetailsOrNull();
    if (!vapidDetails) {
      return { configured: false, attempted: 0, sent: 0, removed: 0, failed: 0 };
    }
    const cleanUserId = validateObjectId(userId);
    if (!cleanUserId) {
      return { configured: true, attempted: 0, sent: 0, removed: 0, failed: 0 };
    }

    const cleanDeviceId = typeof deviceId === "string" && isValidDeviceId(deviceId.trim())
      ? deviceId.trim()
      : "";
    const nowDate = new Date(nowFn());
    const subs = await PushSubscriptionModel.find({
      userId: cleanUserId,
      ...(cleanDeviceId ? { deviceId: cleanDeviceId } : {}),
      active: true,
      $or: [{ expiresAt: null }, { expiresAt: { $gt: nowDate } }],
    })
      .limit(MAX_PUSH_SUBSCRIPTIONS_PER_USER)
      .lean();

    if (!Array.isArray(subs) || subs.length === 0) {
      return { configured: true, attempted: 0, sent: 0, removed: 0, failed: 0 };
    }

    const serialized = JSON.stringify(payloadObj);
    let sent = 0;
    let removed = 0;
    let failed = 0;

    await Promise.allSettled(
      subs.map(async (sub) => {
        try {
          const validEndpoint = validatePushEndpointUrl(sub.endpoint, { env });
          if (!validEndpoint) {
            failed += 1;
            return;
          }
          if (typeof dnsLookupFn === "function") {
            const parsedUrl = new URL(validEndpoint);
            const records = await dnsLookupFn(parsedUrl.hostname, { all: true });
            const resolvedList = Array.isArray(records) ? records : records ? [records] : [];
            if (
              resolvedList.length === 0 ||
              resolvedList.some((r) => !isPublicIpAddress(r?.address || ""))
            ) {
              failed += 1;
              return;
            }
          }
          const topicId =
            typeof payloadObj?.callId === "string" && /^[a-f0-9]{24}$/i.test(payloadObj.callId.trim())
              ? `cb_${payloadObj.callId.trim()}`
              : undefined;
          const capturedAuthFailureVersion =
            sub?.authFailureVersion !== undefined && sub?.authFailureVersion !== null
              ? Number(sub.authFailureVersion || 0)
              : 0;
          await webPushLib.sendNotification(
            {
              endpoint: validEndpoint,
              keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
            },
            serialized,
            {
              vapidDetails,
              TTL: Math.max(5, Math.min(120, Math.round(ttlSeconds))),
              urgency: "high",
              ...(topicId ? { topic: topicId } : {}),
              timeout: DEFAULT_PUSH_SEND_TIMEOUT_MS,
            }
          );
          sent += 1;
          // Guard against ABA and stale in-flight successes: only reset counters when
          // active is true and monotonic authFailureVersion still matches dispatch snapshot.
          // authFailureVersion itself is intentionally NEVER reset on success.
          const successResetFilter =
            capturedAuthFailureVersion === 0
              ? {
                  _id: sub._id,
                  userId: cleanUserId,
                  active: true,
                  $or: [{ authFailureVersion: null }, { authFailureVersion: 0 }],
                }
              : {
                  _id: sub._id,
                  userId: cleanUserId,
                  active: true,
                  authFailureVersion: capturedAuthFailureVersion,
                };
          await PushSubscriptionModel.updateOne(
            successResetFilter,
            {
              $set: {
                lastFailureCode: null,
                failureCount: 0,
                authFailureCount: 0,
                lastSuccessAt: new Date(nowFn()),
              },
            }
          ).catch(() => {});
        } catch (err) {
          const statusCode = Number(err?.statusCode || err?.status || 0);
          if (statusCode === 404 || statusCode === 410) {
            removed += 1;
            await PushSubscriptionModel.deleteOne({
              _id: sub._id,
              userId: cleanUserId,
            }).catch(() => {});
          } else {
            failed += 1;
            const effectiveStatusCode =
              Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599
                ? statusCode
                : 500;
            const isAuthError = effectiveStatusCode === 401 || effectiveStatusCode === 403;
            // Preserve legacy auth-failure count when authFailureCount is missing on a doc
            // whose lastFailureCode was already 401/403 so blocked/near-blocked legacy docs
            // never restart their auth-failure streak from 1 or lose blocked state on 429/5xx.
            const effectiveAuthBaseExpr = {
              $ifNull: [
                "$authFailureCount",
                {
                  $cond: [
                    { $in: ["$lastFailureCode", [401, 403]] },
                    { $ifNull: ["$failureCount", 0] },
                    0,
                  ],
                },
              ],
            };
            const incrementedAuthExpr = { $add: [effectiveAuthBaseExpr, 1] };
            await PushSubscriptionModel.findOneAndUpdate(
              { _id: sub._id, userId: cleanUserId, active: true },
              [
                {
                  $set: {
                    lastFailureCode: effectiveStatusCode,
                    failureCount: { $add: [{ $ifNull: ["$failureCount", 0] }, 1] },
                    ...(isAuthError
                      ? {
                          authFailureCount: incrementedAuthExpr,
                          authFailureVersion: {
                            $add: [{ $ifNull: ["$authFailureVersion", 0] }, 1],
                          },
                          active: {
                            $cond: [
                              { $gte: [incrementedAuthExpr, 3] },
                              false,
                              "$active",
                            ],
                          },
                        }
                      : {
                          authFailureCount: effectiveAuthBaseExpr,
                          active: {
                            $cond: [
                              { $gte: [effectiveAuthBaseExpr, 3] },
                              false,
                              "$active",
                            ],
                          },
                        }),
                  },
                },
              ],
              { returnDocument: "after", updatePipeline: true }
            ).catch(() => null);
            logger?.warn?.(
              `Web Push delivery error (${statusCode || "network"}) for ${payloadObj.callId || payloadObj.type || "notification"}`
            );
          }
        }
      })
    );

    return { configured: true, attempted: subs.length, sent, removed, failed };
  }

  async function getUserPushDiagnostics({ userId, deviceId = "" }) {
    const cleanUserId = validateObjectId(userId);
    if (!cleanUserId) {
      return { ok: false, statusCode: 401, code: "UNAUTHENTICATED", error: "Authentication required." };
    }
    let cleanDeviceId = "";
    if (deviceId !== undefined && deviceId !== null && deviceId !== "") {
      if (typeof deviceId !== "string" || !isValidDeviceId(deviceId.trim())) {
        return { ok: false, statusCode: 400, code: "INVALID_DEVICE_ID", error: "Invalid deviceId format." };
      }
      cleanDeviceId = deviceId.trim();
    }

    const cfg = resolveVapidConfig(env);
    const nowDate = new Date(nowFn());
    const subs = await PushSubscriptionModel.find({
      userId: cleanUserId,
      active: true,
      $or: [{ expiresAt: null }, { expiresAt: { $gt: nowDate } }],
    })
      .sort({ updatedAt: -1 })
      .limit(MAX_PUSH_SUBSCRIPTIONS_PER_USER)
      .select("_id deviceId lastFailureCode failureCount authFailureCount authFailureVersion updatedAt")
      .lean();
    const list = Array.isArray(subs) ? subs : [];
    const scopedList = cleanDeviceId
      ? list.filter((s) => String(s.deviceId || "") === cleanDeviceId)
      : list;
    const deviceSubscribed = cleanDeviceId ? scopedList.length > 0 : list.length > 0;
    const latestFailureSub = scopedList.find(
      (s) => s.lastFailureCode !== null && s.lastFailureCode !== undefined
    );
    const maxFailureCount = scopedList.reduce(
      (maxVal, s) => Math.max(maxVal, Number(s.failureCount || 0)),
      0
    );
    const maxAuthFailureCount = scopedList.reduce(
      (maxVal, s) => Math.max(maxVal, getEffectiveAuthFailureCount(s)),
      0
    );
    const maxAuthFailureVersion = scopedList.reduce(
      (maxVal, s) => Math.max(maxVal, Number(s.authFailureVersion || 0)),
      0
    );
    const deliveryOperational = Boolean(
      cfg.configured && scopedList.length > 0 && !latestFailureSub
    );
    return {
      ok: true,
      diagnostics: {
        vapidConfigured: cfg.configured,
        vapidReason: cfg.reason,
        publicKey: cfg.publicKey,
        subjectType: cfg.subject
          ? cfg.subject.startsWith("mailto:")
            ? "mailto"
            : "https"
          : null,
        activeSubscriptionCount: list.length,
        deviceSubscribed,
        lastFailureCode: latestFailureSub ? latestFailureSub.lastFailureCode : null,
        failureCount: maxFailureCount,
        authFailureCount: maxAuthFailureCount,
        authFailureVersion: maxAuthFailureVersion,
        deliveryOperational,
      },
    };
  }

  async function sendTestPushNotification({ userId, deviceId = "" }) {
    const cleanUserId = validateObjectId(userId);
    if (!cleanUserId) {
      return { ok: false, statusCode: 401, code: "UNAUTHENTICATED", error: "Authentication required." };
    }
    let cleanDeviceId = "";
    if (deviceId !== undefined && deviceId !== null && deviceId !== "") {
      if (typeof deviceId !== "string" || !isValidDeviceId(deviceId.trim())) {
        return { ok: false, statusCode: 400, code: "INVALID_DEVICE_ID", error: "Invalid deviceId format." };
      }
      cleanDeviceId = deviceId.trim();
    }
    const result = await dispatchPayloadToUser({
      userId: cleanUserId,
      deviceId: cleanDeviceId,
      ttlSeconds: 30,
      payloadObj: {
        type: "test_notification",
        sentAt: new Date(nowFn()).toISOString(),
        url: "/",
      },
    });
    return {
      ok: result.configured && result.sent > 0,
      ...result,
      deliveryOperational: Boolean(result.configured && result.sent > 0 && result.failed === 0),
    };
  }

  async function isIncomingPushEnabledForUser(userId, { strict = false } = {}) {
    const cleanUserId = validateObjectId(userId);
    if (!cleanUserId) {
      return false;
    }
    if (!AiCallPreferencesModel || (AiCallPreferencesModel === AiCallPreferences && mongoose.connection.readyState !== 1)) {
      if (strict) throw new Error("Call preferences unavailable");
      return false;
    }
    try {
      const pref = await AiCallPreferencesModel.findOne({ userId: cleanUserId })
        .select("inAppNotificationsEnabled")
        .lean();
      return !(pref && pref.inAppNotificationsEnabled === false);
    } catch (error) {
      if (strict) throw error;
      return false;
    }
  }

  async function hasActivePushSubscription(userId, { strict = false } = {}) {
    if (!getVapidDetailsOrNull() || !PushSubscriptionModel) {
      return false;
    }
    const cleanUserId = validateObjectId(userId);
    if (!cleanUserId) {
      return false;
    }
    try {
      const nowDate = new Date(nowFn());
      const subs = await PushSubscriptionModel.find({
        userId: cleanUserId,
        active: true,
        $or: [{ expiresAt: null }, { expiresAt: { $gt: nowDate } }],
      })
        .limit(MAX_PUSH_SUBSCRIPTIONS_PER_USER)
        .lean();
      if (!Array.isArray(subs) || subs.length === 0) {
        return false;
      }
      return subs.some((sub) => {
        const isPermanentAuthBlocked = getEffectiveAuthFailureCount(sub) >= 3;
        return !isPermanentAuthBlocked && Boolean(validatePushEndpointUrl(sub?.endpoint, { env }));
      });
    } catch (error) {
      if (strict) throw error;
      return false;
    }
  }

  async function isUserPushReachable(userId, options) {
    const cleanUserId = validateObjectId(userId);
    if (!cleanUserId) {
      return false;
    }
    if (!(await hasActivePushSubscription(cleanUserId, options))) return false;
    return isIncomingPushEnabledForUser(cleanUserId, options);
  }

  async function sendIncomingCallPush({ call }) {
    if (!call?.id || !call?.calleeId) {
      return { configured: Boolean(getVapidDetailsOrNull()), attempted: 0, sent: 0, deduplicated: false };
    }
    if (!(await isIncomingPushEnabledForUser(call.calleeId))) {
      return {
        configured: Boolean(getVapidDetailsOrNull()),
        attempted: 0,
        sent: 0,
        suppressedByPreferences: true,
      };
    }
    const callKey = String(call.id);
    if (sentIncomingCallIds.has(callKey)) {
      return { configured: Boolean(getVapidDetailsOrNull()), attempted: 0, sent: 0, deduplicated: true };
    }
    trackBounded(sentIncomingCallIds, callKey);

    const expMs = call.expiresAt ? Date.parse(call.expiresAt) : NaN;
    const ttlSeconds = Number.isFinite(expMs)
      ? Math.max(5, Math.ceil((expMs - nowFn()) / 1000))
      : 35;

    return dispatchPayloadToUser({
      userId: call.calleeId,
      payloadObj: buildIncomingNotificationPayload(call),
      ttlSeconds,
    });
  }

  async function sendTerminalCallPush({ call, status, reason = "" }) {
    if (!call?.id || !call?.calleeId) {
      return { configured: Boolean(getVapidDetailsOrNull()), attempted: 0, sent: 0 };
    }
    const dedupeKey = `${String(call.id)}:${String(status || call.status || "ended")}`;
    if (sentTerminalCallKeys.has(dedupeKey)) {
      return { configured: Boolean(getVapidDetailsOrNull()), attempted: 0, sent: 0, deduplicated: true };
    }
    trackBounded(sentTerminalCallKeys, dedupeKey);

    return dispatchPayloadToUser({
      userId: call.calleeId,
      payloadObj: buildTerminalNotificationPayload(call, status, reason),
      ttlSeconds: 30,
    });
  }

  return {
    getVapidStatus,
    getUserPushDiagnostics,
    isIncomingPushEnabledForUser,
    hasActivePushSubscription,
    isUserPushReachable,
    upsertSubscription,
    removeSubscription,
    sendIncomingCallPush,
    sendTerminalCallPush,
    sendTestPushNotification,
  };
}

module.exports = {
  MAX_PUSH_SUBSCRIPTIONS_PER_USER,
  isPublicIpAddress,
  isAllowedPushServiceHostname,
  validatePushEndpointUrl,
  validatePushSubscriptionPayload,
  getSafePushSubscription,
  resolveVapidConfig,
  createWebPushService,
};
