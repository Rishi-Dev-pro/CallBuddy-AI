const { validateObjectId } = require("../aiCallLocks");
const { DEFAULT_MEMORY_SNAPSHOT_LIMIT } = require("./contracts");
const { sanitizeMemoryItems } = require("./safetyGuard");

/**
 * Phase 2 MemoryManager: scoped read-only bridge over Session.memorySnapshot.
 * Enforces in code that memories are injected ONLY when:
 * 1) caller is an authenticated non-guest user,
 * 2) auth.allowMemoryRead is true, AND
 * 3) sessionDoc belongs to the verified actorUserId AND matches conversationId.
 */
function resolveAuthorizedMemories(
  { auth, conversationId, sessionDoc = null },
  { maxItems = DEFAULT_MEMORY_SNAPSHOT_LIMIT } = {}
) {
  if (!auth || auth.isGuest || auth.isPrivateMode || !auth.allowMemoryRead) {
    return [];
  }

  const verifiedActorId = validateObjectId(auth.actorUserId);
  const verifiedConversationId = validateObjectId(conversationId);
  if (!verifiedActorId || !verifiedConversationId) {
    return [];
  }

  if (sessionDoc) {
    const docId = validateObjectId(sessionDoc._id);
    const ownerId = validateObjectId(sessionDoc.owner);
    if (!docId || !ownerId || docId !== verifiedConversationId || ownerId !== verifiedActorId) {
      return [];
    }
    return sanitizeMemoryItems(sessionDoc.memorySnapshot || [], { maxItems });
  }

  return [];
}

module.exports = {
  resolveAuthorizedMemories,
};
