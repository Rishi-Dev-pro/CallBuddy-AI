/**
 * In-memory multi-device live presence registry.
 *
 * Distinct from persistent Device registrations in MongoDB:
 * - A registered device in MongoDB can be offline.
 * - Live presence exists ONLY while one or more authenticated sockets are connected.
 * - On server restart, this registry starts empty so stale sessions cannot remain online.
 *
 * Encapsulated behind a clean interface so a distributed adapter (e.g. Redis) can
 * replace this store in multi-instance deployments later without changing callers.
 */
function createPresenceRegistry() {
  // userId -> Map<deviceId, Map<socketId, { socketId, userId, deviceId, platform, connectedAt, connectionSeq }>>
  const userDevices = new Map();
  // socketId -> { userId, deviceId, platform, connectionSeq }
  const socketIndex = new Map();
  let nextSeq = 0;

  function buildDefaultWebDeviceId(userId) {
    return `web_default:${String(userId)}`;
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

  function registerConnection({ userId, deviceId, platform = "web", socketId }) {
    if (!userId || !socketId) {
      return null;
    }

    const normalizedUserId = String(userId);
    const resolvedDeviceId = deviceId ? String(deviceId) : buildDefaultWebDeviceId(normalizedUserId);
    const resolvedPlatform = String(platform || "web").toLowerCase();
    const normalizedSocketId = String(socketId);

    const wasOnline = userDevices.has(normalizedUserId);
    const existingSocketEntry = socketIndex.get(normalizedSocketId);
    if (existingSocketEntry) {
      if (
        existingSocketEntry.userId === normalizedUserId &&
        existingSocketEntry.deviceId === resolvedDeviceId
      ) {
        // Duplicate registration on the exact same (user, device, socket) is idempotent
        return {
          userId: normalizedUserId,
          deviceId: resolvedDeviceId,
          platform: resolvedPlatform,
          connectionSeq: existingSocketEntry.connectionSeq,
          status: "online",
          transitioned: false,
          activeDeviceCount: userDevices.get(normalizedUserId)?.size || 0,
        };
      }

      // Switching device identity on an active socket removes prior binding cleanly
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

    socketsMap.set(normalizedSocketId, {
      socketId: normalizedSocketId,
      userId: normalizedUserId,
      deviceId: resolvedDeviceId,
      platform: resolvedPlatform,
      connectedAt: new Date().toISOString(),
      connectionSeq,
    });

    socketIndex.set(normalizedSocketId, {
      userId: normalizedUserId,
      deviceId: resolvedDeviceId,
      platform: resolvedPlatform,
      connectionSeq,
    });

    return {
      userId: normalizedUserId,
      deviceId: resolvedDeviceId,
      platform: resolvedPlatform,
      connectionSeq,
      status: "online",
      transitioned: !wasOnline,
      activeDeviceCount: devicesMap.size,
    };
  }

  function unregisterConnection(socketId, expectedSeq = null) {
    if (!socketId) return null;
    const normalizedSocketId = String(socketId);
    const entry = socketIndex.get(normalizedSocketId);
    if (!entry) return null;

    if (expectedSeq !== null && entry.connectionSeq !== expectedSeq) {
      // Generation mismatch: an older disconnect event cannot drop a newer connection
      return null;
    }

    socketIndex.delete(normalizedSocketId);
    removeSocketFromUserMap(entry.userId, entry.deviceId, normalizedSocketId);

    const isStillOnline = userDevices.has(entry.userId);
    return {
      userId: entry.userId,
      deviceId: entry.deviceId,
      platform: entry.platform,
      connectionSeq: entry.connectionSeq,
      status: isStillOnline ? "online" : "offline",
      transitioned: !isStillOnline,
      activeDeviceCount: userDevices.get(entry.userId)?.size || 0,
    };
  }

  function pruneStaleSockets(isSocketAlive) {
    if (typeof isSocketAlive !== "function") return [];
    const transitions = [];

    for (const [socketId, entry] of Array.from(socketIndex.entries())) {
      if (!isSocketAlive(socketId)) {
        const res = unregisterConnection(socketId, entry.connectionSeq);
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
    if (!devicesMap || devicesMap.size === 0) {
      return {
        userId: normalizedUserId,
        status: "offline",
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
      });
    }

    return {
      userId: normalizedUserId,
      status: "online",
      activeDeviceCount: devices.length,
      activeSocketCount,
      devices,
    };
  }

  function getOnlineUserCount() {
    return userDevices.size;
  }

  function clear() {
    userDevices.clear();
    socketIndex.clear();
    nextSeq = 0;
  }

  return {
    registerConnection,
    unregisterConnection,
    pruneStaleSockets,
    getUserPresence,
    getOnlineUserCount,
    clear,
  };
}

module.exports = {
  createPresenceRegistry,
};
