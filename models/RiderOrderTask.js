import mongoose from "mongoose";
import Counter from "./Counter.js";

const { Schema } = mongoose;

export const TASK_OPERATION_TYPES = ["PICKUP", "DELIVERY"];
export const TASK_STATUSES = [
  "ASSIGNED",
  "ACCEPTED",
  "STARTED",
  "ARRIVED",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "REASSIGNED",
];

const ACTIVE_OR_COMPLETED_TASK_STATUSES = [
  "ASSIGNED",
  "ACCEPTED",
  "STARTED",
  "ARRIVED",
  "COMPLETED",
];

const ReassignmentEntrySchema = new Schema(
  {
    fromRiderId: { type: Schema.Types.ObjectId, ref: "Rider", default: null },
    toRiderId: { type: Schema.Types.ObjectId, ref: "Rider", default: null },
    fromAssignmentId: {
      type: Schema.Types.ObjectId,
      ref: "RiderSlotAssignment",
      default: null,
    },
    toAssignmentId: {
      type: Schema.Types.ObjectId,
      ref: "RiderSlotAssignment",
      default: null,
    },
    reassignedBy: { type: Schema.Types.ObjectId, default: null },
    reassignedAt: { type: Date, default: Date.now },
    reason: { type: String, default: "" },
  },
  { _id: false }
);

const RiderOrderTaskSchema = new Schema(
  {
    taskId: {
      type: String,
      unique: true,
      index: true,
      trim: true,
    },

    orderId: {
      type: Schema.Types.ObjectId,
      ref: "Order",
      required: true,
      index: true,
    },

    orderNumber: {
      type: String,
      default: "",
      index: true,
    },

    riderId: {
      type: Schema.Types.ObjectId,
      ref: "Rider",
      required: true,
      index: true,
    },

    assignmentId: {
      type: Schema.Types.ObjectId,
      ref: "RiderSlotAssignment",
      default: null,
      index: true,
    },

    operationType: {
      type: String,
      enum: TASK_OPERATION_TYPES,
      required: true,
      index: true,
    },

    taskStatus: {
      type: String,
      enum: TASK_STATUSES,
      default: "ASSIGNED",
      index: true,
    },

    scheduledDate: {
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

    acceptedAt: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    arrivedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    failedAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },

    failureReason: { type: String, default: "" },
    failureAttemptCount: { type: Number, default: 0 },

    proofImages: {
      type: [String],
      default: [],
    },

    confirmationDetails: {
      type: Schema.Types.Mixed,
      default: {},
    },

    location: {
      latitude: { type: Number, default: null },
      longitude: { type: Number, default: null },
      fullAddress: { type: String, default: "" },
      landmark: { type: String, default: "" },
      city: { type: String, default: "" },
      pincode: { type: String, default: "" },
    },

    reassignmentHistory: {
      type: [ReassignmentEntrySchema],
      default: [],
    },
  },
  {
    timestamps: true,
    collection: "riderordertasks",
  }
);

RiderOrderTaskSchema.index({ riderId: 1, taskStatus: 1, scheduledDate: 1 });
RiderOrderTaskSchema.index({ assignmentId: 1, operationType: 1, taskStatus: 1 });
RiderOrderTaskSchema.index({ scheduledDate: 1, slotId: 1, operationType: 1 });
// Critical concurrency & business integrity guard:
// Ensures each order has AT MOST ONE live or completed PICKUP task, and AT MOST ONE live or completed DELIVERY task.
// Cancelled/Reassigned/Failed tasks are excluded so legitimate retries or reassignments succeed atomically.
RiderOrderTaskSchema.index(
  { orderId: 1, operationType: 1 },
  {
    unique: true,
    partialFilterExpression: {
      taskStatus: { $in: ACTIVE_OR_COMPLETED_TASK_STATUSES },
    },
  }
);

RiderOrderTaskSchema.pre("save", async function () {
  if (this.taskId) return;
  try {
    const counter = await Counter.findOneAndUpdate(
      { _id: "rider-task-id" },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
    );
    const seqNum = 10000 + Number(counter?.seq || 1);
    this.taskId = `ZTSK${seqNum}`;
  } catch {
    this.taskId = `ZTSK${Date.now().toString().slice(-6)}`;
  }
});

const RiderOrderTask =
  mongoose.models.RiderOrderTask ||
  mongoose.model("RiderOrderTask", RiderOrderTaskSchema);

export default RiderOrderTask;
