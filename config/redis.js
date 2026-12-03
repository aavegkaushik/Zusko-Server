/**
 * Legacy Redis module decommissioned during Cloudflare-native migration.
 * Caching, rate limiting, and background queues now run natively on
 * Cloudflare Workers KV, Durable Objects SQLite, and Cloudflare Queues.
 */

export const isRedisEnabled = () => false;
export const getRedisClient = () => null;
export const isRedisReady = () => false;

export default null;
