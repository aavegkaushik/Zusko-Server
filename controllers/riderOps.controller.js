import mongoose from "mongoose";
import cloudinary, {
  syncCloudinaryConfig,
  uploadBufferViaCloudinaryFetch,
} from "../config/cloudinary.js";
import { isCloudflareWorker } from "../utils/runtime.js";
import Rider from "../models/Rider.js";
import RiderSlotAssignment from "../models/RiderSlotAssignment.js";
import RiderOrderTask from "../models/RiderOrderTask.js";
import RiderPaymentCollection from "../models/RiderPaymentCollection.js";
import RiderActivityLog from "../models/RiderActivityLog.js";
import RiderSupportTicket, {
  SUPPORT_TICKET_CATEGORIES,
} from "../models/RiderSupportTicket.js";
import Order from "../models/order.model.js";
import { STANDARD_SLOTS, toISTDateString } from "../utils/slotConfig.js";
import { logRiderActivity } from "../services/riderAuditService.js";
import { ensureLinkedDeliveryPartner } from "../services/riderPartnerBridge.js";
import {
  resolveTaskForRider,
  transitionTaskAccept,
  transitionTaskStart,
  transitionTaskArrive,
  transitionTaskComplete,
  transitionTaskFailedAttempt,
} from "../services/riderOrderLifecycleService.js";
import {
  isOrderCopEligible,
  getOrderPayableBreakdown,
  generateRiderPaymentQr,
  getPaymentCollectionStatus,
  recordRiderCashCollection,
} from "../services/riderPaymentService.js";
import {
  initializePickupGarments,
  getPickupInspectionForRider,
  uploadGarmentPhoto,
  getGarmentPhotosForRider,
  updateGarmentNotesForRider,
  deleteGarmentPhotoForRider,
} from "../services/garmentInspectionService.js";
import { emitLogisticsEvent } from "../socket/riderSocket.js";
import { sanitizeRider } from "./riderAuth.controller.js";

function parsePagination(query) {
  const page = Math.max(1, parseInt(query?.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query?.limit, 10) || 20));
  const skip = (page - 1) * limit;
  return { page, limit, skip };
}

function handleServiceError(res, err, fallbackMsg) {
  if (err?.statusCode) {
    return res.status(err.statusCode).json({
      success: false,
      code: err.code || "OPERATIONAL_ERROR",
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
  }
  return res.status(500).json({
    success: false,
    message: err?.message || fallbackMsg,
  });
}

function formatHour12(hour) {
  if (!Number.isFinite(hour)) return "";
  const normalized = ((hour % 24) + 24) % 24;
  const suffix = normalized >= 12 ? "PM" : "AM";
  const h12 = normalized % 12 === 0 ? 12 : normalized % 12;
  return `${String(h12).padStart(2, "0")}:00 ${suffix}`;
}

function formatSlotForRider(slotDoc, statsMap = new Map()) {
  const slotDef = STANDARD_SLOTS.find((s) => s.slotId === slotDoc.slotId);
  const stats = statsMap.get(String(slotDoc._id)) || {
    total: 0,
    completed: 0,
    pending: 0,
  };
  const startTime =
    slotDef && slotDef.slotId !== "SLOT_CUSTOM"
      ? formatHour12(slotDef.startHour)
      : "";
  const endTime =
    slotDef && slotDef.slotId !== "SLOT_CUSTOM"
      ? formatHour12(slotDef.endHour)
      : "";

  return {
    ...slotDoc,
    id: slotDoc.assignmentId || String(slotDoc._id),
    startTime,
    endTime,
    timingLabel: slotDoc.slotLabel || slotDef?.label || "Custom Exact Time",
    totalAssignedTasks: stats.total,
    completedTasks: stats.completed,
    pendingTasks: stats.pending,
  };
}

const COP_RAW_METHODS = new Set([
  "COD",
  "COP",
  "CASH",
  "CASH_ON_PICKUP",
  "PAY_AT_PICKUP",
]);

function resolvePaymentEligibility(taskDoc, orderDoc, verifiedOrderMap = new Map()) {
  if (!orderDoc) {
    return {
      collectionEligible: false,
      qrEligible: false,
      cashEligible: false,
      paymentMethod: null,
      paymentStatus: "NOT_REQUIRED",
      collectionStatus: null,
      verificationStatus: null,
      reconciliationStatus: null,
      paymentPurpose: null,
      orderAmount: 0,
      discountAmount: 0,
      finalPayableAmount: 0,
      amountDue: 0,
      authorizedCashAmount: null,
      currency: "INR",
      paymentReference: null,
      paidAt: null,
      qrImageUrl: null,
      qrString: null,
      qrExpiresAt: null,
      failureReason: null,
      isCop: false,
      reason: null,
    };
  }

  const orderStatus = String(orderDoc.status || "").toLowerCase();
  const orderPayStatus = String(orderDoc.payment?.status || "pending").toLowerCase();
  const mapEntry = verifiedOrderMap.get(String(orderDoc._id)) || null;
  const existingVerified =
    mapEntry && ("verified" in mapEntry || "latest" in mapEntry)
      ? mapEntry.verified
      : mapEntry;
  const latestCol =
    mapEntry && ("latest" in mapEntry) ? mapEntry.latest : existingVerified;

  const breakdown = getOrderPayableBreakdown(orderDoc);
  const rawMethod = String(orderDoc.payment?.method || "").trim().toUpperCase();
  const isCop = Boolean(
    isOrderCopEligible(orderDoc) ||
      COP_RAW_METHODS.has(rawMethod) ||
      orderDoc.pickup?.isCop ||
      rawMethod.includes("PICKUP") ||
      existingVerified?.paymentPurpose === "COP" ||
      latestCol?.paymentPurpose === "COP"
  );

  const mappedMethod =
    existingVerified?.paymentMethod === "UPI_QR" ||
    existingVerified?.paymentMethod === "RAZORPAY_QR"
      ? "RAZORPAY_QR"
      : existingVerified?.paymentMethod === "CASH"
        ? "CASH"
        : isCop
          ? "COP"
          : rawMethod === "RAZORPAY_QR" || rawMethod === "UPI" || rawMethod === "UPI_QR"
            ? "RAZORPAY_QR"
            : rawMethod === "PREPAID"
              ? "PREPAID"
              : rawMethod === "ONLINE" || rawMethod === "RAZORPAY"
                ? "ONLINE"
                : rawMethod === "CASH"
                  ? "CASH"
                  : null;

  const amountExpected = breakdown.finalPayableAmount;
  const isCancelled = orderStatus === "cancelled";
  const isAlreadyPaid =
    orderPayStatus === "paid" ||
    Boolean(existingVerified) ||
    orderPayStatus === "refunded" ||
    amountExpected <= 0;

  if (isCancelled || isAlreadyPaid) {
    return {
      collectionEligible: false,
      qrEligible: false,
      cashEligible: false,
      paymentMethod: mappedMethod,
      paymentStatus:
        orderPayStatus === "refunded"
          ? "FAILED"
          : amountExpected <= 0 && orderPayStatus !== "paid"
            ? "NOT_REQUIRED"
            : "PAID",
      collectionStatus:
        existingVerified?.collectionStatus ||
        (orderPayStatus === "refunded" ? "REFUNDED" : orderPayStatus === "paid" ? "COLLECTED" : null),
      verificationStatus:
        existingVerified?.verificationStatus ||
        (orderPayStatus === "paid" ? "PREPAID" : null),
      reconciliationStatus: existingVerified?.reconciliationStatus || "NOT_APPLICABLE",
      paymentPurpose: existingVerified?.paymentPurpose || (isCop ? "COP" : null),
      orderAmount: breakdown.orderAmount,
      discountAmount: breakdown.discountAmount,
      finalPayableAmount: breakdown.finalPayableAmount,
      amountDue: 0,
      authorizedCashAmount: null,
      currency: "INR",
      paymentReference:
        existingVerified?.paymentReference ||
        existingVerified?.collectionId ||
        orderDoc.payment?.transactionId ||
        null,
      paidAt:
        existingVerified?.verifiedAt ||
        existingVerified?.collectedAt ||
        orderDoc.payment?.paidAt ||
        orderDoc.paidAt ||
        null,
      qrImageUrl: null,
      qrString: null,
      qrExpiresAt: null,
      failureReason:
        latestCol?.collectionStatus === "REFUND_REQUIRED" ? latestCol.failureReason || null : null,
      isCop,
      reason: isCancelled ? "Order cancelled" : null,
    };
  }

  const allowedUnpaidMethods = [
    "COD",
    "COP",
    "CASH",
    "CASH_ON_PICKUP",
    "PAY_AT_PICKUP",
    "UPI",
    "RAZORPAY_QR",
    "ONLINE",
    "",
  ];
  const methodCollectible = allowedUnpaidMethods.includes(rawMethod);
  const taskStatus = String(taskDoc?.taskStatus || "").toUpperCase();
  const taskIsActionable = !["CANCELLED", "REASSIGNED", "FAILED", "COMPLETED"].includes(
    taskStatus
  );
  const opAllowed = taskDoc?.operationType === "DELIVERY" || isCop;
  const eligible = Boolean(methodCollectible && taskIsActionable && opAllowed);

  const nowMs = Date.now();
  const isLatestPending =
    latestCol && ["QR_CREATED", "PENDING"].includes(latestCol.collectionStatus);
  const isLatestExpiredByTime =
    isLatestPending &&
    latestCol.qrExpiresAt &&
    new Date(latestCol.qrExpiresAt).getTime() <= nowMs;
  const activeQr = isLatestPending && !isLatestExpiredByTime ? latestCol : null;
  const effectiveCollectionStatus = isLatestExpiredByTime
    ? "EXPIRED"
    : latestCol?.collectionStatus || "PENDING";

  return {
    collectionEligible: eligible,
    qrEligible: eligible,
    cashEligible: eligible,
    paymentMethod: mappedMethod || "CASH",
    paymentStatus: "PENDING",
    collectionStatus: effectiveCollectionStatus,
    verificationStatus: latestCol?.verificationStatus || "UNVERIFIED",
    reconciliationStatus: latestCol?.reconciliationStatus || "NOT_APPLICABLE",
    paymentPurpose:
      latestCol?.paymentPurpose ||
      (taskDoc?.operationType === "PICKUP" || isCop ? "COP" : "DELIVERY_COLLECTION"),
    orderAmount: breakdown.orderAmount,
    discountAmount: breakdown.discountAmount,
    finalPayableAmount: breakdown.finalPayableAmount,
    amountDue: amountExpected,
    authorizedCashAmount: eligible ? amountExpected : null,
    currency: "INR",
    paymentReference: activeQr?.collectionId || latestCol?.collectionId || null,
    paidAt: null,
    qrImageUrl: activeQr?.qrImageUrl || null,
    qrString: activeQr?.qrShortUrl || null,
    qrExpiresAt: activeQr?.qrExpiresAt || null,
    failureReason: latestCol?.failureReason || null,
    isCop,
    reason: eligible
      ? null
      : taskDoc?.operationType === "PICKUP" && !isCop
        ? "Payment is collected at delivery."
        : "Not eligible for payment collection.",
  };
}

function mapFrontendTaskStatus(taskDoc) {
  const st = String(taskDoc.taskStatus || "ASSIGNED").toUpperCase();
  if (st === "STARTED") return "ON_THE_WAY";
  if (st === "COMPLETED") {
    return taskDoc.operationType === "PICKUP" ? "PICKED_UP" : "DELIVERED";
  }
  return st;
}

function sanitizeOrderForRider(order, paymentSummary = null) {
  if (!order) return null;
  const normalizedItems = (order.items || []).map((i) => ({
    id: i._id ? String(i._id) : undefined,
    name: i.name || i.title || "Laundry Item",
    service: i.service || null,
    serviceType: i.service || null,
    quantity: i.qty ?? i.quantity ?? 1,
    price: i.price ?? 0,
  }));

  return {
    id: String(order._id),
    orderId: order.orderId,
    orderCode: order.orderId,
    status: order.status,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    customer: {
      name: order.customerName || "Customer",
      phone: order.customerPhone || "",
      whatsappAuthorized: Boolean(order.customerPhone),
      whatsappNumber: order.customerPhone || null,
    },
    address: order.address || null,
    pickupAddress: order.address || null,
    deliveryAddress: order.address || null,
    pickup: order.pickup || null,
    delivery: order.delivery || null,
    scheduledSlot: order.delivery?.time || order.pickup?.time || null,
    items: normalizedItems,
    total: order.total,
    totalAmount: order.total,
    originalTotal: paymentSummary?.orderAmount ?? order.originalTotal ?? order.total,
    discountAmount: paymentSummary?.discountAmount ?? 0,
    finalPayableAmount: paymentSummary?.finalPayableAmount ?? order.total,
    amountDue: paymentSummary?.amountDue ?? (String(order.payment?.status || "").toLowerCase() === "paid" ? 0 : order.total || 0),
    payment: {
      method: paymentSummary?.paymentMethod || order.payment?.method,
      status: paymentSummary?.paymentStatus || order.payment?.status,
      amount: order.payment?.amount ?? order.total,
      paidAt: order.payment?.paidAt || order.paidAt || null,
      ...(paymentSummary ? paymentSummary : {}),
    },
    estimatedDelivery: order.estimatedDelivery || null,
    createdAt: order.createdAt,
  };
}

function formatTaskForRider(t, verifiedOrderMap = new Map()) {
  const orderDoc =
    t.orderId && typeof t.orderId === "object" && t.orderId._id ? t.orderId : null;
  const paymentSummary = resolvePaymentEligibility(t, orderDoc, verifiedOrderMap);
  const sanitizedOrder = orderDoc ? sanitizeOrderForRider(orderDoc, paymentSummary) : null;
  const resolvedAddress = t.location?.fullAddress
    ? t.location
    : orderDoc?.address || null;
  const items = sanitizedOrder?.items || [];
  const itemsSummary =
    items.length > 0
      ? items.map((i) => `${i.quantity}x ${i.name}`).join(", ")
      : "";

  return {
    taskId: t.taskId,
    id: String(t._id),
    assignmentId: t.assignmentId ? String(t.assignmentId) : null,
    operationType: t.operationType,
    taskStatus: t.taskStatus,
    status: mapFrontendTaskStatus(t),
    orderCode: t.orderNumber || orderDoc?.orderId || "",
    orderNumber: t.orderNumber || orderDoc?.orderId || "",
    orderId: sanitizedOrder || String(t.orderId || ""),
    scheduledDate: t.scheduledDate,
    scheduledSlot: t.slotLabel || sanitizedOrder?.scheduledSlot || "",
    slotId: t.slotId,
    slotLabel: t.slotLabel,
    location: t.location,
    address: resolvedAddress,
    customer: sanitizedOrder?.customer || {
      name: "Customer",
      phone: "",
      whatsappAuthorized: false,
      whatsappNumber: null,
    },
    instructions:
      orderDoc?.notes ||
      orderDoc?.pickup?.customTime ||
      null,
    items,
    itemsSummary,
    itemCount: items.reduce((acc, item) => acc + Number(item.quantity || 1), 0),
    acceptedAt: t.acceptedAt,
    startedAt: t.startedAt,
    arrivedAt: t.arrivedAt,
    completedAt: t.completedAt,
    failedAt: t.failedAt,
    failureReason: t.failureReason,
    proofImages: t.proofImages || [],
    proofPhotoUrl:
      Array.isArray(t.proofImages) && t.proofImages.length > 0
        ? t.proofImages[0]
        : null,
    customerConfirmed: Boolean(t.confirmationDetails?.customerConfirmed),
    capabilities: {
      supportsProofPhoto: true,
      requiresProofPhoto: false,
      requiresGarmentInspection: t.operationType === "PICKUP",
      supportsCustomerConfirmation: true,
      customerConfirmationLabel:
        t.operationType === "PICKUP"
          ? "Customer confirmed pickup bag handover"
          : "Customer confirmed delivery receipt",
    },
    pickupInspection:
      t.operationType === "PICKUP" ? orderDoc?.pickupInspection || null : null,
    payment: paymentSummary,
    order: sanitizedOrder,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}

async function getVerifiedOrderCollectionMap(orderIds) {
  const validIds = (orderIds || []).filter((id) => mongoose.isValidObjectId(id));
  if (validIds.length === 0) return new Map();

  const cols = await RiderPaymentCollection.find({
    orderId: { $in: validIds },
  })
    .select("-gatewayPayload")
    .sort({ createdAt: -1 })
    .lean();

  const map = new Map();
  for (const col of cols) {
    const key = String(col.orderId);
    const entry = map.get(key) || { verified: null, latest: null };
    if (!entry.latest) {
      entry.latest = col;
    }
    if (
      !entry.verified &&
      col.collectionStatus === "COLLECTED" &&
      ["WEBHOOK_VERIFIED", "CASH_RECORDED"].includes(col.verificationStatus)
    ) {
      entry.verified = col;
    }
    map.set(key, entry);
  }
  return map;
}

function formatQrPayload(col, orderNumberFallback = "", taskIdFallback = "") {
  const raw = col?.toObject ? col.toObject() : { ...col };
  delete raw.gatewayPayload;
  return {
    collection: raw,
    orderId: raw.orderNumber || orderNumberFallback || String(raw.orderId || ""),
    taskId: taskIdFallback || String(raw.taskId || ""),
    paymentReference: raw.collectionId,
    amountDue: raw.amountExpected,
    currency: raw.currency || "INR",
    status: raw.collectionStatus === "COLLECTED" ? "PAID" : raw.collectionStatus,
    qrImageUrl: raw.qrImageUrl || null,
    qrString: raw.qrShortUrl || null,
    expiresAt: raw.qrExpiresAt || null,
    paidAt: raw.verifiedAt || raw.collectedAt || null,
    failureReason: raw.failureReason || null,
  };
}

async function buildDashboardPayload(rider) {
  const today = toISTDateString(new Date());

  const [todaySlotsRaw, todaysTaskDocs, taskStats, paymentStats] = await Promise.all([
    RiderSlotAssignment.find({
      riderId: rider._id,
      date: today,
      status: { $ne: "CANCELLED" },
    })
      .sort({ slotId: 1 })
      .lean(),
    RiderOrderTask.find({ riderId: rider._id, scheduledDate: today })
      .populate("orderId")
      .sort({ createdAt: -1 })
      .lean(),
    RiderOrderTask.aggregate([
      { $match: { riderId: rider._id, scheduledDate: today } },
      {
        $group: {
          _id: { op: "$operationType", status: "$taskStatus" },
          count: { $sum: 1 },
        },
      },
    ]),
    RiderPaymentCollection.aggregate([
      {
        $match: {
          riderId: rider._id,
          collectionStatus: "COLLECTED",
        },
      },
      {
        $group: {
          _id: "$paymentMethod",
          totalAmount: { $sum: "$amountCollected" },
          count: { $sum: 1 },
        },
      },
    ]),
  ]);

  const slotTaskCounts = new Map();
  for (const t of todaysTaskDocs) {
    const key = t.assignmentId ? String(t.assignmentId) : "";
    if (!key) continue;
    const entry = slotTaskCounts.get(key) || { total: 0, completed: 0, pending: 0 };
    entry.total += 1;
    if (t.taskStatus === "COMPLETED") entry.completed += 1;
    else if (["ASSIGNED", "ACCEPTED", "STARTED", "ARRIVED"].includes(t.taskStatus)) {
      entry.pending += 1;
    }
    slotTaskCounts.set(key, entry);
  }

  const orderIds = todaysTaskDocs
    .map((t) => (t.orderId && t.orderId._id ? t.orderId._id : t.orderId))
    .filter(Boolean);
  const verifiedMap = await getVerifiedOrderCollectionMap(orderIds);

  const todaysTasks = todaysTaskDocs.map((t) => formatTaskForRider(t, verifiedMap));
  const todaySlots = todaySlotsRaw.map((s) => formatSlotForRider(s, slotTaskCounts));

  const summary = {
    pendingPickups: 0,
    completedPickups: 0,
    pendingDeliveries: 0,
    completedDeliveries: 0,
    failedTasks: 0,
  };

  for (const row of taskStats) {
    const op = row._id?.op;
    const st = row._id?.status;
    if (st === "COMPLETED") {
      if (op === "PICKUP") summary.completedPickups += row.count;
      if (op === "DELIVERY") summary.completedDeliveries += row.count;
    } else if (st === "FAILED") {
      summary.failedTasks += row.count;
    } else if (["ASSIGNED", "ACCEPTED", "STARTED", "ARRIVED"].includes(st)) {
      if (op === "PICKUP") summary.pendingPickups += row.count;
      if (op === "DELIVERY") summary.pendingDeliveries += row.count;
    }
  }

  const collections = { upiQrTotal: 0, upiQrCount: 0, cashTotal: 0, cashCount: 0 };
  for (const row of paymentStats) {
    if (row._id === "UPI_QR") {
      collections.upiQrTotal = row.totalAmount;
      collections.upiQrCount = row.count;
    } else if (row._id === "CASH") {
      collections.cashTotal = row.totalAmount;
      collections.cashCount = row.count;
    }
  }

  const outstandingCollections = todaysTasks.reduce((sum, task) => {
    if (task.payment?.collectionEligible && task.payment.amountDue > 0) {
      return sum + Number(task.payment.amountDue || 0);
    }
    return sum;
  }, 0);

  const isShiftActive = Boolean(rider.currentShift?.isActive);
  const hasEndedToday = Boolean(!isShiftActive && rider.currentShift?.endedAt);
  const hasEligibleAssignment =
    todaySlots.some((s) => s.status !== "CANCELLED") || todaysTasks.length > 0;
  const canStartShift = !isShiftActive && hasEligibleAssignment;
  const shiftStatus = isShiftActive
    ? "ACTIVE"
    : hasEndedToday
      ? "ENDED"
      : "NOT_STARTED";

  return {
    date: today,
    currentDate: today,
    rider: sanitizeRider(rider),
    shift: {
      status: shiftStatus,
      startedAt: rider.currentShift?.startedAt || null,
      endedAt: rider.currentShift?.endedAt || null,
      canStartShift,
      canEndShift: isShiftActive,
      eligibilityReason: !canStartShift && !isShiftActive
        ? "Shift can only be started when you have an eligible slot or task assignment today."
        : null,
    },
    todaySlots,
    assignedSlots: todaySlots,
    todaysTasks,
    metrics: {
      totalTasks: todaysTasks.length,
      pendingPickups: summary.pendingPickups,
      pendingDeliveries: summary.pendingDeliveries,
      completedTasks: summary.completedPickups + summary.completedDeliveries,
      failedTasks: summary.failedTasks,
      outstandingCollections: Number(outstandingCollections.toFixed(2)),
    },
    taskSummary: summary,
    collectionsSummary: collections,
  };
}

/**
 * POST /api/rider/shift/start & POST /api/rider/shifts/start
 */
export async function startRiderShift(req, res) {
  try {
    const rider = req.rider;
    const now = new Date();
    const today = toISTDateString(now);

    if (!rider.currentShift?.isActive) {
      rider.currentShift = {
        isActive: true,
        shiftId: `SHF_${rider.riderId}_${Date.now()}`,
        startedAt: now,
        endedAt: null,
      };
    }

    const activeTasksCount = await RiderOrderTask.countDocuments({
      riderId: rider._id,
      taskStatus: { $in: ["STARTED", "ARRIVED"] },
    });
    rider.availabilityStatus = activeTasksCount > 0 ? "ON_TASK" : "AVAILABLE";
    await rider.save();

    await RiderSlotAssignment.updateMany(
      { riderId: rider._id, date: today, status: "SCHEDULED" },
      { $set: { status: "ACTIVE", startedAt: now } }
    );

    await ensureLinkedDeliveryPartner(rider);

    await logRiderActivity({
      riderId: rider._id,
      actorType: "RIDER",
      actorId: rider._id,
      action: "SHIFT_STARTED",
      entityType: "RIDER",
      entityId: rider.riderId,
      message: `Rider ${rider.riderId} started shift (${rider.currentShift.shiftId}).`,
      req,
    });

    emitLogisticsEvent({
      riderObjectId: rider._id,
      adminEvent: "shift:started",
      payload: {
        riderId: rider.riderId,
        riderObjectId: String(rider._id),
        shiftId: rider.currentShift.shiftId,
        startedAt: now.toISOString(),
        availabilityStatus: rider.availabilityStatus,
      },
    });

    const dashboardPayload = await buildDashboardPayload(rider);

    return res.status(200).json({
      success: true,
      message: "Shift started successfully.",
      ...dashboardPayload,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to start shift.");
  }
}

/**
 * POST /api/rider/shift/end & POST /api/rider/shifts/end
 */
export async function endRiderShift(req, res) {
  try {
    const rider = req.rider;
    const force = Boolean(req.body?.force);

    const openInProgress = await RiderOrderTask.countDocuments({
      riderId: rider._id,
      taskStatus: { $in: ["STARTED", "ARRIVED"] },
    });

    if (openInProgress > 0 && !force) {
      return res.status(409).json({
        success: false,
        code: "ACTIVE_TASKS_IN_PROGRESS",
        message: `You have ${openInProgress} task(s) currently STARTED or ARRIVED. Complete them or mark failed before ending your shift.`,
      });
    }

    const now = new Date();
    const endedShiftId = rider.currentShift?.shiftId || null;

    rider.currentShift = {
      isActive: false,
      shiftId: endedShiftId,
      startedAt: rider.currentShift?.startedAt || null,
      endedAt: now,
    };
    rider.availabilityStatus = "OFF_SHIFT";
    await rider.save();

    await ensureLinkedDeliveryPartner(rider);

    await logRiderActivity({
      riderId: rider._id,
      actorType: "RIDER",
      actorId: rider._id,
      action: "SHIFT_ENDED",
      entityType: "RIDER",
      entityId: rider.riderId,
      message: `Rider ${rider.riderId} ended shift.`,
      req,
    });

    emitLogisticsEvent({
      riderObjectId: rider._id,
      adminEvent: "shift:ended",
      payload: {
        riderId: rider.riderId,
        riderObjectId: String(rider._id),
        shiftId: endedShiftId,
        endedAt: now.toISOString(),
      },
    });

    const dashboardPayload = await buildDashboardPayload(rider);

    return res.status(200).json({
      success: true,
      message: "Shift ended successfully.",
      ...dashboardPayload,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to end shift.");
  }
}

/**
 * GET /api/rider/dashboard
 */
export async function getRiderDashboard(req, res) {
  try {
    const dashboardPayload = await buildDashboardPayload(req.rider);
    return res.status(200).json({
      success: true,
      ...dashboardPayload,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to load rider dashboard.");
  }
}

/**
 * GET /api/rider/slots
 */
export async function getRiderSlots(req, res) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = { riderId: req.rider._id };
    if (req.query?.date) filter.date = toISTDateString(req.query.date);
    if (req.query?.status) filter.status = String(req.query.status).toUpperCase();

    const [rawItems, total] = await Promise.all([
      RiderSlotAssignment.find(filter)
        .sort({ date: -1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      RiderSlotAssignment.countDocuments(filter),
    ]);

    const assignmentIds = rawItems.map((s) => s._id);
    const taskCountsAgg =
      assignmentIds.length > 0
        ? await RiderOrderTask.aggregate([
            { $match: { riderId: req.rider._id, assignmentId: { $in: assignmentIds } } },
            {
              $group: {
                _id: { assignmentId: "$assignmentId", status: "$taskStatus" },
                count: { $sum: 1 },
              },
            },
          ])
        : [];

    const statsMap = new Map();
    for (const row of taskCountsAgg) {
      const key = String(row._id.assignmentId);
      const entry = statsMap.get(key) || { total: 0, completed: 0, pending: 0 };
      entry.total += row.count;
      if (row._id.status === "COMPLETED") entry.completed += row.count;
      else if (["ASSIGNED", "ACCEPTED", "STARTED", "ARRIVED"].includes(row._id.status)) {
        entry.pending += row.count;
      }
      statsMap.set(key, entry);
    }

    const slots = rawItems.map((s) => formatSlotForRider(s, statsMap));

    return res.status(200).json({
      success: true,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      slots,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to fetch rider slots.");
  }
}

function buildTaskStatusFilter(query) {
  const statusGroup = String(query?.statusGroup || "").toUpperCase();
  if (statusGroup === "PENDING") {
    return { taskStatus: { $in: ["ASSIGNED"] } };
  }
  if (statusGroup === "IN_PROGRESS") {
    return { taskStatus: { $in: ["ACCEPTED", "STARTED", "ARRIVED"] } };
  }
  if (statusGroup === "COMPLETED") {
    return { taskStatus: { $in: ["COMPLETED"] } };
  }

  if (query?.status) {
    const tokens = String(query.status)
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    const mapped = new Set();
    for (const token of tokens) {
      if (token === "ON_THE_WAY" || token === "STARTED" || token === "EN_ROUTE") {
        mapped.add("STARTED");
      } else if (token === "PENDING" || token === "ASSIGNED") {
        mapped.add("ASSIGNED");
      } else if (
        token === "PICKED_UP" ||
        token === "DELIVERED" ||
        token === "COMPLETED"
      ) {
        mapped.add("COMPLETED");
      } else {
        mapped.add(token);
      }
    }
    if (mapped.size > 0) {
      return { taskStatus: { $in: Array.from(mapped) } };
    }
  }

  if (query?.activeOnly === "true") {
    return { taskStatus: { $in: ["ASSIGNED", "ACCEPTED", "STARTED", "ARRIVED"] } };
  }

  return {};
}

/**
 * GET /api/rider/orders & GET /api/rider/tasks
 * Returns tasks assigned to this Rider joined cleanly with Order details.
 */
export async function getRiderOrders(req, res) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = {
      riderId: req.rider._id,
      ...buildTaskStatusFilter(req.query),
    };

    if (req.query?.date) filter.scheduledDate = toISTDateString(req.query.date);
    if (req.query?.slotId) filter.slotId = String(req.query.slotId).trim();
    if (req.query?.operationType) {
      filter.operationType = String(req.query.operationType).toUpperCase();
    }

    if (req.query?.search) {
      const q = String(req.query.search).trim();
      filter.$or = [
        { orderNumber: { $regex: q, $options: "i" } },
        { taskId: { $regex: q, $options: "i" } },
        { "location.fullAddress": { $regex: q, $options: "i" } },
      ];
    }

    const [tasks, total] = await Promise.all([
      RiderOrderTask.find(filter)
        .populate("orderId")
        .sort({ scheduledDate: -1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      RiderOrderTask.countDocuments(filter),
    ]);

    const orderIds = tasks
      .map((t) => (t.orderId && t.orderId._id ? t.orderId._id : t.orderId))
      .filter(Boolean);
    const verifiedMap = await getVerifiedOrderCollectionMap(orderIds);

    const items = tasks.map((t) => formatTaskForRider(t, verifiedMap));
    const totalPages = Math.max(1, Math.ceil(total / limit));

    return res.status(200).json({
      success: true,
      pagination: {
        page,
        limit,
        total,
        totalItems: total,
        pages: totalPages,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1,
      },
      tasks: items,
      items,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to fetch rider orders.");
  }
}

/**
 * GET /api/rider/tasks/:taskId
 */
export async function getRiderTaskDetails(req, res) {
  try {
    const task = await resolveTaskForRider(req.params.taskId, req.rider._id);
    const populated = await RiderOrderTask.findById(task._id)
      .populate("orderId")
      .lean();
    const orderId = populated?.orderId?._id || populated?.orderId;
    const verifiedMap = await getVerifiedOrderCollectionMap(orderId ? [orderId] : []);
    const formattedTask = formatTaskForRider(populated, verifiedMap);

    if (
      populated?.operationType === "PICKUP" &&
      !["CANCELLED", "REASSIGNED", "FAILED"].includes(populated.taskStatus)
    ) {
      try {
        formattedTask.pickupInspection = await getPickupInspectionForRider({
          taskIdentifier: populated._id,
          rider: req.rider,
          autoInitialize: populated.taskStatus !== "COMPLETED",
          req,
        });
      } catch {
        // Preserve base task payload if order already completed or cancelled
      }
    }

    return res.status(200).json({
      success: true,
      task: formattedTask,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to fetch task details.");
  }
}

/**
 * GET /api/rider/orders/:orderId
 */
export async function getRiderOrderDetails(req, res) {
  try {
    const rawId = String(req.params.orderId || "").trim();
    const order = mongoose.isValidObjectId(rawId)
      ? await Order.findById(rawId).lean()
      : await Order.findOne({ orderId: rawId }).lean();

    if (!order) {
      return res.status(404).json({
        success: false,
        code: "ORDER_NOT_FOUND",
        message: "Order not found.",
      });
    }

    const riderTasks = await RiderOrderTask.find({
      orderId: order._id,
      riderId: req.rider._id,
    })
      .sort({ createdAt: -1 })
      .lean();

    if (riderTasks.length === 0) {
      return res.status(403).json({
        success: false,
        code: "FORBIDDEN_ORDER_ACCESS",
        message: "You do not have an assigned task for this order.",
      });
    }

    const [collections, verifiedMap] = await Promise.all([
      RiderPaymentCollection.find({
        orderId: order._id,
        riderId: req.rider._id,
      })
        .select("-gatewayPayload")
        .sort({ createdAt: -1 })
        .lean(),
      getVerifiedOrderCollectionMap([order._id]),
    ]);

    const formattedTasks = riderTasks.map((t) =>
      formatTaskForRider({ ...t, orderId: order }, verifiedMap)
    );
    const primaryEligibility = formattedTasks[0]?.payment || null;

    return res.status(200).json({
      success: true,
      order: sanitizeOrderForRider(order, primaryEligibility),
      tasks: formattedTasks,
      collections,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to fetch order details.");
  }
}

export async function acceptTaskHandler(req, res) {
  try {
    const task = await transitionTaskAccept({
      taskIdentifier: req.params.taskId,
      rider: req.rider,
      location: req.body?.location || req.body,
      req,
    });
    return res.status(200).json({ success: true, task });
  } catch (err) {
    return handleServiceError(res, err, "Failed to accept task.");
  }
}

export async function startTaskHandler(req, res) {
  try {
    const task = await transitionTaskStart({
      taskIdentifier: req.params.taskId,
      rider: req.rider,
      location: req.body?.location || req.body,
      req,
    });
    return res.status(200).json({ success: true, task });
  } catch (err) {
    return handleServiceError(res, err, "Failed to start task.");
  }
}

export async function arriveTaskHandler(req, res) {
  try {
    const task = await transitionTaskArrive({
      taskIdentifier: req.params.taskId,
      rider: req.rider,
      location: req.body?.location || req.body,
      req,
    });
    return res.status(200).json({ success: true, task });
  } catch (err) {
    return handleServiceError(res, err, "Failed to mark arrival.");
  }
}

export async function completeTaskHandler(req, res) {
  try {
    const task = await transitionTaskComplete({
      taskIdentifier: req.params.taskId,
      rider: req.rider,
      proofImages: req.body?.proofImages,
      confirmationDetails: req.body?.confirmationDetails,
      req,
    });
    return res.status(200).json({ success: true, task });
  } catch (err) {
    return handleServiceError(res, err, "Failed to complete task.");
  }
}

/**
 * POST /api/rider/tasks/:taskId/complete-pickup
 * Dedicated COP-guarded pickup completion endpoint returning populated task with payment status.
 */
export async function completePickupHandler(req, res) {
  try {
    const existing = await resolveTaskForRider(req.params.taskId, req.rider._id);
    if (existing.operationType !== "PICKUP") {
      return res.status(400).json({
        success: false,
        code: "INVALID_OPERATION_TYPE",
        message: "complete-pickup can only be called on PICKUP tasks.",
      });
    }

    const proofImages = req.body?.proofPhotoUrl
      ? [String(req.body.proofPhotoUrl).trim()]
      : req.body?.proofImages;
    const confirmationDetails = req.body?.confirmationDetails || {
      customerConfirmed: Boolean(req.body?.customerConfirmed),
      notes: String(req.body?.notes || "").trim(),
    };

    const updated = await transitionTaskComplete({
      taskIdentifier: existing._id,
      rider: req.rider,
      proofImages,
      confirmationDetails,
      req,
    });

    const populated = await RiderOrderTask.findById(updated._id)
      .populate("orderId")
      .lean();
    const verifiedMap = await getVerifiedOrderCollectionMap(
      populated?.orderId?._id ? [populated.orderId._id] : []
    );

    return res.status(200).json({
      success: true,
      task: formatTaskForRider(populated, verifiedMap),
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to complete pickup.");
  }
}

export async function failedAttemptTaskHandler(req, res) {
  try {
    const task = await transitionTaskFailedAttempt({
      taskIdentifier: req.params.taskId,
      rider: req.rider,
      reason: req.body?.reason,
      notes: req.body?.notes,
      proofImages: req.body?.proofImages,
      req,
    });
    return res.status(200).json({ success: true, task });
  } catch (err) {
    return handleServiceError(res, err, "Failed to record failed attempt.");
  }
}

/**
 * PATCH /api/rider/tasks/:taskId/status
 * Unified status transition route matching Rider App TaskWorkflowStepper contract.
 */
export async function transitionTaskUnifiedStatusHandler(req, res) {
  try {
    const targetStatus = String(req.body?.status || "")
      .trim()
      .toUpperCase()
      .replace(/[\s-]+/g, "_");
    const proofImages = req.body?.proofPhotoUrl
      ? [String(req.body.proofPhotoUrl).trim()]
      : req.body?.proofImages;
    const notes = String(req.body?.notes || "").trim();

    let updated;
    if (targetStatus === "ACCEPTED") {
      updated = await transitionTaskAccept({
        taskIdentifier: req.params.taskId,
        rider: req.rider,
        location: req.body?.location || req.body,
        req,
      });
    } else if (targetStatus === "ON_THE_WAY" || targetStatus === "STARTED") {
      updated = await transitionTaskStart({
        taskIdentifier: req.params.taskId,
        rider: req.rider,
        location: req.body?.location || req.body,
        req,
      });
    } else if (targetStatus === "ARRIVED") {
      updated = await transitionTaskArrive({
        taskIdentifier: req.params.taskId,
        rider: req.rider,
        location: req.body?.location || req.body,
        req,
      });
    } else if (
      targetStatus === "PICKED_UP" ||
      targetStatus === "DELIVERED" ||
      targetStatus === "COMPLETED"
    ) {
      updated = await transitionTaskComplete({
        taskIdentifier: req.params.taskId,
        rider: req.rider,
        proofImages,
        confirmationDetails: {
          customerConfirmed: Boolean(req.body?.customerConfirmed),
          notes,
        },
        req,
      });
    } else if (targetStatus === "FAILED") {
      updated = await transitionTaskFailedAttempt({
        taskIdentifier: req.params.taskId,
        rider: req.rider,
        reason: req.body?.reason || notes || "Unable to complete task",
        notes,
        proofImages,
        req,
      });
    } else {
      return res.status(400).json({
        success: false,
        code: "INVALID_TARGET_STATUS",
        message: `Unsupported task status transition '${req.body?.status || ""}'.`,
      });
    }

    const populated = await RiderOrderTask.findById(updated._id)
      .populate("orderId")
      .lean();
    const verifiedMap = await getVerifiedOrderCollectionMap(
      populated?.orderId?._id ? [populated.orderId._id] : []
    );

    return res.status(200).json({
      success: true,
      task: formatTaskForRider(populated, verifiedMap),
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to update task status.");
  }
}

let testProofUploader = null;

export function setTestProofCloudinaryUploader(fn) {
  if (process.env.NODE_ENV !== "test") return;
  testProofUploader = typeof fn === "function" ? fn : null;
}

async function uploadBufferToCloudinary(buffer, mimetype, publicIdHint) {
  if (process.env.NODE_ENV === "test" && testProofUploader) {
    return await testProofUploader({ buffer, mimetype, publicIdHint });
  }
  if (
    !process.env.CLOUDINARY_CLOUD_NAME ||
    !process.env.CLOUDINARY_API_KEY ||
    !process.env.CLOUDINARY_API_SECRET
  ) {
    return `data:${mimetype || "image/jpeg"};base64,${buffer.toString("base64")}`;
  }

  if (isCloudflareWorker()) {
    const result = await uploadBufferViaCloudinaryFetch({
      buffer,
      folder: "zusko/rider-proofs",
      publicId: `${publicIdHint}_${Date.now()}`,
      resourceType: "image",
      filename: `${publicIdHint}.jpg`,
      mimetype: mimetype || "image/jpeg",
    });
    return result?.secure_url || result?.url || "";
  }

  syncCloudinaryConfig();

  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: "zusko/rider-proofs",
        public_id: `${publicIdHint}_${Date.now()}`,
        resource_type: "image",
      },
      (error, result) => {
        if (error) return reject(error);
        return resolve(result?.secure_url || result?.url || "");
      }
    );
    stream.end(buffer);
  });
}

/**
 * POST /api/rider/tasks/:taskId/proof
 */
export async function uploadTaskProofHandler(req, res) {
  try {
    if (!req.file?.buffer) {
      return res.status(400).json({
        success: false,
        code: "PHOTO_REQUIRED",
        message: "A proof photo image file is required.",
      });
    }

    const task = await resolveTaskForRider(req.params.taskId, req.rider._id);
    const proofPhotoUrl = await uploadBufferToCloudinary(
      req.file.buffer,
      req.file.mimetype,
      task.taskId || String(task._id)
    );

    await RiderOrderTask.updateOne(
      { _id: task._id, riderId: req.rider._id },
      { $addToSet: { proofImages: proofPhotoUrl } }
    );

    await logRiderActivity({
      riderId: req.rider._id,
      actorType: "RIDER",
      actorId: req.rider._id,
      action: "PROOF_UPLOADED",
      entityType: "TASK",
      entityId: task.taskId,
      orderId: task.orderId,
      taskId: task._id,
      message: `Uploaded proof photo for task ${task.taskId}.`,
      req,
    });

    return res.status(200).json({
      success: true,
      proofPhotoUrl,
      url: proofPhotoUrl,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to upload proof photo.");
  }
}

/**
 * POST /api/rider/payments/qr & POST /api/rider/tasks/:taskId/payment/qr
 */
export async function createRiderPaymentQrHandler(req, res) {
  try {
    const { orderId, forceRegenerate, expiresInSeconds } = req.body || {};
    const taskId = req.params.taskId || req.body?.taskId;
    const result = await generateRiderPaymentQr({
      rider: req.rider,
      taskId,
      orderId,
      forceRegenerate: Boolean(forceRegenerate),
      expiresInSeconds,
      req,
    });

    const formatted = formatQrPayload(result.collection, "", taskId || "");

    return res.status(result.reusedExisting ? 200 : 201).json({
      success: true,
      reusedExisting: result.reusedExisting,
      ...formatted,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to generate dynamic UPI QR.");
  }
}

/**
 * GET /api/rider/payments/:collectionId/status & GET /api/rider/tasks/:taskId/payment/status & GET /api/rider/tasks/:taskId/cop-payment/status
 */
export async function getRiderPaymentStatusHandler(req, res) {
  try {
    let collectionIdentifier =
      req.params.collectionId || String(req.query?.reference || "").trim();

    if (!collectionIdentifier && req.params.taskId) {
      const task = await resolveTaskForRider(req.params.taskId, req.rider._id);
      const latestCol = await RiderPaymentCollection.findOne({
        taskId: task._id,
        riderId: req.rider._id,
      })
        .sort({ createdAt: -1 })
        .select("collectionId")
        .lean();

      if (!latestCol) {
        if (req.originalUrl?.includes("cop-payment")) {
          const populated = await RiderOrderTask.findById(task._id)
            .populate("orderId")
            .lean();
          const orderId = populated?.orderId?._id || populated?.orderId;
          const verifiedMap = await getVerifiedOrderCollectionMap(orderId ? [orderId] : []);
          const paymentSummary = resolvePaymentEligibility(
            populated,
            populated?.orderId,
            verifiedMap
          );
          return res.status(200).json({
            success: true,
            status: paymentSummary.paymentStatus,
            paymentStatus: paymentSummary.paymentStatus,
            collectionStatus: paymentSummary.collectionStatus,
            verificationStatus: paymentSummary.verificationStatus,
            amountDue: paymentSummary.amountDue,
            currency: paymentSummary.currency || "INR",
            payment: paymentSummary,
            collection: null,
          });
        }

        return res.status(404).json({
          success: false,
          code: "COLLECTION_NOT_FOUND",
          message: "No payment collection found for this task.",
        });
      }
      collectionIdentifier = latestCol.collectionId;
    }

    const collection = await getPaymentCollectionStatus({
      collectionIdentifier,
      riderId: req.rider._id,
    });

    const formatted = formatQrPayload(
      collection,
      "",
      req.params.taskId || String(collection.taskId || "")
    );

    return res.status(200).json({
      success: true,
      collectionStatus: collection.collectionStatus,
      verificationStatus: collection.verificationStatus,
      reconciliationStatus: collection.reconciliationStatus,
      paymentMethod: collection.paymentMethod,
      ...formatted,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to inspect payment status.");
  }
}

/**
 * GET /api/rider/payments/history
 */
export async function getRiderPaymentsHistory(req, res) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = { riderId: req.rider._id };

    if (req.query?.paymentMethod) {
      filter.paymentMethod = String(req.query.paymentMethod).toUpperCase();
    }
    if (req.query?.collectionStatus) {
      filter.collectionStatus = String(req.query.collectionStatus).toUpperCase();
    }

    const [items, total] = await Promise.all([
      RiderPaymentCollection.find(filter)
        .select("-gatewayPayload")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      RiderPaymentCollection.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      collections: items,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to fetch payment collection history.");
  }
}

/**
 * GET /api/rider/payments
 * Overview + eligible collectible tasks + transaction ledger for PaymentsPage.
 */
export async function getRiderPaymentsOverview(req, res) {
  try {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const [collections, activeTasks] = await Promise.all([
      RiderPaymentCollection.find({ riderId: req.rider._id })
        .populate("orderId", "orderId customerName")
        .select("-gatewayPayload")
        .sort({ createdAt: -1 })
        .limit(50)
        .lean(),
      RiderOrderTask.find({
        riderId: req.rider._id,
        taskStatus: { $in: ["ASSIGNED", "ACCEPTED", "STARTED", "ARRIVED"] },
      })
        .populate("orderId")
        .sort({ scheduledDate: -1, createdAt: -1 })
        .lean(),
    ]);

    const orderIds = activeTasks
      .map((t) => (t.orderId && t.orderId._id ? t.orderId._id : t.orderId))
      .filter(Boolean);
    const verifiedMap = await getVerifiedOrderCollectionMap(orderIds);

    const eligibleTasks = activeTasks
      .map((t) => formatTaskForRider(t, verifiedMap))
      .filter((t) => t.payment?.collectionEligible && t.payment.amountDue > 0);

    const outstandingTotal = eligibleTasks.reduce(
      (sum, t) => sum + Number(t.payment?.amountDue || 0),
      0
    );

    const collectedTodayTotal = collections.reduce((sum, c) => {
      if (
        c.collectionStatus === "COLLECTED" &&
        c.collectedAt &&
        new Date(c.collectedAt).getTime() >= todayStart.getTime()
      ) {
        return sum + Number(c.amountCollected || 0);
      }
      return sum;
    }, 0);

    const transactions = collections.map((c) => {
      const ordObj =
        c.orderId && typeof c.orderId === "object" ? c.orderId : null;
      return {
        id: c.collectionId || String(c._id),
        orderId: String(ordObj?._id || c.orderId || ""),
        orderCode: c.orderNumber || ordObj?.orderId || "",
        taskId: String(c.taskId || ""),
        paymentReference: c.collectionId || c.paymentReference || c.razorpayPaymentId || "—",
        razorpayPaymentId: c.razorpayPaymentId || null,
        method:
          c.paymentMethod === "UPI_QR" || c.paymentMethod === "RAZORPAY_QR"
            ? "RAZORPAY_QR"
            : "CASH",
        paymentPurpose: c.paymentPurpose || "DELIVERY_COLLECTION",
        verificationStatus: c.verificationStatus || null,
        reconciliationStatus: c.reconciliationStatus || null,
        amount:
          c.collectionStatus === "COLLECTED"
            ? Number(c.amountCollected || c.amountExpected || 0)
            : Number(c.amountExpected || 0),
        status: c.collectionStatus === "COLLECTED" ? "PAID" : c.collectionStatus,
        collectedAt: c.collectedAt || c.createdAt || null,
        customerName: ordObj?.customerName || null,
      };
    });

    return res.status(200).json({
      success: true,
      outstandingTotal: Number(outstandingTotal.toFixed(2)),
      collectedTodayTotal: Number(collectedTodayTotal.toFixed(2)),
      eligibleTasks,
      transactions,
      collections,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to load rider payments overview.");
  }
}

/**
 * POST /api/rider/payments/cash, /api/rider/tasks/:taskId/payment/cash, /api/rider/tasks/:taskId/cop-payment/confirm-cash
 */
export async function recordRiderCashHandler(req, res) {
  try {
    const { orderId, amountCollected, notes } = req.body || {};
    const taskId = req.params.taskId || req.body?.taskId;
    const confirmCashReceived =
      req.body?.confirmCashReceived ?? req.body?.cashReceivedConfirmed;
    const requireExplicitConfirmation = Boolean(
      req.originalUrl?.includes("cop-payment") ||
        req.body?.requireExplicitConfirmation
    );

    const collection = await recordRiderCashCollection({
      rider: req.rider,
      taskId,
      orderId,
      amountCollected,
      notes,
      confirmCashReceived,
      requireExplicitConfirmation,
      req,
    });
    const col = collection.toObject ? collection.toObject() : collection;
    delete col.gatewayPayload;

    return res.status(201).json({
      success: true,
      paymentMethod: "CASH",
      paymentStatus: "PAID",
      collectionStatus: col.collectionStatus,
      verificationStatus: col.verificationStatus,
      reconciliationStatus: col.reconciliationStatus,
      paymentReference: col.collectionId,
      collection: col,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to record cash payment.");
  }
}

/**
 * GET /api/rider/activity
 */
export async function getRiderActivityLogs(req, res) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = { riderId: req.rider._id };
    if (req.query?.action) {
      filter.action = String(req.query.action).toUpperCase();
    }

    const [logs, total] = await Promise.all([
      RiderActivityLog.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      RiderActivityLog.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      activity: logs,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to fetch rider activity.");
  }
}

/**
 * GET /api/rider/notifications
 */
export async function getRiderNotifications(req, res) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const alertActions = [
      "SLOT_ASSIGNED",
      "SLOT_REASSIGNED",
      "SLOT_CANCELLED",
      "TASK_ASSIGNED",
      "TASK_REASSIGNED",
      "TASK_CANCELLED",
      "PAYMENT_VERIFIED",
      "PAYMENT_FAILED",
      "PAYMENT_EXPIRED",
      "STATUS_CHANGED",
    ];

    const filter = {
      riderId: req.rider._id,
      action: { $in: alertActions },
    };

    const [items, total, riderReadState] = await Promise.all([
      RiderActivityLog.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      RiderActivityLog.countDocuments(filter),
      Rider.findById(req.rider._id)
        .select("+readNotificationIds +notificationsReadBefore")
        .lean(),
    ]);

    const readSet = new Set(riderReadState?.readNotificationIds || []);
    const readBeforeMs = riderReadState?.notificationsReadBefore
      ? new Date(riderReadState.notificationsReadBefore).getTime()
      : 0;

    const notifications = items.map((i) => {
      const createdMs = i.createdAt ? new Date(i.createdAt).getTime() : 0;
      const isRead =
        readSet.has(i.logId) || (readBeforeMs > 0 && createdMs <= readBeforeMs);
      return {
        id: i.logId,
        type: i.action,
        title: i.action.replace(/_/g, " "),
        message: i.message,
        isRead,
        read: isRead,
        entityType: i.entityType,
        entityId: i.entityId,
        orderId: i.orderId ? String(i.orderId) : null,
        taskId: i.taskId ? String(i.taskId) : null,
        createdAt: i.createdAt,
      };
    });

    const unreadCount = notifications.filter((n) => !n.isRead).length;

    return res.status(200).json({
      success: true,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      unreadCount,
      notifications,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to load notifications.");
  }
}

/**
 * PATCH /api/rider/notifications/:notificationId/read
 */
export async function markNotificationReadHandler(req, res) {
  try {
    const notificationId = String(req.params.notificationId || "").trim();
    if (!notificationId) {
      return res.status(400).json({
        success: false,
        code: "NOTIFICATION_ID_REQUIRED",
        message: "notificationId is required.",
      });
    }

    await Rider.updateOne(
      { _id: req.rider._id },
      { $addToSet: { readNotificationIds: notificationId } }
    );

    return res.status(200).json({
      success: true,
      notificationId,
      isRead: true,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to mark notification as read.");
  }
}

/**
 * POST /api/rider/notifications/read-all
 */
export async function markAllNotificationsReadHandler(req, res) {
  try {
    await Rider.updateOne(
      { _id: req.rider._id },
      { $set: { notificationsReadBefore: new Date() } }
    );
    return res.status(200).json({
      success: true,
      message: "All notifications marked as read.",
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to mark notifications as read.");
  }
}

/**
 * GET /api/rider/notifications/push/vapid-key
 */
export async function getVapidPublicKeyHandler(req, res) {
  const publicKey = String(process.env.VAPID_PUBLIC_KEY || "").trim();
  return res.status(200).json({
    success: true,
    publicKey,
    vapidPublicKey: publicKey,
  });
}

/**
 * POST /api/rider/notifications/push/subscribe
 */
export async function subscribePushHandler(req, res) {
  try {
    const subscription = req.body?.subscription;
    if (!subscription || typeof subscription !== "object" || !subscription.endpoint) {
      return res.status(400).json({
        success: false,
        code: "INVALID_PUSH_SUBSCRIPTION",
        message: "Valid browser push subscription is required.",
      });
    }

    await Rider.updateOne(
      { _id: req.rider._id },
      { $pull: { pushSubscriptions: { endpoint: subscription.endpoint } } }
    );
    await Rider.updateOne(
      { _id: req.rider._id },
      { $push: { pushSubscriptions: { ...subscription, updatedAt: new Date() } } }
    );

    return res.status(200).json({
      success: true,
      message: "Push notifications enabled for this browser.",
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to register push subscription.");
  }
}

/**
 * POST /api/rider/notifications/push/unsubscribe
 */
export async function unsubscribePushHandler(req, res) {
  try {
    const endpoint = String(req.body?.endpoint || "").trim();
    if (endpoint) {
      await Rider.updateOne(
        { _id: req.rider._id },
        { $pull: { pushSubscriptions: { endpoint } } }
      );
    }

    return res.status(200).json({
      success: true,
      message: "Push subscription removed.",
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to disable push subscription.");
  }
}

/**
 * GET /api/rider/support
 */
export async function getRiderSupportInfoHandler(req, res) {
  return res.status(200).json({
    success: true,
    dispatchPhone: process.env.RIDER_SUPPORT_PHONE || "+91 82101 00000",
    supportEmail: process.env.RIDER_SUPPORT_EMAIL || "support@zusko.in",
    whatsappSupportUrl: process.env.RIDER_SUPPORT_WHATSAPP_URL || null,
    operatingHours: process.env.RIDER_SUPPORT_HOURS || "07:00 AM - 10:00 PM Daily",
  });
}

/**
 * GET /api/rider/support/tickets
 */
export async function getRiderSupportTicketsHandler(req, res) {
  try {
    const tickets = await RiderSupportTicket.find({ riderId: req.rider._id })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    return res.status(200).json({
      success: true,
      tickets: tickets.map((t) => ({
        ...t,
        id: t.ticketId || String(t._id),
      })),
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to load support tickets.");
  }
}

/**
 * POST /api/rider/support/tickets
 */
export async function createRiderSupportTicketHandler(req, res) {
  try {
    const categoryRaw = String(req.body?.category || "OTHER").trim().toUpperCase();
    const category = SUPPORT_TICKET_CATEGORIES.includes(categoryRaw)
      ? categoryRaw
      : "OTHER";
    const subject = String(req.body?.subject || "").trim();
    const message = String(req.body?.message || "").trim();
    const orderId = String(req.body?.orderId || "").trim().slice(0, 64);

    if (subject.length < 4 || subject.length > 120) {
      return res.status(400).json({
        success: false,
        code: "INVALID_SUBJECT",
        message: "Subject must be between 4 and 120 characters.",
      });
    }

    if (message.length < 10 || message.length > 1000) {
      return res.status(400).json({
        success: false,
        code: "INVALID_MESSAGE",
        message: "Message must be between 10 and 1000 characters.",
      });
    }

    const ticket = await RiderSupportTicket.create({
      riderId: req.rider._id,
      riderCode: req.rider.riderId,
      category,
      orderId,
      subject,
      message,
      status: "OPEN",
    });

    await logRiderActivity({
      riderId: req.rider._id,
      actorType: "RIDER",
      actorId: req.rider._id,
      action: "SUPPORT_TICKET_CREATED",
      entityType: "SUPPORT_TICKET",
      entityId: ticket.ticketId,
      message: `Support ticket ${ticket.ticketId} (${category}): ${subject}`,
      req,
    });

    return res.status(201).json({
      success: true,
      ticket: {
        ...ticket.toObject(),
        id: ticket.ticketId,
      },
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to submit support ticket.");
  }
}

/**
 * GET /api/rider/tasks/:taskId/pickup-inspection
 */
export async function getPickupInspectionHandler(req, res) {
  try {
    const inspection = await getPickupInspectionForRider({
      taskIdentifier: req.params.taskId,
      rider: req.rider,
      autoInitialize: req.query?.autoInitialize !== "false",
      req,
    });
    return res.status(200).json({
      success: true,
      inspection,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to fetch pickup garment inspection.");
  }
}

/**
 * POST /api/rider/tasks/:taskId/garments/initialize
 */
export async function initializePickupGarmentsHandler(req, res) {
  try {
    const inspection = await initializePickupGarments({
      taskIdentifier: req.params.taskId,
      rider: req.rider,
      customerConsentConfirmed:
        typeof req.body?.customerConsentConfirmed === "boolean"
          ? req.body.customerConsentConfirmed
          : undefined,
      req,
    });
    return res.status(200).json({
      success: true,
      inspection,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to initialize garment inspection records.");
  }
}

/**
 * POST /api/rider/tasks/:taskId/garments/:garmentInstanceId/photos
 */
export async function uploadGarmentPhotoHandler(req, res) {
  try {
    const result = await uploadGarmentPhoto({
      taskIdentifier: req.params.taskId,
      garmentInstanceId: req.params.garmentInstanceId,
      rider: req.rider,
      file: req.file,
      angleTag: req.body?.angleTag,
      description: req.body?.description,
      clientUploadId: req.body?.clientUploadId,
      req,
    });
    return res.status(result.idempotentReplay ? 200 : 201).json({
      success: true,
      ...result,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to upload garment inspection photo.");
  }
}

/**
 * GET /api/rider/tasks/:taskId/garments/:garmentInstanceId/photos
 */
export async function getGarmentPhotosHandler(req, res) {
  try {
    const garment = await getGarmentPhotosForRider({
      taskIdentifier: req.params.taskId,
      garmentInstanceId: req.params.garmentInstanceId,
      rider: req.rider,
    });
    return res.status(200).json({
      success: true,
      garment,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to fetch garment inspection photos.");
  }
}

/**
 * PATCH /api/rider/tasks/:taskId/garments/:garmentInstanceId/notes
 */
export async function updateGarmentNotesHandler(req, res) {
  try {
    const result = await updateGarmentNotesForRider({
      taskIdentifier: req.params.taskId,
      garmentInstanceId: req.params.garmentInstanceId,
      rider: req.rider,
      damageObservations: req.body?.damageObservations,
      conditionNotes: req.body?.conditionNotes,
      customerConsentConfirmed:
        typeof req.body?.customerConsentConfirmed === "boolean"
          ? req.body.customerConsentConfirmed
          : undefined,
      req,
    });
    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to update garment condition notes.");
  }
}

/**
 * DELETE /api/rider/tasks/:taskId/garments/:garmentInstanceId/photos/:photoId
 */
export async function deleteGarmentPhotoHandler(req, res) {
  try {
    const result = await deleteGarmentPhotoForRider({
      taskIdentifier: req.params.taskId,
      garmentInstanceId: req.params.garmentInstanceId,
      photoId: req.params.photoId,
      rider: req.rider,
      reason: req.body?.reason || req.query?.reason,
      req,
    });
    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err) {
    return handleServiceError(res, err, "Failed to delete garment inspection photo.");
  }
}
