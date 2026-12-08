/**
 * Shared zero-dependency CORS policy for both the Cloudflare Worker edge entrypoint
 * and Express / Socket.IO servers.
 *
 * Security invariants:
 * - Never emits wildcard `*` for Access-Control-Allow-Origin.
 * - Dynamically reflects only trusted origins matching the explicit allowlist
 *   (plus Cloudflare Pages deployment previews for zusko-rider).
 * - Preserves Vary: Origin across all HTTP responses to prevent edge cache poisoning.
 */

export const TRUSTED_FRONTEND_ORIGINS = Object.freeze([
  "https://zusko.in",
  "https://www.zusko.in",
  "https://rider.zusko.in",
  "https://admin.zusko.in",
  "https://business.zusko.in",
  "https://zusko-rider.pages.dev",
  "https://adminzusko.vercel.app",
]);

export const TRUSTED_LOCAL_ORIGINS = Object.freeze([
  "http://localhost:5173",
  "http://localhost:5174",
  "http://localhost:5175",
  "http://localhost:5176",
  "http://localhost:5177",
  "http://localhost:4173",
  "http://127.0.0.1:5173",
  "http://127.0.0.1:5174",
  "http://127.0.0.1:4173",
]);

export const CORS_ALLOWED_METHODS = Object.freeze([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
]);

export const CORS_ALLOWED_HEADERS = Object.freeze([
  "Content-Type",
  "Authorization",
  "X-CSRF-Token",
  "X-Rider-Session-Id",
  "X-Rider-Session-Mode",
  "X-Device-Id",
  "Idempotency-Key",
  "X-Request-Id",
  "X-Requested-With",
  "Accept",
  "Origin",
]);

export const CORS_EXPOSED_HEADERS = Object.freeze([
  "X-RateLimit-Limit",
  "X-RateLimit-Remaining",
  "X-RateLimit-Reset",
  "RateLimit-Limit",
  "RateLimit-Remaining",
  "RateLimit-Reset",
  "Retry-After",
  "X-CSRF-Token",
  "X-Rider-Session-Id",
]);

export const CORS_MAX_AGE_SECONDS = 86400;

const ZUSKO_RIDER_PAGES_PREVIEW_RE = /^https:\/\/[a-z0-9-]+\.zusko-rider\.pages\.dev$/;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/**
 * Parses a candidate configured or request origin into its canonical `scheme://host[:port]` form.
 * Returns null for wildcards (`*`), `"null"`, credentials, paths, or invalid URLs.
 */
function canonicalizeOrigin(rawOrigin, { allowPathStrip = false } = {}) {
  if (typeof rawOrigin !== "string") return null;
  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed === "*" || trimmed.toLowerCase() === "null" || trimmed.includes("*")) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (parsed.username || parsed.password || !parsed.hostname) {
    return null;
  }
  if (!allowPathStrip) {
    if (trimmed !== parsed.origin) {
      return null;
    }
  }

  return parsed.origin.toLowerCase();
}

function readEnvValue(env, key) {
  const fromWorker = env && typeof env[key] === "string" ? env[key] : "";
  if (fromWorker && fromWorker.trim()) return fromWorker.trim();
  const fromProc =
    typeof process !== "undefined" && process.env && typeof process.env[key] === "string"
      ? process.env[key]
      : "";
  return fromProc ? fromProc.trim() : "";
}

/**
 * Returns the deduplicated list of trusted exact origins configured for this runtime.
 */
export function getAllowedOrigins(env = null) {
  const extraRaw = readEnvValue(env, "ALLOWED_ORIGINS")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const runtimeUrls = ["FRONTEND_URL", "ADMIN_URL", "RIDER_APP_URL"]
    .map((k) => readEnvValue(env, k))
    .filter(Boolean);

  const canonical = new Set();
  for (const candidate of [
    ...TRUSTED_FRONTEND_ORIGINS,
    ...TRUSTED_LOCAL_ORIGINS,
  ]) {
    const norm = canonicalizeOrigin(candidate);
    if (norm) canonical.add(norm);
  }

  for (const candidate of [...extraRaw, ...runtimeUrls]) {
    const norm = canonicalizeOrigin(candidate, { allowPathStrip: true });
    if (norm) canonical.add(norm);
  }

  return Array.from(canonical);
}

/**
 * Resolves the exact safe origin string to reflect in `Access-Control-Allow-Origin`,
 * or returns null when the origin is missing or untrusted.
 */
export function resolveTrustedCorsOrigin(origin, env = null) {
  const canonical = canonicalizeOrigin(origin);
  if (!canonical) return null;

  const allowedSet = new Set(getAllowedOrigins(env));
  if (allowedSet.has(canonical)) {
    return canonical;
  }

  if (ZUSKO_RIDER_PAGES_PREVIEW_RE.test(canonical)) {
    return canonical;
  }

  return null;
}

export function isTrustedCorsOrigin(origin, env = null) {
  return resolveTrustedCorsOrigin(origin, env) !== null;
}

export function mergeVaryOrigin(existingVary = "") {
  const tokens = String(existingVary || "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  const hasOrigin = tokens.some((t) => t.toLowerCase() === "origin");
  if (!hasOrigin) {
    tokens.push("Origin");
  }
  return tokens.join(", ");
}

/**
 * Handles CORS preflight (OPTIONS) requests cleanly at the edge without touching DO/Express/DB.
 * - Trusted origin -> 204 with exact origin + allowed methods/headers/credentials + Vary: Origin.
 * - Untrusted non-empty origin -> 403 rejection without ACAO headers.
 * - Missing Origin header (non-browser probe) -> 204 with Vary: Origin and no ACAO headers.
 */
export function buildCorsPreflightResponse(origin, env = null) {
  const headers = new Headers();
  headers.set("Vary", "Origin");

  if (origin) {
    const trustedOrigin = resolveTrustedCorsOrigin(origin, env);
    if (!trustedOrigin) {
      headers.set("Content-Type", "application/json");
      return new Response(
        JSON.stringify({
          success: false,
          code: "CORS_ORIGIN_DENIED",
          message: "Origin not allowed by CORS policy.",
        }),
        { status: 403, headers }
      );
    }

    headers.set("Access-Control-Allow-Origin", trustedOrigin);
    headers.set("Access-Control-Allow-Credentials", "true");
    headers.set("Access-Control-Allow-Methods", CORS_ALLOWED_METHODS.join(","));
    headers.set("Access-Control-Allow-Headers", CORS_ALLOWED_HEADERS.join(","));
    headers.set("Access-Control-Expose-Headers", CORS_EXPOSED_HEADERS.join(","));
    headers.set("Access-Control-Max-Age", String(CORS_MAX_AGE_SECONDS));
  }

  return new Response(null, { status: 204, headers });
}

/**
 * Enforces consistent CORS & Vary: Origin headers across every Worker HTTP response
 * (successes, 400/401/403/404 responses, and 500 error responses).
 */
export function attachCorsToResponse(response, origin, env = null) {
  if (!response || response.status === 101) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.set("Vary", mergeVaryOrigin(headers.get("Vary")));

  const trustedOrigin = origin ? resolveTrustedCorsOrigin(origin, env) : null;
  if (trustedOrigin) {
    headers.set("Access-Control-Allow-Origin", trustedOrigin);
    headers.set("Access-Control-Allow-Credentials", "true");
    headers.set("Access-Control-Expose-Headers", CORS_EXPOSED_HEADERS.join(","));
  } else {
    headers.delete("Access-Control-Allow-Origin");
    headers.delete("Access-Control-Allow-Credentials");
  }

  const body = NULL_BODY_STATUSES.has(response.status) ? null : response.body;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
