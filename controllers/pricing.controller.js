import Pricing from "../models/Pricing.js";
import Promotion from "../models/Promotion.js";
import { getOrSetPublicCache } from "../utils/cache.js";
import { applyPromotionsToItems } from "../utils/promotionCalculator.js";

// ============================================================
// GET ACTIVE PRICING WITH DYNAMIC PROMOTIONAL DISCOUNTS
// Public endpoint for customer website
// ============================================================

const PRICING_CACHE_KEY = "pricing:customer";
// Versioned L1 + Cloudflare KV cache TTL (300s); admins can invalidate on demand via /api/admin/cache/invalidate
const PRICING_CACHE_TTL = 300;

export const getCustomerPricing = async (req, res) => {
  try {
    const isBypass = req.query?.fresh === "true" || req.query?.nocache === "true";

    const { value: responsePayload } = await getOrSetPublicCache({
      scope: "pricing",
      baseKey: PRICING_CACHE_KEY,
      ttlSeconds: PRICING_CACHE_TTL,
      bypass: isBypass,
      fetcher: async () => {
        const now = new Date();

        // Query Pricing items from MongoDB
        const pricing = await Pricing.find({
          active: { $ne: false },
        })
          .sort({
            service: 1,
            category: 1,
            sortOrder: 1,
            name: 1,
            variant: 1,
          })
          .lean();

        // Query Active Promotions from shared MongoDB collection
        let activePromotions = [];
        try {
          activePromotions = await Promotion.find({
            isActive: true,
            $and: [
              { $or: [{ startDate: null }, { startDate: { $lte: now } }] },
              { $or: [{ endDate: null }, { endDate: { $gte: now } }] },
            ],
          })
            .sort({ priority: -1, updatedAt: -1 })
            .lean();
        } catch (promoErr) {
          console.warn("Could not query promotions collection:", promoErr.message);
          activePromotions = [];
        }

        const computedPricing = applyPromotionsToItems(pricing, activePromotions, now);

        return {
          count: computedPricing.length,
          data: computedPricing,
          activePromotionsCount: activePromotions.length,
        };
      },
    });

    return res.status(200).json({
      success: true,
      count: responsePayload.count,
      data: responsePayload.data,
      activePromotionsCount: responsePayload.activePromotionsCount ?? 0,
    });
  } catch (error) {
    console.error("GET CUSTOMER PRICING ERROR:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch pricing",
      error: error.message,
    });
  }
};
