import crypto from "crypto";
import mongoose from "mongoose";
import User from "../models/user.model.js";
import Order from "../models/order.model.js";
import CheckoutQuote from "../models/CheckoutQuote.js";
import { delCache, delCachePattern, setCache, getCache } from "../utils/cache.js";
import { sendTelegramAlert } from "../services/telegramService.js";
import {
  notificationQueue,
  orderEventsQueue,
  dispatchJob,
} from "../queues/queueManager.js";
import {
  verifyRazorpayWebhookSignature,
  reconcileRiderRazorpayWebhook,
} from "../services/riderPaymentService.js";
import {
  razorpay,
  getRazorpayInstance,
  setTestRazorpayClient,
} from "../utils/razorpayClient.js";
import {
  createCheckoutQuote,
  validateCheckoutQuoteAndDetectDrift,
  reconcilePostInitiationPriceMismatch,
  toPaise,
} from "../services/checkoutQuoteService.js";
import dotenv from "dotenv";
import { isCloudflareWorker } from "../utils/runtime.js";

if (!isCloudflareWorker()) {
  dotenv.config();
}

export { razorpay, getRazorpayInstance, setTestRazorpayClient };

export const refundPayment = async (order) => {
  try {
    const paymentId =
      order.payment?.razorpayPaymentId ||
      order.payment?.transactionId;

    if (!paymentId) {
      console.warn("Cannot refund: No razorpay payment ID found on order", order._id);
      return false;
    }

    const refundAmount = Math.round(Number(order.payment?.amount || order.total || 0) * 100);

    if (refundAmount <= 0) {
      console.warn("Cannot refund zero or negative amount:", refundAmount);
      return false;
    }

    const refund = await razorpay.payments.refund(paymentId, {
      amount: refundAmount,
      notes: {
        orderId: String(order._id),
        orderNumber: String(order.orderId || ""),
        reason: "Customer cancellation",
      },
    });

    await Order.findByIdAndUpdate(order._id, {
      "payment.status": "refunded",
      "payment.refundedAt": new Date(),
      refund: {
        status: "refunded",
        refundId: refund.id,
        amount: refundAmount / 100,
        initiatedAt: new Date(),
        completedAt: new Date(),
      },
      $push: {
        history: {
          status: "cancelled",
          changedAt: new Date(),
          note: `Refund processed: ₹${refundAmount / 100} (Refund ID: ${refund.id})`,
        },
      },
    });

    console.log("Refund processed successfully:", refund.id);
    return true;
  } catch (err) {
    console.error("Refund error:", err.message);
    await Order.findByIdAndUpdate(order._id, {
      refund: {
        status: "failed",
        amount: order.payment?.amount || order.total,
        initiatedAt: new Date(),
        error: err.message,
      },
    });
    return false;
  }
};

// Helper to build standard 409 PRICE_CHANGED / EXPIRED payload
function buildPriceValidationRejectResponse(validation) {
  if (validation.code !== "PRICE_CHANGED") {
    return {
      success: false,
      code: validation.code || "QUOTE_EXPIRED",
      message: validation.message,
      orderId: validation.orderId || null,
      requiresReorder: true,
    };
  }
  const drift = validation.drift;
  return {
    success: false,
    code: "PRICE_CHANGED",
    message: validation.message,
    changedItems: drift.changedItems,
    changedCharges: drift.changedCharges,
    couponChange: drift.couponChange,
    previousTotal: drift.previousTotal,
    latestTotal: drift.latestTotal,
    latestBreakdown: drift.latestBreakdown,
    requiresReorder: true,
  };
}

function buildClientSummaryFromOrderData(orderData, fallbackAmount) {
  if (!orderData && (fallbackAmount === undefined || fallbackAmount === null)) {
    return null;
  }
  const totalVal =
    orderData?.total ?? orderData?.expectedTotal ?? fallbackAmount;
  return {
    total: totalVal,
    deliveryFee: orderData?.deliveryFee,
    handlingFee: orderData?.handlingFee,
    customSlotFee: orderData?.customSlotFee,
    promotionalDiscount: orderData?.promotionalDiscount,
    couponCode: orderData?.couponCode || "",
    discount: orderData?.discount,
  };
}

// CREATE RAZORPAY ORDER (Strictly validated against live MongoDB pricing + quote lock)
export const createRazorpayOrder = async (req, res) => {
  let acquiredQuoteLockId = null;
  try {
    const { amount, orderId, orderData, quoteId: rawQuoteId } = req.body;
    const requestedQuoteId = String(
      rawQuoteId || orderData?.quoteId || ""
    ).trim();

    let finalAmount;
    let targetOrder = null;
    let activeQuote = null;

    if (orderId) {
      targetOrder = await Order.findById(orderId);

      if (!targetOrder) {
        return res.status(404).json({
          success: false,
          message: "Order not found",
        });
      }

      if (
        req.user?._id &&
        targetOrder.customerId &&
        String(targetOrder.customerId) !== String(req.user._id) &&
        req.user?.role !== "admin"
      ) {
        return res.status(403).json({
          success: false,
          message: "Not authorized to initiate payment for this order",
        });
      }

      if (targetOrder.payment?.status === "paid") {
        return res.status(400).json({
          success: false,
          message: "Order already paid",
        });
      }

      // If existing unpaid pending ONLINE order was not yet confirmed/picked-up, verify linked quote or live pricing
      if (
        targetOrder.status === "pending" &&
        targetOrder.payment?.method === "ONLINE" &&
        targetOrder.meta?.quoteId
      ) {
        const validation = await validateCheckoutQuoteAndDetectDrift({
          quoteId: targetOrder.meta.quoteId,
          user: req.user || { _id: targetOrder.customerId },
          stage: "PAYMENT_CREATE_ORDER",
        });
        if (!validation.ok) {
          return res
            .status(validation.statusCode || 409)
            .json(buildPriceValidationRejectResponse(validation));
        }
      }

      finalAmount = targetOrder.total;

      // Deduplicate existing unpaid Razorpay order for the exact order & amount
      const existingRzpId = targetOrder.payment?.razorpayOrderId;
      const expectedPaise = toPaise(finalAmount);
      if (
        existingRzpId &&
        targetOrder.payment?.status !== "failed"
      ) {
        try {
          const fetched = await razorpay.orders.fetch(existingRzpId);
          if (fetched && Number(fetched.amount) === expectedPaise && fetched.status !== "paid") {
            return res.status(200).json({
              success: true,
              deduplicated: true,
              data: fetched,
            });
          }
        } catch {
          // Proceed to create fresh order if fetch unavailable
        }
      }
    } else if (requestedQuoteId) {
      // Acquire atomic in-flight lock on CheckoutQuote and hold it until Razorpay order creation completes
      const tryAcquireQuoteLock = async () => {
        const now = new Date();
        return CheckoutQuote.findOneAndUpdate(
          {
            quoteId: requestedQuoteId,
            customerId: req.user._id,
            status: { $in: ["ACTIVE", "PAYMENT_INITIATED"] },
            $or: [
              { processingLockUntil: null },
              { processingLockUntil: { $lt: now } },
            ],
          },
          { $set: { processingLockUntil: new Date(now.getTime() + 15000) } },
          { returnDocument: "after" }
        );
      };

      let lockedQuote = await tryAcquireQuoteLock();

      if (!lockedQuote) {
        const existingQuote = await CheckoutQuote.findOne({ quoteId: requestedQuoteId }).lean();
        if (!existingQuote) {
          return res.status(404).json({
            success: false,
            code: "QUOTE_NOT_FOUND",
            message: "Checkout session not found or expired. Please review your cart.",
            requiresReorder: true,
          });
        }
        if (String(existingQuote.customerId) !== String(req.user._id)) {
          return res.status(403).json({
            success: false,
            code: "FORBIDDEN_QUOTE_ACCESS",
            message: "Not authorized for this checkout quote.",
          });
        }
        if (
          existingQuote.processingLockUntil &&
          new Date(existingQuote.processingLockUntil).getTime() >= Date.now()
        ) {
          // Concurrent Pay Now click: wait for in-flight request to finish and then re-acquire or return deduplicated order
          for (let waitStep = 0; waitStep < 15; waitStep += 1) {
            await new Promise((r) => setTimeout(r, 80));
            const attempt = await tryAcquireQuoteLock();
            if (attempt) {
              lockedQuote = attempt;
              break;
            }
          }
          if (!lockedQuote) {
            return res.status(409).json({
              success: false,
              code: "PAYMENT_IN_PROGRESS",
              message: "Payment initialization is already in progress. Please wait.",
            });
          }
        }
      }

      if (lockedQuote) {
        acquiredQuoteLockId = requestedQuoteId;
      }

      const validation = await validateCheckoutQuoteAndDetectDrift({
        quoteId: requestedQuoteId,
        user: req.user,
        clientItems: orderData?.items || null,
        clientSummary: buildClientSummaryFromOrderData(orderData, amount),
        stage: "PAYMENT_CREATE_ORDER",
      });

      if (!validation.ok) {
        return res
          .status(validation.statusCode || 409)
          .json(buildPriceValidationRejectResponse(validation));
      }

      activeQuote = validation.quote;
      finalAmount = validation.live.finalAmount;
      const expectedPaise = toPaise(finalAmount);

      if (
        activeQuote.razorpayOrderId &&
        Number(activeQuote.razorpayOrderAmountPaise) === expectedPaise
      ) {
        return res.status(200).json({
          success: true,
          deduplicated: true,
          data: {
            id: activeQuote.razorpayOrderId,
            amount: expectedPaise,
            currency: activeQuote.razorpayOrderCurrency || "INR",
            receipt: activeQuote.quoteId.substring(0, 40),
            quoteId: activeQuote.quoteId,
            pricingVersionHash: activeQuote.pricingVersionHash,
          },
        });
      }
    } else if (
      orderData &&
      Array.isArray(orderData.items) &&
      orderData.items.length > 0 &&
      orderData.address
    ) {
      // Direct /payment/create-order call without pre-issued quoteId:
      // Authoritatively recompute DB pricing & detect any stale client pricing before creating quote
      const quoteOutcome = await createCheckoutQuote({
        user: req.user,
        items: orderData.items,
        address: orderData.address,
        pickup: orderData.pickup || {},
        couponCode: orderData.couponCode || "",
        clientSummary: buildClientSummaryFromOrderData(orderData, amount),
        checkClientDrift: true,
      });

      if (quoteOutcome.priceChanged) {
        return res.status(409).json({
          success: false,
          code: "PRICE_CHANGED",
          message:
            "Price Changed! Some items in your cart have updated prices. Please review the latest prices and reorder to continue.",
          changedItems: quoteOutcome.drift.changedItems,
          changedCharges: quoteOutcome.drift.changedCharges,
          couponChange: quoteOutcome.drift.couponChange,
          previousTotal: quoteOutcome.drift.previousTotal,
          latestTotal: quoteOutcome.drift.latestTotal,
          latestBreakdown: quoteOutcome.drift.latestBreakdown,
          requiresReorder: true,
        });
      }

      activeQuote = quoteOutcome.quote;
      finalAmount = quoteOutcome.live.finalAmount;
    } else {
      return res.status(400).json({
        success: false,
        code: "QUOTE_OR_ORDER_REQUIRED",
        message:
          "Checkout quote or verified item details are required to initiate payment.",
      });
    }

    const expectedPaise = toPaise(finalAmount);
    if (!Number.isFinite(expectedPaise) || expectedPaise <= 0) {
      return res.status(400).json({
        success: false,
        message: "Calculated payable amount must be greater than zero",
      });
    }

    const razorpayOrderOptions = {
      amount: expectedPaise,
      currency: "INR",
      receipt: targetOrder
        ? String(targetOrder.orderId || targetOrder._id).substring(0, 40)
        : activeQuote
          ? String(activeQuote.quoteId).substring(0, 40)
          : `REC_${Date.now()}`.substring(0, 40),
      notes: targetOrder
        ? {
            internal_order_id: String(targetOrder._id),
            order_number: String(targetOrder.orderId || ""),
          }
        : {
            user_id: String(req.user?._id || ""),
            quote_id: activeQuote?.quoteId || "",
            pricing_version_hash: activeQuote?.pricingVersionHash || "",
          },
    };

    const razorpayOrder = await razorpay.orders.create(razorpayOrderOptions);

    if (targetOrder) {
      await Order.findByIdAndUpdate(targetOrder._id, {
        "payment.razorpayOrderId": razorpayOrder.id,
      });
    }

    if (activeQuote) {
      await CheckoutQuote.updateOne(
        { quoteId: activeQuote.quoteId },
        {
          $set: {
            razorpayOrderId: razorpayOrder.id,
            razorpayOrderAmountPaise: razorpayOrder.amount || expectedPaise,
            razorpayOrderCurrency: razorpayOrder.currency || "INR",
            status: "PAYMENT_INITIATED",
            paymentInitiatedAt: new Date(),
            processingLockUntil: null,
          },
        }
      );
      acquiredQuoteLockId = null;
    }

    // Optional short-lived cache for webhook fallback if network drops before browser callback
    if (orderData && req.user?._id) {
      try {
        await setCache(
          `checkout:${razorpayOrder.id}`,
          {
            orderData: {
              ...orderData,
              quoteId: activeQuote?.quoteId || requestedQuoteId || "",
            },
            userId: req.user._id,
          },
          3600
        );
      } catch {
        // Cache error non-blocking
      }
    }

    return res.status(200).json({
      success: true,
      data: {
        ...razorpayOrder,
        quoteId: activeQuote?.quoteId || null,
        pricingVersionHash: activeQuote?.pricingVersionHash || null,
      },
    });
  } catch (err) {
    console.error("RAZORPAY ORDER CREATION ERROR:", err);

    return res.status(err.statusCode || 500).json({
      success: false,
      code: err.code || "PAYMENT_INIT_FAILED",
      message: err.message,
    });
  } finally {
    if (acquiredQuoteLockId) {
      await CheckoutQuote.updateOne(
        { quoteId: acquiredQuoteLockId },
        { $set: { processingLockUntil: null } }
      ).catch(() => {});
    }
  }
};

// VERIFY PAYMENT & CONFIRM ORDER
export const verifyPayment = async (req, res) => {
  try {
    const {
      orderId,
      quoteId: rawQuoteId,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({
        success: false,
        message: "Missing payment verification parameters",
      });
    }

    // 1. Verify HMAC SHA256 signature
    const body = razorpay_order_id + "|" + razorpay_payment_id;
    const expectedSignature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET || "dummy_secret")
      .update(body)
      .digest("hex");

    if (expectedSignature !== razorpay_signature) {
      return res.status(400).json({
        success: false,
        message: "Payment signature verification failed",
      });
    }

    // Check associated CheckoutQuote BEFORE order creation if !orderId
    if (!orderId) {
      const lookupFilter = rawQuoteId
        ? { quoteId: String(rawQuoteId).trim() }
        : { razorpayOrderId: razorpay_order_id };
      const quote = await CheckoutQuote.findOne(lookupFilter).lean();

      if (quote) {
        if (
          req.user?._id &&
          String(quote.customerId) !== String(req.user._id)
        ) {
          return res.status(403).json({
            success: false,
            message: "Unauthorized quote verification",
          });
        }

        let paidAmountPaise = Number(quote.razorpayOrderAmountPaise || 0);
        try {
          const paymentDetails = await razorpay.payments.fetch(razorpay_payment_id);
          if (
            !paymentDetails ||
            (paymentDetails.status !== "captured" &&
              paymentDetails.status !== "authorized")
          ) {
            return res.status(400).json({
              success: false,
              message: `Payment is not confirmed (status: ${paymentDetails?.status || "unknown"})`,
            });
          }
          paidAmountPaise = Number(paymentDetails.amount || paidAmountPaise);
        } catch (fetchErr) {
          console.warn(
            "Warning: Could not fetch payment details from Razorpay API:",
            fetchErr.message
          );
        }

        const validation = await validateCheckoutQuoteAndDetectDrift({
          quoteId: quote.quoteId,
          user: req.user || { _id: quote.customerId },
          stage: "PAYMENT_VERIFY",
          allowSupersededPriceRecheck: Boolean(
            quote.razorpayOrderId &&
              quote.razorpayOrderId === razorpay_order_id &&
              paidAmountPaise > 0
          ),
        });

        if (!validation.ok) {
          if (validation.code === "PRICE_CHANGED_AFTER_PAYMENT") {
            const recon = validation.reconciliation || quote.reconciliation || {};
            return res.status(409).json({
              success: false,
              code: "PRICE_CHANGED_AFTER_PAYMENT",
              message:
                "Prices changed while your payment was being processed. A confirmed order was not placed at the outdated price, and a full refund/reconciliation has been initiated.",
              refundInitiated: ["REFUND_INITIATED", "REFUNDED"].includes(recon.status),
              reconciliationStatus: recon.status || "REFUND_INITIATED",
              refundId: recon.refundId || "",
              paymentId: recon.razorpayPaymentId || razorpay_payment_id,
              alreadyReconciled: true,
              requiresReorder: true,
            });
          }

          if (validation.code === "QUOTE_ALREADY_CONSUMED" && validation.orderId) {
            const existingOrder = await Order.findById(validation.orderId);
            if (
              existingOrder &&
              existingOrder.payment?.status === "paid" &&
              existingOrder.payment?.razorpayPaymentId === razorpay_payment_id
            ) {
              return res.status(200).json({
                success: true,
                message: "Payment already verified and order confirmed",
                data: existingOrder,
              });
            }
          }

          if (validation.code === "PRICE_CHANGED") {
            const reconciliation = await reconcilePostInitiationPriceMismatch({
              quote,
              customerId: quote.customerId,
              razorpayOrderId: razorpay_order_id,
              razorpayPaymentId: razorpay_payment_id,
              paidAmountPaise,
              liveCalculation: validation.live,
              drift: validation.drift,
              stage: "PAYMENT_VERIFY",
            });

            return res.status(409).json({
              success: false,
              code: "PRICE_CHANGED_AFTER_PAYMENT",
              message:
                "Prices changed while your payment was being processed. A confirmed order was not placed at the outdated price, and a full refund/reconciliation has been initiated.",
              refundInitiated: reconciliation.refundInitiated,
              reconciliationStatus: reconciliation.reconciliationStatus,
              refundId: reconciliation.refundId,
              paymentId: razorpay_payment_id,
              changedItems: validation.drift.changedItems,
              changedCharges: validation.drift.changedCharges,
              couponChange: validation.drift.couponChange,
              previousTotal: validation.drift.previousTotal,
              latestTotal: validation.drift.latestTotal,
              latestBreakdown: validation.drift.latestBreakdown,
              requiresReorder: true,
            });
          }

          return res
            .status(validation.statusCode || 409)
            .json(buildPriceValidationRejectResponse(validation));
        }

        if (paidAmountPaise < toPaise(validation.live.finalAmount)) {
          return res.status(400).json({
            success: false,
            code: "PAYMENT_AMOUNT_MISMATCH",
            message: "Paid amount does not match server-calculated order total",
          });
        }
      }
    }

    // 2. If orderId is provided, link and mark order as paid
    if (orderId) {
      const order = await Order.findById(orderId);
      if (!order) {
        return res.status(404).json({
          success: false,
          message: "Order not found",
        });
      }

      // Idempotency: If already paid, return early with current order
      if (order.payment?.status === "paid") {
        return res.status(200).json({
          success: true,
          message: "Order already paid",
          data: order,
        });
      }

      // Replay attack prevention: Ensure razorpay_payment_id is not already attached to another order
      const existingPaymentOrder = await Order.findOne({
        _id: { $ne: order._id },
        $or: [
          { "payment.razorpayPaymentId": razorpay_payment_id },
          { "payment.transactionId": razorpay_payment_id },
        ],
      });

      if (existingPaymentOrder) {
        return res.status(400).json({
          success: false,
          message: "Payment transaction has already been used for another order",
        });
      }

      // Fetch payment from Razorpay API to verify status and amount
      try {
        const paymentDetails = await razorpay.payments.fetch(razorpay_payment_id);
        if (
          !paymentDetails ||
          (paymentDetails.status !== "captured" && paymentDetails.status !== "authorized")
        ) {
          return res.status(400).json({
            success: false,
            message: `Payment is not confirmed (status: ${paymentDetails?.status || "unknown"})`,
          });
        }

        const expectedPaise = Math.round(Number(order.total) * 100);
        if (Number(paymentDetails.amount) < expectedPaise) {
          return res.status(400).json({
            success: false,
            message: "Paid amount does not match required order total",
          });
        }
      } catch (fetchErr) {
        console.warn("Warning: Could not fetch payment details from Razorpay API:", fetchErr.message);
      }

      // Atomically update order to paid status
      order.payment = {
        ...order.payment,
        status: "paid",
        method: "ONLINE",
        transactionId: razorpay_payment_id,
        razorpayPaymentId: razorpay_payment_id,
        razorpayOrderId: razorpay_order_id,
        razorpaySignature: razorpay_signature,
        amount: order.total,
        paidAt: new Date(),
      };

      if (!Array.isArray(order.history)) {
        order.history = [];
      }
      order.history.push({
        status: order.status || "pending",
        changedAt: new Date(),
        note: `Online payment verified via Razorpay (Payment ID: ${razorpay_payment_id})`,
      });

      await order.save();

      // Invalidate Redis caches
      await delCache(`tracking:${order._id}`);
      await delCachePattern(`orders:*`);

      // Dispatch alert
      try {
        await sendTelegramAlert(
          `🎉 *PAID ORDER CONFIRMED!*\n` +
          `Order ID: \`${order.orderId}\`\n` +
          `Customer: *${order.customerName}* (${order.customerPhone || "N/A"})\n` +
          `Total: *₹${order.total}* (PAID ONLINE - Razorpay)\n` +
          `Payment ID: \`${razorpay_payment_id}\`\n` +
          `Pickup Date: ${order.pickup?.date || "N/A"} (${order.pickup?.time || "N/A"})`
        );
      } catch (alertErr) {
        console.warn("Telegram notification error:", alertErr.message);
      }

      return res.status(200).json({
        success: true,
        message: "Payment verified and order confirmed",
        data: order,
      });
    }

    // Default standalone verification response
    return res.status(200).json({
      success: true,
      message: "Payment signature verified",
    });
  } catch (err) {
    console.error("PAYMENT VERIFICATION ERROR:", err);
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};

// RAZORPAY WEBHOOK HANDLER (Asynchronous server-side fallback)
export const handleRazorpayWebhook = async (req, res) => {
  try {
    const signature = req.headers["x-razorpay-signature"];
    const webhookSecret =
      process.env.RAZORPAY_WEBHOOK_SECRET ||
      process.env.RAZORPAY_KEY_SECRET;

    if (!signature || !webhookSecret) {
      console.warn("Webhook received without signature or secret not configured.");
      return res.status(400).json({ success: false, message: "Missing webhook signature" });
    }

    const payload = req.rawBody ? req.rawBody.toString() : JSON.stringify(req.body);

    if (!verifyRazorpayWebhookSignature(payload, signature)) {
      console.error("Invalid Razorpay webhook signature.");
      return res.status(400).json({ success: false, message: "Invalid signature" });
    }

    const event = req.body;
    console.log("Razorpay Webhook Event Received:", event?.event);

    // Delegate Rider UPI QR / cashless doorstep collection webhooks cleanly
    try {
      const riderWebhookResult = await reconcileRiderRazorpayWebhook({
        event,
        eventId: req.headers["x-razorpay-event-id"] || "",
      });

      if (riderWebhookResult?.handledRiderCollection) {
        if (riderWebhookResult.mismatch) {
          return res.status(400).json({
            success: false,
            code: "PAYMENT_AMOUNT_MISMATCH",
            message: riderWebhookResult.message,
          });
        }
        return res.status(riderWebhookResult.status || 200).json({
          success: true,
          status: "ok",
          riderCollection: true,
          duplicate: Boolean(riderWebhookResult.duplicate),
          refundRequired: Boolean(riderWebhookResult.refundRequired),
        });
      }
    } catch (riderHookErr) {
      console.error("Rider QR webhook reconciliation error:", riderHookErr);
      return res.status(500).json({
        success: false,
        message: "Failed to reconcile rider payment webhook.",
      });
    }

    if (event?.event === "payment.captured" || event?.event === "order.paid") {
      const paymentEntity = event?.payload?.payment?.entity;
      if (!paymentEntity) {
        return res.status(200).json({ success: true, message: "No payment entity in webhook" });
      }

      const paymentId = paymentEntity.id;
      const razorpayOrderId = paymentEntity.order_id;
      const internalOrderId = paymentEntity.notes?.internal_order_id;
      const orderNumber = paymentEntity.notes?.order_number;

      // Find matching order
      const criteria = [];
      if (internalOrderId && mongoose.isValidObjectId(internalOrderId)) {
        criteria.push({ _id: internalOrderId });
      }
      if (orderNumber) {
        criteria.push({ orderId: orderNumber });
      }
      if (razorpayOrderId) {
        criteria.push({ "payment.razorpayOrderId": razorpayOrderId });
      }

      if (criteria.length > 0) {
        const order = await Order.findOne({ $or: criteria });
        if (order && order.payment?.status !== "paid") {
          order.payment = {
            ...order.payment,
            status: "paid",
            method: "ONLINE",
            transactionId: paymentId,
            razorpayPaymentId: paymentId,
            razorpayOrderId: razorpayOrderId,
            amount: order.total,
            paidAt: new Date(),
          };

          if (!Array.isArray(order.history)) order.history = [];
          order.history.push({
            status: order.status || "pending",
            changedAt: new Date(),
            note: `Online payment captured via Razorpay Webhook (${paymentId})`,
          });

          await order.save();
          await delCache(`tracking:${order._id}`);
          await delCachePattern(`orders:*`);

          const webhookAlertText =
            `⚡ *WEBHOOK: PAYMENT CAPTURED!*\n` +
            `Order ID: \`${order.orderId}\`\n` +
            `Customer: *${order.customerName}*\n` +
            `Total: *₹${order.total}* (PAID ONLINE - Webhook Reconciled)\n` +
            `Payment ID: \`${paymentId}\``;

          dispatchJob(
            notificationQueue,
            "send-telegram-text-alert",
            {
              message: webhookAlertText,
              orderId: order.orderId,
              paymentId,
            },
            async (data) => {
              await sendTelegramAlert(data.message).catch(() => {});
            },
            { jobId: `webhook-tg-${order.orderId || order._id}-${paymentId}` }
          ).catch(() => {});

          dispatchJob(
            orderEventsQueue,
            "order-payment-settled",
            {
              orderId: order.orderId,
              orderMongoId: String(order._id),
              paymentId,
            },
            null,
            { jobId: `webhook-settled-${order.orderId || order._id}-${paymentId}` }
          ).catch(() => {});

          console.log(`Order ${order.orderId} updated to PAID via Webhook.`);
        } else if (!order && razorpayOrderId) {
          // Webhook received for CheckoutQuote whose browser confirmation did not create an Order yet
          const quoteIdNote = paymentEntity.notes?.quote_id;
          const matchingQuote = await CheckoutQuote.findOne({
            $or: [
              { razorpayOrderId },
              ...(quoteIdNote ? [{ quoteId: quoteIdNote }] : []),
            ],
          }).lean();

          if (
            matchingQuote &&
            matchingQuote.status !== "CONSUMED" &&
            matchingQuote.reconciliation?.status === "NONE"
          ) {
            const validation = await validateCheckoutQuoteAndDetectDrift({
              quoteId: matchingQuote.quoteId,
              user: { _id: matchingQuote.customerId },
              stage: "PAYMENT_WEBHOOK",
              allowSupersededPriceRecheck: true,
            });

            if (!validation.ok && validation.code === "PRICE_CHANGED") {
              await reconcilePostInitiationPriceMismatch({
                quote: matchingQuote,
                customerId: matchingQuote.customerId,
                razorpayOrderId,
                razorpayPaymentId: paymentId,
                paidAmountPaise: Number(paymentEntity.amount || 0),
                liveCalculation: validation.live,
                drift: validation.drift,
                stage: "PAYMENT_WEBHOOK",
              });
            }
          }
        }
      } else if (razorpayOrderId) {
        const matchingQuote = await CheckoutQuote.findOne({ razorpayOrderId }).lean();
        if (
          matchingQuote &&
          matchingQuote.status !== "CONSUMED" &&
          matchingQuote.reconciliation?.status === "NONE"
        ) {
          const validation = await validateCheckoutQuoteAndDetectDrift({
            quoteId: matchingQuote.quoteId,
            user: { _id: matchingQuote.customerId },
            stage: "PAYMENT_WEBHOOK",
            allowSupersededPriceRecheck: true,
          });

          if (!validation.ok && validation.code === "PRICE_CHANGED") {
            await reconcilePostInitiationPriceMismatch({
              quote: matchingQuote,
              customerId: matchingQuote.customerId,
              razorpayOrderId,
              razorpayPaymentId: paymentId,
              paidAmountPaise: Number(paymentEntity.amount || 0),
              liveCalculation: validation.live,
              drift: validation.drift,
              stage: "PAYMENT_WEBHOOK",
            });
          }
        }
      }
    }

    return res.status(200).json({ success: true, status: "ok" });
  } catch (err) {
    console.error("Razorpay webhook handler error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const payPendingOrder = async (req, res) => {
  try {
    const {
      orderId,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    } = req.body;

    const body =
      razorpay_order_id + "|" + razorpay_payment_id;

    const expectedSignature = crypto
      .createHmac(
        "sha256",
        process.env.RAZORPAY_KEY_SECRET
      )
      .update(body)
      .digest("hex");

    if (expectedSignature !== razorpay_signature) {
      return res.status(400).json({
        success: false,
        message: "Payment verification failed",
      });
    }

    // Idempotency: check if order is already paid
    const existingOrder = await Order.findById(orderId);
    if (!existingOrder) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    if (existingOrder.payment?.status === "paid") {
      return res.status(200).json({
        success: true,
        message: "Order already paid",
        data: existingOrder,
      });
    }

    const order = await Order.findByIdAndUpdate(
      orderId,
      {
        "payment.status": "paid",
        "payment.method": "ONLINE",
        "payment.transactionId": razorpay_payment_id,
        "payment.razorpayOrderId": razorpay_order_id,
        "payment.razorpayPaymentId": razorpay_payment_id,
        "payment.razorpaySignature": razorpay_signature,
        "payment.paidAt": new Date(),
      },
      { new: true }
    );

    // Invalidate tracking cache
    await delCache(`tracking:${orderId}`);
    await delCachePattern(`orders:*`);

    res.json({
      success: true,
      data: order,
    });

  } catch (err) {
    res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};


// VERIFY PAYMENT
// export const verifyPayment = async (req, res) => {
//   try {
//     const {
//       razorpay_order_id,
//       razorpay_payment_id,
//       razorpay_signature,
//       orderId,
//     } = req.body;

//     const body =
//       razorpay_order_id + "|" + razorpay_payment_id;

//     const expectedSignature = crypto
//       .createHmac(
//         "sha256",
//         process.env.RAZORPAY_KEY_SECRET
//       )
//       .update(body.toString())
//       .digest("hex");

//     const isAuthentic =
//       expectedSignature === razorpay_signature;

//     if (!isAuthentic) {
//       return res.status(400).json({
//         success: false,
//         message: "Payment verification failed",
//       });
//     }
//     if (
//   order.payment?.status === "paid"
// ) {
//   return res.status(400).json({
//     success: false,
//     message:
//       "Order already paid",
//   });
// }

//     const order = await Order.findById(
//   orderId
// );

// if (!order) {
//   return res.status(404).json({
//     success: false,
//     message: "Order not found",
//   });
// }

//     // await Order.findByIdAndUpdate(orderId, {
//     //   "payment.status": "paid",
//     //   "payment.razorpayOrderId": razorpay_order_id,
//     //   "payment.razorpayPaymentId": razorpay_payment_id,
//     //   "payment.verifiedAt": new Date(),
//     // });

//     res.status(200).json({
//       success: true,
//       message: "Payment verified successfully",
//     });

//   } catch (err) {
//     res.status(500).json({
//       success: false,
//       message: err.message,
//     });
//   }
// };



// GET SAVED PAYMENT METHODS
export const getPaymentMethods = async (req, res) => {
  try {
    const user = await User.findById(req.user._id)
      .select("savedPaymentMethods")
      .lean();

    res.status(200).json({
      success: true,
      data: user?.savedPaymentMethods || [],
    });

  } catch (err) {
    res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};



// SAVE PAYMENT METHOD
export const addPaymentMethod = async (req, res) => {
  try {
    const {
      type,
      provider,
      maskedDetails,
      gatewayToken,
      isDefault,
    } = req.body;

    if (!type || !maskedDetails) {
      return res.status(400).json({
        success: false,
        message: "Missing payment details",
      });
    }

    const user = await User.findById(req.user._id);

    if (isDefault) {
      user.savedPaymentMethods.forEach((m) => {
        m.isDefault = false;
      });
    }

    user.savedPaymentMethods.push({
      type,
      provider,
      maskedDetails,
      gatewayToken,
      isDefault: isDefault || false,
    });

    await user.save();

    res.status(201).json({
      success: true,
      message: "Payment method saved",
      data: user.savedPaymentMethods,
    });

  } catch (err) {
    res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};



// DELETE PAYMENT METHOD
export const deletePaymentMethod = async (req, res) => {
  try {
    const user = await User.findById(req.user._id);

    user.savedPaymentMethods =
      user.savedPaymentMethods.filter(
        (method) =>
          method._id.toString() !== req.params.id
      );

    await user.save();

    res.status(200).json({
      success: true,
      message: "Payment method deleted",
      data: user.savedPaymentMethods,
    });

  } catch (err) {
    res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};



// SET DEFAULT PAYMENT METHOD
export const setDefaultPaymentMethod = async (req, res) => {
  try {
    const user = await User.findById(req.user._id);

    user.savedPaymentMethods.forEach((method) => {
      method.isDefault =
        method._id.toString() === req.params.id;
    });

    await user.save();

    res.status(200).json({
      success: true,
      message: "Default payment updated",
      data: user.savedPaymentMethods,
    });

  } catch (err) {
    res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};