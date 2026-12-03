import crypto from "crypto";
import mongoose from "mongoose";
import Counter from "./Counter.js";

const { Schema } = mongoose;

export const COLLECTION_METHODS = ["UPI_QR", "CASH", "RAZORPAY_QR"];
export const COLLECTION_GATEWAYS = ["RAZORPAY", "OFFLINE_CASH"];
export const PAYMENT_PURPOSES = ["COP", "DELIVERY_COLLECTION", "OTHER"];
export const COLLECTION_STATUSES = [
  "QR_CREATED",
  "PENDING",
  "COLLECTED",
  "EXPIRED",
  "FAILED",
  "CANCELLED",
  "REFUND_REQUIRED",
  "REFUNDED",
];
export const VERIFICATION_STATUSES = [
  "UNVERIFIED",
  "WEBHOOK_VERIFIED",
  "CASH_RECORDED",
  "MISMATCH",
  "FAILED",
  "REFUND_REQUIRED",
  "REFUNDED",
];
export const RECONCILIATION_STATUSES = [
  "NOT_APPLICABLE",
  "PENDING_RECONCILIATION",
  "RECONCILED",
];

const RiderPaymentCollectionSchema = new Schema(
  {
    collectionId: {
      type: String,
      unique: true,
      index: true,
      trim: true,
    },

    paymentAttemptId: {
      type: String,
      unique: true,
      sparse: true,
      trim: true,
      default: () => `ATT_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
    },

    orderId: {
      type: Schema.Types.ObjectId,
      ref: "Order",
      required: true,
    },

    orderNumber: {
      type: String,
      default: "",
      index: true,
    },

    customerId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },

    riderId: {
      type: Schema.Types.ObjectId,
      ref: "Rider",
      required: true,
      index: true,
    },

    taskId: {
      type: Schema.Types.ObjectId,
      ref: "RiderOrderTask",
      required: true,
      index: true,
    },

    paymentPurpose: {
      type: String,
      enum: PAYMENT_PURPOSES,
      default: "COP",
      index: true,
    },

    paymentMethod: {
      type: String,
      enum: COLLECTION_METHODS,
      required: true,
    },

    paymentGateway: {
      type: String,
      enum: COLLECTION_GATEWAYS,
      required: true,
    },

    razorpayQrId: {
      type: String,
      default: undefined,
      sparse: true,
      index: true,
    },

    razorpayPaymentId: {
      type: String,
      default: undefined,
      sparse: true,
      unique: true,
    },

    qrImageUrl: { type: String, default: "" },
    qrShortUrl: { type: String, default: "" },
    qrExpiresAt: { type: Date, default: null },

    currency: { type: String, default: "INR", uppercase: true },

    amountExpected: {
      type: Number,
      required: true,
      min: 0,
    },

    amountCollected: {
      type: Number,
      default: 0,
      min: 0,
    },

    collectionStatus: {
      type: String,
      enum: COLLECTION_STATUSES,
      default: "PENDING",
      index: true,
    },

    verificationStatus: {
      type: String,
      enum: VERIFICATION_STATUSES,
      default: "UNVERIFIED",
      index: true,
    },

    paymentReference: {
      type: String,
      default: "",
    },

    failureReason: {
      type: String,
      default: "",
    },

    webhookEventIds: {
      type: [String],
      default: [],
    },

    gatewayPayload: {
      type: Schema.Types.Mixed,
      default: {},
    },

    collectedAt: { type: Date, default: null },
    verifiedAt: { type: Date, default: null },
    cashConfirmedAt: { type: Date, default: null },
    cashConfirmationText: { type: String, default: "" },

    reconciliationStatus: {
      type: String,
      enum: RECONCILIATION_STATUSES,
      default: "NOT_APPLICABLE",
      index: true,
    },
    reconciledAt: { type: Date, default: null },
    reconciledBy: { type: Schema.Types.ObjectId, default: null },
    reconciliationNotes: { type: String, default: "" },
  },
  {
    timestamps: true,
    collection: "riderpaymentcollections",
  }
);

RiderPaymentCollectionSchema.index({ orderId: 1, collectionStatus: 1 });
RiderPaymentCollectionSchema.index({ riderId: 1, createdAt: -1 });
RiderPaymentCollectionSchema.index({ taskId: 1, collectionStatus: 1 });
RiderPaymentCollectionSchema.index({ reconciliationStatus: 1, paymentMethod: 1 });
// Prevent double verified settlement of the exact same Order
RiderPaymentCollectionSchema.index(
  { orderId: 1 },
  {
    name: "uniq_verified_payment_per_order",
    unique: true,
    partialFilterExpression: {
      verificationStatus: { $in: ["WEBHOOK_VERIFIED", "CASH_RECORDED"] },
    },
  }
);

RiderPaymentCollectionSchema.pre("save", async function () {
  if (!this.paymentAttemptId) {
    this.paymentAttemptId = `ATT_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  }
  if (this.collectionId) return;
  try {
    const counter = await Counter.findOneAndUpdate(
      { _id: "rider-collection-id" },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
    );
    const seqNum = 10000 + Number(counter?.seq || 1);
    this.collectionId = `ZCOL${seqNum}`;
  } catch {
    this.collectionId = `ZCOL${Date.now().toString().slice(-6)}`;
  }
});

const RiderPaymentCollection =
  mongoose.models.RiderPaymentCollection ||
  mongoose.model("RiderPaymentCollection", RiderPaymentCollectionSchema);

export default RiderPaymentCollection;
