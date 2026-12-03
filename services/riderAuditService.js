import RiderActivityLog from "../models/RiderActivityLog.js";
import logger from "../utils/logger.js";

/**
 * Append an immutable entry to RiderActivityLog.
 * Never throws so audit failures never corrupt completed domain transitions,
 * while logging warnings via structured logger.
 */
export async function logRiderActivity({
  riderId,
  actorType = "RIDER",
  actorId = null,
  action,
  entityType = "RIDER",
  entityId = "",
  orderId = null,
  taskId = null,
  assignmentId = null,
  message = "",
  metadata = {},
  req = null,
  session = null,
}) {
  try {
    if (!riderId || !action) return null;

    const ipAddress =
      req?.headers?.["x-forwarded-for"]?.split(",")[0]?.trim() ||
      req?.ip ||
      "";
    const userAgent = req?.headers?.["user-agent"] || "";

    const payload = {
      riderId,
      actorType,
      actorId,
      action,
      entityType,
      entityId: String(entityId || ""),
      orderId: orderId || null,
      taskId: taskId || null,
      assignmentId: assignmentId || null,
      message,
      metadata,
      ipAddress,
      userAgent,
      createdAt: new Date(),
    };

    if (session) {
      const [created] = await RiderActivityLog.create([payload], { session });
      return created;
    }

    return await RiderActivityLog.create(payload);
  } catch (err) {
    logger.warn("RiderActivityLog write error:", {
      action,
      riderId: String(riderId || ""),
      error: err.message,
    });
    return null;
  }
}
