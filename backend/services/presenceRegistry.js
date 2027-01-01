/**
 * In-memory multi-device live presence registry.
 *
 * Distinct from persistent Device registrations in MongoDB:
 * - A registered device in MongoDB can be offline.
 * - Live presence exists ONLY while one or more authenticated sockets are connected
 *   or briefly transitioning within a bounded reconnect grace window.
 * - On server restart, this registry starts empty so stale sessions cannot remain online.
 *
 * Supports 5-state presence:
 *   online | away | in_call | reconnecting | offline
 *
 * Encapsulated behind a clean interface so a distributed adapter (e.g. Redis) can
 * replace this store in multi-instance deployments later without changing callers.
 */
const PRESENCE_STATES = Object.freeze({
  ONLINE: "online",
  AWAY: "away",
  IN_CALL: "in_call",
  RECONNECTING: "reconnecting",
  OFFLINE: "offline",
});

function createPresenceRegistry({
  disconnectGraceMs = 0,
  onOfflineGraceExpired = null,
} = {}) {
  const safeDisconnectGraceMs =
    Number.isFinite(Number(disconnectGraceMs)) && Number(disconnectGraceMs) > 0
      ? Math.floor(Number(disconnectGraceMs))
      : 0;

  // userId -> Map<deviceId, Map<socketId, { socketId, userId, deviceId, platform, activity, connectedAt, connectionSeq }>>
  const userDevices = new Map();
  // socketId -> { userId, deviceId, platform, activity, connectionSeq }
  const socketIndex = new Map();
  // userId -> Set<callId>
  const userInCallMap = new Map();
  // userId -> { timer, generation, disconnectedAt }
  const reconnectGraceMap = new Map();
  // userId -> monotonically increasing generation for cancelling stale grace timers
  const userGenerations = new Map();
  let nextSeq = 0;

  function buildDefaultWebDeviceId(userId) {
    return `web_default:${String(userId)}`;
  }

  function bumpUserGeneration(userId) {
    const nextGen = (userGenerations.get(userId) || 0) + 1;
    userGenerations.set(userId, nextGen);
    return nextGen;
  }

  function clearReconnectGrace(userId) {
    const existing = reconnectGraceMap.get(userId);
    if (existing) {
      clearTimeout(existing.timer);
      reconnectGraceMap.delete(userId);
      bumpUserGeneration(userId);
      return true;
    }
    return false;
  }

  function computeUserStatus(userId) {
    const devicesMap = userDevices.get(userId);
    if (!devicesMap || devicesMap.size === 0) {
      return reconnectGraceMap.has(userId)
        ? PRESENCE_STATES.RECONNECTING
        : PRESENCE_STATES.OFFLINE;
    }

    const activeCalls = userInCallMap.get(userId);
    if (activeCalls && activeCalls.size > 0) {
      return PRESENCE_STATES.IN_CALL;
    }

    let hasActiveSocket = false;
    for (const socketsMap of devicesMap.values()) {
      for (const entry of socketsMap.values()) {
        if (entry.activity !== PRESENCE_STATES.AWAY) {
          hasActiveSocket = true;
          break;
        }
      }
      if (hasActiveSocket) break;
    }

    return hasActiveSocket ? PRESENCE_STATES.ONLINE : PRESENCE_STATES.AWAY;
  }

  function removeSocketFromUserMap(userId, deviceId, socketId) {
    const devicesMap = userDevices.get(userId);
    if (!devicesMap) return;

    const socketsMap = devicesMap.get(deviceId);
    if (socketsMap) {
      socketsMap.delete(socketId);
      if (socketsMap.size === 0) {
        devicesMap.delete(deviceId);
      }
    }

    if (devicesMap.size === 0) {
      userDevices.delete(userId);
    }
  }

  function registerConnection({
    userId,
    deviceId,
    platform = "web",
    socketId,
    activity = null,
  }) {
    if (!userId || !socketId) {
      return null;
    }

    const normalizedUserId = String(userId);
    const resolvedDeviceId = deviceId ? String(deviceId) : buildDefaultWebDeviceId(normalizedUserId);
    const resolvedPlatform = String(platform || "web").toLowerCase();
    const explicitActivity =
      activity === PRESENCE_STATES.AWAY || activity === "inactive"
        ? PRESENCE_STATES.AWAY
        : activity === "active"
        ? "active"
        : null;
    const normalizedSocketId = String(socketId);

    const prevStatus = computeUserStatus(normalizedUserId);
    clearReconnectGrace(normalizedUserId);

    let resolvedActivity = explicitActivity || "active";
    const existingSocketEntry = socketIndex.get(normalizedSocketId);
    if (existingSocketEntry) {
      if (
        existingSocketEntry.userId === normalizedUserId &&
        existingSocketEntry.deviceId === resolvedDeviceId
      ) {
        if (explicitActivity && existingSocketEntry.activity !== explicitActivity) {
          existingSocketEntry.activity = explicitActivity;
          const devSock = userDevices
            .get(normalizedUserId)
            ?.get(resolvedDeviceId)
            ?.get(normalizedSocketId);
          if (devSock) {
            devSock.activity = explicitActivity;
          }
        }
        const nextStatus = computeUserStatus(normalizedUserId);
        // Duplicate registration on the exact same (user, device, socket) is idempotent
        return {
          userId: normalizedUserId,
          deviceId: resolvedDeviceId,
          platform: resolvedPlatform,
          activity: existingSocketEntry.activity,
          connectionSeq: existingSocketEntry.connectionSeq,
          status: nextStatus,
          previousStatus: prevStatus,
          transitioned: prevStatus !== nextStatus,
          activeDeviceCount: userDevices.get(normalizedUserId)?.size || 0,
        };
      }

      // Preserve prior socket activity unless a new explicit activity was supplied,
      // without recalculating prevStatus after removal (prevents web_default -> device rebind flicker).
      const priorActivity = existingSocketEntry.activity;
      resolvedActivity = explicitActivity || priorActivity || "active";
      removeSocketFromUserMap(
        existingSocketEntry.userId,
        existingSocketEntry.deviceId,
        normalizedSocketId
      );
      socketIndex.delete(normalizedSocketId);
    }

    const connectionSeq = ++nextSeq;

    let devicesMap = userDevices.get(normalizedUserId);
    if (!devicesMap) {
      devicesMap = new Map();
      userDevices.set(normalizedUserId, devicesMap);
    }

    let socketsMap = devicesMap.get(resolvedDeviceId);
    if (!socketsMap) {
      socketsMap = new Map();
      devicesMap.set(resolvedDeviceId, socketsMap);
    }

    const socketEntry = {
      socketId: normalizedSocketId,
      userId: normalizedUserId,
      deviceId: resolvedDeviceId,
      platform: resolvedPlatform,
      activity: resolvedActivity,
      connectedAt: new Date().toISOString(),
      connectionSeq,
    };

    socketsMap.set(normalizedSocketId, socketEntry);

    socketIndex.set(normalizedSocketId, {
      userId: normalizedUserId,
      deviceId: resolvedDeviceId,
      platform: resolvedPlatform,
      activity: resolvedActivity,
      connectionSeq,
    });

    const nextStatus = computeUserStatus(normalizedUserId);
    return {
      userId: normalizedUserId,
      deviceId: resolvedDeviceId,
      platform: resolvedPlatform,
      activity: resolvedActivity,
      connectionSeq,
      status: nextStatus,
      previousStatus: prevStatus,
      transitioned: prevStatus !== nextStatus,
      activeDeviceCount: devicesMap.size,
    };
  }

  function unregisterConnection(socketId, expectedSeq = null, { bypassGrace = false } = {}) {
    if (!socketId) return null;
    const normalizedSocketId = String(socketId);
    const entry = socketIndex.get(normalizedSocketId);
    if (!entry) return null;

    if (expectedSeq !== null && entry.connectionSeq !== expectedSeq) {
      // Generation mismatch: an older disconnect event cannot drop a newer connection
      return null;
    }

    const prevStatus = computeUserStatus(entry.userId);
    socketIndex.delete(normalizedSocketId);
    removeSocketFromUserMap(entry.userId, entry.deviceId, normalizedSocketId);

    const hasRemainingDevices = userDevices.has(entry.userId);
    if (hasRemainingDevices) {
      const nextStatus = computeUserStatus(entry.userId);
      return {
        userId: entry.userId,
        deviceId: entry.deviceId,
        platform: entry.platform,
        connectionSeq: entry.connectionSeq,
        status: nextStatus,
        previousStatus: prevStatus,
        transitioned: prevStatus !== nextStatus,
        activeDeviceCount: userDevices.get(entry.userId)?.size || 0,
      };
    }

    if (!bypassGrace && safeDisconnectGraceMs > 0) {
      clearReconnectGrace(entry.userId);
      const generation = bumpUserGeneration(entry.userId);
      const timer = setTimeout(() => {
        const current = reconnectGraceMap.get(entry.userId);
        if (!current || current.generation !== generation) return;
        reconnectGraceMap.delete(entry.userId);
        if (userDevices.has(entry.userId)) return;
        userInCallMap.delete(entry.userId);
        userGenerations.delete(entry.userId);
        if (typeof onOfflineGraceExpired === "function") {
          onOfflineGraceExpired({
            userId: entry.userId,
            status: PRESENCE_STATES.OFFLINE,
            previousStatus: PRESENCE_STATES.RECONNECTING,
            transitioned: true,
            activeDeviceCount: 0,
          });
        }
      }, safeDisconnectGraceMs);
      timer.unref?.();

      reconnectGraceMap.set(entry.userId, {
        timer,
        generation,
        disconnectedAt: Date.now(),
      });

      const nextStatus = computeUserStatus(entry.userId);
      return {
        userId: entry.userId,
        deviceId: entry.deviceId,
        platform: entry.platform,
        connectionSeq: entry.connectionSeq,
        status: nextStatus,
        previousStatus: prevStatus,
        transitioned: prevStatus !== nextStatus,
        activeDeviceCount: 0,
      };
    }

    clearReconnectGrace(entry.userId);
    userInCallMap.delete(entry.userId);
    userGenerations.delete(entry.userId);
    return {
      userId: entry.userId,
      deviceId: entry.deviceId,
      platform: entry.platform,
      connectionSeq: entry.connectionSeq,
      status: PRESENCE_STATES.OFFLINE,
      previousStatus: prevStatus,
      transitioned: prevStatus !== PRESENCE_STATES.OFFLINE,
      activeDeviceCount: 0,
    };
  }

  function setSocketActivity(socketId, activityState) {
    if (!socketId) return null;
    const normalizedSocketId = String(socketId);
    const entry = socketIndex.get(normalizedSocketId);
    if (!entry) return null;

    const normalizedActivity =
      activityState === PRESENCE_STATES.AWAY || activityState === "inactive"
        ? PRESENCE_STATES.AWAY
        : "active";

    const prevStatus = computeUserStatus(entry.userId);
    entry.activity = normalizedActivity;

    const socketMap = userDevices.get(entry.userId)?.get(entry.deviceId);
    const deviceSocket = socketMap?.get(normalizedSocketId);
    if (deviceSocket) {
      deviceSocket.activity = normalizedActivity;
    }

    const nextStatus = computeUserStatus(entry.userId);
    return {
      userId: entry.userId,
      deviceId: entry.deviceId,
      status: nextStatus,
      previousStatus: prevStatus,
      transitioned: prevStatus !== nextStatus,
      activeDeviceCount: userDevices.get(entry.userId)?.size || 0,
    };
  }

  function setUserInCall(userId, callId, inCall) {
    if (!userId || !callId) return null;
    const normalizedUserId = String(userId);
    const normalizedCallId = String(callId);
    const prevStatus = computeUserStatus(normalizedUserId);

    if (inCall) {
      let calls = userInCallMap.get(normalizedUserId);
      if (!calls) {
        calls = new Set();
        userInCallMap.set(normalizedUserId, calls);
      }
      calls.add(normalizedCallId);
    } else {
      const calls = userInCallMap.get(normalizedUserId);
      if (calls) {
        calls.delete(normalizedCallId);
        if (calls.size === 0) {
          userInCallMap.delete(normalizedUserId);
        }
      }
    }

    const nextStatus = computeUserStatus(normalizedUserId);
    return {
      userId: normalizedUserId,
      status: nextStatus,
      previousStatus: prevStatus,
      transitioned: prevStatus !== nextStatus,
      activeDeviceCount: userDevices.get(normalizedUserId)?.size || 0,
    };
  }

  function pruneStaleSockets(isSocketAlive) {
    if (typeof isSocketAlive !== "function") return [];
    const transitions = [];

    for (const [socketId, entry] of Array.from(socketIndex.entries())) {
      if (!isSocketAlive(socketId)) {
        const res = unregisterConnection(socketId, entry.connectionSeq, { bypassGrace: true });
        if (res && res.transitioned) {
          transitions.push(res);
        }
      }
    }

    return transitions;
  }

  function getUserPresence(userId) {
    const normalizedUserId = String(userId || "");
    const devicesMap = userDevices.get(normalizedUserId);
    const status = computeUserStatus(normalizedUserId);

    if (!devicesMap || devicesMap.size === 0) {
      return {
        userId: normalizedUserId,
        status,
        activeDeviceCount: 0,
        activeSocketCount: 0,
        devices: [],
      };
    }

    const devices = [];
    let activeSocketCount = 0;

    for (const [deviceId, socketsMap] of devicesMap.entries()) {
      const firstEntry = socketsMap.values().next().value;
      activeSocketCount += socketsMap.size;
      devices.push({
        deviceId,
        platform: firstEntry?.platform || "web",
        connectionCount: socketsMap.size,
        visibility: Array.from(socketsMap.values()).some((entry) => entry.activity !== PRESENCE_STATES.AWAY)
          ? "foreground" : "background",
      });
    }

    return {
      userId: normalizedUserId,
      status,
      activeDeviceCount: devices.length,
      activeSocketCount,
      devices,
    };
  }

  function getUsersPresence(userIds = []) {
    const out = Object.create(null);
    for (const rawId of Array.isArray(userIds) ? userIds.slice(0, 50) : []) {
      const id = String(rawId || "").trim();
      if (!id) continue;
      out[id] = getUserPresence(id).status;
    }
    return out;
  }

  function isUserConnectedOrReconnecting(userId) {
    const status = getUserPresence(userId).status;
    return (
      status === PRESENCE_STATES.ONLINE ||
      status === PRESENCE_STATES.AWAY ||
      status === PRESENCE_STATES.IN_CALL ||
      status === PRESENCE_STATES.RECONNECTING
    );
  }

  function getOnlineUserCount() {
    return userDevices.size;
  }

  function clear() {
    for (const entry of reconnectGraceMap.values()) {
      clearTimeout(entry.timer);
    }
    reconnectGraceMap.clear();
    userDevices.clear();
    socketIndex.clear();
    userInCallMap.clear();
    userGenerations.clear();
    nextSeq = 0;
  }

  return {
    registerConnection,
    unregisterConnection,
    setSocketActivity,
    setUserInCall,
    pruneStaleSockets,
    getUserPresence,
    getUsersPresence,
    isUserConnectedOrReconnecting,
    getOnlineUserCount,
    clear,
    destroy: clear,
  };
}

module.exports = {
  PRESENCE_STATES,
  createPresenceRegistry,
};
