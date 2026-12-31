const mongoose = require("mongoose");

const TRANSCRIPT_SPEAKERS = Object.freeze(["human", "ai"]);
const PERSISTED_TRANSCRIPT_DELIVERY_STATES = Object.freeze([
  "received",
  "playback_submitted",
  "playback_interrupted",
  "played",
  "failed",
]);
const TRANSCRIPT_PERSISTENCE_STATES = Object.freeze(["active", "complete", "partial"]);

const MAX_TRANSCRIPT_TURNS = 200;
const MAX_TRANSCRIPT_TURN_CONTENT_CHARS = 2000;
const MAX_TRANSCRIPT_TOTAL_CHARS = 200_000;

const transcriptTurnSchema = new mongoose.Schema(
  {
    turnId: {
      type: String,
      required: true,
      trim: true,
      maxlength: 128,
    },
    seq: {
      type: Number,
      required: true,
      min: 0,
      validate: {
        validator: Number.isInteger,
        message: "Transcript turn seq must be an integer.",
      },
    },
    speaker: {
      type: String,
      required: true,
      enum: TRANSCRIPT_SPEAKERS,
    },
    content: {
      type: String,
      required: true,
      maxlength: MAX_TRANSCRIPT_TURN_CONTENT_CHARS,
    },
    deliveryStatus: {
      type: String,
      required: true,
      enum: PERSISTED_TRANSCRIPT_DELIVERY_STATES,
    },
    framesSent: {
      type: Number,
      min: 0,
      default: 0,
      validate: {
        validator: Number.isInteger,
        message: "framesSent must be a non-negative integer.",
      },
    },
    totalFrames: {
      type: Number,
      min: 0,
      default: 0,
      validate: {
        validator: Number.isInteger,
        message: "totalFrames must be a non-negative integer.",
      },
    },
    timestamp: {
      type: Date,
      required: true,
    },
  },
  { _id: false }
);

const aiCallTranscriptSchema = new mongoose.Schema(
  {
    callSessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CallSession",
      required: true,
      unique: true,
    },
    scheduledAiCallId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ScheduledAiCall",
      default: null,
    },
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
    capturePolicy: {
      recipientOptedIn: {
        type: Boolean,
        required: true,
        validate: {
          validator: (val) => val === true,
          message: "AiCallTranscript requires explicit recipientOptedIn=true consent.",
        },
      },
      shareWithSender: {
        type: Boolean,
        required: true,
        default: false,
      },
      capturedAt: {
        type: Date,
        required: true,
      },
    },
    turns: {
      type: [transcriptTurnSchema],
      default: [],
      validate: {
        validator: (arr) => Array.isArray(arr) && arr.length <= MAX_TRANSCRIPT_TURNS,
        message: `AiCallTranscript turns cannot exceed ${MAX_TRANSCRIPT_TURNS} entries.`,
      },
    },
    turnCount: {
      type: Number,
      min: 0,
      max: MAX_TRANSCRIPT_TURNS,
      default: 0,
      validate: {
        validator: Number.isInteger,
        message: "turnCount must be an integer.",
      },
    },
    truncated: {
      type: Boolean,
      default: false,
    },
    persistenceState: {
      type: String,
      enum: TRANSCRIPT_PERSISTENCE_STATES,
      default: "active",
    },
    lastPersistErrorCode: {
      type: String,
      default: "",
      maxlength: 64,
    },
    // Configurable product retention deadline enforced both at query time and by MongoDB TTL index.
    expiresAt: {
      type: Date,
      required: true,
    },
  },
  {
    timestamps: true,
  }
);

aiCallTranscriptSchema.pre("validate", function validateTranscriptInvariants() {
  if (this.senderId && this.recipientId && String(this.senderId) === String(this.recipientId)) {
    this.invalidate("recipientId", "senderId and recipientId must differ.");
  }
  if (!this.capturePolicy || this.capturePolicy.recipientOptedIn !== true) {
    this.invalidate("capturePolicy.recipientOptedIn", "Explicit recipient transcript consent is required.");
  }
});

aiCallTranscriptSchema.index(
  { scheduledAiCallId: 1 },
  { partialFilterExpression: { scheduledAiCallId: { $type: "objectId" } } }
);
aiCallTranscriptSchema.index({ recipientId: 1, createdAt: -1 });
aiCallTranscriptSchema.index({ senderId: 1, "capturePolicy.shareWithSender": 1, createdAt: -1 });
// Explicit 30-day default retention policy (configurable via AI_TRANSCRIPT_RETENTION_DAYS).
aiCallTranscriptSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const AiCallTranscript = mongoose.model("AiCallTranscript", aiCallTranscriptSchema);

module.exports = AiCallTranscript;
module.exports.TRANSCRIPT_SPEAKERS = TRANSCRIPT_SPEAKERS;
module.exports.PERSISTED_TRANSCRIPT_DELIVERY_STATES = PERSISTED_TRANSCRIPT_DELIVERY_STATES;
module.exports.TRANSCRIPT_PERSISTENCE_STATES = TRANSCRIPT_PERSISTENCE_STATES;
module.exports.MAX_TRANSCRIPT_TURNS = MAX_TRANSCRIPT_TURNS;
module.exports.MAX_TRANSCRIPT_TURN_CONTENT_CHARS = MAX_TRANSCRIPT_TURN_CONTENT_CHARS;
module.exports.MAX_TRANSCRIPT_TOTAL_CHARS = MAX_TRANSCRIPT_TOTAL_CHARS;
