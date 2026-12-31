const express = require("express");
const { hasUnsafeKeysRecursive, isPlainObjectStrict } = require("../services/intelligence/contracts");
const { logSafeError } = require("../services/safeLogger");

const ALLOWED_LIST_QUERY_KEYS = new Set(["conversationId", "state", "page", "limit"]);
const ALLOWED_CONFIRM_BODY_KEYS = new Set(["clientRequestId"]);
const ALLOWED_CANCEL_BODY_KEYS = new Set(["reason"]);

function createActionsRouter({
  authRequired,
  createOperationRateLimit,
  actionLifecycleService,
}) {
  const router = express.Router();

  const actionsReadRateLimit = createOperationRateLimit({
    windowMs: 60_000,
    max: 60,
    message: "Too many action status requests. Please slow down.",
  });

  const actionConfirmRateLimit = createOperationRateLimit({
    windowMs: 60_000,
    max: 25,
    message: "Too many action confirmation requests. Please wait a moment.",
  });

  const actionCancelRateLimit = createOperationRateLimit({
    windowMs: 60_000,
    max: 30,
    message: "Too many action cancellation requests. Please slow down.",
  });

  router.get("/", authRequired, actionsReadRateLimit, async (req, res) => {
    try {
      const queryObj = req.query || {};
      if (!isPlainObjectStrict(queryObj) || hasUnsafeKeysRecursive(queryObj)) {
        return res.status(400).json({
          code: "INVALID_QUERY",
          error: "Invalid query parameters.",
        });
      }
      for (const key of Object.keys(queryObj)) {
        if (!ALLOWED_LIST_QUERY_KEYS.has(key) || typeof queryObj[key] !== "string") {
          return res.status(400).json({
            code: "INVALID_QUERY",
            error: "Unsupported query parameter.",
          });
        }
      }

      const result = await actionLifecycleService.listUserActions({
        actorUserId: req.userId,
        conversationId: queryObj.conversationId,
        state: queryObj.state,
        page: queryObj.page ? Number(queryObj.page) : 1,
        limit: queryObj.limit ? Number(queryObj.limit) : 20,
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
      logSafeError("List AI actions error", error, {
        component: "actionsRoutes",
        operation: "listActions",
      });
      return res.status(500).json({ error: "Could not load action history." });
    }
  });

  router.get("/:actionId", authRequired, actionsReadRateLimit, async (req, res) => {
    try {
      const result = await actionLifecycleService.getAuthorizedAction({
        actionId: req.params.actionId,
        actorUserId: req.userId,
      });

      if (!result.ok) {
        return res.status(result.statusCode || 404).json({
          code: result.code,
          error: result.error,
        });
      }

      return res.json({ action: result.action });
    } catch (error) {
      logSafeError("Get AI action error", error, {
        component: "actionsRoutes",
        operation: "getAction",
      });
      return res.status(500).json({ error: "Could not load action status." });
    }
  });

  router.post("/:actionId/confirm", authRequired, actionConfirmRateLimit, async (req, res) => {
    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        abortController.abort(new Error("Client disconnected"));
      }
    };
    res.on("close", onClose);

    try {
      const body = req.body === undefined ? {} : req.body;
      if (!isPlainObjectStrict(body) || hasUnsafeKeysRecursive(body)) {
        return res.status(400).json({
          code: "INVALID_REQUEST",
          error: "Invalid confirmation request payload.",
        });
      }
      const unknownKeys = Object.keys(body).filter((k) => !ALLOWED_CONFIRM_BODY_KEYS.has(k));
      if (unknownKeys.length > 0) {
        return res.status(400).json({
          code: "INVALID_REQUEST",
          error: "Unsupported confirmation request parameter.",
        });
      }

      const headerIdemKey =
        typeof req.headers["x-idempotency-key"] === "string"
          ? req.headers["x-idempotency-key"]
          : undefined;

      const result = await actionLifecycleService.confirmAndExecuteAction({
        actionId: req.params.actionId,
        actorUserId: req.userId,
        clientRequestId: body.clientRequestId ?? headerIdemKey,
        signal: abortController.signal,
      });

      if (res.writableEnded || res.destroyed) return;

      if (!result.ok) {
        return res.status(result.statusCode || 409).json({
          ok: false,
          code: result.code,
          error: result.error,
          ...(result.action ? { action: result.action } : {}),
          ...(result.outcomeMessage ? { outcomeMessage: result.outcomeMessage } : {}),
          ...(result.session ? { session: result.session } : {}),
        });
      }

      return res.status(result.statusCode || 200).json({
        ok: true,
        deduplicated: Boolean(result.deduplicated),
        action: result.action,
        ...(result.outcomeMessage ? { outcomeMessage: result.outcomeMessage } : {}),
        ...(result.session ? { session: result.session } : {}),
      });
    } catch (error) {
      logSafeError("Confirm AI action error", error, {
        component: "actionsRoutes",
        operation: "confirmAction",
      });
      if (!res.writableEnded && !res.destroyed) {
        return res.status(500).json({ error: "Could not execute confirmed action." });
      }
    } finally {
      res.off("close", onClose);
    }
  });

  router.post("/:actionId/cancel", authRequired, actionCancelRateLimit, async (req, res) => {
    try {
      const body = req.body === undefined ? {} : req.body;
      if (!isPlainObjectStrict(body) || hasUnsafeKeysRecursive(body)) {
        return res.status(400).json({
          code: "INVALID_REQUEST",
          error: "Invalid cancellation payload.",
        });
      }
      const unknownKeys = Object.keys(body).filter((k) => !ALLOWED_CANCEL_BODY_KEYS.has(k));
      if (unknownKeys.length > 0) {
        return res.status(400).json({
          code: "INVALID_REQUEST",
          error: "Unsupported cancellation request parameter.",
        });
      }
      if (body.reason !== undefined && typeof body.reason !== "string") {
        return res.status(400).json({
          code: "INVALID_REQUEST",
          error: "Cancellation reason must be text.",
        });
      }

      const result = await actionLifecycleService.cancelPendingAction({
        actionId: req.params.actionId,
        actorUserId: req.userId,
        reason: body.reason,
      });

      if (!result.ok) {
        return res.status(result.statusCode || 409).json({
          ok: false,
          code: result.code,
          error: result.error,
          ...(result.action ? { action: result.action } : {}),
        });
      }

      return res.status(result.statusCode || 200).json({
        ok: true,
        deduplicated: Boolean(result.deduplicated),
        action: result.action,
      });
    } catch (error) {
      logSafeError("Cancel AI action error", error, {
        component: "actionsRoutes",
        operation: "cancelAction",
      });
      return res.status(500).json({ error: "Could not cancel pending action." });
    }
  });

  return router;
}

module.exports = {
  createActionsRouter,
};
