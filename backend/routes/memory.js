const express = require("express");
const { hasUnsafeKeysRecursive, isPlainObjectStrict } = require("../services/intelligence/contracts");
const { logSafeError } = require("../services/safeLogger");

const ALLOWED_LIST_QUERY_KEYS = new Set(["page", "limit", "category"]);
const MAX_LIST_PAGE = 1000;

function createMemoryRouter({
  authRequired,
  createOperationRateLimit,
  persistentMemoryStore,
}) {
  const router = express.Router();

  const memoryReadRateLimit = createOperationRateLimit({
    windowMs: 60_000,
    max: 60,
    message: "Too many memory lookups. Please slow down.",
  });

  const memoryMutationRateLimit = createOperationRateLimit({
    windowMs: 60_000,
    max: 30,
    message: "Too many memory updates. Please wait a moment.",
  });

  // Preferences routes MUST remain registered before /:id so "preferences" is never parsed as an ObjectId.
  router.get("/preferences", authRequired, memoryReadRateLimit, async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const result = await persistentMemoryStore.getMemoryPreferences(req.userId);
      if (!result.ok) {
        return res.status(result.statusCode || 400).json({
          code: result.code,
          error: result.error,
        });
      }
      return res.json({ preferences: result.preferences });
    } catch (error) {
      logSafeError("Load memory preferences error", error, {
        component: "memoryRoutes",
        operation: "getPreferences",
      });
      return res.status(500).json({ error: "Could not load memory preferences." });
    }
  });

  router.patch("/preferences", authRequired, memoryMutationRateLimit, async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const result = await persistentMemoryStore.updateMemoryPreferences(req.userId, req.body);
      if (!result.ok) {
        return res.status(result.statusCode || 400).json({
          code: result.code,
          error: result.error,
        });
      }
      return res.json({ preferences: result.preferences });
    } catch (error) {
      logSafeError("Update memory preferences error", error, {
        component: "memoryRoutes",
        operation: "updatePreferences",
      });
      return res.status(500).json({ error: "Could not update memory preferences." });
    }
  });

  router.get("/", authRequired, memoryReadRateLimit, async (req, res) => {
    try {
      const queryObj = req.query || {};
      if (!isPlainObjectStrict(queryObj) || hasUnsafeKeysRecursive(queryObj)) {
        return res.status(400).json({
          code: "INVALID_QUERY",
          error: "Invalid query parameters.",
        });
      }

      for (const key of Object.keys(queryObj)) {
        if (!ALLOWED_LIST_QUERY_KEYS.has(key)) {
          return res.status(400).json({
            code: "INVALID_QUERY",
            error: "Unsupported query parameter.",
          });
        }
      }

      const pageRaw = queryObj.page;
      const limitRaw = queryObj.limit;
      if (
        pageRaw !== undefined &&
        (!/^\d+$/.test(String(pageRaw)) || Number(pageRaw) < 1 || Number(pageRaw) > MAX_LIST_PAGE)
      ) {
        return res.status(400).json({
          code: "INVALID_QUERY",
          error: `page must be an integer between 1 and ${MAX_LIST_PAGE}.`,
        });
      }
      if (
        limitRaw !== undefined &&
        (!/^\d+$/.test(String(limitRaw)) || Number(limitRaw) < 1 || Number(limitRaw) > 50)
      ) {
        return res.status(400).json({
          code: "INVALID_QUERY",
          error: "limit must be an integer between 1 and 50.",
        });
      }

      const result = await persistentMemoryStore.listUserMemories(req.userId, {
        page: pageRaw ? Number(pageRaw) : 1,
        limit: limitRaw ? Number(limitRaw) : 20,
        category: queryObj.category,
      });

      if (!result.ok) {
        return res.status(result.statusCode || 400).json({
          code: result.code,
          error: result.error,
        });
      }

      return res.json({
        page: result.page,
        limit: result.limit,
        total: result.total,
        memories: result.memories,
      });
    } catch (error) {
      logSafeError("List persistent memories error", error, {
        component: "memoryRoutes",
        operation: "listMemories",
      });
      return res.status(500).json({ error: "Could not load persistent memories." });
    }
  });

  router.delete("/", authRequired, memoryMutationRateLimit, async (req, res) => {
    try {
      const result = await persistentMemoryStore.clearAllMemories(req.userId);
      if (!result.ok) {
        return res.status(result.statusCode || 400).json({
          code: result.code,
          error: result.error,
        });
      }
      return res.json({
        clearedCount: result.clearedCount,
        purgeEpoch: result.purgeEpoch,
      });
    } catch (error) {
      logSafeError("Clear persistent memories error", error, {
        component: "memoryRoutes",
        operation: "clearAllMemories",
      });
      return res.status(500).json({ error: "Could not clear persistent memories." });
    }
  });

  router.get("/:id", authRequired, memoryReadRateLimit, async (req, res) => {
    try {
      const result = await persistentMemoryStore.getUserMemoryById(req.userId, req.params.id);
      if (!result.ok) {
        return res.status(result.statusCode || 404).json({
          code: result.code,
          error: result.error,
        });
      }
      return res.json({ memory: result.memory });
    } catch (error) {
      logSafeError("Get memory item error", error, {
        component: "memoryRoutes",
        operation: "getMemoryById",
      });
      return res.status(500).json({ error: "Could not load memory item." });
    }
  });

  router.delete("/:id", authRequired, memoryMutationRateLimit, async (req, res) => {
    try {
      const result = await persistentMemoryStore.deleteMemoryById(req.userId, req.params.id);
      if (!result.ok) {
        return res.status(result.statusCode || 404).json({
          code: result.code,
          error: result.error,
        });
      }
      return res.json({ deletedId: result.deletedId });
    } catch (error) {
      logSafeError("Delete memory item error", error, {
        component: "memoryRoutes",
        operation: "deleteMemoryById",
      });
      return res.status(500).json({ error: "Could not delete memory item." });
    }
  });

  return router;
}

module.exports = {
  createMemoryRouter,
};
