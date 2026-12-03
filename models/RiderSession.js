import mongoose from "mongoose";

const { Schema } = mongoose;

const RiderSessionSchema = new Schema(
  {
    sessionId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },

    riderId: {
      type: Schema.Types.ObjectId,
      ref: "Rider",
      required: true,
      index: true,
    },

    refreshTokenHash: {
      type: String,
      required: true,
      index: true,
    },

    previousRefreshTokenHash: {
      type: String,
      default: null,
    },

    tokenFamily: {
      type: String,
      required: true,
      index: true,
    },

    isRevoked: {
      type: Boolean,
      default: false,
      index: true,
    },

    revokedAt: {
      type: Date,
      default: null,
    },

    revokedReason: {
      type: String,
      default: "",
    },

    userAgent: {
      type: String,
      default: "",
    },

    ipAddress: {
      type: String,
      default: "",
    },

    lastUsedAt: {
      type: Date,
      default: Date.now,
    },

    expiresAt: {
      type: Date,
      required: true,
    },
  },
  {
    timestamps: true,
    collection: "ridersessions",
  }
);

RiderSessionSchema.index({ riderId: 1, isRevoked: 1, expiresAt: -1 });
// Automatic cleanup of expired sessions after 7 days past expiry
RiderSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 604800 });

const RiderSession =
  mongoose.models.RiderSession ||
  mongoose.model("RiderSession", RiderSessionSchema);

export default RiderSession;
