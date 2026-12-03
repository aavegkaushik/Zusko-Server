import mongoose from "mongoose";
import Counter from "./Counter.js";

const { Schema } = mongoose;

export const ASSIGNMENT_OPERATION_TYPES = ["PICKUP", "DELIVERY", "BOTH"];
export const ASSIGNMENT_STATUSES = [
  "SCHEDULED",
  "ACTIVE",
  "COMPLETED",
  "CANCELLED",
];

const RiderSlotAssignmentSchema = new Schema(
  {
    assignmentId: {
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

    date: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },

    slotId: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },

    slotLabel: {
      type: String,
      default: "",
      trim: true,
    },

    operationType: {
      type: String,
      enum: ASSIGNMENT_OPERATION_TYPES,
      required: true,
    },

    status: {
      type: String,
      enum: ASSIGNMENT_STATUSES,
      default: "SCHEDULED",
      index: true,
    },

    assignedBy: {
      type: Schema.Types.ObjectId,
      default: null,
    },

    assignedAt: {
      type: Date,
      default: Date.now,
    },

    startedAt: {
      type: Date,
      default: null,
    },

    completedAt: {
      type: Date,
      default: null,
    },

    cancelledAt: {
      type: Date,
      default: null,
    },

    cancelledReason: {
      type: String,
      default: "",
    },

    reassignedFromAssignmentId: {
      type: Schema.Types.ObjectId,
      ref: "RiderSlotAssignment",
      default: null,
    },

    idempotencyKey: {
      type: String,
      default: undefined,
      sparse: true,
      unique: true,
    },

    taskSummary: {
      totalTasks: { type: Number, default: 0 },
      pickupTasks: { type: Number, default: 0 },
      deliveryTasks: { type: Number, default: 0 },
    },

    notes: {
      type: String,
      default: "",
    },
  },
  {
    timestamps: true,
    collection: "riderslotassignments",
  }
);

RiderSlotAssignmentSchema.index({ riderId: 1, date: 1, slotId: 1 });
RiderSlotAssignmentSchema.index({ date: 1, slotId: 1, operationType: 1, status: 1 });
RiderSlotAssignmentSchema.index({ status: 1, date: -1 });
// Prevent duplicate concurrent active/scheduled slot allocations for the same rider/date/slot/op
RiderSlotAssignmentSchema.index(
  { riderId: 1, date: 1, slotId: 1, operationType: 1 },
  {
    unique: true,
    partialFilterExpression: {
      status: { $in: ["SCHEDULED", "ACTIVE"] },
    },
  }
);

RiderSlotAssignmentSchema.pre("save", async function () {
  if (this.assignmentId) return;
  try {
    const counter = await Counter.findOneAndUpdate(
      { _id: "rider-assignment-id" },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
    );
    const seqNum = 10000 + Number(counter?.seq || 1);
    this.assignmentId = `ZSA${seqNum}`;
  } catch {
    this.assignmentId = `ZSA${Date.now().toString().slice(-6)}`;
  }
});

const RiderSlotAssignment =
  mongoose.models.RiderSlotAssignment ||
  mongoose.model("RiderSlotAssignment", RiderSlotAssignmentSchema);

export default RiderSlotAssignment;
