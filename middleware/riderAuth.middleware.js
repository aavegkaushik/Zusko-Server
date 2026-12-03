import crypto from "crypto";
import jwt from "jsonwebtoken";
import Rider from "../models/Rider.js";
import RiderSession from "../models/RiderSession.js";
import User from "../models/user.model.js";
import Vendor from "../models/Vendor.js";
import logger from "../utils/logger.js";
import { isCloudflareWorker } from "../utils/runtime.js";

// =========================================================
// PASSWORD HASHING (DUAL: ARGON2ID ON NODE EC2 + PBKDF2-SHA256 ON CLOUDFLARE WORKERS)
// =========================================================

export const ARGON2_OPTIONS = {
  memoryCost: 65536, // 64 MiB (Node EC2 only)
  timeCost: 3,
  parallelism: 1,
};

const PBKDF2_ITERATIONS = 100000;
const PBKDF2_KEYLEN = 32;

let cachedNodeArgon2 = undefined;

async function getNodeArgon2() {
  if (isCloudflareWorker()) return null;
  if (cachedNodeArgon2 !== undefined) return cachedNodeArgon2;
  try {
    // Non-literal specifier ensures Wrangler/esbuild does not bundle native .node addon into Workers
    const pkgName = ["arg", "on2"].join("");
    const mod = await import(/* webpackIgnore: true */ pkgName);
    cachedNodeArgon2 = mod?.default || mod;
  } catch {
    cachedNodeArgon2 = null;
  }
  return cachedNodeArgon2;
}

async function hashPasswordPbkdf2(plainPassword) {
  const subtle = globalThis.crypto?.subtle || crypto.webcrypto?.subtle;
  const saltBytes = crypto.randomBytes(16);
  const enc = new TextEncoder();

  if (subtle) {
    const keyMaterial = await subtle.importKey(
      "raw",
      enc.encode(String(plainPassword)),
      { name: "PBKDF2" },
      false,
      ["deriveBits"]
    );
    const derived = await subtle.deriveBits(
      {
        name: "PBKDF2",
        salt: saltBytes,
        iterations: PBKDF2_ITERATIONS,
        hash: "SHA-256",
      },
      keyMaterial,
      PBKDF2_KEYLEN * 8
    );
    const hashB64 = Buffer.from(derived).toString("base64");
    const saltB64 = saltBytes.toString("base64");
    return `$pbkdf2-sha256$${PBKDF2_ITERATIONS}$${saltB64}$${hashB64}`;
  }

  return await new Promise((resolve, reject) => {
    crypto.pbkdf2(
      String(plainPassword),
      saltBytes,
      PBKDF2_ITERATIONS,
      PBKDF2_KEYLEN,
      "sha256",
      (err, derivedKey) => {
        if (err) return reject(err);
        resolve(
          `$pbkdf2-sha256$${PBKDF2_ITERATIONS}$${saltBytes.toString("base64")}$${derivedKey.toString("base64")}`
        );
      }
    );
  });
}

async function verifyPasswordPbkdf2(storedHash, plainPassword) {
  const parts = String(storedHash || "").split("$");
  // Expected: ["", "pbkdf2-sha256", "<iterations>", "<saltB64>", "<hashB64>"]
  if (parts.length !== 5 || parts[1] !== "pbkdf2-sha256") return false;
  const iterations = Number(parts[2]);
  if (!Number.isFinite(iterations) || iterations < 10000 || iterations > 600000) return false;
  const saltBytes = Buffer.from(parts[3], "base64");
  const expectedBytes = Buffer.from(parts[4], "base64");
  if (!saltBytes.length || !expectedBytes.length) return false;

  const subtle = globalThis.crypto?.subtle || crypto.webcrypto?.subtle;
  let actualBytes;
  if (subtle) {
    const enc = new TextEncoder();
    const keyMaterial = await subtle.importKey(
      "raw",
      enc.encode(String(plainPassword)),
      { name: "PBKDF2" },
      false,
      ["deriveBits"]
    );
    const derived = await subtle.deriveBits(
      {
        name: "PBKDF2",
        salt: saltBytes,
        iterations,
        hash: "SHA-256",
      },
      keyMaterial,
      expectedBytes.length * 8
    );
    actualBytes = Buffer.from(derived);
  } else {
    actualBytes = await new Promise((resolve, reject) => {
      crypto.pbkdf2(
        String(plainPassword),
        saltBytes,
        iterations,
        expectedBytes.length,
        "sha256",
        (err, dk) => (err ? reject(err) : resolve(dk))
      );
    });
  }

  if (actualBytes.length !== expectedBytes.length) return false;
  return crypto.timingSafeEqual(actualBytes, expectedBytes);
}

export async function hashPasswordArgon2id(plainPassword) {
  if (!isCloudflareWorker()) {
    const argon2Lib = await getNodeArgon2();
    if (argon2Lib) {
      return argon2Lib.hash(String(plainPassword), {
        ...ARGON2_OPTIONS,
        type: argon2Lib.argon2id,
      });
    }
  }
  return hashPasswordPbkdf2(plainPassword);
}

export async function verifyPasswordArgon2id(hash, plainPassword) {
  if (!hash || !plainPassword) return false;
  const rawHash = String(hash);

  if (rawHash.startsWith("$pbkdf2-sha256$")) {
    try {
      return await verifyPasswordPbkdf2(rawHash, plainPassword);
    } catch {
      return false;
    }
  }

  if (rawHash.startsWith("$argon2")) {
    if (isCloudflareWorker()) {
      logger.warn(
        "Legacy $argon2id$ hash encountered in Cloudflare Workers isolate; user must reset password once to upgrade to PBKDF2-SHA256."
      );
      return false;
    }
    try {
      const argon2Lib = await getNodeArgon2();
      if (!argon2Lib) return false;
      return await argon2Lib.verify(rawHash, String(plainPassword));
    } catch {
      return false;
    }
  }

  return false;
}

// =========================================================
// CRYPTOGRAPHIC TOKEN & COOKIE HELPERS
// =========================================================

export function generateOpaqueToken(bytes = 48) {
  return crypto.randomBytes(bytes).toString("hex");
}

export function hashOpaqueToken(rawToken) {
  return crypto
    .createHash("sha256")
    .update(String(rawToken || ""))
    .digest("hex");
}

export function validatePasswordStrength(password) {
  if (!password || typeof password !== "string") {
    return { valid: false, message: "Password is required." };
  }
  if (password.length < 8) {
    return {
      valid: false,
      message: "Password must be at least 8 characters long.",
    };
  }
  if (password.length > 128) {
    return {
      valid: false,
      message: "Password must not exceed 128 characters.",
    };
  }
  if (!/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/[0-9]/.test(password)) {
    return {
      valid: false,
      message:
        "Password must include at least one uppercase letter, one lowercase letter, and one digit.",
    };
  }
  return { valid: true };
}

export const RIDER_REFRESH_COOKIE_NAME = "zusko_rider_refresh";
export const RIDER_CSRF_COOKIE_NAME = "zusko_rider_csrf";

function getCookieBaseConfig(req) {
  const isProd = process.env.NODE_ENV === "production";
  const isHttps =
    req?.secure ||
    req?.headers?.["x-forwarded-proto"] === "https" ||
    isProd;

  // For api.zusko.in & rider.zusko.in, ".zusko.in" shares cookies cleanly across subdomains
  const domain =
    process.env.RIDER_COOKIE_DOMAIN ||
    (isProd && process.env.COOKIE_SHARED_DOMAIN !== "false"
      ? ".zusko.in"
      : undefined);

  const sameSite = process.env.RIDER_COOKIE_SAMESITE || (isHttps ? "lax" : "lax");

  return {
    secure: Boolean(isHttps || sameSite === "none"),
    sameSite,
    ...(domain ? { domain } : {}),
  };
}

export function setRiderAuthCookies(req, res, refreshToken, csrfToken, refreshExpiresAt) {
  const base = getCookieBaseConfig(req);
  const maxAgeMs = Math.max(0, new Date(refreshExpiresAt).getTime() - Date.now());

  res.cookie(RIDER_REFRESH_COOKIE_NAME, refreshToken, {
    ...base,
    httpOnly: true,
    path: "/api/rider/auth",
    maxAge: maxAgeMs,
  });

  res.cookie(RIDER_CSRF_COOKIE_NAME, csrfToken, {
    ...base,
    httpOnly: false, // Readable by rider.zusko.in SPA to attach x-csrf-token header
    path: "/api/rider",
    maxAge: maxAgeMs,
  });
}

export function clearRiderAuthCookies(req, res) {
  const base = getCookieBaseConfig(req);
  res.clearCookie(RIDER_REFRESH_COOKIE_NAME, {
    ...base,
    httpOnly: true,
    path: "/api/rider/auth",
  });
  res.clearCookie(RIDER_CSRF_COOKIE_NAME, {
    ...base,
    httpOnly: false,
    path: "/api/rider",
  });
}

// =========================================================
// JWT ISSUANCE & VERIFICATION
// =========================================================

export function getRiderJwtSecret() {
  const secret = process.env.RIDER_JWT_SECRET || process.env.JWT_SECRET;
  if (!secret) {
    throw new Error("JWT secret is not configured for Rider authentication.");
  }
  return secret;
}

export function issueRiderAccessToken(rider, sessionId) {
  const expiresIn = process.env.RIDER_ACCESS_TOKEN_EXPIRY || "12m";
  return jwt.sign(
    {
      id: String(rider._id),
      riderId: rider.riderId,
      role: "RIDER",
      tokenType: "rider_access",
      tokenVersion: Number(rider.tokenVersion || 0),
      sessionId,
    },
    getRiderJwtSecret(),
    {
      expiresIn,
      issuer: "zusko-api",
      audience: "zusko-rider",
    }
  );
}

// =========================================================
// MIDDLEWARES:
// - requireRiderAuth
// - requireActiveRider
// - requireAdminAuth
// - requireRole
// - verifyRiderCsrf
// =========================================================

/**
 * Authenticates Rider strictly using Bearer access JWT (type: "rider_access").
 * Checks Rider existence, active/non-suspended status, tokenVersion, and optional session revocation.
 */
export async function requireRiderAuth(req, res, next) {
  try {
    const authHeader = req.headers?.authorization || "";
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        code: "RIDER_AUTH_REQUIRED",
        message: "Rider authorization bearer token is required.",
      });
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      return res.status(401).json({
        success: false,
        code: "RIDER_AUTH_REQUIRED",
        message: "Rider authorization token missing.",
      });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, getRiderJwtSecret(), {
        issuer: "zusko-api",
        audience: "zusko-rider",
      });
    } catch (err) {
      return res.status(401).json({
        success: false,
        code: err.name === "TokenExpiredError" ? "ACCESS_TOKEN_EXPIRED" : "INVALID_TOKEN",
        message:
          err.name === "TokenExpiredError"
            ? "Access token expired. Please refresh your session."
            : "Invalid rider access token.",
      });
    }

    if (decoded.tokenType !== "rider_access" || decoded.role !== "RIDER") {
      return res.status(403).json({
        success: false,
        code: "FORBIDDEN_TOKEN_SCOPE",
        message: "Invalid token type for rider endpoint.",
      });
    }

    const rider = await Rider.findById(decoded.id).select(
      "+tokenVersion +mustChangePassword"
    );

    if (!rider) {
      return res.status(401).json({
        success: false,
        code: "RIDER_NOT_FOUND",
        message: "Rider account no longer exists.",
      });
    }

    // Immediate termination for suspended / deactivated accounts
    if (!rider.isActive || rider.accountStatus === "DEACTIVATED" || rider.accountStatus === "SUSPENDED") {
      return res.status(403).json({
        success: false,
        code: "RIDER_ACCOUNT_INACTIVE",
        message: `Account is ${rider.accountStatus.toLowerCase()}. Access denied.`,
      });
    }

    if (rider.adminApproved === false || rider.accountStatus === "PENDING_APPROVAL") {
      return res.status(403).json({
        success: false,
        code: "ADMIN_APPROVAL_REQUIRED",
        message: "Rider account is awaiting final Admin approval.",
      });
    }

    if (!rider.emailVerified) {
      return res.status(403).json({
        success: false,
        code: "EMAIL_NOT_VERIFIED",
        message: "Registered email verification is required.",
      });
    }

    if (rider.accountStatus !== "ACTIVE") {
      return res.status(403).json({
        success: false,
        code: "RIDER_ACCOUNT_NOT_ACTIVE",
        message: "Account activation is required before accessing this resource.",
      });
    }

    if (Number(rider.tokenVersion || 0) !== Number(decoded.tokenVersion ?? -1)) {
      return res.status(401).json({
        success: false,
        code: "SESSION_REVOKED",
        message: "Session has been revoked. Please log in again.",
      });
    }

    // Verify backing session if sessionId is embedded
    if (decoded.sessionId) {
      const activeSession = await RiderSession.findOne({
        sessionId: decoded.sessionId,
        riderId: rider._id,
        isRevoked: false,
        expiresAt: { $gt: new Date() },
      })
        .select("_id sessionId isRevoked")
        .lean();

      if (!activeSession) {
        return res.status(401).json({
          success: false,
          code: "SESSION_INVALIDATED",
          message: "Session invalidated or expired. Please log in again.",
        });
      }
    }

    req.rider = rider;
    req.riderSessionId = decoded.sessionId || null;
    req.user = {
      id: String(rider._id),
      riderId: rider.riderId,
      role: "RIDER",
    };

    next();
  } catch (err) {
    logger.error("requireRiderAuth error:", { message: err.message });
    return res.status(500).json({
      success: false,
      message: "Authentication error.",
    });
  }
}

/**
 * Enforces active operational state and password compliance on operational rider routes.
 * Blocks requests when mustChangePassword is true.
 */
export function requireActiveRider(req, res, next) {
  const rider = req.rider;
  if (!rider) {
    return res.status(401).json({
      success: false,
      message: "Rider authentication required.",
    });
  }

  if (!rider.isActive || rider.accountStatus !== "ACTIVE") {
    return res.status(403).json({
      success: false,
      code: "RIDER_ACCOUNT_INACTIVE",
      message: "Rider account is inactive or suspended.",
    });
  }

  if (rider.mustChangePassword) {
    return res.status(403).json({
      success: false,
      code: "PASSWORD_CHANGE_REQUIRED",
      message: "You must change your temporary password before continuing.",
    });
  }

  next();
}

/**
 * Authenticates Admin/Operations requests using existing Admin/Vendor JWTs
 * (supports Vendor Dashboard JWTs AND Admin User JWTs cleanly without breaking existing routes).
 */
export async function requireAdminAuth(req, res, next) {
  try {
    const authHeader = req.headers?.authorization || "";
    if (!authHeader) {
      return res.status(401).json({
        success: false,
        code: "ADMIN_AUTH_REQUIRED",
        message: "Authorization token required.",
      });
    }

    const token = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : authHeader.trim();

    if (!token) {
      return res.status(401).json({
        success: false,
        code: "ADMIN_AUTH_REQUIRED",
        message: "Authorization token missing.",
      });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (err) {
      return res.status(401).json({
        success: false,
        code: err.name === "TokenExpiredError" ? "TOKEN_EXPIRED" : "INVALID_TOKEN",
        message:
          err.name === "TokenExpiredError"
            ? "Session expired. Please log in again."
            : "Invalid authentication token.",
      });
    }

    // Explicitly block rider JWTs from elevating into admin routes
    if (
      decoded.tokenType === "rider_access" ||
      String(decoded.role || "").toUpperCase() === "RIDER"
    ) {
      return res.status(403).json({
        success: false,
        code: "FORBIDDEN_RIDER_TO_ADMIN",
        message: "Rider credentials cannot access admin routes.",
      });
    }

    // 1. Check Vendor/Admin collection (used by admin-api.zusko.in)
    if (decoded.id) {
      const vendor = await Vendor.findById(decoded.id)
        .select("-password")
        .lean();

      if (vendor) {
        if (vendor.isActive === false) {
          return res.status(403).json({
            success: false,
            message: "Admin account is deactivated.",
          });
        }
        const role = String(vendor.role || decoded.role || "vendor").toLowerCase();
        if (!["admin", "vendor", "superadmin"].includes(role)) {
          return res.status(403).json({
            success: false,
            message: "Admin privileges required.",
          });
        }
        req.admin = vendor;
        req.user = {
          id: String(vendor._id),
          _id: vendor._id,
          email: vendor.email,
          name: vendor.name,
          role,
        };
        return next();
      }

      // 2. Fallback check Customer User collection ONLY if role === "admin" in DB
      const user = await User.findById(decoded.id).select("-password").lean();
      if (user && String(user.role || "").toLowerCase() === "admin") {
        req.admin = user;
        req.user = {
          ...user,
          id: String(user._id),
          role: "admin",
        };
        return next();
      }
    }

    return res.status(403).json({
      success: false,
      code: "ADMIN_ACCESS_DENIED",
      message: "Valid Admin/Vendor authorization is required.",
    });
  } catch (err) {
    logger.error("requireAdminAuth error:", { message: err.message });
    return res.status(500).json({
      success: false,
      message: "Admin authentication failed.",
    });
  }
}

/**
 * Role-based authorization guard using server-verified req.user.role (never request headers/body).
 */
export function requireRole(...allowedRoles) {
  const normalizedAllowed = allowedRoles.map((r) => String(r).toLowerCase());
  return (req, res, next) => {
    const actualRole = String(req.user?.role || req.rider ? "rider" : "").toLowerCase();
    // Preserve exact role check from server-authenticated identity
    const resolvedRole = String(req.user?.role || "").toLowerCase();
    if (!resolvedRole || !normalizedAllowed.includes(resolvedRole)) {
      return res.status(403).json({
        success: false,
        code: "INSUFFICIENT_ROLE",
        message: "You do not have permission to perform this action.",
      });
    }
    next();
  };
}

/**
 * Double-submit CSRF protection for cookie-authenticated state-changing endpoints
 * (refresh, logout, logout-all). Safe even behind Nginx reverse proxies.
 */
export function verifyRiderCsrf(req, res, next) {
  // If client relies on cookie auth for state-changing requests, verify x-csrf-token matches cookie
  const csrfCookie = req.cookies?.[RIDER_CSRF_COOKIE_NAME];
  const csrfHeader = req.headers?.["x-csrf-token"];

  if (!csrfCookie || !csrfHeader) {
    return res.status(403).json({
      success: false,
      code: "CSRF_TOKEN_MISSING",
      message: "CSRF token verification failed.",
    });
  }

  const a = Buffer.from(String(csrfCookie));
  const b = Buffer.from(String(csrfHeader));

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(403).json({
      success: false,
      code: "CSRF_TOKEN_INVALID",
      message: "Invalid CSRF token.",
    });
  }

  next();
}
