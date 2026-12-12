import crypto from "node:crypto";
import mongoose from "mongoose";
import Order from "../models/order.model.js";
import User from "../models/user.model.js";
import OrderEmailNotification from "../models/OrderEmailNotification.js";
import { sendEmail, getOrderMailFrom } from "../utils/sendEmail.js";
import {
  buildOrderDeliveredEmail,
  buildCustomerCancelledOrderEmail,
  buildAdminCancelledOrderEmail,
} from "../utils/orderEmails.js";
import { getOrGenerateOrderInvoicePdf } from "../utils/orderInvoicePdf.js";
import { dispatchJob, emailQueue } from "../queues/queueManager.js";
import {
  getNormalizedEnvVar,
  getWorkerEnv,
  scheduleBackgroundTask,
} from "../utils/runtime.js";
import logger from "../utils/logger.js";

export const ORDER_EMAIL_EVENTS = {
  ORDER_DELIVERED: "ORDER_DELIVERED",
  CUSTOMER_CANCELLED: "CUSTOMER_CANCELLED",
  ADMIN_CANCELLED: "ADMIN_CANCELLED",
};

const DEFAULT_MAX_ATTEMPTS = 4;
const LOCK_STALE_MS = 2 * 60 * 1000;
const DEFAULT_RETRY_DELAYS_MS = [1500, 4000, 8000];
const TEST_RETRY_DELAYS_MS = [15, 30, 60];

const pendingBackgroundTasks = new Set();

function trackTask(promise) {
  pendingBackgroundTasks.add(promise);
  promise.finally(() => {
    pendingBackgroundTasks.delete(promise);
  });
  return promise;
}

export async function waitForPendingOrderEmailTasks() {
  if (pendingBackgroundTasks.size === 0) return;
  await Promise.allSettled(Array.from(pendingBackgroundTasks));
}

function getFeedbackSigningSecret() {
  return (
    getNormalizedEnvVar("CANCELLATION_FEEDBACK_SECRET") ||
    getNormalizedEnvVar("JWT_SECRET") ||
    process.env.JWT_SECRET ||
    "zusko-cancellation-feedback-key"
  );
}

export function createCancellationFeedbackToken(order) {
  const orderMongoId = String(order?._id || "");
  const customerId = String(order?.customerId || "");
  if (!orderMongoId) return "";
  const payload = `${orderMongoId}:${customerId}:cancel-feedback`;
  return crypto
    .createHmac("sha256", getFeedbackSigningSecret())
    .update(payload)
    .digest("hex");
}

export function verifyCancellationFeedbackToken(order, token) {
  if (!order?._id || !token || typeof token !== "string") return false;
  const expected = createCancellationFeedbackToken(order);
  const actualBuf = Buffer.from(token.trim(), "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function buildOrderEmailEventKey(eventType, order) {
  const identifier = String(order?.orderId || order?._id || "").trim();
  return `${eventType}_${identifier}`;
}

function isValidEmail(email) {
  return typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

export async function resolveAuthoritativeCustomerRecipient(order) {
  if (isValidEmail(order?.customerEmail)) {
    return {
      email: order.customerEmail.trim().toLowerCase(),
      customerName: order.customerName || "Customer",
    };
  }

  if (order?.customerId && mongoose.Types.ObjectId.isValid(String(order.customerId))) {
    const user = await User.findById(order.customerId).select("email name").lean();
    if (isValidEmail(user?.email)) {
      return {
        email: user.email.trim().toLowerCase(),
        customerName: order.customerName || user.name || "Customer",
      };
    }
  }

  return {
    email: "",
    customerName: order?.customerName || "Customer",
  };
}

function getFrontendBaseUrl() {
  const raw =
    getNormalizedEnvVar("FRONTEND_URL") ||
    process.env.FRONTEND_URL ||
    "https://www.zusko.in";
  return raw.replace(/\/+$/, "");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureAndClaimNotification({
  eventKey,
  eventType,
  order,
  email,
  actor,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  forceRetry = false,
}) {
  const existing = await OrderEmailNotification.findOne({ eventKey }).lean();
  if (existing?.status === "sent") {
    return {
      claimed: false,
      reason: "already_sent",
      notification: existing,
    };
  }

  if (
    existing &&
    !forceRetry &&
    Number(existing.attempts || 0) >= Number(existing.maxAttempts || maxAttempts)
  ) {
    return {
      claimed: false,
      reason: "max_attempts_reached",
      notification: existing,
    };
  }

  let doc = existing;
  if (!doc) {
    try {
      doc = await OrderEmailNotification.findOneAndUpdate(
        { eventKey },
        {
          $setOnInsert: {
            eventKey,
            eventType,
            orderId: order._id,
            orderNumber: String(order.orderId || order._id),
            customerId: order.customerId || null,
            email: email || "",
            actor: actor || "system",
            status: "pending",
            attempts: 0,
            maxAttempts,
            lockedAt: null,
          },
        },
        { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
      ).lean();
    } catch (err) {
      if (err?.code === 11000) {
        doc = await OrderEmailNotification.findOne({ eventKey }).lean();
      } else {
        throw err;
      }
    }
  }

  if (!doc) {
    return { claimed: false, reason: "missing_record", notification: null };
  }
  if (doc.status === "sent") {
    return { claimed: false, reason: "already_sent", notification: doc };
  }

  const staleCutoff = new Date(Date.now() - LOCK_STALE_MS);
  const attemptsFilter = forceRetry ? {} : { attempts: { $lt: maxAttempts } };

  const claimed = await OrderEmailNotification.findOneAndUpdate(
    {
      _id: doc._id,
      status: { $ne: "sent" },
      ...attemptsFilter,
      $or: [{ lockedAt: null }, { lockedAt: { $lt: staleCutoff } }],
    },
    {
      $set: {
        lockedAt: new Date(),
        email: email || doc.email || "",
        actor: actor || doc.actor || "system",
        orderNumber: String(order.orderId || order._id),
        ...(forceRetry ? { maxAttempts: Math.max(Number(doc.maxAttempts || maxAttempts), Number(doc.attempts || 0) + 2) } : {}),
      },
      $inc: { attempts: 1 },
    },
    { returnDocument: "after" }
  ).lean();

  if (!claimed) {
    const latest = await OrderEmailNotification.findOne({ eventKey }).lean();
    return {
      claimed: false,
      reason: latest?.status === "sent" ? "already_sent" : "in_flight_or_exhausted",
      notification: latest,
    };
  }

  return {
    claimed: true,
    notification: claimed,
  };
}

async function markNotificationFailed(notificationId, { lastError, retryable, attempts, nextDelayMs = 5000, invoiceUrl = "", invoiceKey = "" }) {
  const nextRetryAt = retryable ? new Date(Date.now() + nextDelayMs) : null;
  await OrderEmailNotification.updateOne(
    { _id: notificationId },
    {
      $set: {
        status: "failed",
        lastError: String(lastError || "Email delivery failed").slice(0, 1000),
        lockedAt: null,
        nextRetryAt,
        invoiceAttached: false,
        ...(invoiceUrl ? { invoiceUrl } : {}),
        ...(invoiceKey ? { invoiceKey } : {}),
      },
    }
  );
  return { attempts };
}

export async function processOrderLifecycleEmailOnce({
  eventType,
  orderMongoId,
  actor = "system",
  reason = "",
  forceRetry = false,
  retryDelaysMs,
}) {
  if (!eventType || !orderMongoId || !mongoose.Types.ObjectId.isValid(String(orderMongoId))) {
    return { success: false, permanent: true, skipped: true, reason: "invalid_parameters" };
  }

  const order = await Order.findById(orderMongoId).lean();
  if (!order) {
    logger.warn(`[OrderEmail] Skipping ${eventType}: order ${orderMongoId} not found`);
    return { success: false, permanent: true, skipped: true, reason: "order_not_found" };
  }

  const statusLower = String(order.status || "").toLowerCase();
  if (eventType === ORDER_EMAIL_EVENTS.ORDER_DELIVERED && statusLower !== "completed") {
    logger.warn(`[OrderEmail] Skipping ${eventType} for ${order.orderId || order._id}: status is ${order.status}`);
    return { success: false, permanent: true, skipped: true, reason: "order_not_completed" };
  }

  if (
    (eventType === ORDER_EMAIL_EVENTS.CUSTOMER_CANCELLED ||
      eventType === ORDER_EMAIL_EVENTS.ADMIN_CANCELLED) &&
    statusLower !== "cancelled"
  ) {
    logger.warn(`[OrderEmail] Skipping ${eventType} for ${order.orderId || order._id}: status is ${order.status}`);
    return { success: false, permanent: true, skipped: true, reason: "order_not_cancelled" };
  }

  const eventKey = buildOrderEmailEventKey(eventType, order);
  const { email, customerName } = await resolveAuthoritativeCustomerRecipient(order);
  const orderWithRecipient = {
    ...order,
    customerEmail: email,
    customerName: order.customerName || customerName,
  };

  if (!email) {
    try {
      await OrderEmailNotification.findOneAndUpdate(
        { eventKey },
        {
          $setOnInsert: {
            eventKey,
            eventType,
            orderId: order._id,
            orderNumber: String(order.orderId || order._id),
            customerId: order.customerId || null,
            actor,
            maxAttempts: DEFAULT_MAX_ATTEMPTS,
          },
          $set: {
            email: "",
            status: "failed",
            lastError: "Customer email is unavailable in Order and User records",
            lockedAt: null,
            nextRetryAt: null,
          },
          $inc: { attempts: 1 },
        },
        { upsert: true, returnDocument: "after" }
      );
    } catch (logErr) {
      logger.warn(`[OrderEmail] Failed recording missing-email notification: ${logErr.message}`);
    }

    logger.warn(`[OrderEmail] Customer email unavailable for ${eventKey}; order lifecycle flow preserved`);
    return {
      success: false,
      permanent: true,
      skipped: true,
      reason: "missing_recipient",
      eventKey,
    };
  }

  const claim = await ensureAndClaimNotification({
    eventKey,
    eventType,
    order: orderWithRecipient,
    email,
    actor,
    forceRetry,
  });

  if (!claim.claimed) {
    logger.info(`[OrderEmail] Skipped ${eventKey}: ${claim.reason}`);
    return {
      success: claim.reason === "already_sent",
      skipped: true,
      reason: claim.reason,
      eventKey,
      notification: claim.notification,
    };
  }

  const notification = claim.notification;
  const delays =
    Array.isArray(retryDelaysMs) && retryDelaysMs.length > 0
      ? retryDelaysMs
      : process.env.NODE_ENV === "test"
        ? TEST_RETRY_DELAYS_MS
        : DEFAULT_RETRY_DELAYS_MS;
  const nextDelayMs = delays[Math.min(Math.max(0, (notification.attempts || 1) - 1), delays.length - 1)] || 5000;

  try {
    let payload;
    let attachments = [];
    let invoiceUrl = "";
    let invoiceKey = "";

    if (eventType === ORDER_EMAIL_EVENTS.ORDER_DELIVERED) {
      let invoice;
      try {
        invoice = await getOrGenerateOrderInvoicePdf(orderWithRecipient, { finalize: true });
      } catch (invErr) {
        const msg = `Invoice generation failed before sending delivery email: ${invErr.message}`;
        logger.error(`[OrderEmail] ${eventKey}: ${msg}`);
        await markNotificationFailed(notification._id, {
          lastError: msg,
          retryable: true,
          attempts: notification.attempts,
          nextDelayMs,
        });
        return {
          success: false,
          retryable: true,
          reason: "invoice_generation_failed",
          error: invErr,
          eventKey,
        };
      }

      const validPdfBuffer =
        Buffer.isBuffer(invoice?.buffer) &&
        invoice.buffer.length >= 100 &&
        invoice.buffer.subarray(0, 5).toString("ascii") === "%PDF-";

      if (!validPdfBuffer) {
        const msg = "Generated invoice PDF buffer was missing or invalid; aborting delivery email";
        logger.error(`[OrderEmail] ${eventKey}: ${msg}`);
        await markNotificationFailed(notification._id, {
          lastError: msg,
          retryable: true,
          attempts: notification.attempts,
          nextDelayMs,
        });
        return {
          success: false,
          retryable: true,
          reason: "invoice_generation_failed",
          error: new Error(msg),
          eventKey,
        };
      }

      attachments = [
        {
          filename: invoice.filename || `Zusko-Invoice-${order.orderId || order._id}.pdf`,
          content: invoice.buffer,
          contentType: "application/pdf",
        },
      ];
      invoiceUrl = invoice.invoiceUrl || order.invoiceUrl || "";
      invoiceKey = invoice.invoiceNumber || "";
      payload = buildOrderDeliveredEmail(orderWithRecipient);
    } else if (eventType === ORDER_EMAIL_EVENTS.CUSTOMER_CANCELLED) {
      const token = createCancellationFeedbackToken(orderWithRecipient);
      const feedbackUrl = `${getFrontendBaseUrl()}/orders/${order._id}/cancellation-feedback?token=${encodeURIComponent(token)}`;
      payload = buildCustomerCancelledOrderEmail(orderWithRecipient, {
        reason:
          reason ||
          order.customerCancellationReason ||
          order.cancellation?.reason ||
          order.meta?.cancellationReason ||
          "",
        feedbackUrl,
      });
    } else if (eventType === ORDER_EMAIL_EVENTS.ADMIN_CANCELLED) {
      payload = buildAdminCancelledOrderEmail(orderWithRecipient, {
        reason:
          reason ||
          order.adminCancellationReason ||
          order.cancellation?.reason ||
          order.meta?.cancellationReason ||
          "",
      });
    } else {
      throw new Error(`Unsupported order email eventType: ${eventType}`);
    }

    const sendResult = await sendEmail({
      to: email,
      from: getOrderMailFrom(),
      subject: payload.subject,
      html: payload.html,
      text: payload.text,
      attachments,
    });

    const sentAt = new Date();
    const updated = await OrderEmailNotification.findOneAndUpdate(
      { _id: notification._id },
      {
        $set: {
          status: "sent",
          provider: sendResult?.provider || "smtp",
          providerMessageId: sendResult?.messageId || "",
          providerResponse: sendResult?.response || "OK",
          invoiceAttached: attachments.length > 0,
          invoiceUrl,
          invoiceKey,
          lastError: "",
          sentAt,
          lockedAt: null,
          nextRetryAt: null,
        },
      },
      { new: true }
    ).lean();

    logger.info("[OrderEmail] Sent lifecycle email", {
      eventKey,
      eventType,
      orderId: order.orderId || String(order._id),
      to: email,
      provider: updated?.provider,
      providerMessageId: updated?.providerMessageId,
      invoiceAttached: updated?.invoiceAttached,
      sentAt: sentAt.toISOString(),
    });

    return {
      success: true,
      eventKey,
      notification: updated,
    };
  } catch (sendErr) {
    logger.error(`[OrderEmail] Send failed for ${eventKey} (attempt ${notification.attempts}): ${sendErr.message}`);
    await markNotificationFailed(notification._id, {
      lastError: sendErr.message,
      retryable: true,
      attempts: notification.attempts,
      nextDelayMs,
    });
    return {
      success: false,
      retryable: true,
      reason: "email_send_failed",
      error: sendErr,
      eventKey,
    };
  }
}

export async function processOrderLifecycleEmailWithRetry(options = {}) {
  const maxAttempts = Number(options.maxAttempts || DEFAULT_MAX_ATTEMPTS);
  const delays =
    Array.isArray(options.retryDelaysMs) && options.retryDelaysMs.length > 0
      ? options.retryDelaysMs
      : process.env.NODE_ENV === "test"
        ? TEST_RETRY_DELAYS_MS
        : DEFAULT_RETRY_DELAYS_MS;

  let lastResult = null;
  for (let i = 0; i < maxAttempts; i += 1) {
    lastResult = await processOrderLifecycleEmailOnce({
      ...options,
      forceRetry: options.forceRetry && i === 0,
      retryDelaysMs: delays,
    });

    if (lastResult.success || lastResult.permanent || !lastResult.retryable) {
      return lastResult;
    }

    if (
      lastResult.reason === "in_flight_or_exhausted" ||
      lastResult.reason === "max_attempts_reached" ||
      lastResult.reason === "already_sent"
    ) {
      return lastResult;
    }

    if (i < maxAttempts - 1) {
      const waitMs = delays[Math.min(i, delays.length - 1)] || 1500;
      await delay(waitMs);
    }
  }

  return lastResult;
}

export async function dispatchOrderLifecycleEmailAsync({
  eventType,
  orderMongoId,
  orderId,
  actor = "system",
  reason = "",
  awaitResult = false,
  retryDelaysMs,
}) {
  const resolvedId = orderMongoId ? String(orderMongoId) : "";
  if (!resolvedId) {
    return { queued: false, reason: "missing_order_id" };
  }

  const eventKey = `${eventType}_${orderId || resolvedId}`;

  // Use Cloudflare Queue when EMAIL_QUEUE binding is active
  const workerEnv = getWorkerEnv();
  if (workerEnv?.EMAIL_QUEUE?.send) {
    const queueJobName =
      eventType === ORDER_EMAIL_EVENTS.ORDER_DELIVERED
        ? "send-order-delivered-email"
        : "send-order-cancelled-email";

    const dispatched = await dispatchJob(
      emailQueue,
      queueJobName,
      {
        eventType,
        orderMongoId: resolvedId,
        orderId: orderId || "",
        actor,
        reason,
      },
      { jobId: eventKey }
    );
    return dispatched;
  }

  const task = trackTask(
    processOrderLifecycleEmailWithRetry({
      eventType,
      orderMongoId: resolvedId,
      actor,
      reason,
      retryDelaysMs,
    }).catch((err) => {
      logger.error(`[OrderEmail] Unhandled async task failure for ${eventKey}: ${err.message}`);
      return { success: false, error: err };
    })
  );

  if (awaitResult) {
    return task;
  }

  scheduleBackgroundTask(task);
  return { queued: true, provider: "async-background-retry", jobId: eventKey };
}

export async function getOrderEmailNotificationsByOrderId(orderIdOrMongoId) {
  let order = null;
  if (mongoose.Types.ObjectId.isValid(String(orderIdOrMongoId))) {
    order = await Order.findById(orderIdOrMongoId).select("_id orderId status cancellation adminCancellationReason customerCancellationReason").lean();
  } else {
    order = await Order.findOne({ orderId: String(orderIdOrMongoId) })
      .select("_id orderId status cancellation adminCancellationReason customerCancellationReason")
      .lean();
  }

  if (!order) return { order: null, notifications: [] };

  const notifications = await OrderEmailNotification.find({ orderId: order._id })
    .sort({ createdAt: -1 })
    .lean();

  return { order, notifications };
}
