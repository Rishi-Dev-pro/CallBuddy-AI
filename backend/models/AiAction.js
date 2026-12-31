const mongoose = require("mongoose");

const AI_ACTION_STATES = Object.freeze([
  "requested",
  "validated",
  "awaiting_confirmation",
  "confirmed",
  "executing",
  "succeeded",
  "failed",
  "cancelled",
  "expired",
  "rejected",
  "timed_out",
]);

const PENDING_ACTION_STATES = Object.freeze([
  "requested",
  "validated",
  "awaiting_confirmation",
]);

const TERMINAL_ACTION_STATES = Object.freeze([
  "succeeded",
  "failed",
  "cancelled",
  "expired",
  "rejected",
  "timed_out",
]);

const LEGAL_ACTION_TRANSITIONS = Object.freeze({
  requested: new Set(["validated", "rejected"]),
  validated: new Set(["awaiting_confirmation", "rejected", "failed"]),
  awaiting_confirmation: new Set(["confirmed", "cancelled", "expired", "rejected"]),
  confirmed: new Set(["executing", "cancelled", "expired", "failed"]),
  executing: new Set(["succeeded", "failed", "timed_out"]),
  succeeded: new Set(),
  failed: new Set(),
  cancelled: new Set(),
  expired: new Set(),
  rejected: new Set(),
  timed_out: new Set(),
});

function isLegalActionTransition(fromState, toState) {
  const allowed = LEGAL_ACTION_TRANSITIONS[fromState];
  return Boolean(allowed && allowed.has(toState));
}

const parameterPreviewSchema = new mongoose.Schema(
  {
    label: { type: String, required: true, trim: true, maxlength: 48 },
    value: { type: String, required: true, trim: true, maxlength: 1050 },
  },
  { _id: false }
);

const aiActionSchema = new mongoose.Schema(
  {
    actionId: {
      type: String,
      required: true,
      unique: true,
      index: true,
      trim: true,
      maxlength: 64,
    },
    confirmationId: {
      type: String,
      required: true,
      unique: true,
      index: true,
      trim: true,
      maxlength: 80,
    },
    actorUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Session",
      required: true,
      index: true,
    },
    channel: {
      type: String,
      enum: ["chat"],
      default: "chat",
      required: true,
    },
    requestId: {
      type: String,
      default: "",
      trim: true,
      maxlength: 80,
    },
    toolCallId: {
      type: String,
      default: "",
      trim: true,
      maxlength: 80,
    },
    toolName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 48,
    },
    toolVersion: {
      type: String,
      required: true,
      trim: true,
      maxlength: 24,
    },
    category: {
      type: String,
      enum: ["profile", "conversation", "memory", "system", "utility", "ai_calls"],
      required: true,
    },
    riskLevel: {
      type: String,
      enum: ["low", "medium", "high"],
      required: true,
    },
    argsDigest: {
      type: String,
      required: true,
      trim: true,
      maxlength: 128,
    },
    actionTitle: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    description: {
      type: String,
      required: true,
      trim: true,
      maxlength: 320,
    },
    targetSummary: {
      type: String,
      default: "",
      trim: true,
      maxlength: 160,
    },
    parametersPreview: {
      type: [parameterPreviewSchema],
      default: [],
    },
    consequences: {
      type: [String],
      default: [],
    },
    // Held only until terminal transition, then cleared to null to minimize stored arguments.
    executionPayload: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    signatureHmac: {
      type: String,
      required: true,
      select: false,
      maxlength: 128,
    },
    state: {
      type: String,
      enum: AI_ACTION_STATES,
      default: "awaiting_confirmation",
      required: true,
      index: true,
    },
    confirmIdempotencyKey: {
      type: String,
      default: null,
      maxlength: 80,
    },
    expiresAt: {
      type: Date,
      required: true,
      index: true,
    },
    validatedAt: {
      type: Date,
      default: Date.now,
    },
    confirmedAt: {
      type: Date,
      default: null,
    },
    executingStartedAt: {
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
    auditRetentionUntil: {
      type: Date,
      default: null,
    },
    resultSummary: {
      type: String,
      default: "",
      trim: true,
      maxlength: 400,
    },
    safeResult: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    failureCategory: {
      type: String,
      default: "",
      trim: true,
      maxlength: 80,
    },
    failureMessage: {
      type: String,
      default: "",
      trim: true,
      maxlength: 240,
    },
  },
  {
    timestamps: true,
    minimize: false,
  }
);

aiActionSchema.index({ actorUserId: 1, createdAt: -1 });
aiActionSchema.index({ actorUserId: 1, state: 1, expiresAt: 1 });
aiActionSchema.index({ state: 1, updatedAt: 1 });
aiActionSchema.index({ actorUserId: 1, conversationId: 1, state: 1, createdAt: -1 });
aiActionSchema.index({ actorUserId: 1, conversationId: 1, toolName: 1, argsDigest: 1, state: 1 });
aiActionSchema.index(
  { auditRetentionUntil: 1 },
  { expireAfterSeconds: 0, partialFilterExpression: { auditRetentionUntil: { $type: "date" } } }
);

const AiAction = mongoose.model("AiAction", aiActionSchema);
AiAction.AI_ACTION_STATES = AI_ACTION_STATES;
AiAction.PENDING_ACTION_STATES = PENDING_ACTION_STATES;
AiAction.TERMINAL_ACTION_STATES = TERMINAL_ACTION_STATES;
AiAction.LEGAL_ACTION_TRANSITIONS = LEGAL_ACTION_TRANSITIONS;
AiAction.isLegalActionTransition = isLegalActionTransition;

module.exports = AiAction;
