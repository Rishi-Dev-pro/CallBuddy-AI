const AiCallTranscript = require("../models/AiCallTranscript");
const {
  MAX_TRANSCRIPT_TOTAL_CHARS,
  MAX_TRANSCRIPT_TURNS,
  MAX_TRANSCRIPT_TURN_CONTENT_CHARS,
} = require("../models/AiCallTranscript");
const { validateObjectId } = require("./aiCallLocks");
const {
  redactSecrets,
  stripControlChars,
  truncateUtf16Safe,
} = require("./intelligence/safetyGuard");
const { logSafeError } = require("./safeLogger");

const DEFAULT_TRANSCRIPT_RETENTION_DAYS = 30;
const MIN_TRANSCRIPT_RETENTION_DAYS = 1;
const MAX_TRANSCRIPT_RETENTION_DAYS = 365;
const DEFAULT_MAX_PENDING_QUEUE = 50;
const DEFAULT_WRITE_RETRY_COUNT = 2;
const DEFAULT_RETRY_DELAY_MS = 100;
const DEFAULT_FINALIZE_TIMEOUT_MS = 3500;

const TRANSCRIPT_DELIVERY_RANK = Object.freeze({
  playback_interrupted: 2,
  failed: 3,
  playback_submitted: 4,
  played: 5,
  received: 10,
});

function resolveTranscriptRetentionDays(overrideVal) {
  const raw =
    overrideVal !== undefined ? overrideVal : process.env.AI_TRANSCRIPT_RETENTION_DAYS;
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_TRANSCRIPT_RETENTION_DAYS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_TRANSCRIPT_RETENTION_DAYS;
  }
  return Math.max(
    MIN_TRANSCRIPT_RETENTION_DAYS,
    Math.min(Math.round(parsed), MAX_TRANSCRIPT_RETENTION_DAYS)
  );
}

function computeTranscriptExpiresAt(capturedAt = new Date(), retentionDays = resolveTranscriptRetentionDays()) {
  const baseDate = capturedAt instanceof Date && !Number.isNaN(capturedAt.getTime())
    ? capturedAt
    : new Date();
  const safeDays = resolveTranscriptRetentionDays(retentionDays);
  return new Date(baseDate.getTime() + safeDays * 86_400_000);
}

function captureTranscriptPolicyFromPreferences(prefs = null, now = new Date()) {
  const capturedAt = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const recipientOptedIn = Boolean(prefs && prefs.recordTranscript === true);
  // Sharing cannot take effect unless recording itself is explicitly enabled (fail closed).
  const shareWithSender = Boolean(
    recipientOptedIn && prefs && prefs.shareTranscriptWithSender === true
  );
  return {
    recipientOptedIn,
    shareWithSender,
    capturedAt,
  };
}

function normalizeSpeakerValue(rawSpeaker) {
  const normalized = String(rawSpeaker || "").trim().toLowerCase();
  if (normalized === "human" || normalized === "user") return "human";
  if (normalized === "ai" || normalized === "assistant") return "ai";
  return null;
}

function truncateBeforeRedaction(rawContent) {
  return truncateUtf16Safe(String(rawContent || ""), 32_000);
}
function toSafeNonNegInt(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.round(value);
}

/**
 * Validates and sanitizes a turn for persistent transcript storage.
 * Enforces delivery-state eligibility rules and returns null when a turn must be excluded.
 */
function normalizeTurnForTranscriptPersistence(rawTurn = {}) {
  if (!rawTurn || typeof rawTurn !== "object") {
    return null;
  }

  const speaker = normalizeSpeakerValue(rawTurn.speaker ?? rawTurn.role);
  if (!speaker) {
    return null;
  }

  const deliveryStatus = String(rawTurn.deliveryStatus || "").trim().toLowerCase();
  if (
    deliveryStatus === "cancelled_before_playback" ||
    deliveryStatus === "playback_started" ||
    !(deliveryStatus in TRANSCRIPT_DELIVERY_RANK)
  ) {
    return null;
  }

  if (speaker === "human" && deliveryStatus !== "received") {
    return null;
  }
  if (speaker === "ai" && deliveryStatus === "received") {
    return null;
  }

  const framesSent = speaker === "ai" ? toSafeNonNegInt(Number(rawTurn.framesSent || 0)) : 0;
  const totalFrames = speaker === "ai" ? toSafeNonNegInt(Number(rawTurn.totalFrames || 0)) : 0;

  if (
    speaker === "ai" &&
    (deliveryStatus === "playback_interrupted" || deliveryStatus === "failed") &&
    framesSent <= 0
  ) {
    return null;
  }

  const turnId = stripControlChars(String(rawTurn.turnId || ""), { preserveNewlines: false })
    .trim()
    .slice(0, 128);
  if (!turnId) {
    return null;
  }

  const cleanContent = truncateUtf16Safe(
    redactSecrets(
      stripControlChars(
        truncateBeforeRedaction(rawTurn.content ?? rawTurn.text ?? ""),
        { preserveNewlines: false }
      )
    ).trim(),
    MAX_TRANSCRIPT_TURN_CONTENT_CHARS
  ).trim();
  if (!cleanContent) {
    return null;
  }

  const tsCandidate =
    rawTurn.timestamp instanceof Date
      ? rawTurn.timestamp
      : typeof rawTurn.timestamp === "number" || typeof rawTurn.timestamp === "string"
      ? new Date(rawTurn.timestamp)
      : new Date();
  const timestamp = Number.isNaN(tsCandidate.getTime()) ? new Date() : tsCandidate;

  return {
    turnId,
    speaker,
    content: cleanContent,
    deliveryStatus,
    framesSent,
    totalFrames: totalFrames > 0 ? Math.max(totalFrames, framesSent) : 0,
    timestamp,
  };
}

function sortTurnsChronologically(turns = []) {
  return [...(turns || [])].sort((a, b) => {
    const seqA = Number.isInteger(a?.seq) ? a.seq : Number.MAX_SAFE_INTEGER;
    const seqB = Number.isInteger(b?.seq) ? b.seq : Number.MAX_SAFE_INTEGER;
    if (seqA !== seqB) return seqA - seqB;
    const tsA = a?.timestamp ? new Date(a.timestamp).getTime() : 0;
    const tsB = b?.timestamp ? new Date(b.timestamp).getTime() : 0;
    if (tsA !== tsB) return tsA - tsB;
    return String(a?.turnId || "").localeCompare(String(b?.turnId || ""));
  });
}

function getSafeAiCallTranscript(doc, { viewerRole = "recipient" } = {}) {
  if (!doc) return null;
  const sortedTurns = sortTurnsChronologically(doc.turns || []);
  return {
    id: doc._id ? String(doc._id) : null,
    callSessionId: doc.callSessionId ? String(doc.callSessionId) : null,
    scheduledAiCallId: doc.scheduledAiCallId ? String(doc.scheduledAiCallId) : null,
    viewerRole,
    capturePolicy: {
      recipientOptedIn: Boolean(doc.capturePolicy?.recipientOptedIn),
      shareWithSender: Boolean(doc.capturePolicy?.shareWithSender),
      capturedAt: doc.capturePolicy?.capturedAt
        ? new Date(doc.capturePolicy.capturedAt).toISOString()
        : null,
    },
    persistenceState: doc.persistenceState || "partial",
    truncated: Boolean(doc.truncated),
    turnCount: sortedTurns.length,
    expiresAt: doc.expiresAt ? new Date(doc.expiresAt).toISOString() : null,
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
    turns: sortedTurns.map((turn) => ({
      turnId: turn.turnId,
      seq: turn.seq,
      speaker: turn.speaker,
      content: turn.content,
      deliveryStatus: turn.deliveryStatus,
      framesSent: Number(turn.framesSent || 0),
      totalFrames: Number(turn.totalFrames || 0),
      timestamp: turn.timestamp ? new Date(turn.timestamp).toISOString() : null,
    })),
  };
}

function sleepMs(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
  });
}

function toSafePersistErrorCode(err) {
  const cleaned = redactSecrets(
    stripControlChars(String(err?.code || err?.name || ""), { preserveNewlines: false })
  ).trim();
  if (/^[A-Za-z0-9_.-]{1,64}$/.test(cleaned)) {
    return cleaned;
  }
  return "TRANSCRIPT_PERSIST_ERROR";
}

function extractPlainTurnSnapshot(rawTurn) {
  const plain = typeof rawTurn?.toObject === "function" ? rawTurn.toObject() : rawTurn;
  return {
    turnId: plain.turnId,
    seq: Number.isInteger(plain.seq) ? plain.seq : 0,
    speaker: plain.speaker,
    content: String(plain.content || ""),
    deliveryStatus: plain.deliveryStatus,
    framesSent: Number(plain.framesSent || 0),
    totalFrames: Number(plain.totalFrames || 0),
    timestamp: plain.timestamp,
  };
}

function mergeTurnUpgrade(existingTurn, incomingTurn) {
  const existingRank = TRANSCRIPT_DELIVERY_RANK[existingTurn.deliveryStatus] || 0;
  const incomingRank = TRANSCRIPT_DELIVERY_RANK[incomingTurn.deliveryStatus] || 0;
  const nextStatus =
    incomingRank >= existingRank ? incomingTurn.deliveryStatus : existingTurn.deliveryStatus;
  const nextFramesSent = Math.max(
    Number(existingTurn.framesSent || 0),
    Number(incomingTurn.framesSent || 0)
  );
  const rawMaxTotal = Math.max(
    Number(existingTurn.totalFrames || 0),
    Number(incomingTurn.totalFrames || 0)
  );
  const nextTotalFrames = rawMaxTotal > 0 ? Math.max(rawMaxTotal, nextFramesSent) : 0;
  return {
    ...existingTurn,
    deliveryStatus: nextStatus,
    framesSent: nextFramesSent,
    totalFrames: nextTotalFrames,
  };
}

/**
 * Creates a bounded, idempotent, serialized incremental transcript recorder for a single AI call.
 * Returns a strict no-op recorder whenever consent is absent or invalid (fail closed).
 */
function createCallTranscriptRecorder({
  callSessionId,
  scheduledAiCallId = null,
  senderId,
  recipientId,
  capturePolicy,
  retentionDays = resolveTranscriptRetentionDays(),
  maxQueueSize = DEFAULT_MAX_PENDING_QUEUE,
  writeRetryCount = DEFAULT_WRITE_RETRY_COUNT,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  finalizeTimeoutMs = DEFAULT_FINALIZE_TIMEOUT_MS,
  transcriptModel = AiCallTranscript,
  logger = console,
} = {}) {
  const cleanCallSessionId = validateObjectId(callSessionId);
  const cleanScheduledId = scheduledAiCallId ? validateObjectId(scheduledAiCallId) : null;
  const cleanSenderId = validateObjectId(senderId);
  const cleanRecipientId = validateObjectId(recipientId);
  const optedIn = Boolean(capturePolicy && capturePolicy.recipientOptedIn === true);
  const shareWithSender = Boolean(optedIn && capturePolicy && capturePolicy.shareWithSender === true);
  const capturedAt =
    capturePolicy?.capturedAt instanceof Date && !Number.isNaN(capturePolicy.capturedAt.getTime())
      ? capturePolicy.capturedAt
      : new Date();

  const isEnabled = Boolean(
    optedIn &&
      cleanCallSessionId &&
      cleanSenderId &&
      cleanRecipientId &&
      cleanSenderId !== cleanRecipientId
  );

  if (!isEnabled) {
    return {
      isEnabled: () => false,
      enqueueTurn: () => false,
      flushAndFinalize: async () => ({
        enabled: false,
        attempted: false,
        persistenceState: "disabled",
        persistedTurnCount: 0,
        droppedTurnCount: 0,
      }),
      getStatus: () => ({
        enabled: false,
        persistenceState: "disabled",
        persistedTurnCount: 0,
        pendingCount: 0,
        failedCount: 0,
        truncated: false,
        finalized: true,
      }),
    };
  }

  const expiresAt = computeTranscriptExpiresAt(capturedAt, retentionDays);
  const boundedQueueLimit =
    Number.isFinite(Number(maxQueueSize)) && Number(maxQueueSize) >= 1
      ? Math.min(Math.floor(Number(maxQueueSize)), 500)
      : DEFAULT_MAX_PENDING_QUEUE;
  const maxRetries =
    writeRetryCount !== null && writeRetryCount !== undefined && Number.isFinite(Number(writeRetryCount))
      ? Math.max(0, Math.min(Math.floor(Number(writeRetryCount)), 5))
      : DEFAULT_WRITE_RETRY_COUNT;
  const baseRetryDelay =
    retryDelayMs !== null && retryDelayMs !== undefined && Number.isFinite(Number(retryDelayMs))
      ? Math.max(0, Math.min(Math.floor(Number(retryDelayMs)), 2000))
      : DEFAULT_RETRY_DELAY_MS;
  const boundedFinalizeTimeoutMs =
    finalizeTimeoutMs !== null && finalizeTimeoutMs !== undefined && Number.isFinite(Number(finalizeTimeoutMs)) && Number(finalizeTimeoutMs) > 0
      ? Math.min(Math.floor(Number(finalizeTimeoutMs)), 30_000)
      : DEFAULT_FINALIZE_TIMEOUT_MS;

  const pendingQueue = [];
  const failedBuffer = [];
  const seqByTurnId = new Map();
  const persistedTurns = new Map(); // turnId -> plain snapshot

  let nextSeq = 0;
  let totalPersistedChars = 0;
  let storageCapReached = false;
  let truncatedFlagPersisted = false;
  let priorPartialOverflow = false;
  let docEnsured = false;
  let drainPromise = null;
  let inFlightCount = 0;
  let finalized = false;
  let finalizeTimedOut = false;
  let finalizePromise = null;
  let queueOverflowed = false;
  let lastErrorCode = "";
  let currentPersistenceState = "active";

  async function executeWithRetry(operation) {
    let lastErr = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        return await operation();
      } catch (err) {
        lastErr = err;
        if (attempt < maxRetries && baseRetryDelay > 0) {
          await sleepMs(baseRetryDelay * (attempt + 1));
        }
      }
    }
    throw lastErr;
  }

  async function ensureRootDocument() {
    if (docEnsured) return;
    await executeWithRetry(async () => {
      const doc = await transcriptModel.findOneAndUpdate(
        { callSessionId: cleanCallSessionId },
        {
          $setOnInsert: {
            callSessionId: cleanCallSessionId,
            scheduledAiCallId: cleanScheduledId || null,
            senderId: cleanSenderId,
            recipientId: cleanRecipientId,
            capturePolicy: {
              recipientOptedIn: true,
              shareWithSender,
              capturedAt,
            },
            turns: [],
            turnCount: 0,
            truncated: false,
            persistenceState: "active",
            lastPersistErrorCode: "",
            expiresAt,
          },
        },
        {
          upsert: true,
          returnDocument: "after",
          runValidators: true,
        }
      );
      if (doc && Array.isArray(doc.turns)) {
        totalPersistedChars = 0;
        for (const t of doc.turns) {
          const snap = extractPlainTurnSnapshot(t);
          persistedTurns.set(snap.turnId, snap);
          if (!seqByTurnId.has(snap.turnId)) {
            seqByTurnId.set(snap.turnId, snap.seq);
            nextSeq = Math.max(nextSeq, snap.seq + 1);
          }
          totalPersistedChars += snap.content.length;
        }
        if (doc.truncated) {
          truncatedFlagPersisted = true;
          if (doc.persistenceState === "partial") {
            priorPartialOverflow = true;
            if (doc.lastPersistErrorCode) {
              lastErrorCode = toSafePersistErrorCode({ code: doc.lastPersistErrorCode });
            }
          }
          if (
            totalPersistedChars >= MAX_TRANSCRIPT_TOTAL_CHARS ||
            persistedTurns.size >= MAX_TRANSCRIPT_TURNS
          ) {
            storageCapReached = true;
          }
        }
      }
      docEnsured = true;
    });
  }

  function allocateSeqForTurnId(turnId) {
    let seq = seqByTurnId.get(turnId);
    if (seq === undefined) {
      seq = nextSeq;
      nextSeq += 1;
      seqByTurnId.set(turnId, seq);
    }
    return seq;
  }

  async function persistSingleTurn(item) {
    await ensureRootDocument();

    const existing = persistedTurns.get(item.turnId);
    if (existing) {
      const merged = mergeTurnUpgrade(existing, item);
      if (
        merged.deliveryStatus === existing.deliveryStatus &&
        merged.framesSent === existing.framesSent &&
        merged.totalFrames === existing.totalFrames
      ) {
        return;
      }
      await executeWithRetry(() =>
        transcriptModel.findOneAndUpdate(
          { callSessionId: cleanCallSessionId, "turns.turnId": item.turnId },
          {
            $set: {
              "turns.$.deliveryStatus": merged.deliveryStatus,
              "turns.$.framesSent": merged.framesSent,
              "turns.$.totalFrames": merged.totalFrames,
            },
          },
          { returnDocument: "after", runValidators: true }
        )
      );
      persistedTurns.set(item.turnId, merged);
      return;
    }

    if (
      storageCapReached ||
      persistedTurns.size >= MAX_TRANSCRIPT_TURNS ||
      totalPersistedChars + item.content.length > MAX_TRANSCRIPT_TOTAL_CHARS
    ) {
      if (!truncatedFlagPersisted) {
        await executeWithRetry(() =>
          transcriptModel.findOneAndUpdate(
            { callSessionId: cleanCallSessionId },
            { $set: { truncated: true } },
            { returnDocument: "after" }
          )
        );
        truncatedFlagPersisted = true;
      }
      storageCapReached = true;
      return;
    }

    const turnToWrite = {
      ...item,
      seq: allocateSeqForTurnId(item.turnId),
    };

    const pushed = await executeWithRetry(() =>
      transcriptModel.findOneAndUpdate(
        {
          callSessionId: cleanCallSessionId,
          "turns.turnId": { $ne: turnToWrite.turnId },
          turnCount: { $lt: MAX_TRANSCRIPT_TURNS },
        },
        {
          $push: { turns: turnToWrite },
          $inc: { turnCount: 1 },
        },
        { returnDocument: "after", runValidators: true }
      )
    );

    if (pushed) {
      persistedTurns.set(turnToWrite.turnId, { ...turnToWrite });
      totalPersistedChars += turnToWrite.content.length;
      return;
    }

    // Either turnId was already written in a previous partial retry or turnCount hit cap: sync from DB cleanly.
    const latestQuery = transcriptModel.findOne({ callSessionId: cleanCallSessionId });
    const latestDoc =
      latestQuery && typeof latestQuery.lean === "function"
        ? await executeWithRetry(() => latestQuery.lean())
        : await executeWithRetry(() => latestQuery);
    if (latestDoc) {
      const dbRawMatch = Array.isArray(latestDoc.turns)
        ? latestDoc.turns.find((t) => t.turnId === turnToWrite.turnId)
        : null;
      if (dbRawMatch) {
        const dbMatch = extractPlainTurnSnapshot(dbRawMatch);
        if (!persistedTurns.has(dbMatch.turnId)) {
          totalPersistedChars += dbMatch.content.length;
        }
        seqByTurnId.set(dbMatch.turnId, dbMatch.seq);
        nextSeq = Math.max(nextSeq, dbMatch.seq + 1);
        persistedTurns.set(dbMatch.turnId, dbMatch);
        const merged = mergeTurnUpgrade(dbMatch, turnToWrite);
        if (
          merged.deliveryStatus !== dbMatch.deliveryStatus ||
          merged.framesSent !== dbMatch.framesSent ||
          merged.totalFrames !== dbMatch.totalFrames
        ) {
          await executeWithRetry(() =>
            transcriptModel.findOneAndUpdate(
              { callSessionId: cleanCallSessionId, "turns.turnId": turnToWrite.turnId },
              {
                $set: {
                  "turns.$.deliveryStatus": merged.deliveryStatus,
                  "turns.$.framesSent": merged.framesSent,
                  "turns.$.totalFrames": merged.totalFrames,
                },
              },
              { returnDocument: "after", runValidators: true }
            )
          );
          persistedTurns.set(turnToWrite.turnId, merged);
        }
      } else if (Array.isArray(latestDoc.turns) && latestDoc.turns.length >= MAX_TRANSCRIPT_TURNS) {
        await executeWithRetry(() =>
          transcriptModel.findOneAndUpdate(
            { callSessionId: cleanCallSessionId },
            { $set: { truncated: true } }
          )
        );
        truncatedFlagPersisted = true;
        storageCapReached = true;
      }
    }
  }

  function upsertIntoBoundedList(list, item) {
    const idx = list.findIndex((entry) => entry.turnId === item.turnId);
    if (idx !== -1) {
      list[idx] = mergeTurnUpgrade(list[idx], item);
      return true;
    }
    if (list.length + failedBuffer.length + inFlightCount >= boundedQueueLimit) {
      return false;
    }
    list.push(item);
    return true;
  }

  function startDrain() {
    if (drainPromise) return drainPromise;
    drainPromise = (async () => {
      try {
        while (!finalizeTimedOut && (failedBuffer.length > 0 || pendingQueue.length > 0)) {
          const item = failedBuffer.length > 0 ? failedBuffer.shift() : pendingQueue.shift();
          inFlightCount = 1;
          try {
            await persistSingleTurn(item);
          } catch (err) {
            lastErrorCode = toSafePersistErrorCode(err);
            // Put failed turn back at the head of failedBuffer up to queue bound and stop spinning on dead DB.
            if (failedBuffer.length + pendingQueue.length < boundedQueueLimit) {
              failedBuffer.unshift(item);
            } else {
              queueOverflowed = true;
            }
            if (typeof logger?.error === "function") {
              logger.error(
                `AI transcript turn persist failed for call ${cleanCallSessionId} (${lastErrorCode}).`
              );
            } else {
              logSafeError("AI transcript turn persist failed", new Error(lastErrorCode), {
                component: "aiCallTranscripts",
                operation: "persistSingleTurn",
                correlationId: cleanCallSessionId,
              });
            }
            break;
          } finally {
            inFlightCount = 0;
          }
        }
      } finally {
        drainPromise = null;
      }
    })();
    return drainPromise;
  }

  function enqueueTurn(rawTurn) {
    if (finalized) return false;
    const normalized = normalizeTurnForTranscriptPersistence(rawTurn);
    if (!normalized) {
      return false;
    }

    // Upgrade in failedBuffer first if a failed write for the same turnId is waiting retry
    const failedIdx = failedBuffer.findIndex((entry) => entry.turnId === normalized.turnId);
    if (failedIdx !== -1) {
      failedBuffer[failedIdx] = mergeTurnUpgrade(failedBuffer[failedIdx], normalized);
    } else if (!upsertIntoBoundedList(pendingQueue, normalized)) {
      queueOverflowed = true;
      lastErrorCode = "TRANSCRIPT_QUEUE_OVERFLOW";
      return false;
    }

    void startDrain();
    return true;
  }

  async function flushAndFinalize({ interrupted = false } = {}) {
    if (finalizePromise) return finalizePromise;
    finalized = true;

    const executeFinalize = async () => {
      if (drainPromise) {
        await drainPromise.catch(() => {});
      }

      if (!finalizeTimedOut && (failedBuffer.length > 0 || pendingQueue.length > 0)) {
        await startDrain().catch(() => {});
      }

      const hasRemainingUnpersisted = failedBuffer.length > 0 || pendingQueue.length > 0;
      const truncated = Boolean(truncatedFlagPersisted || storageCapReached || queueOverflowed);
      const targetState =
        hasRemainingUnpersisted || queueOverflowed || finalizeTimedOut || priorPartialOverflow
          ? "partial"
          : "complete";
      const safeErrorCode =
        hasRemainingUnpersisted || queueOverflowed || finalizeTimedOut || priorPartialOverflow
          ? lastErrorCode
          : "";

      try {
        if (!finalizeTimedOut && !docEnsured && (persistedTurns.size > 0 || !hasRemainingUnpersisted)) {
          await ensureRootDocument();
        }
        if (docEnsured && !finalizeTimedOut) {
          await executeWithRetry(() =>
            transcriptModel.findOneAndUpdate(
              { callSessionId: cleanCallSessionId },
              {
                $set: {
                  persistenceState: targetState,
                  truncated,
                  lastPersistErrorCode: safeErrorCode,
                },
              },
              { returnDocument: "after" }
            )
          );
          currentPersistenceState = targetState;
        } else {
          currentPersistenceState = "partial";
        }
      } catch (err) {
        lastErrorCode = toSafePersistErrorCode(err);
        currentPersistenceState = "partial";
        if (typeof logger?.error === "function") {
          logger.error(
            `AI transcript finalization failed for call ${cleanCallSessionId} (${lastErrorCode}).`
          );
        }
      }

      return {
        enabled: true,
        attempted: true,
        interrupted: Boolean(interrupted),
        persistenceState: currentPersistenceState,
        persistedTurnCount: persistedTurns.size,
        droppedTurnCount: failedBuffer.length + pendingQueue.length,
        truncated,
        errorCode: currentPersistenceState === "partial" ? lastErrorCode || "TRANSCRIPT_PARTIAL" : "",
      };
    };

    finalizePromise = (async () => {
      let timeoutTimer = null;
      const timeoutRace = new Promise((resolve) => {
        timeoutTimer = setTimeout(() => {
          finalizeTimedOut = true;
          lastErrorCode = lastErrorCode || "TRANSCRIPT_FINALIZE_TIMEOUT";
          currentPersistenceState = "partial";
          resolve({
            enabled: true,
            attempted: true,
            interrupted: Boolean(interrupted),
            persistenceState: "partial",
            persistedTurnCount: persistedTurns.size,
            droppedTurnCount: failedBuffer.length + pendingQueue.length + inFlightCount,
            truncated: Boolean(truncatedFlagPersisted || storageCapReached || queueOverflowed),
            errorCode: lastErrorCode,
          });
        }, boundedFinalizeTimeoutMs);
        if (typeof timeoutTimer.unref === "function") {
          timeoutTimer.unref();
        }
      });

      try {
        return await Promise.race([executeFinalize(), timeoutRace]);
      } finally {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
        }
      }
    })();
    return finalizePromise;
  }

  return {
    isEnabled: () => true,
    enqueueTurn,
    flushAndFinalize,
    getStatus: () => ({
      enabled: true,
      persistenceState: currentPersistenceState,
      persistedTurnCount: persistedTurns.size,
      pendingCount: pendingQueue.length,
      failedCount: failedBuffer.length,
      truncated: Boolean(truncatedFlagPersisted || storageCapReached || queueOverflowed),
      finalized,
      errorCode: lastErrorCode,
    }),
  };
}

async function getAuthorizedAiCallTranscript({
  id,
  userId,
  now = new Date(),
  transcriptModel = AiCallTranscript,
} = {}) {
  const cleanUserId = validateObjectId(userId);
  if (!cleanUserId) {
    return {
      ok: false,
      statusCode: 401,
      code: "UNAUTHENTICATED",
      error: "Authenticated user required.",
    };
  }

  const cleanId = validateObjectId(id);
  if (!cleanId) {
    return {
      ok: false,
      statusCode: 400,
      code: "INVALID_CALL_ID",
      error: "Invalid AI call ID.",
    };
  }

  const query = transcriptModel.findOne({
    $or: [{ scheduledAiCallId: cleanId }, { callSessionId: cleanId }],
  });
  const doc = query && typeof query.lean === "function" ? await query.lean() : await query;

  if (!doc) {
    return {
      ok: false,
      statusCode: 404,
      code: "TRANSCRIPT_NOT_FOUND",
      error: "AI call transcript not found.",
    };
  }

  // Enforce retention expiry strictly (fail closed if missing or unparseable).
  const nowDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const expiresMs = doc.expiresAt ? new Date(doc.expiresAt).getTime() : NaN;
  if (!Number.isFinite(expiresMs) || expiresMs <= nowDate.getTime()) {
    return {
      ok: false,
      statusCode: 404,
      code: "TRANSCRIPT_NOT_FOUND",
      error: "AI call transcript not found.",
    };
  }

  // Fail closed on missing or negative capture consent snapshot.
  if (!doc.capturePolicy || doc.capturePolicy.recipientOptedIn !== true) {
    return {
      ok: false,
      statusCode: 404,
      code: "TRANSCRIPT_NOT_FOUND",
      error: "AI call transcript not found.",
    };
  }

  const isRecipient = Boolean(doc.recipientId) && String(doc.recipientId) === cleanUserId;
  const isSponsor = Boolean(doc.senderId) && String(doc.senderId) === cleanUserId;

  if (!isRecipient && !(isSponsor && doc.capturePolicy.shareWithSender === true)) {
    return {
      ok: false,
      statusCode: 404,
      code: "TRANSCRIPT_NOT_FOUND",
      error: "AI call transcript not found.",
    };
  }

  const viewerRole = isRecipient ? "recipient" : "sponsor";
  return {
    ok: true,
    viewerRole,
    transcript: getSafeAiCallTranscript(doc, { viewerRole }),
  };
}

async function deleteAuthorizedAiCallTranscript({
  id,
  userId,
  transcriptModel = AiCallTranscript,
} = {}) {
  const cleanUserId = validateObjectId(userId);
  if (!cleanUserId) {
    return {
      ok: false,
      statusCode: 401,
      code: "UNAUTHENTICATED",
      error: "Authenticated user required.",
    };
  }

  const cleanId = validateObjectId(id);
  if (!cleanId) {
    return {
      ok: false,
      statusCode: 400,
      code: "INVALID_CALL_ID",
      error: "Invalid AI call ID.",
    };
  }

  // Strictly recipient-owned deletion; never deletes CallSession or ScheduledAiCall documents.
  const deleted = await transcriptModel.findOneAndDelete({
    $or: [{ scheduledAiCallId: cleanId }, { callSessionId: cleanId }],
    recipientId: cleanUserId,
  });

  if (!deleted) {
    return {
      ok: false,
      statusCode: 404,
      code: "TRANSCRIPT_NOT_FOUND",
      error: "AI call transcript not found.",
    };
  }

  return {
    ok: true,
    deleted: true,
    callSessionId: String(deleted.callSessionId),
    scheduledAiCallId: deleted.scheduledAiCallId ? String(deleted.scheduledAiCallId) : null,
  };
}

module.exports = {
  DEFAULT_TRANSCRIPT_RETENTION_DAYS,
  MIN_TRANSCRIPT_RETENTION_DAYS,
  MAX_TRANSCRIPT_RETENTION_DAYS,
  DEFAULT_MAX_PENDING_QUEUE,
  TRANSCRIPT_DELIVERY_RANK,
  resolveTranscriptRetentionDays,
  computeTranscriptExpiresAt,
  captureTranscriptPolicyFromPreferences,
  normalizeTurnForTranscriptPersistence,
  sortTurnsChronologically,
  getSafeAiCallTranscript,
  createCallTranscriptRecorder,
  getAuthorizedAiCallTranscript,
  deleteAuthorizedAiCallTranscript,
};
