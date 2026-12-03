import mongoose from "mongoose";
import Counter from "./Counter.js";

const { Schema } = mongoose;

export const RIDER_ACCOUNT_STATUSES = [
  "PENDING_VERIFICATION",
  "PENDING_APPROVAL",
  "PENDING_ACTIVATION",
  "ACTIVE",
  "SUSPENDED",
  "DEACTIVATED",
];

export const RIDER_AVAILABILITY_STATUSES = [
  "OFF_SHIFT",
  "AVAILABLE",
  "ON_TASK",
  "OFFLINE",
];

const RiderSchema = new Schema(
  {
    riderId: {
      type: String,
      unique: true,
      index: true,
      trim: true,
      uppercase: true,
    },

    name: {
      type: String,
      required: [true, "Rider name is required"],
      trim: true,
    },

    email: {
      type: String,
      required: [true, "Rider email is required"],
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },

    username: {
      type: String,
      lowercase: true,
      trim: true,
      unique: true,
      sparse: true,
    },

    phone: {
      type: String,
      required: [true, "Rider phone number is required"],
      trim: true,
      index: true,
    },

    passwordHash: {
      type: String,
      default: null,
      select: false,
    },

    profileImage: {
      type: String,
      default: "",
      trim: true,
    },

    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },

    mustChangePassword: {
      type: Boolean,
      default: true,
    },

    accountStatus: {
      type: String,
      enum: RIDER_ACCOUNT_STATUSES,
      default: "PENDING_VERIFICATION",
      index: true,
    },

    emailVerified: {
      type: Boolean,
      default: false,
      index: true,
    },

    emailVerifiedAt: {
      type: Date,
      default: null,
    },

    adminApproved: {
      type: Boolean,
      default: true,
      index: true,
    },

    adminApprovedAt: {
      type: Date,
      default: null,
    },

    adminApprovedBy: {
      type: Schema.Types.ObjectId,
      default: null,
    },

    lastOtpSentAt: {
      type: Date,
      default: null,
    },

    otpSendTimestamps: {
      type: [Date],
      default: [],
      select: false,
    },

    pendingEmailChange: {
      newEmail: {
        type: String,
        default: null,
        lowercase: true,
        trim: true,
      },
      requestedBy: {
        type: Schema.Types.ObjectId,
        default: null,
      },
      requestedAt: {
        type: Date,
        default: null,
      },
    },

    lastLogin: {
      type: Date,
      default: null,
    },

    createdBy: {
      type: Schema.Types.ObjectId,
      default: null,
    },

    // Bridge to DeliveryPartner so Customer TrackOrder & existing Vendor UI remain 100% compatible
    linkedDeliveryPartnerId: {
      type: Schema.Types.ObjectId,
      ref: "DeliveryPartner",
      default: null,
      index: true,
    },

    // Operational shift / presence state
    availabilityStatus: {
      type: String,
      enum: RIDER_AVAILABILITY_STATUSES,
      default: "OFF_SHIFT",
      index: true,
    },

    currentShift: {
      isActive: { type: Boolean, default: false },
      shiftId: { type: String, default: null },
      startedAt: { type: Date, default: null },
      endedAt: { type: Date, default: null },
    },

    // Cryptographic security & token lifecycle fields (never returned by default)
    invitationTokenHash: {
      type: String,
      default: null,
      select: false,
      index: { sparse: true },
    },
    invitationExpiresAt: {
      type: Date,
      default: null,
    },

    passwordResetTokenHash: {
      type: String,
      default: null,
      select: false,
      index: { sparse: true },
    },
    passwordResetExpiresAt: {
      type: Date,
      default: null,
    },

    failedLoginAttempts: {
      type: Number,
      default: 0,
    },
    lockUntil: {
      type: Date,
      default: null,
    },

    tokenVersion: {
      type: Number,
      default: 0,
    },

    readNotificationIds: {
      type: [String],
      default: [],
      select: false,
    },

    notificationsReadBefore: {
      type: Date,
      default: null,
      select: false,
    },

    pushSubscriptions: {
      type: [Schema.Types.Mixed],
      default: [],
      select: false,
    },
  },
  {
    timestamps: true,
    collection: "riders",
  }
);

RiderSchema.index({ accountStatus: 1, isActive: 1 });
RiderSchema.index({ availabilityStatus: 1, isActive: 1 });
RiderSchema.index({ name: "text", phone: "text", riderId: "text", email: "text" });

// Auto-generate sequential unique riderId (e.g. ZRK10001) & default username
RiderSchema.pre("save", async function () {
  if (!this.riderId) {
    try {
      const counter = await Counter.findOneAndUpdate(
        { _id: "rider-id" },
        { $inc: { seq: 1 } },
        { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
      );
      const seqNum = 10000 + Number(counter?.seq || 1);
      this.riderId = `ZRK${seqNum}`;
    } catch {
      this.riderId = `ZRK${Date.now().toString().slice(-5)}`;
    }
  }

  if (!this.username && this.riderId) {
    this.username = this.riderId.toLowerCase();
  }
});

const Rider = mongoose.models.Rider || mongoose.model("Rider", RiderSchema);

export default Rider;
