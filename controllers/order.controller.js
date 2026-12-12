import Order from "../models/order.model.js";
import User from "../models/user.model.js";
import DeliveryPartner from "../models/DeliveryPartner.js";
import { sendTelegramAlert } from "../services/telegramService.js";
import { sendEmail } from "../utils/sendEmail.js";
import { generateOrderPlacedEmail, generateOrderCancelledEmail } from "../utils/orderEmails.js";
import jwt from "jsonwebtoken";
import {
  ORDER_EMAIL_EVENTS,
  dispatchOrderLifecycleEmailAsync,
  verifyCancellationFeedbackToken,
  getOrderEmailNotificationsByOrderId,
  processOrderLifecycleEmailWithRetry,
} from "../services/orderEmailNotificationService.js";
import Coupon from "../models/coupon.model.js";
import CouponUsage from "../models/couponUsage.model.js";
import { checkEligibility } from "./coupon.controller.js";
import Address from "../models/Address.js";
import { calculateDelivery } from "../services/deliveryService.js";
import { getCache, setCache, delCache, delCachePattern } from "../utils/cache.js";
import {
  emailQueue,
  notificationQueue,
  orderEventsQueue,
  dispatchJob,
  sanitizeOrderForQueue,
} from "../queues/queueManager.js";
import Pricing from "../models/Pricing.js";
import Promotion from "../models/Promotion.js";
import CheckoutQuote from "../models/CheckoutQuote.js";
import {
  isPromotionActive,
  calculateItemPromotionalPricing,
} from "../utils/promotionCalculator.js";
import {
  computeAuthoritativeOrderPricing,
  detectPriceOrQuoteChanges,
  createCheckoutQuote,
  validateCheckoutQuoteAndDetectDrift,
  reconcilePostInitiationPriceMismatch,
  logPriceValidationEvent,
  toPaise,
  PRICE_CHANGED_MESSAGE,
} from "../services/checkoutQuoteService.js";
import mongoose from "mongoose";
import crypto from "crypto";
import { refundPayment, razorpay } from "./payment.controller.js";
import RiderOrderTask from "../models/RiderOrderTask.js";
import { cancelPendingRiderPaymentCollections } from "../services/riderPaymentService.js";
import logger from "../utils/logger.js";


// Helper to query user orders safely whether phone is set or empty
const getUserOrderCriteria = (user) => {
  if (user?.phone) {
    return {
      $or: [
        { customerId: user._id },
        { customerPhone: user.phone },
      ],
    };
  }
  return { customerId: user._id };
};

// Parse HH:MM (24h) or "H:MM AM/PM" exact pickup time into total minutes from midnight
const parseExactTimeMinutes = (timeStr) => {
  if (!timeStr) return null;
  const trimmed = String(timeStr).trim();

  const match24 = trimmed.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (match24) {
    return Number(match24[1]) * 60 + Number(match24[2]);
  }

  const match12 = trimmed.match(/(\d{1,2}):([0-5]\d)\s*(AM|PM)/i);
  if (match12) {
    let hour = Number(match12[1]);
    const minute = Number(match12[2]);
    const period = match12[3].toUpperCase();
    if (hour >= 1 && hour <= 12) {
      if (period === "PM" && hour !== 12) hour += 12;
      if (period === "AM" && hour === 12) hour = 0;
      return hour * 60 + minute;
    }
  }

  return null;
};

// Validate that pickup slot is in the future and time slot has not elapsed
export const validatePickupSlot = (pickup) => {
  if (!pickup || typeof pickup !== "object") {
    return { valid: false, message: "Pickup schedule details are required" };
  }

  const { date, time } = pickup;
  if (!date || !time) {
    return { valid: false, message: "Pickup date and time slot are required" };
  }

  const normalizedPickupDate = String(date).split("T")[0];
  const pickupDateObj = new Date(normalizedPickupDate);
  if (isNaN(pickupDateObj.getTime())) {
    return { valid: false, message: "Invalid pickup date format" };
  }

  // Calculate current date and hour in Indian Standard Time (UTC + 5:30)
  const now = new Date();
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(now.getTime() + istOffsetMs);
  const istTodayStr = istNow.toISOString().split("T")[0]; // YYYY-MM-DD in IST

  // 1. Date cannot be before today in IST
  if (normalizedPickupDate < istTodayStr) {
    return { valid: false, message: "Pickup date cannot be in the past" };
  }

  // 2. Validate custom exact-time pickup slot
  if (pickup.isCustomSlot) {
    const parsedMinutes = parseExactTimeMinutes(pickup.customTime || time);
    if (parsedMinutes === null) {
      return {
        valid: false,
        message: "Please select a valid exact pickup time for your custom slot.",
      };
    }

    if (normalizedPickupDate === istTodayStr) {
      const currentTotalMinutesIST =
        istNow.getUTCHours() * 60 + istNow.getUTCMinutes();

      if (parsedMinutes <= currentTotalMinutesIST) {
        return {
          valid: false,
          message:
            "The selected custom pickup time for today has already passed. Please choose an upcoming time.",
        };
      }
    }

    return { valid: true };
  }

  // 3. If pickup date is today in IST, validate that standard time slot has not elapsed
  if (normalizedPickupDate === istTodayStr) {
    const currentHourIST = istNow.getUTCHours(); // Hours 0-23 in IST

    const slotEndHours = {
      "9 AM - 12 PM": 12,
      "12 PM - 3 PM": 15,
      "3 PM - 6 PM": 18,
      "10:00 AM - 01:00 PM": 13,
    };

    const trimmedTime = String(time).trim();
    const endHour = slotEndHours[trimmedTime];
    if (endHour !== undefined && currentHourIST >= endHour) {
      return {
        valid: false,
        message: `The selected pickup slot (${trimmedTime}) for today has already passed. Please choose an upcoming time slot.`,
      };
    }
  }

  return { valid: true };
};

// Helper to format strictly public partner info (Full Name, Avatar, Mobile Number)
const formatPublicPartner = (partnerDoc) => {
  if (!partnerDoc) return null;
  return {
    fullName: partnerDoc.fullName || "",
    avatar: partnerDoc.avatar || "",
    mobileNumber: partnerDoc.mobileNumber || "",
  };
};

const formatPartnerAssignment = (assignment, legacyAgent = null) => {
  if (assignment && assignment.partnerId) {
    const p = assignment.partnerId;
    return {
      partner: formatPublicPartner(p),
      assignedAt: assignment.assignedAt || null,
      status: assignment.status || "assigned",
      pickedUpAt: assignment.pickedUpAt || null,
      deliveredAt: assignment.deliveredAt || null,
    };
  }
  if (legacyAgent && (legacyAgent.name || legacyAgent.phone)) {
    return {
      partner: {
        fullName: legacyAgent.name || "",
        avatar: "",
        mobileNumber: legacyAgent.phone || "",
      },
      assignedAt: null,
      status: "assigned",
      pickedUpAt: null,
      deliveredAt: null,
    };
  }
  return null;
};

// =========================================================
// GET ACTIVE ORDERS
// =========================================================
export const getActiveOrders = async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query?.limit, 10) || 50, 1), 100);
    const orders = await Order.find({
      ...getUserOrderCriteria(req.user),
      status: {
        $nin: ["completed", "cancelled"],
      },
    })
      .populate("pickupPartner.partnerId", "fullName avatar mobileNumber")
      .populate("deliveryPartner.partnerId", "fullName avatar mobileNumber")
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();

    const sanitizedOrders = orders.map((order) => ({
      ...order,
      pickupPartner: formatPartnerAssignment(order.pickupPartner),
      deliveryPartner: formatPartnerAssignment(order.deliveryPartner, order.deliveryAgent),
    }));

    return res.status(200).json({
      success: true,
      count: sanitizedOrders.length,
      data: sanitizedOrders,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};


// =========================================================
// GET ORDER HISTORY
// =========================================================
export const getOrderHistory = async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query?.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query?.limit, 10) || 100, 1), 100);
    const skip = (page - 1) * limit;

    const orders = await Order.find({
      ...getUserOrderCriteria(req.user),
      status: {
        $in: ["completed", "cancelled"],
      },
    })
      .populate("pickupPartner.partnerId", "fullName avatar mobileNumber")
      .populate("deliveryPartner.partnerId", "fullName avatar mobileNumber")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const sanitizedOrders = orders.map((order) => ({
      ...order,
      pickupPartner: formatPartnerAssignment(order.pickupPartner),
      deliveryPartner: formatPartnerAssignment(order.deliveryPartner, order.deliveryAgent),
    }));

    return res.status(200).json({
      success: true,
      count: sanitizedOrders.length,
      data: sanitizedOrders,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};


// =========================================================
// GET SINGLE ORDER TRACKING
// =========================================================
export const getOrderTracking = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid order ID format",
      });
    }

    const trackingCacheKey = `tracking:${req.params.id}`;

    // Fast Redis read cache (15s TTL)
    const cachedData = await getCache(trackingCacheKey);
    if (cachedData) {
      return res.status(200).json({
        success: true,
        data: cachedData,
      });
    }

    const order = await Order.findOne({
      _id: req.params.id,
      ...getUserOrderCriteria(req.user),
    })
      .populate("pickupPartner.partnerId", "fullName avatar mobileNumber")
      .populate("deliveryPartner.partnerId", "fullName avatar mobileNumber")
      .lean();

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    const pickupPartnerData = formatPartnerAssignment(order.pickupPartner);
    const deliveryPartnerData = formatPartnerAssignment(order.deliveryPartner, order.deliveryAgent);

    const trackingData = {
      _id: order._id,
      orderId: order.orderId,

      customerName: order.customerName,
      customerPhone: order.customerPhone,
      customerEmail: order.customerEmail,

      status: order.status,

      pickup: order.pickup,
      pickupContact: order.pickupContact,

      address: order.address,

      items: order.items,

      originalTotal: order.originalTotal || 0,
      promotionalDiscount: order.promotionalDiscount || 0,
      handlingFee: order.handlingFee || 0,
      customSlotFee: order.customSlotFee || 0,
      deliveryFee: order.deliveryFee || 0,
      discount: order.discount || 0,
      coupon: order.coupon || null,

      total: order.total,

      payment: order.payment,

      history: order.history,

      estimatedDelivery: order.estimatedDelivery || null,

      pickupPartner: pickupPartnerData,
      deliveryPartner: deliveryPartnerData,

      deliveryAgent: order.deliveryAgent || null,

      createdAt: order.createdAt,
    };

    // Cache tracking data with short TTL (15 seconds)
    await setCache(trackingCacheKey, trackingData, 15);

    return res.status(200).json({
      success: true,
      data: trackingData,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};


// Helper to dispatch lifecycle cancellation email asynchronously via Queue/background service
export const dispatchCancellationEmail = async (order, reason = "", options = {}) => {
  if (!order?._id) {
    logger.warn("Cannot dispatch cancellation email: missing order reference");
    return;
  }

  const actor =
    options.actor ||
    order.cancellation?.actor ||
    (order.meta?.cancelledBy === "customer" ? "customer" : "company");

  const eventType =
    actor === "customer"
      ? ORDER_EMAIL_EVENTS.CUSTOMER_CANCELLED
      : ORDER_EMAIL_EVENTS.ADMIN_CANCELLED;

  return dispatchOrderLifecycleEmailAsync({
    eventType,
    orderMongoId: order._id,
    orderId: order.orderId,
    actor,
    reason,
  });
};

// =========================================================
// CANCEL ORDER
// =========================================================
export const cancelOrder = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid order ID format",
      });
    }

    // Identify whether cancellation was triggered by the company/admin or by the customer
    const isCompanyCancellation =
      req.user?.role === "admin" ||
      req.body?.cancelledBy === "company" ||
      req.body?.cancelledBy === "admin" ||
      req.body?.by === "company" ||
      req.body?.by === "admin";

    const reason = String(
      req.body?.adminCancellationReason ||
        req.body?.reason ||
        req.body?.cancellationReason ||
        ""
    ).trim();

    if (isCompanyCancellation && !reason) {
      return res.status(400).json({
        success: false,
        code: "ADMIN_CANCELLATION_REASON_REQUIRED",
        message: "Cancellation reason is required when cancelling an order as admin.",
      });
    }

    // Company/admin can cancel any order globally; customer can only cancel their own order
    const query = isCompanyCancellation
      ? { _id: req.params.id }
      : { _id: req.params.id, ...getUserOrderCriteria(req.user) };

    const order = await Order.findOne(query);

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    if (order.status === "cancelled") {
      return res.status(400).json({
        success: false,
        message: "Order is already cancelled",
      });
    }

    // Business rule: Customer cannot cancel after processing starts
    if (!isCompanyCancellation) {
      if (
        [
          "in-progress",
          "ready-for-delivery",
          "out-for-delivery",
          "completed",
        ].includes(order.status)
      ) {
        return res.status(400).json({
          success: false,
          message: "Order cannot be cancelled now",
        });
      }
    } else {
      if (order.status === "completed") {
        return res.status(400).json({
          success: false,
          message: "Cannot cancel an already completed order",
        });
      }
    }

    const now = new Date();
    order.status = "cancelled";
    order.cancelledAt = now;

    if (!Array.isArray(order.history)) {
      order.history = [];
    }

    const note = isCompanyCancellation
      ? `Cancelled by company${reason ? `: ${reason}` : ""}`
      : `Cancelled by customer${reason ? `: ${reason}` : ""}`;

    order.history.push({
      status: "cancelled",
      changedAt: now,
      note,
    });

    if (!order.meta) {
      order.meta = {};
    }
    order.meta.cancelledBy = isCompanyCancellation ? "company" : "customer";
    if (reason) {
      order.meta.cancellationReason = reason;
    }

    order.cancellation = {
      actor: isCompanyCancellation ? "admin" : "customer",
      reason,
      cancelledAt: now,
      cancelledByAdminId: isCompanyCancellation ? req.user?._id || null : null,
      cancelledByAdminName: isCompanyCancellation
        ? req.user?.name || req.user?.email || "Operations Team"
        : "",
      feedbackSubmittedAt: !isCompanyCancellation && reason ? now : null,
    };

    if (isCompanyCancellation) {
      order.adminCancellationReason = reason;
    } else if (reason) {
      order.customerCancellationReason = reason;
    }

    await order.save({ validateModifiedOnly: true });
    try {
      await RiderOrderTask.updateMany(
        {
          orderId: order._id,
          taskStatus: { $in: ["ASSIGNED", "ACCEPTED", "STARTED", "ARRIVED"] },
        },
        {
          $set: {
            taskStatus: "CANCELLED",
            cancelledAt: new Date(),
            failureReason: note,
          },
        }
      );
      await cancelPendingRiderPaymentCollections({
        orderId: order._id,
        reason: note,
      });
    } catch (riderCleanupErr) {
      logger?.warn?.(
        `Rider COP cleanup on order ${order._id} cancellation failed: ${riderCleanupErr.message}`
      );
    }

    // Invalidate tracking cache on cancellation
    await delCache(`tracking:${req.params.id}`);

    // Refund handling if already paid online
    if (order.payment?.status === "paid") {
      order.refund = {
        status: "processing",
        amount: order.payment.amount,
        initiatedAt: new Date(),
      };

      await order.save({ validateModifiedOnly: true });

      // Process automatic refund via Razorpay API
      await refundPayment(order);
    }

    // Dispatch lifecycle cancellation email asynchronously for both company/admin and customer cancellations
    dispatchCancellationEmail(order, reason, {
      actor: isCompanyCancellation ? "admin" : "customer",
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      message: isCompanyCancellation
        ? "Order cancelled by company successfully. Customer has been notified via email."
        : "Order cancelled successfully",
      data: order,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// =========================================================
// CANCEL ORDER BY COMPANY (ADMIN ROUTE)
// =========================================================
export const cancelOrderByCompany = async (req, res) => {
  req.body = req.body || {};
  req.body.cancelledBy = "company";
  return cancelOrder(req, res);
};

// =========================================================
// UPDATE ORDER STATUS (ADMIN ROUTE)
// =========================================================
export const updateOrderStatus = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid order ID format",
      });
    }

    const { status, note, reason } = req.body;
    if (!status) {
      return res.status(400).json({
        success: false,
        message: "Status is required",
      });
    }

    // If company changes status to cancelled, route to cancellation handler (which enforces reason, refund + email)
    if (status === "cancelled") {
      req.body.cancelledBy = "company";
      req.body.reason =
        req.body?.adminCancellationReason ||
        req.body?.reason ||
        req.body?.cancellationReason ||
        "";
      return cancelOrder(req, res);
    }

    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    const now = new Date();
    order.status = status;
    if (status === "completed") {
      order.deliveredAt = order.deliveredAt || now;
      order.completedAt = order.completedAt || now;
    }
    if (!Array.isArray(order.history)) {
      order.history = [];
    }
    order.history.push({
      status,
      changedAt: now,
      note: note || `Status updated to ${status} by admin`,
    });

    await order.save({ validateModifiedOnly: true });
    await delCache(`tracking:${req.params.id}`);

    if (status === "completed") {
      dispatchOrderLifecycleEmailAsync({
        eventType: ORDER_EMAIL_EVENTS.ORDER_DELIVERED,
        orderMongoId: order._id,
        orderId: order.orderId,
        actor: "admin",
      }).catch(() => {});
    }

    return res.status(200).json({
      success: true,
      message: `Order status updated to ${status}`,
      data: order,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};


// =========================================================
// RATE ORDER
// =========================================================
export const rateOrder = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid order ID format",
      });
    }

    const { stars, review } = req.body;

    const order = await Order.findOne({
      _id: req.params.id,
      ...getUserOrderCriteria(req.user),
    });

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    if (order.status !== "completed") {
      return res.status(400).json({
        success: false,
        message: "Only completed orders can be rated",
      });
    }

    if (order.rating?.stars) {
      return res.status(400).json({
        success: false,
        message: "Order already rated",
      });
    }

    const numericStars = Number(stars);

    if (
      !Number.isFinite(numericStars) ||
      numericStars < 1 ||
      numericStars > 5
    ) {
      return res.status(400).json({
        success: false,
        message: "Rating must be between 1 and 5",
      });
    }

    const rating = {
      stars: numericStars,
      review: review || "",
      ratedAt: new Date(),
    };

    await Order.findByIdAndUpdate(
      order._id,
      {
        $set: {
          rating,
        },
      },
      {
        new: true,
        runValidators: false,
      }
    );

    // Invalidate tracking cache on rating
    await delCache(`tracking:${req.params.id}`);

    return res.status(200).json({
      success: true,
      message: "Rating submitted successfully",
      data: rating,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};


// =========================================================
// CREATE / VALIDATE SERVER-SIDE CHECKOUT QUOTE
// =========================================================
export const createCheckoutQuoteHandler = async (req, res) => {
  try {
    const userId = req.user?._id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Authentication required" });
    }

    const {
      items,
      address,
      pickup = {},
      couponCode = "",
      originalTotal,
      promotionalDiscount,
      deliveryFee,
      handlingFee,
      customSlotFee,
      discount,
      total,
      expectedTotal,
      checkClientDrift = true,
    } = req.body || {};

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: "No items in cart" });
    }

    if (!address || typeof address !== "object") {
      return res.status(400).json({
        success: false,
        code: "ADDRESS_REQUIRED",
        message: "Delivery address is required",
      });
    }

    const clientSummary = {
      originalTotal,
      promotionalDiscount,
      deliveryFee,
      handlingFee,
      customSlotFee,
      couponCode: couponCode || "",
      discount,
      total: expectedTotal ?? total,
    };

    const result = await createCheckoutQuote({
      user: req.user,
      items,
      address,
      pickup,
      couponCode,
      clientSummary,
      checkClientDrift: Boolean(checkClientDrift),
    });

    if (result.priceChanged) {
      return res.status(409).json({
        success: false,
        code: "PRICE_CHANGED",
        message: PRICE_CHANGED_MESSAGE,
        changedItems: result.drift.changedItems,
        changedCharges: result.drift.changedCharges,
        couponChange: result.drift.couponChange,
        previousTotal: result.drift.previousTotal,
        latestTotal: result.drift.latestTotal,
        latestBreakdown: result.drift.latestBreakdown,
        requiresReorder: true,
      });
    }

    return res.status(201).json({
      success: true,
      message: "Checkout quote locked",
      data: result.quote,
    });
  } catch (error) {
    if (error.code === "OUTSIDE_SERVICE_AREA") {
      return res.status(400).json({
        success: false,
        code: "OUTSIDE_SERVICE_AREA",
        message: "We are not serving in this area yet",
      });
    }
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "QUOTE_ERROR",
      message: error.message || "Unable to create checkout quote",
    });
  }
};

export const getCheckoutQuoteHandler = async (req, res) => {
  try {
    const validation = await validateCheckoutQuoteAndDetectDrift({
      quoteId: req.params.quoteId,
      user: req.user,
      stage: "CHECKOUT_QUOTE",
    });

    if (!validation.ok) {
      if (validation.code === "PRICE_CHANGED") {
        return res.status(409).json({
          success: false,
          code: "PRICE_CHANGED",
          message: validation.message,
          changedItems: validation.drift.changedItems,
          changedCharges: validation.drift.changedCharges,
          couponChange: validation.drift.couponChange,
          previousTotal: validation.drift.previousTotal,
          latestTotal: validation.drift.latestTotal,
          latestBreakdown: validation.drift.latestBreakdown,
          requiresReorder: true,
        });
      }
      return res.status(validation.statusCode || 409).json({
        success: false,
        code: validation.code || "QUOTE_EXPIRED",
        message: validation.message,
        orderId: validation.orderId || null,
        requiresReorder: true,
      });
    }

    return res.status(200).json({
      success: true,
      data: validation.quote,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || "Unable to verify checkout quote",
    });
  }
};

// =========================================================
// CREATE ORDER
// =========================================================
export const createOrder = async (req, res) => {
  try {
    const {
      quoteId: rawQuoteId,
      customerName,
      customerPhone,
      pickupContact,
      pickup,
      address,
      items,
      payment,
      couponCode,
    } = req.body;

    const userId = req.user?._id;

    // -------------------------------------------------------
    // AUTHENTICATION
    // -------------------------------------------------------
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    // -------------------------------------------------------
    // ITEMS VALIDATION
    // -------------------------------------------------------
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No items in order",
      });
    }

    // -------------------------------------------------------
    // ADDRESS VALIDATION
    // -------------------------------------------------------
    if (!address || typeof address !== "object") {
      return res.status(400).json({
        success: false,
        code: "ADDRESS_REQUIRED",
        message: "Delivery address is required",
      });
    }

    // -------------------------------------------------------
    // PICKUP SCHEDULE VALIDATION
    // -------------------------------------------------------
    const slotValidation = validatePickupSlot(pickup);
    if (!slotValidation.valid) {
      return res.status(400).json({
        success: false,
        code: "INVALID_PICKUP_SLOT",
        message: slotValidation.message,
      });
    }

    // =======================================================
    // RECALCULATE PRICES USING TRUSTED DATABASE RECORDS
    // NEVER TRUST FRONTEND-SUBMITTED PRICES, DISCOUNTS OR TOTALS
    // =======================================================
    const requestedQuoteId = String(rawQuoteId || "").trim();
    const linkedRazorpayOrderId = payment?.razorpayOrderId || null;

    let linkedQuote = null;
    if (requestedQuoteId) {
      linkedQuote = await CheckoutQuote.findOne({ quoteId: requestedQuoteId });
      if (!linkedQuote) {
        return res.status(404).json({
          success: false,
          code: "QUOTE_NOT_FOUND",
          message: "Checkout quote not found or expired. Please review your cart.",
          requiresReorder: true,
        });
      }
    } else if (linkedRazorpayOrderId) {
      linkedQuote = await CheckoutQuote.findOne({ razorpayOrderId: linkedRazorpayOrderId });
    }

    if (linkedQuote) {
      if (String(linkedQuote.customerId) !== String(userId)) {
        return res.status(403).json({
          success: false,
          code: "FORBIDDEN_QUOTE_ACCESS",
          message: "You are not authorized to use this checkout quote.",
        });
      }
      if (linkedQuote.status === "CONSUMED" && linkedQuote.consumedOrderId) {
        const existingOrder = await Order.findById(linkedQuote.consumedOrderId);
        if (existingOrder) {
          return res.status(200).json({
            success: true,
            message: "Order already placed successfully",
            data: existingOrder,
          });
        }
      }
      if (
        linkedQuote.status === "SUPERSEDED" ||
        linkedQuote.status === "CANCELLED" ||
        linkedQuote.status === "EXPIRED" ||
        (linkedQuote.expiresAt && new Date(linkedQuote.expiresAt).getTime() <= Date.now())
      ) {
        if (linkedQuote.status === "ACTIVE" || linkedQuote.status === "PAYMENT_INITIATED") {
          await CheckoutQuote.updateOne(
            { _id: linkedQuote._id },
            { $set: { status: "EXPIRED" } }
          );
        }
        return res.status(409).json({
          success: false,
          code: "QUOTE_EXPIRED",
          message: "Your checkout session has expired. Please review updated cart prices.",
          requiresReorder: true,
        });
      }
    }

    let livePricing;
    try {
      livePricing = await computeAuthoritativeOrderPricing({
        user: req.user,
        items: linkedQuote ? linkedQuote.items : items,
        address,
        pickup,
        couponCode: linkedQuote
          ? linkedQuote.pricingSummary?.couponCode || couponCode || ""
          : couponCode || "",
        paymentMethod: payment?.method || null,
      });
    } catch (pricingErr) {
      if (pricingErr.code === "OUTSIDE_SERVICE_AREA") {
        return res.status(400).json({
          success: false,
          code: "OUTSIDE_SERVICE_AREA",
          message: "We are not serving in this area yet",
        });
      }
      throw pricingErr;
    }

    if (livePricing.computedItems.length === 0 && livePricing.unavailableItems.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No valid items in order",
      });
    }

    const formattedItems = livePricing.computedItems;
    const originalTotal = livePricing.originalTotal;
    const discountedSubtotal = livePricing.discountedSubtotal;
    const promotionalDiscount = livePricing.promotionalDiscount;
    const deliveryCalculation = livePricing.deliveryCalculation;
    const serverDeliveryFee = livePricing.deliveryFee;
    const roadDistanceKm = livePricing.roadDistanceKm;
    const deliveryRatePerKm = livePricing.deliveryRatePerKm;
    const handlingFee = livePricing.handlingFee;
    const customSlotFee = livePricing.customSlotFee;
    const isCustomSlot = livePricing.isCustomSlot;
    const discount = livePricing.couponDiscount;
    const appliedCoupon = livePricing.appliedCoupon;
    const finalAmount = livePricing.finalAmount;

    // Preserve explicit 400 error if a fresh caller applies an invalid coupon with no prior discount expectation
    const clientExpectedDiscount = Number(req.body.discount || 0);
    if (
      !linkedQuote &&
      livePricing.couponCode &&
      livePricing.couponStatus !== "APPLIED" &&
      clientExpectedDiscount <= 0 &&
      !(req.body.total || req.body.expectedTotal)
    ) {
      return res.status(400).json({
        success: false,
        code:
          livePricing.couponStatus === "PROMOTION_NO_STACKING"
            ? "PROMOTION_NO_STACKING"
            : undefined,
        message: livePricing.couponFailureReason || "Coupon is not valid",
      });
    }

    const clientSummary = {
      total: req.body.total ?? req.body.expectedTotal,
      deliveryFee: req.body.deliveryFee,
      handlingFee: req.body.handlingFee,
      customSlotFee: req.body.customSlotFee,
      promotionalDiscount: req.body.promotionalDiscount,
      couponCode: couponCode || "",
      discount: req.body.discount,
    };

    const drift = detectPriceOrQuoteChanges({
      quotedSnapshot: linkedQuote,
      clientItems: items,
      clientSummary,
      liveCalculation: livePricing,
    });

    if (drift.hasChanges) {
      // Check if an online Razorpay payment was ALREADY captured before discovering the price drift
      const rzpPayId = payment?.razorpayPaymentId || payment?.transactionId || null;
      const rzpOrdId = payment?.razorpayOrderId || null;
      const rzpSig = payment?.razorpaySignature || null;

      if (payment?.method === "ONLINE" && rzpPayId && rzpOrdId && rzpSig) {
        const sigBody = `${rzpOrdId}|${rzpPayId}`;
        const expectedSig = crypto
          .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET || "dummy_secret")
          .update(sigBody)
          .digest("hex");

        let confirmedPaidPaise = 0;
        if (expectedSig === rzpSig) {
          confirmedPaidPaise =
            Number(linkedQuote?.razorpayOrderAmountPaise || 0) ||
            toPaise(drift.previousTotal || payment?.amount || 0);
          try {
            const pDetails = await razorpay.payments.fetch(rzpPayId);
            if (pDetails && (pDetails.status === "captured" || pDetails.status === "authorized")) {
              confirmedPaidPaise = Number(pDetails.amount || confirmedPaidPaise);
            }
          } catch {
            // Fallback to recorded gateway paise amount for reconciliation
          }

          const reconciliation = await reconcilePostInitiationPriceMismatch({
            quote: linkedQuote,
            customerId: userId,
            razorpayOrderId: rzpOrdId,
            razorpayPaymentId: rzpPayId,
            paidAmountPaise: confirmedPaidPaise,
            liveCalculation: livePricing,
            drift,
            stage: "ORDER_CREATE",
          });

          return res.status(409).json({
            success: false,
            code: "PRICE_CHANGED_AFTER_PAYMENT",
            message:
              "Prices changed while your payment was being confirmed. We prevented an incorrectly priced order and initiated a full refund/reconciliation.",
            refundInitiated: reconciliation.refundInitiated,
            reconciliationStatus: reconciliation.reconciliationStatus,
            refundId: reconciliation.refundId,
            paymentId: rzpPayId,
            changedItems: drift.changedItems,
            changedCharges: drift.changedCharges,
            couponChange: drift.couponChange,
            previousTotal: drift.previousTotal,
            latestTotal: drift.latestTotal,
            latestBreakdown: drift.latestBreakdown,
            requiresReorder: true,
          });
        }
      }

      if (linkedQuote) {
        await CheckoutQuote.updateOne(
          { _id: linkedQuote._id, status: { $in: ["ACTIVE", "PAYMENT_INITIATED"] } },
          { $set: { status: "SUPERSEDED", processingLockUntil: null } }
        );
      }

      await logPriceValidationEvent({
        quoteId: linkedQuote?.quoteId || "",
        customerId: userId,
        stage: "ORDER_CREATE",
        action: "BLOCKED_PRICE_CHANGED",
        previousTotal: drift.previousTotal,
        latestTotal: drift.latestTotal,
        changedItems: drift.changedItems,
        changedCharges: drift.changedCharges,
        razorpayOrderId: rzpOrdId || "",
        details: "Order creation blocked due to live database price mismatch",
      });

      return res.status(409).json({
        success: false,
        code: "PRICE_CHANGED",
        message: PRICE_CHANGED_MESSAGE,
        changedItems: drift.changedItems,
        changedCharges: drift.changedCharges,
        couponChange: drift.couponChange,
        previousTotal: drift.previousTotal,
        latestTotal: drift.latestTotal,
        latestBreakdown: drift.latestBreakdown,
        requiresReorder: true,
      });
    }

    // =======================================================
    // IDEMPOTENCY / PREVENT RAPID DUPLICATE ORDER CREATION
    // =======================================================
    const fifteenSecondsAgo = new Date(Date.now() - 15000);
    const recentDuplicateOrder = await Order.findOne({
      customerId: userId,
      createdAt: { $gte: fifteenSecondsAgo },
      "pickup.date": pickup?.date,
      "pickup.time": pickup?.time,
      total: finalAmount,
    });

    if (recentDuplicateOrder) {
      console.log(
        `Rapid duplicate order creation caught for user ${userId}. Returning existing order ${recentDuplicateOrder.orderId}`
      );
      return res.status(200).json({
        success: true,
        message: "Order already placed successfully",
        data: recentDuplicateOrder,
      });
    }

    // =======================================================
    // ONLINE PAYMENT VALIDATION (PREVENT UNPAID ONLINE ORDERS)
    // =======================================================
    let paymentStatus = "pending";
    const razorpayPaymentId =
      payment?.razorpayPaymentId || payment?.transactionId || null;
    const razorpayOrderId = payment?.razorpayOrderId || null;
    const razorpaySignature = payment?.razorpaySignature || null;

    if (payment?.method === "ONLINE") {
      if (!razorpayPaymentId || !razorpayOrderId || !razorpaySignature) {
        return res.status(400).json({
          success: false,
          code: "PAYMENT_DETAILS_REQUIRED",
          message: "Payment verification details are required for online orders",
        });
      }

      // 1. Verify HMAC SHA-256 signature
      const body = razorpayOrderId + "|" + razorpayPaymentId;
      const expectedSignature = crypto
        .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET || "dummy_secret")
        .update(body)
        .digest("hex");

      if (expectedSignature !== razorpaySignature) {
        return res.status(400).json({
          success: false,
          code: "INVALID_PAYMENT_SIGNATURE",
          message: "Payment signature verification failed",
        });
      }

      // 2. Replay attack prevention: Ensure paymentId is not already attached to another order
      const existingPaymentOrder = await Order.findOne({
        $or: [
          { "payment.razorpayPaymentId": razorpayPaymentId },
          { "payment.transactionId": razorpayPaymentId },
        ],
      });

      if (existingPaymentOrder) {
        return res.status(400).json({
          success: false,
          code: "PAYMENT_ALREADY_USED",
          message: "This payment has already been associated with an order",
        });
      }

      // 3. Verify payment with Razorpay API (status and amount)
      try {
        const paymentDetails = await razorpay.payments.fetch(razorpayPaymentId);
        if (
          !paymentDetails ||
          (paymentDetails.status !== "captured" && paymentDetails.status !== "authorized")
        ) {
          return res.status(400).json({
            success: false,
            code: "PAYMENT_NOT_CAPTURED",
            message: `Payment is not confirmed (status: ${paymentDetails?.status || "unknown"})`,
          });
        }

        const expectedPaise = Math.round(Number(finalAmount) * 100);
        if (Number(paymentDetails.amount) < expectedPaise) {
          return res.status(400).json({
            success: false,
            code: "PAYMENT_AMOUNT_MISMATCH",
            message: "Paid amount does not match required order total",
          });
        }
      } catch (fetchErr) {
        console.warn("Warning: Could not fetch payment details from Razorpay API:", fetchErr.message);
      }

      paymentStatus = "paid";
    }

    // =======================================================
    // ORDER ID
    // =======================================================
    const orderId =
      "ZSK" +
      Date.now() +
      Math.floor(
        Math.random() * 1000
      );

    // =======================================================
    // CREATE ORDER
    // =======================================================
    const order =
      await Order.create({
        vendorId:
          "6962ad3e962db6a05ddb10dd",

        orderId,

        customerId: userId,

        customerName:
          customerName ||
          req.user?.name ||
          "Guest",

        customerPhone:
          customerPhone ||
          req.user?.phone ||
          "",

        customerEmail:
          req.user?.email,

        pickupContact:
          pickupContact || {
            name:
              customerName ||
              req.user?.name ||
              "",

            phone:
              customerPhone ||
              req.user?.phone ||
              "",

            isAlternate: false,
          },

        items: formattedItems,

        total: finalAmount,

        originalTotal,

        promotionalDiscount,

        discount,

        coupon: appliedCoupon
          ? {
              code: appliedCoupon.code,
              discount,
            }
          : {
              code: "",
              discount: 0,
            },

        handlingFee,

        customSlotFee,

        deliveryFee:
          serverDeliveryFee,

        address: {
          fullAddress:
            address.fullAddress,

          landmark:
            address.landmark,

          city:
            address.city,

          state:
            address.state,

          pincode:
            address.pincode,

          location: {
            latitude:
              Number(
                deliveryCalculation
                  .customerLocation
                  .latitude
              ),

            longitude:
              Number(
                deliveryCalculation
                  .customerLocation
                  .longitude
              ),
          },

          roadDistanceKm,

          deliveryRatePerKm,
        },

        pickup: {
          date: pickup.date,
          time: pickup.time,
          isCustomSlot,
          customTime: isCustomSlot ? String(pickup.customTime || "") : "",
        },

        payment: {
          method:
            payment?.method ||
            "COD",

          status:
            paymentStatus,

          amount:
            finalAmount,

          transactionId:
            razorpayPaymentId,

          razorpayPaymentId:
            razorpayPaymentId,

          razorpayOrderId:
            razorpayOrderId,

          razorpaySignature:
            razorpaySignature,

          paidAt:
            paymentStatus === "paid" ? new Date() : null,
        },

        meta: {
          couponCode:
            appliedCoupon?.code ||
            null,

          couponId:
            appliedCoupon?._id ||
            null,

          quoteId: linkedQuote?.quoteId || null,

          pricingVersionHash: livePricing.pricingVersionHash,
        },

        history: [
          {
            status: "pending",

            changedAt:
              new Date(),

            note:
              paymentStatus === "paid"
                ? `Order created - Online payment verified via Razorpay (Payment ID: ${razorpayPaymentId})`
                : appliedCoupon
                ? `Order created with coupon ${appliedCoupon.code}`
                : "Order created",
          },
        ],
      });

    if (linkedQuote) {
      await CheckoutQuote.updateOne(
        { _id: linkedQuote._id },
        {
          $set: {
            status: "CONSUMED",
            consumedOrderId: order._id,
            processingLockUntil: null,
          },
        }
      ).catch(() => {});
    }

    // =======================================================
    // AUTO SAVE CUSTOMER ADDRESS
    // =======================================================
    try {
      const customerLatitude =
        Number(
          deliveryCalculation
            .customerLocation
            .latitude
        );

      const customerLongitude =
        Number(
          deliveryCalculation
            .customerLocation
            .longitude
        );

      const existingAddress =
        await Address.findOne({
          userId:
            req.user._id,

          lat: {
            $gte:
              customerLatitude -
              0.00005,

            $lte:
              customerLatitude +
              0.00005,
          },

          lng: {
            $gte:
              customerLongitude -
              0.00005,

            $lte:
              customerLongitude +
              0.00005,
          },
        });

      // -----------------------------------------------------
      // UPDATE EXISTING ADDRESS
      // -----------------------------------------------------
      if (existingAddress) {
        existingAddress.fullName =
          address.fullName ||
          existingAddress.fullName;

        existingAddress.phone =
          address.phone ||
          existingAddress.phone;

        existingAddress.line1 =
          address.line1 ||
          address.fullAddress ||
          existingAddress.line1;

        existingAddress.line2 =
          address.line2 ||
          existingAddress.line2;

        existingAddress.landmark =
          address.landmark ||
          existingAddress.landmark;

        existingAddress.city =
          address.city ||
          existingAddress.city;

        existingAddress.state =
          address.state ||
          existingAddress.state;

        existingAddress.pincode =
          address.pincode ||
          existingAddress.pincode;

        existingAddress.lat =
          customerLatitude;

        existingAddress.lng =
          customerLongitude;

        existingAddress.location = {
          type: "Point",

          coordinates: [
            customerLongitude,
            customerLatitude,
          ],
        };

        await existingAddress.save();
      }

      // -----------------------------------------------------
      // CREATE NEW ADDRESS
      // -----------------------------------------------------
      else {
        await Address.updateMany(
          {
            userId:
              req.user._id,
          },
          {
            $set: {
              isDefault: false,
            },
          }
        );

        await Address.create({
          userId:
            req.user._id,

          fullName:
            address.fullName ||
            req.user.name,

          phone:
            address.phone ||
            req.user.phone,

          line1:
            address.line1 ||
            address.fullAddress,

          line2:
            address.line2,

          landmark:
            address.landmark,

          city:
            address.city,

          state:
            address.state,

          pincode:
            address.pincode,

          lat:
            customerLatitude,

          lng:
            customerLongitude,

          location: {
            type: "Point",

            coordinates: [
              customerLongitude,
              customerLatitude,
            ],
          },

          label:
            address.label ||
            "Home",

          isDefault: true,
        });
      }
    } catch (addressError) {
      // Address save failure must not
      // cancel a valid order.
      console.error(
        "AUTO SAVE ADDRESS ERROR:",
        addressError.message
      );
    }

    // =======================================================
    // RECORD COUPON USAGE
    // =======================================================
    if (appliedCoupon) {
      try {
        await CouponUsage.create({
  couponId: appliedCoupon._id,
  userId: order.customerId,
  orderId: order._id,
  discountAmount: discount,
  status: "used",
});

        await Coupon.findByIdAndUpdate(
          appliedCoupon._id,
          {
            $inc: {
              usedCount: 1,
            },
          }
        );
      } catch (
        couponUsageError
      ) {
        // Do not fail the order if coupon
        // usage recording has an issue.
        console.error(
          "COUPON USAGE ERROR:",
          couponUsageError.message
        );
      }
    }

    // =======================================================
    // ASYNC TELEGRAM ALERT, EMAIL & ORDER EVENTS VIA CLOUDFLARE QUEUES
    // =======================================================
    const orderData = sanitizeOrderForQueue(order);

    // Invalidate available coupons cache for customer
    await delCachePattern(`coupons:available:${userId}:*`);

    // Dispatch lightweight order-created domain event
    dispatchJob(
      orderEventsQueue,
      "order-created-postprocess",
      {
        orderId: orderData.orderId,
        orderMongoId: orderData._id,
        userId: String(userId),
        total: orderData.total,
        paymentMethod: orderData.payment?.method,
      },
      null,
      { jobId: `order-created-${orderData.orderId || orderData._id}` }
    ).catch((err) => console.error("Error dispatching order-created event:", err.message));

    const isConfirmedOrder =
      order.payment?.method === "COD" || order.payment?.status === "paid";

    if (isConfirmedOrder) {
      // Dispatch Telegram Alert via Cloudflare Queue
      dispatchJob(
        notificationQueue,
        "send-telegram-order-alert",
        { order: orderData, orderMongoId: orderData._id },
        async (data) => {
          try {
            await sendTelegramAlert(data.order);
          } catch (tgErr) {
            console.error("TELEGRAM ALERT FALLBACK ERROR:", tgErr.message);
          }
        },
        { jobId: `tg-${orderData.orderId || order._id}` }
      ).catch((err) => console.error("Error dispatching telegram job:", err.message));

      // Dispatch Confirmation Email via Cloudflare Queue
      if (order.customerEmail) {
        dispatchJob(
          emailQueue,
          "send-order-placed-email",
          { order: orderData, orderMongoId: orderData._id },
          async (data) => {
            try {
              await sendEmail({
                to: data.order.customerEmail,
                from: process.env.ORDER_MAIL || process.env.MAIL_FROM,
                subject: `Your Zusko Order #${data.order.orderId} is Confirmed 🎉`,
                html: generateOrderPlacedEmail(data.order),
              });
              console.log(`Order confirmation email sent to ${data.order.customerEmail}`);
            } catch (emailErr) {
              console.error("Order confirmation email fallback failed:", emailErr.message);
            }
          },
          { jobId: `email-${orderData.orderId || order._id}` }
        ).catch((err) => console.error("Error dispatching email job:", err.message));
      }
    }

    // =======================================================
    // RESPONSE
    // =======================================================
    return res.status(201).json({
      success: true,

      message:
        "Order created successfully",

      data: order,

      coupon: appliedCoupon
        ? {
            code:
              appliedCoupon.code,

            discount,
          }
        : null,
    });
  } catch (err) {
    console.error(
      "ORDER ERROR:",
      err
    );

    return res.status(500).json({
      success: false,

      message:
        err.message ||
        "Unable to create order",
    });
  }
};


// =========================================================
// GET ORDERS BY PHONE
// =========================================================
// export const getOrdersByPhone = async (req, res) => {
//   const orders = await Order.find({
//     customerPhone: req.params.phone,
//   }).sort({ createdAt: -1 });
//
//   res.json(orders);
// };


// =========================================================
// GET DELIVERY ESTIMATE
// =========================================================
export const getDeliveryEstimate = async (
  req,
  res
) => {
  try {
    const {
      latitude,
      longitude,
      orderValue,
    } = req.body;

    if (
      latitude === undefined ||
      latitude === null ||
      longitude === undefined ||
      longitude === null
    ) {
      return res.status(400).json({
        success: false,
        code: "LOCATION_REQUIRED",
        message:
          "Your exact location is required",
      });
    }

    const numericLatitude =
      Number(latitude);

    const numericLongitude =
      Number(longitude);

    const numericOrderValue =
      Number(orderValue);

    if (
      !Number.isFinite(
        numericLatitude
      ) ||
      !Number.isFinite(
        numericLongitude
      )
    ) {
      return res.status(400).json({
        success: false,
        code: "INVALID_LOCATION",
        message:
          "Invalid location coordinates",
      });
    }

    if (
      !Number.isFinite(
        numericOrderValue
      ) ||
      numericOrderValue < 0
    ) {
      return res.status(400).json({
        success: false,
        code: "INVALID_ORDER_VALUE",
        message:
          "Invalid order value",
      });
    }

    const delivery =
      await calculateDelivery({
        latitude:
          numericLatitude,

        longitude:
          numericLongitude,

        orderValue:
          numericOrderValue,
      });

    return res.status(200).json({
      success: true,
      data: delivery,
    });
  } catch (error) {
    console.error(
      "DELIVERY ESTIMATE ERROR:",
      error
    );

    if (
      error.code ===
      "OUTSIDE_SERVICE_AREA"
    ) {
      return res.status(400).json({
        success: false,
        code:
          "OUTSIDE_SERVICE_AREA",
        message:
          "We are not serving in this area yet",
      });
    }

    return res.status(500).json({
      success: false,
      message:
        error.message ||
        "Unable to calculate delivery charge",
    });
  }
};

// =========================================================
// CUSTOMER CANCELLATION FEEDBACK (EMAIL CTA OR AUTHENTICATED USER)
// =========================================================
async function authorizeCancellationFeedbackRequest(req, order) {
  const rawToken = String(req.query?.token || req.body?.token || "").trim();
  if (rawToken && verifyCancellationFeedbackToken(order, rawToken)) {
    return { authorized: true, via: "token" };
  }

  const authHeader = req.header("Authorization");
  if (!authHeader) return { authorized: false };
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.split(" ")[1] : authHeader;
  if (!bearer) return { authorized: false };

  try {
    const decoded = jwt.verify(bearer, process.env.JWT_SECRET);
    const user = await User.findById(decoded.id).select("_id phone role").lean();
    if (!user) return { authorized: false };
    const ownsByCustomerId =
      order.customerId && String(order.customerId) === String(user._id);
    const ownsByPhone =
      user.phone && order.customerPhone && String(order.customerPhone) === String(user.phone);
    if (ownsByCustomerId || ownsByPhone || user.role === "admin") {
      return { authorized: true, via: "jwt", user };
    }
  } catch {
    return { authorized: false };
  }
  return { authorized: false };
}

export const getCancellationFeedbackInfo = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid order ID format" });
    }
    const order = await Order.findById(req.params.id)
      .select("orderId customerId customerPhone customerName total status cancelledAt cancellation customerCancellationReason meta")
      .lean();
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    const auth = await authorizeCancellationFeedbackRequest(req, order);
    if (!auth.authorized) {
      return res.status(401).json({ success: false, message: "Unauthorized feedback link or session" });
    }

    const existingReason =
      order.customerCancellationReason ||
      (order.cancellation?.actor === "customer" ? order.cancellation?.reason : "") ||
      "";

    return res.status(200).json({
      success: true,
      data: {
        orderId: order.orderId,
        status: order.status,
        total: order.total,
        cancelledAt: order.cancellation?.cancelledAt || order.cancelledAt || null,
        existingReason,
        alreadySubmitted: Boolean(order.cancellation?.feedbackSubmittedAt || existingReason),
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const submitCancellationFeedback = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid order ID format" });
    }
    const reason = String(req.body?.reason || req.body?.feedback || "").trim();
    if (!reason) {
      return res.status(400).json({
        success: false,
        message: "Please select or enter a cancellation reason.",
      });
    }

    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    const auth = await authorizeCancellationFeedbackRequest(req, order);
    if (!auth.authorized) {
      return res.status(401).json({ success: false, message: "Unauthorized feedback link or session" });
    }

    if (String(order.status || "").toLowerCase() !== "cancelled") {
      return res.status(400).json({
        success: false,
        message: "Cancellation feedback can only be submitted for cancelled orders.",
      });
    }

    const now = new Date();
    order.customerCancellationReason = reason;
    order.cancellation = {
      ...(order.cancellation?.toObject?.() || order.cancellation || {}),
      actor: order.cancellation?.actor || "customer",
      reason,
      feedbackSubmittedAt: now,
    };
    order.meta = {
      ...(order.meta?.toObject?.() || order.meta || {}),
      cancellationReason: reason,
    };
    await order.save();
    await delCache(`tracking:${req.params.id}`);

    return res.status(200).json({
      success: true,
      message: "Thank you for sharing your feedback! We will use it to improve ZUSKO.",
      data: {
        orderId: order.orderId,
        reason,
        feedbackSubmittedAt: now,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// =========================================================
// ADMIN: ORDER EMAIL LOGS & SAFE RETRY
// =========================================================
export const getOrderEmailNotificationLogs = async (req, res) => {
  try {
    const orderIdParam = req.params.orderId || req.params.id;
    const { order, notifications } = await getOrderEmailNotificationsByOrderId(orderIdParam);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    return res.status(200).json({
      success: true,
      data: {
        orderId: order.orderId,
        status: order.status,
        notifications,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const retryOrderEmailNotification = async (req, res) => {
  try {
    const orderIdParam = req.params.orderId || req.params.id;
    const { order } = await getOrderEmailNotificationsByOrderId(orderIdParam);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    let eventType = req.body?.eventType;
    if (!eventType) {
      if (String(order.status || "").toLowerCase() === "completed") {
        eventType = ORDER_EMAIL_EVENTS.ORDER_DELIVERED;
      } else if (String(order.status || "").toLowerCase() === "cancelled") {
        const actor = order.cancellation?.actor || "admin";
        eventType =
          actor === "customer"
            ? ORDER_EMAIL_EVENTS.CUSTOMER_CANCELLED
            : ORDER_EMAIL_EVENTS.ADMIN_CANCELLED;
      }
    }

    if (!eventType) {
      return res.status(400).json({
        success: false,
        message: "Order has not reached a terminal email lifecycle state (completed/cancelled).",
      });
    }

    const result = await processOrderLifecycleEmailWithRetry({
      eventType,
      orderMongoId: order._id,
      actor: req.user?.role || "admin",
      forceRetry: true,
    });

    return res.status(200).json({
      success: Boolean(result?.success),
      message: result?.skipped
        ? `Email notification status: ${result.reason}`
        : result?.success
          ? "Lifecycle email dispatched successfully"
          : "Email dispatch attempt failed",
      data: result,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};