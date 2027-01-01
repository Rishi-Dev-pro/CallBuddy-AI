const mongoose = require("mongoose");

const DEVICE_PLATFORMS = [
  "web",
  "windows",
  "android",
  "ios",
  "macos",
  "linux",
  "unknown",
  "test",
];
const DEVICE_ID_REGEX = /^[a-zA-Z0-9._:-]{6,128}$/;

const deviceSchema = new mongoose.Schema(
  {
    deviceId: {
      type: String,
      required: true,
      trim: true,
      minlength: 6,
      maxlength: 128,
      match: DEVICE_ID_REGEX,
      unique: true,
    },

    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    platform: {
      type: String,
      required: true,
      enum: DEVICE_PLATFORMS,
      lowercase: true,
      trim: true,
    },

    deviceName: {
      type: String,
      trim: true,
      maxlength: 64,
      default: "",
    },

    isActive: {
      type: Boolean,
      default: true,
    },

    lastSeenAt: {
      type: Date,
      default: Date.now,
    },

    metadata: {
      userAgent: {
        type: String,
        trim: true,
        maxlength: 200,
        default: "",
      },
      appVersion: {
        type: String,
        trim: true,
        maxlength: 32,
        default: "",
      },
    },
  },
  {
    timestamps: true,
  }
);

deviceSchema.index({ userId: 1, isActive: 1 });

module.exports = mongoose.model("Device", deviceSchema);
module.exports.DEVICE_PLATFORMS = DEVICE_PLATFORMS;
module.exports.DEVICE_ID_REGEX = DEVICE_ID_REGEX;
