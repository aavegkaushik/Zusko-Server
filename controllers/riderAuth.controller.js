import Rider from "../models/Rider.js";
import RiderSession from "../models/RiderSession.js";
import RiderOtpChallenge from "../models/RiderOtpChallenge.js";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import { UAParser } from "ua-parser-js";
import {
  hashPasswordArgon2id,
  verifyPasswordArgon2id,
  generateOpaqueToken,
  hashOpaqueToken,
  validatePasswordStrength,
  RIDER_REFRESH_COOKIE_NAME,
  getRiderJwtSecret,
  extractRequestedSessionId,
  extractRiderRefreshCookie,
  isScopedCookieModeRequest,
  setRiderAuthCookies,
  clearRiderAuthCookies,
  issueRiderAccessToken,
} from "../middleware/riderAuth.middleware.js";
import { getTrustedClientIp } from "../utils/clientIp.js";
import { isCloudflareWorker } from "../utils/runtime.js";
import { logRiderActivity } from "../services/riderAuditService.js";
import { ensureLinkedDeliveryPartner } from "../services/riderPartnerBridge.js";
import {
  OTP_PURPOSE,
  OTP_RESEND_COOLDOWN_SECONDS,
  issueRiderOtpChallenge,
  verifyAndConsumeRiderOtp,
  hashContinuationToken,
  maskEmailAddress,
  extractRequestDeviceMeta,
} from "../services/riderOtpService.js";
import {
  disconnectRiderSessionSocket,
  disconnectAllRiderSockets,
} from "../socket/riderSocket.js";
import { generateRiderInvitationEmail } from "../utils/riderEmailTemplates.js";
import logger from "../utils/logger.js";

const SESSION_TTL_HOURS = Math.max(
  1,
  Number(process.env.RIDER_SESSION_TTL_HOURS || 5)
);
const SESSION_TTL_SECONDS = Math.max(
  5,
  Number(process.env.RIDER_SESSION_TTL_SECONDS || SESSION_TTL_HOURS * 60 * 60)
);
const MAX_FAILED_LOGIN_ATTEMPTS = Math.max(
  3,
  Number(process.env.RIDER_MAX_FAILED_LOGINS || 5)
);
const LOCKOUT_MINUTES = Math.max(
  5,
  Number(process.env.RIDER_LOCKOUT_MINUTES || 15)
);

const DUMMY_ARGON2_HASH =
  "$argon2id$v=19$m=65536,t=3,p=1$aaaaaaaaaaaaaaaaaaaaaa$bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const DUMMY_PBKDF2_HASH =
  "$pbkdf2-sha256$100000$aaaaaaaaaaaaaaaaaaaaaa==$bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb=";

function getDummyTimingHash() {
  return isCloudflareWorker() ? DUMMY_PBKDF2_HASH : DUMMY_ARGON2_HASH;
}

export function sanitizeRider(rider) {
  if (!rider) return null;
  const obj = typeof rider.toObject === "function" ? rider.toObject() : { ...rider };
  delete obj.passwordHash;
  delete obj.invitationTokenHash;
  delete obj.passwordResetTokenHash;
  delete obj.otpSendTimestamps;
  delete obj.readNotificationIds;
  delete obj.notificationsReadBefore;
  delete obj.pushSubscriptions;
  delete obj.failedLoginAttempts;
  delete obj.lockUntil;
  return {
    ...obj,
    isSuspended: obj.accountStatus === "SUSPENDED" || obj.accountStatus === "DEACTIVATED",
    lastLoginAt: obj.lastLoginAt || obj.lastLogin || null,
  };
}

function getClientMeta(req) {
  const { ip: extractedIp, userAgent, deviceFingerprint } = extractRequestDeviceMeta(req);
  const ip = extractedIp || getTrustedClientIp(req);
  let browser = "";
  let os = "";
  let deviceType = "desktop";
  if (userAgent) {
    try {
      const parser = new UAParser(userAgent);
      browser = parser.getBrowser()?.name || "";
      os = parser.getOS()?.name || "";
      deviceType = parser.getDevice()?.type || "desktop";
    } catch {
      // Ignore UA parse failures
    }
  }
  const label =
    browser && os ? `${browser} on ${os}` : browser || os || (userAgent ? userAgent.slice(0, 48) : "Web Browser");

  return {
    ip,
    userAgent,
    deviceInfo: {
      label,
      browser,
      os,
      deviceType,
      deviceFingerprint,
      userAgent,
      ipAddress: ip,
    },
  };
}

function handleAuthError(res, err, fallbackMessage) {
  if (err?.statusCode) {
    return res.status(err.statusCode).json({
      success: false,
      code: err.code || "AUTH_ERROR",
      message: err.message,
      ...(err.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: err.retryAfterSeconds }
        : {}),
      ...(err.attemptsRemaining !== undefined
        ? { attemptsRemaining: err.attemptsRemaining }
        : {}),
      ...(err.deliveryStatus !== undefined
        ? { deliveryStatus: err.deliveryStatus, otpSent: Boolean(err.otpSent) }
        : {}),
    });
  }
  logger.error("RiderAuth unexpected error:", { message: err?.message });
  return res.status(500).json({
    success: false,
    message: fallbackMessage,
  });
}

async function resolveRiderByLoginIdentifier(rawIdentifier, selectExtra = "") {
  const clean = String(rawIdentifier || "").trim();
  if (!clean) return null;
  const lower = clean.toLowerCase();
  const upper = clean.toUpperCase();
  let query = Rider.findOne({
    $or: [{ email: lower }, { riderId: upper }, { username: lower }],
  });
  if (selectExtra) query = query.select(selectExtra);
  return query;
}

async function createSessionAndCookies(req, res, rider) {
  const sessionId = `rsess_${generateOpaqueToken(16)}`;
  const tokenFamily = `fam_${generateOpaqueToken(12)}`;
  const rawRefreshToken = generateOpaqueToken(48);
  const csrfToken = generateOpaqueToken(24);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000);
  const { ip, userAgent, deviceInfo } = getClientMeta(req);

  await RiderSession.create({
    sessionId,
    riderId: rider._id,
    refreshTokenHash: hashOpaqueToken(rawRefreshToken),
    tokenFamily,
    userAgent,
    ipAddress: ip,
    deviceInfo,
    lastUsedAt: now,
    lastActiveAt: now,
    expiresAt,
  });

  setRiderAuthCookies(req, res, rawRefreshToken, csrfToken, expiresAt, {
    sessionId,
    setLegacyFallback: true,
  });
  const accessToken = issueRiderAccessToken(rider, sessionId, SESSION_TTL_SECONDS);

  return {
    accessToken,
    csrfToken,
    sessionId,
    expiresAt,
    expiresInSeconds: SESSION_TTL_SECONDS,
  };
}

// =========================================================================
// STAGE A: FIRST-TIME RIDER ACTIVATION (OTP -> emailVerified -> Password)
// =========================================================================

export async function verifyActivationOtp(req, res) {
  try {
    const rawIdentifier = String(
      req.body?.identifier || req.body?.riderId || req.body?.email || ""
    ).trim();
    const otp = String(req.body?.otp || "").trim();
    const challengeId = req.body?.challengeId ? String(req.body.challengeId).trim() : null;

    if (!rawIdentifier || !otp) {
      return res.status(400).json({
        success: false,
        code: "VERIFICATION_FIELDS_REQUIRED",
        message: "Registered email or Rider ID and 6-digit OTP are required.",
      });
    }

    const rider = await resolveRiderByLoginIdentifier(rawIdentifier);
    if (!rider) {
      return res.status(404).json({
        success: false,
        code: "RIDER_NOT_FOUND",
        message: "No rider found matching that Rider ID or registered email.",
      });
    }

    if (["SUSPENDED", "DEACTIVATED"].includes(rider.accountStatus)) {
      return res.status(403).json({
        success: false,
        code: "RIDER_ACCOUNT_RESTRICTED",
        message: `Cannot activate a ${rider.accountStatus.toLowerCase()} account.`,
      });
    }

    if (rider.accountStatus === "ACTIVE" && rider.emailVerified) {
      return res.status(409).json({
        success: false,
        code: "ACCOUNT_ALREADY_ACTIVE",
        message: "Rider account is already activated. Please proceed to login.",
      });
    }

    const verified = await verifyAndConsumeRiderOtp({
      rider,
      purpose: OTP_PURPOSE.ACTIVATION,
      otp,
      challengeId,
      issueContinuationToken: true,
      continuationTtlMinutes: 20,
      req,
    });

    rider.emailVerified = true;
    rider.emailVerifiedAt = new Date();
    await rider.save();

    return res.status(200).json({
      success: true,
      message: "Email verified successfully. Please create your secure password to complete activation.",
      emailVerified: true,
      activationToken: verified.continuationToken,
      challengeId: verified.challenge.challengeId,
      expiresAt: verified.continuationExpiresAt,
      accountStatus: rider.accountStatus,
      adminApproved: Boolean(rider.adminApproved),
      rider: {
        riderId: rider.riderId,
        name: rider.name,
        maskedEmail: maskEmailAddress(rider.email),
      },
    });
  } catch (err) {
    return handleAuthError(res, err, "Failed to verify activation OTP.");
  }
}

export async function sendActivationOtp(req, res) {
  try {
    const rawIdentifier = String(
      req.body?.identifier || req.body?.riderId || req.body?.email || ""
    ).trim();

    if (!rawIdentifier) {
      return res.status(400).json({
        success: false,
        code: "IDENTIFIER_REQUIRED",
        message: "Rider ID or registered email is required.",
      });
    }

    const rider = await resolveRiderByLoginIdentifier(rawIdentifier);
    if (!rider) {
      return res.status(404).json({
        success: false,
        code: "RIDER_NOT_FOUND",
        message: "No rider account found.",
      });
    }

    if (["SUSPENDED", "DEACTIVATED"].includes(rider.accountStatus)) {
      return res.status(403).json({
        success: false,
        code: "RIDER_ACCOUNT_RESTRICTED",
        message: `Account is ${rider.accountStatus.toLowerCase()}.`,
      });
    }

    if (rider.accountStatus === "ACTIVE") {
      return res.status(409).json({
        success: false,
        code: "ACCOUNT_ALREADY_ACTIVE",
        message: "Rider account is already active. Use login instead.",
      });
    }

    // Reuse recent pending challenge dispatched by Admin within cooldown window (only when actually delivered)
    const activeRecent = await RiderOtpChallenge.findOne({
      riderId: rider._id,
      purpose: OTP_PURPOSE.ACTIVATION,
      status: "PENDING",
      deliveryStatus: "SENT",
      expiresAt: { $gt: new Date() },
    })
      .sort({ createdAt: -1 })
      .lean();

    if (activeRecent) {
      const sentAt = activeRecent.lastSentAt || activeRecent.createdAt;
      const elapsedSec = Math.floor((Date.now() - new Date(sentAt).getTime()) / 1000);
      if (elapsedSec < OTP_RESEND_COOLDOWN_SECONDS) {
        const remainingExp = Math.max(
          1,
          Math.floor((new Date(activeRecent.expiresAt).getTime() - Date.now()) / 1000)
        );
        return res.status(200).json({
          success: true,
          alreadySentRecently: true,
          challengeId: activeRecent.challengeId,
          expiresAt: activeRecent.expiresAt,
          expiresInSeconds: remainingExp,
          maskedEmail: maskEmailAddress(rider.email),
          otpSent: true,
          deliveryStatus: "SENT",
          resendEligible: true,
          cooldownSeconds: Math.max(1, OTP_RESEND_COOLDOWN_SECONDS - elapsedSec),
          resendAllowedAt: new Date(
            new Date(sentAt).getTime() + OTP_RESEND_COOLDOWN_SECONDS * 1000
          ),
          message: `Activation OTP was recently dispatched to ${maskEmailAddress(rider.email)}.`,
        });
      }
    }

    const baseUrl = process.env.RIDER_APP_URL || "https://rider.zusko.in";
    const challengeMeta = await issueRiderOtpChallenge({
      rider,
      purpose: OTP_PURPOSE.ACTIVATION,
      isResend: false,
      activationUrl: `${baseUrl.replace(/\/+$/, "")}/activate-account?riderId=${encodeURIComponent(rider.riderId)}`,
      actorType: "RIDER",
      actorId: rider._id,
      req,
    });

    return res.status(200).json({
      success: true,
      message: `A 6-digit activation OTP has been sent to ${challengeMeta.maskedEmail}.`,
      ...challengeMeta,
    });
  } catch (err) {
    return handleAuthError(res, err, "Failed to send activation OTP.");
  }
}

export async function resendActivationOtp(req, res) {
  try {
    const rawIdentifier = String(
      req.body?.identifier || req.body?.riderId || req.body?.email || ""
    ).trim();

    if (!rawIdentifier) {
      return res.status(400).json({
        success: false,
        code: "IDENTIFIER_REQUIRED",
        message: "Rider ID or registered email is required.",
      });
    }

    const rider = await resolveRiderByLoginIdentifier(rawIdentifier);
    if (!rider) {
      return res.status(404).json({
        success: false,
        code: "RIDER_NOT_FOUND",
        message: "No rider account found.",
      });
    }

    if (["SUSPENDED", "DEACTIVATED"].includes(rider.accountStatus)) {
      return res.status(403).json({
        success: false,
        code: "RIDER_ACCOUNT_RESTRICTED",
        message: `Account is ${rider.accountStatus.toLowerCase()}.`,
      });
    }

    if (rider.accountStatus === "ACTIVE") {
      return res.status(409).json({
        success: false,
        code: "ACCOUNT_ALREADY_ACTIVE",
        message: "Rider account is already active. Use login instead.",
      });
    }

    const baseUrl = process.env.RIDER_APP_URL || "https://rider.zusko.in";
    const challengeMeta = await issueRiderOtpChallenge({
      rider,
      purpose: OTP_PURPOSE.ACTIVATION,
      isResend: true,
      activationUrl: `${baseUrl.replace(/\/+$/, "")}/activate-account?riderId=${encodeURIComponent(rider.riderId)}`,
      actorType: "RIDER",
      actorId: rider._id,
      req,
    });

    return res.status(200).json({
      success: true,
      message: `A new 6-digit activation OTP has been sent to ${challengeMeta.maskedEmail}.`,
      ...challengeMeta,
    });
  } catch (err) {
    return handleAuthError(res, err, "Failed to resend activation OTP.");
  }
}

export async function completeRiderActivation(req, res) {
  try {
    const rawIdentifier = String(
      req.body?.identifier || req.body?.riderId || req.body?.email || ""
    ).trim();
    const activationToken = String(
      req.body?.activationToken || req.body?.token || req.query?.token || ""
    ).trim();
    const otp = req.body?.otp ? String(req.body.otp).trim() : "";
    const challengeId = req.body?.challengeId ? String(req.body.challengeId).trim() : null;
    const password = String(req.body?.password || "");

    const strength = validatePasswordStrength(password);
    if (!strength.valid) {
      return res.status(400).json({
        success: false,
        code: "WEAK_PASSWORD",
        message: strength.message,
      });
    }

    let rider = null;
    let verifiedChallengeDoc = null;

    if (rawIdentifier) {
      rider = await resolveRiderByLoginIdentifier(
        rawIdentifier,
        "+invitationTokenHash +passwordHash +tokenVersion"
      );
    } else if (activationToken) {
      const challengeByCont = await RiderOtpChallenge.findOne({
        continuationTokenHash: hashContinuationToken(activationToken),
        purpose: OTP_PURPOSE.ACTIVATION,
        status: "VERIFIED",
        continuationExpiresAt: { $gt: new Date() },
      }).select("+continuationTokenHash");

      if (challengeByCont) {
        verifiedChallengeDoc = challengeByCont;
        rider = await Rider.findById(challengeByCont.riderId).select(
          "+invitationTokenHash +passwordHash +tokenVersion"
        );
      } else {
        rider = await Rider.findOne({
          invitationTokenHash: hashOpaqueToken(activationToken),
          invitationExpiresAt: { $gt: new Date() },
        }).select("+invitationTokenHash +passwordHash +tokenVersion");
      }
    }

    if (!rider) {
      return res.status(400).json({
        success: false,
        code: "INVALID_OR_EXPIRED_ACTIVATION",
        message: "Rider account or activation credentials are invalid or expired.",
      });
    }

    if (["SUSPENDED", "DEACTIVATED"].includes(rider.accountStatus)) {
      return res.status(403).json({
        success: false,
        code: "RIDER_ACCOUNT_RESTRICTED",
        message: `Cannot activate a ${rider.accountStatus.toLowerCase()} account.`,
      });
    }

    if (rider.accountStatus === "ACTIVE") {
      return res.status(409).json({
        success: false,
        code: "ACCOUNT_ALREADY_ACTIVE",
        message: "Account is already activated. Please log in.",
      });
    }

    if (otp) {
      await verifyAndConsumeRiderOtp({
        rider,
        purpose: OTP_PURPOSE.ACTIVATION,
        otp,
        challengeId,
        issueContinuationToken: false,
        req,
      });
      rider.emailVerified = true;
      rider.emailVerifiedAt = rider.emailVerifiedAt || new Date();
    } else if (activationToken) {
      if (!verifiedChallengeDoc) {
        verifiedChallengeDoc = await RiderOtpChallenge.findOne({
          riderId: rider._id,
          purpose: OTP_PURPOSE.ACTIVATION,
          status: "VERIFIED",
          continuationTokenHash: hashContinuationToken(activationToken),
          continuationExpiresAt: { $gt: new Date() },
        }).select("+continuationTokenHash");
      }

      if (verifiedChallengeDoc) {
        rider.emailVerified = true;
        rider.emailVerifiedAt = rider.emailVerifiedAt || new Date();
      } else if (!rider.emailVerified) {
        return res.status(400).json({
          success: false,
          code: "OTP_VERIFICATION_REQUIRED",
          message: "Email OTP verification is required before creating a password.",
        });
      }
    } else if (!rider.emailVerified) {
      return res.status(400).json({
        success: false,
        code: "OTP_OR_ACTIVATION_TOKEN_REQUIRED",
        message: "Provide a valid 6-digit OTP or verified activation token.",
      });
    }

    rider.passwordHash = await hashPasswordArgon2id(password);
    rider.invitationTokenHash = null;
    rider.invitationExpiresAt = null;
    rider.mustChangePassword = false;
    rider.failedLoginAttempts = 0;
    rider.lockUntil = null;
    rider.tokenVersion = Number(rider.tokenVersion || 0) + 1;

    if (rider.adminApproved === false) {
      rider.accountStatus = "PENDING_APPROVAL";
    } else {
      rider.accountStatus = "ACTIVE";
      rider.isActive = true;
      rider.adminApprovedAt = rider.adminApprovedAt || new Date();
    }

    await rider.save();

    await RiderOtpChallenge.updateMany(
      { riderId: rider._id, purpose: OTP_PURPOSE.ACTIVATION },
      {
        $set: {
          continuationTokenHash: null,
          continuationExpiresAt: null,
        },
      }
    );
    await RiderOtpChallenge.updateMany(
      { riderId: rider._id, purpose: OTP_PURPOSE.ACTIVATION, status: "PENDING" },
      { $set: { status: "INVALIDATED", consumedAt: new Date() } }
    );

    await ensureLinkedDeliveryPartner(rider);

    await logRiderActivity({
      riderId: rider._id,
      actorType: "RIDER",
      actorId: rider._id,
      action: "ACCOUNT_ACTIVATED",
      entityType: "RIDER",
      entityId: rider.riderId,
      message:
        rider.accountStatus === "ACTIVE"
          ? `Rider ${rider.riderId} completed email OTP & password setup and is ACTIVE.`
          : `Rider ${rider.riderId} completed email OTP & password setup; awaiting Admin approval (PENDING_APPROVAL).`,
      req,
    });

    return res.status(200).json({
      success: true,
      activated: rider.accountStatus === "ACTIVE",
      requiresAdminApproval: rider.accountStatus === "PENDING_APPROVAL",
      accountStatus: rider.accountStatus,
      redirectTo: "/login",
      message:
        rider.accountStatus === "ACTIVE"
          ? "Account activated successfully. Please sign in to continue."
          : "Email verified and password created. Your account is pending final Admin approval before login.",
      rider: sanitizeRider(rider),
    });
  } catch (err) {
    return handleAuthError(res, err, "Failed to activate rider account.");
  }
}

export const activateRiderAccount = completeRiderActivation;

// =========================================================================
// STAGE B: NORMAL RIDER LOGIN — MANDATORY 2-STEP AUTHENTICATION
// Every new login enforces Email OTP (no trusted-device bypass).
// =========================================================================

export async function loginRider(req, res) {
  try {
    const rawIdentifier = String(
      req.body?.email || req.body?.identifier || req.body?.riderId || ""
    ).trim();
    const password = String(req.body?.password || "");

    if (!rawIdentifier || !password) {
      return res.status(400).json({
        success: false,
        code: "CREDENTIALS_REQUIRED",
        message: "Registered email/Rider ID and password are required.",
      });
    }

    const rider = await resolveRiderByLoginIdentifier(
      rawIdentifier,
      "+passwordHash +failedLoginAttempts +lockUntil +tokenVersion +mustChangePassword"
    );

    if (!rider || !rider.passwordHash) {
      await verifyPasswordArgon2id(getDummyTimingHash(), password).catch(() => {});
      return res.status(401).json({
        success: false,
        code: "INVALID_CREDENTIALS",
        message: "Invalid rider credentials.",
      });
    }

    if (rider.lockUntil && new Date(rider.lockUntil).getTime() > Date.now()) {
      const waitMins = Math.ceil(
        (new Date(rider.lockUntil).getTime() - Date.now()) / 60000
      );
      return res.status(423).json({
        success: false,
        code: "ACCOUNT_LOCKED",
        message: `Account temporarily locked due to repeated failed attempts. Try again in ${waitMins} minute(s).`,
      });
    }

    if (!rider.isActive || ["SUSPENDED", "DEACTIVATED"].includes(rider.accountStatus)) {
      return res.status(403).json({
        success: false,
        code: "RIDER_ACCOUNT_INACTIVE",
        message: `Rider account is ${rider.accountStatus.toLowerCase()}. Contact operations admin.`,
      });
    }

    if (!rider.emailVerified || ["PENDING_VERIFICATION", "PENDING_ACTIVATION"].includes(rider.accountStatus)) {
      return res.status(403).json({
        success: false,
        code: "EMAIL_VERIFICATION_REQUIRED",
        message: "Account activation & email verification must be completed before login.",
      });
    }

    if (rider.adminApproved === false || rider.accountStatus === "PENDING_APPROVAL") {
      return res.status(403).json({
        success: false,
        code: "ADMIN_APPROVAL_REQUIRED",
        message: "Your account is awaiting final Admin approval before access is granted.",
      });
    }

    if (rider.accountStatus !== "ACTIVE") {
      return res.status(403).json({
        success: false,
        code: "RIDER_ACCOUNT_NOT_ACTIVE",
        message: "Account is not active.",
      });
    }

    const passwordValid = await verifyPasswordArgon2id(rider.passwordHash, password);
    if (!passwordValid) {
      const nextAttempts = Number(rider.failedLoginAttempts || 0) + 1;
      const shouldLock = nextAttempts >= MAX_FAILED_LOGIN_ATTEMPTS;

      rider.failedLoginAttempts = nextAttempts;
      if (shouldLock) {
        rider.lockUntil = new Date(Date.now() + LOCKOUT_MINUTES * 60 * 1000);
      }
      await rider.save();

      await logRiderActivity({
        riderId: rider._id,
        actorType: "RIDER",
        actorId: rider._id,
        action: shouldLock ? "ACCOUNT_LOCKED" : "LOGIN_FAILED",
        entityType: "RIDER",
        entityId: rider.riderId,
        message: shouldLock
          ? `Rider ${rider.riderId} locked for ${LOCKOUT_MINUTES}m after ${nextAttempts} failed login attempts.`
          : `Failed login password attempt (${nextAttempts}/${MAX_FAILED_LOGIN_ATTEMPTS}) for ${rider.riderId}.`,
        req,
      });

      return res.status(shouldLock ? 423 : 401).json({
        success: false,
        code: shouldLock ? "ACCOUNT_LOCKED" : "INVALID_CREDENTIALS",
        message: shouldLock
          ? `Account locked for ${LOCKOUT_MINUTES} minutes after too many failed attempts.`
          : "Invalid rider credentials.",
      });
    }

    rider.failedLoginAttempts = 0;
    rider.lockUntil = null;
    await rider.save();

    const challengeMeta = await issueRiderOtpChallenge({
      rider,
      purpose: OTP_PURPOSE.LOGIN,
      isResend: false,
      actorType: "RIDER",
      actorId: rider._id,
      req,
    });

    return res.status(200).json({
      success: true,
      step: "OTP_VERIFICATION_REQUIRED",
      challengeId: challengeMeta.challengeId,
      expiresAt: challengeMeta.expiresAt,
      expiresInSeconds: challengeMeta.expiresInSeconds,
      maskedEmail: challengeMeta.maskedEmail,
      otpSent: challengeMeta.otpSent,
      otpDeliveryStatus: challengeMeta.deliveryStatus,
      resendEligible: challengeMeta.resendEligible,
      resendCount: challengeMeta.resendCount,
      cooldownSeconds: challengeMeta.cooldownSeconds,
      resendAllowedAt: challengeMeta.resendAllowedAt,
      message: `Enter the 6-digit verification code sent to ${challengeMeta.maskedEmail}.`,
    });
  } catch (err) {
    return handleAuthError(res, err, "Failed to initiate rider login.");
  }
}

export async function verifyLoginOtp(req, res) {
  try {
    const challengeId = String(req.body?.challengeId || "").trim();
    const otp = String(req.body?.otp || "").trim();

    if (!challengeId || !otp) {
      return res.status(400).json({
        success: false,
        code: "CHALLENGE_AND_OTP_REQUIRED",
        message: "challengeId and 6-digit OTP are required.",
      });
    }

    const challengeLookup = await RiderOtpChallenge.findOne({ challengeId })
      .select("riderId purpose status")
      .lean();

    if (!challengeLookup) {
      return res.status(400).json({
        success: false,
        code: "OTP_CHALLENGE_NOT_FOUND",
        message: "Login challenge is invalid or expired.",
      });
    }

    if (challengeLookup.purpose !== OTP_PURPOSE.LOGIN) {
      return res.status(403).json({
        success: false,
        code: "OTP_PURPOSE_MISMATCH",
        message: `OTP challenge purpose '${challengeLookup.purpose}' is invalid for login verification.`,
      });
    }

    const rider = await Rider.findById(challengeLookup.riderId).select(
      "+tokenVersion +mustChangePassword"
    );

    if (!rider) {
      return res.status(401).json({
        success: false,
        code: "RIDER_NOT_FOUND",
        message: "Rider account no longer exists.",
      });
    }

    if (!rider.isActive || ["SUSPENDED", "DEACTIVATED"].includes(rider.accountStatus)) {
      return res.status(403).json({
        success: false,
        code: "RIDER_ACCOUNT_INACTIVE",
        message: `Rider account is ${rider.accountStatus.toLowerCase()}.`,
      });
    }

    if (!rider.emailVerified || rider.adminApproved === false || rider.accountStatus !== "ACTIVE") {
      return res.status(403).json({
        success: false,
        code: "RIDER_NOT_ELIGIBLE",
        message: "Rider account verification or Admin approval is incomplete.",
      });
    }

    await verifyAndConsumeRiderOtp({
      rider,
      purpose: OTP_PURPOSE.LOGIN,
      otp,
      challengeId,
      issueContinuationToken: false,
      req,
    });

    rider.lastLogin = new Date();
    await rider.save();

    await ensureLinkedDeliveryPartner(rider);
    const { accessToken, csrfToken, sessionId, expiresAt, expiresInSeconds } =
      await createSessionAndCookies(req, res, rider);

    await logRiderActivity({
      riderId: rider._id,
      actorType: "RIDER",
      actorId: rider._id,
      action: "LOGIN_SUCCESS",
      entityType: "RIDER",
      entityId: rider.riderId,
      message: `Rider ${rider.riderId} completed 2FA OTP login (session ${sessionId}).`,
      metadata: { sessionId },
      req,
    });

    return res.status(200).json({
      success: true,
      sessionId,
      accessToken,
      csrfToken,
      mustChangePassword: Boolean(rider.mustChangePassword),
      expiresInSeconds,
      sessionExpiresAt: expiresAt,
      refreshExpiresAt: expiresAt,
      rider: sanitizeRider(rider),
    });
  } catch (err) {
    return handleAuthError(res, err, "Failed to verify login OTP.");
  }
}

export async function resendLoginOtp(req, res) {
  try {
    const challengeId = String(req.body?.challengeId || "").trim();
    if (!challengeId) {
      return res.status(400).json({
        success: false,
        code: "CHALLENGE_ID_REQUIRED",
        message: "challengeId is required to resend login OTP.",
      });
    }

    const existing = await RiderOtpChallenge.findOne({ challengeId })
      .select("riderId purpose status")
      .lean();

    if (!existing) {
      return res.status(404).json({
        success: false,
        code: "CHALLENGE_NOT_FOUND",
        message: "Login challenge not found.",
      });
    }

    if (existing.purpose !== OTP_PURPOSE.LOGIN) {
      return res.status(403).json({
        success: false,
        code: "OTP_PURPOSE_MISMATCH",
        message: "Invalid challenge purpose for login OTP resend.",
      });
    }

    if (existing.status === "VERIFIED") {
      return res.status(409).json({
        success: false,
        code: "CHALLENGE_ALREADY_COMPLETED",
        message: "This login challenge has already been verified.",
      });
    }

    const rider = await Rider.findById(existing.riderId);
    if (
      !rider ||
      !rider.isActive ||
      rider.accountStatus !== "ACTIVE" ||
      !rider.emailVerified ||
      rider.adminApproved === false
    ) {
      return res.status(403).json({
        success: false,
        code: "RIDER_ACCOUNT_INACTIVE",
        message: "Rider account is inactive or restricted.",
      });
    }

    const challengeMeta = await issueRiderOtpChallenge({
      rider,
      purpose: OTP_PURPOSE.LOGIN,
      isResend: true,
      actorType: "RIDER",
      actorId: rider._id,
      req,
    });

    return res.status(200).json({
      success: true,
      challengeId: challengeMeta.challengeId,
      expiresAt: challengeMeta.expiresAt,
      expiresInSeconds: challengeMeta.expiresInSeconds,
      maskedEmail: challengeMeta.maskedEmail,
      otpSent: challengeMeta.otpSent,
      otpDeliveryStatus: challengeMeta.deliveryStatus,
      resendEligible: challengeMeta.resendEligible,
      resendCount: challengeMeta.resendCount,
      cooldownSeconds: challengeMeta.cooldownSeconds,
      resendAllowedAt: challengeMeta.resendAllowedAt,
      message: `A new 6-digit OTP has been sent to ${challengeMeta.maskedEmail}.`,
    });
  } catch (err) {
    return handleAuthError(res, err, "Failed to resend login OTP.");
  }
}

// =========================================================================
// SESSION REFRESH, LOGOUT & AUTHENTICATED PASSWORD CHANGE
// =========================================================================

export async function refreshRiderSession(req, res) {
  try {
    const requestedSessionId = extractRequestedSessionId(req);
    const scopedOnly = isScopedCookieModeRequest(req);
    const { rawRefresh, source } = extractRiderRefreshCookie(
      req,
      requestedSessionId
    );

    if (!rawRefresh) {
      if (!requestedSessionId && !scopedOnly) {
        clearRiderAuthCookies(req, res, { clearLegacy: true });
      }
      return res.status(401).json({
        success: false,
        code: "REFRESH_TOKEN_MISSING",
        message: "Refresh session cookie is missing.",
      });
    }

    const incomingHash = hashOpaqueToken(rawRefresh);
    const baseFilter = {
      refreshTokenHash: incomingHash,
      isRevoked: false,
    };
    let session = await RiderSession.findOne(baseFilter);

    if (session && requestedSessionId && session.sessionId !== requestedSessionId) {
      // Do NOT touch or revoke another rider's/tab's session when a legacy fallback cookie belonged to someone else!
      return res.status(401).json({
        success: false,
        code: "REFRESH_SESSION_MISMATCH",
        message: "Refresh cookie does not match this Rider session. Please sign in again.",
      });
    }

    if (!session) {
      const reusedFilter = {
        ...(requestedSessionId ? { sessionId: requestedSessionId } : {}),
        $or: [
          { previousRefreshTokenHash: incomingHash },
          { refreshTokenHash: incomingHash, isRevoked: true },
        ],
      };
      const reusedSession = await RiderSession.findOne(reusedFilter);

      if (reusedSession) {
        await RiderSession.updateMany(
          {
            riderId: reusedSession.riderId,
            tokenFamily: reusedSession.tokenFamily,
            isRevoked: false,
          },
          {
            $set: {
              isRevoked: true,
              revokedAt: new Date(),
              revokedReason: "REFRESH_TOKEN_REUSE_DETECTED",
            },
          }
        );

        await disconnectRiderSessionSocket(
          reusedSession.sessionId,
          "REFRESH_TOKEN_REUSE_DETECTED"
        ).catch(() => {});

        await logRiderActivity({
          riderId: reusedSession.riderId,
          actorType: "SYSTEM",
          action: "SESSION_REVOKED",
          entityType: "SESSION",
          entityId: reusedSession.sessionId,
          message:
            "Refresh token reuse detected! Session token family revoked for security.",
          metadata: {
            tokenFamily: reusedSession.tokenFamily,
            sessionId: reusedSession.sessionId,
          },
          req,
        });

        clearRiderAuthCookies(req, res, {
          sessionId: reusedSession.sessionId,
          clearLegacy: source === "legacy" && !scopedOnly,
        });
      } else if (!requestedSessionId || source === "scoped") {
        clearRiderAuthCookies(req, res, {
          sessionId: requestedSessionId,
          clearLegacy: source === "legacy" && !scopedOnly,
        });
      }

      return res.status(401).json({
        success: false,
        code: reusedSession
          ? "REFRESH_TOKEN_REUSE_DETECTED"
          : "INVALID_REFRESH_SESSION",
        message: reusedSession
          ? "Security alert: session invalidated due to token reuse. Please log in again."
          : "Invalid or revoked refresh session.",
      });
    }

    const now = new Date();
    if (new Date(session.expiresAt).getTime() <= now.getTime()) {
      await RiderSession.updateOne(
        { _id: session._id, riderId: session.riderId, sessionId: session.sessionId },
        {
          $set: {
            isRevoked: true,
            revokedAt: now,
            revokedReason: "EXPIRED",
          },
        }
      );
      await disconnectRiderSessionSocket(session.sessionId, "EXPIRED").catch(() => {});
      clearRiderAuthCookies(req, res, {
        sessionId: session.sessionId,
        clearLegacy: source === "legacy" && !scopedOnly,
      });
      return res.status(401).json({
        success: false,
        code: "REFRESH_SESSION_EXPIRED",
        message: "Refresh session has expired. Please log in again.",
      });
    }

    const rider = await Rider.findById(session.riderId).select(
      "+tokenVersion +mustChangePassword"
    );

    if (
      !rider ||
      !rider.isActive ||
      rider.accountStatus !== "ACTIVE" ||
      !rider.emailVerified ||
      rider.adminApproved === false
    ) {
      await RiderSession.updateOne(
        { _id: session._id, riderId: session.riderId, sessionId: session.sessionId },
        {
          $set: {
            isRevoked: true,
            revokedAt: now,
            revokedReason: "ACCOUNT_INACTIVE",
          },
        }
      );
      await disconnectRiderSessionSocket(session.sessionId, "ACCOUNT_INACTIVE").catch(() => {});
      clearRiderAuthCookies(req, res, {
        sessionId: session.sessionId,
        clearLegacy: source === "legacy" && !scopedOnly,
      });
      return res.status(403).json({
        success: false,
        code: "RIDER_ACCOUNT_INACTIVE",
        message: "Rider account is inactive or unapproved.",
      });
    }

    const newRawRefresh = generateOpaqueToken(48);
    const newCsrf = generateOpaqueToken(24);
    // Preserve fixed 5-hour session deadline so session auto-expires strictly after 5 hours
    const fixedExpiresAt = new Date(session.expiresAt);
    const remainingSeconds = Math.max(
      1,
      Math.floor((fixedExpiresAt.getTime() - now.getTime()) / 1000)
    );
    const { ip, userAgent, deviceInfo } = getClientMeta(req);

    const rotated = await RiderSession.findOneAndUpdate(
      {
        _id: session._id,
        riderId: rider._id,
        sessionId: session.sessionId,
        refreshTokenHash: incomingHash,
        isRevoked: false,
        expiresAt: { $gt: now },
      },
      {
        $set: {
          previousRefreshTokenHash: incomingHash,
          refreshTokenHash: hashOpaqueToken(newRawRefresh),
          lastUsedAt: now,
          lastActiveAt: now,
          ...(ip ? { ipAddress: ip } : {}),
          ...(userAgent ? { userAgent, deviceInfo } : {}),
        },
      },
      { returnDocument: "after" }
    );

    if (!rotated) {
      return res.status(401).json({
        success: false,
        code: "REFRESH_CONFLICT",
        message: "Session refresh conflicted concurrently. Please retry or sign in again.",
      });
    }

    setRiderAuthCookies(req, res, newRawRefresh, newCsrf, fixedExpiresAt, {
      sessionId: rotated.sessionId,
      includeLegacy: source === "legacy" || !scopedOnly,
    });
    const accessToken = issueRiderAccessToken(rider, rotated.sessionId, remainingSeconds);

    return res.status(200).json({
      success: true,
      sessionId: rotated.sessionId,
      accessToken,
      csrfToken: newCsrf,
      mustChangePassword: Boolean(rider.mustChangePassword),
      expiresInSeconds: remainingSeconds,
      sessionExpiresAt: fixedExpiresAt,
      refreshExpiresAt: fixedExpiresAt,
      rider: sanitizeRider(rider),
    });
  } catch (err) {
    logger.error("refreshRiderSession error:", { message: err.message });
    return res.status(500).json({
      success: false,
      message: "Failed to refresh session.",
    });
  }
}

export async function logoutRider(req, res) {
  try {
    let bearerRiderId = req.rider?._id || null;
    let bearerSessionId = req.riderSessionId || "";

    const authHeader = String(req.headers?.authorization || "");
    if (!bearerSessionId && authHeader.startsWith("Bearer ")) {
      const rawBearer = authHeader.slice(7).trim();
      if (rawBearer) {
        try {
          const decoded = jwt.verify(rawBearer, getRiderJwtSecret(), {
            issuer: "zusko-api",
            audience: "zusko-rider",
            ignoreExpiration: true,
          });
          if (decoded?.tokenType === "rider_access" && decoded?.role === "RIDER") {
            bearerRiderId = decoded.id || bearerRiderId;
            bearerSessionId = decoded.sessionId || "";
          }
        } catch {
          // Ignore malformed bearer token and rely on scoped session/cookie checks below
        }
      }
    }

    const requestedSessionId = extractRequestedSessionId(req) || bearerSessionId;
    const scopedOnly = isScopedCookieModeRequest(req);
    const { rawRefresh, source } = extractRiderRefreshCookie(
      req,
      requestedSessionId
    );
    const now = new Date();

    let revoked = null;
    if (requestedSessionId && rawRefresh) {
      revoked = await RiderSession.findOneAndUpdate(
        {
          sessionId: requestedSessionId,
          ...(bearerRiderId ? { riderId: bearerRiderId } : {}),
          refreshTokenHash: hashOpaqueToken(rawRefresh),
          isRevoked: false,
        },
        {
          $set: {
            isRevoked: true,
            revokedAt: now,
            revokedReason: "USER_LOGOUT",
          },
        },
        { returnDocument: "after" }
      );
    }

    if (!revoked && requestedSessionId && bearerRiderId) {
      revoked = await RiderSession.findOneAndUpdate(
        {
          riderId: bearerRiderId,
          sessionId: requestedSessionId,
          isRevoked: false,
        },
        {
          $set: {
            isRevoked: true,
            revokedAt: now,
            revokedReason: "USER_LOGOUT",
          },
        },
        { returnDocument: "after" }
      );
    } else if (!revoked && !requestedSessionId && rawRefresh) {
      revoked = await RiderSession.findOneAndUpdate(
        {
          refreshTokenHash: hashOpaqueToken(rawRefresh),
          isRevoked: false,
        },
        {
          $set: {
            isRevoked: true,
            revokedAt: now,
            revokedReason: "USER_LOGOUT",
          },
        },
        { returnDocument: "after" }
      );
    }

    const targetSessionId = revoked?.sessionId || requestedSessionId || "";
    const shouldClearLegacy =
      !scopedOnly &&
      (source === "legacy" ? Boolean(revoked || !requestedSessionId) : !requestedSessionId);

    clearRiderAuthCookies(req, res, {
      sessionId: targetSessionId,
      clearLegacy: shouldClearLegacy,
    });

    if (targetSessionId) {
      await disconnectRiderSessionSocket(targetSessionId, "USER_LOGOUT").catch(() => {});
    }

    const riderIdForLog = revoked?.riderId || bearerRiderId || null;
    if (riderIdForLog) {
      await logRiderActivity({
        riderId: riderIdForLog,
        actorType: "RIDER",
        actorId: riderIdForLog,
        action: "LOGOUT",
        entityType: "SESSION",
        entityId: targetSessionId || undefined,
        message: targetSessionId
          ? `Rider logged out of session ${targetSessionId}.`
          : "Rider logged out of current session.",
        req,
      });
    }

    return res.status(200).json({
      success: true,
      sessionId: targetSessionId || null,
      message: "Logged out successfully.",
    });
  } catch {
    return res.status(500).json({
      success: false,
      message: "Error during logout.",
    });
  }
}

export async function logoutAllRiderSessions(req, res) {
  try {
    const rider = req.rider;
    const now = new Date();
    await RiderSession.updateMany(
      { riderId: rider._id, isRevoked: false },
      {
        $set: {
          isRevoked: true,
          revokedAt: now,
          revokedReason: "LOGOUT_ALL_DEVICES",
        },
      }
    );

    await Rider.updateOne({ _id: rider._id }, { $inc: { tokenVersion: 1 } });
    await disconnectAllRiderSockets(rider._id, "LOGOUT_ALL_DEVICES").catch(() => {});

    clearRiderAuthCookies(req, res, {
      sessionId: req.riderSessionId || extractRequestedSessionId(req),
    });

    await logRiderActivity({
      riderId: rider._id,
      actorType: "RIDER",
      actorId: rider._id,
      action: "LOGOUT_ALL",
      entityType: "SESSION",
      message: `All sessions revoked for rider ${rider.riderId}.`,
      req,
    });

    return res.status(200).json({
      success: true,
      message: "Signed out from all devices successfully.",
    });
  } catch {
    return res.status(500).json({
      success: false,
      message: "Failed to revoke all sessions.",
    });
  }
}

export async function changeRiderPassword(req, res) {
  try {
    const currentPassword = String(req.body?.currentPassword || "");
    const newPassword = String(req.body?.newPassword || "");

    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        code: "PASSWORDS_REQUIRED",
        message: "Both currentPassword and newPassword are required.",
      });
    }

    if (currentPassword === newPassword) {
      return res.status(400).json({
        success: false,
        code: "PASSWORD_REUSE_NOT_ALLOWED",
        message: "New password must differ from current password.",
      });
    }

    const strength = validatePasswordStrength(newPassword);
    if (!strength.valid) {
      return res.status(400).json({
        success: false,
        code: "WEAK_PASSWORD",
        message: strength.message,
      });
    }

    const rider = await Rider.findById(req.rider._id).select(
      "+passwordHash +tokenVersion"
    );
    if (!rider || !rider.passwordHash) {
      return res.status(404).json({
        success: false,
        message: "Rider account not found.",
      });
    }

    const matches = await verifyPasswordArgon2id(rider.passwordHash, currentPassword);
    if (!matches) {
      return res.status(401).json({
        success: false,
        code: "INVALID_CURRENT_PASSWORD",
        message: "Current password is incorrect.",
      });
    }

    rider.passwordHash = await hashPasswordArgon2id(newPassword);
    rider.mustChangePassword = false;
    rider.tokenVersion = Number(rider.tokenVersion || 0) + 1;
    await rider.save();

    await RiderSession.updateMany(
      { riderId: rider._id, isRevoked: false },
      {
        $set: {
          isRevoked: true,
          revokedAt: new Date(),
          revokedReason: "PASSWORD_CHANGED",
        },
      }
    );

    await disconnectAllRiderSockets(rider._id, "PASSWORD_CHANGED").catch(() => {});

    const { accessToken, csrfToken, sessionId, expiresAt, expiresInSeconds } =
      await createSessionAndCookies(req, res, rider);

    await logRiderActivity({
      riderId: rider._id,
      actorType: "RIDER",
      actorId: rider._id,
      action: "PASSWORD_CHANGED",
      entityType: "RIDER",
      entityId: rider.riderId,
      message: `Rider ${rider.riderId} changed password.`,
      req,
    });

    return res.status(200).json({
      success: true,
      message: "Password updated successfully.",
      sessionId,
      accessToken,
      csrfToken,
      mustChangePassword: false,
      expiresInSeconds,
      sessionExpiresAt: expiresAt,
      refreshExpiresAt: expiresAt,
    });
  } catch (err) {
    logger.error("changeRiderPassword error:", { message: err.message });
    return res.status(500).json({
      success: false,
      message: "Failed to change password.",
    });
  }
}

// =========================================================================
// STAGE C: PASSWORD RECOVERY (6-Digit OTP -> Admin-Registered Email)
// =========================================================================

export async function forgotRiderPassword(req, res) {
  try {
    const rawIdentifier = String(
      req.body?.identifier || req.body?.email || req.body?.riderId || ""
    ).trim();

    if (!rawIdentifier) {
      return res.status(400).json({
        success: false,
        code: "IDENTIFIER_REQUIRED",
        message: "Registered email or Rider ID is required.",
      });
    }

    const genericOk = {
      success: true,
      message:
        "If an eligible rider account matches your details, a 6-digit recovery OTP has been sent to the registered email.",
    };

    const rider = await resolveRiderByLoginIdentifier(rawIdentifier);
    if (
      !rider ||
      !rider.isActive ||
      !rider.emailVerified ||
      ["SUSPENDED", "DEACTIVATED"].includes(rider.accountStatus)
    ) {
      return res.status(200).json(genericOk);
    }

    const isResend = req.path.includes("resend-otp");
    await issueRiderOtpChallenge({
      rider,
      purpose: OTP_PURPOSE.PASSWORD_RESET,
      isResend,
      actorType: "RIDER",
      actorId: rider._id,
      req,
    });

    await logRiderActivity({
      riderId: rider._id,
      actorType: "RIDER",
      actorId: rider._id,
      action: "PASSWORD_RESET_REQUESTED",
      entityType: "RIDER",
      entityId: rider.riderId,
      message: `Password recovery OTP issued to registered email for ${rider.riderId}.`,
      req,
    });

    return res.status(200).json(genericOk);
  } catch (err) {
    return handleAuthError(res, err, "Unable to process password recovery request.");
  }
}

export async function verifyPasswordRecoveryOtp(req, res) {
  try {
    const rawIdentifier = String(
      req.body?.identifier || req.body?.email || req.body?.riderId || ""
    ).trim();
    const otp = String(req.body?.otp || "").trim();
    const challengeId = req.body?.challengeId ? String(req.body.challengeId).trim() : null;

    if (!rawIdentifier || !otp) {
      return res.status(400).json({
        success: false,
        code: "RECOVERY_FIELDS_REQUIRED",
        message: "Registered email/Rider ID and 6-digit OTP are required.",
      });
    }

    const rider = await resolveRiderByLoginIdentifier(rawIdentifier);
    if (!rider) {
      return res.status(400).json({
        success: false,
        code: "INVALID_OTP",
        message: "Invalid recovery credentials or OTP.",
      });
    }

    if (!rider.isActive || ["SUSPENDED", "DEACTIVATED"].includes(rider.accountStatus)) {
      return res.status(403).json({
        success: false,
        code: "RIDER_ACCOUNT_INACTIVE",
        message: "Rider account is suspended or deactivated.",
      });
    }

    const verified = await verifyAndConsumeRiderOtp({
      rider,
      purpose: OTP_PURPOSE.PASSWORD_RESET,
      otp,
      challengeId,
      issueContinuationToken: true,
      continuationTtlMinutes: 15,
      req,
    });

    return res.status(200).json({
      success: true,
      message: "Recovery OTP verified. Please submit your new password.",
      resetToken: verified.continuationToken,
      expiresAt: verified.continuationExpiresAt,
    });
  } catch (err) {
    return handleAuthError(res, err, "Failed to verify recovery OTP.");
  }
}

export async function resetRiderPasswordWithToken(req, res) {
  try {
    const rawIdentifier = String(
      req.body?.identifier || req.body?.email || req.body?.riderId || ""
    ).trim();
    const otp = req.body?.otp ? String(req.body.otp).trim() : "";
    const challengeId = req.body?.challengeId ? String(req.body.challengeId).trim() : null;
    const token = String(req.body?.resetToken || req.body?.token || "").trim();
    const newPassword = String(req.body?.newPassword || req.body?.password || "");

    if (!newPassword) {
      return res.status(400).json({
        success: false,
        code: "NEW_PASSWORD_REQUIRED",
        message: "newPassword is required.",
      });
    }

    const strength = validatePasswordStrength(newPassword);
    if (!strength.valid) {
      return res.status(400).json({
        success: false,
        code: "WEAK_PASSWORD",
        message: strength.message,
      });
    }

    let rider = null;
    if (otp && rawIdentifier) {
      rider = await resolveRiderByLoginIdentifier(
        rawIdentifier,
        "+passwordResetTokenHash +passwordHash +tokenVersion"
      );
      if (!rider) {
        return res.status(400).json({
          success: false,
          code: "INVALID_RECOVERY_REQUEST",
          message: "Invalid recovery request.",
        });
      }
      if (!rider.isActive || ["SUSPENDED", "DEACTIVATED"].includes(rider.accountStatus)) {
        return res.status(403).json({
          success: false,
          code: "RIDER_ACCOUNT_INACTIVE",
          message: "Rider account is suspended or deactivated.",
        });
      }
      await verifyAndConsumeRiderOtp({
        rider,
        purpose: OTP_PURPOSE.PASSWORD_RESET,
        otp,
        challengeId,
        issueContinuationToken: false,
        req,
      });
    } else if (token) {
      const contChallenge = await RiderOtpChallenge.findOne({
        continuationTokenHash: hashContinuationToken(token),
        purpose: OTP_PURPOSE.PASSWORD_RESET,
        status: "VERIFIED",
        continuationExpiresAt: { $gt: new Date() },
      }).select("+continuationTokenHash");

      if (contChallenge) {
        rider = await Rider.findById(contChallenge.riderId).select(
          "+passwordResetTokenHash +passwordHash +tokenVersion"
        );
      } else {
        rider = await Rider.findOne({
          passwordResetTokenHash: hashOpaqueToken(token),
          passwordResetExpiresAt: { $gt: new Date() },
        }).select("+passwordResetTokenHash +passwordHash +tokenVersion");
      }
    }

    if (!rider) {
      return res.status(400).json({
        success: false,
        code: "INVALID_OR_EXPIRED_RESET_TOKEN",
        message: "Password reset OTP or token is invalid or has expired.",
      });
    }

    if (
      !rider.isActive ||
      ["SUSPENDED", "DEACTIVATED"].includes(rider.accountStatus)
    ) {
      return res.status(403).json({
        success: false,
        code: "RIDER_ACCOUNT_INACTIVE",
        message: "Rider account is suspended or deactivated.",
      });
    }

    rider.passwordHash = await hashPasswordArgon2id(newPassword);
    rider.passwordResetTokenHash = null;
    rider.passwordResetExpiresAt = null;
    rider.mustChangePassword = false;
    rider.failedLoginAttempts = 0;
    rider.lockUntil = null;
    rider.tokenVersion = Number(rider.tokenVersion || 0) + 1;
    await rider.save();

    await RiderOtpChallenge.updateMany(
      { riderId: rider._id, purpose: OTP_PURPOSE.PASSWORD_RESET },
      {
        $set: {
          continuationTokenHash: null,
          continuationExpiresAt: null,
        },
      }
    );
    await RiderOtpChallenge.updateMany(
      { riderId: rider._id, purpose: OTP_PURPOSE.PASSWORD_RESET, status: "PENDING" },
      { $set: { status: "INVALIDATED", consumedAt: new Date() } }
    );

    await RiderSession.updateMany(
      { riderId: rider._id, isRevoked: false },
      {
        $set: {
          isRevoked: true,
          revokedAt: new Date(),
          revokedReason: "PASSWORD_RESET",
        },
      }
    );

    await disconnectAllRiderSockets(rider._id, "PASSWORD_RESET").catch(() => {});
    clearRiderAuthCookies(req, res, {
      sessionId: extractRequestedSessionId(req),
    });

    await logRiderActivity({
      riderId: rider._id,
      actorType: "RIDER",
      actorId: rider._id,
      action: "PASSWORD_RESET_COMPLETED",
      entityType: "RIDER",
      entityId: rider.riderId,
      message: `Rider ${rider.riderId} completed OTP-verified password reset.`,
      req,
    });

    return res.status(200).json({
      success: true,
      redirectTo: "/login",
      message: "Password reset successful. You may now sign in with your new password and OTP.",
    });
  } catch (err) {
    return handleAuthError(res, err, "Failed to reset password.");
  }
}

export async function getRiderMe(req, res) {
  try {
    const rider = req.rider;
    const activeSessionsCount = await RiderSession.countDocuments({
      riderId: rider._id,
      isRevoked: false,
      expiresAt: { $gt: new Date() },
    });

    const sessionExpiresAt = req.riderSessionExpiresAt || null;
    const expiresInSeconds = sessionExpiresAt
      ? Math.max(0, Math.floor((new Date(sessionExpiresAt).getTime() - Date.now()) / 1000))
      : null;

    return res.status(200).json({
      success: true,
      sessionId: req.riderSessionId || null,
      sessionExpiresAt,
      expiresInSeconds,
      rider: sanitizeRider(rider),
      activeSessionsCount,
    });
  } catch {
    return res.status(500).json({
      success: false,
      message: "Failed to fetch rider profile.",
    });
  }
}

function formatSessionDeviceLabel(userAgent) {
  const raw = String(userAgent || "").trim();
  if (!raw) return "Web Browser";
  try {
    const parser = new UAParser(raw);
    const browser = parser.getBrowser()?.name;
    const os = parser.getOS()?.name;
    if (browser && os) return `${browser} on ${os}`;
    if (browser) return browser;
    if (os) return os;
  } catch {
    // Fallback to shortened UA string if parser rejects header
  }
  return raw.slice(0, 48);
}

export async function listRiderSessions(req, res) {
  try {
    const sessions = await RiderSession.find({
      riderId: req.rider._id,
      isRevoked: false,
      expiresAt: { $gt: new Date() },
    })
      .sort({ lastUsedAt: -1 })
      .lean();

    const currentSessionId = req.riderSessionId || null;

    return res.status(200).json({
      success: true,
      sessions: sessions.map((s) => ({
        id: s.sessionId || String(s._id),
        sessionId: s.sessionId,
        deviceLabel: s.deviceInfo?.label || formatSessionDeviceLabel(s.userAgent),
        ipAddress: s.ipAddress || s.deviceInfo?.ipAddress || null,
        userAgent: s.userAgent || null,
        lastActiveAt: s.lastActiveAt || s.lastUsedAt || s.updatedAt || s.createdAt,
        createdAt: s.createdAt,
        isCurrent: Boolean(currentSessionId && s.sessionId === currentSessionId),
      })),
    });
  } catch (err) {
    logger.error("listRiderSessions error:", { message: err?.message });
    return res.status(500).json({
      success: false,
      message: "Failed to load active rider sessions.",
    });
  }
}

export async function revokeRiderSessionById(req, res) {
  try {
    const rawId = String(req.params.sessionId || "").trim();
    if (!rawId) {
      return res.status(400).json({
        success: false,
        code: "SESSION_ID_REQUIRED",
        message: "sessionId is required.",
      });
    }

    const orClauses = [{ sessionId: rawId }];
    if (mongoose.isValidObjectId(rawId)) {
      orClauses.push({ _id: rawId });
    }

    const now = new Date();
    const revoked = await RiderSession.findOneAndUpdate(
      {
        riderId: req.rider._id,
        isRevoked: false,
        $or: orClauses,
      },
      {
        $set: {
          isRevoked: true,
          revokedAt: now,
          revokedReason: "USER_REVOKED_SESSION",
        },
      },
      { returnDocument: "after" }
    );

    if (!revoked) {
      return res.status(404).json({
        success: false,
        code: "SESSION_NOT_FOUND",
        message: "Active session not found or already revoked.",
      });
    }

    if (req.riderSessionId && revoked.sessionId === req.riderSessionId) {
      clearRiderAuthCookies(req, res, { sessionId: revoked.sessionId });
    }

    await disconnectRiderSessionSocket(
      revoked.sessionId,
      "USER_REVOKED_SESSION"
    ).catch(() => {});

    await logRiderActivity({
      riderId: req.rider._id,
      actorType: "RIDER",
      actorId: req.rider._id,
      action: "SESSION_REVOKED",
      entityType: "SESSION",
      entityId: revoked.sessionId,
      message: `Rider ${req.rider.riderId} revoked session ${revoked.sessionId}.`,
      req,
    });

    return res.status(200).json({
      success: true,
      sessionId: revoked.sessionId,
      message: "Session revoked successfully.",
    });
  } catch (err) {
    logger.error("revokeRiderSessionById error:", { message: err?.message });
    return res.status(500).json({
      success: false,
      message: "Failed to revoke session.",
    });
  }
}

export { generateRiderInvitationEmail };
