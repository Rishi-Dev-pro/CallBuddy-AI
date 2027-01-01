const { validateObjectId } = require("../aiCallLocks");
const { buildTagSearchPrefixRegex, validateSearchQuery, validateTag } = require("../identity");
const {
  PENDING_SCHEDULED_AI_STATUSES,
  SCHEDULED_AI_CALL_STATUSES,
  parseScheduledLocalDateTime,
  validateAiAgentOptions,
  validateScheduledAiInstructions,
  zonedLocalDateTimeToUtc,
} = require("../aiCallValidation");
const { checkRecipientConsent, getRecipientUtcDayBounds } = require("../aiCallConsent");
const {
  MAX_PENDING_CALLS_PER_PAIR,
  MAX_PENDING_CALLS_PER_SENDER,
  cancelScheduledAiCall,
  createScheduledAiCall,
  listSenderScheduledAiCalls,
} = require("../aiCallScheduler");
const {
  redactSecrets,
  stripBoundaryTags,
  stripControlChars,
  truncateUtf16Safe,
} = require("../intelligence/safetyGuard");
const { MEMORY_CATEGORIES, containsSensitiveOrRestrictedMemory } = require("../memory/memoryPolicy");

function createSafeToolFailure(code, message) {
  const err = new Error(String(message || "Action failed."));
  err.code = String(code || "ACTION_FAILED");
  err.isSafePublicError = true;
  return err;
}

/**
 * Registers Phase 8 interactive discovery and confirmation-gated action tools cleanly
 * over existing CallBuddy services without duplicating domain validation or persistence.
 */
function registerActionTools({
  toolRegistry,
  UserModel = null,
  SessionModel = null,
  persistentMemoryStore = null,
  ScheduledAiCallModel = null,
  AiCallPreferencesModel = null,
  onScheduleCancelled = null,
} = {}) {
  // 5. Read-only @tag lookup so AI can resolve @tags safely before scheduling calls
  toolRegistry.registerTool({
    name: "lookup_callbuddy_user",
    description:
      "Search registered CallBuddy users by unique @tag prefix (minimum 2 characters, read-only, max 5 results, excludes self).",
    version: "1.0.0",
    category: "profile",
    riskLevel: "low",
    allowedChannels: ["chat"],
    requiredPermissions: ["users:search"],
    requiresConfirmation: false,
    timeoutMs: 2500,
    maxOutputBytes: 2048,
    enabled: true,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 2, maxLength: 30 },
        limit: { type: "integer", minimum: 1, maximum: 5 },
      },
      required: ["query"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        matches: {
          type: "array",
          items: {
            type: "object",
            properties: {
              tag: { type: "string", maxLength: 32 },
              displayTag: { type: "string", maxLength: 36 },
              name: { type: "string", maxLength: 80 },
            },
            required: ["tag", "displayTag", "name"],
            additionalProperties: false,
          },
          maxItems: 5,
        },
      },
      required: ["matches"],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      if (!UserModel || typeof UserModel.find !== "function") {
        throw createSafeToolFailure("USER_SERVICE_UNAVAILABLE", "User directory is unavailable.");
      }
      const cleanActorId = validateObjectId(ctx.actorUserId);
      if (!cleanActorId) {
        throw createSafeToolFailure("UNAUTHENTICATED", "Valid user authentication required.");
      }
      const queryCheck = validateSearchQuery(args.query);
      if (!queryCheck.valid) {
        throw createSafeToolFailure("INVALID_QUERY", queryCheck.error);
      }
      const lim = Number.isInteger(args.limit) ? Math.min(5, Math.max(1, args.limit)) : 5;
      const tagRegex = buildTagSearchPrefixRegex(queryCheck.query);

      const rows = await UserModel.find({
        _id: { $ne: cleanActorId },
        tag: { $type: "string", $regex: tagRegex },
      })
        .select("tag name")
        .sort({ tag: 1 })
        .limit(lim)
        .lean();

      return {
        matches: rows.map((u) => {
          const cleanTag = String(u.tag || "").trim().toLowerCase();
          return {
            tag: cleanTag,
            displayTag: `@${cleanTag}`,
            name: truncateUtf16Safe(
              stripControlChars(String(u.name || "CallBuddy User"), { preserveNewlines: false }).trim(),
              80
            ),
          };
        }),
      };
    },
  });

  // 6. Read-only list of sender's scheduled AI calls
  toolRegistry.registerTool({
    name: "list_scheduled_ai_calls",
    description:
      "List the authenticated user's outgoing scheduled AI calls (optionally filtered by status) so pending calls can be inspected or cancelled safely.",
    version: "1.0.0",
    category: "ai_calls",
    riskLevel: "low",
    allowedChannels: ["chat"],
    requiredPermissions: ["ai_calls:read"],
    requiresConfirmation: false,
    timeoutMs: 3000,
    maxOutputBytes: 4096,
    enabled: true,
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: [...SCHEDULED_AI_CALL_STATUSES] },
        limit: { type: "integer", minimum: 1, maximum: 10 },
      },
      required: [],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        total: { type: "integer", minimum: 0 },
        calls: {
          type: "array",
          items: {
            type: "object",
            properties: {
              callId: { type: "string", maxLength: 32 },
              recipientTag: { type: "string", maxLength: 36 },
              status: { type: "string", maxLength: 32 },
              localDateTime: { type: "string", maxLength: 32 },
              timezone: { type: "string", maxLength: 64 },
              category: { type: "string", maxLength: 24 },
              mode: { type: "string", maxLength: 32 },
            },
            required: ["callId", "recipientTag", "status", "localDateTime", "timezone", "category", "mode"],
            additionalProperties: false,
          },
          maxItems: 10,
        },
      },
      required: ["total", "calls"],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const res = await listSenderScheduledAiCalls({
        senderId: ctx.actorUserId,
        status: args.status,
        page: 1,
        limit: args.limit || 10,
      });
      if (!res.ok) {
        throw createSafeToolFailure(res.code, res.error);
      }
      return {
        total: Number(res.total || 0),
        calls: (res.items || []).slice(0, 10).map((item) => ({
          callId: String(item.id || ""),
          recipientTag: String(item.recipient?.displayTag || item.recipient?.tag || ""),
          status: String(item.status || ""),
          localDateTime: String(item.localDateTime || ""),
          timezone: String(item.timezone || "UTC"),
          category: String(item.category || "reminder"),
          mode: String(item.aiAgent?.mode || "scripted_reminder"),
        })),
      };
    },
  });

  // 7. Read-only list of user's own enabled persistent memories
  toolRegistry.registerTool({
    name: "list_persistent_memories",
    description:
      "List up to 10 active persistent memory items for the authenticated user (only when persistent memory is enabled) to inspect or select a specific memory ID.",
    version: "1.0.0",
    category: "memory",
    riskLevel: "low",
    allowedChannels: ["chat"],
    requiredPermissions: ["memory:read"],
    requiresConfirmation: false,
    timeoutMs: 3000,
    maxOutputBytes: 4096,
    enabled: true,
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", enum: [...MEMORY_CATEGORIES] },
      },
      required: [],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        total: { type: "integer", minimum: 0 },
        memories: {
          type: "array",
          items: {
            type: "object",
            properties: {
              memoryId: { type: "string", maxLength: 32 },
              category: { type: "string", maxLength: 24 },
              preview: { type: "string", maxLength: 120 },
            },
            required: ["memoryId", "category", "preview"],
            additionalProperties: false,
          },
          maxItems: 10,
        },
      },
      required: ["enabled", "total", "memories"],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      if (
        !ctx.allowPersistentMemoryRead ||
        !persistentMemoryStore ||
        typeof persistentMemoryStore.getMemoryPreferences !== "function" ||
        typeof persistentMemoryStore.listUserMemories !== "function"
      ) {
        return { enabled: false, total: 0, memories: [] };
      }
      const prefRes = await persistentMemoryStore.getMemoryPreferences(ctx.actorUserId);
      if (!prefRes?.ok || prefRes.preferences?.memoryEnabled !== true) {
        return { enabled: false, total: 0, memories: [] };
      }
      const listRes = await persistentMemoryStore.listUserMemories(ctx.actorUserId, {
        page: 1,
        limit: 10,
        category: args.category,
      });
      if (!listRes?.ok) {
        return { enabled: true, total: 0, memories: [] };
      }
      const memories = [];
      for (const item of listRes.memories || []) {
        const cleanText = stripBoundaryTags(
          redactSecrets(stripControlChars(String(item.content || ""), { preserveNewlines: false }))
        )
          .replace(/\s+/g, " ")
          .trim();
        if (!cleanText || /\[REDACTED(?:_[A-Z_]+)?\]/i.test(cleanText)) continue;
        if (containsSensitiveOrRestrictedMemory(cleanText).blocked) continue;
        memories.push({
          memoryId: String(item.id || ""),
          category: String(item.category || "context"),
          preview: truncateUtf16Safe(cleanText, 120),
        });
      }
      return {
        enabled: true,
        total: memories.length,
        memories: memories.slice(0, 10),
      };
    },
  });

  // 8. Medium-risk confirmation-gated action: Rename current owned text chat session
  toolRegistry.registerTool({
    name: "rename_conversation",
    description:
      "Prepare an interactive confirmation card to rename the current authenticated chat session to a concise user-chosen title.",
    version: "1.0.0",
    category: "conversation",
    riskLevel: "medium",
    allowedChannels: ["chat"],
    requiredPermissions: ["conversation:rename"],
    requiresConfirmation: true,
    timeoutMs: 3000,
    maxOutputBytes: 1024,
    enabled: true,
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", minLength: 1, maxLength: 60 },
      },
      required: ["title"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", maxLength: 200 },
        sessionId: { type: "string", maxLength: 32 },
        title: { type: "string", maxLength: 60 },
      },
      required: ["summary", "sessionId", "title"],
      additionalProperties: false,
    },
    async preflight(args, ctx) {
      if (!SessionModel || typeof SessionModel.findOne !== "function") {
        return { ok: false, code: "SESSION_UNAVAILABLE", error: "Session service is unavailable." };
      }
      const cleanActorId = validateObjectId(ctx.actorUserId);
      const cleanConvId = validateObjectId(ctx.conversationId);
      if (!cleanActorId || !cleanConvId) {
        return { ok: false, code: "INVALID_SESSION", error: "Invalid conversation ownership." };
      }
      const nextTitle = truncateUtf16Safe(
        stripBoundaryTags(
          redactSecrets(stripControlChars(String(args.title || ""), { preserveNewlines: false }))
        )
          .replace(/\s+/g, " ")
          .trim(),
        60
      );
      if (!nextTitle) {
        return { ok: false, code: "INVALID_TITLE", error: "A valid non-empty title is required." };
      }
      const session = await SessionModel.findOne({
        _id: cleanConvId,
        owner: cleanActorId,
        type: "text",
      })
        .select("title")
        .lean();
      if (!session) {
        return { ok: false, code: "SESSION_NOT_FOUND", error: "Owned chat conversation not found." };
      }
      return {
        ok: true,
        actionTitle: "Rename Conversation",
        description: `Rename this chat conversation from "${session.title || "New Transmission"}" to "${nextTitle}".`,
        targetSummary: `Session: ${session.title || "New Transmission"}`,
        parametersPreview: [
          { label: "Current Title", value: String(session.title || "New Transmission") },
          { label: "New Title", value: nextTitle },
        ],
        consequences: [
          "Updates the conversation title in your chat archive.",
          "Marks the title as user-customized so auto-titling will not overwrite it.",
        ],
      };
    },
    async handler(args, ctx) {
      if (!SessionModel || typeof SessionModel.findOneAndUpdate !== "function") {
        throw createSafeToolFailure("SESSION_UNAVAILABLE", "Session service is unavailable.");
      }
      const cleanActorId = validateObjectId(ctx.actorUserId);
      const cleanConvId = validateObjectId(ctx.conversationId);
      const nextTitle = truncateUtf16Safe(
        stripBoundaryTags(
          redactSecrets(stripControlChars(String(args.title || ""), { preserveNewlines: false }))
        )
          .replace(/\s+/g, " ")
          .trim(),
        60
      );
      if (!cleanActorId || !cleanConvId || !nextTitle) {
        throw createSafeToolFailure("INVALID_TITLE", "Valid conversation and title are required.");
      }
      const updated = await SessionModel.findOneAndUpdate(
        { _id: cleanConvId, owner: cleanActorId, type: "text" },
        { $set: { title: nextTitle, isTitleCustom: true } },
        { returnDocument: "after", runValidators: true }
      );
      if (!updated) {
        throw createSafeToolFailure("SESSION_NOT_FOUND", "Owned chat conversation not found.");
      }
      return {
        summary: `Renamed conversation to "${updated.title}".`,
        sessionId: cleanConvId,
        title: String(updated.title || nextTitle).slice(0, 60),
      };
    },
  });

  // 9. High-risk confirmation-gated action: Schedule an outbound AI voice call
  toolRegistry.registerTool({
    name: "schedule_ai_call",
    description:
      "Prepare an interactive confirmation card to schedule a future internet AI voice call to another CallBuddy user via their @tag after validating consent and date/time (never places an immediate call).",
    version: "1.0.0",
    category: "ai_calls",
    riskLevel: "high",
    allowedChannels: ["chat"],
    requiredPermissions: ["ai_calls:schedule"],
    requiresConfirmation: true,
    timeoutMs: 5000,
    maxOutputBytes: 2048,
    enabled: true,
    inputSchema: {
      type: "object",
      properties: {
        recipientTag: { type: "string", pattern: "^@?[a-zA-Z0-9_]{3,24}$", maxLength: 26 },
        date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", maxLength: 10 },
        time: { type: "string", pattern: "^\\d{2}:\\d{2}$", maxLength: 5 },
        timezone: { type: "string", minLength: 3, maxLength: 64 },
        instructions: { type: "string", minLength: 5, maxLength: 1000 },
        mode: { type: "string", enum: ["scripted_reminder", "conversational"] },
        category: { type: "string", enum: ["reminder", "check_in", "custom"] },
      },
      required: ["recipientTag", "date", "time", "timezone", "instructions"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", maxLength: 260 },
        callId: { type: "string", maxLength: 32 },
        recipientTag: { type: "string", maxLength: 36 },
        localDateTime: { type: "string", maxLength: 32 },
        timezone: { type: "string", maxLength: 64 },
        status: { type: "string", maxLength: 32 },
      },
      required: ["summary", "callId", "recipientTag", "localDateTime", "timezone", "status"],
      additionalProperties: false,
    },
    async preflight(args, ctx) {
      if (!UserModel || !ScheduledAiCallModel || !AiCallPreferencesModel) {
        return { ok: false, code: "AI_CALLS_UNAVAILABLE", error: "AI scheduling service is unavailable." };
      }
      const cleanSenderId = validateObjectId(ctx.actorUserId);
      if (!cleanSenderId) {
        return { ok: false, code: "UNAUTHENTICATED", error: "Authenticated user required." };
      }
      const tagCheck = validateTag(args.recipientTag);
      if (!tagCheck.valid) {
        return { ok: false, code: "INVALID_TARGET", error: tagCheck.error };
      }
      const dtCheck = parseScheduledLocalDateTime({ date: args.date, time: args.time });
      if (!dtCheck.valid) {
        return { ok: false, code: dtCheck.code, error: dtCheck.error };
      }
      const timeCheck = zonedLocalDateTimeToUtc({
        date: dtCheck.date,
        time: dtCheck.time,
        timezone: args.timezone,
      });
      if (!timeCheck.valid) {
        return { ok: false, code: timeCheck.code, error: timeCheck.error };
      }
      const instrCheck = validateScheduledAiInstructions(args.instructions);
      if (!instrCheck.valid) {
        return { ok: false, code: instrCheck.code, error: instrCheck.error };
      }
      const agentCheck = validateAiAgentOptions({
        mode: args.mode,
        category: args.category,
      });
      if (!agentCheck.valid) {
        return { ok: false, code: agentCheck.code, error: agentCheck.error };
      }

      const [senderUser, recipientUser] = await Promise.all([
        UserModel.findById(cleanSenderId).select("_id name tag").lean(),
        UserModel.findOne({ tag: tagCheck.tag }).select("_id name tag").lean(),
      ]);
      if (!senderUser) {
        return { ok: false, code: "UNAUTHENTICATED", error: "Sender account not found." };
      }
      if (!recipientUser) {
        return { ok: false, code: "INVALID_TARGET", error: `No CallBuddy user found for @${tagCheck.tag}.` };
      }
      if (String(senderUser._id) === String(recipientUser._id)) {
        return { ok: false, code: "SELF_CALL", error: "You cannot schedule an AI call to yourself." };
      }

      const [senderPendingCount, pairPendingCount, recipientPrefs] = await Promise.all([
        ScheduledAiCallModel.countDocuments({
          senderId: senderUser._id,
          status: { $in: PENDING_SCHEDULED_AI_STATUSES },
        }),
        ScheduledAiCallModel.countDocuments({
          senderId: senderUser._id,
          recipientId: recipientUser._id,
          status: { $in: PENDING_SCHEDULED_AI_STATUSES },
        }),
        AiCallPreferencesModel.findOne({ userId: recipientUser._id }).lean(),
      ]);
      if (senderPendingCount >= MAX_PENDING_CALLS_PER_SENDER) {
        return { ok: false, code: "SENDER_SCHEDULE_LIMIT", error: "Maximum pending scheduled AI calls reached." };
      }
      if (pairPendingCount >= MAX_PENDING_CALLS_PER_PAIR) {
        return { ok: false, code: "PAIR_SCHEDULE_LIMIT", error: "Maximum pending calls for this recipient reached." };
      }

      const recipientTz =
        recipientPrefs?.timezone || recipientPrefs?.quietHours?.timezone || timeCheck.value.timezone;
      const { startUtc, endUtc } = getRecipientUtcDayBounds(timeCheck.value.scheduledAtUtc, recipientTz);
      const recipientDailyCount = await ScheduledAiCallModel.countDocuments({
        recipientId: recipientUser._id,
        scheduledAtUtc: { $gte: startUtc, $lt: endUtc },
        status: { $nin: ["cancelled", "failed"] },
      });
      const consent = checkRecipientConsent({
        preferences: recipientPrefs,
        senderId: senderUser._id,
        recipientId: recipientUser._id,
        category: agentCheck.value.category,
        scheduledAtUtc: timeCheck.value.scheduledAtUtc,
        recipientDailyCount,
      });
      if (!consent.allowed) {
        return { ok: false, code: consent.code, error: consent.error };
      }

      return {
        ok: true,
        actionTitle: "Schedule AI Call",
        recipientId: String(recipientUser._id),
        recipientName: recipientUser.name || "",
        description: `Schedule CallBuddy AI to call @${recipientUser.tag} (${recipientUser.name || recipientUser.tag}).`,
        targetSummary: `@${recipientUser.tag} · ${timeCheck.value.localDateTime} (${timeCheck.value.timezone})`,
        parametersPreview: [
          { label: "Recipient", value: `@${recipientUser.tag}${recipientUser.name ? ` (${recipientUser.name})` : ""}` },
          { label: "Date & Time", value: `${timeCheck.value.localDateTime} (${timeCheck.value.timezone})` },
          { label: "Mode / Category", value: `${agentCheck.value.mode} / ${agentCheck.value.category}` },
          { label: "Instructions", value: instrCheck.instructions },
        ],
        consequences: [
          `CallBuddy AI will place an internet voice call to @${recipientUser.tag} at the scheduled time.`,
          "No immediate call will be placed upon confirmation.",
        ],
      };
    },
    async handler(args, ctx) {
      if (!validateObjectId(ctx.confirmedRecipientId) || typeof ctx.confirmedRecipientName !== "string") {
        throw createSafeToolFailure("INVALID_TARGET", "Request a new preview to confirm the recipient.");
      }
      const res = await createScheduledAiCall({
        expectedRecipientId: ctx.confirmedRecipientId,
        expectedRecipientName: ctx.confirmedRecipientName,
        senderId: ctx.actorUserId,
        recipientTag: args.recipientTag,
        date: args.date,
        time: args.time,
        timezone: args.timezone,
        instructions: args.instructions,
        mode: args.mode,
        category: args.category,
        idempotencyKey: ctx.actionId || undefined,
      });
      if (!res.ok) {
        throw createSafeToolFailure(res.code, res.error);
      }
      const doc = res.scheduledCall;
      const recipientDisplay = `@${doc.recipientTagSnapshot || String(args.recipientTag || "").replace(/^@+/, "").toLowerCase()}`;
      return {
        summary: `Scheduled AI call to ${recipientDisplay} for ${doc.localDateTime} (${doc.timezone}).`,
        callId: String(doc._id),
        recipientTag: recipientDisplay,
        localDateTime: String(doc.localDateTime || ""),
        timezone: String(doc.timezone || args.timezone),
        status: String(doc.status || "scheduled"),
      };
    },
  });

  // 10. High-risk confirmation-gated action: Cancel an owned pending scheduled AI call
  toolRegistry.registerTool({
    name: "cancel_scheduled_ai_call",
    description:
      "Prepare an interactive confirmation card to cancel a pending scheduled AI call created by the authenticated user.",
    version: "1.0.0",
    category: "ai_calls",
    riskLevel: "high",
    allowedChannels: ["chat"],
    requiredPermissions: ["ai_calls:cancel"],
    requiresConfirmation: true,
    timeoutMs: 4000,
    maxOutputBytes: 1024,
    enabled: true,
    inputSchema: {
      type: "object",
      properties: {
        callId: { type: "string", pattern: "^[a-fA-F0-9]{24}$", maxLength: 24 },
        reason: { type: "string", maxLength: 200 },
      },
      required: ["callId"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", maxLength: 220 },
        callId: { type: "string", maxLength: 32 },
        status: { type: "string", maxLength: 32 },
        recipientTag: { type: "string", maxLength: 36 },
      },
      required: ["summary", "callId", "status", "recipientTag"],
      additionalProperties: false,
    },
    async preflight(args, ctx) {
      if (!ScheduledAiCallModel) {
        return { ok: false, code: "AI_CALLS_UNAVAILABLE", error: "Scheduled AI call store is unavailable." };
      }
      const cleanActorId = validateObjectId(ctx.actorUserId);
      const cleanCallId = validateObjectId(args.callId);
      if (!cleanActorId || !cleanCallId) {
        return { ok: false, code: "INVALID_CALL_ID", error: "Invalid scheduled call ID." };
      }
      const doc = await ScheduledAiCallModel.findById(cleanCallId).lean();
      if (!doc || String(doc.senderId) !== cleanActorId) {
        return { ok: false, code: "SCHEDULE_NOT_FOUND", error: "Scheduled AI call not found." };
      }
      if (!PENDING_SCHEDULED_AI_STATUSES.includes(doc.status)) {
        return {
          ok: false,
          code: "INVALID_CALL_STATE",
          error: `Cannot cancel call in '${doc.status}' state.`,
        };
      }
      const recipientTag = doc.recipientTagSnapshot ? `@${doc.recipientTagSnapshot}` : "recipient";
      return {
        ok: true,
        actionTitle: "Cancel Scheduled AI Call",
        description: `Cancel the pending AI call to ${recipientTag} scheduled for ${doc.localDateTime} (${doc.timezone}).`,
        targetSummary: `${recipientTag} · ${doc.localDateTime} (${doc.timezone})`,
        parametersPreview: [
          { label: "Call ID", value: cleanCallId },
          { label: "Recipient", value: recipientTag },
          { label: "Scheduled Time", value: `${doc.localDateTime} (${doc.timezone})` },
          ...(args.reason ? [{ label: "Reason", value: String(args.reason).trim().slice(0, 200) }] : []),
        ],
        consequences: [
          "Cancels the scheduled AI call permanently; it will not ring or run at its scheduled time.",
        ],
      };
    },
    async handler(args, ctx) {
      const res = await cancelScheduledAiCall({
        callId: args.callId,
        actorUserId: ctx.actorUserId,
        ...(args.reason !== undefined ? { reason: args.reason } : {}),
      });
      if (!res.ok) {
        throw createSafeToolFailure(res.code, res.error);
      }
      if (typeof onScheduleCancelled === "function") {
        Promise.resolve(onScheduleCancelled(res.scheduledCall)).catch((err) => {
          console.warn("onScheduleCancelled live notification failed:", err?.message || "unknown error");
        });
      }
      const recipientTag = res.scheduledCall.recipientTagSnapshot
        ? `@${res.scheduledCall.recipientTagSnapshot}`
        : "recipient";
      return {
        summary: `Cancelled scheduled AI call (${String(res.scheduledCall._id)}) to ${recipientTag}.`,
        callId: String(res.scheduledCall._id),
        status: "cancelled",
        recipientTag,
      };
    },
  });

  // 11. High-risk confirmation-gated action: Delete a specific owned persistent memory
  toolRegistry.registerTool({
    name: "delete_persistent_memory",
    description:
      "Prepare an interactive confirmation card to permanently delete one specific persistent memory item owned by the authenticated user.",
    version: "1.0.0",
    category: "memory",
    riskLevel: "high",
    allowedChannels: ["chat"],
    requiredPermissions: ["memory:delete"],
    requiresConfirmation: true,
    timeoutMs: 3000,
    maxOutputBytes: 1024,
    enabled: true,
    inputSchema: {
      type: "object",
      properties: {
        memoryId: { type: "string", pattern: "^[a-fA-F0-9]{24}$", maxLength: 24 },
      },
      required: ["memoryId"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", maxLength: 180 },
        deletedId: { type: "string", maxLength: 32 },
      },
      required: ["summary", "deletedId"],
      additionalProperties: false,
    },
    async preflight(args, ctx) {
      if (!persistentMemoryStore || typeof persistentMemoryStore.getUserMemoryById !== "function") {
        return { ok: false, code: "MEMORY_UNAVAILABLE", error: "Persistent memory service is unavailable." };
      }
      const lookup = await persistentMemoryStore.getUserMemoryById(ctx.actorUserId, args.memoryId);
      if (!lookup.ok || !lookup.memory) {
        return { ok: false, code: lookup.code || "MEMORY_NOT_FOUND", error: lookup.error || "Memory item not found." };
      }
      const cleanRawContent = stripBoundaryTags(redactSecrets(String(lookup.memory.content || ""))).trim();
      const preview =
        cleanRawContent.length > 500
          ? `${truncateUtf16Safe(cleanRawContent, 497)}...`
          : cleanRawContent;
      return {
        ok: true,
        actionTitle: "Delete Persistent Memory",
        description: "Permanently delete this saved persistent memory item from your account.",
        targetSummary: `Category: ${lookup.memory.category || "context"} · ${lookup.memory.id}`,
        parametersPreview: [
          { label: "Memory ID", value: String(lookup.memory.id) },
          { label: "Category", value: String(lookup.memory.category || "context") },
          { label: "Excerpt", value: preview || "(memory item)" },
        ],
        consequences: [
          "Permanently removes this memory from future personalized context.",
          "Places a deletion tombstone so it will not be immediately re-extracted.",
        ],
      };
    },
    async handler(args, ctx) {
      if (!persistentMemoryStore || typeof persistentMemoryStore.deleteMemoryById !== "function") {
        throw createSafeToolFailure("MEMORY_UNAVAILABLE", "Persistent memory service is unavailable.");
      }
      const res = await persistentMemoryStore.deleteMemoryById(ctx.actorUserId, args.memoryId);
      if (!res.ok) {
        throw createSafeToolFailure(res.code, res.error);
      }
      return {
        summary: `Deleted persistent memory item (${res.deletedId}).`,
        deletedId: String(res.deletedId),
      };
    },
  });

  // 12. High-risk confirmation-gated destructive action: Clear ALL persistent memories for authenticated owner
  toolRegistry.registerTool({
    name: "clear_persistent_memories",
    description:
      "Prepare an interactive confirmation card to permanently erase all persistent memories stored for the authenticated user's account.",
    version: "1.0.0",
    category: "memory",
    riskLevel: "high",
    allowedChannels: ["chat"],
    requiredPermissions: ["memory:clear"],
    requiresConfirmation: true,
    timeoutMs: 4000,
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
        summary: { type: "string", maxLength: 180 },
        clearedCount: { type: "integer", minimum: 0 },
        purgeEpoch: { type: "integer", minimum: 0 },
      },
      required: ["summary", "clearedCount", "purgeEpoch"],
      additionalProperties: false,
    },
    async preflight(_args, ctx) {
      if (!persistentMemoryStore || typeof persistentMemoryStore.listUserMemories !== "function") {
        return { ok: false, code: "MEMORY_UNAVAILABLE", error: "Persistent memory service is unavailable." };
      }
      const existing = await persistentMemoryStore.listUserMemories(ctx.actorUserId, { page: 1, limit: 1 });
      const total = Number(existing?.total || 0);
      if (total <= 0) {
        return { ok: false, code: "MEMORY_EMPTY", error: "You have no active persistent memories to clear." };
      }
      return {
        ok: true,
        actionTitle: "Clear All Persistent Memories",
        description: `Permanently delete all ${total} persistent memory item(s) saved for your CallBuddy account.`,
        targetSummary: `${total} saved persistent memory item(s)`,
        parametersPreview: [
          { label: "Scope", value: "Your persistent memories only" },
          { label: "Items Affected", value: String(total) },
        ],
        consequences: [
          `Irreversibly deletes all ${total} saved persistent memories for your account.`,
          "Session snapshots in individual chats are not altered.",
        ],
      };
    },
    async handler(_args, ctx) {
      if (!persistentMemoryStore || typeof persistentMemoryStore.clearAllMemories !== "function") {
        throw createSafeToolFailure("MEMORY_UNAVAILABLE", "Persistent memory service is unavailable.");
      }
      const res = await persistentMemoryStore.clearAllMemories(ctx.actorUserId);
      if (!res.ok) {
        throw createSafeToolFailure(res.code, res.error);
      }
      return {
        summary: `Cleared ${Number(res.clearedCount || 0)} persistent memory item(s).`,
        clearedCount: Number(res.clearedCount || 0),
        purgeEpoch: Number(res.purgeEpoch || 0),
      };
    },
  });
}

module.exports = {
  registerActionTools,
  createSafeToolFailure,
};
