const mongoose = require("mongoose");

const DEFAULT_STUN_URLS = [
  "stun:stun.l.google.com:19302",
  "stun:stun1.l.google.com:19302",
];
const MAX_SDP_LENGTH = 65536;
const MIN_SDP_LENGTH = 16;
const MAX_ICE_CANDIDATE_LENGTH = 4096;
const MAX_ICE_PAYLOAD_BYTES = 8192;
const MAX_SDP_EPOCH = 1000;
const MAX_SDP_MEDIA_SECTIONS = 8;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_REGEX = /[\u0000-\u001F\u007F]/;

function isValidIceCredentialToken(val) {
  return Boolean(
    val &&
      val.length <= 256 &&
      !CONTROL_CHARS_REGEX.test(val) &&
      !/\s/.test(val)
  );
}

function extractAllIceCredentials(sdpText) {
  if (typeof sdpText !== "string") return null;
  let sessionUfrag = null;
  let sessionPwd = null;
  let inMediaSection = false;
  const sections = [];
  let currentSection = null;

  for (const rawLine of sdpText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("m=")) {
      inMediaSection = true;
      if (sections.length >= MAX_SDP_MEDIA_SECTIONS) return null;
      currentSection = { ufrag: null, pwd: null };
      sections.push(currentSection);
      continue;
    }
    if (line.startsWith("a=ice-ufrag:")) {
      const val = line.slice("a=ice-ufrag:".length).trim();
      if (!isValidIceCredentialToken(val)) return null;
      if (inMediaSection && currentSection) {
        if (currentSection.ufrag !== null) return null;
        currentSection.ufrag = val;
      } else {
        if (sessionUfrag !== null) return null;
        sessionUfrag = val;
      }
    } else if (line.startsWith("a=ice-pwd:")) {
      const val = line.slice("a=ice-pwd:".length).trim();
      if (!isValidIceCredentialToken(val)) return null;
      if (inMediaSection && currentSection) {
        if (currentSection.pwd !== null) return null;
        currentSection.pwd = val;
      } else {
        if (sessionPwd !== null) return null;
        sessionPwd = val;
      }
    }
  }

  if (sections.length === 0) {
    if (!sessionUfrag || !sessionPwd) return null;
    return { ufrag: sessionUfrag, pwd: sessionPwd, ufrags: [sessionUfrag], pwds: [sessionPwd] };
  }

  const resolvedUfrags = [];
  const resolvedPwds = [];
  for (const sec of sections) {
    const u = sec.ufrag || sessionUfrag;
    const p = sec.pwd || sessionPwd;
    if (!u || !p) return null;
    resolvedUfrags.push(u);
    resolvedPwds.push(p);
  }
  return {
    ufrag: resolvedUfrags[0],
    pwd: resolvedPwds[0],
    ufrags: Array.from(new Set(resolvedUfrags)),
    pwds: Array.from(new Set(resolvedPwds)),
  };
}

function extractIceCredentials(sdpText) {
  const all = extractAllIceCredentials(sdpText);
  return all ? { ufrag: all.ufrag, pwd: all.pwd } : null;
}

function parseUrlList(rawValue) {
  if (typeof rawValue !== "string" || !rawValue.trim()) {
    return [];
  }
  return rawValue
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function getIceServerConfig(env = process.env) {
  const configuredStun = parseUrlList(env.RTC_STUN_URLS);
  const stunUrls = configuredStun.length > 0 ? configuredStun : DEFAULT_STUN_URLS;

  for (const url of stunUrls) {
    if (!/^stuns?:[^\s]+$/i.test(url)) {
      return {
        valid: false,
        error: "Invalid STUN server configuration.",
      };
    }
  }

  const turnUrls = parseUrlList(env.RTC_TURN_URLS);
  const turnUsername =
    typeof env.RTC_TURN_USERNAME === "string" ? env.RTC_TURN_USERNAME.trim() : "";
  const turnCredential =
    typeof env.RTC_TURN_CREDENTIAL === "string" ? env.RTC_TURN_CREDENTIAL.trim() : "";

  if (turnUrls.length === 0) {
    return {
      valid: true,
      config: {
        mode: "stun-only",
        iceTransportPolicy: "all",
        iceServers: stunUrls.map((url) => ({ urls: url })),
      },
    };
  }

  for (const url of turnUrls) {
    if (!/^turns?:[^\s]+$/i.test(url)) {
      return {
        valid: false,
        error: "Invalid TURN server configuration.",
      };
    }
  }

  if (!turnUsername || !turnCredential) {
    return {
      valid: false,
      error: "Incomplete TURN server credentials configuration.",
    };
  }

  return {
    valid: true,
    config: {
      mode: "stun-turn",
      iceTransportPolicy: "all",
      iceServers: [
        ...stunUrls.map((url) => ({ urls: url })),
        {
          urls: turnUrls.length === 1 ? turnUrls[0] : turnUrls,
          username: turnUsername,
          credential: turnCredential,
        },
      ],
    },
  };
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function validateObjectId(rawId) {
  return typeof rawId === "string" && mongoose.Types.ObjectId.isValid(rawId.trim())
    ? rawId.trim().toLowerCase()
    : null;
}

function validateSdpSignalPayload(payload, expectedType) {
  if (!isPlainObject(payload) || Object.keys(payload).length > 8) {
    return {
      valid: false,
      code: "INVALID_SIGNAL_PAYLOAD",
      error: "Malformed SDP signaling payload.",
    };
  }

  const callId = validateObjectId(payload.callId);
  if (!callId) {
    return {
      valid: false,
      code: "CALL_NOT_FOUND",
      error: "A valid callId is required for signaling.",
    };
  }

  const desc = payload.description;
  if (!isPlainObject(desc) || Object.keys(desc).length > 4) {
    return {
      valid: false,
      code: "INVALID_SDP",
      error: "A valid SDP description object is required.",
    };
  }

  if (typeof desc.type !== "string" || desc.type !== expectedType) {
    return {
      valid: false,
      code: "INVALID_SDP",
      error: `Expected SDP description type '${expectedType}'.`,
    };
  }

  if (typeof desc.sdp !== "string") {
    return {
      valid: false,
      code: "INVALID_SDP",
      error: "SDP text is required.",
    };
  }

  const sdpText = desc.sdp;
  if (
    sdpText.trim().length < MIN_SDP_LENGTH ||
    sdpText.length > MAX_SDP_LENGTH ||
    sdpText.includes("\u0000") ||
    !/^v=0/m.test(sdpText)
  ) {
    return {
      valid: false,
      code: "INVALID_SDP",
      error: "Invalid or oversized SDP description.",
    };
  }

  let validatedIceRestart;
  if (payload.iceRestart !== undefined) {
    if (typeof payload.iceRestart !== "boolean") {
      return {
        valid: false,
        code: "INVALID_SIGNAL_PAYLOAD",
        error: "Malformed iceRestart flag.",
      };
    }
    if (payload.iceRestart === true && expectedType !== "offer") {
      return {
        valid: false,
        code: "INVALID_SIGNAL_PAYLOAD",
        error: "ICE restart flag is only valid on SDP offers.",
      };
    }
    if (payload.iceRestart === true && !extractIceCredentials(sdpText)) {
      return {
        valid: false,
        code: "INVALID_SDP",
        error: "ICE restart offer requires valid ICE credentials.",
      };
    }
    validatedIceRestart = payload.iceRestart;
  }

  let validatedSdpEpoch;
  if (payload.sdpEpoch !== undefined) {
    if (
      typeof payload.sdpEpoch !== "number" ||
      !Number.isSafeInteger(payload.sdpEpoch) ||
      payload.sdpEpoch < 0 ||
      payload.sdpEpoch > MAX_SDP_EPOCH
    ) {
      return {
        valid: false,
        code: "INVALID_SIGNAL_PAYLOAD",
        error: "Invalid sdpEpoch value.",
      };
    }
    validatedSdpEpoch = payload.sdpEpoch;
  }

  return {
    valid: true,
    value: {
      callId,
      description: {
        type: expectedType,
        sdp: sdpText,
      },
      ...(validatedIceRestart !== undefined ? { iceRestart: validatedIceRestart } : {}),
      ...(validatedSdpEpoch !== undefined ? { sdpEpoch: validatedSdpEpoch } : {}),
    },
  };
}

function validateIceCandidatePayload(payload) {
  if (!isPlainObject(payload) || Object.keys(payload).length > 8) {
    return {
      valid: false,
      code: "INVALID_SIGNAL_PAYLOAD",
      error: "Malformed ICE candidate payload.",
    };
  }

  const callId = validateObjectId(payload.callId);
  if (!callId) {
    return {
      valid: false,
      code: "CALL_NOT_FOUND",
      error: "A valid callId is required for ICE signaling.",
    };
  }

  const rawCandidate = payload.candidate;
  if (!isPlainObject(rawCandidate) || Object.keys(rawCandidate).length > 8) {
    return {
      valid: false,
      code: "INVALID_ICE_CANDIDATE",
      error: "A valid ICE candidate object is required.",
    };
  }

  let serializedLen = 0;
  try {
    serializedLen = JSON.stringify(rawCandidate).length;
  } catch {
    return {
      valid: false,
      code: "INVALID_ICE_CANDIDATE",
      error: "ICE candidate could not be serialized.",
    };
  }

  if (serializedLen > MAX_ICE_PAYLOAD_BYTES) {
    return {
      valid: false,
      code: "INVALID_ICE_CANDIDATE",
      error: "ICE candidate payload exceeds allowed size.",
    };
  }

  if (
    typeof rawCandidate.candidate !== "string" ||
    rawCandidate.candidate.length > MAX_ICE_CANDIDATE_LENGTH ||
    CONTROL_CHARS_REGEX.test(rawCandidate.candidate)
  ) {
    return {
      valid: false,
      code: "INVALID_ICE_CANDIDATE",
      error: "Invalid or oversized ICE candidate string.",
    };
  }

  const sanitizedCandidate = {
    candidate: rawCandidate.candidate,
  };

  if (rawCandidate.sdpMid !== undefined && rawCandidate.sdpMid !== null) {
    if (
      typeof rawCandidate.sdpMid !== "string" ||
      rawCandidate.sdpMid.length > 128 ||
      CONTROL_CHARS_REGEX.test(rawCandidate.sdpMid)
    ) {
      return {
        valid: false,
        code: "INVALID_ICE_CANDIDATE",
        error: "Invalid sdpMid field in ICE candidate.",
      };
    }
    sanitizedCandidate.sdpMid = rawCandidate.sdpMid;
  } else if (rawCandidate.sdpMid === null) {
    sanitizedCandidate.sdpMid = null;
  }

  if (rawCandidate.sdpMLineIndex !== undefined && rawCandidate.sdpMLineIndex !== null) {
    if (
      typeof rawCandidate.sdpMLineIndex !== "number" ||
      !Number.isInteger(rawCandidate.sdpMLineIndex) ||
      rawCandidate.sdpMLineIndex < 0 ||
      rawCandidate.sdpMLineIndex > 64
    ) {
      return {
        valid: false,
        code: "INVALID_ICE_CANDIDATE",
        error: "Invalid sdpMLineIndex field in ICE candidate.",
      };
    }
    sanitizedCandidate.sdpMLineIndex = rawCandidate.sdpMLineIndex;
  } else if (rawCandidate.sdpMLineIndex === null) {
    sanitizedCandidate.sdpMLineIndex = null;
  }

  if (rawCandidate.usernameFragment !== undefined && rawCandidate.usernameFragment !== null) {
    if (
      typeof rawCandidate.usernameFragment !== "string" ||
      rawCandidate.usernameFragment.length > 256 ||
      CONTROL_CHARS_REGEX.test(rawCandidate.usernameFragment)
    ) {
      return {
        valid: false,
        code: "INVALID_ICE_CANDIDATE",
        error: "Invalid usernameFragment field in ICE candidate.",
      };
    }
    sanitizedCandidate.usernameFragment = rawCandidate.usernameFragment;
  }

  let validatedSdpEpoch;
  if (payload.sdpEpoch !== undefined) {
    if (
      typeof payload.sdpEpoch !== "number" ||
      !Number.isSafeInteger(payload.sdpEpoch) ||
      payload.sdpEpoch < 0 ||
      payload.sdpEpoch > MAX_SDP_EPOCH
    ) {
      return {
        valid: false,
        code: "INVALID_SIGNAL_PAYLOAD",
        error: "Invalid sdpEpoch value.",
      };
    }
    validatedSdpEpoch = payload.sdpEpoch;
  }

  return {
    valid: true,
    value: {
      callId,
      candidate: sanitizedCandidate,
      ...(validatedSdpEpoch !== undefined ? { sdpEpoch: validatedSdpEpoch } : {}),
    },
  };
}

module.exports = {
  DEFAULT_STUN_URLS,
  MAX_SDP_LENGTH,
  MIN_SDP_LENGTH,
  MAX_ICE_CANDIDATE_LENGTH,
  MAX_ICE_PAYLOAD_BYTES,
  MAX_SDP_EPOCH,
  extractIceCredentials,
  extractAllIceCredentials,
  getIceServerConfig,
  validateSdpSignalPayload,
  validateIceCandidatePayload,
};
