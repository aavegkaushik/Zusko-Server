import express from "express";
import { createRedisRateLimiter } from "../middleware/redisRateLimiter.js";
import {
  requireRiderAuth,
  verifyRiderCsrf,
} from "../middleware/riderAuth.middleware.js";
import { extractRequestDeviceMeta } from "../services/riderOtpService.js";
import {
  sendActivationOtp,
  verifyActivationOtp,
  resendActivationOtp,
  completeRiderActivation,
  activateRiderAccount,
  loginRider,
  verifyLoginOtp,
  resendLoginOtp,
  refreshRiderSession,
  logoutRider,
  logoutAllRiderSessions,
  changeRiderPassword,
  forgotRiderPassword,
  verifyPasswordRecoveryOtp,
  resetRiderPasswordWithToken,
  getRiderMe,
  listRiderSessions,
  revokeRiderSessionById,
} from "../controllers/riderAuth.controller.js";

const router = express.Router();

const riderLoginLimiter = createRedisRateLimiter({
  prefix: "rl:rider:login",
  windowSeconds: 10 * 60,
  max: 20,
  message: "Too many login attempts. Please wait 10 minutes before trying again.",
  keyGenerator: (req) => {
    const id = String(
      req.body?.email || req.body?.identifier || req.body?.riderId || ""
    )
      .trim()
      .toLowerCase();
    return `${req.ip || "ip"}:${id || "anon"}`;
  },
});

const riderOtpIpDeviceLimiter = createRedisRateLimiter({
  prefix: "rl:rider:otp:ipdev",
  windowSeconds: 15 * 60,
  max: 25,
  message: "Too many verification requests from this IP/device. Please try again later.",
  keyGenerator: (req) => {
    const { ip, deviceFingerprint } = extractRequestDeviceMeta(req);
    return `${ip || "ip"}:${deviceFingerprint}`;
  },
});

const riderOtpVerifyLimiter = createRedisRateLimiter({
  prefix: "rl:rider:otp:verify",
  windowSeconds: 15 * 60,
  max: 30,
  message: "Too many OTP verification attempts from this network.",
  keyGenerator: (req) => {
    const { ip, deviceFingerprint } = extractRequestDeviceMeta(req);
    return `${ip || "ip"}:${deviceFingerprint}`;
  },
});

// Stage A: First-Time Activation (Email OTP -> emailVerified -> Argon2id Password)
router.post("/activate/send-otp", riderOtpIpDeviceLimiter, sendActivationOtp);
router.post("/activate/resend-otp", riderOtpIpDeviceLimiter, resendActivationOtp);
router.post("/activate/verify-otp", riderOtpVerifyLimiter, verifyActivationOtp);
router.post("/activate/set-password", riderOtpVerifyLimiter, completeRiderActivation);
router.post("/activation/send-otp", riderOtpIpDeviceLimiter, sendActivationOtp);
router.post("/activation/verify-otp", riderOtpVerifyLimiter, verifyActivationOtp);
router.post("/activation/resend-otp", riderOtpIpDeviceLimiter, resendActivationOtp);
router.post("/activation/complete", riderOtpVerifyLimiter, completeRiderActivation);
router.post("/activate", riderOtpVerifyLimiter, activateRiderAccount);

// Stage B: Mandatory 2-Step Login (Password -> Challenge + Email OTP -> Tokens)
router.post("/login", riderLoginLimiter, riderOtpIpDeviceLimiter, loginRider);
router.post("/login/verify-otp", riderOtpVerifyLimiter, verifyLoginOtp);
router.post("/login/resend-otp", riderOtpIpDeviceLimiter, resendLoginOtp);

// Token Lifecycle
router.post("/refresh", verifyRiderCsrf, refreshRiderSession);
router.post("/logout", verifyRiderCsrf, logoutRider);

// Stage C: Password Recovery via Registered Email OTP
router.post("/forgot-password", riderOtpIpDeviceLimiter, forgotRiderPassword);
router.post("/forgot-password/resend-otp", riderOtpIpDeviceLimiter, forgotRiderPassword);
router.post("/forgot-password/verify-otp", riderOtpVerifyLimiter, verifyPasswordRecoveryOtp);
router.post("/reset-password", riderOtpVerifyLimiter, resetRiderPasswordWithToken);

// Authenticated Rider account endpoints
router.get("/me", requireRiderAuth, getRiderMe);
router.get("/sessions", requireRiderAuth, listRiderSessions);
router.delete("/sessions/:sessionId", requireRiderAuth, revokeRiderSessionById);
router.post("/change-password", requireRiderAuth, changeRiderPassword);
router.post("/logout-all", requireRiderAuth, logoutAllRiderSessions);

export default router;
