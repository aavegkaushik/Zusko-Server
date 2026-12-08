import mongoose from "mongoose";
import Rider from "../models/Rider.js";
import RiderSession from "../models/RiderSession.js";
import RiderSlotAssignment from "../models/RiderSlotAssignment.js";
import RiderOrderTask from "../models/RiderOrderTask.js";
import RiderPaymentCollection from "../models/RiderPaymentCollection.js";
import RiderActivityLog from "../models/RiderActivityLog.js";
import Order from "../models/order.model.js";
import {
  delCache,
  delCachePattern,
  invalidatePublicCache,
  getCacheStats,
} from "../utils/cache.js";
import { getQueuesStatus } from "../queues/queueManager.js";
import { resolveCanonicalSlot, toISTDateString } from "../utils/slotConfig.js";
import {
  generateOpaqueToken,
  hashOpaqueToken,
} from "../middleware/riderAuth.middleware.js";
import { logRiderActivity } from "../services/riderAuditService.js";
import { ensureLinkedDeliveryPartner } from "../services/riderPartnerBridge.js";
import {
  previewSlotAllocation,
  executeSlotAllocation,
  reassignSlotAssignment,
  cancelSlotAssignment,
  resolveRiderByIdentifier,
  resolveAssignmentByIdentifier,
} from "../services/slotAssignmentService.js";
import { sendEmail, getRiderMailFrom } from "../utils/sendEmail.js";
import {
  generateRiderInvitationEmail,
  generateRiderPasswordResetEmail,
} from "../utils/riderEmailTemplates.js";
import {
  OTP_PURPOSE,
  issueRiderOtpChallenge,
  verifyAndConsumeRiderOtp,
} from "../services/riderOtpService.js";
import RiderOtpChallenge from "../models/RiderOtpChallenge.js";
import { emitLogisticsEvent, disconnectAllRiderSockets } from "../socket/riderSocket.js";
import { sanitizeRider } from "./riderAuth.controller.js";
import {
  getAdminOrderPickupInspection,
  approveAdminInspectionException,
  deleteGarmentPhotoByAdmin,
} from "../services/garmentInspectionService.js";
import logger from "../utils/logger.js";

function parsePagination(query) {
  const page = Math.max(1, parseInt(query?.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query?.limit, 10) || 20));
  const skip = (page - 1) * limit;
  return { page, limit, skip };
}

function handleControllerError(res, err, fallbackMessage) {
  if (err?.statusCode) {
    return res.status(err.statusCode).json({
      success: false,
      code: err.code || "ADMIN_OPERATION_ERROR",
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
  }
  return res.status(500).json({
    success: false,
    message: err?.message || fallbackMessage,
  });
}

function getAdminActorId(req) {
  const id = req.admin?._id || req.user?.id || req.user?._id;
  return id && mongoose.isValidObjectId(id) ? id : null;
}

/**
 * POST /api/admin/riders
 */
export async function createRiderByAdmin(req, res) {
  try {
    const { name, email, phone, profileImage } = req.body || {};
    if (!name || !email || !phone) {
      return res.status(400).json({
        success: false,
        code: "REQUIRED_FIELDS_MISSING",
        message: "name, email, and phone are required.",
      });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const cleanPhone = String(phone).trim();

    const existingEmail = await Rider.findOne({ email: cleanEmail }).lean();
    if (existingEmail) {
      return res.status(409).json({
        success: false,
        code: "DUPLICATE_EMAIL",
        message: "A rider with this email already exists.",
      });
    }

    const existingPhone = await Rider.findOne({ phone: cleanPhone }).lean();
    if (existingPhone) {
      return res.status(409).json({
        success: false,
        code: "DUPLICATE_PHONE",
        message: "A rider with this mobile number already exists.",
      });
    }

    const adminActorId = getAdminActorId(req);
    const requireApproval =
      req.body?.requireApproval === true || req.body?.adminApproved === false;
    const rawInviteToken = generateOpaqueToken(32);
    const expiresHours = Math.max(
      1,
      Number(process.env.RIDER_INVITE_EXPIRY_HOURS || 48)
    );
    const invitationExpiresAt = new Date(
      Date.now() + expiresHours * 60 * 60 * 1000
    );

    const rider = new Rider({
      name: String(name).trim(),
      email: cleanEmail,
      phone: cleanPhone,
      profileImage: profileImage ? String(profileImage).trim() : "",
      isActive: true,
      mustChangePassword: true,
      accountStatus: "PENDING_VERIFICATION",
      emailVerified: false,
      adminApproved: !requireApproval,
      adminApprovedAt: requireApproval ? null : new Date(),
      adminApprovedBy: requireApproval ? null : adminActorId,
      createdBy: adminActorId,
      invitationTokenHash: hashOpaqueToken(rawInviteToken),
      invitationExpiresAt,
    });

    await rider.save();
    await ensureLinkedDeliveryPartner(rider);

    await logRiderActivity({
      riderId: rider._id,
      actorType: "ADMIN",
      actorId: adminActorId,
      action: "RIDER_CREATED",
      entityType: "RIDER",
      entityId: rider.riderId,
      message: `Rider ${rider.riderId} created by Admin (accountStatus=PENDING_VERIFICATION, adminApproved=${!requireApproval}).`,
      req,
    });

    const baseUrl = process.env.RIDER_APP_URL || "https://rider.zusko.in";
    const activationUrl = `${baseUrl.replace(/\/+$/, "")}/activate-account?riderId=${encodeURIComponent(rider.riderId)}`;

    let otpMeta;
    try {
      otpMeta = await issueRiderOtpChallenge({
        rider,
        purpose: OTP_PURPOSE.ACTIVATION,
        bypassCooldown: true,
        activationUrl,
        actorType: "ADMIN",
        actorId: adminActorId,
        req,
      });
    } catch (mailErr) {
      return res.status(mailErr?.statusCode || 502).json({
        success: false,
        code: mailErr?.code || "EMAIL_DELIVERY_FAILED",
        message: `Rider ${rider.riderId} was created, but activation OTP email delivery failed: ${mailErr.message}. Retry via resend-invitation without recreating the rider.`,
        emailError: mailErr.message,
        otpSent: false,
        inviteEmailSent: false,
        canRetryInvitation: true,
        retryEndpoint: `/api/admin/riders/${rider.riderId}/resend-invitation`,
        rider: sanitizeRider(rider),
      });
    }

    return res.status(201).json({
      success: true,
      message: "Rider created and 6-digit activation OTP sent to registered email.",
      inviteEmailSent: otpMeta.otpSent,
      otpSent: otpMeta.otpSent,
      challengeId: otpMeta.challengeId,
      otpExpiresAt: otpMeta.expiresAt,
      maskedEmail: otpMeta.maskedEmail,
      resendAllowedAt: otpMeta.resendAllowedAt,
      invitationExpiresAt,
      rider: sanitizeRider(rider),
    });
  } catch (err) {
    logger.error("createRiderByAdmin error:", { message: err.message });
    return handleControllerError(res, err, "Failed to create rider.");
  }
}

/**
 * POST /api/admin/riders/:riderId/resend-invite
 */
export async function resendRiderInviteByAdmin(req, res) {
  try {
    const rider = await resolveRiderByIdentifier(req.params.riderId);
    if (!rider) {
      return res.status(404).json({
        success: false,
        code: "RIDER_NOT_FOUND",
        message: "Rider not found.",
      });
    }

    if (!["PENDING_VERIFICATION", "PENDING_ACTIVATION"].includes(rider.accountStatus)) {
      return res.status(409).json({
        success: false,
        code: "RIDER_ALREADY_ACTIVATED",
        message: `Rider account is ${rider.accountStatus}. Use reset-password instead.`,
      });
    }

    const baseUrl = process.env.RIDER_APP_URL || "https://rider.zusko.in";
    const activationUrl = `${baseUrl.replace(/\/+$/, "")}/activate-account?riderId=${encodeURIComponent(rider.riderId)}`;

    const otpMeta = await issueRiderOtpChallenge({
      rider,
      purpose: OTP_PURPOSE.ACTIVATION,
      isResend: true,
      activationUrl,
      actorType: "ADMIN",
      actorId: getAdminActorId(req),
      req,
    });

    return res.status(200).json({
      success: true,
      inviteEmailSent: otpMeta.otpSent,
      otpSent: otpMeta.otpSent,
      challengeId: otpMeta.challengeId,
      otpExpiresAt: otpMeta.expiresAt,
      maskedEmail: otpMeta.maskedEmail,
      resendEligible: otpMeta.resendEligible,
      resendAllowedAt: otpMeta.resendAllowedAt,
      message: "Activation OTP resent to registered email.",
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to resend rider invitation.");
  }
}

/**
 * POST /api/admin/riders/:riderId/change-email
 */
export async function requestRiderEmailChangeByAdmin(req, res) {
  try {
    const rider = await resolveRiderByIdentifier(req.params.riderId);
    if (!rider) {
      return res.status(404).json({
        success: false,
        code: "RIDER_NOT_FOUND",
        message: "Rider not found.",
      });
    }

    const newEmail = String(req.body?.newEmail || req.body?.email || "")
      .trim()
      .toLowerCase();
    if (!newEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_EMAIL",
        message: "A valid newEmail address is required.",
      });
    }

    if (newEmail === rider.email) {
      return res.status(400).json({
        success: false,
        code: "SAME_EMAIL",
        message: "New email must differ from the current registered email.",
      });
    }

    const conflict = await Rider.findOne({
      email: newEmail,
      _id: { $ne: rider._id },
    }).lean();
    if (conflict) {
      return res.status(409).json({
        success: false,
        code: "DUPLICATE_EMAIL",
        message: "Email is already registered to another rider.",
      });
    }

    const adminId = getAdminActorId(req);
    rider.pendingEmailChange = {
      newEmail,
      requestedBy: adminId,
      requestedAt: new Date(),
    };
    await rider.save();

    const otpMeta = await issueRiderOtpChallenge({
      rider,
      purpose: OTP_PURPOSE.EMAIL_CHANGE,
      overrideTargetEmail: newEmail,
      actorType: "ADMIN",
      actorId: adminId,
      req,
    });

    await logRiderActivity({
      riderId: rider._id,
      actorType: "ADMIN",
      actorId: adminId,
      action: "EMAIL_CHANGE_REQUESTED",
      entityType: "RIDER",
      entityId: rider.riderId,
      message: `Admin requested official email change to ${otpMeta.maskedEmail}.`,
      req,
    });

    return res.status(200).json({
      success: true,
      message: `Verification OTP sent to ${otpMeta.maskedEmail}.`,
      ...otpMeta,
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to initiate rider email change.");
  }
}

/**
 * POST /api/admin/riders/:riderId/verify-email-change
 */
export async function verifyRiderEmailChangeByAdmin(req, res) {
  try {
    const rider = await resolveRiderByIdentifier(req.params.riderId);
    if (!rider) {
      return res.status(404).json({
        success: false,
        code: "RIDER_NOT_FOUND",
        message: "Rider not found.",
      });
    }

    const otp = String(req.body?.otp || "").trim();
    const challengeId = req.body?.challengeId ? String(req.body.challengeId).trim() : null;
    if (!otp) {
      return res.status(400).json({
        success: false,
        code: "OTP_REQUIRED",
        message: "6-digit verification OTP is required.",
      });
    }

    const consumed = await verifyAndConsumeRiderOtp({
      rider,
      purpose: OTP_PURPOSE.EMAIL_CHANGE,
      otp,
      challengeId,
      issueContinuationToken: false,
      req,
    });

    const targetNewEmail = String(
      consumed.challenge?.pendingEmail || rider.pendingEmailChange?.newEmail || ""
    )
      .trim()
      .toLowerCase();

    if (!targetNewEmail) {
      return res.status(400).json({
        success: false,
        code: "PENDING_EMAIL_MISSING",
        message: "Pending email address missing or expired.",
      });
    }

    const conflict = await Rider.findOne({
      email: targetNewEmail,
      _id: { $ne: rider._id },
    }).lean();
    if (conflict) {
      return res.status(409).json({
        success: false,
        code: "DUPLICATE_EMAIL",
        message: "Target email was already claimed by another rider.",
      });
    }

    const previousEmail = rider.email;
    rider.email = targetNewEmail;
    rider.emailVerified = true;
    rider.emailVerifiedAt = new Date();
    rider.pendingEmailChange = { newEmail: null, requestedBy: null, requestedAt: null };
    rider.tokenVersion = Number(rider.tokenVersion || 0) + 1;
    // IMPORTANT: Keep existing accountStatus intact (never override SUSPENDED/DEACTIVATED!)
    await rider.save();

    await Promise.all([
      RiderSession.updateMany(
        { riderId: rider._id, isRevoked: false },
        {
          $set: {
            isRevoked: true,
            revokedAt: new Date(),
            revokedReason: "ADMIN_EMAIL_CHANGED",
          },
        }
      ),
      RiderOtpChallenge.updateMany(
        { riderId: rider._id, purpose: OTP_PURPOSE.LOGIN, status: "PENDING" },
        { $set: { status: "INVALIDATED", consumedAt: new Date() } }
      ),
      disconnectAllRiderSockets(rider._id, "ADMIN_EMAIL_CHANGED").catch(() => 0),
    ]);

    await logRiderActivity({
      riderId: rider._id,
      actorType: "ADMIN",
      actorId: getAdminActorId(req),
      action: "EMAIL_CHANGED",
      entityType: "RIDER",
      entityId: rider.riderId,
      message: `Admin verified email change for ${rider.riderId} from ${previousEmail} to ${targetNewEmail}. Sessions revoked.`,
      req,
    });

    return res.status(200).json({
      success: true,
      message: "Registered email verified and updated cleanly.",
      rider: sanitizeRider(rider),
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to verify rider email change.");
  }
}

/**
 * GET /api/admin/riders
 */
export async function listRidersByAdmin(req, res) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = {};

    if (req.query?.accountStatus) {
      filter.accountStatus = String(req.query.accountStatus).toUpperCase();
    }
    if (req.query?.availabilityStatus) {
      filter.availabilityStatus = String(req.query.availabilityStatus).toUpperCase();
    }
    if (req.query?.isActive === "true" || req.query?.isActive === "false") {
      filter.isActive = req.query.isActive === "true";
    }
    if (req.query?.search) {
      const q = String(req.query.search).trim();
      filter.$or = [
        { name: { $regex: q, $options: "i" } },
        { email: { $regex: q, $options: "i" } },
        { phone: { $regex: q, $options: "i" } },
        { riderId: { $regex: q, $options: "i" } },
      ];
    }

    const [riders, total] = await Promise.all([
      Rider.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Rider.countDocuments(filter),
    ]);

    const riderIds = riders.map((r) => r._id);
    const activeTaskAgg = await RiderOrderTask.aggregate([
      {
        $match: {
          riderId: { $in: riderIds },
          taskStatus: { $in: ["ASSIGNED", "ACCEPTED", "STARTED", "ARRIVED"] },
        },
      },
      { $group: { _id: "$riderId", count: { $sum: 1 } } },
    ]);

    const activeCountMap = new Map(
      activeTaskAgg.map((row) => [String(row._id), row.count])
    );

    const formatted = riders.map((r) => ({
      ...sanitizeRider(r),
      activeTaskCount: activeCountMap.get(String(r._id)) || 0,
    }));

    return res.status(200).json({
      success: true,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      riders: formatted,
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to list riders.");
  }
}

/**
 * GET /api/admin/riders/:riderId
 */
export async function getRiderDetailsByAdmin(req, res) {
  try {
    const rider = await resolveRiderByIdentifier(req.params.riderId);
    if (!rider) {
      return res.status(404).json({
        success: false,
        code: "RIDER_NOT_FOUND",
        message: "Rider not found.",
      });
    }

    const [activeSessions, recentAssignments, taskSummary] = await Promise.all([
      RiderSession.countDocuments({
        riderId: rider._id,
        isRevoked: false,
        expiresAt: { $gt: new Date() },
      }),
      RiderSlotAssignment.find({ riderId: rider._id })
        .sort({ date: -1, createdAt: -1 })
        .limit(10)
        .lean(),
      RiderOrderTask.aggregate([
        { $match: { riderId: rider._id } },
        { $group: { _id: "$taskStatus", count: { $sum: 1 } } },
      ]),
    ]);

    return res.status(200).json({
      success: true,
      rider: sanitizeRider(rider),
      activeSessions,
      recentAssignments,
      taskSummary,
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to fetch rider details.");
  }
}

/**
 * PATCH /api/admin/riders/:riderId
 */
export async function updateRiderProfileByAdmin(req, res) {
  try {
    const rider = await resolveRiderByIdentifier(req.params.riderId);
    if (!rider) {
      return res.status(404).json({
        success: false,
        code: "RIDER_NOT_FOUND",
        message: "Rider not found.",
      });
    }

    const { name, email, phone, profileImage } = req.body || {};

    if (email && String(email).trim().toLowerCase() !== rider.email) {
      const cleanEmail = String(email).trim().toLowerCase();
      const conflict = await Rider.findOne({
        email: cleanEmail,
        _id: { $ne: rider._id },
      }).lean();
      if (conflict) {
        return res.status(409).json({
          success: false,
          code: "DUPLICATE_EMAIL",
          message: "Email is already registered to another rider.",
        });
      }
      rider.email = cleanEmail;
    }

    if (phone && String(phone).trim() !== rider.phone) {
      const cleanPhone = String(phone).trim();
      const conflict = await Rider.findOne({
        phone: cleanPhone,
        _id: { $ne: rider._id },
      }).lean();
      if (conflict) {
        return res.status(409).json({
          success: false,
          code: "DUPLICATE_PHONE",
          message: "Phone number is already registered to another rider.",
        });
      }
      rider.phone = cleanPhone;
    }

    if (name !== undefined && String(name).trim()) {
      rider.name = String(name).trim();
    }
    if (profileImage !== undefined) {
      rider.profileImage = String(profileImage || "").trim();
    }

    await rider.save();
    const linkedPartner = await ensureLinkedDeliveryPartner(rider);

    // Keep open Order customer-visible partner snapshot updated transparently
    if (linkedPartner) {
      await Promise.all([
        Order.updateMany(
          {
            "pickupPartner.partnerId": linkedPartner._id,
            status: { $nin: ["completed", "cancelled"] },
          },
          {
            $set: {
              "pickupPartner.fullName": rider.name,
              "pickupPartner.mobileNumber": rider.phone,
              "pickupPartner.avatar": rider.profileImage || "",
            },
          }
        ),
        Order.updateMany(
          {
            "deliveryPartner.partnerId": linkedPartner._id,
            status: { $nin: ["completed", "cancelled"] },
          },
          {
            $set: {
              "deliveryPartner.fullName": rider.name,
              "deliveryPartner.mobileNumber": rider.phone,
              "deliveryPartner.avatar": rider.profileImage || "",
            },
          }
        ),
      ]);
      await delCachePattern("tracking:*");
    }

    await logRiderActivity({
      riderId: rider._id,
      actorType: "ADMIN",
      actorId: getAdminActorId(req),
      action: "PROFILE_UPDATED",
      entityType: "RIDER",
      entityId: rider.riderId,
      message: `Admin updated rider ${rider.riderId} profile.`,
      req,
    });

    return res.status(200).json({
      success: true,
      rider: sanitizeRider(rider),
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to update rider profile.");
  }
}

/**
 * POST /api/admin/riders/:riderId/approve
 * Grants Admin approval. Transitions PENDING_APPROVAL -> ACTIVE when emailVerified and password exist.
 */
export async function approveRiderByAdmin(req, res) {
  try {
    const rider = await resolveRiderByIdentifier(req.params.riderId);
    if (!rider) {
      return res.status(404).json({
        success: false,
        code: "RIDER_NOT_FOUND",
        message: "Rider not found.",
      });
    }

    const riderWithSecret = await Rider.findById(rider._id).select("+passwordHash");
    const hasPassword = Boolean(riderWithSecret?.passwordHash);
    const adminActorId = getAdminActorId(req);

    rider.adminApproved = true;
    rider.adminApprovedAt = new Date();
    rider.adminApprovedBy = adminActorId;

    if (
      rider.emailVerified &&
      hasPassword &&
      !["SUSPENDED", "DEACTIVATED"].includes(rider.accountStatus)
    ) {
      rider.accountStatus = "ACTIVE";
      rider.isActive = true;
    }

    await rider.save();
    await ensureLinkedDeliveryPartner(rider);

    await logRiderActivity({
      riderId: rider._id,
      actorType: "ADMIN",
      actorId: adminActorId,
      action: "ACCOUNT_APPROVED",
      entityType: "RIDER",
      entityId: rider.riderId,
      message: `Admin approved rider ${rider.riderId} (accountStatus=${rider.accountStatus}).`,
      req,
    });

    return res.status(200).json({
      success: true,
      message:
        rider.accountStatus === "ACTIVE"
          ? `Rider ${rider.riderId} approved and is now ACTIVE.`
          : `Admin approval recorded for ${rider.riderId}. Rider must complete email OTP verification & password setup before login.`,
      rider: sanitizeRider(rider),
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to approve rider.");
  }
}

/**
 * PATCH /api/admin/riders/:riderId/status
 */
export async function updateRiderStatusByAdmin(req, res) {
  try {
    const rider = await resolveRiderByIdentifier(req.params.riderId);
    if (!rider) {
      return res.status(404).json({
        success: false,
        code: "RIDER_NOT_FOUND",
        message: "Rider not found.",
      });
    }

    const nextStatus = req.body?.accountStatus
      ? String(req.body.accountStatus).toUpperCase()
      : rider.accountStatus;

    if (!["ACTIVE", "PENDING_APPROVAL", "SUSPENDED", "DEACTIVATED"].includes(nextStatus)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_ACCOUNT_STATUS",
        message: "accountStatus must be ACTIVE, PENDING_APPROVAL, SUSPENDED, or DEACTIVATED.",
      });
    }

    if (nextStatus === "ACTIVE") {
      const checkPass = await Rider.findById(rider._id).select("+passwordHash");
      if (!rider.emailVerified || !checkPass?.passwordHash) {
        return res.status(409).json({
          success: false,
          code: "RIDER_ONBOARDING_INCOMPLETE",
          message:
            "Rider must complete registered email OTP verification and password setup before becoming ACTIVE.",
        });
      }
      rider.adminApproved = true;
      rider.adminApprovedAt = rider.adminApprovedAt || new Date();
      rider.adminApprovedBy = rider.adminApprovedBy || getAdminActorId(req);
    }

    const previousStatus = rider.accountStatus;
    rider.accountStatus = nextStatus;
    rider.isActive = nextStatus === "ACTIVE";

    if (nextStatus !== "ACTIVE") {
      rider.availabilityStatus = "OFF_SHIFT";
      rider.currentShift = {
        ...(rider.currentShift || {}),
        isActive: false,
        endedAt: new Date(),
      };
      rider.tokenVersion = Number(rider.tokenVersion || 0) + 1;
    }

    await rider.save();
    await ensureLinkedDeliveryPartner(rider);

    // Immediate termination of all active refresh sessions, pending OTPs & live sockets when suspended/deactivated
    if (nextStatus !== "ACTIVE") {
      await Promise.all([
        RiderSession.updateMany(
          { riderId: rider._id, isRevoked: false },
          {
            $set: {
              isRevoked: true,
              revokedAt: new Date(),
              revokedReason: `ADMIN_${nextStatus}`,
            },
          }
        ),
        RiderOtpChallenge.updateMany(
          { riderId: rider._id, status: "PENDING" },
          { $set: { status: "INVALIDATED", consumedAt: new Date() } }
        ),
        disconnectAllRiderSockets(rider._id, `ADMIN_${nextStatus}`).catch(() => 0),
      ]);
    }

    await logRiderActivity({
      riderId: rider._id,
      actorType: "ADMIN",
      actorId: getAdminActorId(req),
      action: "STATUS_CHANGED",
      entityType: "RIDER",
      entityId: rider.riderId,
      message: `Admin changed status of ${rider.riderId} from ${previousStatus} to ${nextStatus}. Reason: ${req.body?.reason || "N/A"}`,
      metadata: {
        previousStatus,
        nextStatus,
        reason: req.body?.reason || "",
      },
      req,
    });

    emitLogisticsEvent({
      riderObjectId: rider._id,
      adminEvent: "rider:status-changed",
      riderEvent: nextStatus !== "ACTIVE" ? "account:restricted" : null,
      payload: {
        riderId: rider.riderId,
        riderObjectId: String(rider._id),
        accountStatus: nextStatus,
        isActive: rider.isActive,
      },
    });

    return res.status(200).json({
      success: true,
      message: `Rider ${rider.riderId} status updated to ${nextStatus}.`,
      rider: sanitizeRider(rider),
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to update rider status.");
  }
}

/**
 * POST /api/admin/riders/:riderId/reset-password
 */
export async function resetRiderPasswordByAdmin(req, res) {
  try {
    const rider = await resolveRiderByIdentifier(req.params.riderId);
    if (!rider) {
      return res.status(404).json({
        success: false,
        code: "RIDER_NOT_FOUND",
        message: "Rider not found.",
      });
    }

    const rawResetToken = generateOpaqueToken(32);
    const expiresMinutes = Math.max(
      15,
      Number(process.env.RIDER_ADMIN_RESET_EXPIRY_MINUTES || 60)
    );
    rider.passwordResetTokenHash = hashOpaqueToken(rawResetToken);
    rider.passwordResetExpiresAt = new Date(
      Date.now() + expiresMinutes * 60 * 1000
    );
    rider.mustChangePassword = true;
    rider.tokenVersion = Number(rider.tokenVersion || 0) + 1;
    await rider.save();

    await Promise.all([
      RiderSession.updateMany(
        { riderId: rider._id, isRevoked: false },
        {
          $set: {
            isRevoked: true,
            revokedAt: new Date(),
            revokedReason: "ADMIN_FORCE_PASSWORD_RESET",
          },
        }
      ),
      RiderOtpChallenge.updateMany(
        { riderId: rider._id, status: "PENDING" },
        { $set: { status: "INVALIDATED", consumedAt: new Date() } }
      ),
      disconnectAllRiderSockets(rider._id, "ADMIN_FORCE_PASSWORD_RESET").catch(() => 0),
    ]);

    const baseUrl = process.env.RIDER_APP_URL || "https://rider.zusko.in";
    const resetUrl = `${baseUrl.replace(/\/+$/, "")}/reset-password?token=${rawResetToken}`;

    let emailSent = false;
    try {
      await sendEmail({
        to: rider.email,
        from: getRiderMailFrom(),
        subject: `Zusko Rider Password Reset Required (${rider.riderId})`,
        html: generateRiderPasswordResetEmail({
          name: rider.name,
          riderId: rider.riderId,
          resetUrl,
          expiresMinutes,
        }),
      });
      emailSent = true;
    } catch (mailErr) {
      logger.warn("Admin rider password reset email failed:", {
        riderId: rider.riderId,
        error: mailErr.message,
      });
    }

    await logRiderActivity({
      riderId: rider._id,
      actorType: "ADMIN",
      actorId: getAdminActorId(req),
      action: "PASSWORD_RESET_REQUESTED",
      entityType: "RIDER",
      entityId: rider.riderId,
      message: `Admin triggered forced password reset and revoked sessions for ${rider.riderId}. Email sent=${emailSent}.`,
      req,
    });

    return res.status(200).json({
      success: true,
      emailSent,
      message: emailSent
        ? "Password reset link emailed and all rider sessions revoked."
        : "Rider sessions revoked and reset token issued; email delivery unavailable.",
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to initiate rider password reset.");
  }
}

/**
 * POST /api/admin/riders/:riderId/revoke-sessions
 */
export async function revokeRiderSessionsByAdmin(req, res) {
  try {
    const rider = await resolveRiderByIdentifier(req.params.riderId);
    if (!rider) {
      return res.status(404).json({
        success: false,
        code: "RIDER_NOT_FOUND",
        message: "Rider not found.",
      });
    }

    const result = await RiderSession.updateMany(
      { riderId: rider._id, isRevoked: false },
      {
        $set: {
          isRevoked: true,
          revokedAt: new Date(),
          revokedReason: req.body?.reason || "ADMIN_SESSION_REVOCATION",
        },
      }
    );

    await Rider.updateOne({ _id: rider._id }, { $inc: { tokenVersion: 1 } });
    await disconnectAllRiderSockets(
      rider._id,
      req.body?.reason || "ADMIN_SESSION_REVOCATION"
    ).catch(() => 0);

    await logRiderActivity({
      riderId: rider._id,
      actorType: "ADMIN",
      actorId: getAdminActorId(req),
      action: "SESSION_REVOKED",
      entityType: "SESSION",
      entityId: rider.riderId,
      message: `Admin revoked ${result.modifiedCount || 0} active session(s) for ${rider.riderId}.`,
      req,
    });

    return res.status(200).json({
      success: true,
      revokedSessionsCount: result.modifiedCount || 0,
      message: "All rider sessions revoked.",
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to revoke sessions.");
  }
}

/**
 * POST /api/admin/rider-assignments/preview
 */
export async function previewRiderSlotAssignment(req, res) {
  try {
    const { riderId, date, slotId, operationType, strictDeliverySlot } = req.body || {};
    const preview = await previewSlotAllocation({
      riderId,
      date,
      slotId,
      operationType: operationType || "PICKUP",
      strictDeliverySlot: Boolean(strictDeliverySlot),
    });

    return res.status(200).json({
      success: true,
      preview,
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to preview slot allocation.");
  }
}

/**
 * POST /api/admin/rider-assignments
 */
export async function createRiderSlotAssignment(req, res) {
  try {
    const {
      riderId,
      date,
      slotId,
      operationType,
      notes,
      idempotencyKey,
      strictDeliverySlot,
      selectedOrderIds,
    } = req.body || {};

    const resolvedIdemKey =
      req.headers?.["idempotency-key"] || idempotencyKey || null;

    const result = await executeSlotAllocation({
      riderId,
      date,
      slotId,
      operationType: operationType || "PICKUP",
      assignedBy: getAdminActorId(req),
      notes,
      idempotencyKey: resolvedIdemKey,
      strictDeliverySlot: Boolean(strictDeliverySlot),
      selectedOrderIds,
      req,
    });

    return res.status(result.idempotentReplay ? 200 : 201).json({
      success: true,
      idempotentReplay: result.idempotentReplay,
      assignment: result.assignment,
      assignedTasksCount: result.tasks.length,
      tasks: result.tasks,
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to assign slot to rider.");
  }
}

/**
 * GET /api/admin/rider-assignments
 */
export async function listRiderSlotAssignments(req, res) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = {};

    if (req.query?.date) filter.date = toISTDateString(req.query.date);
    if (req.query?.slotId) {
      const canonical = resolveCanonicalSlot(req.query.slotId);
      filter.slotId = canonical ? canonical.slotId : String(req.query.slotId).trim();
    }
    if (req.query?.operationType) {
      filter.operationType = String(req.query.operationType).toUpperCase();
    }
    if (req.query?.status) {
      filter.status = String(req.query.status).toUpperCase();
    }
    if (req.query?.riderId) {
      const r = await resolveRiderByIdentifier(req.query.riderId);
      if (!r) {
        return res.status(200).json({
          success: true,
          pagination: { page, limit, total: 0, pages: 0 },
          assignments: [],
        });
      }
      filter.riderId = r._id;
    }

    const [assignments, total] = await Promise.all([
      RiderSlotAssignment.find(filter)
        .populate("riderId", "riderId name phone profileImage availabilityStatus accountStatus")
        .sort({ date: -1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      RiderSlotAssignment.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      assignments,
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to list slot assignments.");
  }
}

/**
 * GET /api/admin/rider-assignments/:assignmentId
 */
export async function getRiderSlotAssignmentDetails(req, res) {
  try {
    const assignment = await resolveAssignmentByIdentifier(req.params.assignmentId);
    if (!assignment) {
      return res.status(404).json({
        success: false,
        code: "ASSIGNMENT_NOT_FOUND",
        message: "Slot assignment not found.",
      });
    }

    const [rider, tasks] = await Promise.all([
      Rider.findById(assignment.riderId)
        .select("riderId name email phone profileImage availabilityStatus accountStatus")
        .lean(),
      RiderOrderTask.find({ assignmentId: assignment._id })
        .populate("orderId", "orderId status customerName customerPhone total payment address pickup delivery")
        .sort({ createdAt: 1 })
        .lean(),
    ]);

    return res.status(200).json({
      success: true,
      assignment,
      rider,
      tasks,
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to load slot assignment details.");
  }
}

/**
 * POST /api/admin/rider-assignments/:assignmentId/reassign
 */
export async function reassignRiderSlotAssignmentHandler(req, res) {
  try {
    const { newRiderId, reason, taskIds } = req.body || {};
    if (!newRiderId) {
      return res.status(400).json({
        success: false,
        code: "NEW_RIDER_REQUIRED",
        message: "newRiderId is required for reassignment.",
      });
    }

    const result = await reassignSlotAssignment({
      assignmentId: req.params.assignmentId,
      newRiderId,
      reason: reason || "Admin reassignment",
      taskIds,
      reassignedBy: getAdminActorId(req),
      req,
    });

    return res.status(200).json({
      success: true,
      message: `Reassigned ${result.reassignedTaskCount} task(s) successfully.`,
      ...result,
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to reassign slot assignment.");
  }
}

/**
 * POST /api/admin/rider-assignments/:assignmentId/cancel
 */
export async function cancelRiderSlotAssignmentHandler(req, res) {
  try {
    const result = await cancelSlotAssignment({
      assignmentId: req.params.assignmentId,
      reason: req.body?.reason || "Cancelled by Admin",
      cancelledBy: getAdminActorId(req),
      req,
    });

    return res.status(200).json({
      success: true,
      message: result.alreadyCancelled
        ? "Assignment was already cancelled."
        : "Assignment cancelled successfully.",
      assignment: result.assignment,
      cancelledTasksCount: result.cancelledTasks?.length || 0,
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to cancel slot assignment.");
  }
}

/**
 * PATCH /api/admin/orders/:orderId/delivery-slot
 * Allows Admin to schedule explicit delivery date & slot on an Order.
 */
export async function setOrderDeliverySlotByAdmin(req, res) {
  try {
    const rawId = String(req.params.orderId || "").trim();
    const order = mongoose.isValidObjectId(rawId)
      ? await Order.findById(rawId)
      : await Order.findOne({ orderId: rawId });

    if (!order) {
      return res.status(404).json({
        success: false,
        code: "ORDER_NOT_FOUND",
        message: "Order not found.",
      });
    }

    const { date, slotId, time } = req.body || {};
    const canonical = slotId || time ? resolveCanonicalSlot(slotId || time) : null;
    const normalizedDate = date ? toISTDateString(date) : order.delivery?.date || "";

    order.delivery = {
      date: normalizedDate,
      slotId: canonical ? canonical.slotId : order.delivery?.slotId || "",
      time: time || (canonical ? canonical.label : order.delivery?.time || ""),
    };
    await order.save();
    await delCache(`tracking:${String(order._id)}`);

    return res.status(200).json({
      success: true,
      orderId: order.orderId,
      delivery: order.delivery,
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to update order delivery slot.");
  }
}

/**
 * GET /api/admin/rider-tasks
 */
export async function listRiderTasksByAdmin(req, res) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = {};

    if (req.query?.date) filter.scheduledDate = toISTDateString(req.query.date);
    if (req.query?.slotId) {
      const c = resolveCanonicalSlot(req.query.slotId);
      filter.slotId = c ? c.slotId : String(req.query.slotId).trim();
    }
    if (req.query?.operationType) {
      filter.operationType = String(req.query.operationType).toUpperCase();
    }
    if (req.query?.status) {
      filter.taskStatus = String(req.query.status).toUpperCase();
    }
    if (req.query?.orderId) {
      const raw = String(req.query.orderId).trim();
      if (mongoose.isValidObjectId(raw)) filter.orderId = raw;
      else filter.orderNumber = raw;
    }
    if (req.query?.riderId) {
      const r = await resolveRiderByIdentifier(req.query.riderId);
      if (!r) {
        return res.status(200).json({
          success: true,
          pagination: { page, limit, total: 0, pages: 0 },
          tasks: [],
        });
      }
      filter.riderId = r._id;
    }

    const [tasks, total] = await Promise.all([
      RiderOrderTask.find(filter)
        .populate("riderId", "riderId name phone profileImage")
        .populate("orderId", "orderId status customerName customerPhone total payment address")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      RiderOrderTask.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      tasks,
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to list rider tasks.");
  }
}

/**
 * GET /api/admin/rider-collections
 */
export async function listRiderCollectionsByAdmin(req, res) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = {};

    if (req.query?.paymentMethod) {
      const pm = String(req.query.paymentMethod).toUpperCase();
      if (pm === "RAZORPAY_QR" || pm === "UPI_QR") {
        filter.paymentMethod = { $in: ["UPI_QR", "RAZORPAY_QR"] };
      } else {
        filter.paymentMethod = pm;
      }
    }
    if (req.query?.collectionStatus) {
      const cs = String(req.query.collectionStatus).toUpperCase();
      if (cs === "PENDING") {
        filter.collectionStatus = { $in: ["QR_CREATED", "PENDING"] };
      } else {
        filter.collectionStatus = cs;
      }
    }
    if (req.query?.verificationStatus) {
      filter.verificationStatus = String(req.query.verificationStatus).toUpperCase();
    }
    if (req.query?.reconciliationStatus) {
      filter.reconciliationStatus = String(req.query.reconciliationStatus).toUpperCase();
    }
    if (req.query?.paymentPurpose) {
      filter.paymentPurpose = String(req.query.paymentPurpose).toUpperCase();
    }
    if (req.query?.orderId) {
      const rawOrder = String(req.query.orderId).trim();
      if (mongoose.isValidObjectId(rawOrder)) {
        filter.orderId = rawOrder;
      } else {
        filter.orderNumber = rawOrder;
      }
    }
    if (req.query?.riderId) {
      const r = await resolveRiderByIdentifier(req.query.riderId);
      if (!r) {
        return res.status(200).json({
          success: true,
          pagination: { page, limit, total: 0, pages: 0 },
          summary: {
            totalCollectedAmount: 0,
            razorpayQrAmount: 0,
            razorpayQrCount: 0,
            cashCollectedAmount: 0,
            cashCollectedCount: 0,
            cashPendingReconciliationCount: 0,
            cashPendingReconciliationAmount: 0,
            refundRequiredCount: 0,
            pendingQrCount: 0,
            failedCount: 0,
          },
          collections: [],
        });
      }
      filter.riderId = r._id;
    }

    if (req.query?.search) {
      const q = String(req.query.search).trim();
      if (q) {
        const regex = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        const matchedOrders = await Order.find({
          $or: [
            { orderId: regex },
            { customerName: regex },
            { customerPhone: regex },
          ],
        })
          .select("_id")
          .limit(50)
          .lean();
        const matchedOrderIds = matchedOrders.map((o) => o._id);

        filter.$or = [
          { orderNumber: regex },
          { collectionId: regex },
          { paymentReference: regex },
          { razorpayPaymentId: regex },
          { razorpayQrId: regex },
          ...(matchedOrderIds.length > 0 ? [{ orderId: { $in: matchedOrderIds } }] : []),
        ];
      }
    }

    const [rawCollections, total, summaryRows] = await Promise.all([
      RiderPaymentCollection.find(filter)
        .select("-gatewayPayload")
        .populate("riderId", "riderId name phone")
        .populate(
          "orderId",
          "orderId status customerName customerPhone total discount promotionalDiscount coupon originalTotal payment pickup createdAt"
        )
        .populate("taskId", "taskId operationType taskStatus completedAt arrivedAt")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      RiderPaymentCollection.countDocuments(filter),
      RiderPaymentCollection.aggregate([
        ...(filter.riderId ? [{ $match: { riderId: filter.riderId } }] : []),
        {
          $group: {
            _id: {
              method: "$paymentMethod",
              status: "$collectionStatus",
              recon: "$reconciliationStatus",
            },
            amount: {
              $sum: {
                $cond: [
                  { $eq: ["$collectionStatus", "COLLECTED"] },
                  "$amountCollected",
                  "$amountExpected",
                ],
              },
            },
            count: { $sum: 1 },
          },
        },
      ]),
    ]);

    const orderIdsNeedingPickupTime = rawCollections
      .filter(
        (c) =>
          c.orderId?._id &&
          !(c.taskId?.operationType === "PICKUP" && c.taskId?.completedAt)
      )
      .map((c) => c.orderId._id);

    const pickupTasks =
      orderIdsNeedingPickupTime.length > 0
        ? await RiderOrderTask.find({
            orderId: { $in: orderIdsNeedingPickupTime },
            operationType: "PICKUP",
            taskStatus: "COMPLETED",
          })
            .select("orderId completedAt")
            .lean()
        : [];
    const pickupTimeByOrder = new Map(
      pickupTasks.map((pt) => [String(pt.orderId), pt.completedAt])
    );

    const collections = rawCollections.map((c) => {
      const pickedUpAt =
        c.taskId?.operationType === "PICKUP" && c.taskId?.completedAt
          ? c.taskId.completedAt
          : pickupTimeByOrder.get(String(c.orderId?._id || c.orderId)) || null;
      return {
        ...c,
        pickedUpAt,
        isReadOnlyGatewayVerified:
          c.collectionStatus === "COLLECTED" &&
          c.verificationStatus === "WEBHOOK_VERIFIED",
      };
    });

    const summary = {
      totalCollectedAmount: 0,
      razorpayQrAmount: 0,
      razorpayQrCount: 0,
      cashCollectedAmount: 0,
      cashCollectedCount: 0,
      cashPendingReconciliationCount: 0,
      cashPendingReconciliationAmount: 0,
      refundRequiredCount: 0,
      pendingQrCount: 0,
      failedCount: 0,
    };

    for (const row of summaryRows) {
      const { method, status, recon } = row._id || {};
      if (status === "COLLECTED") {
        summary.totalCollectedAmount += Number(row.amount || 0);
        if (method === "UPI_QR" || method === "RAZORPAY_QR") {
          summary.razorpayQrAmount += Number(row.amount || 0);
          summary.razorpayQrCount += Number(row.count || 0);
        } else if (method === "CASH") {
          summary.cashCollectedAmount += Number(row.amount || 0);
          summary.cashCollectedCount += Number(row.count || 0);
          if (recon !== "RECONCILED") {
            summary.cashPendingReconciliationCount += Number(row.count || 0);
            summary.cashPendingReconciliationAmount += Number(row.amount || 0);
          }
        }
      } else if (status === "REFUND_REQUIRED") {
        summary.refundRequiredCount += Number(row.count || 0);
      } else if (status === "QR_CREATED" || status === "PENDING") {
        summary.pendingQrCount += Number(row.count || 0);
      } else if (status === "FAILED" || status === "EXPIRED") {
        summary.failedCount += Number(row.count || 0);
      }
    }

    return res.status(200).json({
      success: true,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      summary,
      collections,
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to list payment collections.");
  }
}

/**
 * POST /api/admin/rider-collections/:collectionId/reconcile
 * Cash-only operational reconciliation. Verified Razorpay gateway payments are read-only.
 */
export async function reconcileCashCollectionByAdmin(req, res) {
  try {
    const rawId = String(req.params.collectionId || "").trim();
    const existing = mongoose.isValidObjectId(rawId)
      ? await RiderPaymentCollection.findById(rawId)
      : await RiderPaymentCollection.findOne({ collectionId: rawId });

    if (!existing) {
      return res.status(404).json({
        success: false,
        code: "COLLECTION_NOT_FOUND",
        message: "Payment collection record not found.",
      });
    }

    if (existing.paymentMethod !== "CASH") {
      return res.status(409).json({
        success: false,
        code: "READ_ONLY_GATEWAY_RECORD",
        message:
          "Razorpay UPI QR gateway records are automatically settled and read-only. Only Cash collections require manual reconciliation.",
      });
    }

    if (existing.collectionStatus !== "COLLECTED") {
      return res.status(409).json({
        success: false,
        code: "COLLECTION_NOT_COLLECTED",
        message: "Only collected Cash payments can be reconciled.",
      });
    }

    if (existing.reconciliationStatus === "RECONCILED") {
      return res.status(409).json({
        success: false,
        code: "ALREADY_RECONCILED",
        message: "This cash collection has already been reconciled.",
      });
    }

    const adminId = req.user?._id || req.admin?._id || null;
    const notes = String(req.body?.notes || "").trim();
    const now = new Date();

    const updated = await RiderPaymentCollection.findOneAndUpdate(
      {
        _id: existing._id,
        paymentMethod: "CASH",
        collectionStatus: "COLLECTED",
        reconciliationStatus: { $ne: "RECONCILED" },
      },
      {
        $set: {
          reconciliationStatus: "RECONCILED",
          reconciledAt: now,
          reconciledBy: adminId && mongoose.isValidObjectId(adminId) ? adminId : null,
          reconciliationNotes: notes,
        },
      },
      { returnDocument: "after" }
    )
      .select("-gatewayPayload")
      .populate("riderId", "riderId name phone")
      .populate("orderId", "orderId status customerName customerPhone total payment");

    if (!updated) {
      return res.status(409).json({
        success: false,
        code: "RECONCILIATION_CONFLICT",
        message: "Unable to reconcile cash collection concurrently.",
      });
    }

    await logRiderActivity({
      riderId: existing.riderId,
      actorType: "ADMIN",
      actorId: adminId,
      action: "CASH_RECONCILED",
      entityType: "PAYMENT_COLLECTION",
      entityId: existing.collectionId,
      orderId: existing.orderId,
      taskId: existing.taskId,
      message: `Admin reconciled cash collection ₹${existing.amountCollected} (${existing.collectionId}).`,
      metadata: {
        collectionId: existing.collectionId,
        amountCollected: existing.amountCollected,
        notes,
      },
      req,
    });

    emitLogisticsEvent({
      riderObjectId: existing.riderId,
      adminEvent: "payment:reconciled",
      payload: {
        collectionId: existing.collectionId,
        orderId: String(existing.orderId),
        orderNumber: existing.orderNumber,
        reconciliationStatus: "RECONCILED",
        reconciledAt: now.toISOString(),
      },
    });

    return res.status(200).json({
      success: true,
      message: "Cash collection reconciled successfully.",
      collection: updated,
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to reconcile cash collection.");
  }
}

/**
 * GET /api/admin/riders/:riderId/activity
 */
export async function getRiderActivityByAdmin(req, res) {
  try {
    const rider = await resolveRiderByIdentifier(req.params.riderId);
    if (!rider) {
      return res.status(404).json({
        success: false,
        code: "RIDER_NOT_FOUND",
        message: "Rider not found.",
      });
    }

    const { page, limit, skip } = parsePagination(req.query);
    const filter = { riderId: rider._id };
    if (req.query?.action) {
      filter.action = String(req.query.action).toUpperCase();
    }

    const [activity, total] = await Promise.all([
      RiderActivityLog.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      RiderActivityLog.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      rider: { riderId: rider.riderId, name: rider.name },
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      activity,
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to fetch rider activity.");
  }
}

/**
 * GET /api/admin/rider-analytics
 */
export async function getRiderAnalyticsByAdmin(req, res) {
  try {
    const dateFrom = req.query?.dateFrom ? toISTDateString(req.query.dateFrom) : null;
    const dateTo = req.query?.dateTo ? toISTDateString(req.query.dateTo) : null;

    const taskMatch = {};
    if (dateFrom || dateTo) {
      taskMatch.scheduledDate = {};
      if (dateFrom) taskMatch.scheduledDate.$gte = dateFrom;
      if (dateTo) taskMatch.scheduledDate.$lte = dateTo;
    }

    const [
      riderCounts,
      taskAgg,
      collectionAgg,
      leaderboard,
    ] = await Promise.all([
      Rider.aggregate([
        { $group: { _id: "$accountStatus", count: { $sum: 1 } } },
      ]),
      RiderOrderTask.aggregate([
        { $match: taskMatch },
        {
          $group: {
            _id: { op: "$operationType", status: "$taskStatus" },
            count: { $sum: 1 },
            avgCompletionMs: {
              $avg: {
                $cond: [
                  {
                    $and: [
                      { $ne: ["$completedAt", null] },
                      { $ne: ["$startedAt", null] },
                    ],
                  },
                  { $subtract: ["$completedAt", "$startedAt"] },
                  null,
                ],
              },
            },
          },
        },
      ]),
      RiderPaymentCollection.aggregate([
        { $match: { collectionStatus: "COLLECTED" } },
        {
          $group: {
            _id: "$paymentMethod",
            totalAmount: { $sum: "$amountCollected" },
            count: { $sum: 1 },
          },
        },
      ]),
      RiderOrderTask.aggregate([
        { $match: { ...taskMatch, taskStatus: "COMPLETED" } },
        {
          $group: {
            _id: "$riderId",
            completedTasks: { $sum: 1 },
            pickupsCompleted: {
              $sum: { $cond: [{ $eq: ["$operationType", "PICKUP"] }, 1, 0] },
            },
            deliveriesCompleted: {
              $sum: { $cond: [{ $eq: ["$operationType", "DELIVERY"] }, 1, 0] },
            },
          },
        },
        { $sort: { completedTasks: -1 } },
        { $limit: 10 },
        {
          $lookup: {
            from: "riders",
            localField: "_id",
            foreignField: "_id",
            as: "riderInfo",
          },
        },
        { $unwind: { path: "$riderInfo", preserveNullAndEmptyArrays: true } },
        {
          $project: {
            riderObjectId: "$_id",
            riderId: "$riderInfo.riderId",
            name: "$riderInfo.name",
            completedTasks: 1,
            pickupsCompleted: 1,
            deliveriesCompleted: 1,
          },
        },
      ]),
    ]);

    return res.status(200).json({
      success: true,
      filters: { dateFrom, dateTo },
      fleetByStatus: riderCounts,
      taskPerformance: taskAgg,
      paymentCollections: collectionAgg,
      topRiders: leaderboard,
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to compute rider analytics.");
  }
}

/**
 * GET /api/admin/orders/:orderId/pickup-inspection
 */
export async function getOrderPickupInspectionByAdmin(req, res) {
  try {
    const data = await getAdminOrderPickupInspection({
      orderIdentifier: req.params.orderId,
      category: req.query?.category || "",
      status: req.query?.status || "",
    });
    return res.status(200).json({
      success: true,
      ...data,
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to load pickup inspection gallery.");
  }
}

/**
 * POST /api/admin/orders/:orderId/pickup-inspection/exception
 */
export async function approvePickupInspectionExceptionByAdmin(req, res) {
  try {
    const adminActor = req.admin || req.user || {};
    const data = await approveAdminInspectionException({
      orderIdentifier: req.params.orderId,
      adminActor,
      reason: req.body?.reason,
      affectedGarmentIds: req.body?.affectedGarmentIds,
      req,
    });
    return res.status(200).json({
      success: true,
      message: "Pickup inspection exception approved and audit logged.",
      ...data,
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to approve pickup inspection exception.");
  }
}

/**
 * DELETE /api/admin/orders/:orderId/garments/:garmentInstanceId/photos/:photoId
 */
export async function deleteOrderGarmentPhotoByAdmin(req, res) {
  try {
    const adminActor = req.admin || req.user || {};
    const data = await deleteGarmentPhotoByAdmin({
      orderIdentifier: req.params.orderId,
      garmentInstanceId: req.params.garmentInstanceId,
      photoId: req.params.photoId,
      adminActor,
      reason: req.body?.reason || req.query?.reason,
      deleteFromCloudinary: Boolean(req.body?.deleteFromCloudinary),
      req,
    });
    return res.status(200).json({
      success: true,
      message: "Inspection photo archived/deleted with audit log.",
      ...data,
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to remove inspection photo.");
  }
}

/**
 * POST /api/admin/cache/invalidate
 */
export async function invalidateCacheByAdmin(req, res) {
  try {
    const scope = req.body?.scope || req.query?.scope || "all";
    const key = req.body?.key || req.query?.key || null;
    const pattern = req.body?.pattern || req.query?.pattern || null;

    const result = await invalidatePublicCache({ scope, key, pattern });
    return res.status(200).json({
      success: true,
      message: "Cache invalidation completed.",
      ...result,
      stats: getCacheStats(),
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to invalidate cache.");
  }
}

/**
 * GET /api/admin/cache/stats
 */
export async function getCacheMetricsByAdmin(req, res) {
  try {
    return res.status(200).json({
      success: true,
      cache: getCacheStats(),
      queues: getQueuesStatus(),
    });
  } catch (err) {
    return handleControllerError(res, err, "Failed to read cache/queue metrics.");
  }
}
