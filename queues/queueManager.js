import logger from "../utils/logger.js";
import { getWorkerEnv, isCloudflareWorker, scheduleBackgroundTask } from "../utils/runtime.js";
import { executeQueueJob, getQueueConsumerStats } from "../services/queueHandlers.js";

export const emailQueue = {
  name: "zusko-email-queue",
  bindingKey: "EMAIL_QUEUE",
};

export const notificationQueue = {
  name: "zusko-notification-queue",
  bindingKey: "NOTIFICATION_QUEUE",
};

export const orderEventsQueue = {
  name: "zusko-order-events-queue",
  bindingKey: "ORDER_EVENTS_QUEUE",
};

// Backward-compatible alias for legacy imports
export const invoiceQueue = orderEventsQueue;

const producerMetrics = {
  enqueued: 0,
  fallbackExecuted: 0,
  errors: 0,
};

/**
 * Strips heavy Mongoose document metadata and sensitive fields before enqueueing
 * compact payloads onto Cloudflare Queues.
 */
export function sanitizeOrderForQueue(order) {
  if (!order || typeof order !== "object") return order;
  const src = typeof order.toObject === "function" ? order.toObject() : order;

  return {
    _id: src._id ? String(src._id) : undefined,
    orderId: src.orderId || undefined,
    customerId: src.customerId ? String(src.customerId) : undefined,
    customerName: src.customerName || "",
    customerEmail: src.customerEmail || "",
    customerPhone: src.customerPhone || "",
    pickupContact: src.pickupContact
      ? {
          name: src.pickupContact.name || "",
          phone: src.pickupContact.phone || "",
        }
      : undefined,
    items: Array.isArray(src.items)
      ? src.items.slice(0, 50).map((it) => ({
          name: it.name || "",
          service: it.service || "",
          qty: Number(it.qty || 1),
          price: Number(it.price || 0),
        }))
      : [],
    address: src.address
      ? {
          fullAddress: src.address.fullAddress || "",
          city: src.address.city || "",
          pincode: src.address.pincode || "",
        }
      : undefined,
    pickup: src.pickup
      ? {
          date: src.pickup.date || null,
          time: src.pickup.time || "",
        }
      : undefined,
    customSlotFee: Number(src.customSlotFee || 0),
    total: Number(src.total || 0),
    status: src.status || "pending",
    payment: src.payment
      ? {
          method: src.payment.method || "",
          amount: Number(src.payment.amount || 0),
          status: src.payment.status || "",
        }
      : undefined,
  };
}

export function sanitizeQueuePayload(data = {}) {
  if (!data || typeof data !== "object") return data;
  const cleaned = { ...data };
  if (cleaned.order) {
    cleaned.order = sanitizeOrderForQueue(cleaned.order);
  }
  return cleaned;
}

/**
 * Dispatch a job onto a Cloudflare Queue producer binding.
 * Falls back cleanly to background execution inside non-Worker / unit test environments.
 */
export const dispatchJob = async (
  queue,
  jobName,
  data = {},
  fallbackFn = null,
  jobOptions = {}
) => {
  const sanitizedData = sanitizeQueuePayload(data);
  const jobId =
    jobOptions.jobId ||
    `${jobName}-${sanitizedData?.order?.orderId || sanitizedData?.orderId || Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}`;

  const workerEnv = getWorkerEnv();
  const binding = queue?.bindingKey ? workerEnv?.[queue.bindingKey] : null;

  if (binding && typeof binding.send === "function") {
    try {
      const sendOptions = {};
      if (jobOptions.delaySeconds && Number(jobOptions.delaySeconds) > 0) {
        sendOptions.delaySeconds = Math.min(Number(jobOptions.delaySeconds), 43200);
      }

      const envelope = {
        jobName,
        jobId,
        data: sanitizedData,
        enqueuedAt: Date.now(),
      };

      await binding.send(envelope, sendOptions);
      producerMetrics.enqueued += 1;
      logger.info(`Cloudflare Queue enqueued [${queue.name}] job: ${jobName} (id: ${jobId})`);
      return {
        success: true,
        provider: "cloudflare-queues",
        queue: queue.name,
        jobId,
      };
    } catch (err) {
      producerMetrics.errors += 1;
      logger.warn(
        `Failed to publish job [${jobName}] to Cloudflare Queue [${queue?.name}]: ${err.message}. Falling back.`
      );
    }
  }

  // Non-Worker / unit-test / local-fallback path
  const runner =
    typeof fallbackFn === "function"
      ? () => fallbackFn(sanitizedData)
      : () => executeQueueJob(queue?.name || "local", { jobName, jobId, data: sanitizedData });

  try {
    producerMetrics.fallbackExecuted += 1;
    scheduleBackgroundTask(
      Promise.resolve()
        .then(runner)
        .catch((fallbackErr) => {
          logger.error(`Fallback execution failed for [${jobName}]: ${fallbackErr.message}`);
        })
    );
    return {
      success: true,
      fallback: true,
      provider: isCloudflareWorker() ? "worker-waituntil-fallback" : "node-async-fallback",
      jobId,
    };
  } catch (err) {
    producerMetrics.errors += 1;
    logger.error(`Queue dispatch fallback error for [${jobName}]: ${err.message}`);
    return { success: false, error: err.message };
  }
};

export const getQueuesStatus = () => {
  const workerEnv = getWorkerEnv();
  return {
    provider: isCloudflareWorker() ? "cloudflare-queues" : "async-fallback",
    bindings: {
      email: Boolean(workerEnv?.EMAIL_QUEUE),
      notification: Boolean(workerEnv?.NOTIFICATION_QUEUE),
      orderEvents: Boolean(workerEnv?.ORDER_EVENTS_QUEUE),
    },
    producer: { ...producerMetrics },
    consumer: getQueueConsumerStats(),
  };
};
