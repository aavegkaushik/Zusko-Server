# ZUSKO — Cloudflare-Native Architecture Migration Report (Redis + BullMQ Replacement)

**Target:** Cloudflare Workers **Free Plan**  
**Worker Name:** `zusko-api`  
**Live Workers URL:** `https://zusko-api.zusko.workers.dev` (Version ID: `ada38b67-720f-42af-aef5-defdab098c24`, Bundle: `8961.05 KiB` / `1600.67 KiB` gzip, Startup: `330 ms`)  
**Safety Guarantee:** Production EC2 server and `api.zusko.in` DNS records were not modified or cut over.  

---

## 1. Existing Redis, BullMQ & Socket.IO Audit Findings

| Area | Legacy EC2 Pattern | Replacement Strategy |
| :--- | :--- | :--- |
| Redis Connection | `config/redis.js` defaulted `redis://127.0.0.1:6379` via `ioredis` (`ECONNREFUSED` spam) | Removed `ioredis`; `config/redis.js` now exports non-connecting `null`/`false` compatibility shims |
| Cache Utility | `utils/cache.js` failed open to `null` when Redis was offline | Dual-tier L1 bounded LRU + L2 **Workers KV (`ZUSKO_CACHE`)** for shared public keys & **DO SQLite (`cache_entries`)** for private/ephemeral keys |
| Background Queues | `queues/queueManager.js` (`bullmq` + `redis://127.0.0.1:6379`) + standalone `worker.js` / `workers/*` | Removed `bullmq` & `workers/*`; replaced with **Cloudflare Queues** producers & `queue(batch)` consumer + **DO SQLite (`queue_idempotency`)** |
| Rate Limiting | `middleware/redisRateLimiter.js` fell back to volatile per-isolate `Map` | Persistent **Durable Object SQLite (`rate_limits`)** inside `ZuskoBackendDO` + fast Node fallback |
| Real-Time Logistics | `socket/riderSocket.js` Socket.IO in-memory rooms only | Added **Durable Object Hibernatable WebSockets** (`/ws`, `/ws/logistics`) with JWT room tags (`rider:*`, `admin:operations`) & `join:task` |
| Query Optimization | `getOrderStats` loaded all customer orders; unbounded order history/careers `.lean()` missing | `Order.aggregate` in `coupon.controller.js`, bounded `.limit()`/`page` in `order.controller.js`, `.lean()` in `career.controller.js` & `payment.controller.js` |

---

## 2. Cloudflare Services Enabled & Resource IDs (Free Plan Safe)

1. **Cloudflare Workers KV Namespace (`ZUSKO_CACHE`)**
   - Namespace ID: `271a4e38fdbd4aac8019de0c685bab77`
   - Free Plan Guardrail: `100,000 reads/day`, **`1,000 writes/day`**. Shared KV is restricted strictly to coarse public catalog prefixes (`pricing:`, `coupons:public:`, `careers:jobs:`, `slots:config:`, `cache:ver:`), fronted by a short L1 isolate LRU (`<= 500` entries) and versioned invalidation keys.
2. **Cloudflare Queues** (verified active on account Free Plan; `10,000 ops/day`, `24h` retention)
   - `zusko-email-queue` (`6837cf5974514aaa9cfb021b1d21b977`, binding `EMAIL_QUEUE`, `1` producer / `1` consumer)
   - `zusko-notification-queue` (`ab151e01f68f49b3b0d0116fbe626a47`, binding `NOTIFICATION_QUEUE`, `1` producer / `1` consumer)
   - `zusko-order-events-queue` (`4e2be8b248c04a35a14fdbb81c3dffaf`, binding `ORDER_EVENTS_QUEUE`, `1` producer / `1` consumer)
   - `zusko-dlq` (`d4c9ece57e4c49fb849a8cbbb284d77c`, configured as `dead_letter_queue` after `max_retries: 5`)
3. **Cloudflare Durable Objects (`ZuskoBackendDO`, SQLite-backed)**
   - Tables initialized idempotently in `this.ctx.storage.sql`:
     - `cache_entries` (private/ephemeral keys: `otp:*`, `tracking:*`, `geo:*`, `checkout:*`, `coupons:available:*`, `orders:*`)
     - `rate_limits` (persistent OTP/login/payment abuse throttling)
     - `queue_idempotency` (at-most-once execution guard across queue retries/re-deliveries)
   - WebSocket Hibernation (`ctx.acceptWebSocket` + `serializeAttachment` + `ctx.getWebSockets`) eliminates idle GB-s duration charges.

---

## 3. Caching Key Design, TTL & Invalidation Matrix

| Key / Scope | Tier | TTL | Invalidated On |
| :--- | :--- | :--- | :--- |
| `pricing:customer:v<ver>` | L1 + KV (`ZUSKO_CACHE`) | `300s` (5m) | `POST /api/admin/cache/invalidate` (`scope: "pricing"`), `?fresh=true` / `?nocache=true` |
| `coupons:public:active:v<ver>` | L1 + KV (`ZUSKO_CACHE`) | `180s` (3m) | Auto version bump on `createCoupon`, `updateCoupon`, `toggleCoupon`, `deleteCoupon`, Admin invalidate |
| `careers:jobs:active:v<ver>` | L1 + KV (`ZUSKO_CACHE`) | `600s` (10m) | Auto version bump on `createJob`, Admin invalidate |
| `slots:config` / `cache:ver:*` | L1 + KV (`ZUSKO_CACHE`) | `30 days` (version keys) | Version bump via `bumpCacheVersion(scope)` |
| `otp:*`, `tracking:*`, `geo:*`, `coupons:available:<userId>:*`, `orders:*` | L1 + DO SQLite (`cache_entries`) | `15s`–`86400s` | Mutating order/payment/rider flows (`delCache` / `delCachePattern`), never stored in shared KV |

*Note on KV sub-60s TTLs:* `utils/cache.js` wraps KV payloads with logical `exp` timestamps while setting `expirationTtl >= 60` (`KV_MIN_TTL_SECONDS`) so short-TTL expirations are enforced cleanly without triggering Cloudflare's minimum `60s` TTL API error.

---

## 4. Queue Workflows, Retries, Idempotency & Backoff

- **Payload Stripping:** `queues/queueManager.js` (`sanitizeOrderForQueue`) strips Mongoose internals, large attachments, and payment signatures before enqueueing onto Cloudflare Queues.
- **Retry & Exponential Backoff:** Consumer batches execute inside `ZuskoBackendDO.handleQueueBatch` via `services/queueHandlers.js`. Failures call `msg.retry({ delaySeconds })` using `Math.min(30 * 2^(attempts - 1), 900)` (`30s`, `60s`, `120s`, `240s`, `480s`) up to `max_retries: 5`, routing exhausted messages to `zusko-dlq`.
- **Idempotency:** Completed `jobKey` entries (`${queueName}:${jobId}`) are persisted in DO SQLite `queue_idempotency` (48h TTL). Duplicate deliveries `ack()` cleanly with `deduplicated: true` without re-sending emails or Telegram alerts.
- **Job Handlers Implemented:**
  - `zusko-email-queue`: `send-order-placed-email`, `send-order-cancelled-email`, `send-career-application-email`, `send-custom-email`
  - `zusko-notification-queue`: `send-telegram-order-alert`, `send-telegram-text-alert`, `dispatch-admin-logistics-event`
  - `zusko-order-events-queue`: `order-created-postprocess`, `order-cancelled-postprocess`, `order-payment-settled`, `generate-order-invoice`
- **Important Synchronous Exception Kept Intact:** Customer and Rider OTP emails remain synchronous so SMTP/API delivery errors return immediate HTTP feedback (`503`) to users.

---

## 5. MongoDB Optimization Summary

- `controllers/coupon.controller.js`: Rewrote `getOrderStats(userId)` from `Order.find(...)` + JS reduce into a single `$match + $sort + $group` `Order.aggregate` pipeline; added KV public coupon caching to `getAvailableCoupons`.
- `controllers/pricing.controller.js`: Switched to versioned KV cache (`300s`) using lean `Pricing.find` and `Promotion.find` queries.
- `controllers/career.controller.js`: Added `.lean()` + KV caching on `getJobs`, `.lean()` on `getApplications`, and offloaded `applyJob` confirmation email to `EMAIL_QUEUE`.
- `controllers/order.controller.js`: Added bounded pagination (`limit <= 100`) on `getOrderHistory`, `.limit(<= 100)` cap on `getActiveOrders`, stripped queued payloads, and added `ORDER_EVENTS_QUEUE` dispatch.
- `controllers/payment.controller.js`: Moved webhook `sendTelegramAlert` and post-settlement cache/event cleanup onto `NOTIFICATION_QUEUE` and `ORDER_EVENTS_QUEUE`; added `.lean()` to `getPaymentMethods`.

---

## 6. Legacy Artifacts Removed & Package Changes

- Uninstalled `bullmq` and `ioredis` (`npm uninstall bullmq ioredis`).
- Removed obsolete EC2 VM BullMQ daemon files: `worker.js`, `workers/emailWorker.js`, `workers/notificationWorker.js`, `workers/invoiceWorker.js`, `tests/bullmq_worker_test.js`.

---

## 7. Files Added / Modified

- **Configuration & Worker Runtime:** `wrangler.jsonc`, `package.json`, `package-lock.json`, `src/cf-worker.js`, `utils/runtime.js`, `server.js`, `config/redis.js`
- **Cloudflare Cache, Queues, Rate Limits & WebSockets:** `utils/cache.js`, `queues/queueManager.js`, `services/queueHandlers.js`, `services/telegramService.js`, `middleware/redisRateLimiter.js`, `socket/riderSocket.js`, `utils/orderEmails.js`
- **Controllers & Routes:** `controllers/pricing.controller.js`, `controllers/coupon.controller.js`, `controllers/career.controller.js`, `controllers/order.controller.js`, `controllers/payment.controller.js`, `controllers/adminRider.controller.js`, `routes/adminRider.routes.js`
- **Tests:** `tests/regression_test.js`, `tests/cloudflare_native_test.js`

---

## 8. Verification Results

- `npx wrangler deploy --dry-run`: Passed (`8961.05 KiB / 1600.67 KiB gzip`, all KV/Queue/DO bindings attached).
- `node tests/order_cancellation_email_test.js`: Passed.
- `node tests/regression_test.js`: Passed (`13/13`).
- `node tests/testRiderIntegration.js`: Passed (`14/14` Rider/COP/Inspection suites).
- `node tests/cloudflare_native_test.js`: Passed (KV public vs DO SQLite private isolation, sub-60s TTL expiration, KV outage fallback, versioned invalidation, DO SQLite `429` rate limits, Queue payload stripping, exponential backoff retry `30s -> 60s -> 120s`, and duplicate idempotency).
- Local `wrangler dev` E2E against Miniflare + isolated test Atlas DB (`zusko_cf_native_e2e_*`): All 7 E2E scenarios passed (health/bindings, KV miss->hit->Admin invalidate->DB refresh, Coupon `Order.aggregate`, DO Hibernatable WebSocket `/ws/logistics` + `join:task` + live broadcast, live Queue publish -> batch consumer -> DO SQLite idempotency, DO SQLite `429` rate limit, zero Redis errors in logs).
- Live deployment verification (`https://zusko-api.zusko.workers.dev`):
  - `/health` & `/api/health`: `status: "healthy"`, `runtime: "cloudflare-workers"`, `database: "connected"`, `cache.provider: "cloudflare-kv+do-sqlite"`, `kvBound: true`, `doSqliteActive: true`, `queues.bindings` all `true`, `socketIo.transport: "do-hibernated-websocket"`.
  - `/api/pricing` (`count=201`): Cold `2965 ms` -> Cached `261 ms`; `/api/careers/jobs`: cache hits verified (`delta=2`); `wrangler kv key list --namespace-id 271a4e38fdbd4aac8019de0c685bab77 --remote` confirmed `pricing:customer:v1` & `careers:jobs:active:v1` persisted in KV.
  - `/api/admin/cache/*` & `/ws/logistics` auth gates confirmed (`401` / handshake rejection on invalid/missing JWT).

---

## 9. Operational Recommendations & Cutover Checklist

1. **Optional Worker Secrets Check:** `wrangler secret list` currently lists `CLOUDINARY_*`, `JWT_SECRET`, `MAIL_FROM`, `MONGO_URI`, `ORDER_MAIL`, `RAZORPAY_*`, and `SMTP_*`. Before DNS cutover (`api.zusko.in`), upload any missing optional integration secrets if used by production flows (`npx wrangler secret put TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `BREVO_API_KEY` or `RESEND_API_KEY`, `RIDER_JWT_SECRET`, `RIDER_OTP_HMAC_SECRET`, `CAREERS_MAIL_FROM`).
2. **Admin Backend Cache Hook:** When the separate Admin backend mutates Pricing, Promotions, Coupons, or Jobs in MongoDB, trigger `POST https://<api-host>/api/admin/cache/invalidate` with `{ "scope": "pricing" }` (or `"coupons"`, `"careers"`, `"all"`) to invalidate KV caches immediately ahead of TTL expiry.
3. **Need for External Redis:** **No external Redis (`Upstash` / Redis Cloud) is required.** KV + DO SQLite + Cloudflare Queues + DO Hibernatable WebSockets cover 100% of Zusko's workload within the Cloudflare Free Plan.
4. **EC2 Removal Timing:** Keep EC2 running until final staging/frontend QA against `workers.dev` and DNS cutover (`api.zusko.in`) are verified end-to-end.
