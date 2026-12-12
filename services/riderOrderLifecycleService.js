import mongoose from "mongoose";
import Rider from "../models/Rider.js";
import RiderSlotAssignment from "../models/RiderSlotAssignment.js";
import RiderOrderTask from "../models/RiderOrderTask.js";
import RiderPaymentCollection from "../models/RiderPaymentCollection.js";
import Order from "../models/order.model.js";
import { delCache, delCachePattern } from "../utils/cache.js";
import { logRiderActivity } from "./riderAuditService.js";
import { ensureLinkedDeliveryPartner } from "./riderPartnerBridge.js";
import { emitLogisticsEvent } from "../socket/riderSocket.js";
import { isOrderCopEligible } from "./riderPaymentService.js";
import { assertOrderReadyForPickupCompletion } from "./garmentInspectionService.js";
import {
  ORDER_EMAIL_EVENTS,
  dispatchOrderLifecycleEmailAsync,
} from "./orderEmailNotificationService.js";

function createHttpError(statusCode, code, message, details = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (details) err.details = details;
  return err;
}

export async function resolveTaskForRider(taskIdentifier, riderObjectId) {
  if (!taskIdentifier) {
    throw createHttpError(400, "TASK_ID_REQUIRED", "taskId is required.");
  }
  const raw = String(taskIdentifier).trim();
  let task = null;
  if (mongoose.isValidObjectId(raw)) {
    task = await RiderOrderTask.findById(raw);
  }
  if (!task) {
    task = await RiderOrderTask.findOne({ taskId: raw });
  }
  if (!task) {
    throw createHttpError(404, "TASK_NOT_FOUND", "Rider task not found.");
  }

  if (riderObjectId && String(task.riderId) !== String(riderObjectId)) {
    throw createHttpError(
      403,
      "FORBIDDEN_TASK_ACCESS",
      "You are not assigned to this task."
    );
  }

  return task;
}

async function syncRiderAvailabilityAfterTaskChange(rider) {
  const remainingInProgress = await RiderOrderTask.countDocuments({
    riderId: rider._id,
    taskStatus: { $in: ["STARTED", "ARRIVED"] },
  });

  const nextAvailability =
    remainingInProgress > 0
      ? "ON_TASK"
      : rider.currentShift?.isActive
      ? "AVAILABLE"
      : "OFF_SHIFT";

  if (rider.availabilityStatus !== nextAvailability) {
    rider.availabilityStatus = nextAvailability;
    await rider.save();
  }
  await ensureLinkedDeliveryPartner(rider);
}

async function refreshAssignmentLifecycle(assignmentId) {
  if (!assignmentId) return;
  const remainingOpen = await RiderOrderTask.countDocuments({
    assignmentId,
    taskStatus: { $in: ["ASSIGNED", "ACCEPTED", "STARTED", "ARRIVED"] },
  });

  const startedAny = await RiderOrderTask.countDocuments({
    assignmentId,
    taskStatus: { $in: ["ACCEPTED", "STARTED", "ARRIVED", "COMPLETED"] },
  });

  if (remainingOpen === 0) {
    await RiderSlotAssignment.updateOne(
      { _id: assignmentId, status: { $in: ["SCHEDULED", "ACTIVE"] } },
      { $set: { status: "COMPLETED", completedAt: new Date() } }
    );
  } else if (startedAny > 0) {
    await RiderSlotAssignment.updateOne(
      { _id: assignmentId, status: "SCHEDULED" },
      { $set: { status: "ACTIVE", startedAt: new Date() } }
    );
  }
}

export async function transitionTaskAccept({ taskIdentifier, rider, location = {}, req = null }) {
  const existing = await resolveTaskForRider(taskIdentifier, rider._id);

  if (existing.taskStatus !== "ASSIGNED") {
    throw createHttpError(
      409,
      "INVALID_TASK_TRANSITION",
      `Cannot accept task from status '${existing.taskStatus}'. Expected 'ASSIGNED'.`
    );
  }

  const now = new Date();
  const update = {
    $set: {
      taskStatus: "ACCEPTED",
      acceptedAt: now,
    },
  };
  if (typeof location?.latitude === "number") {
    update.$set["location.latitude"] = location.latitude;
  }
  if (typeof location?.longitude === "number") {
    update.$set["location.longitude"] = location.longitude;
  }

  const updatedTask = await RiderOrderTask.findOneAndUpdate(
    {
      _id: existing._id,
      riderId: rider._id,
      taskStatus: "ASSIGNED",
    },
    update,
    { new: true }
  );

  if (!updatedTask) {
    throw createHttpError(
      409,
      "TASK_TRANSITION_CONFLICT",
      "Task status changed concurrently. Please refresh and try again."
    );
  }

  // Preserve existing Order STATUS_ENUM while logging Rider pickup acceptance
  if (updatedTask.operationType === "PICKUP") {
    await Order.updateOne(
      {
        _id: updatedTask.orderId,
        status: { $in: ["pending", "accepted"] },
      },
      {
        $set: { status: "accepted", acceptedAt: now },
        $push: {
          history: {
            status: "accepted",
            changedAt: now,
            note: `Pickup accepted by Rider ${rider.name} (${rider.riderId})`,
          },
        },
      }
    );
    await delCache(`tracking:${String(updatedTask.orderId)}`);
  }

  await refreshAssignmentLifecycle(updatedTask.assignmentId);

  await logRiderActivity({
    riderId: rider._id,
    actorType: "RIDER",
    actorId: rider._id,
    action: "TASK_ACCEPTED",
    entityType: "TASK",
    entityId: updatedTask.taskId,
    orderId: updatedTask.orderId,
    taskId: updatedTask._id,
    assignmentId: updatedTask.assignmentId,
    message: `Accepted ${updatedTask.operationType} task ${updatedTask.taskId} for Order ${updatedTask.orderNumber}.`,
    req,
  });

  emitLogisticsEvent({
    riderObjectId: rider._id,
    taskObjectId: updatedTask._id,
    adminEvent: "task:accepted",
    taskEvent: "task:accepted",
    payload: {
      taskId: updatedTask.taskId,
      taskObjectId: String(updatedTask._id),
      orderId: String(updatedTask.orderId),
      orderNumber: updatedTask.orderNumber,
      operationType: updatedTask.operationType,
      riderId: rider.riderId,
      riderName: rider.name,
    },
  });

  return updatedTask;
}

export async function transitionTaskStart({ taskIdentifier, rider, location = {}, req = null }) {
  const existing = await resolveTaskForRider(taskIdentifier, rider._id);

  if (existing.taskStatus !== "ACCEPTED") {
    throw createHttpError(
      409,
      "INVALID_TASK_TRANSITION",
      `Cannot start task from status '${existing.taskStatus}'. Task must be ACCEPTED first.`
    );
  }

  const order = await Order.findById(existing.orderId);
  if (!order) {
    throw createHttpError(404, "ORDER_NOT_FOUND", "Linked order no longer exists.");
  }
  if (order.status === "cancelled") {
    throw createHttpError(409, "ORDER_CANCELLED", "Cannot start task for a cancelled order.");
  }

  const now = new Date();
  const update = {
    $set: {
      taskStatus: "STARTED",
      startedAt: now,
    },
  };
  if (typeof location?.latitude === "number") {
    update.$set["location.latitude"] = location.latitude;
  }
  if (typeof location?.longitude === "number") {
    update.$set["location.longitude"] = location.longitude;
  }

  const updatedTask = await RiderOrderTask.findOneAndUpdate(
    {
      _id: existing._id,
      riderId: rider._id,
      taskStatus: "ACCEPTED",
    },
    update,
    { new: true }
  );

  if (!updatedTask) {
    throw createHttpError(
      409,
      "TASK_TRANSITION_CONFLICT",
      "Task status changed concurrently."
    );
  }

  const linkedPartner = await ensureLinkedDeliveryPartner(rider);

  // Sync Delivery out-for-delivery lifecycle cleanly
  if (
    updatedTask.operationType === "DELIVERY" &&
    order.status === "ready-for-delivery"
  ) {
    const partnerSubdoc = linkedPartner
      ? {
          partnerId: linkedPartner._id,
          assignedAt: order.deliveryPartner?.assignedAt || now,
          status: "on-the-way",
        }
      : order.deliveryPartner;

    await Order.updateOne(
      { _id: order._id, status: "ready-for-delivery" },
      {
        $set: {
          status: "out-for-delivery",
          outForDeliveryAt: now,
          ...(partnerSubdoc ? { deliveryPartner: partnerSubdoc } : {}),
        },
        $push: {
          history: {
            status: "out-for-delivery",
            changedAt: now,
            note: `Out for delivery with Rider ${rider.name} (${rider.riderId})`,
          },
        },
      }
    );
    await Promise.allSettled([
      delCache(`tracking:${String(order._id)}`),
      delCachePattern("orders:*"),
    ]);
  }

  await syncRiderAvailabilityAfterTaskChange(rider);
  await refreshAssignmentLifecycle(updatedTask.assignmentId);

  await logRiderActivity({
    riderId: rider._id,
    actorType: "RIDER",
    actorId: rider._id,
    action: "TASK_STARTED",
    entityType: "TASK",
    entityId: updatedTask.taskId,
    orderId: updatedTask.orderId,
    taskId: updatedTask._id,
    assignmentId: updatedTask.assignmentId,
    message: `Started ${updatedTask.operationType} trip for Order ${updatedTask.orderNumber}.`,
    req,
  });

  emitLogisticsEvent({
    riderObjectId: rider._id,
    taskObjectId: updatedTask._id,
    adminEvent: "task:started",
    taskEvent: "task:started",
    payload: {
      taskId: updatedTask.taskId,
      taskObjectId: String(updatedTask._id),
      orderId: String(updatedTask.orderId),
      orderNumber: updatedTask.orderNumber,
      operationType: updatedTask.operationType,
      riderId: rider.riderId,
      riderName: rider.name,
    },
  });

  return updatedTask;
}

export async function transitionTaskArrive({ taskIdentifier, rider, location = {}, req = null }) {
  const existing = await resolveTaskForRider(taskIdentifier, rider._id);

  if (existing.taskStatus !== "STARTED") {
    throw createHttpError(
      409,
      "INVALID_TASK_TRANSITION",
      `Cannot mark arrival from status '${existing.taskStatus}'. Task must be STARTED first.`
    );
  }

  const now = new Date();
  const update = {
    $set: {
      taskStatus: "ARRIVED",
      arrivedAt: now,
    },
  };
  if (typeof location?.latitude === "number") {
    update.$set["location.latitude"] = location.latitude;
  }
  if (typeof location?.longitude === "number") {
    update.$set["location.longitude"] = location.longitude;
  }

  const updatedTask = await RiderOrderTask.findOneAndUpdate(
    {
      _id: existing._id,
      riderId: rider._id,
      taskStatus: "STARTED",
    },
    update,
    { new: true }
  );

  if (!updatedTask) {
    throw createHttpError(
      409,
      "TASK_TRANSITION_CONFLICT",
      "Task status changed concurrently."
    );
  }

  await logRiderActivity({
    riderId: rider._id,
    actorType: "RIDER",
    actorId: rider._id,
    action: "TASK_ARRIVED",
    entityType: "TASK",
    entityId: updatedTask.taskId,
    orderId: updatedTask.orderId,
    taskId: updatedTask._id,
    assignmentId: updatedTask.assignmentId,
    message: `Arrived at customer location for ${updatedTask.operationType} task ${updatedTask.taskId}.`,
    req,
  });

  emitLogisticsEvent({
    riderObjectId: rider._id,
    taskObjectId: updatedTask._id,
    adminEvent: "task:arrived",
    taskEvent: "task:arrived",
    payload: {
      taskId: updatedTask.taskId,
      taskObjectId: String(updatedTask._id),
      orderId: String(updatedTask.orderId),
      orderNumber: updatedTask.orderNumber,
      operationType: updatedTask.operationType,
      riderId: rider.riderId,
    },
  });

  return updatedTask;
}

export async function transitionTaskComplete({
  taskIdentifier,
  rider,
  proofImages = [],
  confirmationDetails = {},
  req = null,
}) {
  const existing = await resolveTaskForRider(taskIdentifier, rider._id);

  if (existing.taskStatus !== "ARRIVED") {
    throw createHttpError(
      409,
      "INVALID_TASK_TRANSITION",
      `Cannot complete task from status '${existing.taskStatus}'. Rider must mark arrival (ARRIVED) before completing.`
    );
  }

  const order = await Order.findById(existing.orderId);
  if (!order) {
    throw createHttpError(404, "ORDER_NOT_FOUND", "Linked order no longer exists.");
  }
  if (order.status === "cancelled") {
    throw createHttpError(409, "ORDER_CANCELLED", "Cannot complete task for a cancelled order.");
  }

  // Mandatory Garment-Wise Pickup Photography Gate (applies to both Prepaid & COP PICKUP tasks)
  let inspectionSummary = null;
  if (existing.operationType === "PICKUP") {
    inspectionSummary = await assertOrderReadyForPickupCompletion({
      order,
      task: existing,
    });
  }

  let verifiedCollection = null;
  const requiresPaymentAtThisTask =
    Number(order.total || 0) > 0 &&
    (existing.operationType === "DELIVERY" ||
      (existing.operationType === "PICKUP" && isOrderCopEligible(order)));

  // Payment Gate:
  // - DELIVERY tasks require payment settlement for any unpaid balance
  // - PICKUP tasks require payment settlement ONLY for Cash-on-Pickup (COP) orders; prepaid orders continue unchanged
  if (requiresPaymentAtThisTask) {
    const orderPaid =
      String(order.payment?.status || "").toLowerCase() === "paid";

    verifiedCollection = await RiderPaymentCollection.findOne({
      orderId: order._id,
      collectionStatus: "COLLECTED",
      verificationStatus: { $in: ["WEBHOOK_VERIFIED", "CASH_RECORDED"] },
    }).lean();

    if (!orderPaid && !verifiedCollection) {
      const isPickupCop = existing.operationType === "PICKUP";
      throw createHttpError(
        402,
        isPickupCop ? "COP_PAYMENT_REQUIRED" : "PAYMENT_COLLECTION_REQUIRED",
        isPickupCop
          ? "Cash on Pickup (COP) payment must be verified (Razorpay QR webhook or physical Cash confirmation) before completing pickup."
          : "Order payment must be verified (Razorpay QR webhook or recorded Cash collection) before completing delivery."
      );
    }
  }

  const now = new Date();
  const cleanProofImages = Array.isArray(proofImages)
    ? proofImages.map((s) => String(s).trim()).filter(Boolean).slice(0, 10)
    : [];

  // Atomic guard ensures duplicate concurrent completion calls fail safely
  const updatedTask = await RiderOrderTask.findOneAndUpdate(
    {
      _id: existing._id,
      riderId: rider._id,
      taskStatus: "ARRIVED",
    },
    {
      $set: {
        taskStatus: "COMPLETED",
        completedAt: now,
        proofImages:
          cleanProofImages.length > 0 ? cleanProofImages : existing.proofImages,
        confirmationDetails:
          confirmationDetails && typeof confirmationDetails === "object"
            ? confirmationDetails
            : {},
      },
    },
    { new: true }
  );

  if (!updatedTask) {
    throw createHttpError(
      409,
      "TASK_ALREADY_COMPLETED_OR_CONFLICT",
      "Task was already completed or updated concurrently."
    );
  }

  const linkedPartner = await ensureLinkedDeliveryPartner(rider);

  if (updatedTask.operationType === "PICKUP") {
    await Order.updateOne(
      { _id: order._id, status: { $ne: "cancelled" } },
      {
        $set: {
          status: "picked-up",
          pickedUpAt: now,
          ...(linkedPartner
            ? {
                pickupPartner: {
                  partnerId: linkedPartner._id,
                  assignedAt: order.pickupPartner?.assignedAt || now,
                  assignedBy: order.pickupPartner?.assignedBy || null,
                  status: "completed",
                  pickedUpAt: now,
                },
              }
            : {}),
        },
        $push: {
          history: {
            status: "picked-up",
            changedAt: now,
            note: `Laundry picked up by Rider ${rider.name} (${rider.riderId})`,
          },
        },
      }
    );
  } else {
    await Order.updateOne(
      { _id: order._id, status: { $ne: "cancelled" } },
      {
        $set: {
          status: "completed",
          completedAt: now,
          deliveredAt: now,
          ...(linkedPartner
            ? {
                deliveryPartner: {
                  partnerId: linkedPartner._id,
                  assignedAt: order.deliveryPartner?.assignedAt || now,
                  assignedBy: order.deliveryPartner?.assignedBy || null,
                  status: "completed",
                  deliveredAt: now,
                },
              }
            : {}),
        },
        $push: {
          history: {
            status: "completed",
            changedAt: now,
            note: `Order delivered and completed by Rider ${rider.name} (${rider.riderId})`,
          },
        },
      }
    );
  }

  await Promise.allSettled([
    delCache(`tracking:${String(order._id)}`),
    delCachePattern("orders:*"),
  ]);

  if (existing.operationType === "DELIVERY") {
    dispatchOrderLifecycleEmailAsync({
      eventType: ORDER_EMAIL_EVENTS.ORDER_DELIVERED,
      orderMongoId: order._id,
      orderId: order.orderId,
      actor: "rider",
    }).catch(() => {});
  }

  await syncRiderAvailabilityAfterTaskChange(rider);
  await refreshAssignmentLifecycle(updatedTask.assignmentId);

  const activityAction =
    updatedTask.operationType === "PICKUP"
      ? "PICKUP_COMPLETED"
      : "DELIVERY_COMPLETED";
  const socketEvent =
    updatedTask.operationType === "PICKUP"
      ? "pickup:completed"
      : "delivery:completed";

  await logRiderActivity({
    riderId: rider._id,
    actorType: "RIDER",
    actorId: rider._id,
    action: activityAction,
    entityType: "TASK",
    entityId: updatedTask.taskId,
    orderId: updatedTask.orderId,
    taskId: updatedTask._id,
    assignmentId: updatedTask.assignmentId,
    message: `Completed ${updatedTask.operationType} task ${updatedTask.taskId} for Order ${updatedTask.orderNumber}.`,
    metadata: {
      proofCount: updatedTask.proofImages?.length || 0,
      confirmationDetails: updatedTask.confirmationDetails,
      ...(inspectionSummary
        ? {
            garmentInspectionStatus: inspectionSummary.status,
            garmentCount: inspectionSummary.totalGarments,
            garmentPhotosCount: inspectionSummary.totalUploadedPhotos,
          }
        : {}),
      ...(verifiedCollection
        ? {
            paymentCollectionId: verifiedCollection.collectionId,
            paymentMethod: verifiedCollection.paymentMethod,
            verificationStatus: verifiedCollection.verificationStatus,
          }
        : {}),
    },
    req,
  });

  emitLogisticsEvent({
    riderObjectId: rider._id,
    taskObjectId: updatedTask._id,
    adminEvent: socketEvent,
    taskEvent: socketEvent,
    payload: {
      taskId: updatedTask.taskId,
      taskObjectId: String(updatedTask._id),
      orderId: String(updatedTask.orderId),
      orderNumber: updatedTask.orderNumber,
      operationType: updatedTask.operationType,
      completedAt: now.toISOString(),
      riderId: rider.riderId,
      riderName: rider.name,
    },
  });

  return updatedTask;
}

export async function transitionTaskFailedAttempt({
  taskIdentifier,
  rider,
  reason = "",
  notes = "",
  proofImages = [],
  req = null,
}) {
  if (!reason || !String(reason).trim()) {
    throw createHttpError(
      400,
      "FAILURE_REASON_REQUIRED",
      "A clear failure reason is required."
    );
  }

  const existing = await resolveTaskForRider(taskIdentifier, rider._id);

  if (!["ACCEPTED", "STARTED", "ARRIVED"].includes(existing.taskStatus)) {
    throw createHttpError(
      409,
      "INVALID_TASK_TRANSITION",
      `Cannot record failed attempt from status '${existing.taskStatus}'.`
    );
  }

  const now = new Date();
  const cleanProofImages = Array.isArray(proofImages)
    ? proofImages.map((s) => String(s).trim()).filter(Boolean).slice(0, 10)
    : [];

  const updatedTask = await RiderOrderTask.findOneAndUpdate(
    {
      _id: existing._id,
      riderId: rider._id,
      taskStatus: { $in: ["ACCEPTED", "STARTED", "ARRIVED"] },
    },
    {
      $set: {
        taskStatus: "FAILED",
        failedAt: now,
        failureReason: String(reason).trim(),
        ...(cleanProofImages.length > 0 ? { proofImages: cleanProofImages } : {}),
        confirmationDetails: {
          ...(existing.confirmationDetails || {}),
          failureNotes: String(notes || "").trim(),
        },
      },
      $inc: { failureAttemptCount: 1 },
    },
    { new: true }
  );

  if (!updatedTask) {
    throw createHttpError(
      409,
      "TASK_TRANSITION_CONFLICT",
      "Task status changed concurrently."
    );
  }

  const orderDoc = await Order.findById(updatedTask.orderId).select("status").lean();
  await Order.updateOne(
    { _id: updatedTask.orderId },
    {
      $push: {
        history: {
          status: orderDoc?.status || "accepted",
          changedAt: now,
          note: `${updatedTask.operationType} attempt failed by Rider ${rider.riderId}: ${String(reason).trim()}`,
        },
      },
    }
  );
  await delCache(`tracking:${String(updatedTask.orderId)}`);

  await syncRiderAvailabilityAfterTaskChange(rider);
  await refreshAssignmentLifecycle(updatedTask.assignmentId);

  await logRiderActivity({
    riderId: rider._id,
    actorType: "RIDER",
    actorId: rider._id,
    action: "TASK_FAILED",
    entityType: "TASK",
    entityId: updatedTask.taskId,
    orderId: updatedTask.orderId,
    taskId: updatedTask._id,
    assignmentId: updatedTask.assignmentId,
    message: `Marked ${updatedTask.operationType} task ${updatedTask.taskId} as failed: ${String(reason).trim()}`,
    metadata: { reason: String(reason).trim(), notes: String(notes || "").trim() },
    req,
  });

  emitLogisticsEvent({
    riderObjectId: rider._id,
    taskObjectId: updatedTask._id,
    adminEvent: "task:failed",
    taskEvent: "task:failed",
    payload: {
      taskId: updatedTask.taskId,
      taskObjectId: String(updatedTask._id),
      orderId: String(updatedTask.orderId),
      orderNumber: updatedTask.orderNumber,
      operationType: updatedTask.operationType,
      reason: updatedTask.failureReason,
      riderId: rider.riderId,
      riderName: rider.name,
    },
  });

  return updatedTask;
}
