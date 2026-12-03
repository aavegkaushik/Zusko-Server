# Zusko Server — Cloudflare Workers Migration & Deployment Log

**Date:** 2026-12-03  
**Git Branch:** `cloudflare-deployment` (`main` untouched)  
**Target Platform:** Cloudflare Workers Free Plan  
**Worker Name:** `zusko-api`  
**Live Deployment URL:** `https://zusko-api.zusko.workers.dev`  
**Active Version ID:** `0333c3e5-3e98-4812-9154-cb3ff4ef24e6`  
**Cloudflare Account ID:** `cf3a49f90ba6a71ed13880f486b15a85`

---

## 1. Repository Architecture Audit (Phase 1)

- **Runtime & Framework:** Node.js 22 ESM, `express@^5.2.1`, `mongoose@^9.3.3` connecting to MongoDB Atlas.
- **Database Architecture:** Shared Atlas cluster serving both Customer/Rider (`Zusko Server`) and Admin/Vendor backends (`orders`, `users`, `vendors`, `riders`, `pickupgarmentinspections`, `riderordertasks`, `pricings`, `promotions`, `coupons`, etc.).
- **Authentication:**
  - **Customer Auth:** Email OTP (`models/EmailOTP.js`, `controllers/auth.controller.js`) + JWT (`7d`, `JWT_SECRET`). *(No Phone OTP implementation exists in the repository.)*
  - **Rider Auth:** Registered email + password (`middleware/riderAuth.middleware.js`) + HMAC-SHA256 Email OTP + HttpOnly refresh cookie + CSRF token.
  - **Admin/Vendor Auth:** Shared `JWT_SECRET` verified against `vendors` / `users` (`requireAdminAuth`, `verifyAdmin`).
- **Payments:** 100% Razorpay (`razorpay@^2.9.6`, HMAC-SHA256 verification, raw JSON webhook capture via `req.rawBody`). *(No Cashfree implementation exists in the repository.)*
- **File Uploads & Media:** `multer@^2.1.1` with `multer.memoryStorage()` everywhere (`middleware/uploadProof.js`, `middleware/uploadResume.js`) -> Cloudinary (`cloudinary@^2.10.0`).
- **Email & Notifications:** `nodemailer@^10.6.3` over Brevo SMTP (`smtp-relay.brevo.com:587`), plus optional Telegram Bot HTTP alerts (`services/telegramService.js`).
- **Cache, Queues & Real-time:** Optional Redis (`ioredis`) & BullMQ (`bullmq`) with built-in MongoDB/async fallbacks, Winston file+Console logger, Socket.IO (`socket.io@^4.8.4`). Zero `node-cron` jobs exist in the codebase.

---

## 2. Cloudflare Compatibility Report

| Component | Compatibility Issue Found | Resolution Implemented |
| --- | --- | --- |
| Entrypoint & Express | `server.js` runs `http.createServer` + `app.listen()` + PM2 `process.exit()` | Added `src/cf-worker.js` using `cloudflare:node` `handleAsNodeRequest` inside a singleton SQLite Durable Object; gated `startServer()` & signal listeners behind `!isCloudflareWorker()` |
| Wrangler CLI | Installed `3.114.17` (`workerd 1.20250718.0`) lacked `cloudflare:node` `httpServerHandler` | Upgraded devDependency `wrangler` to `4.170.0` (`workerd 1.20261129.1`) & added `@cloudflare/workers-types` |
| MongoDB + Free Plan CPU | Stateless Workers cap at `10 ms` CPU time and do not share TCP pools across requests | Routed traffic through a SQLite-backed Durable Object (`ZuskoBackendDO` via `new_sqlite_classes` on Free Plan, `30s` DO CPU default) with lazy dynamic `import()` and `maxPoolSize: 5` connection reuse |
| `argon2` (`^0.45.2`) | Native C++ `.node` binary cannot bundle/run in V8 isolates (`m=65536` risks 128 MB OOM) | Non-literal dynamic import on EC2 Node.js + WebCrypto `PBKDF2-SHA256` (`100000` iterations, `$pbkdf2-sha256$...`) in Cloudflare Workers & dual-verify on EC2 |
| `nodemailer` SMTP:587 | Pooled TCP STARTTLS port `587` unsupported in Workers isolates | Retained `nodemailer` on EC2; added Brevo HTTPS API (`BREVO_API_KEY`) + Resend (`RESEND_API_KEY`) + `cloudflare:sockets` implicit TLS SMTPS port `465` fallback |
| `winston` File transport | Attempts writing `logs/error.log` & `logs/combined.log` on disk | Uses structured JSON `console` logger in Workers runtime; preserves Winston file transports on EC2 |
| Redis / BullMQ / Timers | `config/redis.js`, `queues/queueManager.js`, and `redisRateLimiter.js` eagerly opened connections / global `setInterval` | Gated initialization on `!isCloudflareWorker()`; registered async fallback tasks with `ctx.waitUntil()` via `AsyncLocalStorage` (`utils/runtime.js`); added lazy sweep for rate limiter map |
| `express-rate-limit` & Compression | Node `req.ip` validation crashes behind Worker proxy; JS `compression()` consumes CPU | Reads `cf-connecting-ip` safely on Workers; disables Express `compression()` on Workers since Cloudflare Edge handles Brotli/Gzip automatically |
| Cloudinary & Razorpay top-level `process.env` | Eager module-level SDK init before `env` bindings sync | Switched Razorpay (`controllers/payment.controller.js`) to lazy `Proxy` + `getRazorpayInstance()`, Cloudinary to `syncCloudinaryConfig()` + Web `fetch` signed multipart REST (`config/cloudinary.js`) |

---

## 3. Files Created & Modified on `cloudflare-deployment`

**Created:**
- `wrangler.jsonc` — Worker configuration (`zusko-api`, `nodejs_compat`, `nodejs_compat_populate_process_env`, `enable_nodejs_http_server_modules`, observability enabled, SQLite DO migration `v1`)
- `src/cf-worker.js` — Stateless Worker entrypoint delegating to singleton SQLite Durable Object `ZuskoBackendDO`
- `utils/runtime.js` — Runtime detection, env mirroring, and `AsyncLocalStorage` `ctx.waitUntil` scheduler
- `docs/CLOUDFLARE_DEPLOYMENT_LOG.md` — Migration & cutover documentation

**Modified:**
- `.gitignore` — Added `.dev.vars`, `.dev.vars.*`, `.wrangler/`
- `package.json` & `package-lock.json` — Upgraded `wrangler` devDependency to `v4`, added `@cloudflare/workers-types`, added `cf:dev` & `cf:deploy` scripts
- `server.js` — Worker-aware `trust proxy`, dynamic CORS lookup, edge compression skip, DB readiness guard on `/api`, process listener guard
- `config/db.js`, `config/redis.js`, `config/cloudinary.js`
- `queues/queueManager.js`
- `middleware/rateLimiter.js`, `middleware/redisRateLimiter.js`, `middleware/riderAuth.middleware.js`
- `utils/logger.js`, `utils/sendEmail.js`, `utils/uploadToCloudinary.js`
- `models/user.model.js`
- `controllers/payment.controller.js`, `controllers/riderAuth.controller.js`, `controllers/riderOps.controller.js`
- `services/garmentInspectionService.js`
- `socket/riderSocket.js`
- `tests/testRiderIntegration.js`

---

## 4. Secrets & Environment Variables Configured

Encrypted secrets configured on `zusko-api` via `wrangler secret bulk` (values never committed or logged):
- `MONGO_URI`
- `JWT_SECRET`
- `RAZORPAY_KEY_ID`
- `RAZORPAY_KEY_SECRET`
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`
- `MAIL_FROM`, `ORDER_MAIL`
- `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`

Plaintext `vars` in `wrangler.jsonc`:
- `NODE_ENV=production`, `REDIS_ENABLED=false`, `DISABLE_AUTO_START=true`, `CF_WORKER=1`, `MAX_BODY_SIZE=2mb`, `MONGO_MAX_POOL_SIZE=5`, `MONGO_MIN_POOL_SIZE=1`, `ALLOWED_ORIGINS=...`

---

## 5. Verification Results

1. **Local Wrangler E2E Suite (`wrangler dev`, isolated Atlas DB `zusko_cf_e2e_*`):**
   - 10/10 suites passed (`exit 0`): Health & DO MongoDB reuse, Customer OTP verify -> JWT, Protected User profile & summary, Address CRUD, Coupon validation & `verifyAdmin` guard, Delivery estimate + Order creation + Tracking + Status transition, Business Lead creation, Admin Rider assign + Task workflow + 412 Garment Photography gate + **Live Cloudinary multipart fetch upload & Admin signed delete cleanup**, Signed Razorpay Webhook HMAC settlement, WebCrypto PBKDF2 Rider password check.
2. **Live Production Deployment (`https://zusko-api.zusko.workers.dev`):**
   - Deployed Version `0333c3e5-3e98-4812-9154-cb3ff4ef24e6`, Total Upload `10606.22 KiB` (`1893.74 KiB` gzip), Startup `170 ms`.
   - Passed live edge tests: `/version` `200`, `/health` `200` (`database: connected`, `182–216 ms`), `/api/health` warm (`153–220 ms`), strict CORS preflight for `zusko.in`, `www.zusko.in`, `admin.zusko.in`, `rider.zusko.in` + rejection of untrusted origins, `/api/pricing` (`201` items), `/api/careers/jobs` `200`, unauthenticated `401` on all 6 protected groups, `400`/`401` input/auth validation, `400` bad Razorpay webhook HMAC.
   - `wrangler tail zusko-api` confirmed live `GET /health` & `GET /api/pricing` traces returning `Ok`.
3. **EC2 Node.js Regression Suite (`tests/testRiderIntegration.js`):**
   - Passed 14/14 suites cleanly (`exit 0`).

---

## 6. Known Limitations & Recommendations Before Cutover

1. **Email REST API Key Recommended (`BREVO_API_KEY`):** Existing `.env` only has Brevo SMTP relay password (`SMTP_PASS`). Adding a Brevo v3 REST API key (`BREVO_API_KEY`) via `npx wrangler secret put BREVO_API_KEY --config wrangler.jsonc` guarantees reliable HTTPS email sending instead of relying on SMTPS port 465 TCP fallback. *(SMTPS live delivery was intentionally not invoked during automated tests to avoid triggering real OTP/customer emails.)*
2. **Existing 1 Rider (`$argon2id$` hash):** In Atlas, 1 existing Rider currently uses `$argon2id$`. On Cloudflare Workers, that Rider should trigger `Forgot Password` once to upgrade to `$pbkdf2-sha256$` (or all newly created/activated riders automatically use `$pbkdf2-sha256$`).
3. **Socket.IO Real-Time Push:** Socket.IO stays inactive (`initialized: false`) inside Workers HTTP isolates; REST polling continues working for Rider/Admin apps while multi-region Socket.IO rooms are not replicated on the Free Plan.
4. **In-Memory Rate Limiting:** `express-rate-limit` & `redisRateLimiter` operate per singleton Durable Object instance (`ZuskoBackendDO`) and reset cleanly upon DO eviction.
5. **Cloudflare Free Plan Quotas:** Subject to 100,000 requests/day & 13,000 GB-s DO duration/day across the singleton DO (`128 MB` isolate memory).

---

## 7. Safe Custom Domain Cutover (`api.zusko.in`) & Rollback

### Current DNS State Observed
- `api.zusko.in` -> `A 15.207.110.147` (AWS EC2 Mumbai)
- `zusko.in` Nameservers -> `ns68.domaincontrol.com`, `ns67.domaincontrol.com` (GoDaddy DNS)

### Cutover Steps (Zero Downtime)
1. **Optional (Recommended First):** Add `BREVO_API_KEY` (`npx wrangler secret put BREVO_API_KEY --config wrangler.jsonc`) and verify 1 OTP email flow on `https://zusko-api.zusko.workers.dev`.
2. **Add `zusko.in` Zone to Cloudflare:**
   - In Cloudflare Dashboard -> **Add a Site** -> `zusko.in` (Free Plan).
   - Import **all existing DNS records** (`@`, `www`, `rider`, `admin`, `MX`, `TXT`/SPF/DKIM, and keep `api` -> `15.207.110.147` temporarily proxied/DNS-only matching current setup).
   - Update `zusko.in` nameservers at GoDaddy to Cloudflare's assigned nameservers and wait for `Active` zone status. *(Zero downtime when all records match before switching NS.)*
3. **Attach Custom Domain to Worker:**
   - Add `"routes": [{ "pattern": "api.zusko.in", "custom_domain": true }]` in `wrangler.jsonc` (or attach `api.zusko.in` under **Workers & Pages -> zusko-api -> Settings -> Domains & Routes -> Add Custom Domain** in Cloudflare Dashboard).
   - **Note:** Cloudflare automatically provisions Universal SSL and updates `api.zusko.in` DNS to route to `zusko-api` (replacing direct origin `15.207.110.147` traffic).
4. **Verify Razorpay Webhooks & Existing Rider Passwords:** Verify `https://api.zusko.in/health` returns `"runtime":"cloudflare-workers"` and trigger Forgot Password once for the 1 legacy `$argon2id$` Rider if applicable.

### Instant Rollback Procedure
- To revert traffic immediately to AWS EC2 (`15.207.110.147`) with zero database changes:
  1. Remove the `api.zusko.in` Custom Domain from the `zusko-api` Worker in Cloudflare Dashboard.
  2. Restore/point DNS `A` record `api.zusko.in` -> `15.207.110.147` (DNS-only / gray cloud).
  3. EC2 PM2 (`zusko-user-api` + `zusko-user-worker`) continues running untouched on `main` and reads all Atlas records (including `$pbkdf2-sha256$` hashes written while on Workers).
