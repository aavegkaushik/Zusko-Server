import mongoose from "mongoose";

const PriceValidationLogSchema = new mongoose.Schema(
  {
    quoteId: { type: String, default: "", index: true },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    stage: {
      type: String,
      enum: [
        "CHECKOUT_QUOTE",
        "PAYMENT_CREATE_ORDER",
        "ORDER_CREATE",
        "PAYMENT_VERIFY",
        "PAYMENT_WEBHOOK",
      ],
      required: true,
      index: true,
    },
    action: {
      type: String,
      enum: [
        "BLOCKED_PRICE_CHANGED",
        "BLOCKED_QUOTE_EXPIRED",
        "POST_PAYMENT_REFUNDED",
        "POST_PAYMENT_MANUAL_RECONCILIATION",
      ],
      required: true,
      index: true,
    },
    previousTotal: { type: Number, default: 0 },
    latestTotal: { type: Number, default: 0 },
    changedItemsCount: { type: Number, default: 0 },
    changedItems: { type: [mongoose.Schema.Types.Mixed], default: [] },
    changedCharges: { type: [mongoose.Schema.Types.Mixed], default: [] },
    razorpayOrderId: { type: String, default: "" },
    razorpayPaymentId: { type: String, default: "" },
    refundId: { type: String, default: "" },
    details: { type: String, default: "" },
  },
  {
    timestamps: true,
    collection: "price_validation_logs",
  }
);

PriceValidationLogSchema.index({ createdAt: -1 });

const PriceValidationLog =
  mongoose.models.PriceValidationLog ||
  mongoose.model("PriceValidationLog", PriceValidationLogSchema);

export default PriceValidationLog;
