import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import dotenv from "dotenv";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";

process.env.DISABLE_AUTO_START = "true";
process.env.NODE_ENV = "test";
process.env.REDIS_ENABLED = "false";

dotenv.config({ path: new URL("../.env", import.meta.url) });

// Normalize any local .env keys that have trailing whitespace (e.g. "MONGO_URI ")
for (const [key, val] of Object.entries(process.env)) {
  const trimmed = key.trim();
  if (trimmed !== key && !process.env[trimmed]) {
    process.env[trimmed] = typeof val === "string" ? val.trim() : val;
  }
}

const { app } = await import("../server.js");
const { initRiderSocket, closeRiderSocket } = await import("../socket/riderSocket.js");
const { default: Rider } = await import("../models/Rider.js");
const { default: RiderSession } = await import("../models/RiderSession.js");
const { default: RiderSlotAssignment } = await import("../models/RiderSlotAssignment.js");
const { default: RiderOrderTask } = await import("../models/RiderOrderTask.js");
const { default: RiderPaymentCollection } = await import("../models/RiderPaymentCollection.js");
const { default: RiderActivityLog } = await import("../models/RiderActivityLog.js");
const { default: DeliveryPartner } = await import("../models/DeliveryPartner.js");
const { default: Vendor } = await import("../models/Vendor.js");
const { default: User } = await import("../models/user.model.js");
const { default: Order } = await import("../models/order.model.js");
const { hashOpaqueToken } = await import("../middleware/riderAuth.middleware.js");
const { generateRiderPaymentQr, getPaymentCollectionStatus, cancelPendingRiderPaymentCollections } = await import("../services/riderPaymentService.js");
const { default: RiderOtpChallenge } = await import("../models/RiderOtpChallenge.js");
const { setTestOtpObserver, setTestEmailSender } = await import("../services/riderOtpService.js");
const { default: PickupGarmentInspection } = await import("../models/PickupGarmentInspection.js");
const {
  setTestGarmentCloudinaryUploader,
  setTestGarmentCloudinaryDestroyer,
} = await import("../services/garmentInspectionService.js");
const { setTestProofCloudinaryUploader } = await import("../controllers/riderOps.controller.js");

const capturedOtps = [];
let smtpShouldFail = false;
setTestOtpObserver((entry) => {
  capturedOtps.push(entry);
});
setTestEmailSender(async () => {
  if (smtpShouldFail) {
    throw new Error("Simulated SMTP connection timeout");
  }
  return { messageId: "test-mock-msg-id" };
});

const uploadedCloudinaryMocks = [];
const destroyedCloudinaryPublicIds = [];
setTestGarmentCloudinaryUploader(async ({ buffer, folder, publicId, garmentInstanceId, orderKey, photoSequence }) => {
  const fullPublicId = `${folder}/${publicId}`;
  const record = {
    public_id: fullPublicId,
    secure_url: `https://res.cloudinary.com/zusko-test/image/upload/v1730000000/${fullPublicId}.jpg`,
    resource_type: "image",
    format: "jpg",
    width: 1080,
    height: 1440,
    bytes: buffer.length,
    folder,
    garmentInstanceId,
    orderKey,
    photoSequence,
  };
  uploadedCloudinaryMocks.push(record);
  return record;
});
setTestGarmentCloudinaryDestroyer(async (publicId) => {
  destroyedCloudinaryPublicIds.push(publicId);
  return { result: "ok" };
});
setTestProofCloudinaryUploader(async ({ publicIdHint }) => {
  return `https://res.cloudinary.com/zusko-test/image/upload/v1730000000/zusko/rider-proofs/${publicIdHint}.png`;
});

let uniqueJpegCounter = 0;
function createValidJpegBuffer(tag = "photo") {
  uniqueJpegCounter += 1;
  const header = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  ]);
  const payload = Buffer.from(`|${tag}|${uniqueJpegCounter}|${crypto.randomUUID()}`);
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([header, payload, eoi]);
}

async function uploadGarmentPhotoMultipart(baseUrl, token, taskId, garmentInstanceId, {
  buffer = null,
  fileName = "garment.jpg",
  mimeType = "image/jpeg",
  angleTag = "FRONT",
  description = "",
  clientUploadId = "",
} = {}) {
  const form = new FormData();
  const binary = buffer || createValidJpegBuffer(`${garmentInstanceId}_${angleTag}`);
  form.append("photo", new Blob([binary], { type: mimeType }), fileName);
  if (angleTag) form.append("angleTag", angleTag);
  if (description) form.append("description", description);
  if (clientUploadId) form.append("clientUploadId", clientUploadId);
  return apiReq(
    baseUrl,
    `/api/rider/tasks/${taskId}/garments/${encodeURIComponent(garmentInstanceId)}/photos`,
    { method: "POST", token, body: form }
  );
}

async function uploadRequiredPhotosForTask(baseUrl, token, taskId) {
  const initRes = await apiReq(baseUrl, `/api/rider/tasks/${taskId}/garments/initialize`, {
    method: "POST",
    token,
    body: { customerConsentConfirmed: true },
  });
  assert.equal(initRes.status, 200);
  const angles = ["FRONT", "BACK", "CLOSE_UP"];
  for (const garment of initRes.json.inspection.garments) {
    const needed = Math.max(0, Number(garment.minimumRequiredPhotos || 3) - Number(garment.uploadedPhotoCount || 0));
    for (let i = 0; i < needed; i += 1) {
      const up = await uploadGarmentPhotoMultipart(baseUrl, token, taskId, garment.garmentInstanceId, {
        angleTag: angles[i % angles.length],
        description: `${garment.garmentName} view ${i + 1}`,
        clientUploadId: `auto_${taskId}_${garment.garmentInstanceId}_${i + 1}`,
      });
      assert.ok([200, 201].includes(up.status), `Expected photo upload 200/201, got ${up.status}: ${JSON.stringify(up.json)}`);
    }
  }
}

function latestOtpFor(riderId, purpose) {
  for (let i = capturedOtps.length - 1; i >= 0; i -= 1) {
    if (
      capturedOtps[i].riderId === riderId &&
      (!purpose || capturedOtps[i].purpose === purpose)
    ) {
      return capturedOtps[i];
    }
  }
  return null;
}

const TEST_DB_NAME = `zusko_rider_test_${Date.now()}`;
const WEBHOOK_SECRET =
  process.env.RAZORPAY_WEBHOOK_SECRET ||
  process.env.RAZORPAY_KEY_SECRET ||
  "test_webhook_secret_key";

if (!process.env.RAZORPAY_WEBHOOK_SECRET) {
  process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;
}

function signWebhookPayload(bodyObj) {
  const raw = JSON.stringify(bodyObj);
  const sig = crypto
    .createHmac("sha256", WEBHOOK_SECRET)
    .update(raw)
    .digest("hex");
  return { raw, sig };
}

function parseSetCookies(res) {
  const list =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [];
  const map = {};
  for (const header of list) {
    const [pair] = header.split(";");
    const idx = pair.indexOf("=");
    if (idx > 0) {
      map[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
    }
  }
  return map;
}

async function apiReq(baseUrl, path, { method = "GET", token = null, cookies = null, headers = {}, body = null } = {}) {
  const reqHeaders = { ...headers };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;
  if (cookies && Object.keys(cookies).length > 0) {
    reqHeaders.Cookie = Object.entries(cookies)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join("; ");
  }
  let payload = undefined;
  if (body instanceof FormData) {
    payload = body;
  } else if (body !== null && body !== undefined) {
    reqHeaders["Content-Type"] = reqHeaders["Content-Type"] || "application/json";
    payload = typeof body === "string" ? body : JSON.stringify(body);
  }

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: reqHeaders,
    body: payload,
  });

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }

  return {
    status: res.status,
    json,
    cookies: parseSetCookies(res),
    headers: res.headers,
  };
}

// Minimal Socket.IO Engine.IO v4 HTTP long-polling client for zero-dep real Socket.IO testing
async function connectSocketPolling(baseUrl, token = null) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const hs = await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling`, { headers });
  const hsText = await hs.text();
  if (!hsText.startsWith("0")) {
    throw new Error(`Handshake failed: ${hs.status} ${hsText}`);
  }
  const meta = JSON.parse(hsText.slice(1));
  const sid = meta.sid;

  // Connect default namespace "/"
  await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${sid}`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "text/plain;charset=UTF-8" },
    body: "40",
  });

  // Poll first packet chunk
  const poll = await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${sid}`, {
    headers,
  });
  const pollText = await poll.text();
  if (pollText.includes("44")) {
    throw new Error(`Namespace auth rejected: ${pollText}`);
  }
  return { sid, initialPacket: pollText };
}

async function emitSocketAckPolling(baseUrl, sid, eventName, payload) {
  const packet = `421${JSON.stringify([eventName, payload])}`;
  const postRes = await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${sid}`, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=UTF-8" },
    body: packet,
  });
  if (!postRes.ok) {
    throw new Error(`Socket POST failed: ${postRes.status}`);
  }
  let combined = "";
  for (let i = 0; i < 6; i += 1) {
    const poll = await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${sid}`);
    const chunk = await poll.text();
    combined += chunk;
    if (combined.includes("431")) break;
  }
  return combined;
}

async function runTests() {
  const mongoUri = (process.env.MONGO_URI || "").trim();
  if (!mongoUri) {
    throw new Error("MONGO_URI missing in .env");
  }

  console.log(`Connecting to isolated test DB: ${TEST_DB_NAME}...`);
  await mongoose.connect(mongoUri, { dbName: TEST_DB_NAME });

  const httpServer = http.createServer(app);
  initRiderSocket(httpServer);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log(`Test HTTP + Socket.IO server listening on ${baseUrl}`);

  try {
    await Promise.all([
      Rider.syncIndexes(),
      RiderSession.syncIndexes(),
      RiderOtpChallenge.syncIndexes(),
      RiderSlotAssignment.syncIndexes(),
      RiderOrderTask.syncIndexes(),
      RiderPaymentCollection.syncIndexes(),
      PickupGarmentInspection.syncIndexes(),
      RiderActivityLog.syncIndexes(),
      DeliveryPartner.syncIndexes(),
    ]);
    // Seed an Admin vendor & a Customer user
    const adminVendor = await Vendor.create({
      name: "Super Ops Admin",
      email: "admin-ops@zusko.in",
      password: "HashedPasswordPlaceholder",
      role: "admin",
      isActive: true,
    });

    const customer = await User.create({
      fullName: "Test Customer",
      email: "customer@zusko.in",
      phone: "9999900001",
      role: "user",
    });

    const adminToken = jwt.sign(
      { id: String(adminVendor._id), email: adminVendor.email, role: "admin" },
      process.env.JWT_SECRET,
      { expiresIn: "1h" }
    );

    const customerToken = jwt.sign(
      { id: String(customer._id), role: "user" },
      process.env.JWT_SECRET,
      { expiresIn: "1h" }
    );

    // -------------------------------------------------------------
    // 1. Admin creates Riders (PENDING_VERIFICATION + Activation OTP) + Duplicate checks
    // -------------------------------------------------------------
    console.log("Test 1: Admin Rider creation (PENDING_VERIFICATION, HMAC OTP, DeliveryPartner bridge)...");
    const createR1 = await apiReq(baseUrl, "/api/admin/riders", {
      method: "POST",
      token: adminToken,
      body: {
        name: "Rider One",
        email: "rider1@zusko.in",
        phone: "9800000001",
        profileImage: "https://cdn.zusko.in/r1.jpg",
      },
    });
    assert.equal(createR1.status, 201);
    assert.equal(createR1.json.rider.riderId, "ZRK10001");
    assert.equal(createR1.json.rider.accountStatus, "PENDING_VERIFICATION");
    assert.equal(createR1.json.rider.emailVerified, false);
    assert.equal(createR1.json.rider.passwordHash, undefined);
    assert.ok(createR1.json.challengeId);
    assert.equal(createR1.json.maskedEmail, "ri***@zusko.in");
    assert.ok(createR1.json.rider.linkedDeliveryPartnerId);

    // Ensure DB NEVER stores plaintext OTP (only keyed HMAC-SHA256 hex digest)
    const r1ActOtpRecord = latestOtpFor("ZRK10001", "RIDER_ACTIVATION");
    assert.ok(r1ActOtpRecord && /^\d{6}$/.test(r1ActOtpRecord.otp));
    const dbOtpDoc = await RiderOtpChallenge.findOne({
      challengeId: createR1.json.challengeId,
    })
      .select("+otpHash")
      .lean();
    assert.ok(dbOtpDoc);
    assert.notEqual(dbOtpDoc.otpHash, r1ActOtpRecord.otp);
    assert.equal(dbOtpDoc.otpHash.length, 64);
    assert.equal(dbOtpDoc.targetEmail, "rider1@zusko.in");
    assert.equal(dbOtpDoc.purpose, "RIDER_ACTIVATION");

    // Duplicate email & duplicate phone rejected
    const dupEmail = await apiReq(baseUrl, "/api/admin/riders", {
      method: "POST",
      token: adminToken,
      body: { name: "Dup", email: "rider1@zusko.in", phone: "9800000099" },
    });
    assert.equal(dupEmail.status, 409);

    // Unverified rider cannot log in
    const unverifiedLoginAttempt = await apiReq(baseUrl, "/api/rider/auth/login", {
      method: "POST",
      body: { email: "rider1@zusko.in", password: "AnyPassword@123" },
    });
    assert.equal(unverifiedLoginAttempt.status, 401);

    const createR2 = await apiReq(baseUrl, "/api/admin/riders", {
      method: "POST",
      token: adminToken,
      body: { name: "Rider Two", email: "rider2@zusko.in", phone: "9800000002" },
    });
    assert.equal(createR2.status, 201);
    assert.equal(createR2.json.rider.riderId, "ZRK10002");

    const createR3 = await apiReq(baseUrl, "/api/admin/riders", {
      method: "POST",
      token: adminToken,
      body: { name: "Rider Three", email: "rider3@zusko.in", phone: "9800000003" },
    });
    assert.equal(createR3.status, 201);

    // Create Rider 4 with requireApproval=true to verify Admin Approval gating
    const createR4 = await apiReq(baseUrl, "/api/admin/riders", {
      method: "POST",
      token: adminToken,
      body: {
        name: "Rider Four Security",
        email: "rider4@zusko.in",
        phone: "9800000004",
        requireApproval: true,
      },
    });
    assert.equal(createR4.status, 201);
    assert.equal(createR4.json.rider.adminApproved, false);

    // -------------------------------------------------------------
    // 2. Stage A: First-Time Rider Activation (OTP -> emailVerified -> Argon2id Password -> Admin Approval Gate)
    // -------------------------------------------------------------
    console.log("Test 2: Stage A Activation (OTP verify, emailVerified!=access, Argon2id, Admin approval gate)...");

    // Cross-purpose rejection: Activation OTP challenge cannot be submitted to Login Verify OTP!
    const purposeMismatchRes = await apiReq(baseUrl, "/api/rider/auth/login/verify-otp", {
      method: "POST",
      body: { challengeId: createR1.json.challengeId, otp: r1ActOtpRecord.otp },
    });
    assert.equal(purposeMismatchRes.status, 403);
    assert.equal(purposeMismatchRes.json.code, "OTP_PURPOSE_MISMATCH");

    // Step 1: Verify R1 OTP -> marks emailVerified=true, grants NO dashboard tokens yet
    const verifyAct1 = await apiReq(baseUrl, "/api/rider/auth/activation/verify-otp", {
      method: "POST",
      body: { identifier: "ZRK10001", otp: r1ActOtpRecord.otp },
    });
    assert.equal(verifyAct1.status, 200);
    assert.equal(verifyAct1.json.emailVerified, true);
    assert.equal(verifyAct1.json.accessToken, undefined);
    assert.ok(verifyAct1.json.activationToken);

    // Step 2: Complete activation with strong password -> ACTIVE, redirects to /login (issues NO tokens)
    const completeAct1 = await apiReq(baseUrl, "/api/rider/auth/activation/complete", {
      method: "POST",
      body: {
        identifier: "ZRK10001",
        activationToken: verifyAct1.json.activationToken,
        password: "Rider1@Password",
      },
    });
    assert.equal(completeAct1.status, 200);
    assert.equal(completeAct1.json.accountStatus, "ACTIVE");
    assert.equal(completeAct1.json.redirectTo, "/login");
    assert.equal(completeAct1.json.accessToken, undefined);

    // Replay consumed activation OTP / token MUST fail
    const act1Reuse = await apiReq(baseUrl, "/api/rider/auth/activation/complete", {
      method: "POST",
      body: {
        identifier: "ZRK10001",
        activationToken: verifyAct1.json.activationToken,
        password: "Rider1@Password2",
      },
    });
    assert.equal(act1Reuse.status, 409);

    const dbR1 = await Rider.findOne({ riderId: "ZRK10001" }).select("+passwordHash");
    assert.ok(dbR1.passwordHash.startsWith("$argon2id$"));

    // Activate R2 & R3 directly via /activation/complete with identifier + otp + password
    const r2Otp = latestOtpFor("ZRK10002", "RIDER_ACTIVATION").otp;
    const act2Res = await apiReq(baseUrl, "/api/rider/auth/activation/complete", {
      method: "POST",
      body: { identifier: "rider2@zusko.in", otp: r2Otp, password: "Rider2@Password" },
    });
    assert.equal(act2Res.status, 200);
    assert.equal(act2Res.json.accountStatus, "ACTIVE");

    const r3Otp = latestOtpFor("ZRK10003", "RIDER_ACTIVATION").otp;
    const act3Res = await apiReq(baseUrl, "/api/rider/auth/activation/complete", {
      method: "POST",
      body: { identifier: "ZRK10003", otp: r3Otp, password: "Rider3@Password" },
    });
    assert.equal(act3Res.status, 200);
    assert.equal(act3Res.json.accountStatus, "ACTIVE");

    // Verify Rider 4 (requireApproval=true): OTP + Password moves to PENDING_APPROVAL and login is blocked until Admin approves!
    const r4Otp = latestOtpFor("ZRK10004", "RIDER_ACTIVATION").otp;
    const act4Res = await apiReq(baseUrl, "/api/rider/auth/activation/complete", {
      method: "POST",
      body: { identifier: "ZRK10004", otp: r4Otp, password: "Rider4@Password" },
    });
    assert.equal(act4Res.status, 200);
    assert.equal(act4Res.json.accountStatus, "PENDING_APPROVAL");
    assert.equal(act4Res.json.requiresAdminApproval, true);

    const loginR4Blocked = await apiReq(baseUrl, "/api/rider/auth/login", {
      method: "POST",
      body: { email: "rider4@zusko.in", password: "Rider4@Password" },
    });
    assert.equal(loginR4Blocked.status, 403);
    assert.equal(loginR4Blocked.json.code, "ADMIN_APPROVAL_REQUIRED");

    const approveR4 = await apiReq(baseUrl, "/api/admin/riders/ZRK10004/approve", {
      method: "POST",
      token: adminToken,
    });
    assert.equal(approveR4.status, 200);
    assert.equal(approveR4.json.rider.accountStatus, "ACTIVE");

    // -------------------------------------------------------------
    // 3. Stage B (2-Step Login + Cooldown/Quota/Attempts/Expiry/Invalidation) & Refresh Rotation + Reuse Detection
    // -------------------------------------------------------------
    console.log("Test 3: Stage B 2-Step Login, OTP Security Controls, Expiry, Email Change & SMTP Failure...");

    // Step 1 Login for R1 -> returns ONLY challengeId + resend eligibility, NO tokens!
    const loginStep1R1 = await apiReq(baseUrl, "/api/rider/auth/login", {
      method: "POST",
      body: { email: "rider1@zusko.in", password: "Rider1@Password" },
    });
    assert.equal(loginStep1R1.status, 200);
    assert.equal(loginStep1R1.json.step, "OTP_VERIFICATION_REQUIRED");
    assert.ok(loginStep1R1.json.challengeId);
    assert.equal(loginStep1R1.json.resendEligible, true);
    assert.equal(loginStep1R1.json.accessToken, undefined);
    assert.equal(loginStep1R1.cookies.zusko_rider_refresh, undefined);
    assert.equal(loginStep1R1.json.maskedEmail, "ri***@zusko.in");

    // Verify 60s resend cooldown blocks immediate resend on R1
    const cooldownHit = await apiReq(baseUrl, "/api/rider/auth/login/resend-otp", {
      method: "POST",
      body: { challengeId: loginStep1R1.json.challengeId },
    });
    assert.equal(cooldownHit.status, 429);
    assert.equal(cooldownHit.json.code, "OTP_RESEND_COOLDOWN");

    // Step 2 Verify Login OTP for R1 -> consumes OTP & issues 12m JWT + rotating cookies
    const r1LoginOtp = latestOtpFor("ZRK10001", "RIDER_LOGIN").otp;
    const loginStep2R1 = await apiReq(baseUrl, "/api/rider/auth/login/verify-otp", {
      method: "POST",
      body: { challengeId: loginStep1R1.json.challengeId, otp: r1LoginOtp },
    });
    assert.equal(loginStep2R1.status, 200);
    assert.ok(loginStep2R1.json.accessToken);
    assert.ok(loginStep2R1.cookies.zusko_rider_refresh);
    const r1InitialCookies = loginStep2R1.cookies;

    // One-time use check: re-submitting same OTP challenge fails
    const loginOtpReplay = await apiReq(baseUrl, "/api/rider/auth/login/verify-otp", {
      method: "POST",
      body: { challengeId: loginStep1R1.json.challengeId, otp: r1LoginOtp },
    });
    assert.equal(loginOtpReplay.status, 409);

    // Missing CSRF rejected on /refresh
    const refreshNoCsrf = await apiReq(baseUrl, "/api/rider/auth/refresh", {
      method: "POST",
      cookies: r1InitialCookies,
    });
    assert.equal(refreshNoCsrf.status, 403);

    // Valid refresh rotates cookie
    const refreshOk = await apiReq(baseUrl, "/api/rider/auth/refresh", {
      method: "POST",
      cookies: r1InitialCookies,
      headers: { "x-csrf-token": r1InitialCookies.zusko_rider_csrf },
    });
    assert.equal(refreshOk.status, 200);
    const r1RotatedCookies = refreshOk.cookies;
    assert.notEqual(
      r1RotatedCookies.zusko_rider_refresh,
      r1InitialCookies.zusko_rider_refresh
    );

    // Replay OLD refresh token -> Token Reuse Attack detected & revokes family!
    const replayAttack = await apiReq(baseUrl, "/api/rider/auth/refresh", {
      method: "POST",
      cookies: r1InitialCookies,
      headers: { "x-csrf-token": r1InitialCookies.zusko_rider_csrf },
    });
    assert.equal(replayAttack.status, 401);
    assert.equal(replayAttack.json.code, "REFRESH_TOKEN_REUSE_DETECTED");

    const postRevokeRefresh = await apiReq(baseUrl, "/api/rider/auth/refresh", {
      method: "POST",
      cookies: r1RotatedCookies,
      headers: { "x-csrf-token": r1RotatedCookies.zusko_rider_csrf },
    });
    assert.equal(postRevokeRefresh.status, 401);

    // Fresh 2-Step login for R1, R2, R3
    async function twoStepLogin(email, password, riderCode) {
      const s1 = await apiReq(baseUrl, "/api/rider/auth/login", {
        method: "POST",
        body: { email, password },
      });
      assert.equal(s1.status, 200, `Expected Step 1 200 for ${riderCode}, got ${s1.status}: ${JSON.stringify(s1.json)}`);
      const code = latestOtpFor(riderCode, "RIDER_LOGIN").otp;
      const s2 = await apiReq(baseUrl, "/api/rider/auth/login/verify-otp", {
        method: "POST",
        body: { challengeId: s1.json.challengeId, otp: code },
      });
      assert.equal(s2.status, 200, `Expected Step 2 200 for ${riderCode}, got ${s2.status}`);
      return s2.json;
    }

    // Simulate >60s elapsed after previous verified session before logging R1 in again
    await RiderOtpChallenge.collection.updateMany(
      { riderId: dbR1._id, purpose: "RIDER_LOGIN" },
      { $set: { createdAt: new Date(Date.now() - 65000), lastSentAt: new Date(Date.now() - 65000) } }
    );
    const r1Login2 = await twoStepLogin("rider1@zusko.in", "Rider1@Password", "ZRK10001");
    const r2Login1 = await twoStepLogin("rider2@zusko.in", "Rider2@Password", "ZRK10002");
    const r3Login1 = await twoStepLogin("rider3@zusko.in", "Rider3@Password", "ZRK10003");
    const r1Auth = r1Login2.accessToken;
    const r2Auth = r2Login1.accessToken;
    const r3Auth = r3Login1.accessToken;

    // Test OTP security rules on ZRK10004:
    const r4LoginS1 = await apiReq(baseUrl, "/api/rider/auth/login", {
      method: "POST",
      body: { email: "rider4@zusko.in", password: "Rider4@Password" },
    });
    assert.equal(r4LoginS1.status, 200);
    const r4Challenge1 = r4LoginS1.json.challengeId;
    const r4Otp1 = latestOtpFor("ZRK10004", "RIDER_LOGIN").otp;

    // Wrong OTP fails up to 5 times and exhausts challenge
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const wrong = await apiReq(baseUrl, "/api/rider/auth/login/verify-otp", {
        method: "POST",
        body: { challengeId: r4Challenge1, otp: "000000" === r4Otp1 ? "111111" : "000000" },
      });
      assert.equal(wrong.status, attempt === 5 ? 429 : 401);
    }
    const exhaustedVerify = await apiReq(baseUrl, "/api/rider/auth/login/verify-otp", {
      method: "POST",
      body: { challengeId: r4Challenge1, otp: r4Otp1 },
    });
    assert.equal(exhaustedVerify.status, 429);
    assert.equal(exhaustedVerify.json.code, "OTP_MAX_ATTEMPTS_EXCEEDED");

    // Stage C Password Recovery on ZRK10004 (sends OTP ONLY to rider4@zusko.in in DB, NOT spoofed attacker email)
    const r4SessionBeforeReset = await RiderSession.countDocuments({
      riderId: (await Rider.findOne({ riderId: "ZRK10004" }))._id,
    });
    assert.ok(r4SessionBeforeReset >= 0);

    const forgotR4 = await apiReq(baseUrl, "/api/rider/auth/forgot-password", {
      method: "POST",
      body: { identifier: "ZRK10004", email: "attacker-override@evil.com" },
    });
    assert.equal(forgotR4.status, 200);
    const recRecord = latestOtpFor("ZRK10004", "RIDER_PASSWORD_RESET");
    assert.ok(recRecord);
    assert.equal(recRecord.targetEmail, "rider4@zusko.in");

    // Account limit 3 OTPs per 15m check (ZRK10004 sent Activation=1, Login=2, Recovery=3 -> 4th must 429!)
    const limitExceeded = await apiReq(baseUrl, "/api/rider/auth/forgot-password/resend-otp", {
      method: "POST",
      body: { identifier: "ZRK10004" },
    });
    assert.equal(limitExceeded.status, 429);
    assert.equal(limitExceeded.json.code, "OTP_ACCOUNT_LIMIT_EXCEEDED");

    // Complete password reset using R4's valid recovery OTP
    const resetR4 = await apiReq(baseUrl, "/api/rider/auth/reset-password", {
      method: "POST",
      body: {
        identifier: "ZRK10004",
        otp: recRecord.otp,
        newPassword: "Rider4@ResetPass99",
      },
    });
    assert.equal(resetR4.status, 200);

    // Admin Change-Email + Verify-Email-Change + Expired OTP check on ZRK10005
    const createR5 = await apiReq(baseUrl, "/api/admin/riders", {
      method: "POST",
      token: adminToken,
      body: { name: "Rider Five", email: "rider5@zusko.in", phone: "9800000005" },
    });
    assert.equal(createR5.status, 201);
    const oldActChallengeId = createR5.json.challengeId;
    const oldActOtp = latestOtpFor("ZRK10005", "RIDER_ACTIVATION").otp;

    // Frontend Step 1 /activate/send-otp right after creation returns existing pending challenge cleanly
    const sendOtpAlias = await apiReq(baseUrl, "/api/rider/auth/activate/send-otp", {
      method: "POST",
      body: { identifier: "ZRK10005" },
    });
    assert.equal(sendOtpAlias.status, 200);
    assert.equal(sendOtpAlias.json.alreadySentRecently, true);
    assert.equal(sendOtpAlias.json.challengeId, oldActChallengeId);

    await RiderOtpChallenge.collection.updateOne(
      { challengeId: oldActChallengeId },
      { $set: { createdAt: new Date(Date.now() - 65000), lastSentAt: new Date(Date.now() - 65000) } }
    );
    const resendAct5 = await apiReq(baseUrl, "/api/rider/auth/activation/resend-otp", {
      method: "POST",
      body: { identifier: "ZRK10005" },
    });
    assert.equal(resendAct5.status, 200);
    const newActChallengeId = resendAct5.json.challengeId;
    const newActOtp = latestOtpFor("ZRK10005", "RIDER_ACTIVATION").otp;
    assert.notEqual(newActChallengeId, oldActChallengeId);

    const tryOldActOtp = await apiReq(baseUrl, "/api/rider/auth/activation/verify-otp", {
      method: "POST",
      body: { identifier: "ZRK10005", challengeId: oldActChallengeId, otp: oldActOtp },
    });
    assert.equal(tryOldActOtp.status, 400);
    assert.equal(tryOldActOtp.json.code, "OTP_SUPERSEDED");

    // Expired OTP rejection check (backdate expiresAt)
    await RiderOtpChallenge.collection.updateOne(
      { challengeId: newActChallengeId },
      { $set: { expiresAt: new Date(Date.now() - 5000) } }
    );
    const expiredCheck = await apiReq(baseUrl, "/api/rider/auth/activation/verify-otp", {
      method: "POST",
      body: { identifier: "ZRK10005", challengeId: newActChallengeId, otp: newActOtp },
    });
    assert.equal(expiredCheck.status, 400);
    assert.equal(expiredCheck.json.code, "OTP_EXPIRED");

    // Admin initiates Email Change on ZRK10005 (RIDER_EMAIL_CHANGE) & verifies
    const changeEmailReq = await apiReq(baseUrl, "/api/admin/riders/ZRK10005/change-email", {
      method: "POST",
      token: adminToken,
      body: { newEmail: "rider5.updated@zusko.in" },
    });
    assert.equal(changeEmailReq.status, 200);
    const ecOtp = latestOtpFor("ZRK10005", "RIDER_EMAIL_CHANGE");
    assert.equal(ecOtp.targetEmail, "rider5.updated@zusko.in");

    const verifyEmailChange = await apiReq(baseUrl, "/api/admin/riders/ZRK10005/verify-email-change", {
      method: "POST",
      token: adminToken,
      body: { challengeId: changeEmailReq.json.challengeId, otp: ecOtp.otp },
    });
    assert.equal(verifyEmailChange.status, 200);
    assert.equal(verifyEmailChange.json.rider.email, "rider5.updated@zusko.in");
    assert.equal(verifyEmailChange.json.rider.emailVerified, true);

    // Email verification alone (before password setup) cannot log in or issue access tokens
    const loginBeforePass = await apiReq(baseUrl, "/api/rider/auth/login", {
      method: "POST",
      body: { email: "rider5.updated@zusko.in", password: "AnyPassword@1" },
    });
    assert.equal(loginBeforePass.status, 401);

    // Case 13: SMTP failure handling -> clear 502 error, rider preserved cleanly, resend-invitation recovers with ZERO duplicates!
    smtpShouldFail = true;
    const smtpFailCreate = await apiReq(baseUrl, "/api/admin/riders", {
      method: "POST",
      token: adminToken,
      body: { name: "Rider Six", email: "rider6@zusko.in", phone: "9800000006" },
    });
    assert.equal(smtpFailCreate.status, 502);
    assert.equal(smtpFailCreate.json.code, "EMAIL_DELIVERY_FAILED");
    assert.equal(smtpFailCreate.json.otpSent, false);
    assert.equal(smtpFailCreate.json.canRetryInvitation, true);
    const r6Code = smtpFailCreate.json.rider.riderId;

    smtpShouldFail = false;
    const retryResend = await apiReq(baseUrl, `/api/admin/riders/${r6Code}/resend-invitation`, {
      method: "POST",
      token: adminToken,
    });
    assert.equal(retryResend.status, 200);
    assert.equal(retryResend.json.otpSent, true);
    const totalR6 = await Rider.countDocuments({ email: "rider6@zusko.in" });
    assert.equal(totalR6, 1);

    // -------------------------------------------------------------
    // 4. Role Isolation & mustChangePassword & Suspension Lockout
    // -------------------------------------------------------------
    console.log("Test 4: Role isolation, forced password change & suspension lockout...");
    assert.equal((await apiReq(baseUrl, "/api/admin/riders", { token: r1Auth })).status, 403);
    assert.equal((await apiReq(baseUrl, "/api/admin/riders", { token: customerToken })).status, 403);
    assert.equal((await apiReq(baseUrl, "/api/rider/dashboard", { token: adminToken })).status, 401);
    assert.equal((await apiReq(baseUrl, "/api/rider/dashboard", { token: customerToken })).status, 401);
    // Existing Admin & Customer endpoints still work normally
    assert.equal((await apiReq(baseUrl, "/api/admin/riders", { token: adminToken })).status, 200);
    const custOrdersCheck = await apiReq(baseUrl, "/api/orders", { token: customerToken });
    assert.ok(custOrdersCheck.status === 200 || custOrdersCheck.status === 404);

    // Forced password change via Admin reset-password triggers operational lockout
    const adminReset = await apiReq(baseUrl, "/api/admin/riders/ZRK10002/reset-password", {
      method: "POST",
      token: adminToken,
    });
    assert.equal(adminReset.status, 200);
    assert.equal((await apiReq(baseUrl, "/api/rider/dashboard", { token: r2Auth })).status, 401);

    // Re-login R2 (2-Step) while mustChangePassword=true -> dashboard blocked until change-password
    // Advance cooldown timestamps (>60s) for ZRK10002 so back-to-back test login can issue fresh challenge
    const r2DocForCooldown = await Rider.findOne({ riderId: "ZRK10002" });
    const pastTsR2 = new Date(Date.now() - 65000);
    await RiderOtpChallenge.collection.updateMany(
      { riderId: r2DocForCooldown._id, purpose: "RIDER_LOGIN" },
      { $set: { createdAt: pastTsR2, lastSentAt: pastTsR2 } }
    );
    await Rider.collection.updateOne(
      { _id: r2DocForCooldown._id },
      { $set: { lastOtpSentAt: pastTsR2 } }
    );
    const loginR2Temp = await twoStepLogin("rider2@zusko.in", "Rider2@Password", "ZRK10002");
    assert.equal(loginR2Temp.mustChangePassword, true);
    const r2Blocked = await apiReq(baseUrl, "/api/rider/dashboard", {
      token: loginR2Temp.accessToken,
    });
    assert.equal(r2Blocked.status, 403);
    assert.equal(r2Blocked.json.code, "PASSWORD_CHANGE_REQUIRED");

    const r2Changed = await apiReq(baseUrl, "/api/rider/auth/change-password", {
      method: "POST",
      token: loginR2Temp.accessToken,
      body: { currentPassword: "Rider2@Password", newPassword: "Rider2@NewPass99" },
    });
    assert.equal(r2Changed.status, 200);
    const r2FreshAuth = r2Changed.json.accessToken;
    assert.equal((await apiReq(baseUrl, "/api/rider/dashboard", { token: r2FreshAuth })).status, 200);

    // Suspension immediate lockout on R3, then reactivate & 2-step relogin
    const suspR3 = await apiReq(baseUrl, "/api/admin/riders/ZRK10003/status", {
      method: "PATCH",
      token: adminToken,
      body: { accountStatus: "SUSPENDED", reason: "Policy check" },
    });
    assert.equal(suspR3.status, 200);
    assert.equal((await apiReq(baseUrl, "/api/rider/dashboard", { token: r3Auth })).status, 403);

    await apiReq(baseUrl, "/api/admin/riders/ZRK10003/status", {
      method: "PATCH",
      token: adminToken,
      body: { accountStatus: "ACTIVE", reason: "Cleared" },
    });
    // Advance cooldown timestamps (>60s) for ZRK10003 after reactivation before test re-login
    const r3DocForCooldown = await Rider.findOne({ riderId: "ZRK10003" });
    const pastTsR3 = new Date(Date.now() - 65000);
    await RiderOtpChallenge.collection.updateMany(
      { riderId: r3DocForCooldown._id, purpose: "RIDER_LOGIN" },
      { $set: { createdAt: pastTsR3, lastSentAt: pastTsR3 } }
    );
    await Rider.collection.updateOne(
      { _id: r3DocForCooldown._id },
      { $set: { lastOtpSentAt: pastTsR3 } }
    );
    const r3Relogin = await twoStepLogin("rider3@zusko.in", "Rider3@Password", "ZRK10003");
    const r3FreshAuth = r3Relogin.accessToken;

    // -------------------------------------------------------------
    // 5. Slot Assignment Engine: Preview, Allocation, Exclusions, Idempotency & Pickup/Delivery Split
    // -------------------------------------------------------------
    console.log("Test 5: Slot preview, idempotent allocation, exclusions & Pickup/Delivery split...");
    const targetDate = "2026-12-05";
    const orderPickupEligible = await Order.create({
      orderId: "ZSK_TEST_001",
      vendorId: adminVendor._id,
      userId: customer._id,
      customerName: "Ananya Verma",
      customerEmail: "ananya@zusko.in",
      customerPhone: "9811111111",
      address: { fullAddress: "22B Baker St", city: "New Delhi", pincode: "110001" },
      pickup: { date: targetDate, time: "9 AM - 12 PM", isCustomSlot: false },
      items: [{ name: "Steam Iron Shirt", service: "Steam Iron", price: 250, qty: 2 }],
      total: 500,
      status: "accepted",
      payment: { method: "ONLINE", status: "pending", amount: 500 },
    });

    // Cancelled order MUST be excluded
    await Order.create({
      orderId: "ZSK_TEST_CANCELLED",
      vendorId: adminVendor._id,
      userId: customer._id,
      customerName: "Skip Cancelled",
      customerEmail: "skipc@zusko.in",
      customerPhone: "9811111112",
      pickup: { date: targetDate, time: "9 AM - 12 PM" },
      items: [{ name: "Laundry", service: "Wash & Fold", price: 100, qty: 1 }],
      total: 100,
      status: "cancelled",
      payment: { method: "COD", status: "pending" },
    });

    // Already completed order MUST be excluded
    await Order.create({
      orderId: "ZSK_TEST_DONE",
      vendorId: adminVendor._id,
      userId: customer._id,
      customerName: "Skip Done",
      customerEmail: "skipd@zusko.in",
      customerPhone: "9811111113",
      pickup: { date: targetDate, time: "9 AM - 12 PM" },
      items: [{ name: "Laundry", service: "Wash & Fold", price: 100, qty: 1 }],
      total: 100,
      status: "completed",
      payment: { method: "COD", status: "paid" },
    });

    // Order eligible for CASH test later
    const orderCashDelivery = await Order.create({
      orderId: "ZSK_TEST_CASH",
      vendorId: adminVendor._id,
      userId: customer._id,
      customerName: "Cash Customer",
      customerEmail: "cashc@zusko.in",
      customerPhone: "9811111114",
      address: { fullAddress: "Sector 18 Noida", city: "Noida", pincode: "201301" },
      pickup: { date: targetDate, time: "12 PM - 3 PM" },
      delivery: { date: targetDate, slotId: "SLOT_12_15", time: "12 PM - 3 PM" },
      items: [{ name: "Wash & Fold", service: "Wash & Fold", price: 320, qty: 1 }],
      total: 320,
      status: "ready-for-delivery",
      payment: { method: "COD", status: "pending", amount: 320 },
    });

    const previewRes = await apiReq(baseUrl, "/api/admin/rider-assignments/preview", {
      method: "POST",
      token: adminToken,
      body: {
        riderId: "ZRK10001",
        date: targetDate,
        slotId: "SLOT_09_12",
        operationType: "PICKUP",
      },
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.json.preview.summary.pickupCount, 1);
    assert.equal(previewRes.json.preview.pickupOrders[0].orderId, "ZSK_TEST_001");

    const idemKey = "idem_pickup_slot_001";
    const assignPickup1 = await apiReq(baseUrl, "/api/admin/rider-assignments", {
      method: "POST",
      token: adminToken,
      headers: { "Idempotency-Key": idemKey },
      body: {
        riderId: "ZRK10001",
        date: targetDate,
        slotId: "SLOT_09_12",
        operationType: "PICKUP",
      },
    });
    assert.equal(assignPickup1.status, 201);
    assert.equal(assignPickup1.json.assignedTasksCount, 1);
    const pickupTask = assignPickup1.json.tasks[0];

    // Idempotent replay returns 200 with zero duplicates
    const assignReplay = await apiReq(baseUrl, "/api/admin/rider-assignments", {
      method: "POST",
      token: adminToken,
      headers: { "Idempotency-Key": idemKey },
      body: {
        riderId: "ZRK10001",
        date: targetDate,
        slotId: "SLOT_09_12",
        operationType: "PICKUP",
      },
    });
    assert.equal(assignReplay.status, 200);
    assert.equal(assignReplay.json.idempotentReplay, true);

    // Overlapping slot without idem key rejected 409
    const dupSlotErr = await apiReq(baseUrl, "/api/admin/rider-assignments", {
      method: "POST",
      token: adminToken,
      body: {
        riderId: "ZRK10001",
        date: targetDate,
        slotId: "SLOT_09_12",
        operationType: "PICKUP",
      },
    });
    assert.equal(dupSlotErr.status, 409);

    // -------------------------------------------------------------
    // 6. Rider 1 Pickup Workflow + Invalid Jump Check + Order Status Sync
    // -------------------------------------------------------------
    console.log("Test 6: Rider 1 Pickup workflow + invalid jump check + shift start...");
    assert.equal((await apiReq(baseUrl, "/api/rider/shift/start", { method: "POST", token: r1Auth })).status, 200);

    // Invalid jump ASSIGNED -> complete MUST fail 409
    const badJump = await apiReq(baseUrl, `/api/rider/tasks/${pickupTask.taskId}/complete`, {
      method: "PATCH",
      token: r1Auth,
    });
    assert.equal(badJump.status, 409);

    assert.equal((await apiReq(baseUrl, `/api/rider/tasks/${pickupTask.taskId}/accept`, { method: "PATCH", token: r1Auth })).status, 200);
    assert.equal((await apiReq(baseUrl, `/api/rider/tasks/${pickupTask.taskId}/start`, { method: "PATCH", token: r1Auth })).status, 200);
    assert.equal((await apiReq(baseUrl, `/api/rider/tasks/${pickupTask.taskId}/arrive`, { method: "PATCH", token: r1Auth })).status, 200);

    // Pickup completion MUST reject 412 GARMENT_PHOTOS_REQUIRED before garment photos are uploaded
    const pickupMissingPhotos = await apiReq(baseUrl, `/api/rider/tasks/${pickupTask.taskId}/complete`, {
      method: "PATCH",
      token: r1Auth,
    });
    assert.equal(pickupMissingPhotos.status, 412);
    assert.equal(pickupMissingPhotos.json.code, "GARMENT_PHOTOS_REQUIRED");

    // Upload mandatory 3 photos per physical garment (ZSK_TEST_001 has qty: 2 Shirts)
    await uploadRequiredPhotosForTask(baseUrl, r1Auth, pickupTask.taskId);

    assert.equal((await apiReq(baseUrl, `/api/rider/tasks/${pickupTask.taskId}/complete`, { method: "PATCH", token: r1Auth })).status, 200);

    // Verify order moved to picked-up (NOT completed) & pickupPartner preserved
    const afterPickupOrder = await Order.findById(orderPickupEligible._id)
      .populate("pickupPartner.partnerId", "fullName mobileNumber avatar")
      .lean();
    assert.equal(afterPickupOrder.status, "picked-up");
    assert.equal(afterPickupOrder.pickupPartner.status, "completed");
    assert.equal(afterPickupOrder.pickupPartner.partnerId.fullName, "Rider One");

    // -------------------------------------------------------------
    // 7. Same Order Processed -> Ready-for-Delivery -> Assigned to DIFFERENT Rider 2, Reassigned to Rider 3
    // -------------------------------------------------------------
    console.log("Test 7: Independent Delivery assignment to Rider 2 & Atomic Reassignment to Rider 3...");
    await Order.updateOne(
      { _id: orderPickupEligible._id },
      {
        $set: {
          status: "ready-for-delivery",
          delivery: { date: targetDate, slotId: "SLOT_15_18", time: "3 PM - 6 PM" },
        },
      }
    );

    const assignDel2 = await apiReq(baseUrl, "/api/admin/rider-assignments", {
      method: "POST",
      token: adminToken,
      body: {
        riderId: "ZRK10002",
        date: targetDate,
        slotId: "SLOT_15_18",
        operationType: "DELIVERY",
      },
    });
    assert.equal(assignDel2.status, 201);
    const delAssignmentId = assignDel2.json.assignment.assignmentId;
    const oldDelTask = assignDel2.json.tasks[0];

    // Confirm Order now has Rider One in pickupPartner AND Rider Two in deliveryPartner!
    const dualRiderOrder = await Order.findById(orderPickupEligible._id)
      .populate("pickupPartner.partnerId", "fullName mobileNumber")
      .populate("deliveryPartner.partnerId", "fullName mobileNumber")
      .lean();
    assert.equal(dualRiderOrder.pickupPartner.partnerId.fullName, "Rider One");
    assert.equal(dualRiderOrder.deliveryPartner.partnerId.fullName, "Rider Two");

    // Atomically Reassign from Rider 2 -> Rider 3
    const reassignRes = await apiReq(
      baseUrl,
      `/api/admin/rider-assignments/${delAssignmentId}/reassign`,
      {
        method: "POST",
        token: adminToken,
        body: { newRiderId: "ZRK10003", reason: "Load balancing test" },
      }
    );
    assert.equal(reassignRes.status, 200);
    assert.equal(reassignRes.json.reassignedTaskCount, 1);
    const r3DelTask = reassignRes.json.tasks[0];

    // Verify old task marked REASSIGNED and Order updated to Rider Three while preserving Rider One pickup
    const oldTaskCheck = await RiderOrderTask.findById(oldDelTask._id).lean();
    assert.equal(oldTaskCheck.taskStatus, "REASSIGNED");
    const postReassignOrder = await Order.findById(orderPickupEligible._id)
      .populate("pickupPartner.partnerId", "fullName")
      .populate("deliveryPartner.partnerId", "fullName")
      .lean();
    assert.equal(postReassignOrder.pickupPartner.partnerId.fullName, "Rider One");
    assert.equal(postReassignOrder.deliveryPartner.partnerId.fullName, "Rider Three");

    // Cross-rider authorization guard: Rider 1 cannot access Rider 3's task
    const crossRider = await apiReq(baseUrl, `/api/rider/tasks/${r3DelTask.taskId}/accept`, {
      method: "PATCH",
      token: r1Auth,
    });
    assert.equal(crossRider.status, 403);

    // -------------------------------------------------------------
    // 8. Socket.IO Handshake JWT Auth & Room Authorization
    // -------------------------------------------------------------
    console.log("Test 8: Socket.IO authentication and task room authorization...");
    await assert.rejects(() => connectSocketPolling(baseUrl, null), /Handshake|AUTH_REQUIRED|rejected/);

    const r1Sock = await connectSocketPolling(baseUrl, r1Auth);
    const r3Sock = await connectSocketPolling(baseUrl, r3FreshAuth);
    assert.ok(r1Sock.sid && r3Sock.sid);

    // Rider 1 trying to join Rider 3's task room MUST fail FORBIDDEN_TASK_ROOM
    const badRoomPoll = await emitSocketAckPolling(baseUrl, r1Sock.sid, "join:task", {
      taskId: r3DelTask.taskId,
    });
    assert.ok(badRoomPoll.includes("FORBIDDEN_TASK_ROOM"));

    // Rider 3 joining OWN task room succeeds
    const goodRoomPoll = await emitSocketAckPolling(baseUrl, r3Sock.sid, "join:task", {
      taskId: r3DelTask.taskId,
    });
    assert.ok(goodRoomPoll.includes(`task:${r3DelTask._id}`));

    // -------------------------------------------------------------
    // 9. Delivery Payment Gate + Razorpay Dynamic UPI QR + Webhook Verification + Security Cases
    // -------------------------------------------------------------
    console.log("Test 9: Delivery payment gate, Razorpay QR generation, webhook HMAC/amount/replay checks...");
    assert.equal((await apiReq(baseUrl, "/api/rider/shift/start", { method: "POST", token: r3FreshAuth })).status, 200);
    assert.equal((await apiReq(baseUrl, `/api/rider/tasks/${r3DelTask.taskId}/accept`, { method: "PATCH", token: r3FreshAuth })).status, 200);
    assert.equal((await apiReq(baseUrl, `/api/rider/tasks/${r3DelTask.taskId}/start`, { method: "PATCH", token: r3FreshAuth })).status, 200);
    assert.equal((await apiReq(baseUrl, `/api/rider/tasks/${r3DelTask.taskId}/arrive`, { method: "PATCH", token: r3FreshAuth })).status, 200);

    // Unpaid delivery completion blocked with 402
    const unpaidBlock = await apiReq(baseUrl, `/api/rider/tasks/${r3DelTask.taskId}/complete`, {
      method: "PATCH",
      token: r3FreshAuth,
    });
    assert.equal(unpaidBlock.status, 402);

    // Generate Dynamic UPI QR via deterministic injected Razorpay stub
    const rider3Doc = await Rider.findOne({ riderId: "ZRK10003" });
    const mockRzpClient = {
      qrCode: {
        create: async (opts) => {
          assert.equal(opts.type, "upi_qr");
          assert.equal(opts.usage, "single_use");
          assert.equal(opts.fixed_amount, true);
          assert.equal(opts.payment_amount, 50000); // exact ₹500 in paise
          return {
            id: "qr_test_500_001",
            image_url: "https://rzp.io/i/qr_test_500_001",
            short_url: "https://rzp.io/i/s_001",
            close_by: Math.floor(Date.now() / 1000) + 900,
            status: "active",
          };
        },
      },
    };

    const qrRes1 = await generateRiderPaymentQr({
      rider: rider3Doc,
      taskId: r3DelTask.taskId,
      razorpayClient: mockRzpClient,
    });
    assert.equal(qrRes1.reusedExisting, false);
    assert.equal(qrRes1.collection.razorpayQrId, "qr_test_500_001");
    assert.equal(qrRes1.collection.amountExpected, 500);

    // Reuse active non-expired QR
    const qrResReuse = await generateRiderPaymentQr({
      rider: rider3Doc,
      taskId: r3DelTask.taskId,
      razorpayClient: mockRzpClient,
    });
    assert.equal(qrResReuse.reusedExisting, true);
    assert.equal(qrResReuse.collection.collectionId, qrRes1.collection.collectionId);

    // Webhook invalid signature -> 400
    const fakeEvent = {
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_mismatch_01",
            amount: 50000,
            currency: "INR",
            qr_code_id: "qr_test_500_001",
          },
        },
      },
    };
    const badSigRes = await apiReq(baseUrl, "/api/payment/webhook", {
      method: "POST",
      headers: { "x-razorpay-signature": "invalid_hex_signature_0000" },
      body: fakeEvent,
    });
    assert.equal(badSigRes.status, 400);

    // Webhook amount mismatch (₹450 instead of ₹500) -> 400 MISMATCH, order NOT paid!
    const mismatchPayload = {
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_mismatch_450",
            amount: 45000,
            currency: "INR",
            qr_code_id: "qr_test_500_001",
          },
        },
      },
    };
    const signedMismatch = signWebhookPayload(mismatchPayload);
    const mismatchRes = await apiReq(baseUrl, "/api/payment/webhook", {
      method: "POST",
      headers: {
        "x-razorpay-signature": signedMismatch.sig,
        "x-razorpay-event-id": "evt_mismatch_1",
      },
      body: signedMismatch.raw,
    });
    assert.equal(mismatchRes.status, 400);
    assert.equal(mismatchRes.json.code, "PAYMENT_AMOUNT_MISMATCH");

    const orderStillUnpaid = await Order.findById(orderPickupEligible._id).lean();
    assert.notEqual(orderStillUnpaid.payment.status, "paid");

    // Test qr_code.closed expired transition on an uncollected QR
    const qrExpireStub = {
      qrCode: {
        create: async () => ({
          id: "qr_test_exp_999",
          image_url: "https://rzp.io/i/exp",
          short_url: "https://rzp.io/i/s_exp",
          close_by: Math.floor(Date.now() / 1000) + 900,
        }),
      },
    };
    const qrExpRes = await generateRiderPaymentQr({
      rider: rider3Doc,
      taskId: r3DelTask.taskId,
      razorpayClient: qrExpireStub,
    });
    const expHook = signWebhookPayload({
      event: "qr_code.closed",
      payload: {
        qr_code: {
          entity: {
            id: qrExpRes.collection.razorpayQrId,
            close_reason: "expired",
          },
        },
      },
    });
    const expHookRes = await apiReq(baseUrl, "/api/payment/webhook", {
      method: "POST",
      headers: { "x-razorpay-signature": expHook.sig, "x-razorpay-event-id": "evt_exp_1" },
      body: expHook.raw,
    });
    assert.equal(expHookRes.status, 200);
    const expCheck = await apiReq(
      baseUrl,
      `/api/rider/payments/${qrExpRes.collection.collectionId}/status`,
      { token: r3FreshAuth }
    );
    assert.equal(expCheck.json.collection.collectionStatus, "EXPIRED");

    // Generate a fresh QR after mismatch/expired collections
    const mockRzpClient2 = {
      qrCode: {
        create: async () => ({
          id: "qr_test_500_002",
          image_url: "https://rzp.io/i/qr_test_500_002",
          short_url: "https://rzp.io/i/s_002",
          close_by: Math.floor(Date.now() / 1000) + 900,
        }),
      },
    };
    const qrRes2 = await generateRiderPaymentQr({
      rider: rider3Doc,
      taskId: r3DelTask.taskId,
      razorpayClient: mockRzpClient2,
    });
    assert.equal(qrRes2.collection.razorpayQrId, "qr_test_500_002");

    // Signed exact ₹500 payment.captured webhook succeeds!
    const okPayload = {
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_success_500",
            amount: 50000,
            currency: "INR",
            qr_code_id: "qr_test_500_002",
          },
        },
      },
    };
    const signedOk = signWebhookPayload(okPayload);
    const okHookRes = await apiReq(baseUrl, "/api/payment/webhook", {
      method: "POST",
      headers: {
        "x-razorpay-signature": signedOk.sig,
        "x-razorpay-event-id": "evt_ok_500_1",
      },
      body: signedOk.raw,
    });
    assert.equal(okHookRes.status, 200);
    assert.equal(okHookRes.json.riderCollection, true);

    // Duplicate webhook idempotency check
    const dupHookRes = await apiReq(baseUrl, "/api/payment/webhook", {
      method: "POST",
      headers: {
        "x-razorpay-signature": signedOk.sig,
        "x-razorpay-event-id": "evt_ok_500_1",
      },
      body: signedOk.raw,
    });
    assert.equal(dupHookRes.status, 200);
    assert.equal(dupHookRes.json.duplicate, true);

    // Status endpoint shows COLLECTED / WEBHOOK_VERIFIED
    const statusCheck = await apiReq(
      baseUrl,
      `/api/rider/payments/${qrRes2.collection.collectionId}/status`,
      { token: r3FreshAuth }
    );
    assert.equal(statusCheck.status, 200);
    assert.equal(statusCheck.json.collection.collectionStatus, "COLLECTED");
    assert.equal(statusCheck.json.collection.verificationStatus, "WEBHOOK_VERIFIED");

    // Already paid order rejects new QR
    const paidQrBlock = await apiReq(baseUrl, "/api/rider/payments/qr", {
      method: "POST",
      token: r3FreshAuth,
      body: { taskId: r3DelTask.taskId },
    });
    assert.equal(paidQrBlock.status, 409);

    // -------------------------------------------------------------
    // 10. Concurrent Delivery Completion Protection
    // -------------------------------------------------------------
    console.log("Test 10: Concurrent task completion race guard...");
    const [compA, compB] = await Promise.all([
      apiReq(baseUrl, `/api/rider/tasks/${r3DelTask.taskId}/complete`, {
        method: "PATCH",
        token: r3FreshAuth,
        body: { confirmationDetails: { otpVerified: true } },
      }),
      apiReq(baseUrl, `/api/rider/tasks/${r3DelTask.taskId}/complete`, {
        method: "PATCH",
        token: r3FreshAuth,
        body: { confirmationDetails: { otpVerified: true } },
      }),
    ]);
    const compStatuses = [compA.status, compB.status].sort();
    assert.deepEqual(compStatuses, [200, 409]);

    const finalOrder1 = await Order.findById(orderPickupEligible._id).lean();
    assert.equal(finalOrder1.status, "completed");
    assert.equal(finalOrder1.payment.status, "paid");

    // -------------------------------------------------------------
    // 11. Separate Cash Collection Flow + Admin Analytics
    // -------------------------------------------------------------
    console.log("Test 11: Separate CASH collection ledger + Admin analytics & activity checks...");
    const assignCash = await apiReq(baseUrl, "/api/admin/rider-assignments", {
      method: "POST",
      token: adminToken,
      body: {
        riderId: "ZRK10002",
        date: targetDate,
        slotId: "SLOT_12_15",
        operationType: "DELIVERY",
      },
    });
    assert.equal(assignCash.status, 201);
    const cashTask = assignCash.json.tasks[0];

    await apiReq(baseUrl, "/api/rider/shift/start", { method: "POST", token: r2FreshAuth });
    await apiReq(baseUrl, `/api/rider/tasks/${cashTask.taskId}/accept`, { method: "PATCH", token: r2FreshAuth });
    await apiReq(baseUrl, `/api/rider/tasks/${cashTask.taskId}/start`, { method: "PATCH", token: r2FreshAuth });
    await apiReq(baseUrl, `/api/rider/tasks/${cashTask.taskId}/arrive`, { method: "PATCH", token: r2FreshAuth });

    // Underpaid cash rejected
    const badCash = await apiReq(baseUrl, "/api/rider/payments/cash", {
      method: "POST",
      token: r2FreshAuth,
      body: { taskId: cashTask.taskId, amountCollected: 100 },
    });
    assert.equal(badCash.status, 400);

    // Exact ₹320 cash accepted
    const okCash = await apiReq(baseUrl, "/api/rider/payments/cash", {
      method: "POST",
      token: r2FreshAuth,
      body: { taskId: cashTask.taskId, amountCollected: 320, notes: "Exact change" },
    });
    assert.equal(okCash.status, 201);
    assert.equal(okCash.json.collection.verificationStatus, "CASH_RECORDED");

    const cashComplete = await apiReq(baseUrl, `/api/rider/tasks/${cashTask.taskId}/complete`, {
      method: "PATCH",
      token: r2FreshAuth,
    });
    assert.equal(cashComplete.status, 200);

    const analyticsRes = await apiReq(baseUrl, "/api/admin/rider-analytics", {
      token: adminToken,
    });
    assert.equal(analyticsRes.status, 200);
    assert.ok(analyticsRes.json.paymentCollections.length >= 2);

    const actLogRes = await apiReq(baseUrl, "/api/admin/riders/ZRK10003/activity", {
      token: adminToken,
    });
    assert.equal(actLogRes.status, 200);
    assert.ok(actLogRes.json.activity.length >= 3);

    // -------------------------------------------------------------
    // 12. Rider App Aligned Routes (Sessions, /shifts/*, /tasks/*, /payments*, Notifications, Support)
    // -------------------------------------------------------------
    console.log("Test 12: Rider App aligned routes (no 404 mismatches across portal features)...");

    const sessRes = await apiReq(baseUrl, "/api/rider/auth/sessions", { token: r1Auth });
    assert.equal(sessRes.status, 200);
    assert.ok(Array.isArray(sessRes.json.sessions) && sessRes.json.sessions.length >= 1);

    const shiftsStartRes = await apiReq(baseUrl, "/api/rider/shifts/start", {
      method: "POST",
      token: r1Auth,
    });
    assert.equal(shiftsStartRes.status, 200);
    assert.equal(shiftsStartRes.json.shift.status, "ACTIVE");

    const tasksListRes = await apiReq(
      baseUrl,
      "/api/rider/tasks?page=1&limit=10&statusGroup=COMPLETED",
      { token: r1Auth }
    );
    assert.equal(tasksListRes.status, 200);
    assert.ok(Array.isArray(tasksListRes.json.tasks));
    assert.ok(tasksListRes.json.pagination);

    // Create order & assign to R1 to exercise unified PATCH /tasks/:id/status, POST /proof, & task-scoped payments
    const orderAppCompat = await Order.create({
      orderId: "ZSK_TEST_APP_003",
      vendorId: adminVendor._id,
      userId: customer._id,
      customerName: "Meera Nair",
      customerEmail: "meera@zusko.in",
      customerPhone: "9833333333",
      pickup: { date: targetDate, time: "12 PM - 3 PM", slotId: "SLOT_12_15" },
      delivery: { date: targetDate, time: "3 PM - 6 PM", slotId: "SLOT_15_18" },
      address: { fullAddress: "78 Indiranagar", pincode: "560038" },
      items: [{ name: "Kurta", qty: 2, price: 200, service: "Dry Clean" }],
      total: 400,
      status: "ready-for-delivery",
      payment: { method: "cod", status: "pending", amount: 400 },
    });

    const assignCompat = await apiReq(baseUrl, "/api/admin/rider-assignments", {
      method: "POST",
      token: adminToken,
      body: {
        riderId: "ZRK10001",
        date: targetDate,
        slotId: "SLOT_15_18",
        operationType: "DELIVERY",
      },
    });
    assert.equal(assignCompat.status, 201);
    const compatTask = assignCompat.json.tasks.find(
      (t) => t.orderNumber === "ZSK_TEST_APP_003"
    );
    assert.ok(compatTask);

    const taskDetailRes = await apiReq(baseUrl, `/api/rider/tasks/${compatTask.taskId}`, {
      token: r1Auth,
    });
    assert.equal(taskDetailRes.status, 200);
    assert.equal(taskDetailRes.json.task.payment.collectionEligible, true);
    assert.equal(taskDetailRes.json.task.payment.amountDue, 400);

    // Upload proof image (multipart/form-data field "photo")
    const proofForm = new FormData();
    const tinyPngBytes = Uint8Array.from([
      137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1,
      0, 0, 0, 1, 8, 2, 0, 0, 0, 144, 119, 83, 222,
    ]);
    proofForm.append("photo", new Blob([tinyPngBytes], { type: "image/png" }), "proof.png");
    const proofFetch = await fetch(
      `${baseUrl}/api/rider/tasks/${compatTask.taskId}/proof`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${r1Auth}` },
        body: proofForm,
      }
    );
    const proofJson = await proofFetch.json();
    assert.equal(proofFetch.status, 200);
    assert.ok(proofJson.proofPhotoUrl);

    // Unified status transitions: ACCEPTED -> ON_THE_WAY -> ARRIVED
    for (const nextSt of ["ACCEPTED", "ON_THE_WAY", "ARRIVED"]) {
      const trRes = await apiReq(
        baseUrl,
        `/api/rider/tasks/${compatTask.taskId}/status`,
        { method: "PATCH", token: r1Auth, body: { status: nextSt } }
      );
      assert.equal(trRes.status, 200);
    }

    // Payments overview + task-scoped cash payment + complete via unified status
    const payOverviewRes = await apiReq(baseUrl, "/api/rider/payments", { token: r1Auth });
    assert.equal(payOverviewRes.status, 200);
    assert.ok(Array.isArray(payOverviewRes.json.eligibleTasks));

    const taskCashRes = await apiReq(
      baseUrl,
      `/api/rider/tasks/${compatTask.taskId}/payment/cash`,
      { method: "POST", token: r1Auth, body: { amountCollected: 400 } }
    );
    assert.equal(taskCashRes.status, 201);
    assert.equal(taskCashRes.json.paymentStatus, "PAID");

    const taskDeliverRes = await apiReq(
      baseUrl,
      `/api/rider/tasks/${compatTask.taskId}/status`,
      {
        method: "PATCH",
        token: r1Auth,
        body: { status: "DELIVERED", customerConfirmed: true },
      }
    );
    assert.equal(taskDeliverRes.status, 200);
    assert.equal(taskDeliverRes.json.task.status, "DELIVERED");

    // Notifications read + push subscription endpoints
    const notifList = await apiReq(baseUrl, "/api/rider/notifications", { token: r1Auth });
    assert.equal(notifList.status, 200);
    if (notifList.json.notifications.length > 0) {
      const nId = notifList.json.notifications[0].id;
      const readOne = await apiReq(baseUrl, `/api/rider/notifications/${nId}/read`, {
        method: "PATCH",
        token: r1Auth,
      });
      assert.equal(readOne.status, 200);
    }
    assert.equal(
      (await apiReq(baseUrl, "/api/rider/notifications/read-all", { method: "POST", token: r1Auth })).status,
      200
    );
    assert.equal(
      (await apiReq(baseUrl, "/api/rider/notifications/push/vapid-key", { token: r1Auth })).status,
      200
    );
    assert.equal(
      (
        await apiReq(baseUrl, "/api/rider/notifications/push/subscribe", {
          method: "POST",
          token: r1Auth,
          body: { subscription: { endpoint: "https://push.test/sub-1", keys: { p256dh: "a", auth: "b" } } },
        })
      ).status,
      200
    );
    assert.equal(
      (
        await apiReq(baseUrl, "/api/rider/notifications/push/unsubscribe", {
          method: "POST",
          token: r1Auth,
          body: { endpoint: "https://push.test/sub-1" },
        })
      ).status,
      200
    );

    // Support info + create & list ticket
    assert.equal((await apiReq(baseUrl, "/api/rider/support", { token: r1Auth })).status, 200);
    const ticketCreate = await apiReq(baseUrl, "/api/rider/support/tickets", {
      method: "POST",
      token: r1Auth,
      body: {
        category: "ORDER_ISSUE",
        orderId: orderAppCompat.orderId,
        subject: "Gate closed on arrival",
        message: "Customer asked to wait 5 minutes near gate 2.",
      },
    });
    assert.equal(ticketCreate.status, 201);
    const ticketList = await apiReq(baseUrl, "/api/rider/support/tickets", { token: r1Auth });
    assert.equal(ticketList.status, 200);
    assert.ok(ticketList.json.tickets.length >= 1);

    const shiftsEndRes = await apiReq(baseUrl, "/api/rider/shifts/end", {
      method: "POST",
      token: r1Auth,
    });
    assert.equal(shiftsEndRes.status, 200);

    // -------------------------------------------------------------
    // 13. Mandatory Cash on Pickup (COP) End-to-End & Edge Cases
    // -------------------------------------------------------------
    console.log("Test 13: Mandatory COP pickup gate, Dynamic QR, Cash, Cancellation, Reassign & Reconciliation...");
    const copDate = "2026-12-06";

    const orderPrepaidPickup = await Order.create({
      orderId: "ZSK_COP_PREPAID",
      vendorId: adminVendor._id,
      userId: customer._id,
      customerName: "Prepaid User",
      customerEmail: "prepaid@zusko.in",
      customerPhone: "9844444401",
      pickup: { date: copDate, time: "9 AM - 12 PM", slotId: "SLOT_09_12" },
      address: { fullAddress: "101 MG Road", pincode: "560001" },
      items: [{ name: "Suit", service: "Dry Clean", price: 300, qty: 1 }],
      total: 300,
      status: "accepted",
      payment: { method: "PREPAID", status: "paid", amount: 300, paidAt: new Date() },
    });

    const orderCopQr = await Order.create({
      orderId: "ZSK_COP_QR",
      vendorId: adminVendor._id,
      userId: customer._id,
      customerName: "COP QR Customer",
      customerEmail: "copqr@zusko.in",
      customerPhone: "9844444402",
      pickup: { date: copDate, time: "9 AM - 12 PM", slotId: "SLOT_09_12" },
      address: { fullAddress: "202 Brigade Rd", pincode: "560001" },
      items: [{ name: "Curtains", service: "Dry Clean", price: 600, qty: 1 }],
      originalTotal: 600,
      discount: 100,
      total: 500,
      status: "accepted",
      payment: { method: "COD", status: "pending", amount: 500 },
    });

    const orderCopCash = await Order.create({
      orderId: "ZSK_COP_CASH",
      vendorId: adminVendor._id,
      userId: customer._id,
      customerName: "COP Cash Customer",
      customerEmail: "copcash@zusko.in",
      customerPhone: "9844444403",
      pickup: { date: copDate, time: "9 AM - 12 PM", slotId: "SLOT_09_12" },
      address: { fullAddress: "303 Church St", pincode: "560001" },
      items: [{ name: "Bedlinen", service: "Wash & Iron", price: 450, qty: 1 }],
      total: 450,
      status: "accepted",
      payment: { method: "COP", status: "pending", amount: 450 },
    });

    const orderCopReassignCancel = await Order.create({
      orderId: "ZSK_COP_REASSIGN",
      vendorId: adminVendor._id,
      userId: customer._id,
      customerName: "COP Reassign Customer",
      customerEmail: "copr@zusko.in",
      customerPhone: "9844444404",
      pickup: { date: copDate, time: "12 PM - 3 PM", slotId: "SLOT_12_15" },
      address: { fullAddress: "404 Lavelle Rd", pincode: "560001" },
      items: [{ name: "Jacket", service: "Dry Clean", price: 250, qty: 1 }],
      total: 250,
      status: "accepted",
      payment: { method: "COP", status: "pending", amount: 250 },
    });

    const assignCop1 = await apiReq(baseUrl, "/api/admin/rider-assignments", {
      method: "POST",
      token: adminToken,
      body: {
        riderId: "ZRK10001",
        date: copDate,
        slotId: "SLOT_09_12",
        operationType: "PICKUP",
      },
    });
    assert.equal(assignCop1.status, 201);
    const copPrepaidTask = assignCop1.json.tasks.find((t) => t.orderNumber === "ZSK_COP_PREPAID");
    const copQrTask = assignCop1.json.tasks.find((t) => t.orderNumber === "ZSK_COP_QR");
    const copCashTask = assignCop1.json.tasks.find((t) => t.orderNumber === "ZSK_COP_CASH");
    assert.ok(copPrepaidTask && copQrTask && copCashTask);

    await apiReq(baseUrl, "/api/rider/shifts/start", { method: "POST", token: r1Auth });

    // A. Prepaid Pickup MUST complete without payment gating
    const prepaidDetail = await apiReq(baseUrl, `/api/rider/tasks/${copPrepaidTask.taskId}`, {
      token: r1Auth,
    });
    assert.equal(prepaidDetail.status, 200);
    assert.equal(prepaidDetail.json.task.payment.isCop, false);
    assert.equal(prepaidDetail.json.task.payment.collectionEligible, false);
    assert.equal(prepaidDetail.json.task.payment.paymentStatus, "PAID");

    for (const st of ["ACCEPTED", "ON_THE_WAY", "ARRIVED"]) {
      assert.equal(
        (
          await apiReq(baseUrl, `/api/rider/tasks/${copPrepaidTask.taskId}/status`, {
            method: "PATCH",
            token: r1Auth,
            body: { status: st },
          })
        ).status,
        200
      );
    }
    // Prepaid pickup STILL enforces mandatory garment-wise pickup photos (412)
    const prepaidBlockedPhotos = await apiReq(
      baseUrl,
      `/api/rider/tasks/${copPrepaidTask.taskId}/complete-pickup`,
      { method: "POST", token: r1Auth }
    );
    assert.equal(prepaidBlockedPhotos.status, 412);
    assert.equal(prepaidBlockedPhotos.json.code, "GARMENT_PHOTOS_REQUIRED");

    await uploadRequiredPhotosForTask(baseUrl, r1Auth, copPrepaidTask.taskId);

    const prepaidComplete = await apiReq(
      baseUrl,
      `/api/rider/tasks/${copPrepaidTask.taskId}/complete-pickup`,
      { method: "POST", token: r1Auth }
    );
    assert.equal(prepaidComplete.status, 200);
    assert.equal(prepaidComplete.json.task.status, "PICKED_UP");

    // B. COP QR Pickup MUST lock at ARRIVED until Razorpay verification
    const copQrDetail = await apiReq(baseUrl, `/api/rider/tasks/${copQrTask.taskId}`, {
      token: r1Auth,
    });
    assert.equal(copQrDetail.status, 200);
    assert.equal(copQrDetail.json.task.payment.isCop, true);
    assert.equal(copQrDetail.json.task.payment.collectionEligible, true);
    assert.equal(copQrDetail.json.task.payment.orderAmount, 600);
    assert.equal(copQrDetail.json.task.payment.discountAmount, 100);
    assert.equal(copQrDetail.json.task.payment.finalPayableAmount, 500);
    assert.equal(copQrDetail.json.task.payment.amountDue, 500);

    for (const st of ["ACCEPTED", "ON_THE_WAY", "ARRIVED"]) {
      assert.equal(
        (
          await apiReq(baseUrl, `/api/rider/tasks/${copQrTask.taskId}/status`, {
            method: "PATCH",
            token: r1Auth,
            body: { status: st },
          })
        ).status,
        200
      );
    }

    // Complete garment photography first so COP payment lock 402 is isolated & verified
    await uploadRequiredPhotosForTask(baseUrl, r1Auth, copQrTask.taskId);

    // All three pickup completion paths MUST reject 402 COP_PAYMENT_REQUIRED before payment!
    const copBlock1 = await apiReq(
      baseUrl,
      `/api/rider/tasks/${copQrTask.taskId}/complete-pickup`,
      { method: "POST", token: r1Auth }
    );
    assert.equal(copBlock1.status, 402);
    assert.equal(copBlock1.json.code, "COP_PAYMENT_REQUIRED");

    const copBlock2 = await apiReq(baseUrl, `/api/rider/tasks/${copQrTask.taskId}/complete`, {
      method: "PATCH",
      token: r1Auth,
    });
    assert.equal(copBlock2.status, 402);

    const copBlock3 = await apiReq(baseUrl, `/api/rider/tasks/${copQrTask.taskId}/status`, {
      method: "PATCH",
      token: r1Auth,
      body: { status: "PICKED_UP" },
    });
    assert.equal(copBlock3.status, 402);

    // Pre-QR COP status check returns 200 cleanly
    const preQrStatus = await apiReq(
      baseUrl,
      `/api/rider/tasks/${copQrTask.taskId}/cop-payment/status`,
      { token: r1Auth }
    );
    assert.equal(preQrStatus.status, 200);
    assert.equal(preQrStatus.json.paymentStatus, "PENDING");

    // Generate COP QR (with single_use, fixed_amount, paise=50000, payment_purpose=COP)
    const r1Doc = await Rider.findOne({ riderId: "ZRK10001" });
    const copQrStub = {
      qrCode: {
        create: async (opts) => {
          assert.equal(opts.usage, "single_use");
          assert.equal(opts.fixed_amount, true);
          assert.equal(opts.payment_amount, 50000);
          assert.equal(opts.notes.payment_purpose, "COP");
          return {
            id: "qr_cop_500_01",
            image_url: "https://rzp.io/i/qr_cop_500_01",
            short_url: "https://rzp.io/i/cop_s_01",
            close_by: Math.floor(Date.now() / 1000) + 900,
            status: "active",
          };
        },
      },
    };
    const copQrCreated = await generateRiderPaymentQr({
      rider: r1Doc,
      taskId: copQrTask.taskId,
      razorpayClient: copQrStub,
    });
    assert.equal(copQrCreated.collection.paymentPurpose, "COP");
    assert.equal(copQrCreated.collection.collectionStatus, "QR_CREATED");

    // HTTP create-qr while pending & non-expired returns existing active QR cleanly
    const copQrReuseHttp = await apiReq(
      baseUrl,
      `/api/rider/tasks/${copQrTask.taskId}/cop-payment/create-qr`,
      { method: "POST", token: r1Auth }
    );
    assert.equal(copQrReuseHttp.status, 200);
    assert.equal(copQrReuseHttp.json.reusedExisting, true);
    assert.equal(copQrReuseHttp.json.paymentReference, copQrCreated.collection.collectionId);

    // Server-side delayed webhook fallback poll settles collection cleanly
    const pollSettle = await getPaymentCollectionStatus({
      collectionIdentifier: copQrCreated.collection.collectionId,
      riderId: r1Doc._id,
      razorpayClient: {
        qrCode: {
          fetch: async () => ({
            id: "qr_cop_500_01",
            status: "closed",
            payments_amount_received: 50000,
          }),
          fetchAllPayments: async () => ({
            items: [
              {
                id: "pay_cop_poll_500",
                status: "captured",
                amount: 50000,
                currency: "INR",
              },
            ],
          }),
        },
      },
    });
    assert.equal(pollSettle.collectionStatus, "COLLECTED");
    assert.equal(pollSettle.verificationStatus, "WEBHOOK_VERIFIED");

    // Now pickup completion succeeds, and duplicate cash collection is blocked 409!
    const copQrComplete = await apiReq(
      baseUrl,
      `/api/rider/tasks/${copQrTask.taskId}/complete-pickup`,
      { method: "POST", token: r1Auth, body: { customerConfirmed: true } }
    );
    assert.equal(copQrComplete.status, 200);
    assert.equal(copQrComplete.json.task.status, "PICKED_UP");
    assert.equal(copQrComplete.json.task.payment.paymentStatus, "PAID");

    const dupCashOnQr = await apiReq(
      baseUrl,
      `/api/rider/tasks/${copQrTask.taskId}/cop-payment/confirm-cash`,
      {
        method: "POST",
        token: r1Auth,
        body: { amountCollected: 500, confirmCashReceived: true },
      }
    );
    assert.equal(dupCashOnQr.status, 409);

    // C. COP Cash Collection + Explicit Confirmation + Cancel Open QR + Reconciliation
    for (const st of ["ACCEPTED", "ON_THE_WAY", "ARRIVED"]) {
      assert.equal(
        (
          await apiReq(baseUrl, `/api/rider/tasks/${copCashTask.taskId}/status`, {
            method: "PATCH",
            token: r1Auth,
            body: { status: st },
          })
        ).status,
        200
      );
    }

    // Generate open pending QR first
    const openQrBeforeCash = await generateRiderPaymentQr({
      rider: r1Doc,
      taskId: copCashTask.taskId,
      razorpayClient: {
        qrCode: {
          create: async () => ({
            id: "qr_cop_cash_open_01",
            image_url: "https://rzp.io/i/open",
            short_url: "https://rzp.io/i/s_open",
            close_by: Math.floor(Date.now() / 1000) + 900,
          }),
        },
      },
    });
    assert.equal(openQrBeforeCash.collection.collectionStatus, "QR_CREATED");

    // Missing confirmCashReceived: true MUST fail 400
    const noConfirmCash = await apiReq(
      baseUrl,
      `/api/rider/tasks/${copCashTask.taskId}/cop-payment/confirm-cash`,
      { method: "POST", token: r1Auth, body: { amountCollected: 450 } }
    );
    assert.equal(noConfirmCash.status, 400);
    assert.equal(noConfirmCash.json.code, "CASH_RECEIPT_CONFIRMATION_REQUIRED");

    // Partial cash MUST fail 400
    const partialCash = await apiReq(
      baseUrl,
      `/api/rider/tasks/${copCashTask.taskId}/cop-payment/confirm-cash`,
      {
        method: "POST",
        token: r1Auth,
        body: { amountCollected: 400, confirmCashReceived: true },
      }
    );
    assert.equal(partialCash.status, 400);
    assert.equal(partialCash.json.code, "CASH_AMOUNT_MISMATCH");

    // Full confirmed cash succeeds & cancels open QR + completes pickup
    const fullCopCash = await apiReq(
      baseUrl,
      `/api/rider/tasks/${copCashTask.taskId}/cop-payment/confirm-cash`,
      {
        method: "POST",
        token: r1Auth,
        body: {
          amountCollected: 450,
          confirmCashReceived: true,
          notes: "Customer paid exact cash at doorstep",
        },
      }
    );
    assert.equal(fullCopCash.status, 201);
    assert.equal(fullCopCash.json.verificationStatus, "CASH_RECORDED");
    assert.equal(fullCopCash.json.reconciliationStatus, "PENDING_RECONCILIATION");

    const cancelledOpenQrCheck = await RiderPaymentCollection.findOne({
      razorpayQrId: "qr_cop_cash_open_01",
    }).lean();
    assert.equal(cancelledOpenQrCheck.collectionStatus, "CANCELLED");

    await uploadRequiredPhotosForTask(baseUrl, r1Auth, copCashTask.taskId);

    const copCashPickupDone = await apiReq(
      baseUrl,
      `/api/rider/tasks/${copCashTask.taskId}/complete-pickup`,
      { method: "POST", token: r1Auth }
    );
    assert.equal(copCashPickupDone.status, 200);
    assert.equal(copCashPickupDone.json.task.status, "PICKED_UP");

    // Admin collections filter, summary & cash reconciliation checks
    const adminCopCols = await apiReq(
      baseUrl,
      "/api/admin/rider-collections?paymentPurpose=COP",
      { token: adminToken }
    );
    assert.equal(adminCopCols.status, 200);
    assert.ok(adminCopCols.json.collections.length >= 2);
    assert.ok(adminCopCols.json.summary.cashPendingReconciliationCount >= 1);

    // Attempt reconcile on Razorpay verified QR -> rejected 409 READ_ONLY_GATEWAY_RECORD
    const reconcileQrReject = await apiReq(
      baseUrl,
      `/api/admin/rider-collections/${copQrCreated.collection.collectionId}/reconcile`,
      { method: "POST", token: adminToken, body: { notes: "Should fail" } }
    );
    assert.equal(reconcileQrReject.status, 409);
    assert.equal(reconcileQrReject.json.code, "READ_ONLY_GATEWAY_RECORD");

    // Reconcile COP Cash collection -> succeeds 200, second attempt -> 409 ALREADY_RECONCILED
    const reconcileCashOk = await apiReq(
      baseUrl,
      `/api/admin/rider-collections/${fullCopCash.json.collection.collectionId}/reconcile`,
      { method: "POST", token: adminToken, body: { notes: "Verified in daily hub drawer" } }
    );
    assert.equal(reconcileCashOk.status, 200);
    assert.equal(reconcileCashOk.json.collection.reconciliationStatus, "RECONCILED");

    const reconcileCashDup = await apiReq(
      baseUrl,
      `/api/admin/rider-collections/${fullCopCash.json.collection.collectionId}/reconcile`,
      { method: "POST", token: adminToken }
    );
    assert.equal(reconcileCashDup.status, 409);

    // D. Reassignment Cancels Pending QR + Late Capture Flagged REFUND_REQUIRED
    const assignReassignSlot = await apiReq(baseUrl, "/api/admin/rider-assignments", {
      method: "POST",
      token: adminToken,
      body: {
        riderId: "ZRK10002",
        date: copDate,
        slotId: "SLOT_12_15",
        operationType: "PICKUP",
      },
    });
    assert.equal(assignReassignSlot.status, 201);
    const oldCopReassignTask = assignReassignSlot.json.tasks[0];
    const r2Doc = await Rider.findOne({ riderId: "ZRK10002" });

    const qrBeforeReassign = await generateRiderPaymentQr({
      rider: r2Doc,
      taskId: oldCopReassignTask.taskId,
      razorpayClient: {
        qrCode: {
          create: async () => ({
            id: "qr_cop_reassign_01",
            image_url: "https://rzp.io/i/r01",
            short_url: "https://rzp.io/i/sr01",
            close_by: Math.floor(Date.now() / 1000) + 900,
          }),
        },
      },
    });
    assert.equal(qrBeforeReassign.collection.collectionStatus, "QR_CREATED");

    // Reassign task from R2 -> R3 cancels old pending QR
    const reassignCopRes = await apiReq(
      baseUrl,
      `/api/admin/rider-assignments/${assignReassignSlot.json.assignment.assignmentId}/reassign`,
      {
        method: "POST",
        token: adminToken,
        body: { newRiderId: "ZRK10003", reason: "Shift swap during COP" },
      }
    );
    assert.equal(reassignCopRes.status, 200);

    const oldQrPostReassign = await RiderPaymentCollection.findOne({
      razorpayQrId: "qr_cop_reassign_01",
    }).lean();
    assert.equal(oldQrPostReassign.collectionStatus, "CANCELLED");

    // Simulate late payment.captured webhook hitting the old reassigned QR -> REFUND_REQUIRED!
    const lateReassignHook = signWebhookPayload({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_cop_late_reassign",
            amount: 25000,
            currency: "INR",
            qr_code_id: "qr_cop_reassign_01",
          },
        },
      },
    });
    const lateReassignRes = await apiReq(baseUrl, "/api/payment/webhook", {
      method: "POST",
      headers: {
        "x-razorpay-signature": lateReassignHook.sig,
        "x-razorpay-event-id": "evt_cop_late_reassign_1",
      },
      body: lateReassignHook.raw,
    });
    assert.equal(lateReassignRes.status, 200);
    assert.equal(lateReassignRes.json.refundRequired, true);

    const flaggedRefundCheck = await RiderPaymentCollection.findOne({
      razorpayQrId: "qr_cop_reassign_01",
    }).lean();
    assert.equal(flaggedRefundCheck.collectionStatus, "REFUND_REQUIRED");
    assert.equal(flaggedRefundCheck.verificationStatus, "REFUND_REQUIRED");

    // Also verify order still NOT marked paid by late/post-reassignment QR capture
    const orderStillPendingAfterLate = await Order.findById(orderCopReassignCancel._id).lean();
    assert.notEqual(orderStillPendingAfterLate.payment.status, "paid");

    // Test cancelPendingRiderPaymentCollections explicitly on order cancellation
    const r3Doc = await Rider.findOne({ riderId: "ZRK10003" });
    const r3NewTask = reassignCopRes.json.tasks[0];
    await generateRiderPaymentQr({
      rider: r3Doc,
      taskId: r3NewTask.taskId,
      razorpayClient: {
        qrCode: {
          create: async () => ({
            id: "qr_cop_order_cancel_01",
            image_url: "https://rzp.io/i/oc01",
            short_url: "https://rzp.io/i/soc01",
            close_by: Math.floor(Date.now() / 1000) + 900,
          }),
        },
      },
    });
    await Order.updateOne({ _id: orderCopReassignCancel._id }, { $set: { status: "cancelled" } });
    const cancelledCount = await cancelPendingRiderPaymentCollections({
      orderId: orderCopReassignCancel._id,
      reason: "Order cancelled test",
    });
    assert.equal(cancelledCount, 1);

    // -------------------------------------------------------------
    // 14. Mandatory Garment-Wise Pickup Photography & Admin Dashboard Inspection
    // -------------------------------------------------------------
    console.log("Test 14: Garment-wise qty expansion, Cloudinary structure, locks, notes, socket events, post-pickup lock & Admin exception...");
    const inspDate = "2026-12-07";

    // Connect Admin Socket.IO polling listener to observe inspection events in real time
    const adminSocket = await connectSocketPolling(baseUrl, adminToken);

    const orderMultiGarment = await Order.create({
      orderId: "ZSK_INSP_101",
      vendorId: adminVendor._id,
      userId: customer._id,
      customerName: "Inspection Customer",
      customerEmail: "insp101@zusko.in",
      customerPhone: "9855555501",
      pickup: { date: inspDate, time: "9 AM - 12 PM", slotId: "SLOT_09_12" },
      address: { fullAddress: "505 Indiranagar 100ft Rd", pincode: "560038" },
      items: [
        { name: "Formal Shirt", service: "Wash & Iron", category: "Shirts", price: 150, qty: 2 },
        { name: "Denim Jeans", service: "Steam Press", category: "Trousers", price: 200, qty: 1 },
      ],
      total: 500,
      status: "accepted",
      payment: { method: "PREPAID", status: "paid", amount: 500, paidAt: new Date() },
    });

    const assignInspRes = await apiReq(baseUrl, "/api/admin/rider-assignments", {
      method: "POST",
      token: adminToken,
      body: {
        riderId: "ZRK10001",
        date: inspDate,
        slotId: "SLOT_09_12",
        operationType: "PICKUP",
      },
    });
    assert.equal(assignInspRes.status, 201);
    const inspTask = assignInspRes.json.tasks.find((t) => t.orderNumber === "ZSK_INSP_101");
    assert.ok(inspTask);

    await apiReq(baseUrl, "/api/rider/shifts/start", { method: "POST", token: r1Auth });
    for (const st of ["ACCEPTED", "ON_THE_WAY", "ARRIVED"]) {
      assert.equal(
        (
          await apiReq(baseUrl, `/api/rider/tasks/${inspTask.taskId}/status`, {
            method: "PATCH",
            token: r1Auth,
            body: { status: st },
          })
        ).status,
        200
      );
    }

    // 14.1 Quantity expansion creates 3 separate physical garment records (Shirt #1, Shirt #2, Jeans #1)
    const initInsp = await apiReq(
      baseUrl,
      `/api/rider/tasks/${inspTask.taskId}/garments/initialize`,
      {
        method: "POST",
        token: r1Auth,
        body: { customerConsentConfirmed: true },
      }
    );
    assert.equal(initInsp.status, 200);
    assert.equal(initInsp.json.inspection.totalGarments, 3);
    assert.equal(initInsp.json.inspection.minimumTotalPhotos, 9);
    assert.equal(initInsp.json.inspection.customerConsentConfirmed, true);
    const shirt1 = initInsp.json.inspection.garments.find(
      (g) => g.garmentName === "Formal Shirt" && g.sequenceNumber === 1
    );
    const shirt2 = initInsp.json.inspection.garments.find(
      (g) => g.garmentName === "Formal Shirt" && g.sequenceNumber === 2
    );
    const jeans1 = initInsp.json.inspection.garments.find(
      (g) => g.garmentName === "Denim Jeans" && g.sequenceNumber === 1
    );
    assert.ok(shirt1 && shirt2 && jeans1);
    assert.notEqual(shirt1.garmentInstanceId, shirt2.garmentInstanceId);

    // 14.2 Unauthorized access: Rider 2 CANNOT access or upload to Rider 1's garment inspection
    const crossRiderGet = await apiReq(
      baseUrl,
      `/api/rider/tasks/${inspTask.taskId}/pickup-inspection`,
      { token: r2FreshAuth }
    );
    assert.equal(crossRiderGet.status, 403);
    const crossRiderUpload = await uploadGarmentPhotoMultipart(
      baseUrl,
      r2FreshAuth,
      inspTask.taskId,
      shirt1.garmentInstanceId
    );
    assert.equal(crossRiderUpload.status, 403);

    // 14.3 Non-image binary disguised as image/jpeg MUST fail magic-byte validation 400
    const fakeImgUpload = await uploadGarmentPhotoMultipart(
      baseUrl,
      r1Auth,
      inspTask.taskId,
      shirt1.garmentInstanceId,
      {
        buffer: Buffer.from("NOT_A_REAL_JPEG_EXECUTABLE_PAYLOAD"),
        fileName: "malware.jpg",
        mimeType: "image/jpeg",
      }
    );
    assert.equal(fakeImgUpload.status, 400);
    assert.equal(fakeImgUpload.json.code, "INVALID_IMAGE_FILE");

    // 14.4 Completion with 0 photos blocked 412
    const zeroBlocked = await apiReq(
      baseUrl,
      `/api/rider/tasks/${inspTask.taskId}/complete-pickup`,
      { method: "POST", token: r1Auth }
    );
    assert.equal(zeroBlocked.status, 412);
    assert.equal(zeroBlocked.json.code, "GARMENT_PHOTOS_REQUIRED");

    // 14.5 Upload 3 distinct photos for Shirt #1 + Shirt #2, and ONLY 2 for Jeans #1 -> STILL blocked!
    const angles = ["FRONT", "BACK", "CLOSE_UP"];
    for (let i = 0; i < 3; i += 1) {
      const u1 = await uploadGarmentPhotoMultipart(baseUrl, r1Auth, inspTask.taskId, shirt1.garmentInstanceId, {
        angleTag: angles[i],
        description: `Shirt 1 photo ${i + 1}`,
        clientUploadId: `s1_p_${i + 1}`,
      });
      assert.equal(u1.status, 201);
      const u2 = await uploadGarmentPhotoMultipart(baseUrl, r1Auth, inspTask.taskId, shirt2.garmentInstanceId, {
        angleTag: angles[i],
        description: `Shirt 2 photo ${i + 1}`,
        clientUploadId: `s2_p_${i + 1}`,
      });
      assert.equal(u2.status, 201);
    }

    // Test retry idempotency with same clientUploadId & duplicate file hash check with different clientUploadId
    const sharedBinary = createValidJpegBuffer("jeans_p1");
    const j1 = await uploadGarmentPhotoMultipart(baseUrl, r1Auth, inspTask.taskId, jeans1.garmentInstanceId, {
      buffer: sharedBinary,
      angleTag: "FRONT",
      clientUploadId: "jeans_idem_key_1",
    });
    assert.equal(j1.status, 201);

    const j1IdemReplay = await uploadGarmentPhotoMultipart(baseUrl, r1Auth, inspTask.taskId, jeans1.garmentInstanceId, {
      buffer: sharedBinary,
      angleTag: "FRONT",
      clientUploadId: "jeans_idem_key_1",
    });
    assert.equal(j1IdemReplay.status, 200);
    assert.equal(j1IdemReplay.json.idempotentReplay, true);

    const j1DupHashReject = await uploadGarmentPhotoMultipart(baseUrl, r1Auth, inspTask.taskId, jeans1.garmentInstanceId, {
      buffer: sharedBinary,
      angleTag: "BACK",
      clientUploadId: "jeans_different_key_dup_image",
    });
    assert.equal(j1DupHashReject.status, 409);
    assert.equal(j1DupHashReject.json.code, "DUPLICATE_PHOTO_FOR_GARMENT");

    const j2 = await uploadGarmentPhotoMultipart(baseUrl, r1Auth, inspTask.taskId, jeans1.garmentInstanceId, {
      angleTag: "BACK",
      clientUploadId: "jeans_key_2",
    });
    assert.equal(j2.status, 201);

    // Partial inspection (Shirt 1: 3/3, Shirt 2: 3/3, Jeans 1: 2/3) STILL blocked across all 3 endpoints!
    const partialBlock1 = await apiReq(
      baseUrl,
      `/api/rider/tasks/${inspTask.taskId}/complete-pickup`,
      { method: "POST", token: r1Auth }
    );
    assert.equal(partialBlock1.status, 412);
    assert.equal(partialBlock1.json.code, "GARMENT_PHOTOS_REQUIRED");
    assert.equal(partialBlock1.json.details.incompleteGarments.length, 1);
    assert.equal(partialBlock1.json.details.incompleteGarments[0].garmentInstanceId, jeans1.garmentInstanceId);
    assert.equal(partialBlock1.json.details.incompleteGarments[0].remainingPhotos, 1);

    const partialBlock2 = await apiReq(
      baseUrl,
      `/api/rider/tasks/${inspTask.taskId}/complete`,
      { method: "PATCH", token: r1Auth }
    );
    assert.equal(partialBlock2.status, 412);

    const partialBlock3 = await apiReq(
      baseUrl,
      `/api/rider/tasks/${inspTask.taskId}/status`,
      { method: "PATCH", token: r1Auth, body: { status: "PICKED_UP" } }
    );
    assert.equal(partialBlock3.status, 412);

    // 14.6 Rider retake/delete before completion succeeds, reducing count from 2 -> 1, then upload 2 new photos
    const prePickupDel = await apiReq(
      baseUrl,
      `/api/rider/tasks/${inspTask.taskId}/garments/${encodeURIComponent(jeans1.garmentInstanceId)}/photos/${encodeURIComponent(j2.json.photo.photoId)}`,
      { method: "DELETE", token: r1Auth }
    );
    assert.equal(prePickupDel.status, 200);
    assert.equal(prePickupDel.json.garment.uploadedPhotoCount, 1);

    // Optional damage observations & condition notes MUST NOT affect order billing total
    const notesRes = await apiReq(
      baseUrl,
      `/api/rider/tasks/${inspTask.taskId}/garments/${encodeURIComponent(shirt1.garmentInstanceId)}/notes`,
      {
        method: "PATCH",
        token: r1Auth,
        body: {
          damageObservations: ["VISIBLE_STAIN", "MISSING_BUTTON"],
          conditionNotes: "Minor coffee stain on collar; 1 loose cuff button noted.",
        },
      }
    );
    assert.equal(notesRes.status, 200);
    assert.deepEqual(notesRes.json.garment.damageObservations, ["VISIBLE_STAIN", "MISSING_BUTTON"]);
    const billingUnchanged = await Order.findById(orderMultiGarment._id).lean();
    assert.equal(billingUnchanged.total, 500);

    // Complete Jeans #1 with 2 more distinct photos -> total 3/3 on every garment
    const j2New = await uploadGarmentPhotoMultipart(baseUrl, r1Auth, inspTask.taskId, jeans1.garmentInstanceId, {
      angleTag: "BACK",
      clientUploadId: "jeans_retake_2",
    });
    assert.equal(j2New.status, 201);
    const j3 = await uploadGarmentPhotoMultipart(baseUrl, r1Auth, inspTask.taskId, jeans1.garmentInstanceId, {
      angleTag: "CLOSE_UP",
      clientUploadId: "jeans_key_3",
    });
    assert.equal(j3.status, 201);
    assert.equal(j3.json.inspection.isReadyForPickupCompletion, true);
    assert.equal(j3.json.inspection.totalUploadedPhotos, 9);

    // Verify structured Cloudinary folder & derived transforms
    const firstCloudMock = uploadedCloudinaryMocks.find(
      (u) => u.garmentInstanceId === shirt1.garmentInstanceId
    );
    assert.ok(firstCloudMock);
    assert.equal(
      firstCloudMock.folder,
      `zusko/pickup-inspections/ZSK_INSP_101/${shirt1.garmentInstanceId}`
    );
    assert.ok(j3.json.photo.thumbnailUrl.includes("c_fill,w_320,h_320,q_auto,f_auto"));
    assert.ok(j3.json.photo.previewUrl.includes("c_limit,w_1280,q_auto,f_auto"));

    // 14.7 Complete pickup succeeds once all garments have 3/3 photos
    const inspPickupComplete = await apiReq(
      baseUrl,
      `/api/rider/tasks/${inspTask.taskId}/complete-pickup`,
      { method: "POST", token: r1Auth, body: { customerConfirmed: true } }
    );
    assert.equal(inspPickupComplete.status, 200);
    assert.equal(inspPickupComplete.json.task.status, "PICKED_UP");

    // 14.8 Post-pickup Rider deletion MUST fail 403 PHOTO_LOCKED_AFTER_PICKUP
    const postPickupDelBlock = await apiReq(
      baseUrl,
      `/api/rider/tasks/${inspTask.taskId}/garments/${encodeURIComponent(jeans1.garmentInstanceId)}/photos/${encodeURIComponent(j3.json.photo.photoId)}`,
      { method: "DELETE", token: r1Auth }
    );
    assert.equal(postPickupDelBlock.status, 403);
    assert.equal(postPickupDelBlock.json.code, "PHOTO_LOCKED_AFTER_PICKUP");

    // 14.9 Verify Admin socket received inspection events
    const adminPollRes = await fetch(
      `${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${adminSocket.sid}`
    );
    const adminPackets = await adminPollRes.text();
    assert.ok(
      adminPackets.includes("inspection:photo-uploaded") ||
        adminPackets.includes("pickup:inspection-completed") ||
        adminPackets.includes("inspection:completed"),
      `Expected admin socket inspection event in packets: ${adminPackets}`
    );

    // 14.10 Admin Dashboard inspection gallery & filters (category + status)
    const adminGallery = await apiReq(
      baseUrl,
      `/api/admin/orders/${orderMultiGarment._id}/pickup-inspection`,
      { token: adminToken }
    );
    assert.equal(adminGallery.status, 200);
    assert.equal(adminGallery.json.inspection.status, "COMPLETED");
    assert.equal(adminGallery.json.inspection.garments.length, 3);
    assert.equal(adminGallery.json.inspection.garments[0].uploadedPhotos[0].uploadedByRiderName, "Rider One");
    assert.ok(adminGallery.json.inspection.garments[0].uploadedPhotos[0].uploadedAt);

    const adminFilteredCategory = await apiReq(
      baseUrl,
      `/api/admin/orders/${orderMultiGarment._id}/pickup-inspection?category=Shirts&status=COMPLETED`,
      { token: adminToken }
    );
    assert.equal(adminFilteredCategory.status, 200);
    assert.equal(adminFilteredCategory.json.inspection.garments.length, 2);

    // 14.11 Order progression preserves photos cleanly
    await Order.updateOne({ _id: orderMultiGarment._id }, { $set: { status: "completed" } });
    const preservedGallery = await apiReq(
      baseUrl,
      `/api/admin/orders/${orderMultiGarment._id}/pickup-inspection`,
      { token: adminToken }
    );
    assert.equal(preservedGallery.status, 200);
    assert.equal(preservedGallery.json.inspection.totalUploadedPhotos, 9);

    // 14.12 Admin Audit-Logged Exception Approval & Photo Removal
    const orderExceptionCase = await Order.create({
      orderId: "ZSK_INSP_EXC",
      vendorId: adminVendor._id,
      userId: customer._id,
      customerName: "Exception Customer",
      customerEmail: "exc@zusko.in",
      customerPhone: "9855555502",
      pickup: { date: inspDate, time: "12 PM - 3 PM", slotId: "SLOT_12_15" },
      address: { fullAddress: "606 MG Rd", pincode: "560001" },
      items: [{ name: "Silk Saree", service: "Dry Clean", category: "Ethnic", price: 900, qty: 1 }],
      total: 900,
      status: "accepted",
      payment: { method: "PREPAID", status: "paid", amount: 900, paidAt: new Date() },
    });
    const assignExcRes = await apiReq(baseUrl, "/api/admin/rider-assignments", {
      method: "POST",
      token: adminToken,
      body: {
        riderId: "ZRK10001",
        date: inspDate,
        slotId: "SLOT_12_15",
        operationType: "PICKUP",
      },
    });
    assert.equal(assignExcRes.status, 201);
    const excTask = assignExcRes.json.tasks.find((t) => t.orderNumber === "ZSK_INSP_EXC");
    for (const st of ["ACCEPTED", "ON_THE_WAY", "ARRIVED"]) {
      await apiReq(baseUrl, `/api/rider/tasks/${excTask.taskId}/status`, {
        method: "PATCH",
        token: r1Auth,
        body: { status: st },
      });
    }
    const excInit = await apiReq(baseUrl, `/api/rider/tasks/${excTask.taskId}/garments/initialize`, {
      method: "POST",
      token: r1Auth,
    });
    const sareeInstanceId = excInit.json.inspection.garments[0].garmentInstanceId;
    const sareePhoto1 = await uploadGarmentPhotoMultipart(
      baseUrl,
      r1Auth,
      excTask.taskId,
      sareeInstanceId,
      { angleTag: "FRONT", clientUploadId: "saree_exc_1" }
    );
    assert.equal(sareePhoto1.status, 201);

    // Blocked 412 before exception approval
    const excBeforeApprove = await apiReq(
      baseUrl,
      `/api/rider/tasks/${excTask.taskId}/complete-pickup`,
      { method: "POST", token: r1Auth }
    );
    assert.equal(excBeforeApprove.status, 412);

    // Admin approves exception with explicit audit reason -> pickup unlocks cleanly!
    const excApproveRes = await apiReq(
      baseUrl,
      `/api/admin/orders/${orderExceptionCase._id}/pickup-inspection/exception`,
      {
        method: "POST",
        token: adminToken,
        body: { reason: "Customer refused full photography inside apartment lobby" },
      }
    );
    assert.equal(excApproveRes.status, 200);
    assert.equal(excApproveRes.json.inspection.status, "EXCEPTION_REVIEW");
    assert.equal(excApproveRes.json.inspection.isReadyForPickupCompletion, true);

    const excCompleteOk = await apiReq(
      baseUrl,
      `/api/rider/tasks/${excTask.taskId}/complete-pickup`,
      { method: "POST", token: r1Auth }
    );
    assert.equal(excCompleteOk.status, 200);

    // Admin deletes single evidence photo with audit reason & Cloudinary cleanup hook
    const adminDeleteRes = await apiReq(
      baseUrl,
      `/api/admin/orders/${orderExceptionCase._id}/garments/${encodeURIComponent(sareeInstanceId)}/photos/${encodeURIComponent(sareePhoto1.json.photo.photoId)}`,
      {
        method: "DELETE",
        token: adminToken,
        body: { reason: "Blurred test image removed after verification", deleteFromCloudinary: true },
      }
    );
    assert.equal(adminDeleteRes.status, 200);
    assert.ok(destroyedCloudinaryPublicIds.includes(sareePhoto1.json.photo.cloudinaryPublicId));

    console.log("\nALL 14 INTEGRATION TEST SUITES (INCLUDING COP & GARMENT PICKUP PHOTOGRAPHY) PASSED SUCCESSFULLY!");
  } finally {
    await closeRiderSocket().catch(() => {});
    await new Promise((resolve) => httpServer.close(resolve));
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase().catch(() => {});
      await mongoose.disconnect().catch(() => {});
    }
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("INTEGRATION TEST FAILED:", err);
    process.exit(1);
  });
