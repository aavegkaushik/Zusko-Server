import logger from "../utils/logger.js";
import { getDOSql, isCloudflareWorker } from "../utils/runtime.js";
import { getTrustedClientIp } from "../utils/clientIp.js";

// In-memory fallback map for Node.js tests / non-DO runtimes
const memoryFallbackStore = new Map();
let rlWriteCounter = 0;

function sweepExpiredMemoryKeys(now = Date.now()) {
  for (const [key, record] of memoryFallbackStore.entries()) {
    if (record.resetTime <= now) {
      memoryFallbackStore.delete(key);
    }
  }
}

// Periodic cleanup in long-lived Node servers only (Workers forbid global timers)
if (!isCloudflareWorker()) {
  const timer = setInterval(() => {
    sweepExpiredMemoryKeys();
  }, 60000);
  if (timer.unref) timer.unref();
}

const resolveClientIp = (req) => getTrustedClientIp(req);

function incrementDurableRateLimit(sql, key, windowSeconds) {
  const now = Date.now();
  const windowMs = Math.max(1, Number(windowSeconds)) * 1000;
  const rows = [
    ...sql.exec("SELECT count, reset_at FROM rate_limits WHERE rl_key = ?", key),
  ];

  let count = 1;
  let resetAt = now + windowMs;

  if (!rows.length || Number(rows[0].reset_at) <= now) {
    sql.exec(
      "INSERT OR REPLACE INTO rate_limits (rl_key, count, reset_at) VALUES (?, 1, ?)",
      key,
      resetAt
    );
  } else {
    count = Number(rows[0].count || 0) + 1;
    resetAt = Number(rows[0].reset_at);
    sql.exec("UPDATE rate_limits SET count = ? WHERE rl_key = ?", count, key);
  }

  rlWriteCounter += 1;
  if (rlWriteCounter % 50 === 0) {
    sql.exec("DELETE FROM rate_limits WHERE reset_at <= ?", now);
  }

  return { count, resetAt };
}

/**
 * Creates a distributed rate limiter middleware backed by Durable Object SQLite
 * inside Cloudflare Workers, with an in-memory fallback for Node/test runtimes.
 */
export const createRedisRateLimiter = ({
  prefix = "ratelimit",
  windowSeconds = 60,
  max = 60,
  code = "RATE_LIMIT_EXCEEDED",
  message = "Too many requests. Please try again later.",
  keyGenerator = resolveClientIp,
  skip = null,
}) => {
  return async (req, res, next) => {
    try {
      if (typeof skip === "function" && skip(req)) {
        return next();
      }

      const identifier = keyGenerator(req);
      const key = `${prefix}:${identifier}`;
      const sql = getDOSql();

      if (sql) {
        const { count, resetAt } = incrementDurableRateLimit(sql, key, windowSeconds);
        const resetEpochSec = Math.ceil(resetAt / 1000);
        const retryAfterSeconds = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
        res.setHeader("X-RateLimit-Limit", max);
        res.setHeader("X-RateLimit-Remaining", Math.max(0, max - count));
        res.setHeader("X-RateLimit-Reset", resetEpochSec);

        if (count > max) {
          logger.warn(`DO rate limit exceeded for ${key}: ${count}/${max}`);
          res.setHeader("Retry-After", String(retryAfterSeconds));
          return res.status(429).json({
            success: false,
            code,
            message,
            retryAfterSeconds,
          });
        }
        return next();
      }

      // Node/test in-memory fallback
      const now = Date.now();
      if (memoryFallbackStore.size > 250) {
        sweepExpiredMemoryKeys(now);
      }
      const existing = memoryFallbackStore.get(key);

      if (!existing || existing.resetTime <= now) {
        const resetTime = now + windowSeconds * 1000;
        memoryFallbackStore.set(key, {
          count: 1,
          resetTime,
        });
        res.setHeader("X-RateLimit-Limit", max);
        res.setHeader("X-RateLimit-Remaining", Math.max(0, max - 1));
        res.setHeader("X-RateLimit-Reset", Math.ceil(resetTime / 1000));
        return next();
      }

      existing.count += 1;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((existing.resetTime - now) / 1000)
      );
      res.setHeader("X-RateLimit-Limit", max);
      res.setHeader("X-RateLimit-Remaining", Math.max(0, max - existing.count));
      res.setHeader("X-RateLimit-Reset", Math.ceil(existing.resetTime / 1000));

      if (existing.count > max) {
        logger.warn(
          `Rate limit (memory fallback) exceeded for ${key}: ${existing.count}/${max}`
        );
        res.setHeader("Retry-After", String(retryAfterSeconds));
        return res.status(429).json({
          success: false,
          code,
          message,
          retryAfterSeconds,
        });
      }

      return next();
    } catch (err) {
      logger.warn(`Rate limiter error (${prefix}): ${err.message}. Permitting request.`);
      return next();
    }
  };
};

// Pre-configured rate limiters for customer abuse-prone endpoints:
export const otpSendLimiter = createRedisRateLimiter({
  prefix: "rl:otp:send",
  windowSeconds: 10 * 60,
  max: 5,
  message: "Too many OTP requests. Please wait a few minutes before trying again.",
  keyGenerator: (req) => {
    const email = (req.body?.email || "").toLowerCase().trim();
    const ip = resolveClientIp(req);
    return email ? `email:${email}` : `ip:${ip}`;
  },
});

export const authLoginLimiter = createRedisRateLimiter({
  prefix: "rl:auth:login",
  windowSeconds: 10 * 60,
  max: 10,
  message: "Too many login attempts. Please try again after 10 minutes.",
  keyGenerator: (req) => {
    const email = (req.body?.email || "").toLowerCase().trim();
    const ip = resolveClientIp(req);
    return email ? `email:${email}` : `ip:${ip}`;
  },
});

export const paymentLimiter = createRedisRateLimiter({
  prefix: "rl:payment",
  windowSeconds: 60,
  max: 20,
  message: "Payment request limit reached. Please wait a moment before trying again.",
  keyGenerator: (req) => req.user?._id?.toString() || resolveClientIp(req),
});
