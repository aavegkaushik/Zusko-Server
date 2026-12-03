import crypto from "crypto";
import mongoose from "mongoose";
import Razorpay from "razorpay";
import Order from "../models/order.model.js";
import RiderOrderTask from "../models/RiderOrderTask.js";
import RiderPaymentCollection from "../models/RiderPaymentCollection.js";
import { delCache, delCachePattern } from "../utils/cache.js";
import { logRiderActivity } from "./riderAuditService.js";
import { emitLogisticsEvent } from "../socket/riderSocket.js";

function createHttpError(statusCode, code, message, details = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (details) err.details = details;
  return err;
}

const COP_PAYMENT_METHODS = new Set([
  "COD",
  "COP",
  "CASH",
  "CASH_ON_PICKUP",
  "PAY_AT_PICKUP",
]);

/**
 * Authoritative COP classifier preserving existing Order.payment.method values ("COD" / "COP").
 * Returns false for prepaid/online/wallet/refunded/already-paid orders.
 */
export function isOrderCopEligible(order) {
  if (!order) return false;
  const rawMethod = String(order.payment?.method || "").trim().toUpperCase();
  const rawPayStatus = String(order.payment?.status || "pending").trim().toLowerCase();
  if (rawPayStatus === "paid" || rawPayStatus === "refunded") {
    return COP_PAYMENT_METHODS.has(rawMethod) && rawPayStatus === "cod";
  }
  return COP_PAYMENT_METHODS.has(rawMethod);
}

/**
 * Computes transparent subtotal, discount & final payable breakdown from authoritative DB Order fields.
 */
export function getOrderPayableBreakdown(order) {
  if (!order) {
    return {
      orderAmount: 0,
      discountAmount: 0,
      finalPayableAmount: 0,
      currency: "INR",
    };
  }
  const discountAmount = Number(
    (
      Number(order.discount || 0) +
      Number(order.promotionalDiscount || 0) +
      Number(order.coupon?.discount || 0)
    ).toFixed(2)
  );
  const finalPayableAmount = Number(Number(order.total || 0).toFixed(2));
  const rawOriginal = Number(order.originalTotal || 0);
  const orderAmount =
    rawOriginal > 0
      ? Number(rawOriginal.toFixed(2))
      : Number((finalPayableAmount + discountAmount).toFixed(2));

  return {
    orderAmount,
    discountAmount,
    finalPayableAmount,
    currency: "INR",
  };
}

function getRazorpayClient(overrideClient = null) {
  if (overrideClient) return overrideClient;
  const keyId = process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID;
  const keySecret =
    process.env.RAZORPAY_KEY_SECRET || process.env.VITE_RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) {
    throw createHttpError(
      500,
      "RAZORPAY_NOT_CONFIGURED",
      "Razorpay API keys (RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET) are not configured on the server."
    );
  }
  return new Razorpay({
    key_id: keyId,
    key_secret: keySecret,
  });
}

function tryGetOptionalRazorpayClient(overrideClient = null) {
  try {
    return getRazorpayClient(overrideClient);
  } catch {
    return null;
  }
}

/**
 * Authoritative server-side collectibility & balance evaluator.
 * Supports existing Zusko COD ("Cash / UPI on Pickup" / COP), cash, upi, and unpaid pending orders.
 * Rejects cancelled, already paid, refunded, or zero-balance orders.
 */
export async function evaluateOrderCollectibility(order) {
  if (!order) {
    throw createHttpError(404, "ORDER_NOT_FOUND", "Order not found.");
  }

  if (order.status === "cancelled") {
    throw createHttpError(
      409,
      "ORDER_CANCELLED",
      "Cannot collect payment for a cancelled order."
    );
  }

  const paymentStatus = String(order.payment?.status || "pending").toLowerCase();
  if (paymentStatus === "paid") {
    throw createHttpError(
      409,
      "ORDER_ALREADY_PAID",
      "This order is already marked as paid."
    );
  }

  if (paymentStatus === "refunded") {
    throw createHttpError(
      409,
      "ORDER_REFUNDED",
      "Cannot collect payment for a refunded order."
    );
  }

  const existingVerified = await RiderPaymentCollection.findOne({
    orderId: order._id,
    collectionStatus: "COLLECTED",
    verificationStatus: { $in: ["WEBHOOK_VERIFIED", "CASH_RECORDED"] },
  }).lean();

  if (existingVerified) {
    throw createHttpError(
      409,
      "ORDER_ALREADY_COLLECTED",
      `Payment for this order was already settled (${existingVerified.collectionId}).`
    );
  }

  const amountExpected = Number(Number(order.total || 0).toFixed(2));
  if (!Number.isFinite(amountExpected) || amountExpected <= 0) {
    throw createHttpError(
      400,
      "INVALID_PAYABLE_AMOUNT",
      "Order has no positive collectible balance."
    );
  }

  const rawMethod = String(order.payment?.method || "COD").toUpperCase();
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
  if (!allowedUnpaidMethods.includes(rawMethod)) {
    throw createHttpError(
      400,
      "UNSUPPORTED_COLLECTION_METHOD",
      `Order payment method '${rawMethod}' is not eligible for rider collection.`
    );
  }

  return {
    amountExpected,
    amountInPaise: Math.round(amountExpected * 100),
    currency: "INR",
    isCop: COP_PAYMENT_METHODS.has(rawMethod),
  };
}

async function resolveAssignedTaskAndOrder({ taskId, orderId, rider }) {
  let task = null;
  if (taskId) {
    const raw = String(taskId).trim();
    task = mongoose.isValidObjectId(raw)
      ? await RiderOrderTask.findById(raw)
      : await RiderOrderTask.findOne({ taskId: raw });
  } else if (orderId) {
    const orderQuery = mongoose.isValidObjectId(orderId)
      ? {
          orderId,
          riderId: rider._id,
          taskStatus: { $in: ["ASSIGNED", "ACCEPTED", "STARTED", "ARRIVED"] },
        }
      : {
          orderNumber: orderId,
          riderId: rider._id,
          taskStatus: { $in: ["ASSIGNED", "ACCEPTED", "STARTED", "ARRIVED"] },
        };
    task = await RiderOrderTask.findOne(orderQuery).sort({ createdAt: -1 });
  }

  if (!task) {
    throw createHttpError(
      404,
      "TASK_NOT_FOUND",
      "No active assigned task found for this payment request."
    );
  }

  if (String(task.riderId) !== String(rider._id)) {
    throw createHttpError(
      403,
      "FORBIDDEN_TASK_ACCESS",
      "You are not assigned to this task."
    );
  }

  if (["CANCELLED", "REASSIGNED", "COMPLETED", "FAILED"].includes(task.taskStatus)) {
    throw createHttpError(
      409,
      "TASK_NOT_ACTIVE",
      `Cannot collect payment on a ${task.taskStatus.toLowerCase()} task.`
    );
  }

  const order = await Order.findById(
    orderId && mongoose.isValidObjectId(orderId) ? orderId : task.orderId
  );
  if (!order) {
    throw createHttpError(404, "ORDER_NOT_FOUND", "Linked order not found.");
  }

  if (String(order._id) !== String(task.orderId)) {
    throw createHttpError(
      400,
      "TASK_ORDER_MISMATCH",
      "Provided task does not match the specified order."
    );
  }

  return { task, order };
}

/**
 * Atomic QR settlement shared by webhook reconciliation & server-side Razorpay status sync.
 */
async function settleVerifiedQrCollection({
  collection,
  paymentId = "",
  capturedRupees,
  gatewayPayload = {},
  dedupeEventId = null,
  actorType = "WEBHOOK",
}) {
  const now = new Date();
  const update = {
    $set: {
      collectionStatus: "COLLECTED",
      verificationStatus: "WEBHOOK_VERIFIED",
      amountCollected: capturedRupees,
      ...(paymentId ? { razorpayPaymentId: paymentId } : {}),
      paymentReference: paymentId || collection.razorpayQrId,
      gatewayPayload,
      collectedAt: now,
      verifiedAt: now,
      reconciliationStatus: "NOT_APPLICABLE",
    },
  };
  if (dedupeEventId) {
    update.$addToSet = { webhookEventIds: dedupeEventId };
  }

  const settledCollection = await RiderPaymentCollection.findOneAndUpdate(
    {
      _id: collection._id,
      collectionStatus: { $in: ["QR_CREATED", "PENDING"] },
    },
    update,
    { returnDocument: "after" }
  );

  if (!settledCollection) {
    return null;
  }

  const orderDoc = await Order.findById(settledCollection.orderId).select("status").lean();
  await Order.updateOne(
    { _id: settledCollection.orderId },
    {
      $set: {
        "payment.status": "paid",
        "payment.method": "upi",
        "payment.transactionId": paymentId || settledCollection.collectionId,
        ...(paymentId ? { "payment.razorpayPaymentId": paymentId } : {}),
        "payment.amount": capturedRupees,
        "payment.paidAt": now,
        paidAt: now,
      },
      $push: {
        history: {
          status: orderDoc?.status || "accepted",
          changedAt: now,
          note: `COP UPI QR payment ₹${capturedRupees} verified via Razorpay (${paymentId || settledCollection.razorpayQrId})`,
        },
      },
    }
  );

  await Promise.allSettled([
    delCache(`tracking:${String(settledCollection.orderId)}`),
    delCachePattern("orders:*"),
  ]);

  await logRiderActivity({
    riderId: settledCollection.riderId,
    actorType,
    action: "PAYMENT_VERIFIED",
    entityType: "PAYMENT_COLLECTION",
    entityId: settledCollection.collectionId,
    orderId: settledCollection.orderId,
    taskId: settledCollection.taskId,
    message: `Razorpay verified ₹${capturedRupees} UPI QR payment (${paymentId || settledCollection.razorpayQrId}) for Order ${settledCollection.orderNumber}.`,
    metadata: {
      collectionId: settledCollection.collectionId,
      paymentAttemptId: settledCollection.paymentAttemptId,
      paymentPurpose: settledCollection.paymentPurpose,
      razorpayQrId: settledCollection.razorpayQrId,
      razorpayPaymentId: paymentId,
      amountCollected: capturedRupees,
    },
  });

  emitLogisticsEvent({
    riderObjectId: settledCollection.riderId,
    taskObjectId: settledCollection.taskId,
    riderEvent: "payment:verified",
    adminEvent: "payment:verified",
    taskEvent: "payment:verified",
    payload: {
      collectionId: settledCollection.collectionId,
      paymentReference: paymentId || settledCollection.collectionId,
      orderId: String(settledCollection.orderId),
      orderNumber: settledCollection.orderNumber,
      taskObjectId: String(settledCollection.taskId),
      razorpayQrId: settledCollection.razorpayQrId,
      razorpayPaymentId: paymentId,
      paymentMethod: "UPI_QR",
      paymentPurpose: settledCollection.paymentPurpose,
      verificationStatus: "WEBHOOK_VERIFIED",
      amountCollected: capturedRupees,
      verifiedAt: now.toISOString(),
    },
  });

  return settledCollection;
}

/**
 * Flags unexpected payment captured after order cancellation, expiry/cancellation, or rider reassignment.
 */
async function flagPostLifecyclePaymentForRefund({
  collection,
  paymentId = "",
  capturedRupees = 0,
  gatewayPayload = {},
  dedupeEventId = null,
  reason = "Payment received after order cancellation or QR expiry/reassignment — refund/reconciliation required.",
}) {
  const now = new Date();
  const update = {
    $set: {
      collectionStatus: "REFUND_REQUIRED",
      verificationStatus: "REFUND_REQUIRED",
      amountCollected: capturedRupees,
      ...(paymentId ? { razorpayPaymentId: paymentId } : {}),
      paymentReference: paymentId || collection.razorpayQrId,
      failureReason: reason,
      gatewayPayload,
      verifiedAt: now,
      reconciliationStatus: "PENDING_RECONCILIATION",
    },
  };
  if (dedupeEventId) {
    update.$addToSet = { webhookEventIds: dedupeEventId };
  }

  const flagged = await RiderPaymentCollection.findByIdAndUpdate(
    collection._id,
    update,
    { returnDocument: "after" }
  );

  await logRiderActivity({
    riderId: collection.riderId,
    actorType: "WEBHOOK",
    action: "PAYMENT_FAILED",
    entityType: "PAYMENT_COLLECTION",
    entityId: collection.collectionId,
    orderId: collection.orderId,
    taskId: collection.taskId,
    message: `REFUND REQUIRED: Razorpay captured ₹${capturedRupees} (${paymentId || collection.razorpayQrId}) for Order ${collection.orderNumber}: ${reason}`,
    metadata: {
      collectionId: collection.collectionId,
      razorpayPaymentId: paymentId,
      razorpayQrId: collection.razorpayQrId,
      reason,
    },
  });

  emitLogisticsEvent({
    riderObjectId: collection.riderId,
    taskObjectId: collection.taskId,
    riderEvent: "payment:failed",
    adminEvent: "payment:refund-required",
    taskEvent: "payment:failed",
    payload: {
      collectionId: collection.collectionId,
      orderId: String(collection.orderId),
      orderNumber: collection.orderNumber,
      razorpayQrId: collection.razorpayQrId,
      razorpayPaymentId: paymentId,
      status: "REFUND_REQUIRED",
      reason,
    },
  });

  return flagged;
}

/**
 * Cancel open pending Rider QRs when an Order is cancelled or a Rider task is reassigned/cancelled.
 */
export async function cancelPendingRiderPaymentCollections({
  orderId = null,
  taskId = null,
  reason = "Order cancelled or rider task reassigned",
  razorpayClient = null,
  session = null,
}) {
  const query = {
    collectionStatus: { $in: ["QR_CREATED", "PENDING"] },
  };
  if (taskId) query.taskId = taskId;
  else if (orderId) query.orderId = orderId;
  else return 0;

  const opts = session ? { session } : {};
  const openCols = await RiderPaymentCollection.find(query, null, opts);
  if (openCols.length === 0) return 0;

  const client = tryGetOptionalRazorpayClient(razorpayClient);
  for (const col of openCols) {
    if (client && col.razorpayQrId && typeof client.qrCode?.close === "function") {
      try {
        await client.qrCode.close(col.razorpayQrId);
      } catch {
        // Non-fatal if Razorpay QR already closed/expired
      }
    }
    col.collectionStatus = "CANCELLED";
    col.failureReason = reason;
    await col.save(opts);
  }

  return openCols.length;
}

/**
 * Create (or reuse non-expired) dynamic Razorpay UPI QR tied strictly to exact server amount, order & rider.
 * Prevents duplicate pending QRs for the same order unless prior QR expired, failed, or was cancelled.
 */
export async function generateRiderPaymentQr({
  rider,
  taskId = null,
  orderId = null,
  forceRegenerate = false,
  expiresInSeconds = 900,
  razorpayClient = null,
  req = null,
}) {
  const { task, order } = await resolveAssignedTaskAndOrder({
    taskId,
    orderId,
    rider,
  });

  const { amountExpected, amountInPaise, currency, isCop } =
    await evaluateOrderCollectibility(order);

  const client = getRazorpayClient(razorpayClient);

  // Return existing active non-expired QR rather than generating duplicates while payment may be in flight
  const activeExisting = await RiderPaymentCollection.findOne({
    orderId: order._id,
    paymentMethod: { $in: ["UPI_QR", "RAZORPAY_QR"] },
    collectionStatus: { $in: ["QR_CREATED", "PENDING"] },
    qrExpiresAt: { $gt: new Date() },
  }).sort({ createdAt: -1 });

  if (activeExisting) {
    // Opportunistically verify if Razorpay already captured this active QR
    if (
      activeExisting.razorpayQrId &&
      typeof client.qrCode?.fetch === "function"
    ) {
      try {
        const fetchedQr = await client.qrCode.fetch(activeExisting.razorpayQrId);
        if (fetchedQr?.status === "closed" && fetchedQr?.close_reason === "expired") {
          activeExisting.collectionStatus = "EXPIRED";
          await activeExisting.save();
        } else if (
          Number(fetchedQr?.payments_amount_received || 0) >= amountInPaise
        ) {
          throw createHttpError(
            409,
            "PAYMENT_ALREADY_PENDING_VERIFICATION",
            "Customer payment was already received on the active QR. Refresh payment status."
          );
        }
      } catch (fetchErr) {
        if (fetchErr?.code === "PAYMENT_ALREADY_PENDING_VERIFICATION") {
          throw fetchErr;
        }
      }
    }

    if (["QR_CREATED", "PENDING"].includes(activeExisting.collectionStatus)) {
      if (forceRegenerate && String(activeExisting.taskId) !== String(task._id)) {
        // Active QR belongs to an earlier reassigned task; cancel cleanly before issuing fresh QR
        activeExisting.collectionStatus = "CANCELLED";
        activeExisting.failureReason = "Cancelled due to task reassignment.";
        await activeExisting.save();
      } else {
        return {
          reusedExisting: true,
          collection: activeExisting,
        };
      }
    }
  }

  const ttlSec = Math.min(Math.max(Number(expiresInSeconds || 900), 120), 3600);
  const nowSec = Math.floor(Date.now() / 1000);
  const closeByUnix = nowSec + ttlSec;
  const qrExpiresAt = new Date(closeByUnix * 1000);
  const paymentPurpose =
    task.operationType === "PICKUP" || isCop ? "COP" : "DELIVERY_COLLECTION";

  const collection = new RiderPaymentCollection({
    orderId: order._id,
    orderNumber: order.orderId || "",
    customerId: order.userId || order.customerId || null,
    riderId: rider._id,
    taskId: task._id,
    paymentPurpose,
    paymentMethod: "UPI_QR",
    paymentGateway: "RAZORPAY",
    currency,
    amountExpected,
    amountCollected: 0,
    collectionStatus: "QR_CREATED",
    verificationStatus: "UNVERIFIED",
    reconciliationStatus: "NOT_APPLICABLE",
    qrExpiresAt,
  });

  await collection.validate();

  let qrResponse;
  try {
    qrResponse = await client.qrCode.create({
      type: "upi_qr",
      name: `Zusko ${paymentPurpose} #${order.orderId || order._id}`,
      usage: "single_use",
      fixed_amount: true,
      payment_amount: amountInPaise,
      description: `Zusko ${paymentPurpose} Payment (#${order.orderId || order._id})`,
      close_by: closeByUnix,
      notes: {
        internal_order_id: String(order._id),
        order_number: String(order.orderId || ""),
        customer_id: String(order.userId || order.customerId || ""),
        rider_id: String(rider.riderId),
        rider_object_id: String(rider._id),
        task_id: String(task._id),
        task_code: String(task.taskId || ""),
        payment_attempt_id: String(collection.paymentAttemptId || ""),
        payment_purpose: paymentPurpose,
        source: "zusko_rider_collection",
      },
    });
  } catch (err) {
    const rzpDesc =
      err?.error?.description || err?.description || err?.message || "Razorpay QR API failed.";
    const rzpCode = String(err?.error?.code || "").toUpperCase();
    const isPermissionMissing =
      rzpCode === "BAD_REQUEST_ERROR" &&
      (rzpDesc.toLowerCase().includes("qr") ||
        rzpDesc.toLowerCase().includes("not enabled") ||
        rzpDesc.toLowerCase().includes("feature"));

    throw createHttpError(
      502,
      isPermissionMissing ? "RAZORPAY_QR_FEATURE_NOT_ENABLED" : "RAZORPAY_QR_FAILED",
      isPermissionMissing
        ? `Razorpay Dynamic UPI QR API (Smart Collect / QR Codes) is not enabled on this merchant account: ${rzpDesc}`
        : `Razorpay QR creation failed: ${rzpDesc}`
    );
  }

  collection.razorpayQrId = qrResponse.id;
  collection.qrImageUrl = qrResponse.image_url || "";
  collection.qrShortUrl = qrResponse.short_url || "";
  collection.qrExpiresAt = qrResponse.close_by
    ? new Date(Number(qrResponse.close_by) * 1000)
    : qrExpiresAt;
  collection.paymentReference = collection.collectionId || qrResponse.id;
  collection.gatewayPayload = qrResponse;

  await collection.save();

  // Do NOT overwrite order.payment.method during pending QR creation so COP identity remains intact until verified paid
  await Order.updateOne(
    { _id: order._id },
    {
      $set: {
        qrId: collection.razorpayQrId,
        qrLink: collection.qrShortUrl || collection.qrImageUrl,
        qrGeneratedAt: new Date(),
        qrExpiresAt: collection.qrExpiresAt,
      },
    }
  );
  await delCache(`tracking:${String(order._id)}`);

  await logRiderActivity({
    riderId: rider._id,
    actorType: "RIDER",
    actorId: rider._id,
    action: "QR_GENERATED",
    entityType: "PAYMENT_COLLECTION",
    entityId: collection.collectionId,
    orderId: order._id,
    taskId: task._id,
    message: `Generated Razorpay dynamic UPI QR (${collection.razorpayQrId}) for ₹${amountExpected} [${paymentPurpose}] on Order ${order.orderId || order._id}.`,
    metadata: {
      collectionId: collection.collectionId,
      paymentAttemptId: collection.paymentAttemptId,
      paymentPurpose,
      razorpayQrId: collection.razorpayQrId,
      amountExpected,
      qrExpiresAt: collection.qrExpiresAt,
    },
    req,
  });

  emitLogisticsEvent({
    riderObjectId: rider._id,
    taskObjectId: task._id,
    adminEvent: "payment:qr-generated",
    taskEvent: "payment:qr-generated",
    payload: {
      collectionId: collection.collectionId,
      paymentAttemptId: collection.paymentAttemptId,
      orderId: String(order._id),
      orderNumber: order.orderId,
      taskId: task.taskId,
      razorpayQrId: collection.razorpayQrId,
      paymentPurpose,
      amountExpected,
      qrExpiresAt: collection.qrExpiresAt,
      riderId: rider.riderId,
    },
  });

  return {
    reusedExisting: false,
    collection,
  };
}

/**
 * Fetch collection status safely, handle expiry deterministically, and optionally reconcile
 * delayed webhooks against Razorpay's authoritative server-side QR/payment APIs.
 */
export async function getPaymentCollectionStatus({
  collectionIdentifier,
  riderId = null,
  razorpayClient = null,
}) {
  const raw = String(collectionIdentifier || "").trim();
  const collection = mongoose.isValidObjectId(raw)
    ? await RiderPaymentCollection.findById(raw)
    : await RiderPaymentCollection.findOne({ collectionId: raw });

  if (!collection) {
    throw createHttpError(404, "COLLECTION_NOT_FOUND", "Payment collection not found.");
  }

  if (riderId && String(collection.riderId) !== String(riderId)) {
    throw createHttpError(
      403,
      "FORBIDDEN_COLLECTION_ACCESS",
      "You are not authorized to inspect this payment collection."
    );
  }

  // Deterministic expiry check before treating any uncollected QR as active
  if (
    ["QR_CREATED", "PENDING"].includes(collection.collectionStatus) &&
    collection.qrExpiresAt &&
    new Date(collection.qrExpiresAt).getTime() <= Date.now()
  ) {
    const expiredDoc = await RiderPaymentCollection.findOneAndUpdate(
      {
        _id: collection._id,
        collectionStatus: { $in: ["QR_CREATED", "PENDING"] },
      },
      {
        $set: {
          collectionStatus: "EXPIRED",
          failureReason: "QR payment window expired before confirmation.",
        },
      },
      { returnDocument: "after" }
    );

    if (expiredDoc) {
      await logRiderActivity({
        riderId: expiredDoc.riderId,
        actorType: "SYSTEM",
        action: "PAYMENT_EXPIRED",
        entityType: "PAYMENT_COLLECTION",
        entityId: expiredDoc.collectionId,
        orderId: expiredDoc.orderId,
        taskId: expiredDoc.taskId,
        message: `Razorpay QR ${expiredDoc.razorpayQrId} expired without settlement.`,
      });

      emitLogisticsEvent({
        riderObjectId: expiredDoc.riderId,
        taskObjectId: expiredDoc.taskId,
        riderEvent: "payment:expired",
        adminEvent: "payment:expired",
        taskEvent: "payment:expired",
        payload: {
          collectionId: expiredDoc.collectionId,
          orderId: String(expiredDoc.orderId),
          orderNumber: expiredDoc.orderNumber,
          razorpayQrId: expiredDoc.razorpayQrId,
          status: "EXPIRED",
        },
      });
      return expiredDoc;
    }
  }

  // Fallback server-side gateway verification when QR is still pending and Razorpay API is available
  if (
    ["QR_CREATED", "PENDING"].includes(collection.collectionStatus) &&
    collection.razorpayQrId
  ) {
    const client = tryGetOptionalRazorpayClient(razorpayClient);
    if (client && typeof client.qrCode?.fetch === "function") {
      try {
        const fetchedQr = await client.qrCode.fetch(collection.razorpayQrId);
        const expectedPaise = Math.round(Number(collection.amountExpected || 0) * 100);
        const receivedPaise = Number(fetchedQr?.payments_amount_received || 0);

        if (receivedPaise > 0) {
          let verifiedPayment = null;
          if (typeof client.qrCode?.fetchAllPayments === "function") {
            const paymentsList = await client.qrCode.fetchAllPayments(collection.razorpayQrId);
            const items = Array.isArray(paymentsList?.items) ? paymentsList.items : [];
            verifiedPayment =
              items.find(
                (p) =>
                  String(p.status || "").toLowerCase() === "captured" &&
                  String(p.currency || "INR").toUpperCase() === "INR" &&
                  Number(p.amount || 0) === expectedPaise
              ) || null;
          } else if (receivedPaise === expectedPaise && fetchedQr?.status === "closed") {
            verifiedPayment = {
              id: `qr_poll_${collection.razorpayQrId}`,
              amount: receivedPaise,
              currency: "INR",
            };
          }

          if (verifiedPayment) {
            const [orderCheck, taskCheck] = await Promise.all([
              Order.findById(collection.orderId).select("status").lean(),
              RiderOrderTask.findById(collection.taskId).select("taskStatus").lean(),
            ]);

            const capturedRupees = Number((expectedPaise / 100).toFixed(2));
            if (
              orderCheck?.status === "cancelled" ||
              ["CANCELLED", "REASSIGNED"].includes(taskCheck?.taskStatus)
            ) {
              return await flagPostLifecyclePaymentForRefund({
                collection,
                paymentId: verifiedPayment.id || "",
                capturedRupees,
                gatewayPayload: fetchedQr,
                reason:
                  "Payment captured in Razorpay after order cancellation or task reassignment.",
              });
            }

            const settled = await settleVerifiedQrCollection({
              collection,
              paymentId: verifiedPayment.id || "",
              capturedRupees,
              gatewayPayload: fetchedQr,
              actorType: "SYSTEM",
            });
            if (settled) return settled;
          }
        } else if (
          fetchedQr?.status === "closed" &&
          String(fetchedQr?.close_reason || "").toLowerCase() === "expired"
        ) {
          const expiredByGateway = await RiderPaymentCollection.findOneAndUpdate(
            {
              _id: collection._id,
              collectionStatus: { $in: ["QR_CREATED", "PENDING"] },
            },
            {
              $set: {
                collectionStatus: "EXPIRED",
                failureReason: "Razorpay confirmed QR closed/expired.",
                gatewayPayload: fetchedQr,
              },
            },
            { returnDocument: "after" }
          );
          if (expiredByGateway) return expiredByGateway;
        }
      } catch {
        // Ignore transient Razorpay poll errors when dummy test IDs or offline in tests
      }
    }
  }

  return collection;
}

/**
 * Record cash collection separately after explicit physical receipt confirmation.
 * Closes any active pending QR on the order so Customer & Rider cannot settle both Cash and QR.
 */
export async function recordRiderCashCollection({
  rider,
  taskId = null,
  orderId = null,
  amountCollected,
  notes = "",
  confirmCashReceived = undefined,
  requireExplicitConfirmation = false,
  razorpayClient = null,
  req = null,
}) {
  if (requireExplicitConfirmation || confirmCashReceived !== undefined) {
    if (confirmCashReceived !== true) {
      throw createHttpError(
        400,
        "CASH_RECEIPT_CONFIRMATION_REQUIRED",
        "You must explicitly confirm that full physical cash has been received from the customer."
      );
    }
  }

  const { task, order } = await resolveAssignedTaskAndOrder({
    taskId,
    orderId,
    rider,
  });

  const { amountExpected, amountInPaise, isCop } =
    await evaluateOrderCollectibility(order);

  const numericCollected = Number(amountCollected);
  if (!Number.isFinite(numericCollected) || numericCollected <= 0) {
    throw createHttpError(
      400,
      "INVALID_CASH_AMOUNT",
      "amountCollected must be a positive number."
    );
  }

  const collectedPaise = Math.round(numericCollected * 100);
  if (collectedPaise !== amountInPaise) {
    throw createHttpError(
      400,
      "CASH_AMOUNT_MISMATCH",
      `Collected cash amount (₹${numericCollected}) does not match authoritative payable total (₹${amountExpected}). Partial cash collection is not allowed.`
    );
  }

  // Cancel any open pending QR on the order first (and ensure no live QR capture is pending)
  const openQrs = await RiderPaymentCollection.find({
    orderId: order._id,
    paymentMethod: { $in: ["UPI_QR", "RAZORPAY_QR"] },
    collectionStatus: { $in: ["QR_CREATED", "PENDING"] },
  });

  if (openQrs.length > 0) {
    const client = tryGetOptionalRazorpayClient(razorpayClient);
    for (const openQr of openQrs) {
      if (client && openQr.razorpayQrId && typeof client.qrCode?.fetch === "function") {
        try {
          const qrState = await client.qrCode.fetch(openQr.razorpayQrId);
          if (Number(qrState?.payments_amount_received || 0) >= amountInPaise) {
            throw createHttpError(
              409,
              "ORDER_ALREADY_PAID_VIA_QR",
              "A UPI QR payment was already received for this order. Refresh QR status instead of collecting cash."
            );
          }
          if (typeof client.qrCode?.close === "function") {
            await client.qrCode.close(openQr.razorpayQrId).catch(() => {});
          }
        } catch (err) {
          if (err?.code === "ORDER_ALREADY_PAID_VIA_QR") {
            throw err;
          }
        }
      }
      openQr.collectionStatus = "CANCELLED";
      openQr.failureReason = "Cancelled because full cash payment was confirmed by Rider.";
      await openQr.save();
    }
  }

  const now = new Date();
  const paymentPurpose =
    task.operationType === "PICKUP" || isCop ? "COP" : "DELIVERY_COLLECTION";
  const confirmationStatement =
    "I confirm that I have physically received the full payment in cash from the customer.";

  let collection;
  try {
    collection = new RiderPaymentCollection({
      orderId: order._id,
      orderNumber: order.orderId || "",
      customerId: order.userId || order.customerId || null,
      riderId: rider._id,
      taskId: task._id,
      paymentPurpose,
      paymentMethod: "CASH",
      paymentGateway: "OFFLINE_CASH",
      currency: "INR",
      amountExpected,
      amountCollected: Number((collectedPaise / 100).toFixed(2)),
      collectionStatus: "COLLECTED",
      verificationStatus: "CASH_RECORDED",
      reconciliationStatus: "PENDING_RECONCILIATION",
      paymentReference: `CASH_${rider.riderId}_${Date.now()}`,
      gatewayPayload: {
        notes: String(notes || "").trim(),
        confirmCashReceived: true,
      },
      collectedAt: now,
      verifiedAt: now,
      cashConfirmedAt: now,
      cashConfirmationText: confirmationStatement,
    });
    await collection.save();
  } catch (err) {
    if (err?.code === 11000) {
      throw createHttpError(
        409,
        "DUPLICATE_PAYMENT_SETTLEMENT",
        "A verified payment or cash collection already exists for this order."
      );
    }
    throw err;
  }

  await Order.updateOne(
    { _id: order._id, "payment.status": { $ne: "paid" } },
    {
      $set: {
        "payment.status": "paid",
        "payment.method": "CASH",
        "payment.amount": collection.amountCollected,
        "payment.transactionId": collection.collectionId,
        "payment.paidAt": now,
        paidAt: now,
      },
      $push: {
        history: {
          status: order.status,
          changedAt: now,
          note: `${paymentPurpose} cash ₹${collection.amountCollected} collected by Rider ${rider.name} (${rider.riderId}) [${collection.collectionId}] — Pending company reconciliation`,
        },
      },
    }
  );

  await Promise.allSettled([
    delCache(`tracking:${String(order._id)}`),
    delCachePattern("orders:*"),
  ]);

  await logRiderActivity({
    riderId: rider._id,
    actorType: "RIDER",
    actorId: rider._id,
    action: "CASH_COLLECTED",
    entityType: "PAYMENT_COLLECTION",
    entityId: collection.collectionId,
    orderId: order._id,
    taskId: task._id,
    message: `Recorded ${paymentPurpose} offline CASH collection ₹${collection.amountCollected} for Order ${order.orderId || order._id}.`,
    metadata: {
      collectionId: collection.collectionId,
      paymentAttemptId: collection.paymentAttemptId,
      paymentPurpose,
      amountCollected: collection.amountCollected,
      reconciliationStatus: collection.reconciliationStatus,
      notes: String(notes || "").trim(),
    },
    req,
  });

  emitLogisticsEvent({
    riderObjectId: rider._id,
    taskObjectId: task._id,
    riderEvent: "payment:verified",
    adminEvent: "payment:verified",
    taskEvent: "payment:verified",
    payload: {
      collectionId: collection.collectionId,
      paymentReference: collection.collectionId,
      orderId: String(order._id),
      orderNumber: order.orderId,
      taskId: task.taskId,
      paymentMethod: "CASH",
      paymentPurpose,
      verificationStatus: "CASH_RECORDED",
      reconciliationStatus: "PENDING_RECONCILIATION",
      amountCollected: collection.amountCollected,
      riderId: rider.riderId,
      verifiedAt: now.toISOString(),
    },
  });

  return collection;
}

/**
 * Verify Razorpay webhook HMAC signature using timing-safe comparison on raw payload bytes.
 */
export function verifyRazorpayWebhookSignature(rawPayload, signatureHeader) {
  const webhookSecret =
    process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET;
  if (!signatureHeader || !webhookSecret) {
    return false;
  }

  const payloadString = Buffer.isBuffer(rawPayload)
    ? rawPayload.toString("utf8")
    : typeof rawPayload === "string"
    ? rawPayload
    : JSON.stringify(rawPayload || {});

  const expectedHex = crypto
    .createHmac("sha256", webhookSecret)
    .update(payloadString)
    .digest("hex");

  const sigBuf = Buffer.from(String(signatureHeader).trim(), "utf8");
  const expectedBuf = Buffer.from(expectedHex, "utf8");
  if (sigBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(sigBuf, expectedBuf);
}

/**
 * Reconcile Rider QR & COP payment webhooks idempotently.
 * Handles: payment.captured, qr_code.credited, qr_code.closed, payment.failed.
 * Flags payments received after cancellation, expiry, cancellation, or rider reassignment as REFUND_REQUIRED.
 */
export async function reconcileRiderRazorpayWebhook({
  event,
  eventId = "",
}) {
  const eventName = event?.event;
  if (
    !["payment.captured", "qr_code.credited", "qr_code.closed", "payment.failed"].includes(
      eventName
    )
  ) {
    return { handledRiderCollection: false };
  }

  const paymentEntity = event?.payload?.payment?.entity || null;
  const qrEntity = event?.payload?.qr_code?.entity || null;

  const qrId =
    qrEntity?.id || paymentEntity?.qr_code_id || paymentEntity?.notes?.razorpay_qr_id || "";
  const paymentAttemptId =
    paymentEntity?.notes?.payment_attempt_id || qrEntity?.notes?.payment_attempt_id || "";
  const internalOrderId =
    paymentEntity?.notes?.internal_order_id || qrEntity?.notes?.internal_order_id || "";
  const orderNumber =
    paymentEntity?.notes?.order_number || qrEntity?.notes?.order_number || "";
  const sourceTag = paymentEntity?.notes?.source || qrEntity?.notes?.source || "";

  let collection = null;
  if (qrId) {
    collection = await RiderPaymentCollection.findOne({ razorpayQrId: qrId }).sort({
      createdAt: -1,
    });
  }

  if (!collection && paymentAttemptId) {
    collection = await RiderPaymentCollection.findOne({ paymentAttemptId }).sort({
      createdAt: -1,
    });
  }

  if (!collection && sourceTag === "zusko_rider_collection") {
    if (internalOrderId && mongoose.isValidObjectId(internalOrderId)) {
      collection = await RiderPaymentCollection.findOne({
        orderId: internalOrderId,
        paymentMethod: { $in: ["UPI_QR", "RAZORPAY_QR"] },
      }).sort({ createdAt: -1 });
    } else if (orderNumber) {
      collection = await RiderPaymentCollection.findOne({
        orderNumber,
        paymentMethod: { $in: ["UPI_QR", "RAZORPAY_QR"] },
      }).sort({ createdAt: -1 });
    }
  }

  if (!collection) {
    return { handledRiderCollection: false };
  }

  const dedupeEventId =
    eventId ||
    `${eventName}:${paymentEntity?.id || qrEntity?.id || collection.collectionId}`;

  if (collection.webhookEventIds?.includes(dedupeEventId)) {
    return {
      handledRiderCollection: true,
      duplicate: true,
      status: 200,
      collection,
    };
  }

  // Handle qr_code.closed
  if (eventName === "qr_code.closed") {
    if (["COLLECTED", "REFUND_REQUIRED", "REFUNDED"].includes(collection.collectionStatus)) {
      return { handledRiderCollection: true, duplicate: true, status: 200, collection };
    }
    const closeReason = String(qrEntity?.close_reason || "").toLowerCase();
    const isExpired =
      closeReason === "expired" ||
      (collection.qrExpiresAt &&
        new Date(collection.qrExpiresAt).getTime() <= Date.now());

    collection.collectionStatus = isExpired ? "EXPIRED" : "CANCELLED";
    collection.failureReason = isExpired
      ? "QR expired before payment completion."
      : `QR closed (${closeReason || "cancelled"}).`;
    collection.gatewayPayload = event;
    collection.webhookEventIds.push(dedupeEventId);
    await collection.save();

    await logRiderActivity({
      riderId: collection.riderId,
      actorType: "WEBHOOK",
      action: "PAYMENT_EXPIRED",
      entityType: "PAYMENT_COLLECTION",
      entityId: collection.collectionId,
      orderId: collection.orderId,
      taskId: collection.taskId,
      message: `Razorpay QR ${collection.razorpayQrId} closed (${collection.collectionStatus}).`,
    });

    emitLogisticsEvent({
      riderObjectId: collection.riderId,
      taskObjectId: collection.taskId,
      riderEvent: "payment:expired",
      adminEvent: "payment:expired",
      taskEvent: "payment:expired",
      payload: {
        collectionId: collection.collectionId,
        orderId: String(collection.orderId),
        orderNumber: collection.orderNumber,
        razorpayQrId: collection.razorpayQrId,
        status: collection.collectionStatus,
      },
    });

    return { handledRiderCollection: true, status: 200, collection };
  }

  // Handle payment.failed
  if (eventName === "payment.failed") {
    if (["COLLECTED", "REFUND_REQUIRED", "REFUNDED"].includes(collection.collectionStatus)) {
      return { handledRiderCollection: true, duplicate: true, status: 200, collection };
    }

    const reason = paymentEntity?.error_description || "Gateway payment failure";
    collection.collectionStatus = "FAILED";
    collection.verificationStatus = "FAILED";
    collection.failureReason = reason;
    collection.gatewayPayload = event;
    collection.webhookEventIds.push(dedupeEventId);
    await collection.save();

    await logRiderActivity({
      riderId: collection.riderId,
      actorType: "WEBHOOK",
      action: "PAYMENT_FAILED",
      entityType: "PAYMENT_COLLECTION",
      entityId: collection.collectionId,
      orderId: collection.orderId,
      taskId: collection.taskId,
      message: `UPI QR payment failed for Order ${collection.orderNumber}: ${reason}`,
      metadata: {
        razorpayPaymentId: paymentEntity?.id || null,
        errorCode: paymentEntity?.error_code || null,
      },
    });

    emitLogisticsEvent({
      riderObjectId: collection.riderId,
      taskObjectId: collection.taskId,
      riderEvent: "payment:failed",
      adminEvent: "payment:failed",
      taskEvent: "payment:failed",
      payload: {
        collectionId: collection.collectionId,
        orderId: String(collection.orderId),
        orderNumber: collection.orderNumber,
        razorpayQrId: collection.razorpayQrId,
        status: "FAILED",
        reason,
      },
    });

    return { handledRiderCollection: true, status: 200, collection };
  }

  // Handle payment.captured OR qr_code.credited
  const paymentId = paymentEntity?.id || "";
  if (
    collection.collectionStatus === "COLLECTED" &&
    collection.verificationStatus === "WEBHOOK_VERIFIED"
  ) {
    return {
      handledRiderCollection: true,
      duplicate: true,
      status: 200,
      collection,
    };
  }

  const paidCurrency = String(paymentEntity?.currency || "INR").toUpperCase();
  const paidPaise = Number(
    paymentEntity?.amount ?? qrEntity?.payments_amount_received ?? 0
  );
  const expectedPaise = Math.round(Number(collection.amountExpected || 0) * 100);
  const capturedRupees = Number((paidPaise / 100).toFixed(2));

  // Verify currency & exact amount
  if (paidCurrency !== "INR" || paidPaise !== expectedPaise || paidPaise <= 0) {
    collection.collectionStatus = "FAILED";
    collection.verificationStatus = "MISMATCH";
    collection.amountCollected = capturedRupees;
    collection.paymentReference = paymentId;
    collection.failureReason = `Payment amount/currency mismatch. Expected ₹${collection.amountExpected} INR, got ₹${capturedRupees} ${paidCurrency}.`;
    collection.gatewayPayload = event;
    collection.webhookEventIds.push(dedupeEventId);
    await collection.save();

    await logRiderActivity({
      riderId: collection.riderId,
      actorType: "WEBHOOK",
      action: "PAYMENT_FAILED",
      entityType: "PAYMENT_COLLECTION",
      entityId: collection.collectionId,
      orderId: collection.orderId,
      taskId: collection.taskId,
      message: collection.failureReason,
      metadata: {
        expectedPaise,
        paidPaise,
        paidCurrency,
        razorpayPaymentId: paymentId,
      },
    });

    emitLogisticsEvent({
      riderObjectId: collection.riderId,
      taskObjectId: collection.taskId,
      riderEvent: "payment:failed",
      adminEvent: "payment:failed",
      taskEvent: "payment:failed",
      payload: {
        collectionId: collection.collectionId,
        orderId: String(collection.orderId),
        orderNumber: collection.orderNumber,
        status: "FAILED",
        reason: "Payment amount or currency mismatch",
        expectedAmount: collection.amountExpected,
        receivedAmount: capturedRupees,
        currency: paidCurrency,
      },
    });

    return {
      handledRiderCollection: true,
      mismatch: true,
      status: 400,
      message: "Payment amount or currency mismatch.",
      collection,
    };
  }

  // Edge cases #10-15: Check Order cancellation, Task cancellation/reassignment, Expired QR, or Existing settlement
  const [orderCheck, taskCheck, existingSettlement] = await Promise.all([
    Order.findById(collection.orderId).select("status payment").lean(),
    RiderOrderTask.findById(collection.taskId).select("taskStatus").lean(),
    RiderPaymentCollection.findOne({
      orderId: collection.orderId,
      collectionStatus: "COLLECTED",
      verificationStatus: { $in: ["WEBHOOK_VERIFIED", "CASH_RECORDED"] },
    })
      .select("collectionId verificationStatus")
      .lean(),
  ]);

  const isExpiredQr =
    collection.collectionStatus === "EXPIRED" ||
    collection.collectionStatus === "CANCELLED" ||
    (collection.qrExpiresAt && new Date(collection.qrExpiresAt).getTime() <= Date.now());
  const isOrderCancelled = !orderCheck || orderCheck.status === "cancelled";
  const isTaskReplacedOrCancelled =
    !taskCheck || ["CANCELLED", "REASSIGNED"].includes(taskCheck.taskStatus);
  const isAlreadySettled =
    Boolean(existingSettlement) ||
    String(orderCheck?.payment?.status || "").toLowerCase() === "paid";

  if (isOrderCancelled || isExpiredQr || isTaskReplacedOrCancelled || isAlreadySettled) {
    const flagReason = isOrderCancelled
      ? "Payment captured after order cancellation — refund/reconciliation required."
      : isAlreadySettled
        ? `Duplicate payment received after order was already settled (${existingSettlement?.collectionId || "paid"}) — refund required.`
        : isTaskReplacedOrCancelled
          ? "Payment captured on QR for a reassigned/cancelled task — reconciliation/refund required."
          : "Late payment captured after QR expiration — cannot mark expired QR paid automatically.";

    const flagged = await flagPostLifecyclePaymentForRefund({
      collection,
      paymentId,
      capturedRupees,
      gatewayPayload: event,
      dedupeEventId,
      reason: flagReason,
    });

    return {
      handledRiderCollection: true,
      refundRequired: true,
      status: 200,
      message: flagReason,
      collection: flagged,
    };
  }

  const settledCollection = await settleVerifiedQrCollection({
    collection,
    paymentId,
    capturedRupees,
    gatewayPayload: event,
    dedupeEventId,
    actorType: "WEBHOOK",
  });

  if (!settledCollection) {
    return { handledRiderCollection: true, duplicate: true, status: 200 };
  }

  return {
    handledRiderCollection: true,
    status: 200,
    collection: settledCollection,
  };
}
