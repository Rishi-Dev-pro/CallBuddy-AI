const crypto = require("crypto");
const User = require("../models/User");
const ScheduledAiCall = require("../models/ScheduledAiCall");
const {
  claimDueScheduledAiCalls,
  failExhaustedStaleScheduledCalls,
  revalidateConsentForExecution,
  transitionScheduledAiCall,
  validateObjectId,
} = require("./aiCallScheduler");

const DEFAULT_WORKER_POLL_MS = 5_000;
const MIN_WORKER_POLL_MS = 500;
const MAX_WORKER_POLL_MS = 60_000;
const DEFAULT_BATCH_LIMIT = 10;
const DEFAULT_MAX_CONCURRENT = 3;
const DEFAULT_RETRY_BACKOFF_MS = 30_000;

function resolveWorkerPollIntervalMs(overrideMs) {
  const candidate = Number(
    overrideMs !== undefined ? overrideMs : process.env.AI_CALL_WORKER_POLL_MS
  );
  if (!Number.isFinite(candidate) || candidate <= 0) {
    return DEFAULT_WORKER_POLL_MS;
  }
  return Math.max(MIN_WORKER_POLL_MS, Math.min(Math.round(candidate), MAX_WORKER_POLL_MS));
}

async function runWithConcurrency(items, maxConcurrent, handler) {
  const results = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.min(Math.max(1, maxConcurrent), Math.max(1, items.length));

  async function runLane() {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await handler(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runLane()));
  return results;
}

/**
 * Truthfully processes one claimed ScheduledAiCall without fabricating completed voice calls.
 */
async function processScheduledAiCall(scheduledCallId, workerContext = {}) {
  const cleanId = validateObjectId(scheduledCallId);
  const {
    workerId = "",
    now = new Date(),
    aiMediaExecutor = null,
    retryBackoffMs = DEFAULT_RETRY_BACKOFF_MS,
    logger = console,
  } = workerContext;

  if (!cleanId) {
    return { ok: false, outcome: "not_found", reason: "Invalid scheduledCallId." };
  }
  if (!workerId || typeof workerId !== "string" || !workerId.trim()) {
    return { ok: false, outcome: "invalid_worker", reason: "workerId is required." };
  }

  const doc = await ScheduledAiCall.findById(cleanId);
  if (!doc) {
    return { ok: false, outcome: "not_found", reason: "ScheduledAiCall not found." };
  }
  if (doc.status === "cancelled") {
    return { ok: false, outcome: "cancelled", scheduledCall: doc };
  }
  if (
    doc.status !== "queued" ||
    doc.leaseOwner !== workerId.trim() ||
    !doc.leaseExpiresAt ||
    doc.leaseExpiresAt.getTime() <= now.getTime()
  ) {
    return { ok: false, outcome: "lease_lost", scheduledCall: doc };
  }

  try {
    // Revalidate that both sender and recipient still exist and remain valid accounts
    const users = await User.find({ _id: { $in: [doc.senderId, doc.recipientId] } })
      .select("_id tag")
      .lean();
    const userIds = new Set(users.map((u) => String(u._id)));

    if (!userIds.has(String(doc.senderId)) || !userIds.has(String(doc.recipientId))) {
      const missingRes = await transitionScheduledAiCall({
        callId: String(doc._id),
        fromStatus: "queued",
        toStatus: "failed",
        leaseOwner: workerId.trim(),
        patch: {
          failureCode: "PARTICIPANT_NOT_FOUND",
          failureReason: "Sender or recipient account no longer exists.",
          outcome: {
            summary: "Cancelled automatically because sender or recipient account was removed.",
            resultStatus: "failed",
            durationSeconds: 0,
          },
        },
        now,
      });
      return {
        ok: false,
        outcome: "failed",
        code: "PARTICIPANT_NOT_FOUND",
        scheduledCall: missingRes.scheduledCall || doc,
      };
    }

    // Revalidate recipient consent at execution time (opt-in, blocklist, allowlist, quiet hours, daily quota)
    const consentCheck = await revalidateConsentForExecution(doc, { now });
    if (!consentCheck.allowed) {
      const deniedRes = await transitionScheduledAiCall({
        callId: String(doc._id),
        fromStatus: "queued",
        toStatus: "failed",
        leaseOwner: workerId.trim(),
        patch: {
          failureCode: consentCheck.code,
          failureReason: consentCheck.error,
          outcome: {
            summary: `Skipped execution: ${consentCheck.error}`,
            resultStatus: "skipped_due_to_consent",
            durationSeconds: 0,
          },
        },
        now,
      });
      return {
        ok: false,
        outcome: "skipped_due_to_consent",
        code: consentCheck.code,
        scheduledCall: deniedRes.scheduledCall || doc,
      };
    }

    // Task 4.2 honest boundary: no headless AI media peer exists until Task 4.3
    const mediaReady = Boolean(
      aiMediaExecutor &&
        typeof aiMediaExecutor.isAvailable === "function" &&
        aiMediaExecutor.isAvailable()
    );

    if (!mediaReady) {
      const waitRes = await transitionScheduledAiCall({
        callId: String(doc._id),
        fromStatus: "queued",
        toStatus: "waiting_for_media_agent",
        leaseOwner: workerId.trim(),
        patch: {
          failureCode: "AI_MEDIA_AGENT_UNAVAILABLE",
          failureReason:
            "Consent verified and scheduled call prepared; awaiting Task 4.3 AI media worker.",
          outcome: {
            summary: "Prepared and consent-verified; waiting for Task 4.3 AI media worker.",
            resultStatus: "waiting_for_media_agent",
            durationSeconds: 0,
          },
        },
        now,
      });
      return {
        ok: Boolean(waitRes.ok),
        outcome: "waiting_for_media_agent",
        scheduledCall: waitRes.scheduledCall || doc,
      };
    }

    // Prevent duplicate CallSession initiation if one already exists on this doc
    if (doc.callSessionId) {
      return {
        ok: false,
        outcome: "already_initiated",
        scheduledCall: doc,
      };
    }

    const initTransition = await transitionScheduledAiCall({
      callId: String(doc._id),
      fromStatus: "queued",
      toStatus: "initiating",
      leaseOwner: workerId.trim(),
      now,
    });
    if (!initTransition.ok) {
      return { ok: false, outcome: "lease_lost", scheduledCall: doc };
    }

    const execResult = await aiMediaExecutor.initiateScheduledCall(initTransition.scheduledCall, {
      workerId: workerId.trim(),
      now,
    });

    return {
      ok: true,
      outcome: execResult?.outcome || "prepared",
      scheduledCall: execResult?.scheduledCall || initTransition.scheduledCall,
    };
  } catch (error) {
    logger?.error?.(
      `AI call worker error on call ${String(doc._id)}:`,
      error?.message || "Unexpected error"
    );

    // Inspect fresh status to see whether failure happened before initiating or during initiating
    const fresh = await ScheduledAiCall.findById(doc._id).lean();
    if (!fresh) {
      return { ok: false, outcome: "failed", reason: "Call record missing after error." };
    }

    if (fresh.status === "queued") {
      if ((fresh.attemptCount || 0) < (fresh.maxAttempts || 3)) {
        const nextRetryAt = new Date(now.getTime() + retryBackoffMs);
        await transitionScheduledAiCall({
          callId: String(doc._id),
          fromStatus: "queued",
          toStatus: "scheduled",
          leaseOwner: workerId.trim(),
          patch: {
            nextRetryAt,
            failureCode: "WORKER_RETRY_SCHEDULED",
            failureReason: "Transient worker error; retry scheduled.",
          },
          now,
        });
        return { ok: false, outcome: "retry_scheduled" };
      }

      await transitionScheduledAiCall({
        callId: String(doc._id),
        fromStatus: "queued",
        toStatus: "failed",
        leaseOwner: workerId.trim(),
        patch: {
          failureCode: "WORKER_EXECUTION_FAILED",
          failureReason: "Scheduled AI call exceeded retry attempts after worker error.",
          outcome: {
            summary: "Worker execution failed after maximum retries.",
            resultStatus: "failed",
            durationSeconds: 0,
          },
        },
        now,
      });
      return { ok: false, outcome: "failed" };
    }

    if (fresh.status === "initiating") {
      await transitionScheduledAiCall({
        callId: String(doc._id),
        fromStatus: "initiating",
        toStatus: "failed",
        leaseOwner: workerId.trim(),
        patch: {
          failureCode: "AI_INITIATION_FAILED",
          failureReason: "AI media initiation encountered an error.",
          outcome: {
            summary: "Call initiation failed safely without completing.",
            resultStatus: "failed",
            durationSeconds: 0,
          },
        },
        now,
      });
    }

    return { ok: false, outcome: "failed" };
  }
}

function createAiCallWorker({
  workerId = `ai_worker_${process.pid}_${crypto.randomBytes(4).toString("hex")}`,
  pollIntervalMs,
  leaseDurationMs = 60_000,
  batchLimit = DEFAULT_BATCH_LIMIT,
  maxConcurrent = DEFAULT_MAX_CONCURRENT,
  retryBackoffMs = DEFAULT_RETRY_BACKOFF_MS,
  aiMediaExecutor = null,
  filter = null,
  nowProvider = () => new Date(),
  logger = console,
} = {}) {
  const effectivePollMs = resolveWorkerPollIntervalMs(pollIntervalMs);
  const safeBatchLimit = Math.min(Math.max(1, Number.isInteger(batchLimit) ? batchLimit : DEFAULT_BATCH_LIMIT), 50);
  const safeConcurrency = Math.min(
    Math.max(1, Number.isInteger(maxConcurrent) ? maxConcurrent : DEFAULT_MAX_CONCURRENT),
    10
  );

  let timer = null;
  let stopped = false;
  let started = false;
  let isTickRunning = false;
  let activeTickPromise = null;

  async function runTick() {
    if (stopped || isTickRunning) {
      return { skipped: true, processed: 0, outcomes: [] };
    }

    isTickRunning = true;
    const tickTask = (async () => {
      try {
        const now = nowProvider();
        await failExhaustedStaleScheduledCalls({ now, filter });

        if (stopped) {
          return { skipped: true, processed: 0, outcomes: [] };
        }

        const claimed = await claimDueScheduledAiCalls({
          workerId,
          limit: safeBatchLimit,
          leaseDurationMs,
          now,
          filter,
        });

        if (claimed.length === 0) {
          return { skipped: false, processed: 0, outcomes: [] };
        }

        const outcomes = await runWithConcurrency(claimed, safeConcurrency, async (doc) => {
          if (stopped) {
            return { ok: false, outcome: "stopped_before_processing", id: String(doc._id) };
          }
          const result = await processScheduledAiCall(doc._id, {
            workerId,
            now: nowProvider(),
            aiMediaExecutor,
            retryBackoffMs,
            logger,
          });
          return { id: String(doc._id), outcome: result.outcome };
        });

        return { skipped: false, processed: outcomes.length, outcomes };
      } catch (error) {
        logger?.error?.("Scheduled AI worker tick failed:", error?.message || "Database error");
        return { skipped: false, processed: 0, outcomes: [], error: error?.message || "Tick failed" };
      } finally {
        isTickRunning = false;
        activeTickPromise = null;
      }
    })();

    activeTickPromise = tickTask;
    return tickTask;
  }

  function start() {
    if (started && !stopped) {
      return;
    }
    stopped = false;
    started = true;
    timer = setInterval(() => {
      void runTick();
    }, effectivePollMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    void runTick();
  }

  async function stop() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (activeTickPromise) {
      try {
        await activeTickPromise;
      } catch {
        // Already caught in runTick
      }
    }
    started = false;
  }

  return {
    workerId,
    pollIntervalMs: effectivePollMs,
    maxConcurrent: safeConcurrency,
    batchLimit: safeBatchLimit,
    isRunning: () => started && !stopped,
    isTickRunning: () => isTickRunning,
    runTick,
    start,
    stop,
  };
}

module.exports = {
  DEFAULT_WORKER_POLL_MS,
  DEFAULT_BATCH_LIMIT,
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_RETRY_BACKOFF_MS,
  resolveWorkerPollIntervalMs,
  processScheduledAiCall,
  createAiCallWorker,
};
