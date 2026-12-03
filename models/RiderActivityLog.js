import mongoose from "mongoose";
import crypto from "crypto";

const { Schema } = mongoose;

export const ACTIVITY_ACTIONS = [
  "RIDER_CREATED",
  "INVITE_SENT",
  "OTP_SENT",
  "OTP_RESENT",
  "OTP_VERIFIED",
  "OTP_FAILED",
  "OTP_RATE_LIMITED",
  "LOGIN_CHALLENGE_CREATED",
  "LOGIN_OTP_VERIFIED",
  "LOGIN_OTP_FAILED",
  "ACCOUNT_APPROVED",
  "ACCOUNT_ACTIVATED",
  "EMAIL_CHANGE_REQUESTED",
  "EMAIL_CHANGED",
  "LOGIN_SUCCESS",
  "LOGIN_FAILED",
  "ACCOUNT_LOCKED",
  "PASSWORD_CHANGED",
  "PASSWORD_RESET_REQUESTED",
  "PASSWORD_RESET_COMPLETED",
  "SESSION_REVOKED",
  "LOGOUT",
  "LOGOUT_ALL",
  "SHIFT_STARTED",
  "SHIFT_ENDED",
  "SLOT_ASSIGNED",
  "SLOT_CANCELLED",
  "SLOT_REASSIGNED",
  "TASK_ASSIGNED",
  "TASK_ACCEPTED",
  "TASK_STARTED",
  "TASK_ARRIVED",
  "PICKUP_COMPLETED",
  "DELIVERY_COMPLETED",
  "TASK_FAILED",
  "TASK_REASSIGNED",
  "TASK_CANCELLED",
  "QR_GENERATED",
  "PAYMENT_VERIFIED",
  "PAYMENT_FAILED",
  "PAYMENT_EXPIRED",
  "PAYMENT_REFUND_REQUIRED",
  "CASH_COLLECTED",
  "CASH_RECONCILED",
  "STATUS_CHANGED",
  "PROFILE_UPDATED",
  "PROOF_UPLOADED",
  "SUPPORT_TICKET_CREATED",
  "GARMENT_INSPECTION_INITIALIZED",
  "GARMENT_PHOTO_UPLOADED",
  "GARMENT_PHOTO_UPLOAD_FAILED",
  "GARMENT_PHOTO_DELETED",
  "GARMENT_INSPECTION_COMPLETED",
  "PICKUP_INSPECTION_COMPLETED",
  "PICKUP_INSPECTION_EXCEPTION_APPROVED",
];

const RiderActivityLogSchema = new Schema(
  {
    logId: {
      type: String,
      unique: true,
      index: true,
      immutable: true,
      default: () => `ZLOG_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
    },

    riderId: {
      type: Schema.Types.ObjectId,
      ref: "Rider",
      required: true,
      index: true,
      immutable: true,
    },

    actorType: {
      type: String,
      enum: ["RIDER", "ADMIN", "SYSTEM", "WEBHOOK"],
      default: "RIDER",
      immutable: true,
    },

    actorId: {
      type: Schema.Types.ObjectId,
      default: null,
      immutable: true,
    },

    action: {
      type: String,
      enum: ACTIVITY_ACTIONS,
      required: true,
      index: true,
      immutable: true,
    },

    entityType: {
      type: String,
      enum: [
        "RIDER",
        "SLOT_ASSIGNMENT",
        "TASK",
        "ORDER",
        "PAYMENT_COLLECTION",
        "GARMENT_INSPECTION",
        "SESSION",
        "OTP_CHALLENGE",
        "SUPPORT_TICKET",
      ],
      default: "RIDER",
      immutable: true,
    },

    entityId: {
      type: String,
      default: "",
      immutable: true,
    },

    orderId: {
      type: Schema.Types.ObjectId,
      ref: "Order",
      default: null,
      index: true,
      immutable: true,
    },

    taskId: {
      type: Schema.Types.ObjectId,
      ref: "RiderOrderTask",
      default: null,
      index: true,
      immutable: true,
    },

    assignmentId: {
      type: Schema.Types.ObjectId,
      ref: "RiderSlotAssignment",
      default: null,
      immutable: true,
    },

    message: {
      type: String,
      default: "",
      immutable: true,
    },

    metadata: {
      type: Schema.Types.Mixed,
      default: {},
      immutable: true,
    },

    ipAddress: {
      type: String,
      default: "",
      immutable: true,
    },

    userAgent: {
      type: String,
      default: "",
      immutable: true,
    },

    createdAt: {
      type: Date,
      default: Date.now,
      immutable: true,
      index: true,
    },
  },
  {
    versionKey: false,
    timestamps: false,
    collection: "rideractivitylogs",
  }
);

RiderActivityLogSchema.index({ riderId: 1, createdAt: -1 });
RiderActivityLogSchema.index({ action: 1, createdAt: -1 });
RiderActivityLogSchema.index({ orderId: 1, createdAt: -1 });

// Enforce immutability of audit history
const blockAuditMutation = function () {
  throw new Error("RiderActivityLog is immutable and cannot be modified or deleted.");
};

RiderActivityLogSchema.pre(
  ["updateOne", "updateMany", "findOneAndUpdate", "deleteOne", "deleteMany", "findOneAndDelete"],
  blockAuditMutation
);

const RiderActivityLog =
  mongoose.models.RiderActivityLog ||
  mongoose.model("RiderActivityLog", RiderActivityLogSchema);

export default RiderActivityLog;
