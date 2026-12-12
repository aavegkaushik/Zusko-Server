import crypto from "node:crypto";
import mongoose from "mongoose";
import Pricing from "../models/Pricing.js";
import Promotion from "../models/Promotion.js";
import Coupon from "../models/coupon.model.js";
import CheckoutQuote from "../models/CheckoutQuote.js";
import PriceValidationLog from "../models/PriceValidationLog.js";
import { calculateItemPromotionalPricing } from "../utils/promotionCalculator.js";
import {
  calculateDelivery,
  getActiveDeliveryPricingConfig,
} from "./deliveryService.js";
import { checkEligibility } from "../controllers/coupon.controller.js";
import { razorpay } from "../utils/razorpayClient.js";
import { sendTelegramAlert } from "./telegramService.js";
import logger from "../utils/logger.js";

const DEFAULT_QUOTE_TTL_MS = 15 * 60 * 1000;

export const PRICE_CHANGED_MESSAGE =
  "Price Changed! Some items in your cart have updated prices. Please review the latest prices and reorder to continue.";

export const QUOTE_EXPIRED_MESSAGE =
  "Your checkout session has expired. Please review updated cart prices and continue again.";

export function round2(value) {
  const num = Number(value || 0);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100) / 100;
}

export function toPaise(value) {
  return Math.round(round2(value) * 100);
}

function getQuoteTtlMs() {
  const envVal = Number(process.env.CHECKOUT_QUOTE_TTL_MS);
  if (Number.isFinite(envVal) && envVal >= 1000) return envVal;
  return DEFAULT_QUOTE_TTL_MS;
}

function normalizeText(value) {
  return String(value || "").trim().toLowerCase();
}

export function computePricingVersionHash({
  items = [],
  deliveryFee = 0,
  deliveryRatePerKm = 0,
  handlingFee = 0,
  customSlotFee = 0,
  couponCode = "",
  couponDiscount = 0,
  finalAmount = 0,
}) {
  const canonicalPayload = {
    items: items.map((it) => ({
      pricingId: String(it.pricingId || it.clothId || ""),
      qty: Number(it.qty || 1),
      originalPrice: toPaise(it.originalPrice),
      discountAmount: toPaise(it.discountAmount),
      finalPrice: toPaise(it.finalPrice),
      appliedPromotionId: String(it.appliedPromotionId || ""),
    })),
    deliveryFee: toPaise(deliveryFee),
    deliveryRatePerKm: Number(deliveryRatePerKm || 0),
    handlingFee: toPaise(handlingFee),
    customSlotFee: toPaise(customSlotFee),
    couponCode: String(couponCode || "").trim().toUpperCase(),
    couponDiscount: toPaise(couponDiscount),
    finalAmount: toPaise(finalAmount),
  };

  return crypto
    .createHash("sha256")
    .update(JSON.stringify(canonicalPayload))
    .digest("hex");
}

function buildPricingMatcher(pricingDocs, item) {
  const targetId = String(item.pricingId || item.clothId || item._id || "");
  if (targetId && mongoose.isValidObjectId(targetId)) {
    const byId = pricingDocs.find((p) => String(p._id) === targetId);
    if (byId) return byId;
  }

  const targetName = normalizeText(item.name || item.itemName);
  const targetService = item.service || "";
  const targetCare =
    targetService === "Dry Clean" ? item.careLevel || "regular" : "regular";
  const targetCategory = item.category || "";
  const targetVariant = normalizeText(item.variant);

  return (
    pricingDocs.find(
      (p) =>
        normalizeText(p.name) === targetName &&
        p.service === targetService &&
        (targetService === "Dry Clean"
          ? (p.careLevel || "regular") === targetCare
          : true) &&
        (targetCategory ? p.category === targetCategory : true) &&
        (targetVariant ? normalizeText(p.variant) === targetVariant : true)
    ) ||
    pricingDocs.find(
      (p) =>
        normalizeText(p.name) === targetName &&
        p.service === targetService &&
        (targetService === "Dry Clean"
          ? (p.careLevel || "regular") === targetCare
          : true)
    ) ||
    pricingDocs.find(
      (p) => normalizeText(p.name) === targetName && p.service === targetService
    ) ||
    null
  );
}

/**
 * Always reads fresh Pricing, Promotion, Coupon, and Delivery configuration directly from MongoDB.
 * NEVER relies on KV cache or frontend-supplied totals.
 */
export async function computeAuthoritativeOrderPricing({
  user,
  items = [],
  address,
  pickup = {},
  couponCode = "",
  paymentMethod = null,
}) {
  if (!Array.isArray(items) || items.length === 0) {
    const err = new Error("No items in cart or order.");
    err.statusCode = 400;
    err.code = "ITEMS_REQUIRED";
    throw err;
  }

  const latitude = address?.location?.latitude ?? address?.latitude ?? address?.lat;
  const longitude = address?.location?.longitude ?? address?.longitude ?? address?.lng;

  if (
    latitude === undefined ||
    latitude === null ||
    longitude === undefined ||
    longitude === null ||
    !Number.isFinite(Number(latitude)) ||
    !Number.isFinite(Number(longitude))
  ) {
    const err = new Error("Valid delivery location coordinates are required.");
    err.statusCode = 400;
    err.code = "LOCATION_REQUIRED";
    throw err;
  }

  const now = new Date();

  const pricingIds = items
    .map((it) => it.pricingId || it.clothId || it._id)
    .filter((id) => id && mongoose.isValidObjectId(id));

  const itemNames = items
    .map((it) => (typeof (it.name || it.itemName) === "string" ? String(it.name || it.itemName).trim() : ""))
    .filter(Boolean);

  // Direct authoritative DB reads (NO cache!)
  const [allMatchedPricingDocs, activePromotions, settings] = await Promise.all([
    Pricing.find({
      $or: [
        ...(pricingIds.length ? [{ _id: { $in: pricingIds } }] : []),
        ...(itemNames.length ? [{ name: { $in: itemNames } }] : []),
      ],
    }).lean(),
    Promotion.find({
      isActive: true,
      $and: [
        { $or: [{ startDate: null }, { startDate: { $lte: now } }] },
        { $or: [{ endDate: null }, { endDate: { $gte: now } }] },
      ],
    })
      .sort({ priority: -1, updatedAt: -1 })
      .lean(),
    getActiveDeliveryPricingConfig(),
  ]);

  const activePricingDocs = allMatchedPricingDocs.filter((p) => p.active !== false);

  const computedItems = [];
  const unavailableItems = [];

  for (const rawItem of items) {
    const qty = Math.max(1, Math.floor(Number(rawItem.qty || rawItem.quantity || 1)));
    const activeDoc = buildPricingMatcher(activePricingDocs, rawItem);

    if (!activeDoc) {
      const inactiveDoc = buildPricingMatcher(allMatchedPricingDocs, rawItem);
      const clientOldUnit = round2(
        rawItem.finalPrice !== undefined ? rawItem.finalPrice : rawItem.price || 0
      );
      unavailableItems.push({
        itemId: String(inactiveDoc?._id || rawItem.pricingId || rawItem.clothId || ""),
        pricingId: String(inactiveDoc?._id || rawItem.pricingId || rawItem.clothId || ""),
        itemName: rawItem.name || rawItem.itemName || inactiveDoc?.name || "Unknown Item",
        service: rawItem.service || inactiveDoc?.service || "",
        category: rawItem.category || inactiveDoc?.category || "",
        careLevel: rawItem.careLevel || inactiveDoc?.careLevel || "regular",
        qty,
        oldPrice: clientOldUnit,
        newPrice: null,
        oldOriginalPrice: round2(rawItem.originalPrice ?? clientOldUnit),
        newOriginalPrice: null,
        oldDiscountPercentage: Number(rawItem.discountPercentage || 0),
        newDiscountPercentage: 0,
        lineTotalOld: round2(clientOldUnit * qty),
        lineTotalNew: 0,
        reason: "ITEM_UNAVAILABLE",
      });
      continue;
    }

    const promoPricing = calculateItemPromotionalPricing(
      activeDoc,
      activePromotions,
      now
    );

    const originalUnitPrice = round2(activeDoc.price);
    const discountAmount = round2(promoPricing.discountAmount || 0);
    const discountPercentage = Number(promoPricing.discountPercentage || 0);
    const finalUnitPrice = round2(
      promoPricing.finalPrice !== undefined ? promoPricing.finalPrice : originalUnitPrice
    );
    const lineTotal = round2(finalUnitPrice * qty);
    const originalLineTotal = round2(originalUnitPrice * qty);
    const appliedPromoId = promoPricing.appliedPromotion?._id || promoPricing.appliedPromotion?.id || null;

    computedItems.push({
      clothId: activeDoc._id,
      pricingId: activeDoc._id,
      itemKey: String(activeDoc._id),
      name: activeDoc.name,
      service: activeDoc.service,
      category: activeDoc.category || rawItem.category || "",
      variant: activeDoc.variant || rawItem.variant || "",
      careLevel:
        activeDoc.service === "Dry Clean"
          ? rawItem.careLevel === "premium" || activeDoc.careLevel === "premium"
            ? "premium"
            : "regular"
          : "regular",
      qty,
      originalPrice: originalUnitPrice,
      discountPercentage,
      discountAmount,
      finalPrice: finalUnitPrice,
      price: finalUnitPrice,
      lineTotal,
      originalLineTotal,
      appliedPromotionId: appliedPromoId,
      appliedPromotionName: promoPricing.appliedPromotionName || "",
      appliedPromotion: promoPricing.appliedPromotion || null,
      pricingUpdatedAt: activeDoc.updatedAt || null,
    });
  }

  const originalTotal = round2(
    computedItems.reduce((sum, item) => sum + item.originalLineTotal, 0)
  );
  const discountedSubtotal = round2(
    computedItems.reduce((sum, item) => sum + item.lineTotal, 0)
  );
  const promotionalDiscount = round2(Math.max(0, originalTotal - discountedSubtotal));

  // Server-side delivery calculation
  const deliveryCalculation = await calculateDelivery({
    latitude: Number(latitude),
    longitude: Number(longitude),
    orderValue: discountedSubtotal,
  });

  const freeDeliveryThreshold = Number.isFinite(Number(deliveryCalculation?.freeDeliveryThreshold))
    ? Number(deliveryCalculation.freeDeliveryThreshold)
    : settings.freeDeliveryThreshold;

  const serverDeliveryFee =
    discountedSubtotal >= freeDeliveryThreshold
      ? 0
      : round2(deliveryCalculation?.deliveryFee || 0);

  const roadDistanceKm = Number(deliveryCalculation?.distanceKm || 0);
  const deliveryRatePerKm = Number(
    deliveryCalculation?.ratePerKm ?? settings.deliveryRatePerKm
  );

  const handlingFee = discountedSubtotal > 0 ? round2(settings.handlingFee) : 0;
  const isCustomSlot = Boolean(pickup?.isCustomSlot);
  const customSlotFee =
    isCustomSlot && discountedSubtotal > 0 ? round2(settings.customSlotFee) : 0;

  // Authoritative Coupon Evaluation
  const normalizedCouponCode = String(couponCode || "").trim().toUpperCase();
  let couponDiscount = 0;
  let appliedCoupon = null;
  let couponStatus = normalizedCouponCode ? "NONE" : "NONE";
  let couponFailureReason = "";

  if (normalizedCouponCode && computedItems.length > 0) {
    const hasDiscountedItems =
      promotionalDiscount > 0 ||
      computedItems.some(
        (it) =>
          Number(it.discountAmount) > 0 ||
          Boolean(it.appliedPromotion) ||
          it.finalPrice < it.originalPrice
      );

    if (hasDiscountedItems) {
      couponStatus = "PROMOTION_NO_STACKING";
      couponFailureReason = "Coupons cannot be applied to already discounted items";
    } else {
      const couponDoc = await Coupon.findOne({
        code: normalizedCouponCode,
      });

      if (!couponDoc) {
        couponStatus = "NOT_FOUND";
        couponFailureReason = "Invalid or inactive coupon";
      } else {
        const eligibility = await checkEligibility(
          couponDoc,
          user,
          discountedSubtotal,
          computedItems,
          paymentMethod
        );

        if (!eligibility.eligible) {
          couponStatus = eligibility.reason || "INELIGIBLE";
          couponFailureReason = eligibility.message || "Coupon is not valid";
        } else {
          couponStatus = "APPLIED";
          couponDiscount = round2(eligibility.discount || 0);
          appliedCoupon = couponDoc;
        }
      }
    }
  }

  const finalAmount = Math.max(
    round2(
      discountedSubtotal +
        serverDeliveryFee +
        handlingFee +
        customSlotFee -
        couponDiscount
    ),
    0
  );

  const pricingVersionHash = computePricingVersionHash({
    items: computedItems,
    deliveryFee: serverDeliveryFee,
    deliveryRatePerKm,
    handlingFee,
    customSlotFee,
    couponCode: appliedCoupon?.code || "",
    couponDiscount,
    finalAmount,
  });

  return {
    computedItems,
    unavailableItems,
    originalTotal,
    promotionalDiscount,
    discountedSubtotal,
    deliveryCalculation,
    deliveryFee: serverDeliveryFee,
    roadDistanceKm,
    deliveryRatePerKm,
    freeDeliveryThreshold,
    handlingFee,
    customSlotFee,
    isCustomSlot,
    couponCode: normalizedCouponCode,
    appliedCoupon,
    couponDiscount,
    couponStatus,
    couponFailureReason,
    finalAmount,
    pricingVersionHash,
    addressSnapshot: {
      latitude: Number(latitude),
      longitude: Number(longitude),
      fullAddress: String(address?.fullAddress || ""),
      pincode: String(address?.pincode || ""),
    },
    pickupSnapshot: {
      date: String(pickup?.date || ""),
      time: String(pickup?.time || ""),
      isCustomSlot,
    },
  };
}

function classifyItemReason(oldItem, newItem) {
  const baseChanged = toPaise(oldItem.originalPrice) !== toPaise(newItem.originalPrice);
  const discChanged =
    toPaise(oldItem.discountAmount || 0) !== toPaise(newItem.discountAmount || 0) ||
    Number(oldItem.discountPercentage || 0) !== Number(newItem.discountPercentage || 0) ||
    toPaise(oldItem.finalPrice) !== toPaise(newItem.finalPrice);

  if (baseChanged && discChanged) return "PRICE_AND_DISCOUNT_CHANGED";
  if (baseChanged) return "UNIT_PRICE_CHANGED";
  if (discChanged) return "PROMOTION_DISCOUNT_CHANGED";
  return "ITEM_UPDATED";
}

function findMatchingClientItem(clientItems = [], liveItem) {
  if (!Array.isArray(clientItems)) return null;
  const targetId = String(liveItem.pricingId || liveItem.clothId || "");
  if (targetId) {
    const byId = clientItems.find(
      (ci) => String(ci.pricingId || ci.clothId || ci._id || "") === targetId
    );
    if (byId) return byId;
  }

  return (
    clientItems.find(
      (ci) =>
        normalizeText(ci.name || ci.itemName) === normalizeText(liveItem.name) &&
        ci.service === liveItem.service &&
        (liveItem.service === "Dry Clean"
          ? (ci.careLevel || "regular") === (liveItem.careLevel || "regular")
          : true)
    ) || null
  );
}

/**
 * Compares live database pricing against either:
 * 1) A server-side CheckoutQuote snapshot, and/or
 * 2) Client-submitted cart/checkout snapshot (if provided).
 * Detects item-by-item changes even when sum changes cancel out.
 */
export function detectPriceOrQuoteChanges({
  quotedSnapshot = null,
  clientItems = null,
  clientSummary = null,
  liveCalculation,
}) {
  const changedItems = [...(liveCalculation.unavailableItems || [])];
  const changedItemMap = new Map();

  for (const unavail of changedItems) {
    changedItemMap.set(String(unavail.itemId || unavail.itemName), unavail);
  }

  const recordItemDiff = (oldSource, liveItem) => {
    const hasOldFinal =
      oldSource?.finalPrice !== undefined && oldSource?.finalPrice !== null;
    const hasOldPrice = oldSource?.price !== undefined && oldSource?.price !== null;

    if (!oldSource || (!hasOldFinal && !hasOldPrice)) {
      return;
    }

    const oldFinal = round2(hasOldFinal ? oldSource.finalPrice : oldSource.price);
    const oldOriginal = round2(
      oldSource.originalPrice !== undefined ? oldSource.originalPrice : oldFinal
    );
    const oldDiscPct =
      oldSource.discountPercentage !== undefined
        ? Number(oldSource.discountPercentage)
        : oldOriginal > 0 && oldFinal < oldOriginal
          ? Math.round(((oldOriginal - oldFinal) / oldOriginal) * 100)
          : 0;
    const oldDiscAmt =
      oldSource.discountAmount !== undefined
        ? round2(oldSource.discountAmount)
        : round2(Math.max(0, oldOriginal - oldFinal));

    const finalDiffers = toPaise(oldFinal) !== toPaise(liveItem.finalPrice);
    const origDiffers = toPaise(oldOriginal) !== toPaise(liveItem.originalPrice);
    const pctDiffers =
      Number(oldDiscPct || 0) !== Number(liveItem.discountPercentage || 0);
    const qtyMismatch =
      oldSource.qty !== undefined &&
      Math.max(1, Math.floor(Number(oldSource.qty || 1))) !== liveItem.qty;

    if (finalDiffers || origDiffers || pctDiffers || qtyMismatch) {
      const reason = qtyMismatch
        ? "QUANTITY_CHANGED"
        : classifyItemReason(
            {
              originalPrice: oldOriginal,
              discountAmount: oldDiscAmt,
              discountPercentage: oldDiscPct,
              finalPrice: oldFinal,
            },
            liveItem
          );

      const entry = {
        itemId: String(liveItem.pricingId),
        pricingId: String(liveItem.pricingId),
        itemName: liveItem.name,
        service: liveItem.service,
        category: liveItem.category,
        careLevel: liveItem.careLevel,
        variant: liveItem.variant,
        qty: liveItem.qty,
        oldPrice: oldFinal,
        newPrice: liveItem.finalPrice,
        oldOriginalPrice: oldOriginal,
        newOriginalPrice: liveItem.originalPrice,
        oldDiscountPercentage: oldDiscPct,
        newDiscountPercentage: liveItem.discountPercentage,
        oldPromotionName: oldSource.appliedPromotionName || "",
        newPromotionName: liveItem.appliedPromotionName || "",
        lineTotalOld: round2(oldFinal * liveItem.qty),
        lineTotalNew: liveItem.lineTotal,
        reason,
      };

      changedItemMap.set(String(liveItem.pricingId), entry);
    }
  };

  for (const liveItem of liveCalculation.computedItems) {
    if (quotedSnapshot?.items?.length) {
      const qItem = findMatchingClientItem(quotedSnapshot.items, liveItem);
      if (qItem) {
        recordItemDiff(qItem, liveItem);
        continue;
      }
    }

    if (Array.isArray(clientItems) && clientItems.length > 0) {
      const cItem = findMatchingClientItem(clientItems, liveItem);
      if (cItem) {
        recordItemDiff(cItem, liveItem);
      }
    }
  }

  const finalChangedItems = Array.from(changedItemMap.values());
  const changedCharges = [];

  const baselineSummary = quotedSnapshot?.pricingSummary || clientSummary || {};

  // Check Promotional Discount change
  if (
    baselineSummary.promotionalDiscount !== undefined &&
    baselineSummary.promotionalDiscount !== null &&
    toPaise(baselineSummary.promotionalDiscount) !==
      toPaise(liveCalculation.promotionalDiscount)
  ) {
    changedCharges.push({
      key: "promotionalDiscount",
      label: "Promotional Discount",
      oldAmount: -round2(baselineSummary.promotionalDiscount),
      newAmount: -round2(liveCalculation.promotionalDiscount),
      reason:
        liveCalculation.promotionalDiscount === 0
          ? "PROMOTION_DISABLED"
          : "PROMOTION_CHANGED",
    });
  }

  // Check Delivery Fee change
  if (
    baselineSummary.deliveryFee !== undefined &&
    baselineSummary.deliveryFee !== null &&
    toPaise(baselineSummary.deliveryFee) !== toPaise(liveCalculation.deliveryFee)
  ) {
    changedCharges.push({
      key: "deliveryFee",
      label: "Delivery Fee",
      oldAmount: round2(baselineSummary.deliveryFee),
      newAmount: round2(liveCalculation.deliveryFee),
      reason: "DELIVERY_FEE_CHANGED",
    });
  }

  // Check Handling Fee change
  if (
    baselineSummary.handlingFee !== undefined &&
    baselineSummary.handlingFee !== null &&
    toPaise(baselineSummary.handlingFee) !== toPaise(liveCalculation.handlingFee)
  ) {
    changedCharges.push({
      key: "handlingFee",
      label: "Handling Fee",
      oldAmount: round2(baselineSummary.handlingFee),
      newAmount: round2(liveCalculation.handlingFee),
      reason: "HANDLING_FEE_CHANGED",
    });
  }

  // Check Custom Slot Fee change
  if (
    baselineSummary.customSlotFee !== undefined &&
    baselineSummary.customSlotFee !== null &&
    toPaise(baselineSummary.customSlotFee) !== toPaise(liveCalculation.customSlotFee)
  ) {
    changedCharges.push({
      key: "customSlotFee",
      label: "Custom Slot Fee",
      oldAmount: round2(baselineSummary.customSlotFee),
      newAmount: round2(liveCalculation.customSlotFee),
      reason: "CUSTOM_SLOT_FEE_CHANGED",
    });
  }

  // Check Coupon change (expired, disabled, limit reached, stacked with promo, or discount value changed)
  let couponChange = null;
  const baselineCouponCode = String(
    baselineSummary.couponCode || ""
  ).trim().toUpperCase();
  const baselineCouponDiscount = round2(
    baselineSummary.couponDiscount ?? baselineSummary.discount ?? 0
  );

  if (baselineCouponCode) {
    if (liveCalculation.couponStatus !== "APPLIED") {
      couponChange = {
        code: baselineCouponCode,
        previousDiscount: baselineCouponDiscount,
        newDiscount: 0,
        status: liveCalculation.couponStatus,
        reason: liveCalculation.couponFailureReason || "Coupon is no longer eligible",
      };
      changedCharges.push({
        key: "coupon",
        label: `Coupon (${baselineCouponCode})`,
        oldAmount: -baselineCouponDiscount,
        newAmount: 0,
        reason: liveCalculation.couponFailureReason || "COUPON_INELIGIBLE",
      });
    } else if (toPaise(baselineCouponDiscount) !== toPaise(liveCalculation.couponDiscount)) {
      couponChange = {
        code: baselineCouponCode,
        previousDiscount: baselineCouponDiscount,
        newDiscount: liveCalculation.couponDiscount,
        status: "UPDATED",
        reason: "Coupon discount amount updated for revised cart subtotal",
      };
      changedCharges.push({
        key: "coupon",
        label: `Coupon (${baselineCouponCode})`,
        oldAmount: -baselineCouponDiscount,
        newAmount: -liveCalculation.couponDiscount,
        reason: "COUPON_DISCOUNT_CHANGED",
      });
    }
  }

  const baselineTotalRaw =
    baselineSummary.finalAmount ?? baselineSummary.total ?? baselineSummary.expectedTotal;
  const hasBaselineTotal =
    baselineTotalRaw !== undefined &&
    baselineTotalRaw !== null &&
    Number.isFinite(Number(baselineTotalRaw)) &&
    Number(baselineTotalRaw) > 0;
  const previousTotal = hasBaselineTotal ? round2(baselineTotalRaw) : null;

  const totalChanged =
    hasBaselineTotal && toPaise(previousTotal) !== toPaise(liveCalculation.finalAmount);

  const hashChanged = Boolean(
    quotedSnapshot?.pricingVersionHash &&
      quotedSnapshot.pricingVersionHash !== liveCalculation.pricingVersionHash
  );

  const hasChanges =
    finalChangedItems.length > 0 ||
    changedCharges.length > 0 ||
    totalChanged ||
    hashChanged;

  return {
    hasChanges,
    changedItems: finalChangedItems,
    changedCharges,
    couponChange,
    previousTotal: previousTotal ?? liveCalculation.finalAmount,
    latestTotal: liveCalculation.finalAmount,
    latestBreakdown: {
      originalTotal: liveCalculation.originalTotal,
      promotionalDiscount: liveCalculation.promotionalDiscount,
      discountedSubtotal: liveCalculation.discountedSubtotal,
      deliveryFee: liveCalculation.deliveryFee,
      handlingFee: liveCalculation.handlingFee,
      customSlotFee: liveCalculation.customSlotFee,
      couponCode: liveCalculation.appliedCoupon?.code || "",
      couponDiscount: liveCalculation.couponDiscount,
      total: liveCalculation.finalAmount,
      pricingVersionHash: liveCalculation.pricingVersionHash,
      items: liveCalculation.computedItems,
    },
  };
}

export async function logPriceValidationEvent({
  quoteId = "",
  customerId = null,
  stage,
  action,
  previousTotal = 0,
  latestTotal = 0,
  changedItems = [],
  changedCharges = [],
  razorpayOrderId = "",
  razorpayPaymentId = "",
  refundId = "",
  details = "",
}) {
  try {
    await PriceValidationLog.create({
      quoteId,
      customerId,
      stage,
      action,
      previousTotal,
      latestTotal,
      changedItemsCount: changedItems.length,
      changedItems,
      changedCharges,
      razorpayOrderId,
      razorpayPaymentId,
      refundId,
      details,
    });
  } catch (err) {
    logger?.warn?.(`PriceValidationLog write failed: ${err.message}`);
  }
}

export async function createCheckoutQuote({
  user,
  items,
  address,
  pickup,
  couponCode,
  clientSummary = null,
  checkClientDrift = true,
}) {
  const live = await computeAuthoritativeOrderPricing({
    user,
    items,
    address,
    pickup,
    couponCode,
  });

  if (checkClientDrift) {
    const drift = detectPriceOrQuoteChanges({
      clientItems: items,
      clientSummary,
      liveCalculation: live,
    });

    if (drift.hasChanges) {
      await logPriceValidationEvent({
        customerId: user._id,
        stage: "CHECKOUT_QUOTE",
        action: "BLOCKED_PRICE_CHANGED",
        previousTotal: drift.previousTotal,
        latestTotal: drift.latestTotal,
        changedItems: drift.changedItems,
        changedCharges: drift.changedCharges,
        details: "Cart prices changed before checkout quote confirmation",
      });

      return {
        priceChanged: true,
        drift,
        live,
      };
    }
  } else if (live.unavailableItems.length > 0) {
    const drift = detectPriceOrQuoteChanges({
      clientItems: items,
      clientSummary,
      liveCalculation: live,
    });
    return {
      priceChanged: true,
      drift,
      live,
    };
  }

  // Supersede older active unconsumed quotes for this customer so old URLs cannot replay
  await CheckoutQuote.updateMany(
    {
      customerId: user._id,
      status: "ACTIVE",
    },
    { $set: { status: "SUPERSEDED" } }
  );

  const quoteId = `QT_${Date.now()}_${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  const expiresAt = new Date(Date.now() + getQuoteTtlMs());

  const quote = await CheckoutQuote.create({
    quoteId,
    customerId: user._id,
    pricingVersionHash: live.pricingVersionHash,
    status: "ACTIVE",
    expiresAt,
    items: live.computedItems.map((it) => ({
      pricingId: it.pricingId,
      itemKey: it.itemKey,
      name: it.name,
      service: it.service,
      category: it.category,
      variant: it.variant,
      careLevel: it.careLevel,
      qty: it.qty,
      originalPrice: it.originalPrice,
      discountPercentage: it.discountPercentage,
      discountAmount: it.discountAmount,
      finalPrice: it.finalPrice,
      lineTotal: it.lineTotal,
      originalLineTotal: it.originalLineTotal,
      appliedPromotionId: it.appliedPromotionId,
      appliedPromotionName: it.appliedPromotionName,
      pricingUpdatedAt: it.pricingUpdatedAt,
    })),
    pricingSummary: {
      originalTotal: live.originalTotal,
      promotionalDiscount: live.promotionalDiscount,
      discountedSubtotal: live.discountedSubtotal,
      deliveryFee: live.deliveryFee,
      roadDistanceKm: live.roadDistanceKm,
      deliveryRatePerKm: live.deliveryRatePerKm,
      freeDeliveryThreshold: live.freeDeliveryThreshold,
      handlingFee: live.handlingFee,
      customSlotFee: live.customSlotFee,
      couponCode: live.appliedCoupon?.code || "",
      couponDiscount: live.couponDiscount,
      finalAmount: live.finalAmount,
    },
    addressSnapshot: live.addressSnapshot,
    pickupSnapshot: live.pickupSnapshot,
  });

  return {
    priceChanged: false,
    quote: quote.toObject(),
    live,
  };
}

export async function validateCheckoutQuoteAndDetectDrift({
  quoteId,
  user,
  clientItems = null,
  clientSummary = null,
  stage = "PAYMENT_CREATE_ORDER",
  allowSupersededPriceRecheck = false,
}) {
  const quote = await CheckoutQuote.findOne({ quoteId });

  if (!quote) {
    return {
      ok: false,
      statusCode: 404,
      code: "QUOTE_NOT_FOUND",
      message: QUOTE_EXPIRED_MESSAGE,
      requiresReorder: true,
    };
  }

  if (String(quote.customerId) !== String(user._id)) {
    return {
      ok: false,
      statusCode: 403,
      code: "FORBIDDEN_QUOTE_ACCESS",
      message: "You are not authorized to access this checkout quote.",
    };
  }

  if (quote.status === "CONSUMED") {
    return {
      ok: false,
      statusCode: 409,
      code: "QUOTE_ALREADY_CONSUMED",
      message: "This checkout quote has already been used for a confirmed order.",
      orderId: quote.consumedOrderId || null,
      requiresReorder: true,
    };
  }

  if (quote.status === "PAYMENT_CAPTURED_PRICE_MISMATCH") {
    return {
      ok: false,
      statusCode: 409,
      code: "PRICE_CHANGED_AFTER_PAYMENT",
      message:
        "Prices changed while your payment was being processed. A refund/reconciliation has already been recorded for this session.",
      quote: quote.toObject ? quote.toObject() : quote,
      reconciliation: quote.reconciliation || {},
      requiresReorder: true,
    };
  }

  if (
    quote.status === "CANCELLED" ||
    (quote.status === "SUPERSEDED" && !allowSupersededPriceRecheck)
  ) {
    return {
      ok: false,
      statusCode: 409,
      code: "QUOTE_EXPIRED",
      message: QUOTE_EXPIRED_MESSAGE,
      requiresReorder: true,
    };
  }

  if (
    !allowSupersededPriceRecheck &&
    (quote.status === "EXPIRED" ||
      (quote.expiresAt && new Date(quote.expiresAt).getTime() <= Date.now()))
  ) {
    if (quote.status !== "EXPIRED") {
      await CheckoutQuote.updateOne(
        { _id: quote._id },
        { $set: { status: "EXPIRED", processingLockUntil: null } }
      );
    }
    await logPriceValidationEvent({
      quoteId: quote.quoteId,
      customerId: user._id,
      stage,
      action: "BLOCKED_QUOTE_EXPIRED",
      previousTotal: quote.pricingSummary?.finalAmount || 0,
      latestTotal: quote.pricingSummary?.finalAmount || 0,
      details: "Expired or stale checkout quote rejected",
    });

    return {
      ok: false,
      statusCode: 409,
      code: "QUOTE_EXPIRED",
      message: QUOTE_EXPIRED_MESSAGE,
      requiresReorder: true,
    };
  }

  // Re-evaluate directly from MongoDB using the quote's authoritative items, address & pickup
  const live = await computeAuthoritativeOrderPricing({
    user,
    items: quote.items,
    address: {
      location: {
        latitude: quote.addressSnapshot?.latitude,
        longitude: quote.addressSnapshot?.longitude,
      },
      fullAddress: quote.addressSnapshot?.fullAddress,
      pincode: quote.addressSnapshot?.pincode,
    },
    pickup: quote.pickupSnapshot,
    couponCode: quote.pricingSummary?.couponCode || "",
  });

  const drift = detectPriceOrQuoteChanges({
    quotedSnapshot: quote,
    clientItems,
    clientSummary,
    liveCalculation: live,
  });

  if (drift.hasChanges) {
    await CheckoutQuote.updateOne(
      { _id: quote._id, status: { $in: ["ACTIVE", "PAYMENT_INITIATED"] } },
      { $set: { status: "SUPERSEDED", processingLockUntil: null } }
    );

    await logPriceValidationEvent({
      quoteId: quote.quoteId,
      customerId: user._id,
      stage,
      action: "BLOCKED_PRICE_CHANGED",
      previousTotal: drift.previousTotal,
      latestTotal: drift.latestTotal,
      changedItems: drift.changedItems,
      changedCharges: drift.changedCharges,
      razorpayOrderId: quote.razorpayOrderId || "",
      details: "Live database pricing mismatch detected against checkout quote",
    });

    return {
      ok: false,
      statusCode: 409,
      code: "PRICE_CHANGED",
      message: PRICE_CHANGED_MESSAGE,
      quote: quote.toObject(),
      live,
      drift,
      requiresReorder: true,
    };
  }

  return {
    ok: true,
    quote,
    live,
    drift,
  };
}

/**
 * Safely reconciles / refunds an already-captured Razorpay payment if prices drifted
 * between Razorpay order creation and payment verification / webhook / order placement.
 * Uses atomic quote transition so concurrent verify + webhook requests never double-refund.
 */
export async function reconcilePostInitiationPriceMismatch({
  quote = null,
  customerId = null,
  razorpayOrderId = "",
  razorpayPaymentId = "",
  paidAmountPaise = 0,
  liveCalculation,
  drift,
  stage = "PAYMENT_VERIFY",
}) {
  const quoteFilter = quote?._id
    ? { _id: quote._id }
    : razorpayOrderId
      ? { razorpayOrderId }
      : null;

  let lockedQuote = null;
  if (quoteFilter) {
    lockedQuote = await CheckoutQuote.findOneAndUpdate(
      {
        ...quoteFilter,
        "reconciliation.status": { $in: ["NONE", "REFUND_FAILED", undefined] },
      },
      {
        $set: {
          status: "PAYMENT_CAPTURED_PRICE_MISMATCH",
          processingLockUntil: null,
          "reconciliation.status": "REFUND_INITIATED",
          "reconciliation.razorpayPaymentId": razorpayPaymentId || "",
          "reconciliation.paidAmountPaise": Number(paidAmountPaise || 0),
          "reconciliation.expectedAmountPaise": toPaise(liveCalculation?.finalAmount || 0),
          "reconciliation.reason":
            "Price changed after payment initiation before order confirmation",
          "reconciliation.detectedAt": new Date(),
        },
      },
      { returnDocument: "after" }
    ).lean();

    if (!lockedQuote) {
      const existing = await CheckoutQuote.findOne(quoteFilter).lean();
      return {
        alreadyReconciled: true,
        reconciliationStatus: existing?.reconciliation?.status || "REFUND_INITIATED",
        refundId: existing?.reconciliation?.refundId || "",
        refundInitiated: ["REFUND_INITIATED", "REFUNDED"].includes(
          existing?.reconciliation?.status
        ),
      };
    }
  }

  let refundId = "";
  let reconciliationStatus = "MANUAL_REVIEW";

  if (razorpayPaymentId) {
    try {
      const refundAmount =
        Number(paidAmountPaise) > 0
          ? Number(paidAmountPaise)
          : toPaise(drift?.previousTotal || liveCalculation?.finalAmount || 0);

      if (refundAmount > 0) {
        const refund = await razorpay.payments.refund(razorpayPaymentId, {
          amount: refundAmount,
          notes: {
            quoteId: lockedQuote?.quoteId || quote?.quoteId || "",
            razorpayOrderId: razorpayOrderId || "",
            reason: "Auto-refund: Cart price changed during payment processing",
          },
        });
        refundId = refund?.id || "";
        reconciliationStatus = "REFUNDED";
      }
    } catch (refundErr) {
      logger?.error?.(
        `Post-payment price mismatch auto-refund failed for ${razorpayPaymentId}: ${refundErr.message}`
      );
      reconciliationStatus = "MANUAL_REVIEW";
    }
  }

  if (quoteFilter && lockedQuote) {
    await CheckoutQuote.updateOne(
      { _id: lockedQuote._id },
      {
        $set: {
          "reconciliation.status": reconciliationStatus,
          "reconciliation.refundId": refundId,
          "reconciliation.resolvedAt":
            reconciliationStatus === "REFUNDED" ? new Date() : null,
        },
      }
    );
  }

  await logPriceValidationEvent({
    quoteId: lockedQuote?.quoteId || quote?.quoteId || "",
    customerId: customerId || quote?.customerId || null,
    stage,
    action:
      reconciliationStatus === "REFUNDED"
        ? "POST_PAYMENT_REFUNDED"
        : "POST_PAYMENT_MANUAL_RECONCILIATION",
    previousTotal: drift?.previousTotal || 0,
    latestTotal: drift?.latestTotal || 0,
    changedItems: drift?.changedItems || [],
    changedCharges: drift?.changedCharges || [],
    razorpayOrderId,
    razorpayPaymentId,
    refundId,
    details:
      reconciliationStatus === "REFUNDED"
        ? `Automatic full refund (${refundId}) issued because price changed after payment initiation`
        : "Manual refund/reconciliation flagged because automatic refund did not complete",
  });

  try {
    await sendTelegramAlert(
      `⚠️ *PRICE MISMATCH AFTER PAYMENT INITIATION*\n` +
        `Quote ID: \`${lockedQuote?.quoteId || quote?.quoteId || "N/A"}\`\n` +
        `Payment ID: \`${razorpayPaymentId || "N/A"}\`\n` +
        `Quoted Total: ₹${drift?.previousTotal} -> Live Total: ₹${drift?.latestTotal}\n` +
        `Reconciliation: *${reconciliationStatus}*${refundId ? ` (Refund: \`${refundId}\`)` : ""}`
    );
  } catch {
    // Non-blocking ops alert
  }

  return {
    alreadyReconciled: false,
    reconciliationStatus,
    refundId,
    refundInitiated: reconciliationStatus === "REFUNDED",
  };
}
