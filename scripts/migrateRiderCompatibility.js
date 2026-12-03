import dotenv from "dotenv";
dotenv.config();

for (const [key, val] of Object.entries(process.env)) {
  const trimmed = key.trim();
  if (trimmed !== key && !process.env[trimmed]) {
    process.env[trimmed] = typeof val === "string" ? val.trim() : val;
  }
}

import mongoose from "mongoose";
import Order from "../models/order.model.js";
import Rider from "../models/Rider.js";
import RiderSession from "../models/RiderSession.js";
import RiderOtpChallenge from "../models/RiderOtpChallenge.js";
import RiderSlotAssignment from "../models/RiderSlotAssignment.js";
import RiderOrderTask from "../models/RiderOrderTask.js";
import RiderPaymentCollection from "../models/RiderPaymentCollection.js";
import RiderActivityLog from "../models/RiderActivityLog.js";
import DeliveryPartner from "../models/DeliveryPartner.js";
import { resolveCanonicalSlot } from "../utils/slotConfig.js";
import { ensureLinkedDeliveryPartner } from "../services/riderPartnerBridge.js";

const isDryRun = process.argv.includes("--dry-run");

async function runMigration() {
  const uri = (process.env.MONGO_URI || "").trim();
  if (!uri) {
    throw new Error("MONGO_URI is required to run migration.");
  }

  console.log(`Connecting to MongoDB (${isDryRun ? "DRY RUN" : "APPLY"})...`);
  await mongoose.connect(uri);

  try {
    // 1. Sync Mongoose partial unique & query indexes safely
    if (!isDryRun) {
      console.log("Synchronizing Rider collection indexes...");
      await Promise.all([
        Rider.syncIndexes(),
        RiderSession.syncIndexes(),
        RiderOtpChallenge.syncIndexes(),
        RiderSlotAssignment.syncIndexes(),
        RiderOrderTask.syncIndexes(),
        RiderPaymentCollection.syncIndexes(),
        RiderActivityLog.syncIndexes(),
        DeliveryPartner.syncIndexes(),
      ]);
      console.log("Indexes synchronized.");
    } else {
      console.log("[DRY RUN] Skipping syncIndexes().");
    }

    // 2. Backfill canonical pickup.slotId on Orders missing it
    const ordersMissingSlotId = await Order.find({
      "pickup.time": { $exists: true, $ne: "" },
      $or: [
        { "pickup.slotId": { $exists: false } },
        { "pickup.slotId": "" },
        { "pickup.slotId": null },
      ],
    })
      .select("_id orderId pickup")
      .lean();

    console.log(
      `Found ${ordersMissingSlotId.length} orders missing canonical pickup.slotId.`
    );

    let updatedOrders = 0;
    for (const order of ordersMissingSlotId) {
      const canonical = resolveCanonicalSlot(
        order.pickup?.isCustomSlot ? "SLOT_CUSTOM" : order.pickup?.time
      );
      if (!canonical) continue;

      if (!isDryRun) {
        await Order.updateOne(
          { _id: order._id },
          { $set: { "pickup.slotId": canonical.slotId } }
        );
      }
      updatedOrders += 1;
    }

    console.log(
      `${isDryRun ? "[DRY RUN] Would backfill" : "Backfilled"} pickup.slotId on ${updatedOrders} orders.`
    );

    // 3. Ensure every existing Rider has a linkedDeliveryPartnerId
    const ridersWithoutBridge = await Rider.find({
      $or: [
        { linkedDeliveryPartnerId: null },
        { linkedDeliveryPartnerId: { $exists: false } },
      ],
    });

    console.log(`Found ${ridersWithoutBridge.length} riders missing DeliveryPartner bridge.`);
    if (!isDryRun) {
      for (const r of ridersWithoutBridge) {
        await ensureLinkedDeliveryPartner(r);
      }
    }

    // 4. Preserve compatibility for already-ACTIVE pre-OTP riders if any exist
    const legacyActiveRiders = await Rider.countDocuments({
      accountStatus: "ACTIVE",
      $or: [{ emailVerified: { $ne: true } }, { emailVerified: { $exists: false } }],
    });
    console.log(`Found ${legacyActiveRiders} already-ACTIVE legacy rider(s) needing emailVerified/adminApproved backfill.`);
    if (!isDryRun && legacyActiveRiders > 0) {
      await Rider.updateMany(
        {
          accountStatus: "ACTIVE",
          $or: [{ emailVerified: { $ne: true } }, { emailVerified: { $exists: false } }],
        },
        {
          $set: {
            emailVerified: true,
            emailVerifiedAt: new Date(),
            adminApproved: true,
            adminApprovedAt: new Date(),
          },
        }
      );
    }

    console.log("Migration compatibility pass completed cleanly.");
  } finally {
    await mongoose.disconnect();
  }
}

runMigration()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Migration failed:", err);
    process.exit(1);
  });
