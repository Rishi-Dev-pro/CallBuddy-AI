const Device = require("../models/Device");
const { DEVICE_PLATFORMS, DEVICE_ID_REGEX } = Device;
const { isDuplicateKeyError } = require("./identity");

const PLATFORM_SET = new Set(DEVICE_PLATFORMS);
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_REGEX = /[\u0000-\u001F\u007F]/;

function isValidDeviceId(rawDeviceId) {
  if (typeof rawDeviceId !== "string") return false;
  const trimmed = rawDeviceId.trim();
  if (!trimmed || trimmed.toLowerCase().startsWith("web_default:")) {
    return false;
  }
  return DEVICE_ID_REGEX.test(trimmed);
}

function validateDeviceRegistration(body = {}, userAgent = "") {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { valid: false, error: "Invalid device registration payload." };
  }

  const rawDeviceId = body.deviceId;
  if (typeof rawDeviceId !== "string" || !rawDeviceId.trim()) {
    return { valid: false, error: "Device identifier is required." };
  }
  const deviceId = rawDeviceId.trim();
  if (!isValidDeviceId(deviceId)) {
    return {
      valid: false,
      error:
        "Device identifier must be 6-128 characters using letters, numbers, dots, underscores, colons, or hyphens.",
    };
  }

  const rawPlatform = body.platform;
  if (typeof rawPlatform !== "string" || !rawPlatform.trim()) {
    return { valid: false, error: "Device platform is required." };
  }
  const platform = rawPlatform.trim().toLowerCase();
  if (!PLATFORM_SET.has(platform)) {
    return {
      valid: false,
      error: `Unsupported platform. Allowed values: ${DEVICE_PLATFORMS.join(", ")}.`,
    };
  }

  let deviceName = "";
  if (body.deviceName !== undefined && body.deviceName !== null) {
    if (typeof body.deviceName !== "string") {
      return { valid: false, error: "Device name must be a string." };
    }
    if (CONTROL_CHARS_REGEX.test(body.deviceName)) {
      return { valid: false, error: "Device name contains invalid characters." };
    }
    deviceName = body.deviceName.trim();
    if (deviceName.length > 64) {
      return { valid: false, error: "Device name must be 64 characters or fewer." };
    }
  }

  let appVersion = "";
  if (body.appVersion !== undefined && body.appVersion !== null) {
    if (typeof body.appVersion !== "string") {
      return { valid: false, error: "App version must be a string." };
    }
    if (CONTROL_CHARS_REGEX.test(body.appVersion)) {
      return { valid: false, error: "App version contains invalid characters." };
    }
    appVersion = body.appVersion.trim().slice(0, 32);
  }

  const safeUserAgent =
    typeof userAgent === "string"
      ? userAgent.replace(/[\r\n]+/g, " ").trim().slice(0, 200)
      : "";

  return {
    valid: true,
    value: {
      deviceId,
      platform,
      deviceName,
      metadata: {
        userAgent: safeUserAgent,
        appVersion,
      },
    },
  };
}

function getSafeDevice(device) {
  return {
    id: device._id.toString(),
    deviceId: device.deviceId,
    userId: device.userId.toString(),
    platform: device.platform,
    deviceName: device.deviceName || "",
    isActive: Boolean(device.isActive),
    lastSeenAt: device.lastSeenAt ? new Date(device.lastSeenAt).toISOString() : null,
    registeredAt: device.createdAt ? new Date(device.createdAt).toISOString() : null,
  };
}

function requireActiveDevice(device) {
  if (device.isActive === false) {
    throw Object.assign(new Error("Device registration has been revoked."), {
      statusCode: 409, code: "DEVICE_REVOKED",
    });
  }
}

async function registerUserDevice({ userId, deviceId, platform, deviceName, metadata }) {
  const existing = await Device.findOne({ deviceId });

  if (existing) {
    if (String(existing.userId) !== String(userId)) {
      const conflictError = new Error("This device identifier is registered to another account.");
      conflictError.statusCode = 409;
      conflictError.code = "DEVICE_OWNERSHIP_CONFLICT";
      throw conflictError;
    }

    existing.platform = platform;
    if (deviceName) {
      existing.deviceName = deviceName;
    }
    requireActiveDevice(existing);
    existing.lastSeenAt = new Date();
    existing.metadata = {
      userAgent: metadata?.userAgent || existing.metadata?.userAgent || "",
      appVersion: metadata?.appVersion || existing.metadata?.appVersion || "",
    };
    await existing.save();

    return { created: false, device: existing };
  }

  try {
    const createdDevice = await Device.create({
      deviceId,
      userId,
      platform,
      deviceName: deviceName || "",
      isActive: true,
      lastSeenAt: new Date(),
      metadata: {
        userAgent: metadata?.userAgent || "",
        appVersion: metadata?.appVersion || "",
      },
    });
    return { created: true, device: createdDevice };
  } catch (error) {
    if (!isDuplicateKeyError(error, "deviceId")) {
      throw error;
    }

    const raced = await Device.findOne({ deviceId });
    if (raced && String(raced.userId) !== String(userId)) {
      const conflictError = new Error("This device identifier is registered to another account.");
      conflictError.statusCode = 409;
      conflictError.code = "DEVICE_OWNERSHIP_CONFLICT";
      throw conflictError;
    }

    if (raced) {
      raced.platform = platform;
      if (deviceName) {
        raced.deviceName = deviceName;
      }
      requireActiveDevice(raced);
      raced.lastSeenAt = new Date();
      raced.metadata = {
        userAgent: metadata?.userAgent || raced.metadata?.userAgent || "",
        appVersion: metadata?.appVersion || raced.metadata?.appVersion || "",
      };
      await raced.save();
      return { created: false, device: raced };
    }

    throw error;
  }
}

module.exports = {
  DEVICE_PLATFORMS,
  DEVICE_ID_REGEX,
  isValidDeviceId,
  validateDeviceRegistration,
  getSafeDevice,
  registerUserDevice,
};
