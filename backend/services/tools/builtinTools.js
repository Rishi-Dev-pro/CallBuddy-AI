const mongoose = require("mongoose");
const { validateObjectId } = require("../aiCallLocks");
const { getLlmModel } = require("../llmConfig");
const {
  redactSecrets,
  stripBoundaryTags,
  stripControlChars,
  truncateUtf16Safe,
} = require("../intelligence/safetyGuard");
const { MEMORY_CATEGORIES, containsSensitiveOrRestrictedMemory } = require("../memory/memoryPolicy");
const { registerActionTools } = require("./actionTools");

const MAX_MEMORY_HIGHLIGHTS = 5;
const MAX_HIGHLIGHT_CHARS = 140;

/**
 * Registers the initial curated set of read-only Phase 7 built-in tools and, when
 * interactive confirmation is enabled, delegates Phase 8 action tools to actionTools.js.
 */
function registerBuiltinTools({
  toolRegistry,
  toolPolicy = null,
  UserModel = null,
  SessionModel = null,
  persistentMemoryStore = null,
  ScheduledAiCallModel = null,
  AiCallPreferencesModel = null,
  onScheduleCancelled = null,
  defaultModelResolver = getLlmModel,
  enableActionTools = false,
} = {}) {
  if (!toolRegistry || typeof toolRegistry.registerTool !== "function") {
    throw new Error("A valid toolRegistry instance is required.");
  }

  // 1. Authenticated user's non-sensitive profile summary
  toolRegistry.registerTool({
    name: "get_user_profile",
    description:
      "Retrieve the current authenticated CallBuddy user's public identity summary (name, @tag, memberSince). Never reads credentials or other users.",
    version: "1.0.0",
    category: "profile",
    riskLevel: "low",
    allowedChannels: ["chat"],
    requiredPermissions: ["profile:read"],
    requiresConfirmation: false,
    timeoutMs: 2500,
    maxOutputBytes: 1024,
    enabled: true,
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        name: { type: "string", maxLength: 80 },
        tag: { type: "string", maxLength: 32 },
        displayTag: { type: "string", maxLength: 36 },
        hasTag: { type: "boolean" },
        memberSince: { type: "string", maxLength: 40 },
      },
      required: ["name", "tag", "displayTag", "hasTag", "memberSince"],
      additionalProperties: false,
    },
    async handler(_args, ctx) {
      if (!UserModel || typeof UserModel.findById !== "function") {
        throw new Error("User profile service unavailable.");
      }
      const cleanUserId = validateObjectId(ctx.actorUserId);
      if (!cleanUserId) {
        throw new Error("Invalid authenticated actor.");
      }
      const user = await UserModel.findById(cleanUserId).select("name tag createdAt").lean();
      if (!user) {
        throw new Error("Authenticated user profile not found.");
      }
      const cleanTag = typeof user.tag === "string" ? user.tag.trim().toLowerCase() : "";
      const hasTag = Boolean(cleanTag);
      const memberSince =
        user.createdAt instanceof Date
          ? user.createdAt.toISOString()
          : typeof user.createdAt === "string"
            ? user.createdAt
            : "";
      return {
        name: String(user.name || "CallBuddy User").slice(0, 80),
        tag: cleanTag,
        displayTag: hasTag ? `@${cleanTag}` : "",
        hasTag,
        memberSince,
      };
    },
  });

  // 2. Current owned conversation's safe metadata (no raw transcript / no memorySnapshot dump)
  toolRegistry.registerTool({
    name: "get_conversation_metadata",
    description:
      "Retrieve safe metadata for the user's current chat conversation (title, session type, message count, timestamps).",
    version: "1.0.0",
    category: "conversation",
    riskLevel: "low",
    allowedChannels: ["chat"],
    requiredPermissions: ["conversation:read"],
    requiresConfirmation: false,
    timeoutMs: 2500,
    maxOutputBytes: 1024,
    enabled: true,
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", maxLength: 64 },
        title: { type: "string", maxLength: 80 },
        type: { type: "string", enum: ["text", "voice"] },
        isTitleCustom: { type: "boolean" },
        messageCount: { type: "integer", minimum: 0 },
        createdAt: { type: "string", maxLength: 40 },
        updatedAt: { type: "string", maxLength: 40 },
      },
      required: ["sessionId", "title", "type", "isTitleCustom", "messageCount", "createdAt", "updatedAt"],
      additionalProperties: false,
    },
    async handler(_args, ctx) {
      const cleanUserId = validateObjectId(ctx.actorUserId);
      const cleanSessionId = validateObjectId(ctx.conversationId);
      if (!cleanUserId || !cleanSessionId) {
        throw new Error("Invalid session ownership context.");
      }

      let session = null;
      if (ctx.sessionDoc && validateObjectId(ctx.sessionDoc._id) === cleanSessionId) {
        const ownerId = validateObjectId(ctx.sessionDoc.owner?._id || ctx.sessionDoc.owner);
        if (!ownerId || ownerId !== cleanUserId) {
          throw new Error("Session ownership verification failed.");
        }
        session = ctx.sessionDoc;
      } else if (SessionModel && typeof SessionModel.aggregate === "function") {
        const rows = await SessionModel.aggregate([
          {
            $match: {
              _id: new mongoose.Types.ObjectId(cleanSessionId),
              owner: new mongoose.Types.ObjectId(cleanUserId),
            },
          },
          {
            $project: {
              title: 1,
              type: 1,
              isTitleCustom: 1,
              createdAt: 1,
              updatedAt: 1,
              messageCount: { $size: { $ifNull: ["$messages", []] } },
            },
          },
          { $limit: 1 },
        ]);
        session = Array.isArray(rows) ? rows[0] || null : null;
      } else if (SessionModel && typeof SessionModel.findOne === "function") {
        session = await SessionModel.findOne({ _id: cleanSessionId, owner: cleanUserId })
          .select("title type isTitleCustom messages createdAt updatedAt")
          .lean();
      }

      if (!session) {
        throw new Error("Owned conversation session not found.");
      }

      return {
        sessionId: cleanSessionId,
        title: String(session.title || "New Transmission").slice(0, 80),
        type: session.type === "voice" ? "voice" : "text",
        isTitleCustom: Boolean(session.isTitleCustom),
        messageCount: Number.isInteger(session.messageCount)
          ? session.messageCount
          : Array.isArray(session.messages)
            ? session.messages.length
            : 0,
        createdAt:
          session.createdAt instanceof Date
            ? session.createdAt.toISOString()
            : typeof session.createdAt === "string"
              ? session.createdAt
              : "",
        updatedAt:
          session.updatedAt instanceof Date
            ? session.updatedAt.toISOString()
            : typeof session.updatedAt === "string"
              ? session.updatedAt
              : "",
      };
    },
  });

  // 3. Bounded, consent-verified persistent user memory summary
  toolRegistry.registerTool({
    name: "get_memory_summary",
    description:
      "Retrieve a bounded summary of the authenticated user's enabled persistent memory categories and up to 5 brief non-sensitive highlights.",
    version: "1.0.0",
    category: "memory",
    riskLevel: "low",
    allowedChannels: ["chat"],
    requiredPermissions: ["memory:read_summary"],
    requiresConfirmation: false,
    timeoutMs: 3000,
    maxOutputBytes: 4096,
    enabled: true,
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        activeCount: { type: "integer", minimum: 0 },
        categoryCounts: {
          type: "object",
          properties: {
            preference: { type: "integer", minimum: 0 },
            communication_style: { type: "integer", minimum: 0 },
            project: { type: "integer", minimum: 0 },
            tech_stack: { type: "integer", minimum: 0 },
            goal: { type: "integer", minimum: 0 },
            context: { type: "integer", minimum: 0 },
          },
          required: ["preference", "communication_style", "project", "tech_stack", "goal", "context"],
          additionalProperties: false,
        },
        highlights: {
          type: "array",
          items: { type: "string", maxLength: 160 },
          maxItems: 5,
        },
      },
      required: ["enabled", "activeCount", "categoryCounts", "highlights"],
      additionalProperties: false,
    },
    async handler(_args, ctx) {
      const emptyCounts = Object.fromEntries(MEMORY_CATEGORIES.map((c) => [c, 0]));
      if (
        !ctx.allowPersistentMemoryRead ||
        !persistentMemoryStore ||
        typeof persistentMemoryStore.getActiveCandidatesForRetrieval !== "function"
      ) {
        return {
          enabled: false,
          activeCount: 0,
          categoryCounts: emptyCounts,
          highlights: [],
        };
      }

      const cleanUserId = validateObjectId(ctx.actorUserId);
      if (!cleanUserId) {
        return {
          enabled: false,
          activeCount: 0,
          categoryCounts: emptyCounts,
          highlights: [],
        };
      }

      const res = await persistentMemoryStore.getActiveCandidatesForRetrieval(cleanUserId, {
        channel: ctx.channel,
      });
      if (!res?.eligible || !Array.isArray(res.items)) {
        return {
          enabled: false,
          activeCount: 0,
          categoryCounts: emptyCounts,
          highlights: [],
        };
      }

      const nowMs = Date.now();
      const counts = { ...emptyCounts };
      const highlights = [];
      let activeCount = 0;

      for (const item of res.items) {
        if (!item || typeof item !== "object") continue;
        if (item.expiresAt) {
          const expMs = new Date(item.expiresAt).getTime();
          if (!Number.isFinite(expMs) || expMs <= nowMs) continue;
        }
        const safeText = stripBoundaryTags(
          redactSecrets(stripControlChars(String(item.content || ""), { preserveNewlines: false }))
        )
          .replace(/\s+/g, " ")
          .trim();
        if (!safeText || /\[REDACTED(?:_[A-Z_]+)?\]/i.test(safeText)) continue;
        if (containsSensitiveOrRestrictedMemory(safeText).blocked) continue;

        activeCount += 1;
        if (Object.prototype.hasOwnProperty.call(counts, item.category)) {
          counts[item.category] += 1;
        }
        if (highlights.length < MAX_MEMORY_HIGHLIGHTS) {
          highlights.push(truncateUtf16Safe(safeText, MAX_HIGHLIGHT_CHARS));
        }
      }

      return {
        enabled: true,
        activeCount,
        categoryCounts: counts,
        highlights,
      };
    },
  });

  // 4. Registered CallBuddy application capability metadata (scoped to active actor/channel)
  toolRegistry.registerTool({
    name: "get_app_capabilities",
    description:
      "Retrieve CallBuddy AI's supported communication modes, active chat model, and tools currently authorized for this session.",
    version: "1.0.0",
    category: "system",
    riskLevel: "low",
    allowedChannels: ["chat"],
    requiredPermissions: ["system:capabilities.read"],
    requiresConfirmation: false,
    timeoutMs: 1500,
    maxOutputBytes: 4096,
    enabled: true,
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        assistantName: { type: "string", maxLength: 32 },
        activeChannel: { type: "string", maxLength: 32 },
        activeModel: { type: "string", maxLength: 120 },
        communicationModes: {
          type: "array",
          items: { type: "string", maxLength: 40 },
          maxItems: 10,
        },
        authorizedTools: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string", maxLength: 48 },
              category: { type: "string", maxLength: 24 },
              riskLevel: { type: "string", maxLength: 16 },
              description: { type: "string", maxLength: 240 },
            },
            required: ["name", "category", "riskLevel", "description"],
            additionalProperties: false,
          },
          maxItems: 16,
        },
      },
      required: ["assistantName", "activeChannel", "activeModel", "communicationModes", "authorizedTools"],
      additionalProperties: false,
    },
    async handler(_args, ctx) {
      let authorizedTools = [];
      if (toolPolicy && typeof toolPolicy.getPermittedToolsForTurn === "function") {
        const permitted = toolPolicy.getPermittedToolsForTurn(toolRegistry, {
          auth: {
            actorUserId: ctx.actorUserId,
            isGuest: false,
            isPrivateMode: false,
            allowToolExecution: true,
            permissions: Array.isArray(ctx.actorPermissions) ? ctx.actorPermissions : [],
          },
          channel: ctx.channel,
          conversationId: ctx.conversationId,
          sessionDoc: ctx.sessionDoc,
        });
        authorizedTools = permitted.slice(0, 16).map((meta) => ({
          name: meta.name,
          category: meta.category,
          riskLevel: meta.riskLevel,
          description: truncateUtf16Safe(meta.description, 240),
        }));
      }

      return {
        assistantName: "CallBuddy AI",
        activeChannel: String(ctx.channel || "chat"),
        activeModel: String(defaultModelResolver() || "").slice(0, 120),
        communicationModes: ["text_chat", "voice_room", "one_to_one_call", "scheduled_ai_call"],
        authorizedTools,
      };
    },
  });

  if (enableActionTools) {
    registerActionTools({
      toolRegistry,
      UserModel,
      SessionModel,
      persistentMemoryStore,
      ScheduledAiCallModel,
      AiCallPreferencesModel,
      onScheduleCancelled,
    });
  }

  return toolRegistry.listToolsMetadata();
}

module.exports = {
  registerBuiltinTools,
};
