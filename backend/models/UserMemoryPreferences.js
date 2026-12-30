const mongoose = require("mongoose");

const userMemoryPreferencesSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
    },

    // Strict explicit opt-in: unconfigured users default to false (no extraction writes, no auto-injection).
    memoryEnabled: {
      type: Boolean,
      default: false,
    },

    // Allows automatic extraction from eligible Text Chat turns when memoryEnabled is true.
    allowAutoExtraction: {
      type: Boolean,
      default: true,
    },

    // Allows injecting persistent memories into authenticated private Voice Room AI replies.
    allowVoiceRoomRetrieval: {
      type: Boolean,
      default: false,
    },

    // Allows injecting recipient-owned persistent memories into inbound Scheduled AI Calls.
    allowScheduledCallRetrieval: {
      type: Boolean,
      default: false,
    },

    consentVersion: {
      type: Number,
      min: 1,
      default: 1,
    },

    // Monotonic fence bumped on clear-all or disable so in-flight extractions cannot resurrect cleared/revoked state.
    purgeEpoch: {
      type: Number,
      min: 0,
      default: 0,
    },

    // Monotonic revision bumped on any active memory mutation/deletion for coherent cache validation.
    memoryRevision: {
      type: Number,
      min: 0,
      default: 0,
    },

    optInConfirmedAt: {
      type: Date,
      default: null,
    },

    disabledAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model("UserMemoryPreferences", userMemoryPreferencesSchema);
