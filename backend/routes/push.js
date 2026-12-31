const express = require("express");
const {
  hasUnsafeKeysRecursive,
  isPlainObjectStrict,
} = require("../services/intelligence/contracts");
const { isValidDeviceId } = require("../services/devices");

const ALLOWED_STATUS_QUERY_KEYS = new Set(["deviceId"]);
const ALLOWED_TEST_PUSH_KEYS = new Set(["deviceId"]);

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

  const testPushLimit = createOperationRateLimit({
    windowMs: 60_000,
    max: 5,
    message: "Too many test push requests. Please wait a minute.",
  });

  router.get("/vapid-public-key", authRequired, readKeyLimit, (req, res) => {
    res.set("Cache-Control", "no-store");
    const status = webPushService.getVapidStatus();
    return res.json({
      configured: status.configured,
      publicKey: status.publicKey,
    });
  });

  router.get("/status", authRequired, readKeyLimit, async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const queryObj = req.query === undefined ? {} : req.query;
      if (
        !isPlainObjectStrict(queryObj) ||
        hasUnsafeKeysRecursive(queryObj) ||
        Object.keys(queryObj).some((k) => !ALLOWED_STATUS_QUERY_KEYS.has(k))
      ) {
        return res.status(400).json({
          code: "INVALID_QUERY",
          error: "Unsupported query parameter.",
        });
      }

      let deviceId = "";
      if (queryObj.deviceId !== undefined) {
        if (typeof queryObj.deviceId !== "string") {
          return res.status(400).json({
            code: "INVALID_DEVICE_ID",
            error: "deviceId must be a valid string.",
          });
        }
        const trimmed = queryObj.deviceId.trim();
        if (trimmed && !isValidDeviceId(trimmed)) {
          return res.status(400).json({
            code: "INVALID_DEVICE_ID",
            error: "Invalid deviceId format.",
          });
        }
        deviceId = trimmed;
      }

      const result = await webPushService.getUserPushDiagnostics({
        userId: req.userId,
        deviceId,
      });
      if (!result.ok) {
        return res.status(result.statusCode || 400).json({
          code: result.code,
          error: result.error,
        });
      }
      return res.json({
        ok: true,
        ...result.diagnostics,
      });
    } catch {
      return res.status(500).json({
        code: "PUSH_STATUS_FAILED",
        error: "Could not read Web Push diagnostic status.",
      });
    }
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
      const body = req.body === undefined ? {} : req.body;
      if (!isPlainObjectStrict(body) || hasUnsafeKeysRecursive(body)) {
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

  router.post("/test", authRequired, testPushLimit, async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const body = req.body === undefined ? {} : req.body;
      if (
        !isPlainObjectStrict(body) ||
        hasUnsafeKeysRecursive(body) ||
        Object.keys(body).some((k) => !ALLOWED_TEST_PUSH_KEYS.has(k))
      ) {
        return res.status(400).json({
          code: "INVALID_TEST_PUSH_REQUEST",
          error: "Invalid test push request payload.",
        });
      }

      let deviceId = "";
      if (body.deviceId !== undefined) {
        if (typeof body.deviceId !== "string") {
          return res.status(400).json({
            code: "INVALID_DEVICE_ID",
            error: "deviceId must be a valid string.",
          });
        }
        const trimmed = body.deviceId.trim();
        if (trimmed && !isValidDeviceId(trimmed)) {
          return res.status(400).json({
            code: "INVALID_DEVICE_ID",
            error: "Invalid deviceId format.",
          });
        }
        deviceId = trimmed;
      }

      const result = await webPushService.sendTestPushNotification({
        userId: req.userId,
        deviceId,
      });
      if (result.statusCode && result.statusCode >= 400) {
        return res.status(result.statusCode).json({
          code: result.code,
          error: result.error,
        });
      }
      return res.json(result);
    } catch {
      return res.status(500).json({
        code: "PUSH_TEST_FAILED",
        error: "Could not send test push notification.",
      });
    }
  });

  return router;
}

module.exports = {
  createPushRouter,
};
