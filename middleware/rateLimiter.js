import rateLimit from "express-rate-limit";
import jwt from "jsonwebtoken";
import { getTrustedClientIp } from "../utils/clientIp.js";

const parseEnvInt = (val, defaultVal) => {
  const parsed = parseInt(val, 10);
  return Number.isNaN(parsed) || parsed <= 0 ? defaultVal : parsed;
};

const getClientIp = (req) => getTrustedClientIp(req);

function resolveGeneralApiKey(req) {
  const path = req.path || req.originalUrl || "";
  if (path.startsWith("/rider") && !path.startsWith("/rider/auth")) {
    const authHeader = req.headers?.authorization || "";
    if (authHeader.startsWith("Bearer ")) {
      const token = authHeader.slice(7).trim();
      const secret = process.env.RIDER_JWT_SECRET || process.env.JWT_SECRET;
      if (token && secret) {
        try {
          const decoded = jwt.verify(token, secret, {
            issuer: "zusko-api",
            audience: "zusko-rider",
          });
          if (decoded?.id && decoded?.tokenType === "rider_access") {
            return `rider:${String(decoded.id)}`;
          }
        } catch {
          // Fall back to trusted IP key on expired/invalid tokens
        }
      }
    }
  }
  return getClientIp(req);
}

// General API Rate Limiter
// Scaled for production traffic with burst headroom and per-rider isolation on authenticated endpoints
export const generalLimiter = rateLimit({
  windowMs: parseEnvInt(process.env.RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000), // 15 mins default
  max: parseEnvInt(process.env.RATE_LIMIT_MAX, 1000), // 1000 requests per 15 min per identity/IP default
  keyGenerator: resolveGeneralApiKey,
  validate: false,
  handler: (req, res, _next, options) => {
    const resetTime = req.rateLimit?.resetTime
      ? new Date(req.rateLimit.resetTime).getTime()
      : Date.now() + options.windowMs;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((resetTime - Date.now()) / 1000)
    );
    res.setHeader("Retry-After", String(retryAfterSeconds));
    return res.status(options.statusCode || 429).json({
      success: false,
      code: "RATE_LIMIT_EXCEEDED",
      message: "Too many requests from this network. Please try again in a few moments.",
      retryAfterSeconds,
    });
  },
  standardHeaders: true,
  legacyHeaders: false,
  // Never rate-limit monitoring, health probes, CORS preflights, or dedicated Rider auth endpoints (which use their own multi-scope limiters)
  skip: (req) => {
    const path = req.path || req.originalUrl || "";
    return (
      req.method === "OPTIONS" ||
      path === "/health" ||
      path === "/api/health" ||
      path === "/version" ||
      path.endsWith("/health") ||
      path.startsWith("/rider/auth")
    );
  },
});

// Authentication IP-level rate limiter (Customer /auth routes)
// Secondary line of defense behind redisRateLimiter (which tracks per-email/IP)
export const authLimiter = rateLimit({
  windowMs: parseEnvInt(process.env.AUTH_LIMIT_WINDOW_MS, 15 * 60 * 1000),
  max: parseEnvInt(process.env.AUTH_LIMIT_MAX, 25), // 25 attempts per 15 minutes per IP
  keyGenerator: getClientIp,
  validate: false,
  handler: (req, res, _next, options) => {
    const resetTime = req.rateLimit?.resetTime
      ? new Date(req.rateLimit.resetTime).getTime()
      : Date.now() + options.windowMs;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((resetTime - Date.now()) / 1000)
    );
    res.setHeader("Retry-After", String(retryAfterSeconds));
    return res.status(options.statusCode || 429).json({
      success: false,
      code: "AUTH_IP_RATE_LIMITED",
      message: "Too many authentication attempts from this IP. Please try again after 15 minutes.",
      retryAfterSeconds,
    });
  },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === "OPTIONS",
});
