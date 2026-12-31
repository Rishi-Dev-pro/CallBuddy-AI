const express = require("express");
const { hasDangerousKeys, isPlainObject } = require("../services/aiCallLocks");

function createPushRouter({ authRequired, createOperationRateLimit, webPushService }) {
  const router = express.Router();

  const readKeyLimit = createOperationRateLimit({
    windowMs: 60_000,
    max: 60,
    message: "Too many push key requests. Please wait a moment.",
  });

  const subscriptionMutationLimit = createOperationRateLimit({
    windowMs: 60_000,
    max: 25,
    message: "Too many push subscription updates. Please slow down.",
  });

  router.get("/vapid-public-key", authRequired, readKeyLimit, (req, res) => {
    res.set("Cache-Control", "no-store");
    const status = webPushService.getVapidStatus();
    return res.json({
      configured: status.configured,
      publicKey: status.publicKey,
    });
  });

  router.post("/subscribe", authRequired, subscriptionMutationLimit, async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const result = await webPushService.upsertSubscription({
        userId: req.userId,
        body: req.body,
        userAgent: req.headers["user-agent"] || "",
      });
      if (!result.ok) {
        return res.status(result.statusCode || 400).json({
          code: result.code,
          error: result.error,
        });
      }
      return res.status(201).json({
        ok: true,
        subscription: result.subscription,
      });
    } catch {
      return res.status(500).json({
        code: "PUSH_SUBSCRIBE_FAILED",
        error: "Could not register push subscription.",
      });
    }
  });

  router.delete("/subscribe", authRequired, subscriptionMutationLimit, async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const body = req.body || {};
      if (!isPlainObject(body) || hasDangerousKeys(body)) {
        return res.status(400).json({
          code: "INVALID_PUSH_UNSUBSCRIBE",
          error: "Invalid push unsubscribe payload.",
        });
      }

      const result = await webPushService.removeSubscription({
        userId: req.userId,
        endpoint: body.endpoint,
        deviceId: body.deviceId,
      });
      if (!result.ok) {
        return res.status(result.statusCode || 400).json({
          code: result.code,
          error: result.error,
        });
      }
      return res.json({
        ok: true,
        deletedCount: result.deletedCount,
      });
    } catch {
      return res.status(500).json({
        code: "PUSH_UNSUBSCRIBE_FAILED",
        error: "Could not remove push subscription.",
      });
    }
  });

  return router;
}

module.exports = {
  createPushRouter,
};
