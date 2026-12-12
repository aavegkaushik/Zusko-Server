import Order from "../models/order.model.js";
import logger from "../utils/logger.js";
import { sendEmail } from "../utils/sendEmail.js";
import {
  ORDER_EMAIL_EVENTS,
  processOrderLifecycleEmailOnce,
} from "./orderEmailNotificationService.js";
import {
  generateOrderPlacedEmail,
  generateOrderCancelledEmail,
  generateCareerApplicationEmail,
} from "../utils/orderEmails.js";
import { sendTelegramAlert } from "./telegramService.js";
import { delCache, delCachePattern, setCache } from "../utils/cache.js";
import { emitLogisticsEvent } from "../socket/riderSocket.js";
import { getDOSql, isCloudflareWorker } from "../utils/runtime.js";

const IDEMPOTENCY_TTL_MS = 48 * 60 * 60 * 1000; // 48 hours
let qiWriteCount = 0;

const queueConsumerMetrics = {
  processed: 0,
  succeeded: 0,
  retried: 0,
  deduplicated: 0,
  lastProcessedAt: null,
  lastError: null,
};

export function computeRetryDelaySeconds(attempts = 1) {
  const attemptNum = Math.max(1, Number(attempts) || 1);
  return Math.min(30 * Math.pow(2, attemptNum - 1), 900);
}

function shouldDryRunExternalSideEffects(data = {}) {
  if (process.env.QUEUE_DRY_RUN === "true" || process.env.NODE_ENV === "test") {
    return true;
  }
  if (process.env.ALLOW_QUEUE_TEST_HOOKS === "true" && data?.dryRun === true) {
    return true;
  }
  return false;
}

async function resolveOrderSnapshot(rawOrder, orderMongoId) {
  if (rawOrder && rawOrder.orderId && (rawOrder.customerEmail || rawOrder.customerName)) {
    return rawOrder;
  }
  if (orderMongoId) {
    const dbOrder = await Order.findById(orderMongoId).lean();
    if (dbOrder) return dbOrder;
  }
  return rawOrder || null;
}

/**
 * Executes a single domain job from a Cloudflare Queue consumer or local fallback.
 */
export async function executeQueueJob(queueName, messageBody = {}, meta = {}) {
  const { jobName, data = {} } = messageBody || {};
  const attempts = Math.max(1, Number(meta.attempts) || 1);
  const dryRun = shouldDryRunExternalSideEffects(data);

  // Controlled failure hook enabled ONLY when ALLOW_QUEUE_TEST_HOOKS=true or NODE_ENV=test
  const canUseTestHooks =
    process.env.ALLOW_QUEUE_TEST_HOOKS === "true" || process.env.NODE_ENV === "test";
  if (
    canUseTestHooks &&
    data?.simulateFailuresBeforeSuccess &&
    attempts <= Number(data.simulateFailuresBeforeSuccess)
  ) {
    throw new Error(
      `SIMULATED_TRANSIENT_FAILURE (attempt ${attempts}/${data.simulateFailuresBeforeSuccess})`
    );
  }

  switch (jobName) {
    case "send-order-placed-email": {
      const order = await resolveOrderSnapshot(data.order, data.orderMongoId);
      const to = order?.customerEmail || data.to;
      if (!to) {
        logger.warn("[Queue:Email] Skipping send-order-placed-email: missing customerEmail");
        return { skipped: true, reason: "missing_recipient" };
      }
      const subject = `Your Zusko Order #${order?.orderId || "Confirmed"} is Confirmed 🎉`;
      const html = generateOrderPlacedEmail(order);
      if (dryRun) {
        logger.info(`[Queue:Email][DryRun] Would send confirmation email to ${to}`);
        return { sent: true, dryRun: true, to, subject };
      }
      const res = await sendEmail({
        to,
        from: process.env.ORDER_MAIL || process.env.MAIL_FROM,
        subject,
        html,
      });
      return { sent: true, to, messageId: res?.messageId };
    }

    case "send-order-delivered-email": {
      if (dryRun) {
        logger.info(`[Queue:Email][DryRun] Would process delivered email for order ${data.orderId || data.orderMongoId}`);
        return { sent: true, dryRun: true };
      }
      const result = await processOrderLifecycleEmailOnce({
        eventType: ORDER_EMAIL_EVENTS.ORDER_DELIVERED,
        orderMongoId: data.orderMongoId || data.order?._id,
        actor: data.actor || "system",
      });
      if (!result.success && result.retryable && result.error) {
        throw result.error;
      }
      return result;
    }

    case "send-order-cancelled-email": {
      if (dryRun) {
        logger.info(`[Queue:Email][DryRun] Would process cancellation email for order ${data.orderId || data.orderMongoId}`);
        return { sent: true, dryRun: true };
      }
      const actor = data.actor || data.eventType === ORDER_EMAIL_EVENTS.CUSTOMER_CANCELLED ? "customer" : "company";
      const eventType =
        data.eventType ||
        (actor === "customer"
          ? ORDER_EMAIL_EVENTS.CUSTOMER_CANCELLED
          : ORDER_EMAIL_EVENTS.ADMIN_CANCELLED);
      const result = await processOrderLifecycleEmailOnce({
        eventType,
        orderMongoId: data.orderMongoId || data.order?._id,
        actor: data.actor || actor,
        reason: data.reason || "",
      });
      if (!result.success && result.retryable && result.error) {
        throw result.error;
      }
      return result;
    }

    case "send-career-application-email": {
      const { to, fullName, jobTitle } = data;
      if (!to) {
        return { skipped: true, reason: "missing_recipient" };
      }
      const subject = `Application Received – ${jobTitle || "Zusko Careers"}`;
      const html = generateCareerApplicationEmail({ fullName, jobTitle });
      if (dryRun) {
        logger.info(`[Queue:Email][DryRun] Would send career confirmation to ${to}`);
        return { sent: true, dryRun: true, to, subject };
      }
      const res = await sendEmail({
        to,
        from: process.env.CAREERS_MAIL_FROM || process.env.MAIL_FROM,
        subject,
        html,
      });
      return { sent: true, to, messageId: res?.messageId };
    }

    case "send-custom-email": {
      const { to, subject, html, from } = data;
      if (!to || !subject) {
        return { skipped: true, reason: "invalid_email_payload" };
      }
      if (dryRun) {
        return { sent: true, dryRun: true, to, subject };
      }
      const res = await sendEmail({
        to,
        from: from || process.env.MAIL_FROM,
        subject,
        html: html || "",
      });
      return { sent: true, to, messageId: res?.messageId };
    }

    case "send-telegram-order-alert": {
      const payload = data.order || data.message;
      if (!payload) return { skipped: true, reason: "missing_telegram_payload" };
      return sendTelegramAlert(payload, { throwOnError: true, dryRun });
    }

    case "send-telegram-text-alert": {
      if (!data.message) return { skipped: true, reason: "missing_telegram_message" };
      return sendTelegramAlert(String(data.message), { throwOnError: true, dryRun });
    }

    case "dispatch-admin-logistics-event": {
      emitLogisticsEvent(data);
      return { emitted: true };
    }

    case "order-created-postprocess": {
      const orderId = data.orderId || data.orderMongoId;
      if (data.userId) {
        await delCachePattern(`coupons:available:${data.userId}:*`);
      }
      if (data.orderMongoId) {
        await delCache(`tracking:${data.orderMongoId}`);
      }
      logger.info(`[Queue:OrderEvents] Post-processed order creation: ${orderId}`);
      return { processed: true, event: "order-created", orderId };
    }

    case "order-cancelled-postprocess": {
      if (data.orderMongoId) {
        await delCache(`tracking:${data.orderMongoId}`);
      }
      if (data.userId) {
        await delCachePattern(`coupons:available:${data.userId}:*`);
      }
      logger.info(`[Queue:OrderEvents] Post-processed order cancellation: ${data.orderId}`);
      return { processed: true, event: "order-cancelled", orderId: data.orderId };
    }

    case "order-payment-settled": {
      if (data.orderMongoId) {
        await delCache(`tracking:${data.orderMongoId}`);
      }
      await delCachePattern("orders:*");
      logger.info(`[Queue:OrderEvents] Payment settled event processed: ${data.orderId}`);
      return { processed: true, event: "payment-settled", orderId: data.orderId };
    }

    case "generate-order-invoice": {
      const order = await resolveOrderSnapshot(data.order, data.orderMongoId);
      if (!order) return { skipped: true, reason: "order_not_found" };
      const invoiceKey = `invoice:${order.orderId || order._id}`;
      const invoiceMeta = {
        orderId: order.orderId,
        total: order.total || 0,
        customerName: order.customerName || "",
        paymentMethod: order.payment?.method || "",
        paymentStatus: order.payment?.status || "",
        generatedAt: new Date().toISOString(),
      };
      await setCache(invoiceKey, invoiceMeta, 3600);
      return { generated: true, invoiceKey };
    }

    case "test-notification":
    case "test-retry-backoff":
    case "test-idempotency": {
      logger.info(`[Queue:${queueName}] Executed test job [${jobName}]`, {
        jobId: messageBody.jobId,
        attempts,
      });
      return { ok: true, jobName, jobId: messageBody.jobId, attempts };
    }

    default: {
      logger.warn(`[Queue:${queueName}] Unknown queue job received: ${jobName}`);
      return { skipped: true, reason: `unknown_job_${jobName}` };
    }
  }
}

/**
 * Durable-Object SQLite idempotency + exponential-backoff consumer wrapper.
 */
export async function processQueueMessageWithIdempotency(queueName, msg) {
  const body = msg?.body && typeof msg.body === "object" ? msg.body : {};
  const attempts = Math.max(1, Number(msg?.attempts) || 1);
  const rawJobId = body.jobId || msg?.id || `${Date.now()}`;
  const jobKey = `${queueName}:${rawJobId}`;
  const sql = getDOSql();
  const now = Date.now();

  queueConsumerMetrics.processed += 1;
  queueConsumerMetrics.lastProcessedAt = new Date(now).toISOString();

  // Check DO SQLite idempotency guard
  if (sql) {
    try {
      const existing = [
        ...sql.exec(
          "SELECT status, expires_at FROM queue_idempotency WHERE job_key = ?",
          jobKey
        ),
      ];
      if (
        existing.length > 0 &&
        existing[0].status === "completed" &&
        Number(existing[0].expires_at) > now
      ) {
        queueConsumerMetrics.deduplicated += 1;
        logger.info(`[Queue:${queueName}] Deduplicated duplicate message: ${jobKey}`);
        return {
          id: msg.id,
          jobKey,
          action: "ack",
          deduplicated: true,
        };
      }
    } catch (sqlErr) {
      logger.warn(`Queue idempotency read warning (${jobKey}): ${sqlErr.message}`);
    }
  }

  try {
    const result = await executeQueueJob(queueName, body, { attempts });
    queueConsumerMetrics.succeeded += 1;

    if (sql) {
      try {
        sql.exec(
          "INSERT OR REPLACE INTO queue_idempotency (job_key, queue_name, status, attempts, processed_at, expires_at) VALUES (?, ?, 'completed', ?, ?, ?)",
          jobKey,
          queueName,
          attempts,
          now,
          now + IDEMPOTENCY_TTL_MS
        );
        qiWriteCount += 1;
        if (qiWriteCount % 50 === 0) {
          sql.exec("DELETE FROM queue_idempotency WHERE expires_at <= ?", now);
        }
      } catch (sqlErr) {
        logger.warn(`Queue idempotency write warning (${jobKey}): ${sqlErr.message}`);
      }
    }

    return {
      id: msg.id,
      jobKey,
      action: "ack",
      deduplicated: false,
      result,
    };
  } catch (err) {
    const delaySeconds = computeRetryDelaySeconds(attempts);
    queueConsumerMetrics.retried += 1;
    queueConsumerMetrics.lastError = err.message;

    if (sql) {
      try {
        sql.exec(
          "INSERT OR REPLACE INTO queue_idempotency (job_key, queue_name, status, attempts, processed_at, expires_at) VALUES (?, ?, 'retrying', ?, ?, ?)",
          jobKey,
          queueName,
          attempts,
          now,
          now + IDEMPOTENCY_TTL_MS
        );
      } catch {
        // Non-fatal
      }
    }

    logger.warn(
      `[Queue:${queueName}] Job ${jobKey} failed (attempt ${attempts}), scheduling retry in ${delaySeconds}s: ${err.message}`
    );

    return {
      id: msg.id,
      jobKey,
      action: "retry",
      delaySeconds,
      error: err.message,
    };
  }
}

export function getQueueConsumerStats() {
  const sql = getDOSql();
  let completedRecords = 0;
  let retryingRecords = 0;

  if (sql) {
    try {
      const rows = [
        ...sql.exec(
          "SELECT status, COUNT(*) as cnt FROM queue_idempotency WHERE expires_at > ? GROUP BY status",
          Date.now()
        ),
      ];
      for (const r of rows) {
        if (r.status === "completed") completedRecords = Number(r.cnt || 0);
        if (r.status === "retrying") retryingRecords = Number(r.cnt || 0);
      }
    } catch {
      // Ignore stats error
    }
  }

  return {
    provider: isCloudflareWorker() ? "cloudflare-queues" : "async-fallback",
    doIdempotencyActive: Boolean(sql),
    completedRecords,
    retryingRecords,
    ...queueConsumerMetrics,
  };
}
