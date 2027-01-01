const { randomUUID } = require("node:crypto");

function endpoint(userId, deviceId, socket, key) {
  return { userId: String(userId), deviceId: deviceId || "", socket, socketId: socket?.id, key, recovering: false };
}

function bindEndpoints(session, caller, winner) {
  return {
    caller: endpoint(session.callerId, session.callerDeviceId, caller?.socket, caller?.recoveryKey),
    callee: endpoint(session.calleeId, session.calleeDeviceId, winner, randomUUID()),
  };
}

function matches(owner, socket) {
  return Boolean(socket && !socket.disconnected && socket.id &&
    String(socket.data.userId) === owner.userId && (socket.data.deviceId || "") === owner.deviceId);
}

function ownsEndpoint(meta, socket, now = Date.now()) {
  if (!meta?.endpoints || meta.leaseUntil <= now) return false;
  return Object.values(meta.endpoints).some(owner => owner.socket === socket && matches(owner, socket));
}

function endpointsLive(meta, now) {
  return Boolean(meta?.mediaEstablished && meta.endpoints && meta.leaseUntil > now &&
    Object.values(meta.endpoints).every(owner => !owner.recovering && matches(owner, owner.socket)));
}

// Single-process compare-and-swap. A rotated key is returned only to the winning socket.
function reconnectEndpoint(meta, socket, key, connected, now = Date.now()) {
  if (!meta?.endpoints || !(meta.leaseUntil > now) || !key) return null;
  const owner = Object.values(meta.endpoints).find(e => e.key === key && matches(e, socket));
  if (!owner || (owner.socket && !owner.socket.disconnected && owner.socket !== socket)) return null;
  if (owner.socket !== socket) {
    owner.socket = socket;
    owner.socketId = socket.id;
    owner.key = randomUUID();
    owner.recovering = true;
  }
  return { recoveryKey: owner.key, mediaRequired: owner.recovering && connected };
}

module.exports = { bindEndpoints, reconnectEndpoint, ownsEndpoint, endpointsLive };
