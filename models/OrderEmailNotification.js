import mongoose from "mongoose";

const EVENT_TYPES = ["ORDER_DELIVERED", "CUSTOMER_CANCELLED", "ADMIN_CANCELLED"];
const STATUS_ENUM = ["pending", "sent", "failed"];
const ACTOR_ENUM = ["system", "rider", "customer", "admin", "company"];

const OrderEmailNotificationSchema = new mongoose.Schema(
  {
    eventKey: {
      type: String,
      required: true,
      unique: true,
      index: true,
      trim: true,
    },
    eventType: {
      type: String,
      enum: EVENT_TYPES,
      required: true,
      index: true,
    },
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      required: true,
      index: true,
    },
    orderNumber: {
      type: String,
      default: "",
      index: true,
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    email: {
      type: String,
      default: "",
      lowercase: true,
      trim: true,
    },
    actor: {
      type: String,
      enum: ACTOR_ENUM,
      default: "system",
    },
    status: {
      type: String,
      enum: STATUS_ENUM,
      default: "pending",
      index: true,
    },
    attempts: {
      type: Number,
      default: 0,
      min: 0,
    },
    maxAttempts: {
      type: Number,
      default: 4,
      min: 1,
    },
    nextRetryAt: {
      type: Date,
      default: null,
      index: true,
    },
    provider: {
      type: String,
      default: "",
    },
    providerMessageId: {
      type: String,
      default: "",
    },
    providerResponse: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    invoiceAttached: {
      type: Boolean,
      default: false,
    },
    invoiceUrl: {
      type: String,
      default: "",
    },
    invoiceKey: {
      type: String,
      default: "",
    },
    lastError: {
      type: String,
      default: "",
    },
    sentAt: {
      type: Date,
      default: null,
    },
    lockedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: { createdAt: "createdAt", updatedAt: "updatedAt" },
    collection: "order_email_notifications",
  }
);

OrderEmailNotificationSchema.index({ orderId: 1, eventType: 1 });
OrderEmailNotificationSchema.index({ status: 1, nextRetryAt: 1 });

export { EVENT_TYPES as ORDER_EMAIL_EVENT_TYPES };

export default
  mongoose.models.OrderEmailNotification ||
  mongoose.model("OrderEmailNotification", OrderEmailNotificationSchema);
