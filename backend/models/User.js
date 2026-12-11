const mongoose = require("mongoose");

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 40,
    },

    email: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      unique: true,
    },

    password: {
      type: String,
      required: true,
    },

    // Omit default so legacy documents without a tag stay undefined;
    // partialFilterExpression enforces uniqueness only for string tags.
    tag: {
      type: String,
      trim: true,
      lowercase: true,
      minlength: 3,
      maxlength: 24,
      match: /^[a-z0-9_]{3,24}$/,
    },

    lastActiveSessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Session",
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

userSchema.index(
  { tag: 1 },
  {
    unique: true,
    partialFilterExpression: { tag: { $type: "string" } },
  }
);

module.exports = mongoose.model("User", userSchema);