import express from "express";
import { createRedisRateLimiter } from "../middleware/redisRateLimiter.js";
import {
  requireRiderAuth,
  verifyRiderCsrf,
  extractRequestedSessionId,
} from "../middleware/riderAuth.middleware.js";
import { getTrustedClientIp } from "../utils/clientIp.js";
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

function resolveIdentifierKey(req) {
  return String(
    req.body?.email || req.body?.identifier || req.body?.riderId || ""
  )
    .trim()
    .toLowerCase();
}

function resolveChallengeKey(req) {
  return String(req.body?.challengeId || "").trim();
}

// A. Account-level login limiter (Rider A never affects Rider B)
const riderLoginAccountLimiter = createRedisRateLimiter({
  prefix: "rl:rider:login:acct",
  windowSeconds: 10 * 60,
  max: 15,
  code: "LOGIN_ACCOUNT_RATE_LIMITED",
  message: "Too many login attempts for this account. Please try again later.",
  keyGenerator: (req) => {
    const id = resolveIdentifierKey(req);
    return id ? `acct:${id}` : `ip:${getTrustedClientIp(req)}`;
  },
});

// B. IP-level login abuse limiter (generous ceiling for shared depot Wi-Fi / CGNAT)
const riderLoginIpLimiter = createRedisRateLimiter({
  prefix: "rl:rider:login:ip",
  windowSeconds: 15 * 60,
  max: 100,
  code: "LOGIN_IP_RATE_LIMITED",
  message: "Too many login requests from this network. Please wait before trying again.",
  keyGenerator: (req) => getTrustedClientIp(req),
});

// D. OTP request / resend limiter scoped by purpose + Rider/challenge (and separate generous IP guard)
const createOtpRequestAccountLimiter = (purposeScope) =>
  createRedisRateLimiter({
    prefix: `rl:rider:otp:acct:${purposeScope}`,
    windowSeconds: 15 * 60,
    max: 15,
    code: "OTP_ACCOUNT_RATE_LIMITED",
    message: "Too many verification code requests for this account. Please wait and try again.",
    keyGenerator: (req) => {
      const ch = resolveChallengeKey(req);
      if (ch) return `chl:${ch}`;
      const id = resolveIdentifierKey(req);
      if (id) return `acct:${id}`;
      return `ip:${getTrustedClientIp(req)}`;
    },
  });

const riderOtpActivationLimiter = createOtpRequestAccountLimiter("activation");
const riderOtpLoginResendLimiter = createOtpRequestAccountLimiter("login");
const riderOtpRecoveryLimiter = createOtpRequestAccountLimiter("recovery");

const riderOtpSendIpLimiter = createRedisRateLimiter({
  prefix: "rl:rider:otp:ip",
  windowSeconds: 15 * 60,
  max: 120,
  code: "OTP_IP_RATE_LIMITED",
  message: "Too many verification requests from this network. Please try again later.",
  keyGenerator: (req) => getTrustedClientIp(req),
});

// C & E. Verification attempt limiter scoped strictly per challengeId (or normalized account),
// plus high-ceiling IP abuse protection so Rider A's wrong OTP attempts never block Rider B.
const riderOtpVerifyChallengeLimiter = createRedisRateLimiter({
  prefix: "rl:rider:otp:verify:chl",
  windowSeconds: 15 * 60,
  max: 12,
  code: "OTP_VERIFY_CHALLENGE_RATE_LIMITED",
  message: "Too many OTP verification attempts for this challenge. Please request a new OTP.",
  keyGenerator: (req) => {
    const ch = resolveChallengeKey(req);
    if (ch) return `chl:${ch}`;
    const id = resolveIdentifierKey(req);
    if (id) return `acct:${id}`;
    return `ip:${getTrustedClientIp(req)}`;
  },
});

const riderOtpVerifyIpLimiter = createRedisRateLimiter({
  prefix: "rl:rider:otp:verify:ip",
  windowSeconds: 15 * 60,
  max: 150,
  code: "OTP_VERIFY_IP_RATE_LIMITED",
  message: "Too many OTP verification attempts from this network. Please try again later.",
  keyGenerator: (req) => getTrustedClientIp(req),
});

// Session-scoped refresh limiter (one Rider/session refreshing never blocks others)
const riderRefreshLimiter = createRedisRateLimiter({
  prefix: "rl:rider:refresh",
  windowSeconds: 15 * 60,
  max: 120,
  code: "REFRESH_RATE_LIMITED",
  message: "Too many session refresh requests. Please wait a moment and retry.",
  keyGenerator: (req) => {
    const sid = extractRequestedSessionId(req);
    return sid ? `sess:${sid}` : `ip:${getTrustedClientIp(req)}`;
  },
});

// Stage A: First-Time Activation (Email OTP -> emailVerified -> Argon2id Password)
router.post("/activate/send-otp", riderOtpSendIpLimiter, riderOtpActivationLimiter, sendActivationOtp);
router.post("/activate/resend-otp", riderOtpSendIpLimiter, riderOtpActivationLimiter, resendActivationOtp);
router.post("/activate/verify-otp", riderOtpVerifyIpLimiter, riderOtpVerifyChallengeLimiter, verifyActivationOtp);
router.post("/activate/set-password", riderOtpVerifyIpLimiter, riderOtpVerifyChallengeLimiter, completeRiderActivation);
router.post("/activation/send-otp", riderOtpSendIpLimiter, riderOtpActivationLimiter, sendActivationOtp);
router.post("/activation/verify-otp", riderOtpVerifyIpLimiter, riderOtpVerifyChallengeLimiter, verifyActivationOtp);
router.post("/activation/resend-otp", riderOtpSendIpLimiter, riderOtpActivationLimiter, resendActivationOtp);
router.post("/activation/complete", riderOtpVerifyIpLimiter, riderOtpVerifyChallengeLimiter, completeRiderActivation);
router.post("/activate", riderOtpVerifyIpLimiter, riderOtpVerifyChallengeLimiter, activateRiderAccount);

// Stage B: Mandatory 2-Step Login (Password -> Challenge + Email OTP -> Tokens)
router.post("/login", riderLoginIpLimiter, riderLoginAccountLimiter, loginRider);
router.post("/login/verify-otp", riderOtpVerifyIpLimiter, riderOtpVerifyChallengeLimiter, verifyLoginOtp);
router.post("/login/resend-otp", riderOtpSendIpLimiter, riderOtpLoginResendLimiter, resendLoginOtp);

// Token Lifecycle
router.post("/refresh", riderRefreshLimiter, verifyRiderCsrf, refreshRiderSession);
router.post("/logout", verifyRiderCsrf, logoutRider);

// Stage C: Password Recovery via Registered Email OTP
router.post("/forgot-password", riderOtpSendIpLimiter, riderOtpRecoveryLimiter, forgotRiderPassword);
router.post("/forgot-password/resend-otp", riderOtpSendIpLimiter, riderOtpRecoveryLimiter, forgotRiderPassword);
router.post("/forgot-password/verify-otp", riderOtpVerifyIpLimiter, riderOtpVerifyChallengeLimiter, verifyPasswordRecoveryOtp);
router.post("/reset-password", riderOtpVerifyIpLimiter, riderOtpVerifyChallengeLimiter, resetRiderPasswordWithToken);

// Authenticated Rider account endpoints
router.get("/me", requireRiderAuth, getRiderMe);
router.get("/sessions", requireRiderAuth, listRiderSessions);
router.delete("/sessions/:sessionId", requireRiderAuth, revokeRiderSessionById);
router.post("/change-password", requireRiderAuth, changeRiderPassword);
router.post("/logout-all", requireRiderAuth, logoutAllRiderSessions);

export default router;
