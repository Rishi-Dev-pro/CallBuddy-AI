const mongoose = require("mongoose");
const {
  AI_CALL_CATEGORIES,
  AI_PERMISSION_MODES,
  isValidIanaTimezone,
} = require("../services/aiCallValidation");

const aiCallPreferencesSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
    },

    aiCallsEnabled: {
      type: Boolean,
      default: false,
    },

    inAppNotificationsEnabled: {
      type: Boolean,
      default: true,
    },

    policyVersion: {
      type: Number,
      min: 1,
      default: 2,
    },

    optInConfirmedAt: {
      type: Date,
      default: null,
    },

    timezone: {
      type: String,
      trim: true,
      maxlength: 64,
      default: "UTC",
      validate: {
        validator: isValidIanaTimezone,
        message: "Invalid IANA timezone identifier.",
      },
    },

    permissionMode: {
      type: String,
      required: true,
      enum: AI_PERMISSION_MODES,
      default: "anyone",
    },

    allowedSenderIds: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      default: [],
    },

    blockedSenderIds: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      default: [],
    },

    allowedCategories: {
      type: [{ type: String, enum: AI_CALL_CATEGORIES }],
      default: () => [...AI_CALL_CATEGORIES],
    },

    maxCallsPerDay: {
      type: Number,
      min: 1,
      max: 20,
      default: 3,
      validate: {
        validator: Number.isInteger,
        message: "maxCallsPerDay must be an integer.",
      },
    },

    recordSummary: {
      type: Boolean,
      default: false,
    },

    recordTranscript: {
      type: Boolean,
      default: false,
    },

    shareTranscriptWithSender: {
      type: Boolean,
      default: false,
    },

    quietHours: {
      enabled: {
        type: Boolean,
        default: false,
      },
      startMinute: {
        type: Number,
        min: 0,
        max: 1439,
        default: 1320, // 22:00
        validate: {
          validator: Number.isInteger,
          message: "startMinute must be an integer.",
        },
      },
      endMinute: {
        type: Number,
        min: 0,
        max: 1439,
        default: 420, // 07:00
        validate: {
          validator: Number.isInteger,
          message: "endMinute must be an integer.",
        },
      },
      timezone: {
        type: String,
        trim: true,
        maxlength: 64,
        default: "UTC",
        validate: {
          validator: isValidIanaTimezone,
          message: "Invalid IANA timezone for quiet hours.",
        },
      },
    },
  },
  {
    timestamps: true,
  }
);

aiCallPreferencesSchema.pre("validate", function validateQuietHoursTz() {
  if (this.timezone && !isValidIanaTimezone(this.timezone)) {
    this.invalidate("timezone", "Invalid IANA timezone identifier.");
  }
  if (this.quietHours?.timezone && !isValidIanaTimezone(this.quietHours.timezone)) {
    this.invalidate("quietHours.timezone", "Invalid IANA timezone for quiet hours.");
  }
});

module.exports = mongoose.model("AiCallPreferences", aiCallPreferencesSchema);
