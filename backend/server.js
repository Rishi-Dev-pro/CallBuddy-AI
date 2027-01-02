// Workaround for Node.js 24 SRV DNS resolution issue on Windows.
// Remove after migrating to Node 22 LTS if no longer needed.
const dns = require("node:dns");

dns.setServers([
  "1.1.1.1",
  "8.8.8.8",
]);


const express = require("express");
const cors = require("cors");
const fs = require("fs");
const http = require("http");
const https = require("https");
const path = require("path");
const crypto = require("crypto");
const { Server } = require("socket.io");
const OpenAI = require("openai");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");

const Session = require("./models/Session");
const User = require("./models/User");
const VoiceRoom = require("./models/VoiceRoom");
const Device = require("./models/Device");
const CallSession = require("./models/CallSession");
const ScheduledAiCall = require("./models/ScheduledAiCall");
const AiCallPreferences = require("./models/AiCallPreferences");
const { seedNewUserDefaultPreferences } = require("./services/aiCallPreferences");
const AiCallTranscript = require("./models/AiCallTranscript");
const UserMemory = require("./models/UserMemory");
const UserMemoryPreferences = require("./models/UserMemoryPreferences");
const AiAction = require("./models/AiAction");
const PushSubscription = require("./models/PushSubscription");
const { createSpeechProvider } = require("./services/speechProvider");
const { createVoiceRoomAudioPipeline } = require("./services/voiceRoomAudioPipeline");
const {
  createVoiceRoomAiReply,
  shouldCallBuddyReply: shouldCallBuddyReplyFromMemory,
} = require("./services/voiceRoomAi");
const { getLlmModel, formatLlmError } = require("./services/llmConfig");
const {
  formatPublicTag,
  validateTag,
  validateSearchQuery,
  buildTagSearchPrefixRegex,
  parseSearchLimit,
  generateAutoTagCandidate,
  isDuplicateKeyError,
} = require("./services/identity");
const {
  isValidDeviceId,
  validateDeviceRegistration,
  getSafeDevice,
  registerUserDevice,
} = require("./services/devices");
const { createPresenceRegistry } = require("./services/presenceRegistry");
const {
  DEFAULT_ACCEPTED_CALL_LEASE_MS,
  getSafeCallSession,
  validateInvitePayload,
  validateCallActionPayload,
  validateHangupPayload,
  parseCallHistoryQuery,
  expireTimedOutCallSessions,
  recoverOrphanedAcceptedCallSessions,
  renewAcceptedCallLeases,
  createCallInvitation,
  confirmCallMediaConnected,
  findRingingSessionsForUser,
  getPendingIncomingCallsForUser,
  abandonRingingSessionByDisconnect,
  acceptCallInvitation,
  rejectCallInvitation,
  cancelCallInvitation,
  cancelAiCallInvitation,
  hangupCallSession,
  authorizeCallSignaling,
  getUserCallHistory,
  getAuthorizedCallDetail,
} = require("./services/callSessions");
const {
  getIceServerConfig,
  validateSdpSignalPayload,
  validateIceCandidatePayload,
} = require("./services/webrtcSignaling");
const {
  migrateLegacyDefaultAiPreferences,
  recoverOrphanedAiCallsOnStartup,
} = require("./services/aiCallScheduler");
const { createAiCallWorker } = require("./services/aiCallWorker");
const { createAiCallsRouter } = require("./routes/aiCalls");
const { createMemoryRouter } = require("./routes/memory");
const { createActionsRouter } = require("./routes/actions");
const { createPushRouter } = require("./routes/push");
const { createWebPushService } = require("./services/webPushService");
const { createPersistentMemoryStore } = require("./services/memory/persistentMemoryStore");
const { createMemoryExtractor } = require("./services/memory/memoryExtractor");
const { createToolRegistry } = require("./services/tools/toolRegistry");
const {
  INTERACTIVE_CHAT_CHANNEL_POLICY,
  createConfirmationService,
  createToolPolicy,
  resolveToolConfirmationSecret,
} = require("./services/tools/toolPolicy");
const { createToolAuditLogger } = require("./services/tools/toolAuditLogger");
const { createToolOrchestrator } = require("./services/tools/toolOrchestrator");
const { registerBuiltinTools } = require("./services/tools/builtinTools");
const { createActionLifecycleService } = require("./services/tools/actionLifecycleService");
const { createAiMediaBridge } = require("./services/aiMediaBridge");
const { createAiMediaExecutor } = require("./services/aiMediaExecutor");
const { createCallLifecycleRuntime } = require("./services/callLifecycleRuntime");
const { createCentralIntelligence } = require("./services/intelligence");
const { createChatIntelligenceAdapter } = require("./services/adapters/chatIntelligenceAdapter");
const { buildInitialGreeting } = require("./services/intelligence/personalityIdentity");
const {
  hasUnsafeKeysRecursive,
  isPlainObjectStrict,
} = require("./services/intelligence/contracts");
const {
  redactSecrets,
  sanitizeMemoryItems,
  stripBoundaryTags,
  stripControlChars,
  truncateUtf16Safe,
} = require("./services/intelligence/safetyGuard");
const { logSafeError } = require("./services/safeLogger");

require("dotenv").config();

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error("FATAL: JWT_SECRET environment variable is missing.");
  process.exit(1);
}
if (
  process.env.NODE_ENV === "production" &&
  (JWT_SECRET === "callbuddy_dev_secret_change_this" || JWT_SECRET.length < 32)
) {
  console.error("FATAL: Insecure JWT_SECRET configured in production.");
  process.exit(1);
}

function createRoomToken({
  participantId,
  roomId,
  userId = null,
  isHost = false,
  name = "",
}) {
  return jwt.sign(
    {
      participantId,
      roomId: String(roomId),
      userId: userId ? String(userId) : null,
      isHost: Boolean(isHost),
      name,
      isGuest: !userId,
    },
    JWT_SECRET,
    { expiresIn: "24h" }
  );
}

function resolveServerTlsOptions(env = process.env) {
  const certFile = typeof env.SSL_CERT_FILE === "string" ? env.SSL_CERT_FILE.trim() : "";
  const keyFile = typeof env.SSL_KEY_FILE === "string" ? env.SSL_KEY_FILE.trim() : "";

  if (!certFile && !keyFile) {
    return null;
  }

  if (!certFile || !keyFile) {
    throw new Error("Both SSL_CERT_FILE and SSL_KEY_FILE must be set together to enable HTTPS.");
  }

  const resolvedCert = path.resolve(certFile);
  const resolvedKey = path.resolve(keyFile);

  if (!fs.existsSync(resolvedCert) || !fs.existsSync(resolvedKey)) {
    throw new Error("Configured SSL_CERT_FILE or SSL_KEY_FILE does not exist on disk.");
  }

  return {
    cert: fs.readFileSync(resolvedCert),
    key: fs.readFileSync(resolvedKey),
  };
}

const app = express();
const tlsOptions = resolveServerTlsOptions();
const isHttpsServer = Boolean(tlsOptions);
const server = tlsOptions ? https.createServer(tlsOptions, app) : http.createServer(app);

const HOST = (process.env.HOST || "").trim() || "0.0.0.0";
const PORT = process.env.PORT || 5000;

function parseAllowedOrigins(rawOrigins = process.env.CORS_ORIGINS || "") {
  return String(rawOrigins)
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

const allowedOrigins = parseAllowedOrigins();

function isOriginAllowed(origin, customAllowedOrigins = allowedOrigins) {
  if (!origin) return true;
  if (customAllowedOrigins.includes(origin)) return true;

  try {
    const { hostname, protocol } = new URL(origin);
    const isLocalhost = hostname === "localhost" || hostname === "127.0.0.1";
    const isCloudflareTunnel =
      process.env.NODE_ENV !== "production" &&
      protocol === "https:" &&
      (hostname === "trycloudflare.com" ||
        hostname.endsWith(".trycloudflare.com"));

    return isLocalhost || isCloudflareTunnel;
  } catch {
    return false;
  }
}

const io = new Server(server, {
  cors: {
    origin: (origin, callback) => {
      callback(isOriginAllowed(origin) ? null : new Error("Origin not allowed"), true);
    },
    methods: ["GET", "POST"],
  },
});

function hasAccountScope(claims) {
  return Boolean(claims?.userId && !claims.isGuest && !claims.roomId && !claims.participantId);
}

async function socketAuthMiddleware(socket, next) {
  try {
    const token =
      socket.handshake.auth?.token ||
      socket.handshake.auth?.roomToken ||
      (socket.handshake.headers?.authorization?.startsWith("Bearer ")
        ? socket.handshake.headers.authorization.slice(7)
        : null);

    if (!token) {
      return next(new Error("Authentication required for realtime connection"));
    }

    const decoded = jwt.verify(token, JWT_SECRET);
    socket.data.userId = decoded.userId || null;
    socket.data.participantId = decoded.participantId || null;
    socket.data.roomId = decoded.roomId || null;
    socket.data.isGuest = Boolean(decoded.isGuest);
    socket.data.auth = decoded;
    socket.data.deviceId = null;
    socket.data.devicePlatform = null;

    const rawDeviceId = socket.handshake.auth?.deviceId;
    if (
      rawDeviceId !== undefined &&
      rawDeviceId !== null &&
      (typeof rawDeviceId !== "string" || rawDeviceId.trim() !== "")
    ) {
      if (!hasAccountScope(socket.data)) {
        return next(new Error("Authenticated user account required for device binding"));
      }
      if (!isValidDeviceId(rawDeviceId)) {
        return next(new Error("Invalid device identifier"));
      }

      const trimmedDeviceId = rawDeviceId.trim();
      const device = await Device.findOne({ deviceId: trimmedDeviceId });
      if (!device || !device.isActive) {
        const error = new Error("Device is not registered for this account");
        error.data = { code: device ? "DEVICE_REVOKED" : "DEVICE_NOT_REGISTERED" };
        return next(error);
      }
      if (String(device.userId) !== String(socket.data.userId)) {
        return next(new Error("Device belongs to another account"));
      }

      socket.data.deviceId = device.deviceId;
      socket.data.devicePlatform = device.platform;
    }

    next();
  } catch {
    return next(new Error("Invalid or expired session token"));
  }
}

io.use(socketAuthMiddleware);


const groq = new OpenAI({
  apiKey: process.env.GROQ_API_KEY,
  baseURL: "https://api.groq.com/openai/v1",
});

const speechProvider = createSpeechProvider({ client: groq });
const persistentMemoryStore = createPersistentMemoryStore({
  UserMemoryModel: UserMemory,
  UserMemoryPreferencesModel: UserMemoryPreferences,
  UserModel: User,
  SessionModel: Session,
});
const memoryExtractor = createMemoryExtractor({
  groqClient: groq,
  persistentMemoryStore,
});
const toolAuditLogger = createToolAuditLogger();
let confirmationSigningSecret;
try {
  confirmationSigningSecret = resolveToolConfirmationSecret({
    explicitSecret: process.env.TOOL_CONFIRMATION_SECRET,
    jwtSecret: JWT_SECRET,
    nodeEnv: process.env.NODE_ENV,
  });
} catch {
  console.error("FATAL: Insecure TOOL_CONFIRMATION_SECRET configured in production.");
  process.exit(1);
}
const confirmationService = createConfirmationService({
  secret: confirmationSigningSecret,
});
const toolPolicy = createToolPolicy({
  confirmationService,
  channelPolicies: INTERACTIVE_CHAT_CHANNEL_POLICY,
});
const toolRegistry = createToolRegistry();
registerBuiltinTools({
  toolRegistry,
  toolPolicy,
  UserModel: User,
  SessionModel: Session,
  persistentMemoryStore,
  ScheduledAiCallModel: ScheduledAiCall,
  AiCallPreferencesModel: AiCallPreferences,
  onScheduleCancelled: (...args) => handleScheduledAiCallCancelled(...args),
  enableActionTools: true,
});
toolRegistry.freeze();
const actionLifecycleService = createActionLifecycleService({
  AiActionModel: AiAction,
  SessionModel: Session,
  UserModel: User,
  confirmationService,
  resolveSessionSummary: getSessionSummary,
  auditLogger: toolAuditLogger,
});
const toolOrchestrator = createToolOrchestrator({
  toolRegistry,
  toolPolicy,
  auditLogger: toolAuditLogger,
  actionLifecycleService,
});
actionLifecycleService.setToolExecutor(toolOrchestrator.executeToolCall);
const centralIntelligence = createCentralIntelligence({
  groqClient: groq,
  persistentMemoryStore,
  toolRegistry,
  toolPolicy,
  toolOrchestrator,
});
let voiceRoomAudioPipeline = null;
const apiRateLimits = new Map();
const callInviteRateLimits = new Map();
const callSignalRateLimits = new Map();
const SERVER_INSTANCE_ID = `cb_srv_${process.pid}_${crypto.randomBytes(4).toString("hex")}`;
const ownedAcceptedCallSessions = new Map();
// Discovery publishes names and tags only. An accepted human call is
// the only mutual relationship available here. Never persist observers.
let presenceRevision = 0;
function presenceAudience(userId) {
  const uid = String(userId);
  const audience = new Set([uid]);
  for (const call of ownedAcceptedCallSessions.values()) {
    if (call.callerType !== "human" || !(call.leaseUntil > Date.now())) continue;
    if (call.callerId === uid) audience.add(call.calleeId);
    if (call.calleeId === uid) audience.add(call.callerId);
  }
  return audience;
}

function emitPresenceUpdated(userId, status) {
  if (!userId || !status) return;
  const revision = ++presenceRevision;
  for (const observer of presenceAudience(userId)) {
    const event = { userId: String(userId), status, revision, updatedAt: new Date().toISOString() };
    const room = `user:${observer}`;
    const members = io.sockets.adapter.rooms.get(room);
    if (!members?.size) {
      io.to(room).emit("presence:updated", event);
      continue;
    }
    for (const id of members) {
      const socket = io.sockets.sockets.get(id);
      void checkDeviceBinding(socket).then(valid => {
        if (valid && !socket.disconnected && presenceAudience(userId).has(observer)) {
          socket.emit("presence:updated", event);
        }
      });
    }
  }
}

function syncCallPresenceForSession(sessionLike, inCall) {
  if (!sessionLike) return;
  const callId = sessionLike.id || sessionLike._id;
  if (!callId) return;
  const participantIds = [];
  if (sessionLike.callerType !== "ai" && sessionLike.callerId) {
    participantIds.push(String(sessionLike.callerId));
  }
  if (sessionLike.calleeId) {
    participantIds.push(String(sessionLike.calleeId));
  }
  for (const uid of new Set(participantIds)) {
    const res = presenceRegistry.setUserInCall(uid, String(callId), Boolean(inCall));
    if (res?.transitioned) {
      emitPresenceUpdated(res.userId, res.status);
    }
  }
}

const rawPresenceGrace = process.env.PRESENCE_DISCONNECT_GRACE_MS;
const presenceDisconnectGraceMs =
  typeof rawPresenceGrace === "string" && rawPresenceGrace.trim() !== "" && Number.isFinite(Number(rawPresenceGrace))
    ? Math.max(0, Math.min(Number(rawPresenceGrace), 120_000))
    : 20_000;

const presenceRegistry = createPresenceRegistry({
  disconnectGraceMs: presenceDisconnectGraceMs,
  onOfflineGraceExpired: (evt) => {
    emitPresenceUpdated(evt.userId, evt.status);
  },
});
const aiMediaBridge = createAiMediaBridge();
const webPushService = createWebPushService({
  verifyDeviceOwnedByUser: async ({ userId, deviceId }) => {
    const owned = await Device.findOne({ deviceId, userId, isActive: true }).select("_id").lean();
    return Boolean(owned);
  },
});
const callNotificationHooks = {
  onIncomingCall: ({ call }) => {
    void webPushService.sendIncomingCallPush({ call }).catch((err) => {
      logSafeError("Incoming call push dispatch error", err, {
        component: "server",
        operation: "pushIncomingCall",
      });
    });
  },
  onTerminalCall: ({ call, status, reason }) => {
    if (call?.id && status !== "accepted") {
      untrackAcceptedCallSession(call.id, call);
      callLifecycleRuntime?.clearCallRuntime?.(call.id);
    }
    void webPushService.sendTerminalCallPush({ call, status, reason }).catch((err) => {
      logSafeError("Terminal call push dispatch error", err, {
        component: "server",
        operation: "pushTerminalCall",
      });
    });
  },
};

function emitTerminalCallLifecycleEvent(eventName, evtPayload) {
  const safeCall = evtPayload?.call;
  if (!safeCall?.id) return;
  untrackAcceptedCallSession(safeCall.id, safeCall);
  if (safeCall.callerType === "ai") {
    if (eventName === "call:cancelled") {
      aiMediaBridge.notifyCancelled(evtPayload);
    } else if (eventName === "call:rejected") {
      aiMediaBridge.notifyRejected(evtPayload);
    } else {
      aiMediaBridge.notifyEnded(evtPayload);
    }
  }
  if (safeCall.callerId) {
    io.to(`user:${safeCall.callerId}`).emit(eventName, evtPayload);
  }
  if (safeCall.calleeId) {
    io.to(`user:${safeCall.calleeId}`).emit(eventName, evtPayload);
  }
  callNotificationHooks.onTerminalCall(evtPayload);
}

const callLifecycleRuntime = createCallLifecycleRuntime({
  presenceRegistry,
  findRingingSessionsForUser,
  abandonRingingSessionByDisconnect,
  getSafeCallSession,
  emitTerminalCallEvent: emitTerminalCallLifecycleEvent,
  isSocketConnected: (socketId) => Boolean(io?.sockets?.sockets?.has?.(socketId)),
  isCalleePushReachable: (uid) => webPushService.isUserPushReachable(uid, { strict: true }),
});

const {
  initIceRestartState,
  bindEndpoints,
  reconnectEndpoint,
  ownsEndpoint,
  endpointsLive,
  canConfirmMediaConnected,
  prepareSdpSignalEpoch,
  commitSdpSignalState,
  validateIceCandidateFence,
} = require("./services/callEndpoints");

function trackAcceptedCallSession(session, socket = null) {
  if (!session?._id || session.status !== "accepted") return;
  const endpoints = bindEndpoints(session, callLifecycleRuntime.getOutgoingEndpoint(session._id), socket);
  const parsedLease = session.activeLeaseExpiresAt
    ? new Date(session.activeLeaseExpiresAt).getTime()
    : NaN;
  ownedAcceptedCallSessions.set(String(session._id), {
    endpoints,
    leaseUntil: parsedLease,
    id: String(session._id),
    callerType: session.callerType === "ai" ? "ai" : "human",
    callerId: session.callerId ? String(session.callerId) : null,
    calleeId: session.calleeId ? String(session.calleeId) : null,
    offlineTicks: 0,
    ...initIceRestartState(),
  });
  syncCallPresenceForSession(session, true);
  return endpoints.callee.key;
}

function untrackAcceptedCallSession(callId, fallbackCall = null) {
  if (!callId && !fallbackCall) return;
  const normalizedId = callId ? String(callId) : String(fallbackCall?.id || fallbackCall?._id || "");
  const existing = normalizedId ? ownedAcceptedCallSessions.get(normalizedId) : null;
  if (normalizedId) {
    ownedAcceptedCallSessions.delete(normalizedId);
  }
  syncCallPresenceForSession(existing || fallbackCall, false);
}

function emitExpiredCallSessions(expiredSessions = []) {
  for (const session of expiredSessions || []) {
    const safeCall = getSafeCallSession(session);
    const payload = {
      call: safeCall,
      status: "missed",
      reason: safeCall.endReason || "timeout",
    };
    untrackAcceptedCallSession(safeCall.id, safeCall);
    callLifecycleRuntime.clearCallRuntime(safeCall.id);
    if (safeCall.callerType === "ai") {
      aiMediaBridge.notifyEnded(payload);
    }
    if (safeCall.callerId) {
      io.to(`user:${safeCall.callerId}`).emit("call:ended", payload);
    }
    if (safeCall.calleeId) {
      io.to(`user:${safeCall.calleeId}`).emit("call:ended", payload);
    }
    callNotificationHooks.onTerminalCall(payload);
  }
}

function emitRecoveredAcceptedCallSessions(recoveredSessions = []) {
  for (const session of recoveredSessions || []) {
    const safeCall = getSafeCallSession(session);
    const payload = {
      call: safeCall,
      status: "ended",
      reason: safeCall.endReason || "server_interrupted",
    };
    untrackAcceptedCallSession(safeCall.id, safeCall);
    callLifecycleRuntime.clearCallRuntime(safeCall.id);
    if (safeCall.callerType === "ai") {
      aiMediaBridge.notifyEnded(payload);
    }
    if (safeCall.callerId) {
      io.to(`user:${safeCall.callerId}`).emit("call:ended", payload);
    }
    if (safeCall.calleeId) {
      io.to(`user:${safeCall.calleeId}`).emit("call:ended", payload);
    }
    callNotificationHooks.onTerminalCall(payload);
  }
}

async function sweepExpiredCallInvitations({ force = false, now = new Date() } = {}) {
  if (!force && mongoose.connection.readyState !== 1) {
    return [];
  }
  try {
    const expiredSessions = await expireTimedOutCallSessions(now);
    emitExpiredCallSessions(expiredSessions);
    return expiredSessions;
  } catch (error) {
    logSafeError("Call expiration sweep error", error, { component: "server", operation: "sweepExpiredCallInvitations" });
    return [];
  }
}

async function sweepOrphanedAcceptedCallSessions({
  force = false,
  now = new Date(),
  excludeOwnerId = "",
} = {}) {
  if (!force && mongoose.connection.readyState !== 1) {
    return [];
  }
  try {
    const recoveredSessions = await recoverOrphanedAcceptedCallSessions({
      now,
      excludeOwnerId,
      localOwnerId: SERVER_INSTANCE_ID,
    });
    emitRecoveredAcceptedCallSessions(recoveredSessions);
    return recoveredSessions;
  } catch (error) {
    logSafeError("Orphaned accepted call sweep error", error, {
      component: "server",
      operation: "sweepOrphanedAcceptedCallSessions",
    });
    return [];
  }
}

async function renewOwnedAcceptedCallLeases({ force = false, now = new Date() } = {}) {
  if ((!force && mongoose.connection.readyState !== 1) || ownedAcceptedCallSessions.size === 0) {
    return { matchedCount: 0, modifiedCount: 0 };
  }
  const liveIds = [];
  for (const [callId, meta] of ownedAcceptedCallSessions.entries()) {
    const isLive =
      meta.callerType === "ai"
        ? aiMediaBridge.hasSession(callId)
        : endpointsLive(meta, now.getTime());
    if (isLive) {
      meta.offlineTicks = 0;
      liveIds.push(callId);
    } else {
      // Allow a bounded grace window (3 missed 15s ticks) for transient socket reconnects
      // without dropping tracking or renewing genuinely abandoned calls indefinitely.
      meta.offlineTicks = (meta.offlineTicks || 0) + 1;
      if (!meta.endpoints && meta.offlineTicks >= 4) {
        ownedAcceptedCallSessions.delete(callId);
      }
    }
  }
  if (liveIds.length === 0) {
    return { matchedCount: 0, modifiedCount: 0 };
  }
  try {
    const totals = { matchedCount: 0, modifiedCount: 0 };
    for (const id of liveIds) {
      const meta = ownedAcceptedCallSessions.get(id);
      if (!meta) continue;
      if (meta.callerType === "human") {
        const valid = await Promise.all(Object.values(meta.endpoints).map(e => checkDeviceBinding(e.socket)));
        if (!valid.every(Boolean) || !endpointsLive(meta, now.getTime())) continue;
      }
      const result = await renewAcceptedCallLeases({
        ownerId: SERVER_INSTANCE_ID, callIds: [id], leaseDurationMs: DEFAULT_ACCEPTED_CALL_LEASE_MS, now,
      });
      if (result.matchedCount) meta.leaseUntil = now.getTime() + DEFAULT_ACCEPTED_CALL_LEASE_MS;
      totals.matchedCount += result.matchedCount;
      totals.modifiedCount += result.modifiedCount;
    }
    return totals;
  } catch (error) {
    logSafeError("Renew accepted call leases error", error, {
      component: "server",
      operation: "renewOwnedAcceptedCallLeases",
    });
    return { matchedCount: 0, modifiedCount: 0 };
  }
}

setInterval(() => {
  void sweepExpiredCallInvitations();
  void sweepOrphanedAcceptedCallSessions();
}, 5000).unref();

setInterval(() => {
  void renewOwnedAcceptedCallLeases();
}, 15000).unref();

function checkCallInviteRate(userId) {
  const key = String(userId || "");
  if (!key) return false;
  const now = Date.now();
  const windowMs = Number(process.env.CALL_INVITE_RATE_WINDOW_MS || 60_000);
  const maxInvites = Number(process.env.CALL_INVITE_RATE_MAX || 10);
  const entry = callInviteRateLimits.get(key) || {
    count: 0,
    resetAt: now + windowMs,
  };

  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + windowMs;
  }

  entry.count += 1;
  callInviteRateLimits.set(key, entry);
  return entry.count <= maxInvites;
}

function checkCallSignalRate(userId) {
  const key = String(userId || "");
  if (!key) return false;
  const now = Date.now();
  const windowMs = 10_000;
  const maxSignals = Number(process.env.CALL_SIGNAL_RATE_MAX || 240);
  const entry = callSignalRateLimits.get(key) || {
    count: 0,
    resetAt: now + windowMs,
  };

  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + windowMs;
  }

  entry.count += 1;
  callSignalRateLimits.set(key, entry);
  return entry.count <= maxSignals;
}

function sweepStalePresenceSockets() {
  for (const socket of io.sockets.sockets.values()) {
    if (hasAccountScope(socket.data)) void checkDeviceBinding(socket);
  }
  const transitions = presenceRegistry.pruneStaleSockets((socketId) =>
    io.sockets.sockets.has(socketId)
  );
  for (const entry of transitions) {
    emitPresenceUpdated(entry.userId, entry.status || "offline");
  }
  return transitions;
}

setInterval(sweepStalePresenceSockets, 60000).unref();

// Periodic cleanup of expired rate limit entries to prevent memory leaks
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of apiRateLimits.entries()) {
    if (now > entry.resetAt) {
      apiRateLimits.delete(key);
    }
  }
  for (const [key, entry] of callInviteRateLimits.entries()) {
    if (now > entry.resetAt) {
      callInviteRateLimits.delete(key);
    }
  }
  for (const [key, entry] of callSignalRateLimits.entries()) {
    if (now > entry.resetAt) {
      callSignalRateLimits.delete(key);
    }
  }
}, 300000).unref();

function createOperationRateLimit({ windowMs = 60000, max = 20, message = "Rate limit exceeded. Please slow down." }) {
  const store = new Map();

  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of store.entries()) {
      if (now > entry.resetAt) {
        store.delete(key);
      }
    }
  }, 300000).unref();

  return (req, res, next) => {
    const key = req.userId ? `user:${req.userId}` : req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    const entry = store.get(key) || { count: 0, resetAt: now + windowMs };

    if (now > entry.resetAt) {
      entry.count = 0;
      entry.resetAt = now + windowMs;
    }

    entry.count += 1;
    store.set(key, entry);

    if (entry.count > max) {
      return res.status(429).json({ error: message });
    }

    next();
  };
}

async function findVoiceRoomByIdOrInvite(identifier) {
  if (typeof identifier !== "string") return null;
  const cleanIdentifier = identifier.trim();
  if (!cleanIdentifier) return null;
  const isObjectId = mongoose.Types.ObjectId.isValid(cleanIdentifier);
  const query = isObjectId
    ? { $or: [{ _id: cleanIdentifier }, { inviteCode: cleanIdentifier }] }
    : { inviteCode: cleanIdentifier };
  return VoiceRoom.findOne(query);
}

function securityHeaders(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), geolocation=(), payment=()");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  next();
}

function apiRateLimit(req, res, next) {
  if (!req.path.startsWith("/api/")) return next();

  const key = req.ip || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const windowMs = Number(process.env.API_RATE_WINDOW_MS || 60_000);
  const maxRequests = Number(process.env.API_RATE_MAX_REQUESTS || 180);
  const entry = apiRateLimits.get(key) || {
    count: 0,
    resetAt: now + windowMs,
  };

  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + windowMs;
  }

  entry.count += 1;
  apiRateLimits.set(key, entry);

  if (entry.count > maxRequests) {
    return res.status(429).json({
      error: "Too many requests. Please slow down and try again.",
    });
  }

  next();
}

app.use(
  cors({
    origin: (origin, callback) => {
      callback(isOriginAllowed(origin) ? null : new Error("Origin not allowed"), true);
    },
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
  })
);

app.use(securityHeaders);
app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || "8mb" }));
app.use(apiRateLimit);


/* =========================
   SOCKET.IO + WEBRTC SIGNALING
========================= */

async function checkDeviceBinding(socket) {
  if (!socket || socket.disconnected || !hasAccountScope(socket.data)) return false;
  const { deviceId, userId } = socket.data;
  if (socket.data.auth?.exp * 1000 <= Date.now()) {
    socket.disconnect?.(true);
    return false;
  }
  if (!deviceId || deviceId === `web_default:${userId}`) return true;
  try {
    const device = await Device.findOne({ deviceId });
    if (socket.disconnected || deviceId !== socket.data.deviceId) return false;
    if (device?.isActive && String(device.userId) === String(userId)) return true;
    socket.disconnect?.(true);
  } catch {
    return false;
  }
  return false;
}

function handleSocketConnection(socket) {
  const signalingRateLimits = [];

  function normalizePresenceActivity(rawActivity) {
    if (typeof rawActivity !== "string") return null;
    const cleaned = rawActivity.trim().toLowerCase();
    if (cleaned === "active" || cleaned === "away") {
      return cleaned;
    }
    return null;
  }

  function bindAuthenticatedSocketPresence(
    targetSocket,
    resolvedDeviceId,
    resolvedPlatform,
    resolvedActivity = null
  ) {
    if (!hasAccountScope(targetSocket.data) || targetSocket.disconnected) {
      return null;
    }

    const userIdStr = String(targetSocket.data.userId);
    const registration = presenceRegistry.registerConnection({
      userId: userIdStr,
      deviceId: resolvedDeviceId,
      platform: resolvedPlatform || "web",
      socketId: targetSocket.id,
      activity: resolvedActivity,
    });

    if (!registration) return null;

    targetSocket.data.presenceSeq = registration.connectionSeq;
    targetSocket.data.deviceId = registration.deviceId;
    targetSocket.data.devicePlatform = registration.platform;
    targetSocket.data.presenceActivity = registration.activity || "active";

    targetSocket.join(`user:${userIdStr}`);


    const presenceSnapshot = presenceRegistry.getUserPresence(userIdStr);
    targetSocket.emit("presence:state", {
      userId: userIdStr,
      status: presenceSnapshot.status,
      activeDeviceCount: presenceSnapshot.activeDeviceCount,
      activeSocketCount: presenceSnapshot.activeSocketCount,
    });

    if (registration.transitioned) {
      emitPresenceUpdated(userIdStr, presenceSnapshot.status);
    }

    if (resolvedDeviceId && !resolvedDeviceId.startsWith("web_default:")) {
      Device.updateOne(
        { deviceId: resolvedDeviceId, userId: targetSocket.data.userId },
        { $set: { lastSeenAt: new Date() } }
      ).catch(() => {});
    }

    return registration;
  }

  if (hasAccountScope(socket.data) && !socket.handshake?.auth?.roomId) {
    const initialActivity = normalizePresenceActivity(socket.handshake?.auth?.activity) || "active";
    bindAuthenticatedSocketPresence(
      socket,
      socket.data.deviceId || null,
      socket.data.devicePlatform || "web",
      initialActivity
    );
  }

  function checkSignalingRate() {
    const now = Date.now();
    while (signalingRateLimits.length > 0 && now - signalingRateLimits[0] > 10000) {
      signalingRateLimits.shift();
    }
    if (signalingRateLimits.length > 120) {
      return false;
    }
    signalingRateLimits.push(now);
    return true;
  }

  socket.on("presence:register", async (payload, callback) => {
    const respond = typeof callback === "function" ? callback : () => {};

    if (!hasAccountScope(socket.data)) {
      return respond({
        ok: false,
        error: "Authentication required for device presence.",
      });
    }

    if (socket.disconnected) {
      return respond({
        ok: false,
        error: "Session disconnected.",
      });
    }

    if (!checkSignalingRate()) {
      return respond({
        ok: false,
        error: "Too many realtime requests. Please wait a moment.",
      });
    }

    const rawDeviceId = payload?.deviceId;
    if (!isValidDeviceId(rawDeviceId)) {
      return respond({
        ok: false,
        error: "Invalid device identifier.",
      });
    }

    try {
      const device = await Device.findOne({ deviceId: rawDeviceId.trim() });
      if (socket.disconnected) {
        return respond({
          ok: false,
          error: "Session disconnected.",
        });
      }
      if (!device || !device.isActive) {
        return respond({
          ok: false,
          error: "Device is not registered for this account.",
        });
      }

      if (String(device.userId) !== String(socket.data.userId)) {
        return respond({
          ok: false,
          error: "This device identifier belongs to another account.",
        });
      }

      const explicitActivity = normalizePresenceActivity(payload?.activity);
      const reg = bindAuthenticatedSocketPresence(
        socket,
        device.deviceId,
        device.platform,
        explicitActivity || socket.data.presenceActivity || null
      );
      callLifecycleRuntime.markCalleeConnected(socket.data.userId);
      const snapshot = presenceRegistry.getUserPresence(socket.data.userId);
      return respond({
        ok: Boolean(reg),
        userId: String(socket.data.userId),
        deviceId: device.deviceId,
        platform: device.platform,
        status: snapshot.status,
        activeDeviceCount: snapshot.activeDeviceCount,
      });
    } catch (error) {
      logSafeError("Presence register error", error, { component: "server", operation: "presence:register" });
      return respond({
        ok: false,
        error: "Could not associate device with session.",
      });
    }
  });

  let activityTimestamps = [];
  function checkActivityRate() {
    const now = Date.now();
    activityTimestamps = activityTimestamps.filter((ts) => now - ts < 10_000);
    if (activityTimestamps.length >= 20) {
      return false;
    }
    activityTimestamps.push(now);
    return true;
  }

  socket.on("presence:activity", (payload = {}, callback) => {
    const respond = typeof callback === "function" ? callback : () => {};
    if (!hasAccountScope(socket.data) || socket.disconnected) {
      return respond({ ok: false, error: "Authentication required." });
    }
    const rawState = normalizePresenceActivity(payload?.state);
    if (!rawState) {
      return respond({ ok: false, code: "INVALID_STATE", error: "State must be 'active' or 'away'." });
    }
    if (socket.data.presenceActivity === rawState) {
      const snap = presenceRegistry.getUserPresence(socket.data.userId);
      return respond({ ok: true, status: snap.status, deduplicated: true });
    }
    if (!checkActivityRate()) {
      return respond({ ok: false, code: "RATE_LIMITED", error: "Too many activity updates." });
    }
    const res = presenceRegistry.setSocketActivity(socket.id, rawState);
    if (!res) {
      return respond({ ok: false, error: "Socket presence not registered." });
    }
    socket.data.presenceActivity = rawState;
    if (res.transitioned) {
      emitPresenceUpdated(res.userId, res.status);
    }
    return respond({ ok: true, status: res.status });
  });

  socket.on("presence:query", async (payload = {}, callback) => {
    const respond = typeof callback === "function" ? callback : () => {};
    if (!hasAccountScope(socket.data) || socket.disconnected) {
      return respond({ ok: false, error: "Authentication required." });
    }
    if (!checkActivityRate()) {
      return respond({ ok: false, code: "RATE_LIMITED", error: "Too many realtime requests." });
    }
    if (!await checkDeviceBinding(socket)) return respond({ ok: false, error: "Device unavailable." });
    const rawIds = Array.isArray(payload?.userIds) ? payload.userIds.slice(0, 50) : [];
    const audience = presenceAudience(socket.data.userId);
    const validIds = rawIds
      .filter((id) => typeof id === "string" && /^[a-f0-9]{24}$/i.test(id.trim()))
      .map((id) => id.trim().toLowerCase());
    return respond({
      ok: true,
      revision: presenceRevision,
      presenceByUserId: presenceRegistry.getUsersPresence([...new Set(validIds.filter(id => audience.has(id)))]),
    });
  });

  function isValidSignalingTarget(targetPeerId) {
    if (!targetPeerId || typeof targetPeerId !== "string") return false;
    const verifiedRoomId = socket.data?.verifiedRoomId;
    if (!verifiedRoomId) return false;
    const roomSockets = io.sockets.adapter.rooms.get(`voice-room:${verifiedRoomId}`);
    return Boolean(roomSockets && roomSockets.has(targetPeerId));
  }

  socket.on("voice-room:join", async (payload = {}) => {
    if (!payload || typeof payload !== "object") return;
    const { roomId, participant } = payload;
    if (typeof roomId !== "string" || !roomId.trim()) return;

    try {
      const room = await findVoiceRoomByIdOrInvite(roomId);
      if (!room || room.status === "ended") {
        socket.emit("voice-room:speech-error", { error: "Voice Room not active." });
        return;
      }

      if (
        socket.data.roomId &&
        String(socket.data.roomId) !== String(room._id)
      ) {
        socket.emit("voice-room:speech-error", {
          error: "Session token does not match this Voice Room.",
        });
        return;
      }

      // Determine verified participant identity
      let verifiedParticipant = null;

      if (hasAccountScope(socket.data)) {
        verifiedParticipant = room.participants.find(
          (p) => String(p.userId || "") === String(socket.data.userId) && !p.leftAt
        );
      }

      if (!verifiedParticipant && socket.data.participantId) {
        verifiedParticipant = room.participants.find(
          (p) => p.participantId === socket.data.participantId && !p.leftAt
        );
      }

      // Fallback: match candidate if token identity matches participant
      if (!verifiedParticipant && participant?.participantId) {
        const candidate = room.participants.find(
          (p) => p.participantId === participant.participantId && !p.leftAt
        );
        if (candidate) {
          if (hasAccountScope(socket.data) && String(candidate.userId || "") === String(socket.data.userId)) {
            verifiedParticipant = candidate;
          } else if (socket.data.participantId === candidate.participantId) {
            verifiedParticipant = candidate;
          }
        }
      }

      if (!verifiedParticipant) {
        socket.emit("voice-room:speech-error", { error: "Participant not recognized in this room." });
        return;
      }

      const targetRoomId = room._id.toString();
      if (
        socket.data.verifiedRoomId &&
        String(socket.data.verifiedRoomId) !== targetRoomId
      ) {
        socket.leave(`voice-room:${socket.data.verifiedRoomId}`);
        voiceRoomAudioPipeline?.cleanupSocket(socket.id);
      }

      socket.data.verifiedParticipantId = verifiedParticipant.participantId;
      socket.data.verifiedRoomId = targetRoomId;
      socket.data.verifiedInviteCode = room.inviteCode || null;

      const socketRoom = `voice-room:${room._id}`;
      socket.join(socketRoom);

      const existingSocketIds = [];
      for (const socketId of io.sockets.adapter.rooms.get(socketRoom) || []) {
        if (socketId !== socket.id) {
          existingSocketIds.push(socketId);
        }
      }

      socket.emit("webrtc:existing-peers", {
        peerIds: existingSocketIds,
      });

      const participantPayload = {
        participantId: verifiedParticipant.participantId,
        name: verifiedParticipant.name,
        isHost: verifiedParticipant.isHost,
      };

      socket.to(socketRoom).emit("webrtc:peer-joined", {
        peerId: socket.id,
        participant: participantPayload,
      });

      socket.to(socketRoom).emit("voice-room:participant-joined", {
        participant: participantPayload,
      });
    } catch (joinError) {
      logSafeError("Socket room join error", joinError, { component: "server", operation: "voice-room:join" });
    }
  });

  socket.on("voice-room:audio-chunk", (payload) => {
    if (!voiceRoomAudioPipeline) {
      socket.emit("voice-room:speech-error", {
        error: "Voice transcription is not ready yet.",
      });
      return;
    }

    voiceRoomAudioPipeline.handleAudioChunk(socket, payload).catch((err) => {
      logSafeError("Audio chunk handler error", err, {
        component: "server",
        operation: "voice-room:audio-chunk",
      });
    });
  });

  socket.on("voice-room:privacy-state", (payload = {}) => {
    if (!payload || typeof payload !== "object") return;
    const { roomId, participant, state } = payload;
    if (!roomId || !state) return;
    const verifiedParticipantId = socket.data?.verifiedParticipantId;
    const verifiedRoomId = socket.data?.verifiedRoomId;
    const verifiedInviteCode = socket.data?.verifiedInviteCode;

    if (!verifiedParticipantId || !verifiedRoomId) return;
    if (
      typeof roomId === "string" &&
      roomId.trim() !== String(verifiedRoomId) &&
      (!verifiedInviteCode || roomId.trim() !== String(verifiedInviteCode))
    ) {
      return;
    }
    if (!socket.rooms.has(`voice-room:${verifiedRoomId}`)) return;

    socket.to(`voice-room:${verifiedRoomId}`).emit("voice-room:privacy-state", {
      participant: {
        participantId: verifiedParticipantId,
        name: participant?.name || participant?.participantName || "Participant",
      },
      state,
      updatedAt: new Date().toISOString(),
    });
  });

  socket.on("webrtc:offer", (payload = {}) => {
    if (!payload || typeof payload !== "object") return;
    const { targetPeerId, offer } = payload;
    if (!checkSignalingRate()) return;
    if (!isValidSignalingTarget(targetPeerId) || !offer || offer.type !== "offer" || typeof offer.sdp !== "string") return;
    if (offer.sdp.length > 65536) return;

    io.to(targetPeerId).emit("webrtc:offer", {
      fromPeerId: socket.id,
      offer,
    });
  });

  socket.on("webrtc:answer", (payload = {}) => {
    if (!payload || typeof payload !== "object") return;
    const { targetPeerId, answer } = payload;
    if (!checkSignalingRate()) return;
    if (!isValidSignalingTarget(targetPeerId) || !answer || answer.type !== "answer" || typeof answer.sdp !== "string") return;
    if (answer.sdp.length > 65536) return;

    io.to(targetPeerId).emit("webrtc:answer", {
      fromPeerId: socket.id,
      answer,
    });
  });

  socket.on("webrtc:ice-candidate", (payload = {}) => {
    if (!payload || typeof payload !== "object") return;
    const { targetPeerId, candidate } = payload;
    if (!checkSignalingRate()) return;
    if (!isValidSignalingTarget(targetPeerId) || !candidate) return;
    if (candidate.candidate && typeof candidate.candidate === "string" && candidate.candidate.length > 4096) return;

    io.to(targetPeerId).emit("webrtc:ice-candidate", {
      fromPeerId: socket.id,
      candidate,
    });
  });

  socket.on("voice-room:leave", (payload = {}) => {
    if (payload !== undefined && payload !== null && typeof payload !== "object") {
      return;
    }
    const verifiedRoomId = socket.data?.verifiedRoomId;
    const verifiedInviteCode = socket.data?.verifiedInviteCode;
    const verifiedParticipantId = socket.data?.verifiedParticipantId;
    if (!verifiedRoomId) return;

    if (
      payload &&
      payload.roomId !== undefined &&
      payload.roomId !== null &&
      typeof payload.roomId !== "string"
    ) {
      return;
    }

    const requestedRoomId =
      payload && typeof payload.roomId === "string" ? payload.roomId.trim() : "";
    if (
      requestedRoomId &&
      requestedRoomId !== String(verifiedRoomId) &&
      (!verifiedInviteCode || requestedRoomId !== String(verifiedInviteCode))
    ) {
      return;
    }

    const socketRoom = `voice-room:${verifiedRoomId}`;

    socket.to(socketRoom).emit("webrtc:peer-left", {
      peerId: socket.id,
      participant: { participantId: verifiedParticipantId },
    });

    socket.to(socketRoom).emit("voice-room:participant-left", {
      participant: { participantId: verifiedParticipantId },
    });

    socket.leave(socketRoom);
    voiceRoomAudioPipeline?.cleanupSocket(socket.id);
    socket.data.verifiedRoomId = null;
    socket.data.verifiedInviteCode = null;
    socket.data.verifiedParticipantId = null;
  });

  socket.on("disconnecting", () => {
    for (const socketRoom of socket.rooms) {
      if (socketRoom.startsWith("voice-room:")) {
        socket.to(socketRoom).emit("webrtc:peer-left", {
          peerId: socket.id,
        });
      }
    }
  });

  socket.on("disconnect", () => {
    voiceRoomAudioPipeline?.cleanupSocket(socket.id);

    for (const meta of ownedAcceptedCallSessions.values()) {
      if (!meta.endpoints) continue;
      for (const endpoint of Object.values(meta.endpoints)) {
        if (endpoint?.socketId === socket.id) endpoint.socket = null;
      }
    }
    const unregistered = presenceRegistry.unregisterConnection(
      socket.id,
      socket.data?.presenceSeq ?? null
    );
    if (unregistered?.transitioned) {
      emitPresenceUpdated(unregistered.userId, unregistered.status);
    }
    if (
      unregistered?.deviceId &&
      !unregistered.deviceId.startsWith("web_default:")
    ) {
      Device.updateOne(
        { deviceId: unregistered.deviceId, userId: unregistered.userId },
        { $set: { lastSeenAt: new Date() } }
      ).catch(() => {});
    }
    if (unregistered?.userId) {
      void callLifecycleRuntime.handleSocketDisconnected({
        userId: unregistered.userId,
        socketId: socket.id,
        deviceId: unregistered.deviceId || "",
      });
    }
  });

  function respondCallError(socketTarget, callback, { callId = null, code, error, currentSdpEpoch = undefined }) {
    const message = error || "Call action failed.";
    socketTarget.emit("call:error", {
      ...(callId ? { callId } : {}),
      code,
      message,
    });
    if (typeof callback === "function") {
      callback({
        ok: false,
        ...(callId ? { callId } : {}),
        code,
        error: message,
        ...(Number.isInteger(currentSdpEpoch) ? { currentSdpEpoch } : {}),
      });
    }
  }

  function requireAuthenticatedCallSocket(
    socketTarget,
    callback,
    { applySocketBurstLimit = true } = {}
  ) {
    if (socketTarget.data?.isGuest) {
      respondCallError(socketTarget, callback, {
        code: "GUEST_NOT_ALLOWED",
        error: "Guests cannot participate in direct calls.",
      });
      return false;
    }
    if (!hasAccountScope(socketTarget.data)) {
      respondCallError(socketTarget, callback, {
        code: "UNAUTHENTICATED",
        error: "Authentication required for calling.",
      });
      return false;
    }
    if (!mongoose.Types.ObjectId.isValid(socketTarget.data.userId)) {
      respondCallError(socketTarget, callback, {
        code: "UNAUTHENTICATED",
        error: "Invalid user identity for calling.",
      });
      return false;
    }
    if (applySocketBurstLimit && !checkSignalingRate()) {
      respondCallError(socketTarget, callback, {
        code: "RATE_LIMITED",
        error: "Too many realtime requests. Please slow down.",
      });
      return false;
    }
    return true;
  }

  socket.on("call:reconcile", async (payload, callback) => {
    const respond = typeof callback === "function" ? callback : () => {};
    if (!requireAuthenticatedCallSocket(socket, respond)) return;
    if (!await checkDeviceBinding(socket)) return respond({ ok: false, code: "DEVICE_UNAVAILABLE" });

    const activeOutgoingCallId =
      typeof payload?.activeOutgoingCallId === "string" &&
      mongoose.Types.ObjectId.isValid(payload.activeOutgoingCallId.trim())
        ? payload.activeOutgoingCallId.trim()
        : null;
    const tabId =
      typeof payload?.tabId === "string" ? payload.tabId.trim().slice(0, 64) : "";

    const activeCallId =
      typeof payload?.activeCallId === "string" && /^[a-f0-9]{24}$/i.test(payload.activeCallId.trim())
        ? payload.activeCallId.trim().toLowerCase()
        : null;

    callLifecycleRuntime.markCalleeConnected(socket.data.userId);
    callLifecycleRuntime.markCallerReconciled({
      socketId: socket.id,
      callerId: socket.data.userId,
      callerDeviceId: socket.data.deviceId || "",
      activeOutgoingCallId,
      recoveryKey: payload?.recoveryKey, socket,
      tabId,
    });

    try {
      const pending = await getPendingIncomingCallsForUser({ userId: socket.data.userId });
      if (pending.expiredTransitions?.length) {
        emitExpiredCallSessions(pending.expiredTransitions);
      }
      let activeCallState = null;
      if (activeCallId) {
        const activeSession = await CallSession.findOne({
          _id: activeCallId,
          $or: [{ callerId: socket.data.userId }, { calleeId: socket.data.userId }],
        })
          .select("status endReason connectedAt activeOwnerId activeLeaseExpiresAt callerType")
          .lean();
        if (activeSession) {
          let recovery = null;
          if (activeSession.status === "accepted" && activeSession.callerType !== "ai" && payload?.recoveryKey) {
            const meta = ownedAcceptedCallSessions.get(activeCallId);
            if (activeSession.activeOwnerId !== SERVER_INSTANCE_ID ||
                !(activeSession.activeLeaseExpiresAt > new Date()) ||
                !(recovery = reconnectEndpoint(meta, socket, payload.recoveryKey, Boolean(activeSession.connectedAt)))) {
              return respond({ ok: false, code: "NOT_ACTIVE_ENDPOINT" });
            }
          }
          activeCallState = {
            ...(recovery || {}),
            id: activeCallId,
            status: activeSession.status,
            endReason: activeSession.endReason || "",
            connectedAt: activeSession.connectedAt ? new Date(activeSession.connectedAt).toISOString() : null,
          };
        } else {
          activeCallState = { id: activeCallId, status: "ended", endReason: "not_found", connectedAt: null };
        }
      }
      respond({ ok: true, pendingCalls: pending.calls || [], activeCallState });
    } catch {
      respond({ ok: false, code: "RECONCILE_FAILED" });
    }
  });

  socket.on("call:invite", async (payload, callback) => {
    if (!requireAuthenticatedCallSocket(socket, callback)) return;

    if (!checkCallInviteRate(socket.data.userId)) {
      return respondCallError(socket, callback, {
        code: "RATE_LIMITED",
        error: "Too many call invitations. Please wait a moment.",
      });
    }

    const validation = validateInvitePayload(payload);
    if (!validation.valid) {
      return respondCallError(socket, callback, {
        code: validation.code,
        error: validation.error,
      });
    }

    try {
      const result = await createCallInvitation({
        callerId: socket.data.userId,
        callerDeviceId: socket.data.deviceId || "",
        targetUserId: validation.value.targetUserId,
        callType: validation.value.callType,
        clientRequestId: validation.value.clientRequestId,
        presenceRegistry,
        isCalleePushReachable: (uid) => webPushService.isUserPushReachable(uid, { strict: true }),
      });

      if (result.expiredTransitions?.length) {
        emitExpiredCallSessions(result.expiredTransitions);
      }

      if (!result.ok) {
        return respondCallError(socket, callback, {
          code: result.code,
          error: result.error,
        });
      }

      const safeCall = getSafeCallSession(result.session);
      const recoveryKey = result.deduplicated ? null : crypto.randomUUID();
      if (recoveryKey) callLifecycleRuntime.registerOutgoingCallerSocket({
        recoveryKey, socket,
        callId: safeCall.id,
        socketId: socket.id,
        callerId: safeCall.callerId,
        callerDeviceId: socket.data.deviceId || "",
        tabId: typeof payload?.tabId === "string" ? payload.tabId.trim().slice(0, 64) : "",
      });
      io.to(`user:${safeCall.callerId}`).emit("call:outgoing", { call: safeCall });
      io.to(`user:${safeCall.calleeId}`).emit("call:incoming", { call: safeCall });
      if (!result.deduplicated) {
        callNotificationHooks.onIncomingCall({ call: safeCall });
      }

      if (typeof callback === "function") {
        callback({ ok: true, recoveryKey, deduplicated: Boolean(result.deduplicated), call: safeCall });
      }
    } catch (error) {
      logSafeError("Call invite error", error, { component: "server", operation: "call:invite" });
      respondCallError(socket, callback, {
        code: "INVALID_CALL_STATE",
        error: "Could not create call invitation.",
      });
    }
  });

  socket.on("call:accept", async (payload, callback) => {
    if (!requireAuthenticatedCallSocket(socket, callback)) return;

    const validation = validateCallActionPayload(payload, false);
    if (!validation.valid) {
      return respondCallError(socket, callback, {
        code: validation.code,
        error: validation.error,
      });
    }

    try {
      if (!await checkDeviceBinding(socket)) {
        return respondCallError(socket, callback, { code: "DEVICE_UNAVAILABLE", error: "Device unavailable." });
      }
      const result = await acceptCallInvitation({
        callId: validation.value.callId,
        userId: socket.data.userId,
        calleeDeviceId: socket.data.deviceId || "",
        ownerId: SERVER_INSTANCE_ID,
        leaseDurationMs: DEFAULT_ACCEPTED_CALL_LEASE_MS,
      });

      if (result.expiredSession) {
        emitExpiredCallSessions([result.expiredSession]);
      }

      if (!result.ok) {
        return respondCallError(socket, callback, {
          callId: validation.value.callId,
          code: result.code,
          error: result.error,
        });
      }

      const recoveryKey = trackAcceptedCallSession(result.session, socket);
      const safeCall = getSafeCallSession(result.session);
      callLifecycleRuntime.clearGraceTimer(safeCall.id, "caller");
      callLifecycleRuntime.clearGraceTimer(safeCall.id, "callee");
      const evtPayload = {
        call: safeCall,
        status: "accepted",
        acceptedByUserId: safeCall.calleeId,
      };
      if (safeCall.callerId) {
        io.to(`user:${safeCall.callerId}`).emit("call:accepted", evtPayload);
      }
      io.to(`user:${safeCall.calleeId}`).emit("call:accepted", evtPayload);
      callNotificationHooks.onTerminalCall(evtPayload);

      // Acknowledge accept before triggering AI offer emission so callee listeners bind first
      if (typeof callback === "function") {
        callback({ ok: true, recoveryKey, call: safeCall });
      }
      if (safeCall.callerType === "ai") {
        aiMediaBridge.notifyAccepted(evtPayload);
      }
    } catch (error) {
      logSafeError("Call accept error", error, { component: "server", operation: "call:accept" });
      respondCallError(socket, callback, {
        callId: validation.value.callId,
        code: "INVALID_CALL_STATE",
        error: "Could not accept call.",
      });
    }
  });

  socket.on("call:reject", async (payload, callback) => {
    if (!requireAuthenticatedCallSocket(socket, callback)) return;

    const validation = validateCallActionPayload(payload, true);
    if (!validation.valid) {
      return respondCallError(socket, callback, {
        code: validation.code,
        error: validation.error,
      });
    }

    try {
      const result = await rejectCallInvitation({
        callId: validation.value.callId,
        userId: socket.data.userId,
        reason: validation.value.reason,
      });

      if (result.expiredSession) {
        emitExpiredCallSessions([result.expiredSession]);
      }

      if (!result.ok) {
        return respondCallError(socket, callback, {
          callId: validation.value.callId,
          code: result.code,
          error: result.error,
        });
      }

      const safeCall = getSafeCallSession(result.session);
      callLifecycleRuntime.clearCallRuntime(safeCall.id);
      const evtPayload = {
        call: safeCall,
        status: "rejected",
        reason: safeCall.endReason || "declined",
      };
      if (safeCall.callerType === "ai") {
        aiMediaBridge.notifyRejected(evtPayload);
      }
      if (safeCall.callerId) {
        io.to(`user:${safeCall.callerId}`).emit("call:rejected", evtPayload);
      }
      io.to(`user:${safeCall.calleeId}`).emit("call:rejected", evtPayload);
      callNotificationHooks.onTerminalCall(evtPayload);

      if (typeof callback === "function") {
        callback({ ok: true, call: safeCall });
      }
    } catch (error) {
      logSafeError("Call reject error", error, { component: "server", operation: "call:reject" });
      respondCallError(socket, callback, {
        callId: validation.value.callId,
        code: "INVALID_CALL_STATE",
        error: "Could not reject call.",
      });
    }
  });

  socket.on("call:cancel", async (payload, callback) => {
    if (!requireAuthenticatedCallSocket(socket, callback)) return;

    const validation = validateCallActionPayload(payload, false);
    if (!validation.valid) {
      return respondCallError(socket, callback, {
        code: validation.code,
        error: validation.error,
      });
    }

    try {
      const result = await cancelCallInvitation({
        callId: validation.value.callId,
        userId: socket.data.userId,
      });

      if (result.expiredSession) {
        emitExpiredCallSessions([result.expiredSession]);
      }

      if (!result.ok) {
        return respondCallError(socket, callback, {
          callId: validation.value.callId,
          code: result.code,
          error: result.error,
        });
      }

      const safeCall = getSafeCallSession(result.session);
      callLifecycleRuntime.clearCallRuntime(safeCall.id);
      const evtPayload = {
        call: safeCall,
        status: "cancelled",
        reason: safeCall.endReason || "caller_cancelled",
      };
      if (safeCall.callerId) {
        io.to(`user:${safeCall.callerId}`).emit("call:cancelled", evtPayload);
      }
      io.to(`user:${safeCall.calleeId}`).emit("call:cancelled", evtPayload);
      callNotificationHooks.onTerminalCall(evtPayload);

      if (typeof callback === "function") {
        callback({ ok: true, call: safeCall });
      }
    } catch (error) {
      logSafeError("Call cancel error", error, { component: "server", operation: "call:cancel" });
      respondCallError(socket, callback, {
        callId: validation.value.callId,
        code: "INVALID_CALL_STATE",
        error: "Could not cancel call.",
      });
    }
  });

  function endpointAllowed(callId, callback) {
    const meta = ownedAcceptedCallSessions.get(callId);
    if (!meta || meta.callerType === "ai" || ownsEndpoint(meta, socket)) return true;
    respondCallError(socket, callback, { callId, code: "NOT_ACTIVE_ENDPOINT", error: "Call endpoint changed." });
    return false;
  }

  function signalRoom(callId, auth) {
    const meta = ownedAcceptedCallSessions.get(callId);
    if (!meta) return auth.session.activeOwnerId ? null : `user:${auth.recipientUserId}`;
    const peer = meta.callerId === auth.recipientUserId ? meta.endpoints.caller : meta.endpoints.callee;
    return ownsEndpoint(meta, peer.socket) ? peer.socket.id : null;
  }

  async function relaySdpSignal(signalEvent, expectedType, payload, callback) {
    if (!requireAuthenticatedCallSocket(socket, callback, { applySocketBurstLimit: false })) {
      return;
    }
    if (!checkCallSignalRate(socket.data.userId)) {
      return respondCallError(socket, callback, {
        callId: typeof payload?.callId === "string" ? payload.callId : null,
        code: "RATE_LIMITED",
        error: "Too many WebRTC signaling messages. Please slow down.",
      });
    }

    const validation = validateSdpSignalPayload(payload, expectedType);
    if (!validation.valid) {
      return respondCallError(socket, callback, {
        callId: typeof payload?.callId === "string" ? payload.callId : null,
        code: validation.code,
        error: validation.error,
      });
    }

    try {
      const auth = await authorizeCallSignaling({
        callId: validation.value.callId,
        userId: socket.data.userId,
        socketDeviceId: socket.data.deviceId || "",
      });

      if (!endpointAllowed(validation.value.callId, callback)) return;
      const trackedMeta = ownedAcceptedCallSessions.get(validation.value.callId) || null;
      if (auth.ok && auth.session.activeOwnerId && !auth.targetIsAi && !ownsEndpoint(trackedMeta, socket)) {
        return respondCallError(socket, callback, { callId: validation.value.callId, code: "NOT_ACTIVE_ENDPOINT", error: "Endpoint unavailable." });
      }
      if (!auth.ok) {
        return respondCallError(socket, callback, {
          callId: validation.value.callId,
          code: auth.code,
          error: auth.error,
        });
      }
      if (!(await checkDeviceBinding(socket))) {
        return respondCallError(socket, callback, {
          callId: validation.value.callId,
          code: "DEVICE_NOT_REGISTERED",
          error: "Device binding is no longer active.",
        });
      }
      if (!endpointAllowed(validation.value.callId, callback)) return;
      const latestMeta = ownedAcceptedCallSessions.get(validation.value.callId) || null;
      if (auth.session.activeOwnerId && !auth.targetIsAi && !ownsEndpoint(latestMeta, socket)) {
        return respondCallError(socket, callback, { callId: validation.value.callId, code: "NOT_ACTIVE_ENDPOINT", error: "Endpoint unavailable." });
      }
      const nowMs = Date.now();
      const hasActiveLease = auth.session.activeOwnerId
        ? Boolean(
            auth.session.activeLeaseExpiresAt &&
              new Date(auth.session.activeLeaseExpiresAt).getTime() > nowMs
          )
        : true;
      if (auth.session.activeOwnerId && !hasActiveLease) {
        return respondCallError(socket, callback, {
          callId: validation.value.callId,
          code: "CALL_EXPIRED",
          error: "Call session lease has expired.",
        });
      }

      const epochCheck = prepareSdpSignalEpoch({
        meta: latestMeta,
        senderUserId: auth.senderUserId,
        expectedType,
        sdpText: validation.value.description.sdp,
        iceRestart: validation.value.iceRestart,
        sdpEpoch: validation.value.sdpEpoch,
        isAiCall: Boolean(auth.targetIsAi),
        hasActiveLease,
        now: nowMs,
      });
      if (!epochCheck.ok) {
        return respondCallError(socket, callback, {
          callId: validation.value.callId,
          code: epochCheck.code,
          error: epochCheck.error,
          currentSdpEpoch: epochCheck.currentSdpEpoch,
        });
      }

      if (auth.targetIsAi) {
        const dispatched = aiMediaBridge.dispatchSignal(validation.value.callId, {
          type: expectedType,
          fromUserId: auth.senderUserId,
          description: validation.value.description,
        });
        if (!dispatched) {
          return respondCallError(socket, callback, {
            callId: validation.value.callId,
            code: "INVALID_CALL_STATE",
            error: "AI media session is not active for signaling.",
          });
        }
        callLifecycleRuntime.recordSdpSignal(
          validation.value.callId,
          expectedType,
          auth.senderUserId
        );
      } else if (auth.recipientUserId) {
        const room = signalRoom(validation.value.callId, auth);
        if (!room) return respondCallError(socket, callback, {
          callId: validation.value.callId, code: "NOT_ACTIVE_ENDPOINT", error: "Peer is reconnecting.",
        });
        commitSdpSignalState({
          meta: latestMeta,
          senderUserId: auth.senderUserId,
          expectedType,
          sdpText: validation.value.description.sdp,
          isRestart: epochCheck.isRestart,
          nextEpoch: epochCheck.nextEpoch,
          now: nowMs,
        });
        callLifecycleRuntime.recordSdpSignal(
          validation.value.callId,
          expectedType,
          auth.senderUserId
        );
        const includeEpoch = Boolean(
          epochCheck.isRestart || epochCheck.nextEpoch > 0 || validation.value.sdpEpoch !== undefined
        );
        io.to(room).emit(signalEvent, {
          callId: validation.value.callId,
          fromUserId: auth.senderUserId,
          description: validation.value.description,
          ...(includeEpoch ? { sdpEpoch: epochCheck.nextEpoch } : {}),
          ...(epochCheck.isRestart ? { iceRestart: true } : {}),
        });
        if (typeof callback === "function") {
          callback({
            ok: true,
            callId: validation.value.callId,
            ...(includeEpoch ? { sdpEpoch: epochCheck.nextEpoch } : {}),
          });
        }
        return;
      }

      if (typeof callback === "function") {
        callback({ ok: true, callId: validation.value.callId });
      }
    } catch (error) {
      logSafeError(`Relay ${signalEvent} error`, error, { component: "server", operation: signalEvent });
      respondCallError(socket, callback, {
        callId: validation.value.callId,
        code: "INVALID_CALL_STATE",
        error: "Could not relay call signal.",
      });
    }
  }

  socket.on("call:signal:offer", (payload, callback) => {
    relaySdpSignal("call:signal:offer", "offer", payload, callback);
  });

  socket.on("call:signal:answer", (payload, callback) => {
    relaySdpSignal("call:signal:answer", "answer", payload, callback);
  });

  socket.on("call:signal:ice-candidate", async (payload, callback) => {
    if (!requireAuthenticatedCallSocket(socket, callback, { applySocketBurstLimit: false })) {
      return;
    }
    if (!checkCallSignalRate(socket.data.userId)) {
      return respondCallError(socket, callback, {
        callId: typeof payload?.callId === "string" ? payload.callId : null,
        code: "RATE_LIMITED",
        error: "Too many ICE candidate messages. Please slow down.",
      });
    }

    const validation = validateIceCandidatePayload(payload);
    if (!validation.valid) {
      return respondCallError(socket, callback, {
        callId: typeof payload?.callId === "string" ? payload.callId : null,
        code: validation.code,
        error: validation.error,
      });
    }

    try {
      const auth = await authorizeCallSignaling({
        callId: validation.value.callId,
        userId: socket.data.userId,
        socketDeviceId: socket.data.deviceId || "",
      });

      if (!endpointAllowed(validation.value.callId, callback)) return;
      const trackedMeta = ownedAcceptedCallSessions.get(validation.value.callId) || null;
      if (auth.ok && auth.session.activeOwnerId && !auth.targetIsAi && !ownsEndpoint(trackedMeta, socket)) {
        return respondCallError(socket, callback, { callId: validation.value.callId, code: "NOT_ACTIVE_ENDPOINT", error: "Endpoint unavailable." });
      }
      if (!auth.ok) {
        return respondCallError(socket, callback, {
          callId: validation.value.callId,
          code: auth.code,
          error: auth.error,
        });
      }
      if (!(await checkDeviceBinding(socket))) {
        return respondCallError(socket, callback, {
          callId: validation.value.callId,
          code: "DEVICE_NOT_REGISTERED",
          error: "Device binding is no longer active.",
        });
      }
      if (!endpointAllowed(validation.value.callId, callback)) return;
      const latestMeta = ownedAcceptedCallSessions.get(validation.value.callId) || null;
      if (auth.session.activeOwnerId && !auth.targetIsAi && !ownsEndpoint(latestMeta, socket)) {
        return respondCallError(socket, callback, { callId: validation.value.callId, code: "NOT_ACTIVE_ENDPOINT", error: "Endpoint unavailable." });
      }
      const hasActiveLease = auth.session.activeOwnerId
        ? Boolean(
            auth.session.activeLeaseExpiresAt &&
              new Date(auth.session.activeLeaseExpiresAt).getTime() > Date.now()
          )
        : true;
      if (auth.session.activeOwnerId && !hasActiveLease) {
        return respondCallError(socket, callback, {
          callId: validation.value.callId,
          code: "CALL_EXPIRED",
          error: "Call session lease has expired.",
        });
      }

      const fence = validateIceCandidateFence({
        meta: latestMeta,
        senderUserId: auth.senderUserId,
        candidate: validation.value.candidate,
        sdpEpoch: validation.value.sdpEpoch,
        isAiCall: Boolean(auth.targetIsAi),
      });
      if (!fence.ok) {
        return respondCallError(socket, callback, {
          callId: validation.value.callId,
          code: fence.code,
          error: fence.error,
        });
      }

      if (auth.targetIsAi) {
        const dispatched = aiMediaBridge.dispatchSignal(validation.value.callId, {
          type: "ice-candidate",
          fromUserId: auth.senderUserId,
          candidate: validation.value.candidate,
        });
        if (!dispatched) {
          return respondCallError(socket, callback, {
            callId: validation.value.callId,
            code: "INVALID_CALL_STATE",
            error: "AI media session is not active for signaling.",
          });
        }
      } else if (auth.recipientUserId) {
        const room = signalRoom(validation.value.callId, auth);
        if (!room) return respondCallError(socket, callback, {
          callId: validation.value.callId, code: "NOT_ACTIVE_ENDPOINT", error: "Peer is reconnecting.",
        });
        io.to(room).emit("call:signal:ice-candidate", {
          callId: validation.value.callId,
          fromUserId: auth.senderUserId,
          candidate: validation.value.candidate,
          ...(fence.effectiveEpoch > 0 || validation.value.sdpEpoch !== undefined
            ? { sdpEpoch: fence.effectiveEpoch }
            : {}),
        });
      }

      if (typeof callback === "function") {
        callback({ ok: true, callId: validation.value.callId });
      }
    } catch (error) {
      logSafeError("Relay call:signal:ice-candidate error", error, { component: "server", operation: "call:signal:ice-candidate" });
      respondCallError(socket, callback, {
        callId: validation.value.callId,
        code: "INVALID_CALL_STATE",
        error: "Could not relay ICE candidate.",
      });
    }
  });

  socket.on("call:media-connected", async (payload, callback) => {
    if (!requireAuthenticatedCallSocket(socket, callback, { applySocketBurstLimit: false })) {
      return;
    }
    if (!checkSignalingRate()) {
      return respondCallError(socket, callback, {
        callId: typeof payload?.callId === "string" ? payload.callId : null,
        code: "RATE_LIMITED",
        error: "Too many realtime requests. Please wait a moment.",
      });
    }

    const validation = validateCallActionPayload(payload, false);
    if (!validation.valid) {
      return respondCallError(socket, callback, {
        callId: typeof payload?.callId === "string" ? payload.callId : null,
        code: validation.code,
        error: validation.error,
      });
    }

    try {
      if (!(await checkDeviceBinding(socket))) {
        return respondCallError(socket, callback, {
          callId: validation.value.callId,
          code: "DEVICE_NOT_REGISTERED",
          error: "Device binding is no longer active.",
        });
      }
      if (!endpointAllowed(validation.value.callId, callback)) return;
      const preCheckTracked = ownedAcceptedCallSessions.get(validation.value.callId);
      if (!canConfirmMediaConnected(preCheckTracked)) {
        return respondCallError(socket, callback, {
          callId: validation.value.callId,
          code: "INVALID_CALL_STATE",
          error: "ICE restart negotiation must complete before confirming media.",
        });
      }
      const result = await confirmCallMediaConnected({
        endpointAuthorized: () => ownsEndpoint(ownedAcceptedCallSessions.get(validation.value.callId), socket),
        canConfirmMedia: () => canConfirmMediaConnected(ownedAcceptedCallSessions.get(validation.value.callId)),
        callId: validation.value.callId,
        userId: socket.data.userId,
        socketDeviceId: socket.data.deviceId || "",
        signalingVerified: callLifecycleRuntime.hasVerifiedSignaling(validation.value.callId),
      });

      if (!result.ok) {
        return respondCallError(socket, callback, {
          callId: validation.value.callId,
          code: result.code,
          error: result.error,
        });
      }

      const safeCall = getSafeCallSession(result.session);
      if (!endpointAllowed(validation.value.callId, callback)) return;
      const tracked = ownedAcceptedCallSessions.get(validation.value.callId);
      if (!tracked && result.session.activeOwnerId) {
        return respondCallError(socket, callback, {
          callId: validation.value.callId,
          code: "INVALID_CALL_STATE",
          error: "Call session is no longer active on this endpoint.",
        });
      }
      if (tracked?.callerType === "human" && (!ownsEndpoint(tracked, socket) || !canConfirmMediaConnected(tracked))) {
        return respondCallError(socket, callback, {
          callId: validation.value.callId,
          code: "INVALID_CALL_STATE",
          error: "ICE restart negotiation must complete before confirming media.",
        });
      }
      const owner = Object.values(tracked?.endpoints || {}).find(e => e.socket === socket);
      if (owner) {
        tracked.mediaEstablished = true;
        owner.recovering = false;
      }
      const connectedPayload = {
        call: safeCall,
        connectedAt: safeCall.connectedAt,
      };
      if (!result.idempotent) {
        if (safeCall.callerId) {
          io.to(`user:${safeCall.callerId}`).emit("call:connected", connectedPayload);
        }
        io.to(`user:${safeCall.calleeId}`).emit("call:connected", connectedPayload);
      }

      if (typeof callback === "function") {
        callback({ ok: true, connectedAt: safeCall.connectedAt, call: safeCall });
      }
    } catch (error) {
      logSafeError("Call media-connected error", error, {
        component: "server",
        operation: "call:media-connected",
      });
      respondCallError(socket, callback, {
        callId: validation.value.callId,
        code: "INVALID_CALL_STATE",
        error: "Could not confirm call media connection.",
      });
    }
  });

  socket.on("call:hangup", async (payload, callback) => {
    if (!requireAuthenticatedCallSocket(socket, callback, { applySocketBurstLimit: false })) {
      return;
    }

    const validation = validateHangupPayload(payload);
    if (!validation.valid) {
      return respondCallError(socket, callback, {
        callId: typeof payload?.callId === "string" ? payload.callId : null,
        code: validation.code,
        error: validation.error,
      });
    }

    try {
      if (!endpointAllowed(validation.value.callId, callback)) return;
      const result = await hangupCallSession({
        endpointAuthorized: () => ownsEndpoint(ownedAcceptedCallSessions.get(validation.value.callId), socket),
        callId: validation.value.callId,
        userId: socket.data.userId,
        socketDeviceId: socket.data.deviceId || "",
        reason: validation.value.reason,
      });

      if (!result.ok) {
        return respondCallError(socket, callback, {
          callId: validation.value.callId,
          code: result.code,
          error: result.error,
        });
      }

      const safeCall = getSafeCallSession(result.session);
      untrackAcceptedCallSession(safeCall.id, safeCall);
      callLifecycleRuntime.clearCallRuntime(safeCall.id);
      if (!result.idempotent) {
        const evtPayload = {
          call: safeCall,
          status: "ended",
          reason: safeCall.endReason || "hangup",
          endedBy: safeCall.endedBy,
        };
        if (safeCall.callerType === "ai") {
          aiMediaBridge.notifyEnded(evtPayload);
        }
        if (safeCall.callerId) {
          io.to(`user:${safeCall.callerId}`).emit("call:ended", evtPayload);
        }
        io.to(`user:${safeCall.calleeId}`).emit("call:ended", evtPayload);
        callNotificationHooks.onTerminalCall(evtPayload);
      }

      if (typeof callback === "function") {
        callback({ ok: true, idempotent: Boolean(result.idempotent), call: safeCall });
      }
    } catch (error) {
      logSafeError("Call hangup error", error, { component: "server", operation: "call:hangup" });
      respondCallError(socket, callback, {
        callId: validation.value.callId,
        code: "INVALID_CALL_STATE",
        error: "Could not end call.",
      });
    }
  });
}

io.on("connection", handleSocketConnection);

function createSessionTitle(message) {
  const cleaned = message
    .replace(/[^\w\s]/g, "")
    .trim()
    .split(/\s+/)
    .slice(0, 5)
    .join(" ");

  return cleaned
    ? (cleaned.charAt(0).toUpperCase() + cleaned.slice(1)).slice(0, 60)
    : "New Transmission";
}

function getSessionSummary(session) {
  return {
    id: session._id.toString(),
    type: session.type,
    title: session.title,
    isTitleCustom: session.isTitleCustom,
    memorySnapshot: session.memorySnapshot || [],
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messages.length,
  };
}

function getSafeUser(user) {
  return {
    id: user._id.toString(),
    name: user.name,
    email: user.email,
    tag: user.tag || null,
    displayTag: user.tag ? formatPublicTag(user.tag) : null,
    lastActiveSessionId: user.lastActiveSessionId
      ? user.lastActiveSessionId.toString()
      : null,
  };
}

function getDiscoveryUser(user) {
  return {
    id: user._id.toString(),
    tag: user.tag,
    displayTag: formatPublicTag(user.tag),
    name: user.name || null,
  };
}

function createToken(userId) {
  return jwt.sign({ userId }, JWT_SECRET, { expiresIn: "30d" });
}

function authRequired(req, res, next) {
  try {
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7)
      : null;

    if (!token) {
      return res.status(401).json({ error: "Login required." });
    }

    const decoded = jwt.verify(token, JWT_SECRET);

    if (!hasAccountScope(decoded)) {
      return res.status(401).json({ error: "Invalid user token." });
    }

    req.userId = decoded.userId;
    next();
  } catch {
    return res.status(401).json({ error: "Your login session expired. Please log in again." });
  }
}

const transcribeRateLimit = createOperationRateLimit({
  windowMs: 60000,
  max: 20,
  message: "Too many voice notes transcribed. Please slow down.",
});

app.post("/api/speech/transcribe", authRequired, transcribeRateLimit, async (req, res) => {
  try {
    const { audioBase64, mimeType } = req.body || {};

    if (!audioBase64 || typeof audioBase64 !== "string") {
      return res.status(400).json({ error: "Audio data is required." });
    }

    const audioBuffer = Buffer.from(audioBase64, "base64");

    if (!audioBuffer.length || audioBuffer.length > 6_000_000) {
      return res.status(400).json({ error: "Audio clip is too large or empty." });
    }

    const text = await speechProvider.transcribe(audioBuffer, mimeType);

    res.json({ text });
  } catch (error) {
    logSafeError("Speech transcription error", error, { component: "server", operation: "speechTranscribe" });
    res.status(500).json({ error: "Could not transcribe this voice note." });
  }
});

async function createGreetingSession(user) {
  const greeting = buildInitialGreeting(user.name);

  const session = await Session.create({
    owner: user._id,
    type: "text",
    title: "New Transmission",
    isTitleCustom: false,
    messages: [
      {
        role: "assistant",
        content: greeting,
        createdAt: new Date(),
      },
    ],
  });

  user.lastActiveSessionId = session._id;
  await user.save();

  return session;
}

async function getOwnedSession(sessionId, userId, type = null) {
  const query = {
    _id: sessionId,
    owner: userId,
  };

  if (type) {
    query.type = type;
  }

  return Session.findOne(query);
}

app.get("/", (req, res) => {
  res.json({
    message: "CallBuddy AI backend is running!",
    database:
      mongoose.connection.readyState === 1 ? "connected" : "connecting",
  });
});

/* =========================
   AUTH
========================= */

async function rollbackPartialRegistration(userId) {
  if (!userId) return;
  const results = await Promise.allSettled([
    Session.deleteMany({ owner: userId }),
    AiCallPreferences.deleteMany({ userId, optInConfirmedAt: null }),
    User.deleteOne({ _id: userId }),
  ]);
  for (const res of results) {
    if (res.status === "rejected") {
      logSafeError("Rollback partial registration cleanup error", res.reason, {
        component: "server",
        operation: "rollbackPartialRegistration",
      });
    }
  }
}

app.post("/api/auth/register", async (req, res) => {
  let createdUserId = null;
  try {
    const { name, email, password, tag: rawTag } = req.body;

    const cleanName = name?.trim();
    const cleanEmail = email?.trim().toLowerCase();
    const hasExplicitTag = rawTag !== undefined && rawTag !== null && String(rawTag).trim() !== "";

    if (!cleanName || cleanName.length < 2) {
      return res.status(400).json({
        error: "Please enter a name with at least 2 characters.",
      });
    }

    if (!cleanEmail || !cleanEmail.includes("@")) {
      return res.status(400).json({
        error: "Please enter a valid email address.",
      });
    }

    if (!password || password.length < 6) {
      return res.status(400).json({
        error: "Password must contain at least 6 characters.",
      });
    }

    let chosenTag = null;
    if (hasExplicitTag) {
      const tagValidation = validateTag(rawTag);
      if (!tagValidation.valid) {
        return res.status(400).json({ error: tagValidation.error });
      }
      chosenTag = tagValidation.tag;
    }

    const existingUser = await User.findOne({ email: cleanEmail });

    if (existingUser) {
      return res.status(409).json({
        error: "An account with this email already exists. Please log in.",
      });
    }

    if (chosenTag) {
      const existingTagOwner = await User.findOne({ tag: chosenTag });
      if (existingTagOwner) {
        return res.status(409).json({
          error: "This CallBuddy tag is already taken.",
        });
      }
    }

    const hashedPassword = await bcrypt.hash(password, 12);

    let user = null;
    if (chosenTag) {
      user = await User.create({
        name: cleanName.slice(0, 40),
        email: cleanEmail,
        password: hashedPassword,
        tag: chosenTag,
      });
    } else {
      const maxAutoTagAttempts = 6;
      for (let attempt = 0; attempt < maxAutoTagAttempts; attempt += 1) {
        const candidateTag = generateAutoTagCandidate(
          cleanName,
          cleanEmail,
          attempt > 0
        );
        try {
          user = await User.create({
            name: cleanName.slice(0, 40),
            email: cleanEmail,
            password: hashedPassword,
            tag: candidateTag,
          });
          break;
        } catch (createError) {
          if (isDuplicateKeyError(createError, "tag") && attempt < maxAutoTagAttempts - 1) {
            continue;
          }
          throw createError;
        }
      }
    }

    createdUserId = user._id;

    const seedResult = await seedNewUserDefaultPreferences(user._id);
    if (!seedResult?.ok) {
      throw new Error("Could not initialize default AI call preferences for new account.");
    }

    const greetingSession = await createGreetingSession(user);
    const token = createToken(user._id.toString());

    res.status(201).json({
      token,
      user: getSafeUser(user),
      session: {
        ...getSessionSummary(greetingSession),
        messages: greetingSession.messages,
      },
    });
  } catch (error) {
    if (createdUserId) {
      await rollbackPartialRegistration(createdUserId);
    }
    if (isDuplicateKeyError(error, "email")) {
      return res.status(409).json({
        error: "An account with this email already exists. Please log in.",
      });
    }
    if (isDuplicateKeyError(error, "tag")) {
      return res.status(409).json({
        error: "This CallBuddy tag is already taken.",
      });
    }
    logSafeError("Register error", error, { component: "server", operation: "register" });
    res.status(500).json({ error: "Could not create your account." });
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body;

    const cleanEmail = email?.trim().toLowerCase();

    const user = await User.findOne({ email: cleanEmail });

    if (!user) {
      return res.status(401).json({
        error: "No account was found with this email.",
      });
    }

    const passwordMatches = await bcrypt.compare(password || "", user.password);

    if (!passwordMatches) {
      return res.status(401).json({
        error: "Incorrect password.",
      });
    }

    let session = null;

    if (user.lastActiveSessionId) {
      session = await Session.findOne({
        _id: user.lastActiveSessionId,
        owner: user._id,
        type: "text",
      });
    }

    if (!session) {
      session = await Session.findOne({
        owner: user._id,
        type: "text",
      }).sort({ updatedAt: -1 });
    }

    if (!session) {
      session = await createGreetingSession(user);
    } else if (
      !user.lastActiveSessionId ||
      user.lastActiveSessionId.toString() !== session._id.toString()
    ) {
      user.lastActiveSessionId = session._id;
      await user.save();
    }

    const token = createToken(user._id.toString());

    res.json({
      token,
      user: getSafeUser(user),
      session: {
        ...getSessionSummary(session),
        messages: session.messages,
      },
    });
  } catch (error) {
    logSafeError("Login error", error, { component: "server", operation: "login" });
    res.status(500).json({ error: "Could not log you in." });
  }
});

app.get("/api/auth/me", authRequired, async (req, res) => {
  try {
    const user = await User.findById(req.userId);

    if (!user) {
      return res.status(404).json({ error: "User account not found." });
    }

    let session = null;

    if (user.lastActiveSessionId) {
      session = await Session.findOne({
        _id: user.lastActiveSessionId,
        owner: user._id,
        type: "text",
      });
    }

    if (!session) {
      session = await Session.findOne({
        owner: user._id,
        type: "text",
      }).sort({ updatedAt: -1 });
    }

    if (!session) {
      session = await createGreetingSession(user);
    } else if (
      !user.lastActiveSessionId ||
      user.lastActiveSessionId.toString() !== session._id.toString()
    ) {
      user.lastActiveSessionId = session._id;
      await user.save();
    }

    res.json({
      user: getSafeUser(user),
      session: {
        ...getSessionSummary(session),
        messages: session.messages,
      },
    });
  } catch (error) {
    logSafeError("Get current user error", error, { component: "server", operation: "authMe" });
    res.status(500).json({ error: "Could not restore your account session." });
  }
});

const tagUpdateRateLimit = createOperationRateLimit({
  windowMs: 60000,
  max: 10,
  message: "Too many tag updates. Please wait a moment.",
});

app.patch("/api/auth/tag", authRequired, tagUpdateRateLimit, async (req, res) => {
  try {
    const tagValidation = validateTag(req.body?.tag);
    if (!tagValidation.valid) {
      return res.status(400).json({ error: tagValidation.error });
    }

    const user = await User.findById(req.userId);
    if (!user) {
      return res.status(404).json({ error: "User account not found." });
    }

    if (user.tag === tagValidation.tag) {
      return res.json({ user: getSafeUser(user) });
    }

    const existingTagOwner = await User.findOne({
      tag: tagValidation.tag,
      _id: { $ne: user._id },
    });

    if (existingTagOwner) {
      return res.status(409).json({
        error: "This CallBuddy tag is already taken.",
      });
    }

    user.tag = tagValidation.tag;
    await user.save();

    res.json({ user: getSafeUser(user) });
  } catch (error) {
    if (isDuplicateKeyError(error, "tag")) {
      return res.status(409).json({
        error: "This CallBuddy tag is already taken.",
      });
    }
    logSafeError("Update user tag error", error, { component: "server", operation: "updateUserTag" });
    res.status(500).json({ error: "Could not update your CallBuddy tag." });
  }
});

const userSearchRateLimit = createOperationRateLimit({
  windowMs: 60000,
  max: 30,
  message: "Too many user search requests. Please wait a moment.",
});

app.get("/api/users/search", authRequired, userSearchRateLimit, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.userId)) {
      return res.status(401).json({ error: "Invalid user token." });
    }

    const queryValidation = validateSearchQuery(req.query?.q);
    if (!queryValidation.valid) {
      return res.status(400).json({ error: queryValidation.error });
    }

    const limitValidation = parseSearchLimit(req.query?.limit);
    if (!limitValidation.valid) {
      return res.status(400).json({ error: limitValidation.error });
    }

    const matches = await User.find({
      _id: { $ne: req.userId },
      tag: {
        $type: "string",
        $regex: buildTagSearchPrefixRegex(queryValidation.query),
      },
    })
      .select("_id name tag")
      .sort({ tag: 1 })
      .limit(limitValidation.limit)
      .lean();

    const users = matches.map(getDiscoveryUser);

    res.json({
      query: queryValidation.query,
      count: users.length,
      users,
    });
  } catch (error) {
    logSafeError("User discovery search error", error, { component: "server", operation: "userSearch" });
    res.status(500).json({ error: "Could not search CallBuddy users." });
  }
});

const rtcConfigRateLimit = createOperationRateLimit({
  windowMs: 60000,
  max: 30,
  message: "Too many ICE server configuration requests. Please wait a moment.",
});

app.get("/api/rtc/ice-servers", authRequired, rtcConfigRateLimit, (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.userId)) {
    return res.status(401).json({ error: "Invalid user token." });
  }

  const iceConfig = getIceServerConfig();
  if (!iceConfig.valid) {
    return res.status(500).json({ error: iceConfig.error });
  }

  res.json(iceConfig.config);
});

const callHistoryRateLimit = createOperationRateLimit({
  windowMs: 60000,
  max: 30,
  message: "Too many call history requests. Please wait a moment.",
});

const callHttpActionRateLimit = createOperationRateLimit({
  windowMs: 60000,
  max: 30,
  message: "Too many call action requests. Please slow down.",
});

function mapCallActionErrorHttpStatus(code) {
  switch (code) {
    case "UNAUTHENTICATED":
      return 401;
    case "NOT_CALL_PARTICIPANT":
      return 403;
    case "CALL_NOT_FOUND":
      return 404;
    case "CALL_EXPIRED":
      return 410;
    default:
      return 409;
  }
}

// /api/calls/history and /api/calls/pending MUST remain registered before /api/calls/:id
app.get("/api/calls/pending", authRequired, callHistoryRateLimit, async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    if (!mongoose.Types.ObjectId.isValid(req.userId)) {
      return res.status(401).json({ error: "Invalid user token." });
    }
    const result = await getPendingIncomingCallsForUser({ userId: req.userId });
    if (result.expiredTransitions?.length) {
      emitExpiredCallSessions(result.expiredTransitions);
    }
    return res.json({ calls: result.calls || [] });
  } catch (error) {
    logSafeError("Pending calls fetch error", error, { component: "server", operation: "pendingCalls" });
    return res.status(500).json({ error: "Could not load pending calls." });
  }
});

app.post("/api/calls/:id/accept", authRequired, callHttpActionRateLimit, async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    if (!mongoose.Types.ObjectId.isValid(req.userId)) {
      return res.status(401).json({ ok: false, code: "UNAUTHENTICATED", error: "Invalid user token." });
    }
    const rawDeviceId = typeof req.body?.deviceId === "string" ? req.body.deviceId.trim() : "";
    if (!isValidDeviceId(rawDeviceId)) {
      return res.status(400).json({
        ok: false,
        code: "INVALID_DEVICE_ID",
        error: "Valid deviceId is required to accept calls.",
      });
    }
    const ownedDevice = await Device.findOne({
      deviceId: rawDeviceId,
      userId: req.userId,
      isActive: true,
    })
      .select("_id")
      .lean();
    if (!ownedDevice) {
      return res.status(403).json({
        ok: false,
        code: "DEVICE_NOT_REGISTERED",
        error: "Device is not actively registered to this account.",
      });
    }

    const result = await acceptCallInvitation({
      callId: req.params.id,
      userId: req.userId,
      calleeDeviceId: rawDeviceId,
      ownerId: SERVER_INSTANCE_ID,
      leaseDurationMs: DEFAULT_ACCEPTED_CALL_LEASE_MS,
    });

    if (result.expiredSession) {
      emitExpiredCallSessions([result.expiredSession]);
    }

    if (!result.ok) {
      if (result.code === "INVALID_CALL_STATE" && mongoose.Types.ObjectId.isValid(req.params.id)) {
        const existing = await CallSession.findById(req.params.id);
        if (
          existing &&
          existing.status === "accepted" &&
          String(existing.calleeId) === String(req.userId)
        ) {
          if (rawDeviceId && existing.calleeDeviceId === rawDeviceId) {
            const meta = ownedAcceptedCallSessions.get(String(existing._id));
            const calleeEndpoint = meta?.endpoints?.callee;
            const unboundCalleeKey =
              existing.callerType !== "ai" &&
              existing.activeOwnerId === SERVER_INSTANCE_ID &&
              !existing.connectedAt &&
              meta?.leaseUntil > Date.now() &&
              !meta.mediaEstablished &&
              calleeEndpoint &&
              !calleeEndpoint.socket &&
              !calleeEndpoint.socketId
                ? calleeEndpoint.key
                : null;
            return res.json({
              ok: true,
              idempotent: true,
              ...(unboundCalleeKey ? { recoveryKey: unboundCalleeKey } : {}),
              call: getSafeCallSession(existing),
            });
          }
          return res.status(409).json({
            ok: false,
            code: "ALREADY_ACCEPTED_ON_OTHER_DEVICE",
            error: "This call was already accepted on another device.",
          });
        }
      }
      return res.status(mapCallActionErrorHttpStatus(result.code)).json({
        ok: false,
        code: result.code,
        error: result.error,
      });
    }

    const recoveryKey = trackAcceptedCallSession(result.session);
    const safeCall = getSafeCallSession(result.session);
    callLifecycleRuntime.clearGraceTimer(safeCall.id, "caller");
    callLifecycleRuntime.clearGraceTimer(safeCall.id, "callee");
    const evtPayload = {
      call: safeCall,
      status: "accepted",
      acceptedByUserId: safeCall.calleeId,
    };
    if (safeCall.callerId) {
      io.to(`user:${safeCall.callerId}`).emit("call:accepted", evtPayload);
    }
    io.to(`user:${safeCall.calleeId}`).emit("call:accepted", evtPayload);
    if (safeCall.callerType === "ai") {
      aiMediaBridge.notifyAccepted(evtPayload);
    }
    callNotificationHooks.onTerminalCall(evtPayload);

    return res.json({ ok: true, recoveryKey, idempotent: false, call: safeCall });
  } catch (error) {
    logSafeError("Call accept route error", error, { component: "server", operation: "httpAcceptCall" });
    return res.status(500).json({ ok: false, error: "Could not accept call." });
  }
});

app.post("/api/calls/:id/reject", authRequired, callHttpActionRateLimit, async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    if (!mongoose.Types.ObjectId.isValid(req.userId)) {
      return res.status(401).json({ ok: false, code: "UNAUTHENTICATED", error: "Invalid user token." });
    }

    const validation = validateCallActionPayload(
      { callId: req.params.id, reason: req.body?.reason },
      true
    );
    if (!validation.valid) {
      return res.status(validation.code === "CALL_NOT_FOUND" ? 404 : 400).json({
        ok: false,
        code: validation.code,
        error: validation.error,
      });
    }

    const result = await rejectCallInvitation({
      callId: validation.value.callId,
      userId: req.userId,
      reason: validation.value.reason,
    });

    if (result.expiredSession) {
      emitExpiredCallSessions([result.expiredSession]);
    }

    if (!result.ok) {
      if (result.code === "INVALID_CALL_STATE") {
        const existing = await CallSession.findById(validation.value.callId);
        if (
          existing &&
          existing.status === "rejected" &&
          String(existing.calleeId) === String(req.userId)
        ) {
          return res.json({
            ok: true,
            idempotent: true,
            call: getSafeCallSession(existing),
          });
        }
      }
      return res.status(mapCallActionErrorHttpStatus(result.code)).json({
        ok: false,
        code: result.code,
        error: result.error,
      });
    }

    const safeCall = getSafeCallSession(result.session);
    callLifecycleRuntime.clearCallRuntime(safeCall.id);
    const evtPayload = {
      call: safeCall,
      status: "rejected",
      reason: safeCall.endReason || "declined",
    };
    if (safeCall.callerType === "ai") {
      aiMediaBridge.notifyRejected(evtPayload);
    }
    if (safeCall.callerId) {
      io.to(`user:${safeCall.callerId}`).emit("call:rejected", evtPayload);
    }
    io.to(`user:${safeCall.calleeId}`).emit("call:rejected", evtPayload);
    callNotificationHooks.onTerminalCall(evtPayload);

    return res.json({ ok: true, idempotent: false, call: safeCall });
  } catch (error) {
    logSafeError("Call reject route error", error, { component: "server", operation: "httpRejectCall" });
    return res.status(500).json({ ok: false, error: "Could not reject call." });
  }
});

app.post("/api/calls/:id/cancel", authRequired, callHttpActionRateLimit, async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    if (!mongoose.Types.ObjectId.isValid(req.userId)) {
      return res.status(401).json({ ok: false, code: "UNAUTHENTICATED", error: "Invalid user token." });
    }
    const validation = validateCallActionPayload({ callId: req.params.id }, false);
    if (!validation.valid) {
      return res.status(validation.code === "CALL_NOT_FOUND" ? 404 : 400).json({
        ok: false,
        code: validation.code,
        error: validation.error,
      });
    }
    const result = await cancelCallInvitation({
      callId: validation.value.callId,
      userId: req.userId,
    });
    if (result.expiredSession) {
      emitExpiredCallSessions([result.expiredSession]);
    }
    if (!result.ok) {
      if (result.code === "INVALID_CALL_STATE") {
        const existing = await CallSession.findById(validation.value.callId);
        if (
          existing &&
          existing.status === "cancelled" &&
          String(existing.callerId) === String(req.userId)
        ) {
          return res.json({
            ok: true,
            idempotent: true,
            call: getSafeCallSession(existing),
          });
        }
      }
      return res.status(mapCallActionErrorHttpStatus(result.code)).json({
        ok: false,
        code: result.code,
        error: result.error,
      });
    }
    const safeCall = getSafeCallSession(result.session);
    callLifecycleRuntime.clearCallRuntime(safeCall.id);
    const evtPayload = {
      call: safeCall,
      status: "cancelled",
      reason: safeCall.endReason || "caller_cancelled",
    };
    if (safeCall.callerId) {
      io.to(`user:${safeCall.callerId}`).emit("call:cancelled", evtPayload);
    }
    io.to(`user:${safeCall.calleeId}`).emit("call:cancelled", evtPayload);
    callNotificationHooks.onTerminalCall(evtPayload);
    return res.json({ ok: true, call: safeCall });
  } catch (error) {
    logSafeError("Call cancel route error", error, { component: "server", operation: "httpCancelCall" });
    return res.status(500).json({ ok: false, error: "Could not cancel call." });
  }
});

app.get("/api/calls/history", authRequired, callHistoryRateLimit, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.userId)) {
      return res.status(401).json({ error: "Invalid user token." });
    }

    const queryCheck = parseCallHistoryQuery(req.query);
    if (!queryCheck.valid) {
      return res.status(400).json({ error: queryCheck.error });
    }

    const historyResult = await getUserCallHistory({
      userId: req.userId,
      limit: queryCheck.limit,
      beforeDate: queryCheck.beforeDate,
      beforeId: queryCheck.beforeId,
      callerType: queryCheck.callerType,
      status: queryCheck.status,
    });

    res.json({
      count: historyResult.calls.length,
      limit: historyResult.limit,
      hasMore: historyResult.hasMore,
      nextCursor: historyResult.nextCursor,
      calls: historyResult.calls,
    });
  } catch (error) {
    logSafeError("Call history fetch error", error, { component: "server", operation: "callHistory" });
    res.status(500).json({ error: "Could not load call history." });
  }
});

app.get("/api/calls/:id", authRequired, callHistoryRateLimit, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.userId)) {
      return res.status(401).json({ error: "Invalid user token." });
    }

    const result = await getAuthorizedCallDetail({
      callId: req.params.id,
      userId: req.userId,
    });

    if (!result.ok) {
      return res.status(result.statusCode || 404).json({
        code: result.code,
        error: result.error,
      });
    }

    return res.json({
      viewerRole: result.viewerRole,
      call: result.call,
    });
  } catch (error) {
    logSafeError("Call detail fetch error", error, { component: "server", operation: "callDetail" });
    return res.status(500).json({ error: "Could not load call details." });
  }
});

const deviceRegisterRateLimit = createOperationRateLimit({
  windowMs: 60000,
  max: 20,
  message: "Too many device registration attempts. Please wait a moment.",
});

app.post("/api/devices/register", authRequired, deviceRegisterRateLimit, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.userId)) {
      return res.status(401).json({ error: "Invalid user token." });
    }

    const validation = validateDeviceRegistration(
      req.body,
      req.headers["user-agent"] || ""
    );
    if (!validation.valid) {
      return res.status(400).json({ error: validation.error });
    }

    const { created, device } = await registerUserDevice({
      userId: req.userId,
      ...validation.value,
    });

    res.status(created ? 201 : 200).json({
      device: getSafeDevice(device),
    });
  } catch (error) {
    if (error?.statusCode === 409) {
      return res.status(409).json({ error: error.message });
    }
    logSafeError("Device registration error", error, { component: "server", operation: "registerDevice" });
    res.status(500).json({ error: "Could not register device." });
  }
});

/* =========================
   TEXT SESSIONS
========================= */

app.post("/api/sessions", authRequired, async (req, res) => {
  try {
    const user = await User.findById(req.userId);

    if (!user) {
      return res.status(404).json({ error: "User account not found." });
    }

    const session = await createGreetingSession(user);

    res.status(201).json({
      session: {
        ...getSessionSummary(session),
        messages: session.messages,
      },
    });
  } catch (error) {
    logSafeError("Create session error", error, { component: "server", operation: "createSession" });
    res.status(500).json({ error: "Could not create a new chat." });
  }
});

app.get("/api/sessions", authRequired, async (req, res) => {
  try {
    const sessions = await Session.find({
      owner: req.userId,
      type: "text",
    })
      .sort({ updatedAt: -1 })
      .select("type title isTitleCustom memorySnapshot createdAt updatedAt messages");

    res.json({
      sessions: sessions.map(getSessionSummary),
    });
  } catch (error) {
    logSafeError("Get text sessions error", error, { component: "server", operation: "listSessions" });
    res.status(500).json({ error: "Could not load your chat archive." });
  }
});

app.get("/api/sessions/:sessionId", authRequired, async (req, res) => {
  try {
    const session = await getOwnedSession(req.params.sessionId, req.userId);

    if (!session) {
      return res.status(404).json({ error: "Session not found." });
    }

    if (session.type === "text") {
      await User.findByIdAndUpdate(req.userId, {
        lastActiveSessionId: session._id,
      });
    }

    res.json({
      session: {
        ...getSessionSummary(session),
        messages: session.messages,
      },
    });
  } catch {
    res.status(400).json({ error: "Invalid session ID." });
  }
});

app.patch("/api/sessions/:sessionId", authRequired, async (req, res) => {
  try {
    const { title } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ error: "A session title is required." });
    }

    const session = await Session.findOneAndUpdate(
      {
        _id: req.params.sessionId,
        owner: req.userId,
      },
      {
        title: title.trim().slice(0, 60),
        isTitleCustom: true,
      },
      { new: true, runValidators: true }
    );

    if (!session) {
      return res.status(404).json({ error: "Session not found." });
    }

    res.json({ session: getSessionSummary(session) });
  } catch {
    res.status(400).json({ error: "Could not rename session." });
  }
});

app.delete("/api/sessions/:sessionId", authRequired, async (req, res) => {
  try {
    const session = await Session.findOneAndDelete({
      _id: req.params.sessionId,
      owner: req.userId,
      type: "text",
    });

    if (!session) {
      return res.status(404).json({ error: "Session not found." });
    }

    await actionLifecycleService
      .cancelPendingActionsBatch({
        actorUserId: req.userId,
        conversationId: session._id.toString(),
        reason: "Chat session deleted.",
      })
      .catch((cleanupErr) => {
        logSafeError("Pending action cleanup on session delete failed", cleanupErr, {
          component: "server",
          operation: "deleteSession",
          correlationId: session._id.toString(),
        });
      });

    const user = await User.findById(req.userId);

    if (
      user?.lastActiveSessionId &&
      user.lastActiveSessionId.toString() === session._id.toString()
    ) {
      const nextSession = await Session.findOne({
        owner: req.userId,
        type: "text",
      }).sort({ updatedAt: -1 });

      user.lastActiveSessionId = nextSession?._id || null;
      await user.save();
    }

    res.json({ message: "Session deleted." });
  } catch {
    res.status(400).json({ error: "Could not delete session." });
  }
});

const memoryRateLimit = createOperationRateLimit({
  windowMs: 60000,
  max: 6,
  message: "Memory snapshot limit reached. Please wait a minute.",
});

app.post("/api/sessions/:sessionId/memory", authRequired, memoryRateLimit, async (req, res) => {
  try {
    const session = await getOwnedSession(
      req.params.sessionId,
      req.userId,
      "text"
    );

    if (!session) {
      return res.status(404).json({ error: "Session not found." });
    }

    if (session.messages.length === 0) {
      return res.status(400).json({
        error: "Send a few messages before creating session memory.",
      });
    }

    const conversation = truncateUtf16Safe(
      redactSecrets(
        stripControlChars(
          session.messages
            .slice(-30)
            .map((message) => `${message.role.toUpperCase()}: ${message.content}`)
            .join("\n"),
          { preserveNewlines: true }
        )
      ),
      24_000
    );

    const llmModel = getLlmModel();
    const completion = await groq.chat.completions.create({
      model: llmModel,
      messages: [
        {
          role: "system",
          content: `
Create a compact memory snapshot of this one conversation.

Return ONLY valid JSON:
{"memories":["short point 1","short point 2"]}

Rules:
- Return 2 to 5 useful points.
- Keep each point under 18 words.
- Include only facts or decisions actually stated.
- Do not invent personal details.
          `,
        },
        { role: "user", content: conversation },
      ],
      temperature: 0.2,
      max_tokens: 180,
    });

    const rawReply = completion.choices[0]?.message?.content || "";

    let parsedMemory;

    try {
      parsedMemory = JSON.parse(
        rawReply.replace(/```json/gi, "").replace(/```/g, "").trim()
      );
    } catch {
      parsedMemory = {
        memories: rawReply
          .split("\n")
          .map((line) => line.replace(/^[-•\d.\s]+/, "").trim())
          .filter(Boolean)
          .slice(0, 5),
      };
    }

    const rawMemories = Array.isArray(parsedMemory?.memories)
      ? parsedMemory.memories
          .filter((item) => typeof item === "string")
          .map((item) => item.trim())
          .filter(Boolean)
          .slice(0, 5)
      : [];
    const memories = sanitizeMemoryItems(rawMemories, {
      maxItems: 5,
    }).map((item) => item.content);

    if (!memories.length) {
      return res.status(500).json({
        error: "Could not create a usable memory snapshot.",
      });
    }

    const updatedSession = await Session.findOneAndUpdate(
      { _id: session._id, owner: req.userId },
      { $set: { memorySnapshot: memories } },
      { returnDocument: "after" }
    );

    if (!updatedSession) {
      return res.status(404).json({ error: "Session not found." });
    }

    res.json({
      memorySnapshot: updatedSession.memorySnapshot,
      session: getSessionSummary(updatedSession),
    });
  } catch (error) {
    logSafeError("Memory snapshot error", error, {
      component: "server",
      operation: "sessionMemorySnapshot",
    });
    const formatted = formatLlmError(
      error,
      getLlmModel(),
      "Could not generate session memory."
    );
    res.status(formatted.status).json({ error: formatted.error });
  }
});

/* =========================
   VOICE ROOMS
========================= */

function getVoiceRoomSummary(room) {
  return {
    id: room._id.toString(),

    title: room.title,

    hostUserId: room.hostUserId,

    hostName: room.hostName,

    status: room.status,

    participants: room.participants,

    transcript: room.transcript,

    createdAt: room.createdAt,

    endedAt: room.endedAt,

    participantCount: room.participants.filter(
      (participant) => !participant.leftAt
    ).length,
  };
}

function getPublicVoiceRoom(room) {
  const hostParticipant = room.participants.find(
    (participant) => participant.isHost
  );

  return {
    ...getVoiceRoomSummary(room),
    inviteCode: room.inviteCode || room._id.toString(),
    hostUserId: room.hostUserId.toString(),
    hostParticipantId: hostParticipant?.participantId || null,
    totalParticipantCount: room.participants.length,
    participants: room.participants
      .filter((participant) => !participant.leftAt)
      .map((participant) => ({
        participantId: participant.participantId,
        userId: participant.userId?.toString() || null,
        name: participant.name,
        isHost: participant.isHost,
        joinedAt: participant.joinedAt,
      })),
    recentlyLeft: room.participants
      .filter((participant) => participant.leftAt)
      .slice(-8)
      .map((participant) => ({
        participantId: participant.participantId,
        userId: participant.userId?.toString() || null,
        name: participant.name,
        isHost: participant.isHost,
        joinedAt: participant.joinedAt,
        leftAt: participant.leftAt,
      })),
    transcript: room.transcript.map((line) => ({
      id: line._id?.toString() || `${line.createdAt}_${line.participantId}`,
      participantId: line.participantId,
      speakerName: line.speakerName,
      speakerType: line.speakerType,
      content: line.content,
      createdAt: line.createdAt,
    })),
  };
}

const voiceRoomCreationRateLimit = createOperationRateLimit({
  windowMs: 60000,
  max: 10,
  message: "Too many Voice Rooms created. Please wait a moment.",
});

/* Host creates a shareable Voice Room */
app.post("/api/voice-rooms", authRequired, voiceRoomCreationRateLimit, async (req, res) => {
  try {
    const { roomName } = req.body;
    const cleanRoomName = roomName?.trim() || "Voice Room";

    const host = await User.findById(req.userId);

    if (!host) {
      return res.status(404).json({ error: "User account not found." });
    }

    const hostParticipantId = `host_${host._id}_${Date.now()}`;
    const inviteCode = crypto.randomBytes(9).toString("base64url");

    const room = await VoiceRoom.create({
      title: cleanRoomName.slice(0, 60),
      hostUserId: host._id,
      hostName: host.name,
      status: "active",
      inviteCode,
      participants: [
        {
          participantId: hostParticipantId,
          name: host.name,
          userId: host._id,
          isHost: true,
          joinedAt: new Date(),
        },
      ],
      transcript: [
        {
          participantId: null,
          speakerName: "CALLBUDDY AI",
          speakerType: "system",
          content: `${host.name} opened this Voice Room. Turn on AI Mic when you want CallBuddy to listen and respond.`,
          createdAt: new Date(),
        },
      ],
    });

    const roomToken = createRoomToken({
      participantId: hostParticipantId,
      roomId: room._id.toString(),
      userId: host._id.toString(),
      isHost: true,
      name: host.name,
    });

    res.status(201).json({
      room: {
        ...getVoiceRoomSummary(room),
        inviteCode,
        hostParticipantId,
        roomToken,
      },
    });
  } catch (error) {
    logSafeError("Create voice room error", error, { component: "server", operation: "createVoiceRoom" });
    res.status(500).json({ error: "Could not create the Voice Room." });
  }
});

/* 
  Anyone with the valid link/invite can view room metadata.
  Private room data (transcripts and participant list) requires active membership!
*/
app.get("/api/voice-rooms/:roomId", async (req, res) => {
  try {
    const room = await findVoiceRoomByIdOrInvite(req.params.roomId);

    if (!room) {
      return res.status(404).json({ error: "Voice Room not found." });
    }

    // Check if caller is authenticated and an active member or host
    let isMember = false;
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;

    if (token) {
      try {
        const decoded = jwt.verify(token, JWT_SECRET);

        if (hasAccountScope(decoded)) {
          const isHost = String(room.hostUserId) === String(decoded.userId);
          const isParticipant = room.participants.some(
            (p) => String(p.userId || "") === String(decoded.userId) && !p.leftAt
          );

          if (isHost || isParticipant) {
            isMember = true;
          }
        } else if (decoded.participantId) {
          // Room credentials identify one active participant.
          if (
            String(decoded.roomId || "") === String(room._id) &&
            room.participants.some(
              (p) => p.participantId === decoded.participantId && !p.leftAt
            )
          ) {
            isMember = true;
          }
        }
      } catch {
        isMember = false;
      }
    }

    if (isMember) {
      return res.json({
        room: {
          ...getPublicVoiceRoom(room),
          isMember: true,
        },
      });
    }

    // Non-members: return only metadata needed to render the Join Screen.
    // Transcripts and full participant lists are strictly protected from non-members!
    res.json({
      room: {
        id: room._id.toString(),
        inviteCode: room.inviteCode || room._id.toString(),
        title: room.title,
        hostName: room.hostName,
        status: room.status,
        endedAt: room.endedAt,
        createdAt: room.createdAt,
        participantCount: room.participants.filter((p) => !p.leftAt).length,
        isMember: false,
      },
    });
  } catch (error) {
    logSafeError("Get voice room error", error, { component: "server", operation: "getVoiceRoom" });
    res.status(400).json({ error: "Invalid Voice Room link." });
  }
});

/* 
  Join Voice Room:
  Anyone with the valid link can join.
  Returns verified participant identity and roomToken for Socket/API access.
*/
app.post("/api/voice-rooms/:roomId/join", async (req, res) => {
  try {
    const room = await findVoiceRoomByIdOrInvite(req.params.roomId);

    if (!room) {
      return res.status(404).json({ error: "Voice Room not found." });
    }

    if (room.status === "ended") {
      return res.status(410).json({ error: "This Voice Room has ended." });
    }

    let loggedInUser = null;
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7)
      : null;

    if (token) {
      try {
        const decoded = jwt.verify(token, JWT_SECRET);
        if (hasAccountScope(decoded)) {
          loggedInUser = await User.findById(decoded.userId);
        }
      } catch {
        loggedInUser = null;
      }
    }

    const typedName = req.body?.name?.trim();
    const participantName = loggedInUser?.name || typedName;

    if (!participantName || participantName.length < 2) {
      return res.status(400).json({
        error: "Please enter a name with at least 2 characters.",
      });
    }

    // If already joined as registered user, reuse participant identity
    if (loggedInUser) {
      const existingParticipant = room.participants.find(
        (participant) =>
          String(participant.userId || "") === String(loggedInUser._id) &&
          !participant.leftAt
      );

      if (existingParticipant) {
        const roomToken = createRoomToken({
          participantId: existingParticipant.participantId,
          roomId: room._id.toString(),
          userId: loggedInUser._id.toString(),
          isHost: existingParticipant.isHost,
          name: existingParticipant.name,
        });

        return res.json({
          participant: {
            participantId: existingParticipant.participantId,
            name: existingParticipant.name,
            isHost: existingParticipant.isHost,
            isLoggedIn: true,
            roomToken,
          },
          room: {
            ...getPublicVoiceRoom(room),
            isMember: true,
          },
        });
      }
    }

    const participantId = `guest_${Date.now()}_${Math.random()
      .toString(36)
      .slice(2, 8)}`;

    room.participants.push({
      participantId,
      name: participantName.slice(0, 40),
      userId: loggedInUser?._id || null,
      isHost: false,
      joinedAt: new Date(),
    });

    room.transcript.push({
      participantId,
      speakerName: "SYSTEM",
      speakerType: "system",
      content: `${participantName} joined the room.`,
      createdAt: new Date(),
    });

    await room.save();

    const roomToken = createRoomToken({
      participantId,
      roomId: room._id.toString(),
      userId: loggedInUser?._id?.toString() || null,
      isHost: false,
      name: participantName,
    });

    io.to(`voice-room:${room._id}`).emit("voice-room:updated", {
      room: getPublicVoiceRoom(room),
      event: "participant-joined",
    });

    res.status(201).json({
      participant: {
        participantId,
        name: participantName,
        isHost: false,
        isLoggedIn: Boolean(loggedInUser),
        roomToken,
      },
      room: {
        ...getPublicVoiceRoom(room),
        isMember: true,
      },
    });
  } catch (error) {
    logSafeError("Join voice room error", error, { component: "server", operation: "joinVoiceRoom" });
    res.status(500).json({ error: "Could not join the Voice Room." });
  }
});

/* 
  Guest leaves: only that guest disconnects.
  Caller must prove ownership of participant identity via token to prevent unauthorized kicks.
*/
app.post("/api/voice-rooms/:roomId/leave", async (req, res) => {
  try {
    const { participantId, roomToken: bodyRoomToken } = req.body || {};

    if (!participantId) {
      return res.status(400).json({ error: "participantId is required." });
    }

    const room = await findVoiceRoomByIdOrInvite(req.params.roomId);

    if (!room) {
      return res.status(404).json({ error: "Voice Room not found." });
    }

    const participant = room.participants.find(
      (item) => item.participantId === participantId
    );

    if (!participant) {
      return res.status(404).json({ error: "Participant not found." });
    }

    // Authorization check: Verify caller owns this participant identity
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7)
      : bodyRoomToken || null;

    if (!token) {
      return res.status(401).json({ error: "Authentication required to leave room." });
    }

    let isAuthorized = false;
    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      if (
        decoded.participantId === participantId &&
        decoded.roomId &&
        String(decoded.roomId) === String(room._id)
      ) {
        isAuthorized = true;
      } else if (
        hasAccountScope(decoded) &&
        participant.userId &&
        String(decoded.userId) === String(participant.userId)
      ) {
        isAuthorized = true;
      } else if (decoded.participantId === participantId && !decoded.roomId) {
        return res.status(401).json({ error: "Invalid leave authorization." });
      }
    } catch {
      return res.status(401).json({ error: "Invalid leave authorization." });
    }

    if (!isAuthorized) {
      return res.status(403).json({ error: "You cannot leave on behalf of another participant." });
    }

    if (participant.isHost) {
      return res.status(403).json({
        error: "The host must use End Room for Everyone.",
      });
    }

    if (!participant.leftAt) {
      participant.leftAt = new Date();

      room.transcript.push({
        participantId,
        speakerName: "SYSTEM",
        speakerType: "system",
        content: `${participant.name} left the room.`,
        createdAt: new Date(),
      });

      await room.save();

      io.to(`voice-room:${room._id}`).emit("voice-room:updated", {
        room: getPublicVoiceRoom(room),
        event: "participant-left",
      });
    }

    res.json({
      message: "You left the Voice Room.",
      room: getPublicVoiceRoom(room),
    });
  } catch (error) {
    logSafeError("Leave voice room error", error, { component: "server", operation: "leaveVoiceRoom" });
    res.status(500).json({ error: "Could not leave the Voice Room." });
  }
});

/* Only the creator can end the room for everyone */
app.post("/api/voice-rooms/:roomId/end", authRequired, async (req, res) => {
  try {
    const room = await findVoiceRoomByIdOrInvite(req.params.roomId);

    if (!room || String(room.hostUserId) !== String(req.userId)) {
      return res.status(404).json({
        error: "Voice Room not found or you are not the host.",
      });
    }

    if (room.status !== "ended") {
      room.status = "ended";
      room.endedAt = new Date();

      room.participants.forEach((participant) => {
        if (!participant.leftAt) {
          participant.leftAt = new Date();
        }
      });

      room.transcript.push({
        participantId: null,
        speakerName: "SYSTEM",
        speakerType: "system",
        content: "The host ended the Voice Room for everyone.",
        createdAt: new Date(),
      });

      await room.save();

      io.to(`voice-room:${room._id}`).emit("voice-room:ended", {
        room: getPublicVoiceRoom(room),
      });
    }

    res.json({
      message: "Voice Room ended for everyone.",
      room: getPublicVoiceRoom(room),
    });
  } catch (error) {
    logSafeError("End voice room error", error, { component: "server", operation: "endVoiceRoom" });
    res.status(500).json({ error: "Could not end the Voice Room." });
  }
});

/* =========================
   VOICE ROOM MESSAGES
========================= */

function shouldCallBuddyReply(message) {
  return shouldCallBuddyReplyFromMemory(message);
}

function getVoiceRoomParticipant(room, participantId) {
  return room.participants.find(
    (participant) =>
      participant.participantId === participantId && !participant.leftAt
  );
}

voiceRoomAudioPipeline = createVoiceRoomAudioPipeline({
  io,
  llmClient: groq,
  intelligenceEngine: centralIntelligence,
  speechProvider,
  VoiceRoom,
  getPublicVoiceRoom,
  getVoiceRoomParticipant,
  findVoiceRoomByIdOrInvite,
});

const roomMessageRateLimit = createOperationRateLimit({
  windowMs: 60000,
  max: 25,
  message: "Too many messages sent. Please slow down.",
});

app.post("/api/voice-rooms/:roomId/message", roomMessageRateLimit, async (req, res) => {
  try {
    const { participantId, message, roomToken: bodyRoomToken } = req.body || {};

    if (typeof participantId !== "string" || !participantId.trim()) {
      return res.status(400).json({
        error: "participantId is required.",
      });
    }

    if (typeof message !== "string") {
      return res.status(400).json({
        error: "Message must be text.",
      });
    }

    if (message.length > 16_000) {
      return res.status(400).json({
        error: "Message exceeds maximum allowed length.",
      });
    }

    const cleanMessage = truncateUtf16Safe(
      stripBoundaryTags(
        redactSecrets(stripControlChars(message, { preserveNewlines: true }))
      ).trim(),
      3000
    ).trim();

    if (!cleanMessage) {
      return res.status(400).json({
        error: "Message is required.",
      });
    }

    const room = await findVoiceRoomByIdOrInvite(req.params.roomId);

    if (!room) {
      return res.status(404).json({
        error: "Voice Room not found.",
      });
    }

    if (room.status === "ended") {
      return res.status(410).json({
        error: "This Voice Room has ended.",
      });
    }

    const participant = getVoiceRoomParticipant(room, participantId);

    if (!participant) {
      return res.status(403).json({
        error: "You are not an active participant in this Voice Room.",
      });
    }

    // Verify sender owns the participantId to prevent identity spoofing
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7)
      : bodyRoomToken || null;

    if (!token) {
      return res.status(401).json({ error: "Authentication required to send message." });
    }

    let isAuthorized = false;
    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      if (
        decoded.participantId === participantId &&
        decoded.roomId &&
        String(decoded.roomId) === String(room._id)
      ) {
        isAuthorized = true;
      } else if (
        hasAccountScope(decoded) &&
        participant.userId &&
        String(decoded.userId) === String(participant.userId)
      ) {
        isAuthorized = true;
      } else if (decoded.participantId === participantId && !decoded.roomId) {
        return res.status(401).json({ error: "Invalid message authorization." });
      }
    } catch {
      return res.status(401).json({ error: "Invalid message authorization." });
    }

    if (!isAuthorized) {
      return res.status(403).json({ error: "Cannot send message as another participant." });
    }

    const userLine = {
      participantId: participant.participantId,
      speakerName: participant.name,
      speakerType: participant.isHost ? "host" : "guest",
      content: cleanMessage,
      createdAt: new Date(),
    };

    const roomSnapshotForAi = {
      ...room.toObject(),
      transcript: [...room.transcript, userLine],
    };

    const aiWasCalled = shouldCallBuddyReply(cleanMessage);

    let assistantLine = null;

    if (aiWasCalled) {
      const reply = await createVoiceRoomAiReply({
        client: groq,
        intelligenceEngine: centralIntelligence,
        room: roomSnapshotForAi,
        currentLine: userLine,
        isPrivateMode: false,
        participantId: participant.participantId,
      });

      assistantLine = {
        participantId: null,
        speakerName: "CALLBUDDY AI",
        speakerType: "assistant",
        content: reply,
        createdAt: new Date(),
      };
    }

    const linesToAppend = assistantLine ? [userLine, assistantLine] : [userLine];
    const updatedRoom = await VoiceRoom.findOneAndUpdate(
      { _id: room._id, status: "active" },
      {
        $push: {
          transcript: linesToAppend.length === 1 ? linesToAppend[0] : { $each: linesToAppend },
        },
      },
      { returnDocument: "after", runValidators: true }
    );

    if (!updatedRoom) {
      return res.status(410).json({
        error: "This Voice Room has ended.",
      });
    }

    const publicRoom = getPublicVoiceRoom(updatedRoom);

    io.to(`voice-room:${updatedRoom._id}`).emit("voice-room:updated", {
      room: publicRoom,
      event: assistantLine ? "ai-replied" : "message-sent",
    });

    res.json({
      userMessage: userLine,
      assistantMessage: assistantLine,
      aiWasCalled,
      room: publicRoom,
    });
  } catch (error) {
    logSafeError("Voice Room message error", error, {
      component: "server",
      operation: "voiceRoomMessage",
      roomId: String(req.params?.roomId || ""),
    });
    const formatted = formatLlmError(
      error,
      getLlmModel(),
      "CallBuddy could not process the Voice Room message."
    );
    res.status(formatted.status).json({
      error: formatted.error,
    });
  }
});
/* =========================
   CHAT
========================= */

const chatRateLimit = createOperationRateLimit({
  windowMs: 60000,
  max: 30,
  message: "Too many messages sent. Please slow down.",
});

const chatIntelligenceAdapter = createChatIntelligenceAdapter({
  intelligenceEngine: centralIntelligence,
  SessionModel: Session,
  UserModel: User,
  AiCallPreferencesModel: AiCallPreferences,
  actionLifecycleService,
  resolveSessionSummary: getSessionSummary,
  memoryExtractor,
  createSessionTitleFn: createSessionTitle,
});

app.post("/api/chat", authRequired, chatRateLimit, async (req, res) => {
  const abortController = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) {
      abortController.abort(new Error("Client disconnected"));
    }
  };
  res.on("close", onClose);

  try {
    const { sessionId, message, clientRequestId, timezone } = req.body || {};
    const headerIdemKey =
      typeof req.headers["x-idempotency-key"] === "string"
        ? req.headers["x-idempotency-key"]
        : undefined;

    const result = await chatIntelligenceAdapter.processChatTurn({
      userId: req.userId,
      sessionId,
      message,
      clientTimezone: typeof timezone === "string" ? timezone : null,
      clientRequestId: clientRequestId ?? headerIdemKey,
      signal: abortController.signal,
    });

    if (res.writableEnded || res.destroyed) {
      return;
    }

    return res.status(result.status).json(result.body);
  } catch (error) {
    logSafeError("Chat endpoint error", error, { component: "server", operation: "chat" });
    if (!res.writableEnded && !res.destroyed) {
      return res.status(500).json({
        error: "Something went wrong while talking to CallBuddy AI.",
      });
    }
  } finally {
    res.off("close", onClose);
  }
});

/* =========================
   CALL PREVIEW
========================= */

const callPreviewRateLimit = createOperationRateLimit({
  windowMs: 60000,
  max: 10,
  message: "Call preview generation limit reached. Please slow down.",
});

function sanitizeCallPreviewInputField(value, { fallback = "", maxChars = 120 } = {}) {
  const cleaned = truncateUtf16Safe(
    stripBoundaryTags(
      redactSecrets(
        stripControlChars(truncateUtf16Safe(String(value || ""), maxChars * 4), {
          preserveNewlines: false,
        })
      )
    ).trim(),
    maxChars
  ).trim();
  return cleaned || fallback;
}

function sanitizeCallPreviewOutput(rawReply = "") {
  const candidate = String(rawReply || "")
    .replace(/```json/gi, "")
    .replace(/```/g, "")
    .trim();

  let parsed = null;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    if (firstBrace < 0 || lastBrace <= firstBrace) {
      return null;
    }
    try {
      parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
    } catch {
      return null;
    }
  }

  if (!isPlainObjectStrict(parsed) || hasUnsafeKeysRecursive(parsed)) {
    return null;
  }

  const scrubPreviewField = (value, maxChars) => {
    if (typeof value !== "string") return "";
    const tagStripped = stripControlChars(truncateUtf16Safe(value, maxChars * 4), {
      preserveNewlines: false,
    })
      .replace(/<[^>]*>/g, " ")
      .replace(/[<>]/g, " ");
    const stripped = redactSecrets(tagStripped)
      .replace(/\s+/g, " ")
      .trim();
    return truncateUtf16Safe(stripped, maxChars).trim();
  };

  const title = scrubPreviewField(parsed.title, 120);
  const estimatedDuration =
    scrubPreviewField(parsed.estimatedDuration, 40) || "30 seconds";

  if (
    !title ||
    !Array.isArray(parsed.steps) ||
    parsed.steps.length === 0 ||
    parsed.steps.length > 6
  ) {
    return null;
  }

  const steps = [];
  for (const rawStep of parsed.steps) {
    if (!isPlainObjectStrict(rawStep) || hasUnsafeKeysRecursive(rawStep)) {
      return null;
    }
    const label = scrubPreviewField(rawStep.label, 40);
    const text = scrubPreviewField(rawStep.text, 500);
    if (!label || !text) {
      return null;
    }
    steps.push({ label, text });
  }

  return {
    title,
    estimatedDuration,
    steps,
  };
}

app.post("/api/call-preview", authRequired, callPreviewRateLimit, async (req, res) => {
  const abortController = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  };
  res.on("close", onClose);

  try {
    if (!isPlainObjectStrict(req.body)) {
      return res.status(400).json({ error: "Invalid call preview payload." });
    }

    const { recipientName, purpose, duration, script } = req.body;

    if (typeof recipientName !== "string") {
      return res.status(400).json({ error: "Recipient name must be a string." });
    }
    const trimmedRecipient = recipientName.trim();
    if (!trimmedRecipient || trimmedRecipient.length > 120) {
      return res.status(400).json({
        error: "Recipient name is required and must be 120 characters or fewer.",
      });
    }

    const optionalFields = [
      ["purpose", purpose, 500],
      ["duration", duration, 60],
      ["script", script, 1200],
    ];
    for (const [fieldName, fieldVal, maxLen] of optionalFields) {
      if (fieldVal !== undefined && fieldVal !== null) {
        if (typeof fieldVal !== "string") {
          return res.status(400).json({
            error: `${fieldName} must be a string.`,
          });
        }
        if (fieldVal.length > maxLen) {
          return res.status(400).json({
            error: `${fieldName} exceeds maximum allowed length.`,
          });
        }
      }
    }

    const safeRecipient = sanitizeCallPreviewInputField(trimmedRecipient, { maxChars: 120 });
    if (!safeRecipient) {
      return res.status(400).json({ error: "Recipient name is required." });
    }
    const safePurpose = sanitizeCallPreviewInputField(purpose, {
      fallback: "Call reminder or update",
      maxChars: 500,
    });
    const safeDuration = sanitizeCallPreviewInputField(duration, {
      fallback: "30 seconds",
      maxChars: 60,
    });
    const safeScript = sanitizeCallPreviewInputField(script, {
      fallback: "No custom opening script provided.",
      maxChars: 1200,
    });

    const previewInput = [
      `Recipient name: ${safeRecipient}`,
      `Call purpose: ${safePurpose}`,
      `Target duration: ${safeDuration}`,
      `Opening script: ${safeScript}`,
    ].join("\n");

    const aiResult = await centralIntelligence.generateTurn({
      requestId: crypto.randomUUID(),
      channel: "call_preview",
      conversationId: `preview:${String(req.userId)}`,
      auth: {
        actorUserId: req.userId,
        isGuest: false,
        allowMemoryRead: false,
      },
      input: {
        text: previewInput,
      },
      signal: abortController.signal,
    });

    if (res.writableEnded || res.destroyed) {
      return;
    }

    if (!aiResult.ok) {
      logSafeError(
        "Call preview generation failed",
        Object.assign(new Error(aiResult.error?.message || "Call preview generation failed"), {
          status: aiResult.error?.httpStatus,
          code: aiResult.error?.code,
        }),
        { component: "server", operation: "callPreview" }
      );
      return res.status(aiResult.error?.httpStatus || 500).json({
        error: aiResult.error?.message || "Could not generate the call preview.",
      });
    }

    const preview = sanitizeCallPreviewOutput(aiResult.text);
    if (!preview) {
      return res.status(500).json({
        error: "CallBuddy could not format the call preview.",
      });
    }

    return res.json({ preview });
  } catch (error) {
    logSafeError("Call preview error", error, {
      component: "server",
      operation: "callPreview",
    });
    const formatted = formatLlmError(
      error,
      getLlmModel(),
      "Could not generate the call preview."
    );
    if (!res.writableEnded && !res.destroyed) {
      res.status(formatted.status).json({
        error: formatted.error,
      });
    }
  } finally {
    res.off("close", onClose);
  }
});

async function handleScheduledAiCallCancelled(scheduledCallDoc) {
  if (!scheduledCallDoc?._id) return;
  const cancelRes = await cancelAiCallInvitation({
    scheduledAiCallId: scheduledCallDoc._id,
    callId: scheduledCallDoc.callSessionId || null,
    reason: "caller_cancelled",
  });
  if (!cancelRes.ok || !cancelRes.session) return;

  const safeCall = getSafeCallSession(cancelRes.session);
  const evtPayload = {
    call: safeCall,
    status: "cancelled",
    reason: safeCall.endReason || "caller_cancelled",
  };
  aiMediaBridge.notifyCancelled(evtPayload);
  if (safeCall.calleeId) {
    io.to(`user:${safeCall.calleeId}`).emit("call:cancelled", evtPayload);
  }
  callLifecycleRuntime.clearCallRuntime(safeCall.id);
  callNotificationHooks.onTerminalCall(evtPayload);
}

app.use(
  "/api/ai-calls",
  createAiCallsRouter({
    authRequired,
    createOperationRateLimit,
    onScheduleCancelled: handleScheduledAiCallCancelled,
  })
);

app.use(
  "/api/memory",
  createMemoryRouter({
    authRequired,
    createOperationRateLimit,
    persistentMemoryStore,
  })
);

app.use(
  "/api/actions",
  createActionsRouter({
    authRequired,
    createOperationRateLimit,
    actionLifecycleService,
  })
);

app.use(
  "/api/push",
  createPushRouter({
    authRequired,
    createOperationRateLimit,
    webPushService,
  })
);

/* =========================
   VOICE ARCHIVE
========================= */

/* Logged-in user sees only Voice Rooms they created */
app.get("/api/voice-archive", authRequired, async (req, res) => {
  try {
    const rooms = await VoiceRoom.find({
      hostUserId: req.userId,
    })
      .sort({ updatedAt: -1 })
      .select("title hostName status createdAt updatedAt endedAt transcript participants inviteCode");

    const archive = rooms.map((room) => ({
      id: room._id.toString(),
      inviteCode: room.inviteCode || room._id.toString(),
      title: room.title,
      hostName: room.hostName,
      status: room.status,
      createdAt: room.createdAt,
      updatedAt: room.updatedAt,
      endedAt: room.endedAt,
      messageCount: room.transcript.length,
      participantCount: room.participants.length,
      preview:
        room.transcript
          .slice(-1)[0]
          ?.content?.slice(0, 100) || "No voice activity yet.",
    }));

    res.json({ archive });
  } catch (error) {
    logSafeError("Load voice archive error", error, { component: "server", operation: "voiceArchive" });
    res.status(500).json({
      error: "Could not load the Voice Archive.",
    });
  }
});

/* Host can open one of their archived Voice Rooms */
app.get("/api/voice-archive/:roomId", authRequired, async (req, res) => {
  try {
    const isObjectId = mongoose.Types.ObjectId.isValid(req.params.roomId);
    const query = isObjectId
      ? { $or: [{ _id: req.params.roomId }, { inviteCode: req.params.roomId }], hostUserId: req.userId }
      : { inviteCode: req.params.roomId, hostUserId: req.userId };

    const room = await VoiceRoom.findOne(query);

    if (!room) {
      return res.status(404).json({
        error: "Voice archive item not found.",
      });
    }

    res.json({
      room: getPublicVoiceRoom(room),
    });
  } catch {
    res.status(400).json({
      error: "Invalid Voice Archive item.",
    });
  }
});

app.use((err, req, res, next) => {
  if (!err) {
    return next();
  }
  if (res.headersSent) {
    return next(err);
  }
  if (err.type === "entity.too.large" || err.status === 413 || err.statusCode === 413) {
    return res.status(413).json({ error: "Request body is too large." });
  }
  if (
    err.type === "entity.parse.failed" ||
    (err instanceof SyntaxError && (err.status === 400 || err.statusCode === 400) && "body" in err)
  ) {
    return res.status(400).json({ error: "Malformed JSON request body." });
  }
  logSafeError("Unhandled express error", err, {
    component: "server",
    operation: "expressErrorMiddleware",
  });
  return res.status(500).json({ error: "Internal server error." });
});

if (require.main === module) {
  const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!mongoUri) {
    console.error("FATAL: MONGODB_URI environment variable is missing.");
    process.exit(1);
  }

  const aiMediaExecutor = createAiMediaExecutor({
    io,
    presenceRegistry,
    aiMediaBridge,
    groqClient: groq,
    intelligenceEngine: centralIntelligence,
    speechProvider,
    isRecipientPushReachable: (uid) => webPushService.isUserPushReachable(uid, { strict: true }),
    onIncomingCallCreated: ({ call }) => callNotificationHooks.onIncomingCall({ call }),
    onIncomingCallTerminated: (evtPayload) => callNotificationHooks.onTerminalCall(evtPayload),
    onCallSessionEnded: (evtPayload) => {
      if (evtPayload?.call?.id) {
        untrackAcceptedCallSession(evtPayload.call.id, evtPayload.call);
      }
    },
  });
  const aiCallWorker = createAiCallWorker({
    aiMediaExecutor,
  });
  let isShuttingDown = false;

  async function shutdownGracefully(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.info(`Received ${signal}. Stopping scheduled AI call worker and closing server...`);
    const forceExitTimer = setTimeout(() => {
      process.exit(0);
    }, 5000);
    if (typeof forceExitTimer.unref === "function") {
      forceExitTimer.unref();
    }
    try {
      callLifecycleRuntime.destroy();
      chatIntelligenceAdapter.close();
      await memoryExtractor.flushPendingExtractions();
      await aiCallWorker.stop();
      await aiMediaExecutor.shutdown();
    } catch (err) {
      logSafeError("Error stopping AI call worker", err, { component: "server", operation: "shutdownGracefully" });
    }
    try {
      io.close();
      await new Promise((resolve) => server.close(resolve));
      if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
      }
    } catch (err) {
      logSafeError("Error during server shutdown", err, { component: "server", operation: "shutdownGracefully" });
    }
    clearTimeout(forceExitTimer);
    process.exit(0);
  }

  process.once("SIGINT", () => void shutdownGracefully("SIGINT"));
  process.once("SIGTERM", () => void shutdownGracefully("SIGTERM"));

  mongoose
    .connect(mongoUri)
    .then(async () => {
      await User.createIndexes();
      await Device.createIndexes();
      await PushSubscription.createIndexes();
      await CallSession.createIndexes();
      await ScheduledAiCall.createIndexes();
      await AiCallPreferences.createIndexes();
      await AiCallTranscript.createIndexes();
      await UserMemory.createIndexes();
      await UserMemoryPreferences.createIndexes();
      await AiAction.createIndexes();
      await migrateLegacyDefaultAiPreferences();
      await sweepExpiredCallInvitations({ force: true });
      await sweepOrphanedAcceptedCallSessions({ force: true, excludeOwnerId: "" });
      await recoverOrphanedAiCallsOnStartup();
      await actionLifecycleService.recoverStaleInFlightActions();
      aiCallWorker.start();
      console.info(
        `✅ MongoDB Connected! Scheduled AI worker active (poll=${aiCallWorker.pollIntervalMs}ms).`
      );
      server.listen(PORT, HOST, () => {
        const protocol = isHttpsServer ? "https" : "http";
        const displayHost = HOST === "0.0.0.0" ? "localhost" : HOST;
        console.info(`CallBuddy AI server running at ${protocol}://${displayHost}:${PORT} (bound to ${HOST})`);
      });
    })
    .catch((err) => {
      logSafeError("MongoDB startup error", err, {
        component: "server",
        operation: "startup",
      });
      process.exit(1);
    });
}

module.exports = {
  groq,
  centralIntelligence,
  persistentMemoryStore,
  memoryExtractor,
  chatIntelligenceAdapter,
  toolRegistry,
  toolPolicy,
  toolOrchestrator,
  toolAuditLogger,
  actionLifecycleService,
  app,
  server,
  io,
  findVoiceRoomByIdOrInvite,
  createToken,
  createRoomToken,
  JWT_SECRET,
  getPublicVoiceRoom,
  getSafeUser,
  getDiscoveryUser,
  getSafeDevice,
  presenceRegistry,
  aiMediaBridge,
  callLifecycleRuntime,
  callNotificationHooks,
  webPushService,
  handleScheduledAiCallCancelled,
  socketAuthMiddleware,
  handleSocketConnection,
  sweepStalePresenceSockets,
  sweepExpiredCallInvitations,
  sweepOrphanedAcceptedCallSessions,
  renewOwnedAcceptedCallLeases,
  SERVER_INSTANCE_ID,
  ownedAcceptedCallSessions,
  callInviteRateLimits,
  callSignalRateLimits,
  parseAllowedOrigins,
  isOriginAllowed,
  resolveServerTlsOptions,
};
