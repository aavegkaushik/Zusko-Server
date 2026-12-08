import crypto from "crypto";
import Rider from "../models/Rider.js";
import RiderOtpChallenge from "../models/RiderOtpChallenge.js";
import { logRiderActivity } from "./riderAuditService.js";
import { sendEmail, getRiderMailFrom } from "../utils/sendEmail.js";
import {
  generateRiderActivationOtpEmail,
  generateRiderLoginOtpEmail,
  generateRiderPasswordResetOtpEmail,
  generateRiderEmailChangeOtpEmail,
} from "../utils/riderEmailTemplates.js";
import logger from "../utils/logger.js";
import { getTrustedClientIp } from "../utils/clientIp.js";

export const OTP_PURPOSE = {
  ACTIVATION: "RIDER_ACTIVATION",
  LOGIN: "RIDER_LOGIN",
  PASSWORD_RESET: "RIDER_PASSWORD_RESET",
  EMAIL_CHANGE: "RIDER_EMAIL_CHANGE",
};

export const OTP_EXPIRY_SECONDS = Math.max(
  60,
  Number(process.env.RIDER_OTP_EXPIRY_SECONDS || 300) // 5 minutes
);
export const OTP_MAX_ATTEMPTS = Math.max(
  3,
  Number(process.env.RIDER_OTP_MAX_ATTEMPTS || 5)
);
export const OTP_RESEND_COOLDOWN_SECONDS = Math.max(
  15,
  Number(process.env.RIDER_OTP_COOLDOWN_SECONDS || 60)
);
export const OTP_MAX_SENDS_PER_15M = Math.max(
  1,
  Number(process.env.RIDER_OTP_MAX_PER_15M || 3)
);
const OTP_WINDOW_MS = 15 * 60 * 1000;

let testOtpObserver = null;
let testEmailSender = null;

/**
 * Test-only observer hook for automated tests in NODE_ENV==="test"
 * (never exposes OTPs in HTTP responses or Socket.IO events).
 */
export function setTestOtpObserver(fn) {
  if (process.env.NODE_ENV !== "test") return;
  testOtpObserver = typeof fn === "function" ? fn : null;
}

/**
 * Test-only mailer override allowing verification of real SMTP delivery vs SMTP failures.
 */
export function setTestEmailSender(fn) {
  if (process.env.NODE_ENV !== "test") return;
  testEmailSender = typeof fn === "function" ? fn : null;
}

export function isSmtpConfigured() {
  return Boolean(
    process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS
  );
}

function createOtpHttpError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export function getOtpHmacSecret() {
  const secret =
    process.env.RIDER_OTP_SECRET ||
    process.env.RIDER_JWT_SECRET ||
    process.env.JWT_SECRET;
  if (!secret) {
    throw new Error("Server OTP HMAC secret is not configured.");
  }
  return secret;
}

export function generateCryptographicOtp() {
  return String(crypto.randomInt(100000, 1000000));
}

export function computeOtpHmacHash({ challengeId, riderId, purpose, otp }) {
  return crypto
    .createHmac("sha256", getOtpHmacSecret())
    .update(`zusko-otp:v1:${purpose}:${challengeId}:${String(riderId)}:${String(otp)}`)
    .digest("hex");
}

export function verifyOtpHmacHash({ expectedHash, challengeId, riderId, purpose, otp }) {
  if (!expectedHash || !otp) return false;
  const candidate = computeOtpHmacHash({ challengeId, riderId, purpose, otp });
  const a = Buffer.from(String(expectedHash), "hex");
  const b = Buffer.from(String(candidate), "hex");
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function hashContinuationToken(rawToken) {
  return crypto
    .createHash("sha256")
    .update(String(rawToken || ""))
    .digest("hex");
}

export function maskEmailAddress(email) {
  const clean = String(email || "").trim();
  const atIndex = clean.indexOf("@");
  if (atIndex <= 0) return "***";
  const local = clean.slice(0, atIndex);
  const domain = clean.slice(atIndex + 1);
  const prefix = local.length <= 2 ? local[0] : local.slice(0, 2);
  return `${prefix}***@${domain}`;
}

export function extractRequestDeviceMeta(req) {
  const ip = getTrustedClientIp(req);
  const userAgent = String(req?.headers?.["user-agent"] || "").slice(0, 300);
  const explicitDeviceId = String(
    req?.headers?.["x-device-id"] || req?.body?.deviceId || ""
  )
    .trim()
    .slice(0, 128);
  const deviceFingerprint = explicitDeviceId
    ? crypto.createHash("sha256").update(`${explicitDeviceId}:${userAgent}`).digest("hex").slice(0, 32)
    : crypto.createHash("sha256").update(`${ip}:${userAgent}`).digest("hex").slice(0, 32);

  return { ip, userAgent, deviceFingerprint };
}

async function deliverEmailStrict({ to, subject, html }) {
  const from = getRiderMailFrom();
  if (process.env.NODE_ENV === "test" && testEmailSender) {
    return await testEmailSender({ to, from, subject, html });
  }
  if (!isSmtpConfigured()) {
    throw new Error(
      "SMTP configuration is incomplete. Ensure SMTP_HOST, SMTP_USER, and SMTP_PASS are set."
    );
  }
  return await sendEmail({ to, from, subject, html });
}

/**
 * Generates and emails a 6-digit OTP strictly to the Rider's Admin-registered DB email
 * (or validated pending newEmail exclusively when purpose === RIDER_EMAIL_CHANGE).
 * Enforces: 60s resend cooldown, max 3 successful sends per 15m per account,
 * invalidates all prior pending challenges of the same purpose, stores only HMAC-SHA256,
 * and reports actual SMTP failures without pretending an email was sent.
 */
export async function issueRiderOtpChallenge({
  rider,
  purpose,
  bypassCooldown = false,
  isResend = false,
  activationUrl = "",
  overrideTargetEmail = null,
  actorType = "RIDER",
  actorId = null,
  req = null,
}) {
  if (!rider?._id) {
    throw createOtpHttpError(404, "RIDER_NOT_FOUND", "Rider account not found.");
  }

  const freshRider = await Rider.findById(rider._id).select("+otpSendTimestamps");
  if (!freshRider) {
    throw createOtpHttpError(404, "RIDER_NOT_FOUND", "Rider account not found.");
  }

  const isEmailChange = purpose === OTP_PURPOSE.EMAIL_CHANGE;
  const destinationEmail = isEmailChange
    ? String(overrideTargetEmail || "").trim().toLowerCase()
    : String(freshRider.email || "").trim().toLowerCase();

  if (!destinationEmail || !destinationEmail.includes("@")) {
    throw createOtpHttpError(
      400,
      "REGISTERED_EMAIL_REQUIRED",
      "A valid Admin-registered email address is required for OTP delivery."
    );
  }

  const now = new Date();
  const nowMs = now.getTime();
  const windowStartMs = nowMs - OTP_WINDOW_MS;

  // 1. Account-level 15-minute quota check (max 3 OTP sends per 15 minutes per account)
  const recentTimestamps = (freshRider.otpSendTimestamps || [])
    .map((d) => new Date(d))
    .filter((d) => !Number.isNaN(d.getTime()) && d.getTime() > windowStartMs)
    .sort((a, b) => a.getTime() - b.getTime());

  if (recentTimestamps.length >= OTP_MAX_SENDS_PER_15M) {
    const oldestRelevant = recentTimestamps[0].getTime();
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldestRelevant + OTP_WINDOW_MS - nowMs) / 1000)
    );

    await logRiderActivity({
      riderId: freshRider._id,
      actorType: "SYSTEM",
      action: "OTP_RATE_LIMITED",
      entityType: "OTP_CHALLENGE",
      entityId: freshRider.riderId,
      message: `Blocked ${purpose} OTP request: exceeded ${OTP_MAX_SENDS_PER_15M} sends per 15m for ${freshRider.riderId}.`,
      req,
    });

    throw createOtpHttpError(
      429,
      "OTP_ACCOUNT_LIMIT_EXCEEDED",
      `Too many OTP requests for this account. Try again in ${Math.ceil(retryAfterSeconds / 60)} minute(s).`,
      { retryAfterSeconds }
    );
  }

  // 2. Enforce 60-second resend cooldown per Rider + purpose:
  // - On explicit resend (`isResend: true`): enforce against latest SENT challenge (blocks OTP spam).
  // - On fresh login (`isResend: false`, LOGIN): only enforce if there is an UNVERIFIED active PENDING challenge
  //   recently sent (never block logging in from Device 2 right after Device 1 completed VERIFIED login).
  const cooldownFilter = {
    riderId: freshRider._id,
    purpose,
    deliveryStatus: "SENT",
    ...(!isResend && purpose === OTP_PURPOSE.LOGIN
      ? { status: "PENDING", expiresAt: { $gt: now } }
      : {}),
  };

  const latestSamePurpose = await RiderOtpChallenge.findOne(cooldownFilter)
    .sort({ createdAt: -1 })
    .select("createdAt lastSentAt resendCount status")
    .lean();

  if (!bypassCooldown && latestSamePurpose) {
    const sentAt = latestSamePurpose.lastSentAt || latestSamePurpose.createdAt;
    const elapsedMs = nowMs - new Date(sentAt).getTime();
    if (elapsedMs < OTP_RESEND_COOLDOWN_SECONDS * 1000) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((OTP_RESEND_COOLDOWN_SECONDS * 1000 - elapsedMs) / 1000)
      );

      await logRiderActivity({
        riderId: freshRider._id,
        actorType: "SYSTEM",
        action: "OTP_RATE_LIMITED",
        entityType: "OTP_CHALLENGE",
        entityId: freshRider.riderId,
        message: `Blocked ${purpose} OTP due to ${OTP_RESEND_COOLDOWN_SECONDS}s cooldown (${retryAfterSeconds}s remaining).`,
        req,
      });

      throw createOtpHttpError(
        429,
        "OTP_RESEND_COOLDOWN",
        `Please wait ${retryAfterSeconds} seconds before requesting another OTP.`,
        { retryAfterSeconds }
      );
    }
  }

  const nextResendCount = isResend && latestSamePurpose
    ? Number(latestSamePurpose.resendCount || 0) + 1
    : 0;

  // 3. Invalidate previously active PENDING OTP challenges for this rider & purpose when resending
  // or replacing activation/reset/email-change challenges (keeps concurrent multi-device login OTPs scoped by challengeId when not resending).
  if (isResend || purpose !== OTP_PURPOSE.LOGIN) {
    await RiderOtpChallenge.updateMany(
      {
        riderId: freshRider._id,
        purpose,
        status: "PENDING",
      },
      {
        $set: {
          status: "INVALIDATED",
          consumedAt: now,
        },
      }
    );
  }

  // 4. Generate 6-digit CSPRNG OTP & keyed HMAC-SHA256 hash
  const plainOtp = generateCryptographicOtp();
  const challengeId = `chl_${crypto.randomBytes(18).toString("hex")}`;
  const expiresAt = new Date(nowMs + OTP_EXPIRY_SECONDS * 1000);
  const otpHash = computeOtpHmacHash({
    challengeId,
    riderId: freshRider._id,
    purpose,
    otp: plainOtp,
  });

  const { ip, userAgent, deviceFingerprint } = extractRequestDeviceMeta(req);

  const challenge = new RiderOtpChallenge({
    challengeId,
    riderId: freshRider._id,
    riderCode: freshRider.riderId,
    purpose,
    targetEmail: destinationEmail,
    pendingEmail: isEmailChange ? destinationEmail : null,
    otpHash,
    status: "PENDING",
    attempts: 0,
    maxAttempts: OTP_MAX_ATTEMPTS,
    resendCount: nextResendCount,
    lastSentAt: now,
    expiresAt,
    requestIp: ip,
    userAgent,
    deviceFingerprint,
    deliveryStatus: "SENT",
  });

  // 5. Render ZUSKO branded email and deliver strictly to destinationEmail
  const expiresMinutes = Math.round(OTP_EXPIRY_SECONDS / 60);
  let subject = `ZUSKO Rider Verification OTP (${freshRider.riderId})`;
  let html = "";

  if (purpose === OTP_PURPOSE.ACTIVATION) {
    subject = `Activate Your ZUSKO Rider Account (${freshRider.riderId}) — OTP`;
    html = generateRiderActivationOtpEmail({
      name: freshRider.name,
      riderId: freshRider.riderId,
      email: destinationEmail,
      otp: plainOtp,
      activationUrl,
      expiresMinutes,
    });
  } else if (purpose === OTP_PURPOSE.LOGIN) {
    subject = `ZUSKO Rider Login Verification Code (${freshRider.riderId})`;
    html = generateRiderLoginOtpEmail({
      name: freshRider.name,
      riderId: freshRider.riderId,
      otp: plainOtp,
      expiresMinutes,
    });
  } else if (purpose === OTP_PURPOSE.EMAIL_CHANGE) {
    subject = `Verify New ZUSKO Rider Email (${freshRider.riderId})`;
    html = generateRiderEmailChangeOtpEmail({
      name: freshRider.name,
      riderId: freshRider.riderId,
      newEmail: destinationEmail,
      otp: plainOtp,
      expiresMinutes,
    });
  } else {
    subject = `ZUSKO Rider Password Recovery OTP (${freshRider.riderId})`;
    html = generateRiderPasswordResetOtpEmail({
      name: freshRider.name,
      riderId: freshRider.riderId,
      otp: plainOtp,
      expiresMinutes,
    });
  }

  try {
    await deliverEmailStrict({
      to: destinationEmail,
      subject,
      html,
    });
  } catch (mailErr) {
    challenge.status = "FAILED";
    challenge.deliveryStatus = "FAILED";
    await challenge.save().catch(() => {});

    logger.error("Rider OTP email delivery failed:", {
      riderId: freshRider.riderId,
      purpose,
      error: mailErr.message,
    });

    await logRiderActivity({
      riderId: freshRider._id,
      actorType: "SYSTEM",
      action: "OTP_FAILED",
      entityType: "OTP_CHALLENGE",
      entityId: challenge.challengeId,
      message: `${purpose} OTP email delivery failed for ${freshRider.riderId}: ${mailErr.message}`,
      req,
    });

    throw createOtpHttpError(
      502,
      "EMAIL_DELIVERY_FAILED",
      `Failed to send verification email: ${mailErr.message}`,
      {
        otpSent: false,
        deliveryStatus: "FAILED",
        emailError: mailErr.message,
      }
    );
  }

  // Only consume quota timestamp & save active challenge after confirmed delivery
  freshRider.otpSendTimestamps = [...recentTimestamps, now];
  freshRider.lastOtpSentAt = now;
  await Promise.all([freshRider.save(), challenge.save()]);

  if (process.env.NODE_ENV === "test" && testOtpObserver) {
    testOtpObserver({
      challengeId: challenge.challengeId,
      riderId: freshRider.riderId,
      targetEmail: destinationEmail,
      purpose,
      otp: plainOtp,
    });
  }

  await logRiderActivity({
    riderId: freshRider._id,
    actorType,
    actorId: actorId || freshRider._id,
    action: isResend
      ? "OTP_RESENT"
      : purpose === OTP_PURPOSE.LOGIN
      ? "LOGIN_CHALLENGE_CREATED"
      : "OTP_SENT",
    entityType: "OTP_CHALLENGE",
    entityId: challenge.challengeId,
    message: `${purpose} OTP delivered to ${maskEmailAddress(destinationEmail)}.`,
    metadata: {
      purpose,
      challengeId: challenge.challengeId,
      resendCount: nextResendCount,
    },
    req,
  });

  const resendAllowedAt = new Date(nowMs + OTP_RESEND_COOLDOWN_SECONDS * 1000);

  return {
    challengeId: challenge.challengeId,
    purpose,
    expiresAt,
    expiresInSeconds: OTP_EXPIRY_SECONDS,
    maskedEmail: maskEmailAddress(destinationEmail),
    otpSent: true,
    deliveryStatus: "SENT",
    resendEligible: recentTimestamps.length + 1 < OTP_MAX_SENDS_PER_15M,
    resendCount: nextResendCount,
    cooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
    resendAllowedAt,
  };
}

/**
 * Verifies and atomically consumes a 6-digit OTP challenge.
 * Checks purpose strictly, expiry explicitly, maxAttempts (5), and atomic one-time consumption.
 */
export async function verifyAndConsumeRiderOtp({
  rider,
  purpose,
  otp,
  challengeId = null,
  issueContinuationToken = false,
  continuationTtlMinutes = 15,
  req = null,
}) {
  const normalizedOtp = String(otp || "").trim();
  const findFilter = {
    riderId: rider._id,
    purpose,
    status: "PENDING",
  };
  if (challengeId) {
    findFilter.challengeId = String(challengeId).trim();
  }

  const challenge = await RiderOtpChallenge.findOne(findFilter)
    .select("+otpHash")
    .sort({ createdAt: -1 });

  if (!challenge && challengeId) {
    const existingAny = await RiderOtpChallenge.findOne({
      challengeId: String(challengeId).trim(),
    })
      .select("riderId purpose status expiresAt attempts maxAttempts")
      .lean();

    if (!existingAny) {
      throw createOtpHttpError(
        400,
        "OTP_CHALLENGE_NOT_FOUND",
        "Verification challenge is invalid or no longer active."
      );
    }

    if (String(existingAny.riderId) !== String(rider._id)) {
      throw createOtpHttpError(
        403,
        "OTP_CHALLENGE_MISMATCH",
        "Challenge does not belong to this rider account."
      );
    }

    if (existingAny.purpose !== purpose) {
      throw createOtpHttpError(
        403,
        "OTP_PURPOSE_MISMATCH",
        `Challenge purpose '${existingAny.purpose}' cannot be used for '${purpose}'.`
      );
    }

    if (existingAny.status === "VERIFIED") {
      throw createOtpHttpError(
        409,
        "OTP_ALREADY_USED",
        "This verification code has already been used."
      );
    }

    if (existingAny.status === "EXHAUSTED") {
      throw createOtpHttpError(
        429,
        "OTP_MAX_ATTEMPTS_EXCEEDED",
        "Maximum OTP attempts exceeded. Please request a new OTP."
      );
    }

    if (existingAny.status === "INVALIDATED") {
      throw createOtpHttpError(
        400,
        "OTP_SUPERSEDED",
        "This OTP has been invalidated because a newer OTP was requested."
      );
    }

    throw createOtpHttpError(
      400,
      "OTP_EXPIRED",
      "Verification code has expired. Please request a new OTP."
    );
  }

  if (!challenge) {
    throw createOtpHttpError(
      400,
      "OTP_NOT_FOUND",
      "No active OTP challenge found for this operation. Please request a new OTP."
    );
  }

  const now = new Date();
  if (new Date(challenge.expiresAt).getTime() <= now.getTime()) {
    await RiderOtpChallenge.updateOne(
      { _id: challenge._id, status: "PENDING" },
      { $set: { status: "EXPIRED" } }
    );
    throw createOtpHttpError(
      400,
      "OTP_EXPIRED",
      "Verification code has expired. Please request a new OTP."
    );
  }

  if (challenge.attempts >= challenge.maxAttempts) {
    await RiderOtpChallenge.updateOne(
      { _id: challenge._id, status: "PENDING" },
      { $set: { status: "EXHAUSTED" } }
    );
    throw createOtpHttpError(
      429,
      "OTP_MAX_ATTEMPTS_EXCEEDED",
      "Maximum incorrect OTP attempts reached. Please request a new OTP."
    );
  }

  const formatValid = /^\d{6}$/.test(normalizedOtp);
  const hashMatches =
    formatValid &&
    verifyOtpHmacHash({
      expectedHash: challenge.otpHash,
      challengeId: challenge.challengeId,
      riderId: rider._id,
      purpose,
      otp: normalizedOtp,
    });

  if (!hashMatches) {
    const bumped = await RiderOtpChallenge.findOneAndUpdate(
      {
        _id: challenge._id,
        status: "PENDING",
        attempts: { $lt: challenge.maxAttempts },
      },
      { $inc: { attempts: 1 } },
      { returnDocument: "after" }
    );

    const attemptsNow = bumped ? bumped.attempts : challenge.maxAttempts;
    const exhausted = attemptsNow >= challenge.maxAttempts;

    if (exhausted && bumped) {
      await RiderOtpChallenge.updateOne(
        { _id: bumped._id, status: "PENDING" },
        { $set: { status: "EXHAUSTED" } }
      );
    }

    await logRiderActivity({
      riderId: rider._id,
      actorType: "RIDER",
      actorId: rider._id,
      action: purpose === OTP_PURPOSE.LOGIN ? "LOGIN_OTP_FAILED" : "OTP_FAILED",
      entityType: "OTP_CHALLENGE",
      entityId: challenge.challengeId,
      message: exhausted
        ? `${purpose} OTP exhausted max (${challenge.maxAttempts}) attempts for ${rider.riderId}.`
        : `Incorrect ${purpose} OTP (${attemptsNow}/${challenge.maxAttempts}) for ${rider.riderId}.`,
      req,
    });

    const attemptsRemaining = Math.max(0, challenge.maxAttempts - attemptsNow);
    throw createOtpHttpError(
      exhausted ? 429 : 401,
      exhausted ? "OTP_MAX_ATTEMPTS_EXCEEDED" : "INVALID_OTP",
      exhausted
        ? "Maximum incorrect OTP attempts exceeded. Please request a new OTP."
        : `Invalid OTP. ${attemptsRemaining} attempt(s) remaining.`,
      { attemptsRemaining }
    );
  }

  let continuationToken = null;
  let continuationTokenHash = null;
  let continuationExpiresAt = null;
  if (issueContinuationToken) {
    continuationToken = crypto.randomBytes(32).toString("hex");
    continuationTokenHash = hashContinuationToken(continuationToken);
    continuationExpiresAt = new Date(
      now.getTime() + continuationTtlMinutes * 60 * 1000
    );
  }

  // Atomic one-time consumption preventing race conditions or reuse
  const consumed = await RiderOtpChallenge.findOneAndUpdate(
    {
      _id: challenge._id,
      purpose,
      status: "PENDING",
      consumedAt: null,
      expiresAt: { $gt: now },
      attempts: { $lt: challenge.maxAttempts },
    },
    {
      $set: {
        status: "VERIFIED",
        consumedAt: now,
        ...(continuationTokenHash
          ? { continuationTokenHash, continuationExpiresAt }
          : {}),
      },
    },
    { returnDocument: "after" }
  );

  if (!consumed) {
    throw createOtpHttpError(
      409,
      "OTP_ALREADY_USED",
      "OTP has already been consumed or expired concurrently."
    );
  }

  await logRiderActivity({
    riderId: rider._id,
    actorType: "RIDER",
    actorId: rider._id,
    action: purpose === OTP_PURPOSE.LOGIN ? "LOGIN_OTP_VERIFIED" : "OTP_VERIFIED",
    entityType: "OTP_CHALLENGE",
    entityId: consumed.challengeId,
    message: `${purpose} OTP verified and consumed for ${rider.riderId}.`,
    req,
  });

  return {
    challenge: consumed,
    continuationToken,
    continuationExpiresAt,
  };
}
