# Zusko Rider Backend Integration — API Reference

All endpoints run on the existing Zusko API infrastructure (both `api.zusko.in` port `5000` and `admin-api.zusko.in` port `4000` share the same MongoDB database; Admin rider APIs & webhooks are mirrored on both backends).

---

## 1. Authentication & Security Architecture

- **Password Hashing**: `Argon2id` (`memoryCost: 65536`, `timeCost: 3`, `parallelism: 1`). Plaintext passwords are never stored or returned.
- **Keyed OTP Storage & CSPRNG**: 6-digit OTPs generated with `crypto.randomInt(100000, 1000000)` and stored exclusively as server-side keyed HMAC-SHA256 digests in `RiderOtpChallenge` (`5m` TTL, max `5` incorrect attempts, `60s` resend cooldown, max `3` sends per 15m per account, single-use atomic consumption, auto-invalidation on resend). All OTP emails are sent exclusively to the Admin-registered DB `rider.email`.
- **Access Token**: Short-lived `12m` JWT (`tokenType: "rider_access"`, `role: "RIDER"`, `issuer: "zusko-api"`, `audience: "zusko-rider"`) sent via `Authorization: Bearer <token>`.
- **Refresh Token**: `7d` opaque token stored hashed in `RiderSession`, delivered via `HttpOnly` cookie (`zusko_rider_refresh`, path `/api/rider/auth`). Rotates on every `/refresh` with token-family reuse detection.
- **CSRF Protection**: Double-submit cookie (`zusko_rider_csrf`) verified against `X-CSRF-Token` header on cookie-authenticated auth routes (`/refresh`, `/logout`).
- **Role Isolation & Defense-in-Depth**: Rider routes validate `isActive === true`, `accountStatus === "ACTIVE"`, `emailVerified === true`, and `adminApproved === true` on every authenticated request & Socket.IO handshake.

---

## 2. Rider Authentication Endpoints (`/api/rider/auth`)

| Method | Path | Auth | Description |
|---|---|---|---|
| `POST` | `/api/rider/auth/activate/send-otp` | Public + Rate Limit | Stage A Step 0: Send (or return recently dispatched) activation OTP strictly to DB registered email (alias: `/activation/send-otp`) |
| `POST` | `/api/rider/auth/activate/verify-otp` | Public + IP/Device Limit | Stage A Step 1: Verify 6-digit OTP (`{ identifier, otp }`), set `emailVerified = true`, return single-use `activationToken` (no dashboard access yet; alias: `/activation/verify-otp`) |
| `POST` | `/api/rider/auth/activation/resend-otp` | Public + Rate Limit | Resend activation OTP exclusively to DB registered email (`60s` cooldown, max `3/15m`; alias: `/activate/resend-otp`) |
| `POST` | `/api/rider/auth/activate/set-password` | OTP / `activationToken` | Stage A Step 2: Hash Argon2id password, set `ACTIVE` (or `PENDING_APPROVAL` if Admin approval required), invalidate activation OTP/token, redirect to login (alias: `/activation/complete`) |
| `POST` | `/api/rider/auth/login` | Public + Rate Limit | Stage B Step 1: Verify password, `ACTIVE`, `emailVerified`, & `adminApproved`; send login OTP to DB email; return `{ challengeId, expiresAt, maskedEmail, otpDeliveryStatus }` ONLY (no tokens) |
| `POST` | `/api/rider/auth/login/verify-otp` | Challenge + IP/Device Limit | Stage B Step 2: Consume `{ challengeId, otp }` atomically; create session, issue `12m` access JWT & rotating HttpOnly refresh + CSRF cookies |
| `POST` | `/api/rider/auth/login/resend-otp` | Public + Rate Limit | Resend 2FA login OTP for active `challengeId` (`60s` cooldown, max `3/15m`) |
| `POST` | `/api/rider/auth/refresh` | Cookie + `X-CSRF-Token` | Rotate refresh token and issue new 12m access JWT. Reusing old token revokes entire token family |
| `POST` | `/api/rider/auth/logout` | Cookie + `X-CSRF-Token` | Revoke current `RiderSession` and clear cookies |
| `POST` | `/api/rider/auth/logout-all` | Rider Bearer JWT | Revoke all active sessions & increment `tokenVersion` |
| `POST` | `/api/rider/auth/change-password` | Rider Bearer JWT | Change password (`{ currentPassword, newPassword }`), clears `mustChangePassword` |
| `POST` | `/api/rider/auth/forgot-password` | Public + Rate Limit | Stage C Step 1: Send 6-digit recovery OTP strictly to DB registered email (generic non-enumerating response) |
| `POST` | `/api/rider/auth/forgot-password/resend-otp` | Public + Rate Limit | Resend recovery OTP (`60s` cooldown, max `3/15m`) |
| `POST` | `/api/rider/auth/forgot-password/verify-otp` | OTP + IP/Device Limit | Stage C Step 2: Verify `{ identifier, otp }`, return single-use `resetToken` |
| `POST` | `/api/rider/auth/reset-password` | OTP / `resetToken` | Stage C Step 3: Reset password via `{ identifier, otp, newPassword }` or `{ resetToken, newPassword }`; revokes all sessions |
| `GET` | `/api/rider/auth/me` | Rider Bearer JWT | Current authenticated rider profile |
| `GET` | `/api/rider/auth/sessions` | Rider Bearer JWT | List active authenticated rider sessions |
| `DELETE` | `/api/rider/auth/sessions/:sessionId` | Rider Bearer JWT | Revoke a specific rider session |

---

## 3. Rider Operational Endpoints (`/api/rider`)

All `/api/rider/*` operational routes require `requireRiderAuth` AND `requireActiveRider` (`accountStatus === "ACTIVE"`, `isActive === true`, `mustChangePassword === false`).

### Shifts & Dashboard
- `POST /api/rider/shift/start` (alias `/api/rider/shifts/start`) — Start operational shift, set availability `AVAILABLE`, activate scheduled assignments for today.
- `POST /api/rider/shift/end` (alias `/api/rider/shifts/end`) — End shift (`{ force?: boolean }` if tasks in progress).
- `GET /api/rider/dashboard` — Today's slot summary, pending/completed pickup & delivery counts, collection totals.
- `GET /api/rider/slots?date=YYYY-MM-DD&status=...` — Paginated slot assignments for logged-in rider.
- `GET /api/rider/orders` & `GET /api/rider/tasks` — Paginated tasks with order details (`?date=...&slotId=...&operationType=PICKUP|DELIVERY&statusGroup=...&status=...&search=...&page=1&limit=20`).
- `GET /api/rider/tasks/:taskId` — Single task detail with authoritative payment eligibility.
- `GET /api/rider/orders/:orderId` — Order details + tasks + payment collections (strictly scoped to assigned rider).
- `GET /api/rider/activity?page=1&limit=20` — Rider's immutable activity log.
- `GET /api/rider/notifications?page=1&limit=20` — Operational notification feed with `isRead` & `unreadCount`.
- `PATCH /api/rider/notifications/:notificationId/read` & `POST /api/rider/notifications/read-all` — Mark notifications read.
- `GET /api/rider/notifications/push/vapid-key`, `POST /api/rider/notifications/push/subscribe`, `POST /api/rider/notifications/push/unsubscribe` — Web Push endpoints.
- `GET /api/rider/support`, `GET /api/rider/support/tickets`, `POST /api/rider/support/tickets` — Rider support metadata & tickets.

### Task Workflow Transitions
State machine: `ASSIGNED -> ACCEPTED -> STARTED/ON_THE_WAY -> ARRIVED -> COMPLETED (PICKED_UP/DELIVERED)` (or `FAILED` from `ACCEPTED`/`STARTED`/`ARRIVED`).

- `PATCH /api/rider/tasks/:taskId/status` — Unified workflow transition endpoint (`{ status, notes?, customerConfirmed?, proofPhotoUrl? }`).
- `POST /api/rider/tasks/:taskId/proof` — Upload task proof image (`multipart/form-data` field `photo`).
- `PATCH /api/rider/tasks/:taskId/accept` — Accept task; ensures pending PICKUP order transitions cleanly to `accepted` (`acceptedAt`) and logs pickup acceptance in Order history.
- `PATCH /api/rider/tasks/:taskId/start` — Start trip; transitions `ready-for-delivery` DELIVERY order to `out-for-delivery`.
- `PATCH /api/rider/tasks/:taskId/arrive` — Mark arrival at customer address (`{ latitude?, longitude? }`).
- `PATCH /api/rider/tasks/:taskId/complete` — Complete task (`{ proofImages?, confirmationDetails? }`):
  - **PICKUP**: Marks Order `picked-up` (`pickedUpAt`). Does NOT mark order `completed`.
  - **DELIVERY**: Verifies Order is `paid` or has verified QR/Cash `RiderPaymentCollection`; marks Order `completed` & `deliveredAt`.
- `PATCH /api/rider/tasks/:taskId/failed-attempt` — Record failed delivery/pickup (`{ reason, notes?, proofImages? }`).

### Payment Collection (UPI QR & Cash)
- `GET /api/rider/payments` — Payments overview (`outstandingTotal`, `collectedTodayTotal`, `eligibleTasks`, `transactions`).
- `POST /api/rider/payments/qr` & `POST /api/rider/tasks/:taskId/payment/qr` — Generate (or reuse active) Razorpay dynamic single-use `upi_qr` tied to server-computed order total.
- `GET /api/rider/payments/:collectionId/status` & `GET /api/rider/tasks/:taskId/payment/status` — Inspect payment collection status (automatically transitions expired QRs to `EXPIRED`).
- `GET /api/rider/payments/history?paymentMethod=UPI_QR|CASH&page=1&limit=20` — Paginated payment history for rider.
- `POST /api/rider/payments/cash` & `POST /api/rider/tasks/:taskId/payment/cash` — Record offline cash collected matching exact payable total.

> **Security**: Riders can NEVER self-verify a UPI QR payment. Only signed Razorpay webhooks (`/api/payment/webhook` on Customer API and `/api/payment/razorpay/webhook` on Admin API) settle `UPI_QR` collections as `WEBHOOK_VERIFIED` and `COLLECTED`.

---

## 4. Admin Management Endpoints (`/api/admin`)

Protected by `requireAdminAuth` + `requireRole("admin", "vendor", "superadmin")`.

### Rider Fleet Management
- `POST /api/admin/riders` — Create rider (`ZRK10001`, `PENDING_VERIFICATION`), sync linked `DeliveryPartner` bridge, email single-use 6-digit activation OTP strictly to Admin-registered email (returns `502 EMAIL_DELIVERY_FAILED` with `canRetryInvitation: true` if SMTP fails, without duplicating the saved rider).
- `GET /api/admin/riders?search=...&accountStatus=...&availabilityStatus=...&page=1&limit=20`
- `GET /api/admin/riders/:riderId`
- `PATCH /api/admin/riders/:riderId` — Update name/phone/profileImage (or trigger email verification for email change; syncs `DeliveryPartner`).
- `PATCH /api/admin/riders/:riderId/status` — Transition `ACTIVE` / `PENDING_APPROVAL` / `SUSPENDED` / `DEACTIVATED` (requires `emailVerified` + password for `ACTIVE`; immediately revokes sessions & pending OTPs when non-ACTIVE).
- `POST /api/admin/riders/:riderId/approve` — Explicitly grant Admin approval (`PENDING_APPROVAL -> ACTIVE` if email verified & password exists).
- `POST /api/admin/riders/:riderId/resend-invitation` — Regenerate & resend activation OTP cleanly (with cooldown & quota enforcement; alias: `/resend-invite`).
- `POST /api/admin/riders/:riderId/change-email` — Request official registered email change (`{ newEmail }`); sends `RIDER_EMAIL_CHANGE` OTP to candidate email without overwriting verified email yet.
- `POST /api/admin/riders/:riderId/verify-email-change` — Verify `{ otp }`, atomically update normalized email + `emailVerified: true`, sync `DeliveryPartner`, and revoke active Rider sessions.
- `POST /api/admin/riders/:riderId/reset-password`
- `POST /api/admin/riders/:riderId/revoke-sessions`
- `GET /api/admin/riders/:riderId/activity`

### Slot Allocation & Reassignment Engine
- `POST /api/admin/rider-assignments/preview` — Dry-run preview of eligible PICKUP & DELIVERY orders for `{ date, slotId, operationType, riderId?, strictDeliverySlot? }`.
- `POST /api/admin/rider-assignments` — Idempotent (`Idempotency-Key` header or `idempotencyKey`) atomic slot allocation converting matching unassigned orders into independent `RiderOrderTask`s.
- `GET /api/admin/rider-assignments?date=...&slotId=...&operationType=...&status=...&riderId=...`
- `GET /api/admin/rider-assignments/:assignmentId`
- `POST /api/admin/rider-assignments/:assignmentId/reassign` — Atomically reassign open tasks to `{ newRiderId, reason, taskIds? }`.
- `POST /api/admin/rider-assignments/:assignmentId/cancel` — Cancel assignment and uncompleted tasks (`{ reason }`).
- `PATCH /api/admin/orders/:orderId/delivery-slot` — Explicitly set `{ date, slotId, time }` on an order for delivery slot matching.

### Operational Monitoring & Analytics
- `GET /api/admin/rider-tasks?date=...&slotId=...&operationType=...&status=...&riderId=...&orderId=...`
- `GET /api/admin/rider-collections?paymentMethod=...&collectionStatus=...&verificationStatus=...&riderId=...`
- `GET /api/admin/rider-analytics?dateFrom=...&dateTo=...`

---

## 5. Socket.IO Real-Time Protocol

Connect with JWT via Socket.IO `auth: { token }`:
- **Riders**: Auto-join `rider:{riderObjectId}`. May join authorized `task:{taskId}` via `socket.emit("join:task", { taskId }, ack)`. Blocked from `admin:operations` and other riders' tasks.
- **Admins**: Auto-join `admin:operations` and `admin_dashboard`.

### Events
- Rider Room: `slot:assigned`, `slot:updated`, `task:assigned`, `task:reassigned`, `task:cancelled`, `payment:verified`, `payment:failed`, `payment:expired`
- Admin Room: `rider:online`, `rider:offline`, `shift:started`, `shift:ended`, `task:accepted`, `task:started`, `task:arrived`, `pickup:completed`, `delivery:completed`, `task:failed`, `payment:qr-generated`, `payment:verified`, `payment:failed`, `payment:expired`
