# Zusko Rider Environment & Razorpay Setup Guide

## 1. Required Environment Variables (`Zusko Server/.env` and `Vendor Backend/.env`)

Ensure `.env` uses clean `KEY=VALUE` formatting with NO trailing spaces in variable names!

| Variable | Description | Example |
|---|---|---|
| `MONGO_URI` | Shared MongoDB Atlas connection string | `mongodb+srv://...` |
| `JWT_SECRET` | Shared secret used by Admin Dashboard & Fallback | `strong-secret` |
| `RIDER_JWT_SECRET` | Optional dedicated secret for Rider access tokens (defaults to `JWT_SECRET`) | `rider-jwt-secret` |
| `RIDER_OTP_SECRET` | Keyed HMAC-SHA256 secret for hashing Rider OTP challenges | `strong-otp-hmac-secret` |
| `RIDER_OTP_EXPIRY_SECONDS` | OTP challenge expiry window in seconds (default `300`) | `300` |
| `RIDER_OTP_MAX_ATTEMPTS` | Max incorrect OTP verification tries per challenge (default `5`) | `5` |
| `RIDER_OTP_COOLDOWN_SECONDS` | Resend cooldown window in seconds (default `60`) | `60` |
| `RIDER_OTP_MAX_PER_15M` | Max OTP sends per 15-minute sliding window per Rider (default `3`) | `3` |
| `RIDER_ACCESS_TOKEN_EXPIRY` | Short-lived Rider JWT TTL | `12m` |
| `RIDER_REFRESH_TOKEN_DAYS` | Rotating HttpOnly refresh session TTL | `7` |
| `RIDER_APP_URL` | Deployed Rider Portal origin for email invite/reset links | `https://rider.zusko.in` |
| `RIDER_COOKIE_DOMAIN` | Shared cookie domain across `api.zusko.in` & `rider.zusko.in` | `.zusko.in` |
| `COOKIE_SHARED_DOMAIN` | Set `true` in production for `.zusko.in` | `true` |
| `RIDER_COOKIE_SAMESITE` | `lax` when `api.zusko.in` & `rider.zusko.in` share `.zusko.in` | `lax` |
| `RAZORPAY_KEY_ID` | Live Razorpay Key ID | `rzp_live_...` |
| `RAZORPAY_KEY_SECRET` | Live Razorpay Key Secret | `...` |
| `RAZORPAY_WEBHOOK_SECRET` | Secret generated in Razorpay Dashboard -> Webhooks | `whsec_...` |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` / `MAIL_FROM` | SMTP config for Rider invites & resets | `smtp.gmail.com` / `587` |

> **Important Note Checked During Audit**: `Zusko Server/.env` currently omits `RAZORPAY_WEBHOOK_SECRET` (whereas `Vendor Backend/.env` has it). Copy `RAZORPAY_WEBHOOK_SECRET` into `Zusko Server/.env` before deploying to production so `POST /api/payment/webhook` verifies signatures consistently!

---

## 2. Razorpay Dynamic UPI QR & Webhook Configuration

1. Log in to **Razorpay Dashboard -> Account & Settings -> Webhooks -> + Add New Webhook**.
2. Set Webhook URL(s):
   - Primary API (`Zusko Server`): `https://api.zusko.in/api/payment/webhook`
   - Optional Admin API (`Vendor Backend`): `https://admin-api.zusko.in/api/payment/razorpay/webhook` (or keep whichever URL handles all Razorpay webhooks — both backends share the identical reconciliation logic and deduplicate via `webhookEventIds`).
3. Copy your **Webhook Secret** into `RAZORPAY_WEBHOOK_SECRET` on EC2.
4. Enable these **Active Events**:
   - `payment.captured`
   - `qr_code.credited`
   - `qr_code.closed`
   - `payment.failed`
   - `order.paid`
5. Ensure Razorpay **Smart Collect / UPI QR Codes** (`qrCode.create`) feature is active on your merchant account (already verified working in live Vendor controller).
