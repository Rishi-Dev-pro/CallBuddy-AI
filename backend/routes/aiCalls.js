const express = require("express");
const {
  getRecipientAiCallPreferences,
  updateRecipientAiCallPreferences,
} = require("../services/aiCallScheduler");

function createAiCallsRouter({ authRequired, createOperationRateLimit }) {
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

  return router;
}

module.exports = {
  createAiCallsRouter,
};
