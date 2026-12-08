import { isCloudflareWorker } from "../utils/runtime.js";

const IP_TOKEN_RE = /^[a-fA-F0-9:.]{3,45}$/;

function normalizeIpCandidate(raw) {
  if (typeof raw !== "string") return "";
  let clean = raw.trim();
  if (!clean) return "";

  if (clean.startsWith("[") && clean.includes("]")) {
    clean = clean.slice(1, clean.indexOf("]"));
  } else if (clean.includes(".") && clean.includes(":") && !clean.includes("::")) {
    // Strip IPv4 :port suffix (e.g. 203.0.113.5:41234)
    clean = clean.split(":")[0].trim();
  }

  if (clean.toLowerCase().startsWith("::ffff:")) {
    clean = clean.slice(7);
  }

  return IP_TOKEN_RE.test(clean) ? clean : "";
}

/**
 * Extracts the real client IP safely across both Cloudflare Workers and Node/Nginx:
 * - On Cloudflare Workers: trusts Cloudflare-injected `cf-connecting-ip` (and `true-client-ip`) first,
 *   because internal `handleAsNodeRequest` sockets terminate locally on 127.0.0.1.
 * - On Node/Express behind Nginx: relies on Express `req.ip` (respecting `trust proxy`, e.g. `loopback`)
 *   first so attacker-supplied X-Forwarded-For prefixes cannot spoof identities.
 */
export function getTrustedClientIp(req) {
  if (!req) return "unknown";

  if (isCloudflareWorker()) {
    const cfIp = normalizeIpCandidate(req.headers?.["cf-connecting-ip"]);
    if (cfIp) return cfIp;

    const trueClientIp = normalizeIpCandidate(req.headers?.["true-client-ip"]);
    if (trueClientIp) return trueClientIp;

    const realIp = normalizeIpCandidate(req.headers?.["x-real-ip"]);
    if (realIp) return realIp;

    const xff = req.headers?.["x-forwarded-for"];
    if (typeof xff === "string" && xff.trim()) {
      const firstValid = xff
        .split(",")
        .map((part) => normalizeIpCandidate(part))
        .find(Boolean);
      if (firstValid) return firstValid;
    }

    const reqIp = normalizeIpCandidate(req.ip);
    if (reqIp) return reqIp;

    return "unknown";
  }

  const expressIp = normalizeIpCandidate(req.ip);
  if (expressIp) return expressIp;

  const xReal = normalizeIpCandidate(req.headers?.["x-real-ip"]);
  if (xReal) return xReal;

  return "unknown";
}
