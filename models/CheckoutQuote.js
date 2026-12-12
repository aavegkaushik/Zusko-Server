import mongoose from "mongoose";

const { Schema } = mongoose;

const QuotedItemSchema = new Schema(
  {
    pricingId: {
      type: Schema.Types.ObjectId,
      ref: "Pricing",
      required: true,
    },
    itemKey: { type: String, required: true },
    name: { type: String, required: true },
    service: { type: String, required: true },
    category: { type: String, default: "" },
    variant: { type: String, default: "" },
    careLevel: {
      type: String,
      enum: ["regular", "premium"],
      default: "regular",
    },
    qty: { type: Number, required: true, min: 1 },
    originalPrice: { type: Number, required: true, min: 0 },
    discountPercentage: { type: Number, default: 0, min: 0 },
    discountAmount: { type: Number, default: 0, min: 0 },
    finalPrice: { type: Number, required: true, min: 0 },
    lineTotal: { type: Number, required: true, min: 0 },
    originalLineTotal: { type: Number, required: true, min: 0 },
    appliedPromotionId: {
      type: Schema.Types.ObjectId,
      ref: "Promotion",
      default: null,
    },
    appliedPromotionName: { type: String, default: "" },
    pricingUpdatedAt: { type: Date, default: null },
  },
  { _id: false }
);

const CheckoutQuoteSchema = new Schema(
  {
    quoteId: {
      type: String,
      required: true,
      unique: true,
      index: true,
      trim: true,
    },
    customerId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    pricingVersionHash: {
      type: String,
      required: true,
      index: true,
    },
    status: {
      type: String,
      enum: [
        "ACTIVE",
        "PAYMENT_INITIATED",
        "PAYMENT_CAPTURED_PRICE_MISMATCH",
        "CONSUMED",
        "EXPIRED",
        "SUPERSEDED",
        "CANCELLED",
      ],
      default: "ACTIVE",
      index: true,
    },
    expiresAt: {
      type: Date,
      required: true,
      index: true,
    },
    items: {
      type: [QuotedItemSchema],
      default: [],
    },
    pricingSummary: {
      originalTotal: { type: Number, required: true, default: 0 },
      promotionalDiscount: { type: Number, default: 0 },
      discountedSubtotal: { type: Number, required: true, default: 0 },
      deliveryFee: { type: Number, default: 0 },
      roadDistanceKm: { type: Number, default: 0 },
      deliveryRatePerKm: { type: Number, default: 4.72 },
      freeDeliveryThreshold: { type: Number, default: 499 },
      handlingFee: { type: Number, default: 15 },
      customSlotFee: { type: Number, default: 0 },
      couponCode: { type: String, default: "" },
      couponDiscount: { type: Number, default: 0 },
      finalAmount: { type: Number, required: true, min: 0 },
    },
    addressSnapshot: {
      latitude: { type: Number, default: null },
      longitude: { type: Number, default: null },
      fullAddress: { type: String, default: "" },
      pincode: { type: String, default: "" },
    },
    pickupSnapshot: {
      date: { type: String, default: "" },
      time: { type: String, default: "" },
      isCustomSlot: { type: Boolean, default: false },
    },
    razorpayOrderId: {
      type: String,
      default: null,
      index: true,
    },
    razorpayOrderAmountPaise: {
      type: Number,
      default: 0,
    },
    razorpayOrderCurrency: {
      type: String,
      default: "INR",
    },
    paymentInitiatedAt: {
      type: Date,
      default: null,
    },
    processingLockUntil: {
      type: Date,
      default: null,
    },
    consumedOrderId: {
      type: Schema.Types.ObjectId,
      ref: "Order",
      default: null,
    },
    reconciliation: {
      status: {
        type: String,
        enum: [
          "NONE",
          "REFUND_INITIATED",
          "REFUNDED",
          "REFUND_FAILED",
          "MANUAL_REVIEW",
        ],
        default: "NONE",
      },
      razorpayPaymentId: { type: String, default: "" },
      paidAmountPaise: { type: Number, default: 0 },
      expectedAmountPaise: { type: Number, default: 0 },
      refundId: { type: String, default: "" },
      reason: { type: String, default: "" },
      detectedAt: { type: Date, default: null },
      resolvedAt: { type: Date, default: null },
    },
  },
  {
    timestamps: true,
    collection: "checkout_quotes",
  }
);

CheckoutQuoteSchema.index({ customerId: 1, status: 1, createdAt: -1 });

const CheckoutQuote =
  mongoose.models.CheckoutQuote ||
  mongoose.model("CheckoutQuote", CheckoutQuoteSchema);

export default CheckoutQuote;
