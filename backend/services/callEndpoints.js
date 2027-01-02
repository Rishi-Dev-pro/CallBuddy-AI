const { randomUUID } = require("node:crypto");
const { extractAllIceCredentials } = require("./webrtcSignaling");

const MAX_ICE_RESTARTS_PER_CALL = 3;
const ICE_RESTART_COOLDOWN_MS = 2000;
const MAX_TRACKED_UFRAGS = 128;

function initIceRestartState() {
  return {
    sdpEpoch: 0,
    lastAnsweredEpoch: 0,
    epoch0Answered: false,
    pendingOfferFromUserId: null,
    iceRestartCount: 0,
    iceRestartCountByUser: {},
    lastIceRestartAt: 0,
    lastIceRestartAtByUser: {},
    lastOfferUfragByUser: {},
    seenUfragsByUser: {},
    activeUfragsByUser: {},
  };
}

function recordSeenUfrags(meta, uid, ufrags) {
  if (!Array.isArray(ufrags) || ufrags.length === 0) return;
  meta.seenUfragsByUser = meta.seenUfragsByUser || {};
  const existing = Array.isArray(meta.seenUfragsByUser[uid]) ? meta.seenUfragsByUser[uid] : [];
  for (const u of ufrags) {
    if (!existing.includes(u) && existing.length < MAX_TRACKED_UFRAGS) {
      existing.push(u);
    }
  }
  meta.seenUfragsByUser[uid] = existing;
}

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
  if (!meta?.endpoints || !(meta.leaseUntil > now)) return false;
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

function canConfirmMediaConnected(meta) {
  return !meta || (meta.lastAnsweredEpoch || 0) >= (meta.sdpEpoch || 0);
}

function prepareSdpSignalEpoch({
  meta,
  senderUserId,
  expectedType,
  sdpText,
  iceRestart,
  sdpEpoch,
  isAiCall = false,
  hasActiveLease = true,
  now = Date.now(),
}) {
  if (isAiCall) {
    if (iceRestart !== undefined || sdpEpoch !== undefined) {
      return {
        ok: false,
        code: "INVALID_CALL_STATE",
        error: "ICE restart signaling is not supported for AI calls.",
      };
    }
    return {
      ok: true,
      isRestart: false,
      nextEpoch: 0,
      ufrag: null,
      ufrags: [],
    };
  }

  const uid = String(senderUserId || "");
  const currentEpoch = meta?.sdpEpoch || 0;

  if (expectedType === "offer") {
    if (iceRestart === true) {
      if (!meta?.endpoints || !hasActiveLease || !(meta.leaseUntil > now)) {
        return {
          ok: false,
          code: "INVALID_CALL_STATE",
          error: "ICE restart requires an active accepted call endpoint lease.",
        };
      }
      if (typeof sdpEpoch !== "number" || sdpEpoch !== currentEpoch) {
        return {
          ok: false,
          code: "STALE_NEGOTIATION",
          error: "Stale or mismatched negotiation epoch.",
          currentSdpEpoch: currentEpoch,
        };
      }
      const userRestartCount = meta.iceRestartCountByUser?.[uid] ?? 0;
      if (userRestartCount >= MAX_ICE_RESTARTS_PER_CALL) {
        return {
          ok: false,
          code: "ICE_RESTART_LIMIT_EXCEEDED",
          error: "Maximum ICE restart attempts reached for this call.",
        };
      }
      const lastUserRestartAt = meta.lastIceRestartAtByUser?.[uid] ?? 0;
      if (lastUserRestartAt > 0 && now - lastUserRestartAt < ICE_RESTART_COOLDOWN_MS) {
        return {
          ok: false,
          code: "RATE_LIMITED",
          error: "Please wait before starting another ICE restart.",
        };
      }
      const creds = extractAllIceCredentials(sdpText);
      if (!creds) {
        return {
          ok: false,
          code: "INVALID_SDP",
          error: "ICE restart offer requires valid ICE credentials.",
        };
      }
      const seenList = Array.isArray(meta.seenUfragsByUser?.[uid]) ? meta.seenUfragsByUser[uid] : [];
      if (seenList.length + creds.ufrags.length > MAX_TRACKED_UFRAGS) {
        return {
          ok: false,
          code: "INVALID_SDP",
          error: "ICE restart offer exceeds tracked credential bound.",
        };
      }
      if (creds.ufrags.some((u) => seenList.includes(u)) ||
          (meta.lastOfferUfragByUser?.[uid] && creds.ufrags.includes(meta.lastOfferUfragByUser[uid]))) {
        return {
          ok: false,
          code: "INVALID_SDP",
          error: "ICE restart offer must generate new ICE credentials.",
        };
      }
      return { ok: true, isRestart: true, nextEpoch: currentEpoch + 1, ufrag: creds.ufrag, ufrags: creds.ufrags };
    }

    if (currentEpoch > 0 || (sdpEpoch !== undefined && sdpEpoch !== 0)) {
      return {
        ok: false,
        code: "STALE_NEGOTIATION",
        error: "Stale or mismatched negotiation epoch.",
        currentSdpEpoch: currentEpoch,
      };
    }
    if (meta?.endpoints && meta.epoch0Answered) {
      return {
        ok: false,
        code: "STALE_NEGOTIATION",
        error: "Initial offer already negotiated; use ICE restart.",
        currentSdpEpoch: currentEpoch,
      };
    }
    const creds = extractAllIceCredentials(sdpText);
    return {
      ok: true,
      isRestart: false,
      nextEpoch: 0,
      ufrag: creds?.ufrag || null,
      ufrags: creds?.ufrags || [],
    };
  }

  // expectedType === "answer"
  if (currentEpoch > 0) {
    if (typeof sdpEpoch !== "number" || sdpEpoch !== currentEpoch) {
      return {
        ok: false,
        code: "STALE_NEGOTIATION",
        error: "Answer does not match active negotiation epoch.",
        currentSdpEpoch: currentEpoch,
      };
    }
    if (!meta.pendingOfferFromUserId || String(meta.pendingOfferFromUserId) === uid) {
      return {
        ok: false,
        code: "STALE_NEGOTIATION",
        error: "No pending offer from peer for this epoch.",
        currentSdpEpoch: currentEpoch,
      };
    }
    if ((meta.lastAnsweredEpoch || 0) >= currentEpoch) {
      return {
        ok: false,
        code: "STALE_NEGOTIATION",
        error: "Offer for this epoch has already been answered.",
        currentSdpEpoch: currentEpoch,
      };
    }
    const creds = extractAllIceCredentials(sdpText);
    if (!creds) {
      return {
        ok: false,
        code: "INVALID_SDP",
        error: "ICE restart answer requires valid ICE credentials.",
      };
    }
    const seenList = Array.isArray(meta.seenUfragsByUser?.[uid]) ? meta.seenUfragsByUser[uid] : [];
    if (seenList.length + creds.ufrags.length > MAX_TRACKED_UFRAGS) {
      return {
        ok: false,
        code: "INVALID_SDP",
        error: "ICE restart answer exceeds tracked credential bound.",
      };
    }
    if (creds.ufrags.some((u) => seenList.includes(u))) {
      return {
        ok: false,
        code: "INVALID_SDP",
        error: "ICE restart answer must generate new ICE credentials.",
      };
    }
    return { ok: true, isRestart: false, nextEpoch: currentEpoch, ufrag: creds.ufrag, ufrags: creds.ufrags };
  }

  if (sdpEpoch !== undefined && sdpEpoch !== 0) {
    return {
      ok: false,
      code: "STALE_NEGOTIATION",
      error: "Stale or mismatched negotiation epoch.",
    };
  }
  if (meta?.endpoints) {
    if (!meta.pendingOfferFromUserId || String(meta.pendingOfferFromUserId) === uid || meta.epoch0Answered) {
      return {
        ok: false,
        code: "STALE_NEGOTIATION",
        error: "No pending initial offer to answer.",
      };
    }
  } else if (meta?.pendingOfferFromUserId && String(meta.pendingOfferFromUserId) === uid) {
    return {
      ok: false,
      code: "STALE_NEGOTIATION",
      error: "Cannot answer own offer.",
    };
  }
  const creds = extractAllIceCredentials(sdpText);
  return {
    ok: true,
    isRestart: false,
    nextEpoch: 0,
    ufrag: creds?.ufrag || null,
    ufrags: creds?.ufrags || [],
  };
}

function commitSdpSignalState({
  meta,
  senderUserId,
  expectedType,
  sdpText,
  isRestart,
  nextEpoch,
  now = Date.now(),
}) {
  if (!meta) return;
  const uid = String(senderUserId || "");
  const creds = extractAllIceCredentials(sdpText);
  const ufrags = creds?.ufrags || [];

  if (expectedType === "offer") {
    if (isRestart) {
      meta.sdpEpoch = nextEpoch;
      meta.iceRestartCount = (meta.iceRestartCount || 0) + 1;
      meta.iceRestartCountByUser = meta.iceRestartCountByUser || {};
      meta.iceRestartCountByUser[uid] = (meta.iceRestartCountByUser[uid] || 0) + 1;
      meta.lastIceRestartAt = now;
      meta.lastIceRestartAtByUser = meta.lastIceRestartAtByUser || {};
      meta.lastIceRestartAtByUser[uid] = now;
      meta.activeUfragsByUser = {};
      meta.activeUfragByUser = {};
    }
    meta.pendingOfferFromUserId = uid;
    if (creds?.ufrag) {
      meta.lastOfferUfragByUser = meta.lastOfferUfragByUser || {};
      meta.lastOfferUfragByUser[uid] = creds.ufrag;
      meta.activeUfragsByUser = meta.activeUfragsByUser || {};
      meta.activeUfragsByUser[uid] = ufrags;
      meta.activeUfragByUser = meta.activeUfragByUser || {};
      meta.activeUfragByUser[uid] = creds.ufrag;
      recordSeenUfrags(meta, uid, ufrags);
    }
    return;
  }

  if (expectedType === "answer") {
    if ((meta.sdpEpoch || 0) > 0) {
      meta.lastAnsweredEpoch = meta.sdpEpoch;
      meta.pendingOfferFromUserId = null;
    } else {
      meta.epoch0Answered = true;
      meta.pendingOfferFromUserId = null;
    }
    if (creds?.ufrag) {
      meta.activeUfragsByUser = meta.activeUfragsByUser || {};
      meta.activeUfragsByUser[uid] = ufrags;
      meta.activeUfragByUser = meta.activeUfragByUser || {};
      meta.activeUfragByUser[uid] = creds.ufrag;
      recordSeenUfrags(meta, uid, ufrags);
    }
  }
}

function validateIceCandidateFence({ meta, senderUserId, candidate, sdpEpoch, isAiCall = false }) {
  if (isAiCall && sdpEpoch !== undefined) {
    return {
      ok: false,
      code: "INVALID_CALL_STATE",
      error: "Negotiation epoch is not valid for AI calls.",
    };
  }
  if (!meta) {
    if (sdpEpoch !== undefined && sdpEpoch !== 0) {
      return {
        ok: false,
        code: "STALE_NEGOTIATION",
        error: "ICE candidate epoch mismatch.",
      };
    }
    return { ok: true, effectiveEpoch: sdpEpoch };
  }

  const currentEpoch = meta.sdpEpoch || 0;
  if (currentEpoch > 0) {
    if (typeof sdpEpoch !== "number" || sdpEpoch !== currentEpoch) {
      return {
        ok: false,
        code: "STALE_NEGOTIATION",
        error: "ICE candidate belongs to a stale negotiation epoch.",
      };
    }
    const uid = String(senderUserId || "");
    const activeList = Array.isArray(meta.activeUfragsByUser?.[uid])
      ? meta.activeUfragsByUser[uid]
      : meta.activeUfragByUser?.[uid]
        ? [meta.activeUfragByUser[uid]]
        : [];
    if (activeList.length === 0) {
      return {
        ok: false,
        code: "STALE_NEGOTIATION",
        error: "No active ICE credentials committed for sender in this epoch.",
      };
    }

    const isEndOfCandidates = candidate?.candidate === "";
    const frag = typeof candidate?.usernameFragment === "string" ? candidate.usernameFragment : null;
    if (!isEndOfCandidates) {
      if (!frag || !activeList.includes(frag)) {
        return {
          ok: false,
          code: "STALE_NEGOTIATION",
          error: "ICE candidate ufrag does not match active restart epoch.",
        };
      }
    } else {
      const hasMediaId =
        (typeof candidate?.sdpMid === "string" && candidate.sdpMid.length > 0) ||
        (Number.isInteger(candidate?.sdpMLineIndex) &&
          candidate.sdpMLineIndex >= 0 &&
          candidate.sdpMLineIndex <= 64);
      if (!frag && !hasMediaId) {
        return {
          ok: false,
          code: "STALE_NEGOTIATION",
          error: "End-of-candidates requires valid ufrag or media line binding.",
        };
      }
      if (frag && !activeList.includes(frag)) {
        return {
          ok: false,
          code: "STALE_NEGOTIATION",
          error: "End-of-candidates ufrag mismatch.",
        };
      }
    }
    return { ok: true, effectiveEpoch: currentEpoch };
  }

  if (sdpEpoch !== undefined && sdpEpoch !== 0) {
    return {
      ok: false,
      code: "STALE_NEGOTIATION",
      error: "ICE candidate epoch mismatch.",
    };
  }
  return { ok: true, effectiveEpoch: 0 };
}

module.exports = {
  MAX_ICE_RESTARTS_PER_CALL,
  ICE_RESTART_COOLDOWN_MS,
  initIceRestartState,
  bindEndpoints,
  reconnectEndpoint,
  ownsEndpoint,
  endpointsLive,
  canConfirmMediaConnected,
  prepareSdpSignalEpoch,
  commitSdpSignalState,
  validateIceCandidateFence,
};
