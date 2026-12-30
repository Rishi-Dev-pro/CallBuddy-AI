const { validateObjectId, withScheduleLocks } = require("../aiCallLocks");
const { hasUnsafeKeysRecursive, isPlainObjectStrict } = require("../intelligence/contracts");
const { logSafeError } = require("../safeLogger");
const {
  MAX_MEMORIES_PER_USER,
  MEMORY_CATEGORY_SET,
  NEAR_DUPLICATE_SIMILARITY_THRESHOLD,
  computeTokenSimilarity,
  getSafeMemoryItem,
  getSafeMemoryPreferences,
  validateMemoryCandidate,
} = require("./memoryPolicy");

const ALLOWED_PREFERENCE_KEYS = new Set([
  "memoryEnabled",
  "allowAutoExtraction",
  "allowVoiceRoomRetrieval",
  "allowScheduledCallRetrieval",
]);

const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_MAX_CACHED_USERS = 500;
const DEFAULT_TOMBSTONE_TTL_MS = 120_000;
const MAX_TOMBSTONE_USERS = 500;
const MAX_TOMBSTONES_PER_USER = 50;
const MAX_LIST_PAGE = 1000;
const ALLOWED_RETRIEVAL_CHANNELS = new Set(["chat", "voice_room", "scheduled_ai_call"]);

function createPersistentMemoryStore({
  UserMemoryModel,
  UserMemoryPreferencesModel,
  UserModel = null,
  SessionModel = null,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  maxCachedUsers = DEFAULT_MAX_CACHED_USERS,
  tombstoneTtlMs = DEFAULT_TOMBSTONE_TTL_MS,
} = {}) {
  const userCandidatesCache = new Map(); // userId -> { items, purgeEpoch, memoryRevision, expiresAtMs }
  const deletionTombstones = new Map(); // userId -> Map<contentHash, { normalizedContent, expiresAtMs }>

  function invalidateUserCache(userId) {
    const cleanUserId = validateObjectId(userId);
    if (cleanUserId) {
      userCandidatesCache.delete(cleanUserId);
    }
  }

  function clearCache() {
    userCandidatesCache.clear();
  }

  function pruneExpiredTombstones(nowMs = Date.now()) {
    for (const [uid, map] of deletionTombstones.entries()) {
      if (!map) {
        deletionTombstones.delete(uid);
        continue;
      }
      for (const [hash, entry] of map.entries()) {
        if (!entry || entry.expiresAtMs <= nowMs) {
          map.delete(hash);
        }
      }
      if (map.size === 0) {
        deletionTombstones.delete(uid);
      }
    }
  }

  function recordDeletionTombstone(userId, contentHash, normalizedContent = "", nowMs = Date.now()) {
    const cleanUserId = validateObjectId(userId);
    if (!cleanUserId || !contentHash) return;
    pruneExpiredTombstones(nowMs);
    if (!deletionTombstones.has(cleanUserId) && deletionTombstones.size >= MAX_TOMBSTONE_USERS) {
      const oldestUser = deletionTombstones.keys().next().value;
      if (oldestUser !== undefined) deletionTombstones.delete(oldestUser);
    }
    let map = deletionTombstones.get(cleanUserId);
    if (!map) {
      map = new Map();
      deletionTombstones.set(cleanUserId, map);
    }
    if (!map.has(contentHash) && map.size >= MAX_TOMBSTONES_PER_USER) {
      const oldestHash = map.keys().next().value;
      if (oldestHash !== undefined) map.delete(oldestHash);
    }
    map.set(contentHash, {
      normalizedContent: String(normalizedContent || ""),
      expiresAtMs: nowMs + tombstoneTtlMs,
    });
  }

  function isTombstoned(userId, candidate, nowMs = Date.now()) {
    const map = deletionTombstones.get(userId);
    if (!map) return false;
    const hash = typeof candidate === "string" ? candidate : candidate?.contentHash;
    const norm = typeof candidate === "object" ? String(candidate?.normalizedContent || "") : "";
    for (const [tombHash, entry] of map.entries()) {
      if (!entry || entry.expiresAtMs <= nowMs) {
        map.delete(tombHash);
        continue;
      }
      if (tombHash === hash) return true;
      if (
        norm &&
        entry.normalizedContent &&
        computeTokenSimilarity(entry.normalizedContent, norm) >= NEAR_DUPLICATE_SIMILARITY_THRESHOLD
      ) {
        return true;
      }
    }
    if (map.size === 0) deletionTombstones.delete(userId);
    return false;
  }

  function clearTombstonesForUser(userId) {
    const cleanUserId = validateObjectId(userId);
    if (cleanUserId) {
      deletionTombstones.delete(cleanUserId);
    }
  }

  function pruneExpiredCache(nowMs = Date.now()) {
    for (const [uid, entry] of userCandidatesCache.entries()) {
      if (!entry || entry.expiresAtMs <= nowMs) {
        userCandidatesCache.delete(uid);
      }
    }
  }

  function storeCache(userId, items, purgeEpoch, memoryRevision, nowMs = Date.now()) {
    if (cacheTtlMs <= 0) return;
    pruneExpiredCache(nowMs);
    if (!userCandidatesCache.has(userId) && userCandidatesCache.size >= maxCachedUsers) {
      const oldestKey = userCandidatesCache.keys().next().value;
      if (oldestKey !== undefined) {
        userCandidatesCache.delete(oldestKey);
      }
    }
    userCandidatesCache.set(userId, {
      items: items.map((item) => ({ ...item })),
      purgeEpoch: Number(purgeEpoch || 0),
      memoryRevision: Number(memoryRevision || 0),
      expiresAtMs: nowMs + cacheTtlMs,
    });
  }

  async function getMemoryPreferences(userId) {
    const cleanUserId = validateObjectId(userId);
    if (!cleanUserId) {
      return {
        ok: false,
        statusCode: 401,
        code: "UNAUTHENTICATED",
        error: "Valid user authentication is required.",
      };
    }

    const prefDoc = await UserMemoryPreferencesModel.findOne({ userId: cleanUserId }).lean();
    return {
      ok: true,
      preferences: getSafeMemoryPreferences(prefDoc, cleanUserId),
    };
  }

  async function updateMemoryPreferences(userId, rawUpdates) {
    const cleanUserId = validateObjectId(userId);
    if (!cleanUserId) {
      return {
        ok: false,
        statusCode: 401,
        code: "UNAUTHENTICATED",
        error: "Valid user authentication is required.",
      };
    }

    if (!isPlainObjectStrict(rawUpdates) || hasUnsafeKeysRecursive(rawUpdates)) {
      return {
        ok: false,
        statusCode: 400,
        code: "INVALID_REQUEST",
        error: "Preferences update payload must be a plain JSON object.",
      };
    }

    const keys = Object.keys(rawUpdates);
    if (keys.length === 0) {
      return {
        ok: false,
        statusCode: 400,
        code: "INVALID_REQUEST",
        error: "Provide at least one preference setting to update.",
      };
    }

    for (const key of keys) {
      if (!ALLOWED_PREFERENCE_KEYS.has(key)) {
        return {
          ok: false,
          statusCode: 400,
          code: "INVALID_FIELD",
          error: "Unsupported memory preference field.",
        };
      }
      if (typeof rawUpdates[key] !== "boolean") {
        return {
          ok: false,
          statusCode: 400,
          code: "INVALID_FIELD",
          error: `${key} must be a boolean.`,
        };
      }
    }

    return withScheduleLocks([`mem:${cleanUserId}`], async () => {
      const existing = await UserMemoryPreferencesModel.findOne({ userId: cleanUserId }).lean();
      const now = new Date();
      const nextMemoryEnabled =
        rawUpdates.memoryEnabled !== undefined
          ? rawUpdates.memoryEnabled
          : Boolean(existing && existing.memoryEnabled === true);
      const nextAutoExtraction =
        rawUpdates.allowAutoExtraction !== undefined
          ? rawUpdates.allowAutoExtraction
          : existing
            ? existing.allowAutoExtraction !== false
            : true;
      const nextVoiceRoom =
        rawUpdates.allowVoiceRoomRetrieval !== undefined
          ? rawUpdates.allowVoiceRoomRetrieval
          : Boolean(existing && existing.allowVoiceRoomRetrieval === true);
      const nextScheduledCall =
        rawUpdates.allowScheduledCallRetrieval !== undefined
          ? rawUpdates.allowScheduledCallRetrieval
          : Boolean(existing && existing.allowScheduledCallRetrieval === true);

      const wasEnabled = Boolean(existing && existing.memoryEnabled === true);
      const wasAutoExtract = existing ? existing.allowAutoExtraction !== false : true;
      const revokingWriteConsent =
        (wasEnabled && !nextMemoryEnabled) || (wasAutoExtract && !nextAutoExtraction);

      const setFields = {
        memoryEnabled: nextMemoryEnabled,
        allowAutoExtraction: nextAutoExtraction,
        allowVoiceRoomRetrieval: nextVoiceRoom,
        allowScheduledCallRetrieval: nextScheduledCall,
      };

      if (rawUpdates.memoryEnabled === true && !wasEnabled) {
        setFields.optInConfirmedAt = now;
        setFields.disabledAt = null;
      } else if (rawUpdates.memoryEnabled === false) {
        setFields.disabledAt = now;
      }

      const incFields = {
        consentVersion: 1,
        ...(revokingWriteConsent ? { purgeEpoch: 1 } : {}),
      };

      const updated = await UserMemoryPreferencesModel.findOneAndUpdate(
        { userId: cleanUserId },
        {
          $set: setFields,
          $inc: incFields,
          $setOnInsert: { userId: cleanUserId },
        },
        { upsert: true, returnDocument: "after", runValidators: true }
      ).lean();

      invalidateUserCache(cleanUserId);

      return {
        ok: true,
        preferences: getSafeMemoryPreferences(updated, cleanUserId),
      };
    });
  }

  async function listUserMemories(userId, { page = 1, limit = 20, category = null } = {}) {
    const cleanUserId = validateObjectId(userId);
    if (!cleanUserId) {
      return {
        ok: false,
        statusCode: 401,
        code: "UNAUTHENTICATED",
        error: "Valid user authentication is required.",
      };
    }

    const rawPage = Number(page);
    const parsedPage =
      Number.isSafeInteger(rawPage) && rawPage >= 1 ? Math.min(MAX_LIST_PAGE, rawPage) : 1;
    const rawLimit = Number(limit);
    const boundedLimit =
      Number.isSafeInteger(rawLimit) && rawLimit >= 1 ? Math.min(50, rawLimit) : 20;

    let cleanCategory = null;
    if (category !== null && category !== undefined && category !== "") {
      if (typeof category !== "string" || !MEMORY_CATEGORY_SET.has(category.trim().toLowerCase())) {
        return {
          ok: false,
          statusCode: 400,
          code: "INVALID_CATEGORY",
          error: "Invalid memory category filter.",
        };
      }
      cleanCategory = category.trim().toLowerCase();
    }

    const now = new Date();
    const filter = {
      ownerId: cleanUserId,
      status: "active",
      ...(cleanCategory ? { category: cleanCategory } : {}),
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
    };

    const [total, docs] = await Promise.all([
      UserMemoryModel.countDocuments(filter),
      UserMemoryModel.find(filter)
        .sort({ updatedAt: -1, _id: -1 })
        .skip((parsedPage - 1) * boundedLimit)
        .limit(boundedLimit)
        .lean(),
    ]);

    return {
      ok: true,
      page: parsedPage,
      limit: boundedLimit,
      total,
      memories: docs.map(getSafeMemoryItem),
    };
  }

  async function getUserMemoryById(userId, memoryId) {
    const cleanUserId = validateObjectId(userId);
    if (!cleanUserId) {
      return {
        ok: false,
        statusCode: 401,
        code: "UNAUTHENTICATED",
        error: "Valid user authentication is required.",
      };
    }
    const cleanMemoryId = validateObjectId(memoryId);
    if (!cleanMemoryId) {
      return {
        ok: false,
        statusCode: 400,
        code: "INVALID_MEMORY_ID",
        error: "Invalid memory ID.",
      };
    }

    const now = new Date();
    const doc = await UserMemoryModel.findOne({
      _id: cleanMemoryId,
      ownerId: cleanUserId,
      status: "active",
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
    }).lean();

    if (!doc) {
      return {
        ok: false,
        statusCode: 404,
        code: "MEMORY_NOT_FOUND",
        error: "Memory item not found.",
      };
    }

    return {
      ok: true,
      memory: getSafeMemoryItem(doc),
    };
  }

  async function deleteMemoryById(userId, memoryId) {
    const cleanUserId = validateObjectId(userId);
    if (!cleanUserId) {
      return {
        ok: false,
        statusCode: 401,
        code: "UNAUTHENTICATED",
        error: "Valid user authentication is required.",
      };
    }
    const cleanMemoryId = validateObjectId(memoryId);
    if (!cleanMemoryId) {
      return {
        ok: false,
        statusCode: 400,
        code: "INVALID_MEMORY_ID",
        error: "Invalid memory ID.",
      };
    }

    return withScheduleLocks([`mem:${cleanUserId}`], async () => {
      const deleted = await UserMemoryModel.findOneAndDelete({
        _id: cleanMemoryId,
        ownerId: cleanUserId,
      }).lean();

      invalidateUserCache(cleanUserId);

      if (!deleted) {
        return {
          ok: false,
          statusCode: 404,
          code: "MEMORY_NOT_FOUND",
          error: "Memory item not found.",
        };
      }

      if (deleted.contentHash) {
        recordDeletionTombstone(cleanUserId, deleted.contentHash, deleted.normalizedContent);
      }

      await UserMemoryPreferencesModel.findOneAndUpdate(
        { userId: cleanUserId },
        { $inc: { memoryRevision: 1 } }
      );

      return {
        ok: true,
        deletedId: String(deleted._id),
      };
    });
  }

  async function clearAllMemories(userId) {
    const cleanUserId = validateObjectId(userId);
    if (!cleanUserId) {
      return {
        ok: false,
        statusCode: 401,
        code: "UNAUTHENTICATED",
        error: "Valid user authentication is required.",
      };
    }

    return withScheduleLocks([`mem:${cleanUserId}`], async () => {
      // Bump purgeEpoch BEFORE deleteMany to fence any in-flight extraction writes immediately
      const preClearPrefs = await UserMemoryPreferencesModel.findOneAndUpdate(
        { userId: cleanUserId },
        {
          $inc: { purgeEpoch: 1 },
          $setOnInsert: {
            userId: cleanUserId,
            memoryEnabled: false,
            allowAutoExtraction: true,
            allowVoiceRoomRetrieval: false,
            allowScheduledCallRetrieval: false,
            consentVersion: 1,
          },
        },
        { upsert: true, returnDocument: "after", runValidators: true }
      ).lean();

      const delRes = await UserMemoryModel.deleteMany({ ownerId: cleanUserId });

      // Bump memoryRevision AFTER deleteMany completes so no concurrent reader caches pre-delete rows under the new revision
      await UserMemoryPreferencesModel.findOneAndUpdate(
        { userId: cleanUserId },
        { $inc: { memoryRevision: 1 } }
      );
      clearTombstonesForUser(cleanUserId);
      invalidateUserCache(cleanUserId);

      return {
        ok: true,
        clearedCount: Number(delRes?.deletedCount || 0),
        purgeEpoch: Number(preClearPrefs?.purgeEpoch || 0),
      };
    });
  }

  async function purgeUserAccountMemories(userId) {
    const cleanUserId = validateObjectId(userId);
    if (!cleanUserId) {
      return {
        ok: false,
        statusCode: 400,
        code: "INVALID_USER_ID",
        error: "Valid user ID is required.",
      };
    }

    return withScheduleLocks([`mem:${cleanUserId}`], async () => {
      const delMemRes = await UserMemoryModel.deleteMany({ ownerId: cleanUserId });
      const delPrefRes = await UserMemoryPreferencesModel.deleteMany({ userId: cleanUserId });
      clearTombstonesForUser(cleanUserId);
      invalidateUserCache(cleanUserId);

      return {
        ok: true,
        deletedMemories: Number(delMemRes?.deletedCount || 0),
        deletedPreferences: Number(delPrefRes?.deletedCount || 0),
      };
    });
  }

  async function getActiveCandidatesForRetrieval(userId, { channel = "chat" } = {}) {
    const cleanUserId = validateObjectId(userId);
    if (!cleanUserId || !ALLOWED_RETRIEVAL_CHANNELS.has(channel)) {
      return { eligible: false, items: [], preferences: null };
    }

    const prefDoc = await UserMemoryPreferencesModel.findOne({ userId: cleanUserId }).lean();
    if (!prefDoc || prefDoc.memoryEnabled !== true) {
      invalidateUserCache(cleanUserId);
      return { eligible: false, items: [], preferences: getSafeMemoryPreferences(prefDoc, cleanUserId) };
    }

    if (channel === "voice_room" && prefDoc.allowVoiceRoomRetrieval !== true) {
      return { eligible: false, items: [], preferences: getSafeMemoryPreferences(prefDoc, cleanUserId) };
    }
    if (channel === "scheduled_ai_call" && prefDoc.allowScheduledCallRetrieval !== true) {
      return { eligible: false, items: [], preferences: getSafeMemoryPreferences(prefDoc, cleanUserId) };
    }

    const currentPurgeEpoch = Number(prefDoc.purgeEpoch || 0);
    const currentRevision = Number(prefDoc.memoryRevision || 0);
    const now = new Date();
    const nowMs = now.getTime();
    const cached = userCandidatesCache.get(cleanUserId);
    if (
      cached &&
      cached.purgeEpoch === currentPurgeEpoch &&
      cached.memoryRevision === currentRevision &&
      cached.expiresAtMs > nowMs
    ) {
      const validCached = cached.items.filter(
        (item) => !item.expiresAt || new Date(item.expiresAt).getTime() > nowMs
      );
      return {
        eligible: true,
        items: validCached,
        preferences: getSafeMemoryPreferences(prefDoc, cleanUserId),
      };
    }

    const docs = await UserMemoryModel.find({
      ownerId: cleanUserId,
      status: "active",
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
    })
      .sort({ importance: -1, updatedAt: -1 })
      .limit(MAX_MEMORIES_PER_USER)
      .lean();

    const safeItems = docs.map(getSafeMemoryItem);
    storeCache(cleanUserId, safeItems, currentPurgeEpoch, currentRevision, nowMs);

    return {
      eligible: true,
      items: safeItems,
      preferences: getSafeMemoryPreferences(prefDoc, cleanUserId),
    };
  }

  async function markMemoriesAccessed(userId, memoryIds = []) {
    const cleanUserId = validateObjectId(userId);
    if (!cleanUserId || !Array.isArray(memoryIds) || memoryIds.length === 0) return;
    const validIds = memoryIds.map(validateObjectId).filter(Boolean).slice(0, 10);
    if (validIds.length === 0) return;
    try {
      await UserMemoryModel.updateMany(
        {
          _id: { $in: validIds },
          ownerId: cleanUserId,
          status: "active",
        },
        {
          $set: { lastAccessedAt: new Date() },
        },
        { timestamps: false }
      );
    } catch {
      // Non-fatal metadata timestamp update; never fail AI turn on telemetry error
    }
  }

  async function upsertExtractedMemories({
    userId,
    sourceChannel = "chat",
    sourceSessionId = null,
    snapshotPurgeEpoch = undefined,
    snapshotConsentVersion = undefined,
    candidates = [],
  } = {}) {
    const cleanUserId = validateObjectId(userId);
    if (!cleanUserId) {
      return { ok: false, aborted: true, reason: "invalid_user", writtenCount: 0, updatedCount: 0 };
    }
    if (sourceChannel !== "chat") {
      return {
        ok: true,
        aborted: true,
        reason: "channel_write_not_permitted",
        writtenCount: 0,
        updatedCount: 0,
      };
    }

    const validatedCandidates = [];
    for (const raw of Array.isArray(candidates) ? candidates : []) {
      const check = validateMemoryCandidate(raw, { sourceChannel: "chat" });
      if (check.valid) validatedCandidates.push(check.value);
    }
    if (validatedCandidates.length === 0) {
      return { ok: true, aborted: false, reason: "no_valid_candidates", writtenCount: 0, updatedCount: 0 };
    }

    const cleanSessionId = sourceSessionId ? validateObjectId(sourceSessionId) : null;

    return withScheduleLocks([`mem:${cleanUserId}`], async () => {
      // 1. Atomic consent & purgeEpoch fence re-check before any write
      const prefs = await UserMemoryPreferencesModel.findOne({ userId: cleanUserId }).lean();
      if (!prefs || prefs.memoryEnabled !== true || prefs.allowAutoExtraction !== true) {
        return {
          ok: true,
          aborted: true,
          reason: "consent_disabled",
          writtenCount: 0,
          updatedCount: 0,
        };
      }
      if (
        snapshotPurgeEpoch !== undefined &&
        Number(prefs.purgeEpoch || 0) !== Number(snapshotPurgeEpoch)
      ) {
        return {
          ok: true,
          aborted: true,
          reason: "stale_purge_epoch",
          writtenCount: 0,
          updatedCount: 0,
        };
      }
      if (
        snapshotConsentVersion !== undefined &&
        Number(prefs.consentVersion || 1) !== Number(snapshotConsentVersion)
      ) {
        return {
          ok: true,
          aborted: true,
          reason: "stale_consent_version",
          writtenCount: 0,
          updatedCount: 0,
        };
      }

      // 2. Verify account and source chat session still exist (deletion safety race protection)
      if (UserModel && typeof UserModel.exists === "function") {
        const userStillExists = await UserModel.exists({ _id: cleanUserId });
        if (!userStillExists) {
          return {
            ok: true,
            aborted: true,
            reason: "user_deleted",
            writtenCount: 0,
            updatedCount: 0,
          };
        }
      }
      if (cleanSessionId && SessionModel && typeof SessionModel.exists === "function") {
        const sessionStillExists = await SessionModel.exists({
          _id: cleanSessionId,
          owner: cleanUserId,
        });
        if (!sessionStillExists) {
          return {
            ok: true,
            aborted: true,
            reason: "session_deleted",
            writtenCount: 0,
            updatedCount: 0,
          };
        }
      }

      const currentPurgeEpoch = Number(prefs.purgeEpoch || 0);
      const currentConsentVersion = Number(prefs.consentVersion || 1);
      const nowMs = Date.now();
      const allOwnerDocs = await UserMemoryModel.find({
        ownerId: cleanUserId,
        status: "active",
      }).lean();

      // Clean up expired rows deterministically so they never consume active cap or block re-extraction
      const expiredIds = [];
      const existingDocs = [];
      for (const doc of allOwnerDocs) {
        if (doc.expiresAt && new Date(doc.expiresAt).getTime() <= nowMs) {
          expiredIds.push(doc._id);
        } else {
          existingDocs.push(doc);
        }
      }
      if (expiredIds.length > 0) {
        await UserMemoryModel.deleteMany({ _id: { $in: expiredIds }, ownerId: cleanUserId });
      }

      let activeCount = existingDocs.length;
      let writtenCount = 0;
      let updatedCount = 0;
      let skippedTombstone = 0;
      let skippedAtCap = 0;

      try {
        for (const candidate of validatedCandidates) {
          if (isTombstoned(cleanUserId, candidate)) {
            skippedTombstone += 1;
            continue;
          }

          // Exact normalized hash match OR same-category near-duplicate (>= 0.8 similarity)
          const exactMatch = existingDocs.find((d) => d.contentHash === candidate.contentHash);
          const nearMatch =
            exactMatch ||
            existingDocs.find(
              (d) =>
                d.category === candidate.category &&
                computeTokenSimilarity(d.content, candidate.content) >= NEAR_DUPLICATE_SIMILARITY_THRESHOLD
            );

          if (nearMatch) {
            const nextConfidence = Math.max(Number(nearMatch.confidence || 0), candidate.confidence);
            const nextImportance = Math.max(Number(nearMatch.importance || 1), candidate.importance);
            let updated = null;
            try {
              updated = await UserMemoryModel.findOneAndUpdate(
                {
                  _id: nearMatch._id,
                  ownerId: cleanUserId,
                  writeEpoch: Number(nearMatch.writeEpoch || 1),
                },
                {
                  $set: {
                    content: candidate.content,
                    normalizedContent: candidate.normalizedContent,
                    contentHash: candidate.contentHash,
                    confidence: nextConfidence,
                    importance: nextImportance,
                    consentVersion: currentConsentVersion,
                    purgeEpoch: currentPurgeEpoch,
                    expiresAt: candidate.expiresAt ?? null,
                    ...(cleanSessionId ? { sourceSessionId: cleanSessionId } : {}),
                  },
                  $inc: { writeEpoch: 1 },
                },
                { returnDocument: "after", runValidators: true }
              ).lean();
            } catch (dupErr) {
              if (dupErr?.code === 11000) {
                continue;
              }
              throw dupErr;
            }

            if (updated) {
              nearMatch.content = updated.content;
              nearMatch.normalizedContent = updated.normalizedContent;
              nearMatch.contentHash = updated.contentHash;
              nearMatch.confidence = updated.confidence;
              nearMatch.importance = updated.importance;
              nearMatch.expiresAt = updated.expiresAt;
              nearMatch.writeEpoch = updated.writeEpoch;
              updatedCount += 1;
            }
            continue;
          }

          if (activeCount >= MAX_MEMORIES_PER_USER) {
            skippedAtCap += 1;
            continue;
          }

          try {
            const created = await UserMemoryModel.create({
              ownerId: cleanUserId,
              category: candidate.category,
              content: candidate.content,
              normalizedContent: candidate.normalizedContent,
              contentHash: candidate.contentHash,
              sourceChannel: "chat",
              sourceSessionId: cleanSessionId,
              confidence: candidate.confidence,
              importance: candidate.importance,
              status: "active",
              consentVersion: currentConsentVersion,
              purgeEpoch: currentPurgeEpoch,
              writeEpoch: 1,
              metadata: candidate.metadata,
              expiresAt: candidate.expiresAt,
            });
            existingDocs.push(created.toObject ? created.toObject() : created);
            activeCount += 1;
            writtenCount += 1;
          } catch (err) {
            if (err?.code === 11000) {
              // Concurrent duplicate insert resolved idempotently
              continue;
            }
            throw err;
          }
        }
      } finally {
        if (writtenCount > 0 || updatedCount > 0 || expiredIds.length > 0) {
          await UserMemoryPreferencesModel.findOneAndUpdate(
            { userId: cleanUserId },
            { $inc: { memoryRevision: 1 } }
          ).catch((err) => {
            logSafeError("Persistent memory revision increment failed", err, {
              component: "persistentMemoryStore",
              operation: "memoryRevision",
              userId: cleanUserId,
            });
          });
          invalidateUserCache(cleanUserId);
        }
      }

      return {
        ok: true,
        aborted: false,
        writtenCount,
        updatedCount,
        skippedTombstone,
        skippedAtCap,
      };
    });
  }

  return {
    getMemoryPreferences,
    updateMemoryPreferences,
    listUserMemories,
    getUserMemoryById,
    deleteMemoryById,
    clearAllMemories,
    purgeUserAccountMemories,
    getActiveCandidatesForRetrieval,
    markMemoriesAccessed,
    upsertExtractedMemories,
    invalidateUserCache,
    clearCache,
  };
}

module.exports = {
  createPersistentMemoryStore,
  ALLOWED_PREFERENCE_KEYS,
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_MAX_CACHED_USERS,
  DEFAULT_TOMBSTONE_TTL_MS,
};
