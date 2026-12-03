import DeliveryPartner from "../models/DeliveryPartner.js";
import Rider from "../models/Rider.js";
import logger from "../utils/logger.js";

/**
 * Ensures every Rider has a synchronized DeliveryPartner record in the shared DB.
 * This keeps Customer TrackOrder.jsx and legacy Vendor views working seamlessly
 * with Name, Avatar, and Mobile Number without changing existing schemas.
 */
export async function ensureLinkedDeliveryPartner(rider, session = null) {
  if (!rider) return null;

  const opts = session ? { session } : {};
  const mappedAvailability =
    !rider.isActive || rider.accountStatus !== "ACTIVE"
      ? "Offline"
      : rider.availabilityStatus === "ON_TASK"
      ? "Busy"
      : rider.availabilityStatus === "AVAILABLE"
      ? "Available"
      : "Offline";

  try {
    if (rider.linkedDeliveryPartnerId) {
      const updated = await DeliveryPartner.findByIdAndUpdate(
        rider.linkedDeliveryPartnerId,
        {
          $set: {
            fullName: rider.name,
            mobileNumber: rider.phone,
            avatar: rider.profileImage || "",
            isActive: Boolean(rider.isActive && rider.accountStatus === "ACTIVE"),
            availabilityStatus: mappedAvailability,
          },
        },
        { new: true, ...opts }
      );
      if (updated) return updated;
    }

    // Look for an existing DeliveryPartner with the same mobile number to avoid duplicates
    let partner = await DeliveryPartner.findOne(
      { mobileNumber: rider.phone },
      null,
      opts
    );

    if (partner) {
      partner.fullName = rider.name;
      partner.avatar = rider.profileImage || partner.avatar || "";
      partner.isActive = Boolean(rider.isActive && rider.accountStatus === "ACTIVE");
      partner.availabilityStatus = mappedAvailability;
      await partner.save(opts);
    } else {
      partner = new DeliveryPartner({
        fullName: rider.name,
        mobileNumber: rider.phone,
        avatar: rider.profileImage || "",
        isActive: Boolean(rider.isActive && rider.accountStatus === "ACTIVE"),
        availabilityStatus: mappedAvailability,
      });
      await partner.save(opts);
    }

    if (String(rider.linkedDeliveryPartnerId || "") !== String(partner._id)) {
      await Rider.updateOne(
        { _id: rider._id },
        { $set: { linkedDeliveryPartnerId: partner._id } },
        opts
      );
      rider.linkedDeliveryPartnerId = partner._id;
    }

    return partner;
  } catch (err) {
    logger.warn("DeliveryPartner bridge sync failed:", {
      riderId: String(rider._id),
      error: err.message,
    });
    return null;
  }
}
