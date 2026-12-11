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

const callSessionSchema = new mongoose.Schema(
  {
    callerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    calleeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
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

  if (this.initiatedAt && this.expiresAt && this.expiresAt <= this.initiatedAt) {
    this.invalidate("expiresAt", "Call expiration time must be after initiatedAt.");
  }
});

// History lookups (intentionally no TTL index so call history is preserved)
callSessionSchema.index({ callerId: 1, initiatedAt: -1 });
callSessionSchema.index({ calleeId: 1, initiatedAt: -1 });

// Active/ringing lookups and server-side timeout sweeps
callSessionSchema.index({ status: 1, expiresAt: 1 });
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
