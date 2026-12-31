const crypto = require("node:crypto");
const { validateObjectId, withScheduleLocks } = require("../aiCallLocks");
const { canonicalizeIanaTimezone, getZonedWallClockParts } = require("../aiCallValidation");
const { DEFAULT_CHANNEL_CONFIG } = require("../intelligence/contracts");
const { redactSecrets } = require("../intelligence/safetyGuard");
const { CHAT_DEFAULT_TOOL_PERMISSIONS } = require("../tools/toolPolicy");

const DEFAULT_IDEMPOTENCY_TTL_MS = 5 * 60 * 1000;
const DEFAULT_IDEMPOTENCY_MAX_ENTRIES = 1000;
const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_SESSION_TITLE_LENGTH = 60;
const MAX_CHAT_INPUT_CHARS = DEFAULT_CHANNEL_CONFIG.chat.maxInputChars;

function hashNormalizedMessage(cleanMessage) {
  return crypto.createHash("sha256").update(String(cleanMessage || ""), "utf8").digest("hex");
}

function defaultCreateSessionTitle(message) {
  const cleaned = String(message || "")
    .replace(/[^\w\s]/g, "")
    .trim()
    .split(/\s+/)
    .slice(0, 5)
    .join(" ");

  if (!cleaned) return "New Transmission";
  return (cleaned.charAt(0).toUpperCase() + cleaned.slice(1)).slice(0, MAX_SESSION_TITLE_LENGTH);
}

function raceWithCallerSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.resolve({
      status: 499,
      body: { error: "AI request was cancelled." },
    });
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      resolve({
        status: 499,
        body: { error: "AI request was cancelled." },
      });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (res) => {
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

function createChatIntelligenceAdapter({
  intelligenceEngine,
  SessionModel,
  UserModel,
  AiCallPreferencesModel = null,
  actionLifecycleService = null,
  resolveSessionSummary,
  memoryExtractor = null,
  createSessionTitleFn = defaultCreateSessionTitle,
  idempotencyTtlMs = DEFAULT_IDEMPOTENCY_TTL_MS,
  idempotencyMaxEntries = DEFAULT_IDEMPOTENCY_MAX_ENTRIES,
  logger = console,
} = {}) {
  const completedCache = new Map(); // cacheKey -> { status, body, messageDigest, expiresAt }
  const inFlightRequests = new Map(); // cacheKey -> { promise, addWaiter, messageDigest, isAborted }

  const pruneTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of completedCache.entries()) {
      if (now > entry.expiresAt) {
        completedCache.delete(key);
      }
    }
  }, 60_000);
  if (typeof pruneTimer.unref === "function") {
    pruneTimer.unref();
  }

  function getCompletedMatch(cacheKey, messageDigest) {
    if (!cacheKey) return null;
    const cached = completedCache.get(cacheKey);
    if (!cached) return null;
    if (cached.expiresAt <= Date.now()) {
      completedCache.delete(cacheKey);
      return null;
    }
    if (cached.messageDigest !== messageDigest) {
      return {
        status: 409,
        body: { error: "Idempotency key was already used with a different message." },
      };
    }
    return { status: cached.status, body: cached.body };
  }

  function storeCompleted(cacheKey, result, messageDigest) {
    if (!cacheKey || !messageDigest || result?.status !== 200) return;
    if (completedCache.size >= idempotencyMaxEntries) {
      const oldestKey = completedCache.keys().next().value;
      if (oldestKey !== undefined) {
        completedCache.delete(oldestKey);
      }
    }
    completedCache.set(cacheKey, {
      status: result.status,
      body: result.body,
      messageDigest,
      expiresAt: Date.now() + idempotencyTtlMs,
    });
  }

  async function executeLockedTurn({
    cleanUserId,
    cleanSessionId,
    cleanMessage,
    clientTimezone = null,
    messageDigest,
    cleanIdemKey,
    cacheKey,
    executionSignal,
  }) {
    return withScheduleLocks([`chat:${cleanSessionId}`], async () => {
      // Re-check completed cache inside the session lock in case a retiring aborted flight
      // committed right as its caller disconnected and a retry queued behind this lock.
      const lockedCacheHit = getCompletedMatch(cacheKey, messageDigest);
      if (lockedCacheHit) {
        return lockedCacheHit;
      }

      if (executionSignal?.aborted) {
        return { status: 499, body: { error: "AI request was cancelled." } };
      }

      const session = await SessionModel.findOne({
        _id: cleanSessionId,
        owner: cleanUserId,
      });

      if (!session) {
        return {
          status: 404,
          body: { error: "Session not found or you do not have access." },
        };
      }

      const existingMessages = Array.isArray(session.messages) ? session.messages : [];
      const expectedMessageCount = existingMessages.length;
      const shouldUpdateTitle =
        session.type === "text" && expectedMessageCount <= 1 && !session.isTitleCustom;
      const nextTitle = shouldUpdateTitle
        ? String(createSessionTitleFn(cleanMessage) || "New Transmission").slice(0, MAX_SESSION_TITLE_LENGTH)
        : session.title;

      // Reserve 1 slot for <current_user_input> to preserve the 12-message window
      const priorHistory = existingMessages.slice(-11).map((item) => ({
        role: item.role,
        content: item.content,
      }));

      const cleanClientTimezone = canonicalizeIanaTimezone(clientTimezone);
      let userTimezone = cleanClientTimezone || "UTC";
      if (!cleanClientTimezone && AiCallPreferencesModel && typeof AiCallPreferencesModel.findOne === "function") {
        try {
          const prefs = await AiCallPreferencesModel.findOne({ userId: cleanUserId }).select("timezone").lean();
          userTimezone = canonicalizeIanaTimezone(prefs?.timezone) || "UTC";
        } catch {
          userTimezone = "UTC";
        }
      }
      const nowClock = new Date();
      const localClock = getZonedWallClockParts(nowClock, userTimezone);
      const currentLocalDateTime = `${localClock.year}-${String(localClock.month).padStart(2, "0")}-${String(localClock.day).padStart(2, "0")} ${String(localClock.hour).padStart(2, "0")}:${String(localClock.minute).padStart(2, "0")}`;

      const requestId = `chat_${crypto.randomBytes(6).toString("hex")}`;
      const engineResponse = await intelligenceEngine.generateTurn({
        requestId,
        channel: "chat",
        conversationId: cleanSessionId,
        auth: {
          actorUserId: cleanUserId,
          isGuest: false,
          isPrivateMode: false,
          allowMemoryRead: true,
          allowPersistentMemoryRead: session.type === "text",
          allowMemoryWrite: false,
          allowToolExecution: session.type === "text",
          permissions: session.type === "text" ? [...CHAT_DEFAULT_TOOL_PERMISSIONS] : [],
        },
        channelMetadata: {
          currentUtcIso: nowClock.toISOString(),
          userTimezone,
          currentLocalDateTime,
        },
        concurrency: {
          idempotencyKey: cleanIdemKey,
          expectedContextVersion: expectedMessageCount,
        },
        input: {
          text: cleanMessage,
        },
        history: priorHistory,
        sessionDoc: session,
        signal: executionSignal,
      });

      const cleanupCreatedActions = async (ids, reason) => {
        if (
          actionLifecycleService &&
          typeof actionLifecycleService.cancelPendingActionsBatch === "function" &&
          Array.isArray(ids) &&
          ids.length > 0
        ) {
          await actionLifecycleService
            .cancelPendingActionsBatch({
              actorUserId: cleanUserId,
              conversationId: cleanSessionId,
              actionIds: ids,
              reason,
            })
            .catch((cleanupErr) => {
              logger?.error?.(
                "Pending action cleanup failed:",
                redactSecrets(cleanupErr?.message || cleanupErr)
              );
            });
        }
      };

      const createdPendingActionIds = Array.isArray(engineResponse.createdActionIds)
        ? engineResponse.createdActionIds.filter(Boolean)
        : [];

      if (!engineResponse.ok) {
        await cleanupCreatedActions(
          createdPendingActionIds,
          "Chat response failed before saving."
        );
        return {
          status: engineResponse.error?.httpStatus || 500,
          body: {
            error:
              engineResponse.error?.message ||
              "Something went wrong while talking to CallBuddy AI.",
          },
        };
      }

      const now = new Date();
      const pendingActions = Array.isArray(engineResponse.pendingActions)
        ? engineResponse.pendingActions
        : [];
      const userMessage = {
        role: "user",
        content: cleanMessage,
        createdAt: now,
      };
      const assistantMessage = {
        role: "assistant",
        content: engineResponse.text,
        createdAt: new Date(now.getTime() + 1),
        ...(pendingActions.length > 0
          ? { actionIds: pendingActions.map((a) => a.actionId).filter(Boolean) }
          : {}),
      };

      // MongoDB-backed optimistic persistence boundary atomically commits messages and conditional title
      let updatedSession;
      try {
        updatedSession = shouldUpdateTitle
          ? await SessionModel.findOneAndUpdate(
              {
                _id: cleanSessionId,
                owner: cleanUserId,
                isTitleCustom: { $ne: true },
                $expr: {
                  $eq: [{ $size: { $ifNull: ["$messages", []] } }, expectedMessageCount],
                },
              },
              {
                $push: {
                  messages: { $each: [userMessage, assistantMessage] },
                },
                $set: {
                  title: nextTitle,
                },
              },
              { returnDocument: "after" }
            )
          : await SessionModel.findOneAndUpdate(
              {
                _id: cleanSessionId,
                owner: cleanUserId,
                $expr: {
                  $eq: [{ $size: { $ifNull: ["$messages", []] } }, expectedMessageCount],
                },
              },
              {
                $push: {
                  messages: { $each: [userMessage, assistantMessage] },
                },
              },
              { returnDocument: "after" }
            );

        // If isTitleCustom flipped false -> true concurrently during LLM latency, commit messages without overwriting custom title
        if (!updatedSession && shouldUpdateTitle) {
          updatedSession = await SessionModel.findOneAndUpdate(
            {
              _id: cleanSessionId,
              owner: cleanUserId,
              isTitleCustom: true,
              $expr: {
                $eq: [{ $size: { $ifNull: ["$messages", []] } }, expectedMessageCount],
              },
            },
            {
              $push: {
                messages: { $each: [userMessage, assistantMessage] },
              },
            },
            { returnDocument: "after" }
          );
        }
      } catch (sessionSaveErr) {
        await cleanupCreatedActions(
          createdPendingActionIds,
          "Chat message persistence failed."
        );
        throw sessionSaveErr;
      }

      if (!updatedSession) {
        await cleanupCreatedActions(
          createdPendingActionIds,
          "Chat turn did not commit due to a concurrent update."
        );
        const stillOwned = await SessionModel.findOne({
          _id: cleanSessionId,
          owner: cleanUserId,
        })
          .select("_id")
          .lean();

        if (!stillOwned) {
          return {
            status: 404,
            body: { error: "Session not found or you do not have access." },
          };
        }

        return {
          status: 409,
          body: {
            error: "This chat conversation updated concurrently. Please try sending your message again.",
          },
        };
      }

      const result = {
        status: 200,
        body: {
          reply: engineResponse.text,
          assistantMessage,
          session: resolveSessionSummary(updatedSession),
          ...(pendingActions.length > 0 ? { pendingActions } : { pendingActions: [] }),
        },
      };

      // Cache successful commit before non-critical metadata pointer update
      storeCompleted(cacheKey, result, messageDigest);

      if (
        updatedSession.type === "text" &&
        memoryExtractor &&
        typeof memoryExtractor.scheduleChatExtraction === "function"
      ) {
        memoryExtractor.scheduleChatExtraction({
          userId: cleanUserId,
          sessionId: cleanSessionId,
          userMessage: cleanMessage,
          assistantReply: engineResponse.text,
          isPrivateMode: false,
          turnDigest: messageDigest || hashNormalizedMessage(cleanMessage),
        });
      }

      if (updatedSession.type === "text" && UserModel) {
        try {
          await UserModel.findByIdAndUpdate(cleanUserId, {
            lastActiveSessionId: updatedSession._id,
          });
        } catch (userUpdateErr) {
          logger?.error?.(
            "Could not update user lastActiveSessionId:",
            redactSecrets(userUpdateErr?.message || userUpdateErr)
          );
        }
      }

      return result;
    }).catch((error) => {
      logger?.error?.("Chat intelligence adapter error:", redactSecrets(error?.message || error));
      return {
        status: 500,
        body: { error: "Something went wrong while talking to CallBuddy AI." },
      };
    });
  }

  async function processChatTurn({
    userId,
    sessionId,
    message,
    clientTimezone = null,
    clientRequestId = null,
    signal = null,
  } = {}) {
    const cleanUserId = validateObjectId(userId);
    if (!cleanUserId) {
      return { status: 401, body: { error: "Authentication required." } };
    }

    if (!sessionId) {
      return { status: 400, body: { error: "sessionId is required." } };
    }

    if (typeof message !== "string" || !message.trim()) {
      return { status: 400, body: { error: "Message is required." } };
    }

    const cleanMessage = message.trim();
    if (cleanMessage.length > MAX_CHAT_INPUT_CHARS) {
      return {
        status: 400,
        body: { error: `Message must be ${MAX_CHAT_INPUT_CHARS} characters or fewer.` },
      };
    }

    const cleanSessionId = validateObjectId(sessionId);
    if (!cleanSessionId) {
      return {
        status: 404,
        body: { error: "Session not found or you do not have access." },
      };
    }

    let cleanIdemKey = null;
    if (clientRequestId !== undefined && clientRequestId !== null && clientRequestId !== "") {
      if (typeof clientRequestId !== "string" || !IDEMPOTENCY_KEY_REGEX.test(clientRequestId.trim())) {
        return { status: 400, body: { error: "Invalid clientRequestId format." } };
      }
      cleanIdemKey = clientRequestId.trim();
    }

    const cacheKey = cleanIdemKey ? `${cleanUserId}:${cleanSessionId}:${cleanIdemKey}` : null;

    if (!cacheKey) {
      return executeLockedTurn({
        cleanUserId,
        cleanSessionId,
        cleanMessage,
        clientTimezone,
        messageDigest: null,
        cleanIdemKey: null,
        cacheKey: null,
        executionSignal: signal,
      });
    }

    const messageDigest = hashNormalizedMessage(cleanMessage);
    const cachedMatch = getCompletedMatch(cacheKey, messageDigest);
    if (cachedMatch) {
      return cachedMatch;
    }

    if (signal?.aborted) {
      return { status: 499, body: { error: "AI request was cancelled." } };
    }

    let flight = inFlightRequests.get(cacheKey);
    if (flight && flight.isAborted()) {
      if (inFlightRequests.get(cacheKey) === flight) {
        inFlightRequests.delete(cacheKey);
      }
      flight = null;
    }

    if (flight && flight.messageDigest !== messageDigest) {
      return {
        status: 409,
        body: { error: "Idempotency key is already in use for a different message." },
      };
    }

    if (!flight) {
      const flightAbortController = new AbortController();
      let activeWaiters = 0;
      const waiterCleanups = new Set();

      const flightEntry = {
        promise: null,
        messageDigest,
        isAborted: () => flightAbortController.signal.aborted,
        addWaiter: null,
      };

      flightEntry.addWaiter = (waiterSignal) => {
        if (flightAbortController.signal.aborted) {
          return null;
        }
        activeWaiters += 1;
        if (!waiterSignal) return () => {};
        const onWaiterAbort = () => {
          activeWaiters = Math.max(0, activeWaiters - 1);
          if (activeWaiters === 0) {
            flightAbortController.abort(new Error("All callers cancelled"));
            // Immediately detach aborted flight so late callers spawn a fresh flight
            // instead of inheriting this aborted AbortController during teardown.
            if (inFlightRequests.get(cacheKey) === flightEntry) {
              inFlightRequests.delete(cacheKey);
            }
          }
        };
        waiterSignal.addEventListener("abort", onWaiterAbort, { once: true });
        const cleanupWaiter = () => {
          waiterSignal.removeEventListener("abort", onWaiterAbort);
          waiterCleanups.delete(cleanupWaiter);
        };
        waiterCleanups.add(cleanupWaiter);
        return cleanupWaiter;
      };

      flightEntry.promise = executeLockedTurn({
        cleanUserId,
        cleanSessionId,
        cleanMessage,
        clientTimezone,
        messageDigest,
        cleanIdemKey,
        cacheKey,
        executionSignal: flightAbortController.signal,
      }).finally(() => {
        for (const fn of waiterCleanups) fn();
        waiterCleanups.clear();
        if (inFlightRequests.get(cacheKey) === flightEntry) {
          inFlightRequests.delete(cacheKey);
        }
      });

      flight = flightEntry;
      inFlightRequests.set(cacheKey, flight);
    }

    const cleanupCallerWaiter = flight.addWaiter(signal);
    if (!cleanupCallerWaiter) {
      return { status: 499, body: { error: "AI request was cancelled." } };
    }
    try {
      return await raceWithCallerSignal(flight.promise, signal);
    } finally {
      cleanupCallerWaiter();
    }
  }

  function close() {
    clearInterval(pruneTimer);
    completedCache.clear();
    inFlightRequests.clear();
  }

  return {
    processChatTurn,
    close,
  };
}

module.exports = {
  createChatIntelligenceAdapter,
  defaultCreateSessionTitle,
  MAX_CHAT_INPUT_CHARS,
};
