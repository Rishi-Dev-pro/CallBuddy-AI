const mongoose = require("mongoose");
const { MEMORY_CATEGORIES } = require("../services/memory/memoryPolicy");

const memoryMetadataSchema = new mongoose.Schema(
  {
    extractionMethod: {
      type: String,
      enum: ["llm", "rule"],
      default: "llm",
    },
    sourceRole: {
      type: String,
      enum: ["user"],
      default: "user",
    },
  },
  { _id: false }
);

const userMemorySchema = new mongoose.Schema(
  {
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    category: {
      type: String,
      enum: MEMORY_CATEGORIES,
      required: true,
    },

    content: {
      type: String,
      required: true,
      trim: true,
      minlength: 8,
      maxlength: 280,
    },

    normalizedContent: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      maxlength: 280,
    },

    contentHash: {
      type: String,
      required: true,
      match: /^[a-f0-9]{64}$/,
    },

    // Only Text Chat automatically generates persistent memories in Phase 6.
    sourceChannel: {
      type: String,
      enum: ["chat"],
      default: "chat",
    },

    sourceSessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Session",
      default: null,
    },

    confidence: {
      type: Number,
      required: true,
      min: 0,
      max: 1,
    },

    importance: {
      type: Number,
      min: 1,
      max: 5,
      default: 3,
      validate: {
        validator: Number.isInteger,
        message: "importance must be an integer between 1 and 5.",
      },
    },

    status: {
      type: String,
      enum: ["active"],
      default: "active",
    },

    consentVersion: {
      type: Number,
      min: 1,
      default: 1,
    },

    purgeEpoch: {
      type: Number,
      min: 0,
      default: 0,
    },

    writeEpoch: {
      type: Number,
      min: 1,
      default: 1,
    },

    metadata: {
      type: memoryMetadataSchema,
      default: () => ({ extractionMethod: "llm", sourceRole: "user" }),
    },

    lastAccessedAt: {
      type: Date,
      default: null,
    },

    // Optional deterministic expiry checked explicitly during retrieval (not a passive background TTL).
    expiresAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

userMemorySchema.index({ ownerId: 1, contentHash: 1 }, { unique: true });
userMemorySchema.index({ ownerId: 1, updatedAt: -1 });
userMemorySchema.index({ ownerId: 1, category: 1, importance: -1, updatedAt: -1 });

module.exports = mongoose.model("UserMemory", userMemorySchema);
