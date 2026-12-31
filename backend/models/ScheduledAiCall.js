const mongoose = require("mongoose");
const {
  AI_AGENT_DISPLAY_NAME,
  AI_AGENT_KEY,
  AI_CALL_CATEGORIES,
  AI_CALL_MODES,
  AI_OUTCOME_STATUSES,
  SCHEDULED_AI_CALL_STATUSES,
  isValidIanaTimezone,
} = require("../services/aiCallValidation");

const scheduledAiCallSchema = new mongoose.Schema(
  {
    senderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    recipientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    senderTagSnapshot: {
      type: String,
      trim: true,
      lowercase: true,
      maxlength: 24,
      default: "",
    },

    recipientTagSnapshot: {
      type: String,
      trim: true,
      lowercase: true,
      maxlength: 24,
      default: "",
    },

    aiAgent: {
      agentKey: {
        type: String,
        required: true,
        enum: [AI_AGENT_KEY],
        default: AI_AGENT_KEY,
      },
      displayName: {
        type: String,
        required: true,
        trim: true,
        maxlength: 40,
        default: AI_AGENT_DISPLAY_NAME,
      },
      mode: {
        type: String,
        required: true,
        enum: AI_CALL_MODES,
        default: "scripted_reminder",
      },
      voiceId: {
        type: String,
        trim: true,
        lowercase: true,
        maxlength: 32,
        match: /^[a-z0-9_-]{1,32}$/,
        default: "default",
      },
    },

    category: {
      type: String,
      required: true,
      enum: AI_CALL_CATEGORIES,
      default: "reminder",
    },

    instructions: {
      type: String,
      required: true,
      trim: true,
      minlength: 5,
      maxlength: 1000,
    },

    scheduledAtUtc: {
      type: Date,
      required: true,
    },

    timezone: {
      type: String,
      required: true,
      trim: true,
      maxlength: 64,
      validate: {
        validator: isValidIanaTimezone,
        message: "Invalid IANA timezone identifier.",
      },
    },

    localDateTime: {
      type: String,
      required: true,
      trim: true,
      match: /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/,
    },

    status: {
      type: String,
      required: true,
      enum: SCHEDULED_AI_CALL_STATUSES,
      default: "scheduled",
    },

    leaseOwner: {
      type: String,
      trim: true,
      maxlength: 128,
      default: "",
    },

    leaseExpiresAt: {
      type: Date,
      default: null,
    },

    attemptCount: {
      type: Number,
      min: 0,
      default: 0,
      validate: {
        validator: Number.isInteger,
        message: "attemptCount must be an integer.",
      },
    },

    maxAttempts: {
      type: Number,
      min: 1,
      max: 5,
      default: 3,
      validate: {
        validator: Number.isInteger,
        message: "maxAttempts must be an integer.",
      },
    },

    nextRetryAt: {
      type: Date,
      default: null,
    },

    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: 64,
    },

    callSessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CallSession",
      default: null,
    },

    executedAt: {
      type: Date,
      default: null,
    },

    completedAt: {
      type: Date,
      default: null,
    },

    cancelledAt: {
      type: Date,
      default: null,
    },

    cancelledBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    failureCode: {
      type: String,
      trim: true,
      maxlength: 64,
      default: "",
    },

    failureReason: {
      type: String,
      trim: true,
      maxlength: 200,
      default: "",
    },

    outcome: {
      summary: {
        type: String,
        trim: true,
        maxlength: 500,
        default: "",
      },
      resultStatus: {
        type: String,
        enum: AI_OUTCOME_STATUSES,
        default: "",
      },
      durationSeconds: {
        type: Number,
        min: 0,
        default: 0,
        validate: {
          validator: Number.isInteger,
          message: "durationSeconds must be an integer.",
        },
      },
    },
  },
  {
    timestamps: true,
  }
);

scheduledAiCallSchema.pre("validate", function validateScheduledCall() {
  if (
    this.senderId &&
    this.recipientId &&
    String(this.senderId) === String(this.recipientId)
  ) {
    this.invalidate("recipientId", "Sender and recipient must be different users.");
  }

  if (this.timezone && !isValidIanaTimezone(this.timezone)) {
    this.invalidate("timezone", "Invalid IANA timezone identifier.");
  }
});

// Durable scheduler due scans & lease recovery (intentionally NO TTL index so history is never deleted)
scheduledAiCallSchema.index({ status: 1, scheduledAtUtc: 1 });
scheduledAiCallSchema.index({ status: 1, leaseExpiresAt: 1, nextRetryAt: 1 });

// Sender history and recipient daily frequency / incoming lookups
scheduledAiCallSchema.index({ senderId: 1, scheduledAtUtc: -1 });
scheduledAiCallSchema.index({ senderId: 1, createdAt: -1, _id: -1 });
scheduledAiCallSchema.index({ recipientId: 1, scheduledAtUtc: -1 });

// Prevent duplicate schedule creation on client retries when idempotencyKey is supplied
scheduledAiCallSchema.index(
  { senderId: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string" } },
  }
);

module.exports = mongoose.model("ScheduledAiCall", scheduledAiCallSchema);
