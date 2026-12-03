import mongoose from "mongoose";
import crypto from "crypto";

const { Schema } = mongoose;

export const OTP_PURPOSES = [
  "RIDER_ACTIVATION",
  "RIDER_LOGIN",
  "RIDER_PASSWORD_RESET",
  "RIDER_EMAIL_CHANGE",
];

export const OTP_CHALLENGE_STATUSES = [
  "PENDING",
  "VERIFIED",
  "EXHAUSTED",
  "INVALIDATED",
  "EXPIRED",
  "FAILED",
];

const RiderOtpChallengeSchema = new Schema(
  {
    challengeId: {
      type: String,
      required: true,
      unique: true,
      default: () => `chl_${crypto.randomBytes(18).toString("hex")}`,
    },

    riderId: {
      type: Schema.Types.ObjectId,
      ref: "Rider",
      required: true,
      index: true,
    },

    riderCode: {
      type: String,
      default: "",
      trim: true,
      uppercase: true,
    },

    purpose: {
      type: String,
      enum: OTP_PURPOSES,
      required: true,
      index: true,
    },

    // Destination registered email (or pendingEmail when purpose === RIDER_EMAIL_CHANGE)
    targetEmail: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },

    pendingEmail: {
      type: String,
      default: null,
      lowercase: true,
      trim: true,
    },

    // Keyed HMAC-SHA256 hash using server-side secret (never plaintext OTP)
    otpHash: {
      type: String,
      required: true,
      select: false,
    },

    status: {
      type: String,
      enum: OTP_CHALLENGE_STATUSES,
      default: "PENDING",
      index: true,
    },

    attempts: {
      type: Number,
      default: 0,
      min: 0,
    },

    maxAttempts: {
      type: Number,
      default: 5,
      min: 1,
    },

    resendCount: {
      type: Number,
      default: 0,
      min: 0,
    },

    lastSentAt: {
      type: Date,
      default: Date.now,
    },

    expiresAt: {
      type: Date,
      required: true,
    },

    consumedAt: {
      type: Date,
      default: null,
    },

    // Single-use continuation token hash after OTP step in multi-step activation / reset
    continuationTokenHash: {
      type: String,
      default: null,
      select: false,
    },

    continuationExpiresAt: {
      type: Date,
      default: null,
    },

    requestIp: {
      type: String,
      default: "",
    },

    userAgent: {
      type: String,
      default: "",
    },

    deviceFingerprint: {
      type: String,
      default: "",
    },

    deliveryStatus: {
      type: String,
      enum: ["SENT", "FAILED"],
      default: "SENT",
    },
  },
  {
    timestamps: true,
    collection: "riderotpchallenges",
  }
);

RiderOtpChallengeSchema.index({ riderId: 1, purpose: 1, status: 1, createdAt: -1 });
RiderOtpChallengeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 86400 });

const RiderOtpChallenge =
  mongoose.models.RiderOtpChallenge ||
  mongoose.model("RiderOtpChallenge", RiderOtpChallengeSchema);

export default RiderOtpChallenge;
