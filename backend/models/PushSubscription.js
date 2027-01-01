const mongoose = require("mongoose");
const { DEVICE_PLATFORMS } = require("./Device");

const pushSubscriptionSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    deviceId: {
      type: String,
      required: true,
      trim: true,
      minlength: 6,
      maxlength: 128,
    },

    platform: {
      type: String,
      required: true,
      enum: DEVICE_PLATFORMS,
      lowercase: true,
      trim: true,
      default: "web",
    },

    endpoint: {
      type: String,
      required: true,
      trim: true,
      maxlength: 2048,
      unique: true,
    },

    keys: {
      p256dh: {
        type: String,
        required: true,
        trim: true,
        maxlength: 256,
      },
      auth: {
        type: String,
        required: true,
        trim: true,
        maxlength: 128,
      },
    },

    expiresAt: {
      type: Date,
      default: null,
    },

    userAgent: {
      type: String,
      trim: true,
      maxlength: 200,
      default: "",
    },

    active: {
      type: Boolean,
      default: true,
    },

    lastSuccessAt: {
      type: Date,
      default: null,
    },

    lastFailureCode: {
      type: Number,
      default: null,
    },

    failureCount: {
      type: Number,
      min: 0,
      default: 0,
    },

    authFailureCount: {
      type: Number,
      min: 0,
      default: 0,
    },

    authFailureVersion: {
      type: Number,
      min: 0,
      default: 0,
    },
  },
  {
    timestamps: true,
  }
);

pushSubscriptionSchema.index({ userId: 1, active: 1 });
pushSubscriptionSchema.index({ userId: 1, deviceId: 1 });

module.exports = mongoose.model("PushSubscription", pushSubscriptionSchema);
