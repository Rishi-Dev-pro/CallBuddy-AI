const mongoose = require("mongoose");

const CALL_STATUSES = [
  "ringing",
  "accepted",
  "rejected",
  "cancelled",
  "missed",
  "ended",
];

const TERMINAL_CALL_STATUSES = new Set([
  "rejected",
  "cancelled",
  "missed",
  "ended",
]);

const ACTIVE_OR_RINGING_STATUSES = ["ringing", "accepted"];
const CALL_TYPES = ["audio"];
const CALLER_TYPES = ["human", "ai"];

const callSessionSchema = new mongoose.Schema(
  {
    callerType: {
      type: String,
      required: true,
      enum: CALLER_TYPES,
      default: "human",
    },

    callerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: function () {
        return this.callerType !== "ai";
      },
      default: null,
    },

    calleeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    onBehalfOfUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    scheduledAiCallId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ScheduledAiCall",
      default: null,
    },

    aiAgent: {
      agentKey: {
        type: String,
        trim: true,
        maxlength: 32,
        default: "",
      },
      displayName: {
        type: String,
        trim: true,
        maxlength: 40,
        default: "",
      },
      mode: {
        type: String,
        trim: true,
        maxlength: 32,
        default: "",
      },
      voiceId: {
        type: String,
        trim: true,
        maxlength: 32,
        default: "",
      },
    },

    callerDeviceId: {
      type: String,
      trim: true,
      maxlength: 128,
      default: "",
    },

    calleeDeviceId: {
      type: String,
      trim: true,
      maxlength: 128,
      default: "",
    },

    activeOwnerId: {
      type: String,
      trim: true,
      maxlength: 128,
      default: "",
    },

    activeLeaseExpiresAt: {
      type: Date,
      default: null,
    },

    status: {
      type: String,
      required: true,
      enum: CALL_STATUSES,
      default: "ringing",
    },

    callType: {
      type: String,
      required: true,
      enum: CALL_TYPES,
      default: "audio",
    },

    clientRequestId: {
      type: String,
      trim: true,
      maxlength: 64,
    },

    initiatedAt: {
      type: Date,
      required: true,
      default: Date.now,
    },

    acceptedAt: {
      type: Date,
      default: null,
    },

    connectedAt: {
      type: Date,
      default: null,
    },

    rejectedAt: {
      type: Date,
      default: null,
    },

    cancelledAt: {
      type: Date,
      default: null,
    },

    missedAt: {
      type: Date,
      default: null,
    },

    endedAt: {
      type: Date,
      default: null,
    },

    durationSeconds: {
      type: Number,
      min: 0,
      default: null,
      validate: {
        validator: (value) => value === null || value === undefined || Number.isInteger(value),
        message: "durationSeconds must be a non-negative integer or null.",
      },
    },

    expiresAt: {
      type: Date,
      required: true,
    },

    endedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    endReason: {
      type: String,
      trim: true,
      maxlength: 64,
      default: "",
    },

    metadata: {
      callerTag: {
        type: String,
        trim: true,
        maxlength: 24,
        default: "",
      },
      callerName: {
        type: String,
        trim: true,
        maxlength: 40,
        default: "",
      },
      calleeTag: {
        type: String,
        trim: true,
        maxlength: 24,
        default: "",
      },
      calleeName: {
        type: String,
        trim: true,
        maxlength: 40,
        default: "",
      },
      sponsoredByTag: {
        type: String,
        trim: true,
        maxlength: 24,
        default: "",
      },
      sponsoredByName: {
        type: String,
        trim: true,
        maxlength: 40,
        default: "",
      },
    },
  },
  {
    timestamps: true,
  }
);

callSessionSchema.pre("validate", function validateParticipantsAndWindow() {
  if (
    this.callerId &&
    this.calleeId &&
    String(this.callerId) === String(this.calleeId)
  ) {
    this.invalidate("calleeId", "Caller and callee must be different users.");
  }

  if (
    this.callerType === "ai" &&
    this.onBehalfOfUserId &&
    this.calleeId &&
    String(this.onBehalfOfUserId) === String(this.calleeId)
  ) {
    this.invalidate("calleeId", "Sponsor and callee must be different users for AI calls.");
  }

  if (this.initiatedAt && this.expiresAt && this.expiresAt <= this.initiatedAt) {
    this.invalidate("expiresAt", "Call expiration time must be after initiatedAt.");
  }
});

// History lookups (intentionally no TTL index so call history is preserved)
callSessionSchema.index({ callerId: 1, initiatedAt: -1, _id: -1 });
callSessionSchema.index({ calleeId: 1, initiatedAt: -1, _id: -1 });
callSessionSchema.index({ onBehalfOfUserId: 1, initiatedAt: -1, _id: -1 });

// Active/ringing lookups and server-side timeout / lease recovery sweeps
callSessionSchema.index({ status: 1, expiresAt: 1 });
callSessionSchema.index({ status: 1, activeLeaseExpiresAt: 1 });
callSessionSchema.index({ callerId: 1, status: 1 });
callSessionSchema.index({ calleeId: 1, status: 1 });

// Prevent duplicate simultaneous ringing invitations from the same caller to the same callee
callSessionSchema.index(
  { callerId: 1, calleeId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: "ringing" },
  }
);

// Prevent duplicate active or ringing CallSession records for the same ScheduledAiCall
callSessionSchema.index(
  { scheduledAiCallId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      scheduledAiCallId: { $type: "objectId" },
      status: { $in: ACTIVE_OR_RINGING_STATUSES },
    },
  }
);

// Deduplicate explicit retries while the same clientRequestId invitation exists
callSessionSchema.index(
  { callerId: 1, clientRequestId: 1 },
  {
    unique: true,
    partialFilterExpression: { clientRequestId: { $type: "string" } },
  }
);

module.exports = mongoose.model("CallSession", callSessionSchema);
module.exports.CALL_STATUSES = CALL_STATUSES;
module.exports.TERMINAL_CALL_STATUSES = TERMINAL_CALL_STATUSES;
module.exports.ACTIVE_OR_RINGING_STATUSES = ACTIVE_OR_RINGING_STATUSES;
module.exports.CALL_TYPES = CALL_TYPES;
module.exports.CALLER_TYPES = CALLER_TYPES;
