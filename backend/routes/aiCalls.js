const express = require("express");
const { hasDangerousKeys, isPlainObject } = require("../services/aiCallLocks");
const { hasUnsafeKeysRecursive } = require("../services/intelligence/contracts");
const { logSafeError } = require("../services/safeLogger");
const {
  cancelScheduledAiCall,
  createScheduledAiCall,
  getAuthorizedScheduledAiCallById,
  getRecipientAiCallPreferences,
  getSafeScheduledAiCall,
  listSenderScheduledAiCalls,
  updateRecipientAiCallPreferences,
} = require("../services/aiCallScheduler");
const {
  deleteAuthorizedAiCallTranscript,
  getAuthorizedAiCallTranscript,
} = require("../services/aiCallTranscripts");

const ALLOWED_CREATE_KEYS = new Set([
  "recipientTag",
  "expectedRecipientId",
  "date",
  "time",
  "scheduledLocalDateTime",
  "timezone",
  "instructions",
  "mode",
  "category",
  "voiceId",
  "idempotencyKey",
]);

const ALLOWED_LIST_QUERY_KEYS = new Set(["status", "page", "limit"]);
const ALLOWED_CANCEL_BODY_KEYS = new Set(["reason"]);

function mapCreateErrorStatus(result) {
  switch (result.code) {
    case "UNAUTHENTICATED":
      return 401;
    case "INVALID_TARGET":
      return result.error?.includes("No CallBuddy user found") ? 404 : 400;
    case "AI_CALLS_DISABLED":
    case "RECIPIENT_BLOCKED_SENDER":
    case "RECIPIENT_NOT_ALLOWLISTED":
    case "CATEGORY_NOT_ALLOWED":
    case "RECIPIENT_QUIET_HOURS":
      return 403;
    case "RECIPIENT_DAILY_LIMIT":
    case "SENDER_SCHEDULE_LIMIT":
    case "PAIR_SCHEDULE_LIMIT":
      return 429;
    default:
      return 400;
  }
}

function createAiCallsRouter({ authRequired, createOperationRateLimit, onScheduleCancelled = null }) {
  const router = express.Router();

  const preferencesReadRateLimit = createOperationRateLimit({
    windowMs: 60_000,
    max: 60,
    message: "Too many AI call preference lookups. Please slow down.",
  });

  const preferencesUpdateRateLimit = createOperationRateLimit({
    windowMs: 60_000,
    max: 20,
    message: "Too many AI call preference updates. Please wait a moment.",
  });

  const scheduleCreateRateLimit = createOperationRateLimit({
    windowMs: 60_000,
    max: 25,
    message: "Too many scheduled AI call requests. Please wait a moment.",
  });

  const scheduleListRateLimit = createOperationRateLimit({
    windowMs: 60_000,
    max: 60,
    message: "Too many scheduled AI call queries. Please slow down.",
  });

  const scheduleMutationRateLimit = createOperationRateLimit({
    windowMs: 60_000,
    max: 30,
    message: "Too many scheduled AI call cancellation requests. Please slow down.",
  });

  const transcriptRateLimit = createOperationRateLimit({
    windowMs: 60_000,
    max: 30,
    message: "Too many AI call transcript requests. Please slow down.",
  });

  function noStoreTranscriptCache(req, res, next) {
    res.set("Cache-Control", "no-store");
    next();
  }

  // Preferences routes MUST remain registered before /:id so "preferences" is never parsed as an ID.
  router.get("/preferences", authRequired, preferencesReadRateLimit, async (req, res) => {
    try {
      const result = await getRecipientAiCallPreferences(req.userId);
      if (!result.ok) {
        return res.status(result.statusCode || 400).json({
          code: result.code,
          error: result.error,
        });
      }
      return res.json({ preferences: result.preferences });
    } catch (error) {
      console.error("Load AI call preferences error:", error?.message || error);
      return res.status(500).json({ error: "Could not load AI call preferences." });
    }
  });

  router.patch("/preferences", authRequired, preferencesUpdateRateLimit, async (req, res) => {
    try {
      const result = await updateRecipientAiCallPreferences(req.userId, req.body);
      if (!result.ok) {
        return res.status(result.statusCode || 400).json({
          code: result.code,
          error: result.error,
        });
      }
      return res.json({ preferences: result.preferences });
    } catch (error) {
      console.error("Update AI call preferences error:", error?.message || error);
      return res.status(500).json({ error: "Could not update AI call preferences." });
    }
  });

  router.post("/", authRequired, scheduleCreateRateLimit, async (req, res) => {
    try {
      if (!isPlainObject(req.body) || hasDangerousKeys(req.body)) {
        return res.status(400).json({
          code: "INVALID_REQUEST",
          error: "Invalid scheduled AI call payload.",
        });
      }

      const unknownKeys = Object.keys(req.body).filter((key) => !ALLOWED_CREATE_KEYS.has(key));
      if (unknownKeys.length > 0) {
        return res.status(400).json({
          code: "INVALID_REQUEST",
          error: `Unsupported request field(s): ${unknownKeys.join(", ")}.`,
        });
      }

      const headerIdempotencyKey =
        typeof req.headers["x-idempotency-key"] === "string"
          ? req.headers["x-idempotency-key"]
          : undefined;
      const effectiveIdempotencyKey =
        req.body.idempotencyKey !== undefined ? req.body.idempotencyKey : headerIdempotencyKey;

      const result = await createScheduledAiCall({
        senderId: req.userId,
        recipientTag: req.body.recipientTag,
        expectedRecipientId: req.body.expectedRecipientId,
        date: req.body.date,
        time: req.body.time,
        scheduledLocalDateTime: req.body.scheduledLocalDateTime,
        timezone: req.body.timezone,
        instructions: req.body.instructions,
        mode: req.body.mode,
        category: req.body.category,
        voiceId: req.body.voiceId,
        idempotencyKey: effectiveIdempotencyKey,
      });

      if (!result.ok) {
        return res.status(mapCreateErrorStatus(result)).json({
          code: result.code,
          error: result.error,
        });
      }

      return res.status(result.deduplicated ? 200 : 201).json({
        deduplicated: Boolean(result.deduplicated),
        scheduledCall: getSafeScheduledAiCall(result.scheduledCall, { viewerRole: "sender" }),
      });
    } catch (error) {
      console.error("Create scheduled AI call error:", error?.message || error);
      return res.status(500).json({ error: "Could not schedule the AI call." });
    }
  });

  router.get("/", authRequired, scheduleListRateLimit, async (req, res) => {
    try {
      const queryObj = req.query || {};
      const queryKeys = Object.keys(queryObj);
      if (
        hasDangerousKeys(queryObj) ||
        queryKeys.some((key) => !ALLOWED_LIST_QUERY_KEYS.has(key)) ||
        queryKeys.some((key) => typeof queryObj[key] !== "string")
      ) {
        return res.status(400).json({
          code: "INVALID_QUERY",
          error: "Invalid query parameters.",
        });
      }

      const result = await listSenderScheduledAiCalls({
        senderId: req.userId,
        status: queryObj.status,
        page: queryObj.page,
        limit: queryObj.limit,
      });

      if (!result.ok) {
        return res.status(result.statusCode || 400).json({
          code: result.code,
          error: result.error,
        });
      }

      return res.json({
        items: result.items,
        total: result.total,
        page: result.page,
        limit: result.limit,
        hasMore: result.hasMore,
      });
    } catch (error) {
      console.error("List scheduled AI calls error:", error?.message || error);
      return res.status(500).json({ error: "Could not load scheduled AI calls." });
    }
  });

  router.get("/:id/transcript", noStoreTranscriptCache, authRequired, transcriptRateLimit, async (req, res) => {
    try {
      res.set("Cache-Control", "no-store");
      if (hasUnsafeKeysRecursive(req.query || {})) {
        return res.status(400).json({
          code: "INVALID_QUERY",
          error: "Invalid query parameters.",
        });
      }

      const result = await getAuthorizedAiCallTranscript({
        id: req.params.id,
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
        transcript: result.transcript,
      });
    } catch (error) {
      logSafeError("Get AI call transcript error", error, {
        component: "aiCalls",
        operation: "getTranscript",
      });
      return res.status(500).json({ error: "Could not load the AI call transcript." });
    }
  });

  router.delete("/:id/transcript", authRequired, transcriptRateLimit, async (req, res) => {
    try {
      if (hasUnsafeKeysRecursive(req.query || {})) {
        return res.status(400).json({
          code: "INVALID_QUERY",
          error: "Invalid query parameters.",
        });
      }

      const result = await deleteAuthorizedAiCallTranscript({
        id: req.params.id,
        userId: req.userId,
      });

      if (!result.ok) {
        return res.status(result.statusCode || 404).json({
          code: result.code,
          error: result.error,
        });
      }

      return res.json({
        deleted: true,
        callSessionId: result.callSessionId,
        scheduledAiCallId: result.scheduledAiCallId,
      });
    } catch (error) {
      logSafeError("Delete AI call transcript error", error, {
        component: "aiCalls",
        operation: "deleteTranscript",
      });
      return res.status(500).json({ error: "Could not delete the AI call transcript." });
    }
  });

  router.get("/:id", authRequired, scheduleListRateLimit, async (req, res) => {
    try {
      const result = await getAuthorizedScheduledAiCallById({
        callId: req.params.id,
        actorUserId: req.userId,
      });

      if (!result.ok) {
        return res.status(result.statusCode || 404).json({
          code: result.code,
          error: result.error,
        });
      }

      return res.json({
        viewerRole: result.viewerRole,
        scheduledCall: result.scheduledCall,
      });
    } catch (error) {
      console.error("Get scheduled AI call error:", error?.message || error);
      return res.status(500).json({ error: "Could not load the scheduled AI call." });
    }
  });

  router.delete("/:id", authRequired, scheduleMutationRateLimit, async (req, res) => {
    try {
      let reason;
      if (req.body !== undefined) {
        if (!isPlainObject(req.body) || hasDangerousKeys(req.body)) {
          return res.status(400).json({
            code: "INVALID_REQUEST",
            error: "Invalid cancellation payload.",
          });
        }
        const unknownKeys = Object.keys(req.body).filter((k) => !ALLOWED_CANCEL_BODY_KEYS.has(k));
        if (unknownKeys.length > 0) {
          return res.status(400).json({
            code: "INVALID_REQUEST",
            error: `Unsupported field(s): ${unknownKeys.join(", ")}.`,
          });
        }
        if (req.body.reason !== undefined && typeof req.body.reason !== "string") {
          return res.status(400).json({
            code: "INVALID_REQUEST",
            error: "Cancellation reason must be text.",
          });
        }
        reason = req.body.reason;
      }

      const result = await cancelScheduledAiCall({
        callId: req.params.id,
        actorUserId: req.userId,
        ...(reason !== undefined ? { reason } : {}),
      });

      if (!result.ok) {
        if (result.code === "UNAUTHENTICATED") {
          return res.status(401).json({ code: result.code, error: result.error });
        }
        if (result.code === "INVALID_CALL_ID") {
          return res.status(400).json({ code: result.code, error: result.error });
        }
        if (result.code === "SCHEDULE_NOT_FOUND" || result.code === "NOT_SCHEDULE_OWNER") {
          return res.status(404).json({
            code: "SCHEDULE_NOT_FOUND",
            error: "Scheduled AI call not found.",
          });
        }
        return res.status(409).json({
          code: result.code,
          error: result.error,
        });
      }

      if (typeof onScheduleCancelled === "function") {
        await Promise.resolve(onScheduleCancelled(result.scheduledCall)).catch((err) => {
          console.error("Post-cancel AI call cleanup error:", err?.message || err);
        });
      }

      return res.json({
        scheduledCall: getSafeScheduledAiCall(result.scheduledCall, { viewerRole: "sender" }),
      });
    } catch (error) {
      console.error("Cancel scheduled AI call error:", error?.message || error);
      return res.status(500).json({ error: "Could not cancel scheduled AI call." });
    }
  });

  return router;
}

module.exports = {
  createAiCallsRouter,
};
