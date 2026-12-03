import mongoose from "mongoose";
import Counter from "./Counter.js";

const { Schema } = mongoose;

export const SUPPORT_TICKET_CATEGORIES = [
  "ORDER_ISSUE",
  "PAYMENT_QR",
  "SHIFT_SLOT",
  "CUSTOMER_UNREACHABLE",
  "APP_TECHNICAL",
  "OTHER",
];

export const SUPPORT_TICKET_STATUSES = [
  "OPEN",
  "IN_PROGRESS",
  "RESOLVED",
  "CLOSED",
];

const RiderSupportTicketSchema = new Schema(
  {
    ticketId: {
      type: String,
      unique: true,
      index: true,
      trim: true,
    },

    riderId: {
      type: Schema.Types.ObjectId,
      ref: "Rider",
      required: true,
      index: true,
    },

    riderCode: {
      type: String,
      required: true,
      trim: true,
    },

    category: {
      type: String,
      enum: SUPPORT_TICKET_CATEGORIES,
      default: "OTHER",
    },

    orderId: {
      type: String,
      default: "",
      trim: true,
      maxlength: 64,
    },

    subject: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },

    message: {
      type: String,
      required: true,
      trim: true,
      maxlength: 1000,
    },

    status: {
      type: String,
      enum: SUPPORT_TICKET_STATUSES,
      default: "OPEN",
      index: true,
    },
  },
  {
    timestamps: true,
    collection: "ridersupporttickets",
  }
);

RiderSupportTicketSchema.index({ riderId: 1, createdAt: -1 });

RiderSupportTicketSchema.pre("save", async function () {
  if (this.ticketId) return;
  try {
    const counter = await Counter.findOneAndUpdate(
      { _id: "rider-support-ticket-id" },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
    );
    const seqNum = 10000 + Number(counter?.seq || 1);
    this.ticketId = `ZTKT${seqNum}`;
  } catch {
    this.ticketId = `ZTKT${Date.now().toString().slice(-6)}`;
  }
});

const RiderSupportTicket =
  mongoose.models.RiderSupportTicket ||
  mongoose.model("RiderSupportTicket", RiderSupportTicketSchema);

export default RiderSupportTicket;
