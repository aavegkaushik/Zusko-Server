import assert from "node:assert/strict";
import http from "node:http";
import dotenv from "dotenv";
import mongoose from "mongoose";

process.env.DISABLE_AUTO_START = "true";
process.env.NODE_ENV = "test";
process.env.REDIS_ENABLED = "false";

dotenv.config({ path: new URL("../.env", import.meta.url) });

for (const [key, val] of Object.entries(process.env)) {
  const trimmed = key.trim();
  if (trimmed !== key && !process.env[trimmed]) {
    process.env[trimmed] = typeof val === "string" ? val.trim() : val;
  }
}

const { app } = await import("../server.js");
const { initRiderSocket, closeRiderSocket, emitRiderEvent } = await import("../socket/riderSocket.js");
const { default: Rider } = await import("../models/Rider.js");
const { default: RiderSession } = await import("../models/RiderSession.js");
const { default: RiderOtpChallenge } = await import("../models/RiderOtpChallenge.js");
const { hashPasswordArgon2id } = await import("../middleware/riderAuth.middleware.js");
const { getTrustedClientIp } = await import("../utils/clientIp.js");
const { markCloudflareWorkerRuntime } = await import("../utils/runtime.js");
const { setTestOtpObserver, setTestEmailSender } = await import("../services/riderOtpService.js");

const capturedOtps = [];
setTestOtpObserver((entry) => capturedOtps.push(entry));
setTestEmailSender(async () => ({ messageId: "mock-iso-mail" }));

function latestOtpFor(riderId, purpose = "RIDER_LOGIN") {
  for (let i = capturedOtps.length - 1; i >= 0; i -= 1) {
    if (capturedOtps[i].riderId === riderId && capturedOtps[i].purpose === purpose) {
      return capturedOtps[i];
    }
  }
  return null;
}

class CookieJar {
  constructor() {
    this.map = new Map();
    this.rawHeaders = [];
  }

  ingest(res) {
    const list =
      typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    for (const raw of list) {
      this.rawHeaders.push(raw);
      const parts = raw.split(";").map((s) => s.trim());
      const [nameVal, ...attrs] = parts;
      const eq = nameVal.indexOf("=");
      if (eq <= 0) continue;
      const name = nameVal.slice(0, eq).trim();
      const val = decodeURIComponent(nameVal.slice(eq + 1).trim());
      const expired =
        val === "" ||
        attrs.some((a) => a.toLowerCase() === "max-age=0" || a.toLowerCase().includes("1970"));
      if (expired) {
        this.map.delete(name);
      } else {
        this.map.set(name, val);
      }
    }
  }

  get(name) {
    return this.map.get(name) || null;
  }

  toCookieHeader() {
    return Array.from(this.map.entries())
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join("; ");
  }
}

async function apiReq(baseUrl, path, { method = "GET", token = null, jar = null, headers = {}, body = null } = {}) {
  const reqHeaders = { ...headers };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;
  if (jar) {
    const cookieStr = jar.toCookieHeader();
    if (cookieStr) reqHeaders.Cookie = cookieStr;
  }
  let payload;
  if (body !== null && body !== undefined) {
    reqHeaders["Content-Type"] = reqHeaders["Content-Type"] || "application/json";
    payload = typeof body === "string" ? body : JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${path}`, { method, headers: reqHeaders, body: payload });
  if (jar) jar.ingest(res);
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
    headers: res.headers,
    setCookies: typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [],
  };
}

async function connectSocketPolling(baseUrl, token) {
  const headers = { Authorization: `Bearer ${token}` };
  const hs = await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling`, { headers });
  const hsText = await hs.text();
  assert.ok(hsText.startsWith("0"), `Socket handshake failed: ${hs.status} ${hsText}`);
  const meta = JSON.parse(hsText.slice(1));
  const sid = meta.sid;

  await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${sid}`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "text/plain;charset=UTF-8" },
    body: "40",
  });

  let combined = "";
  for (let i = 0; i < 6; i += 1) {
    const poll = await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${sid}`, { headers });
    const pollText = await poll.text();
    assert.ok(
      !pollText.startsWith("44") && !pollText.includes("\x1e44"),
      `Socket namespace rejected: ${pollText}`
    );
    combined += pollText;
    if (combined.includes("socket:connected")) break;
  }
  return { sid, initialPacket: combined };
}

async function twoStepLogin(baseUrl, { email, password, riderId, jar = null, headers = {}, scoped = true }) {
  const step1 = await apiReq(baseUrl, "/api/rider/auth/login", {
    method: "POST",
    jar,
    headers,
    body: { email, password },
  });
  assert.equal(step1.status, 200, `Login Step 1 failed for ${riderId}: ${step1.status} ${JSON.stringify(step1.json)}`);
  assert.ok(step1.json.challengeId);

  const otpEntry = latestOtpFor(riderId, "RIDER_LOGIN");
  assert.ok(otpEntry && otpEntry.otp, `OTP not captured for ${riderId}`);

  const step2 = await apiReq(baseUrl, "/api/rider/auth/login/verify-otp", {
    method: "POST",
    jar,
    headers: {
      ...headers,
      ...(scoped ? { "x-rider-session-mode": "scoped" } : {}),
    },
    body: { challengeId: step1.json.challengeId, otp: otpEntry.otp },
  });
  assert.equal(step2.status, 200, `Login Step 2 failed for ${riderId}: ${step2.status} ${JSON.stringify(step2.json)}`);
  assert.ok(step2.json.accessToken);
  assert.ok(step2.json.sessionId);
  assert.ok(step2.json.csrfToken);
  return step2;
}

const TEST_DB_NAME = `zusko_multi_rider_test_${Date.now()}`;

async function runTests() {
  const mongoUri = (process.env.MONGO_URI || "").trim();
  if (!mongoUri) throw new Error("MONGO_URI missing in .env");

  console.log(`Connecting to isolated DB: ${TEST_DB_NAME}...`);
  await mongoose.connect(mongoUri, { dbName: TEST_DB_NAME });

  const httpServer = http.createServer(app);
  initRiderSocket(httpServer);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = httpServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await Promise.all([Rider.syncIndexes(), RiderSession.syncIndexes(), RiderOtpChallenge.syncIndexes()]);

    const pwHash = await hashPasswordArgon2id("RiderPass@123");
    const riders = [];
    for (let i = 1; i <= 13; i += 1) {
      const num = String(i).padStart(2, "0");
      riders.push(
        await Rider.create({
          riderId: `ZRK200${num}`,
          name: `Rider Test ${num}`,
          email: `rider${num}@zusko.in`,
          phone: `98900000${num}`,
          passwordHash: pwHash,
          isActive: true,
          mustChangePassword: false,
          accountStatus: "ACTIVE",
          emailVerified: true,
          emailVerifiedAt: new Date(),
          adminApproved: true,
          adminApprovedAt: new Date(),
        })
      );
    }

    const [rA, rB, rC, rD, rE] = riders;

    // -------------------------------------------------------------
    // TEST A: Multiple Riders Login Simultaneously & Stay Logged In
    // -------------------------------------------------------------
    console.log("Test A: Multiple Riders simultaneously (A, B, C)...");
    const jarA = new CookieJar();
    const jarB = new CookieJar();
    const jarC = new CookieJar();

    const loginA = await twoStepLogin(baseUrl, {
      email: rA.email,
      password: "RiderPass@123",
      riderId: rA.riderId,
      jar: jarA,
    });
    const loginB = await twoStepLogin(baseUrl, {
      email: rB.email,
      password: "RiderPass@123",
      riderId: rB.riderId,
      jar: jarB,
    });
    const loginC = await twoStepLogin(baseUrl, {
      email: rC.email,
      password: "RiderPass@123",
      riderId: rC.riderId,
      jar: jarC,
    });

    assert.notEqual(loginA.json.sessionId, loginB.json.sessionId);
    assert.notEqual(loginB.json.sessionId, loginC.json.sessionId);

    // Concurrent dashboard + profile access across A, B, C
    const [meA, meB, meC, dashA, dashB, dashC] = await Promise.all([
      apiReq(baseUrl, "/api/rider/auth/me", { token: loginA.json.accessToken }),
      apiReq(baseUrl, "/api/rider/auth/me", { token: loginB.json.accessToken }),
      apiReq(baseUrl, "/api/rider/auth/me", { token: loginC.json.accessToken }),
      apiReq(baseUrl, "/api/rider/dashboard", { token: loginA.json.accessToken }),
      apiReq(baseUrl, "/api/rider/dashboard", { token: loginB.json.accessToken }),
      apiReq(baseUrl, "/api/rider/dashboard", { token: loginC.json.accessToken }),
    ]);

    assert.equal(meA.status, 200);
    assert.equal(meA.json.rider.riderId, rA.riderId);
    assert.equal(meB.status, 200);
    assert.equal(meB.json.rider.riderId, rB.riderId);
    assert.equal(meC.status, 200);
    assert.equal(meC.json.rider.riderId, rC.riderId);
    assert.equal(dashA.status, 200);
    assert.equal(dashB.status, 200);
    assert.equal(dashC.status, 200);

    // Verify RiderSession documents contain independent deviceInfo, lastActiveAt, riderId, sessionId
    const sessDocA = await RiderSession.findOne({ sessionId: loginA.json.sessionId }).lean();
    assert.equal(String(sessDocA.riderId), String(rA._id));
    assert.ok(sessDocA.lastActiveAt);
    assert.ok(sessDocA.deviceInfo && sessDocA.deviceInfo.label);

    // -------------------------------------------------------------
    // COOKIE CONFIG VERIFICATION (.workers.dev cross-site vs .zusko.in same-site)
    // -------------------------------------------------------------
    console.log("Cookie check: Cross-site .workers.dev omits invalid .zusko.in domain and sets SameSite=None; Secure...");
    const s1D = await apiReq(baseUrl, "/api/rider/auth/login", {
      method: "POST",
      body: { email: rD.email, password: "RiderPass@123" },
    });
    assert.equal(s1D.status, 200);
    const otpD = latestOtpFor(rD.riderId, "RIDER_LOGIN").otp;

    const origNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    const crossSiteProbe = await apiReq(baseUrl, "/api/rider/auth/login/verify-otp", {
      method: "POST",
      headers: {
        Origin: "https://rider.zusko.in",
        Host: "zusko-api.zusko.workers.dev",
        "X-Forwarded-Proto": "https",
        "x-rider-session-mode": "scoped",
      },
      body: { challengeId: "nonexistent", otp: "123456" },
    });
    assert.equal(crossSiteProbe.status, 400);

    const s2D = await apiReq(baseUrl, "/api/rider/auth/login/verify-otp", {
      method: "POST",
      headers: {
        Origin: "https://rider.zusko.in",
        Host: "zusko-api.zusko.workers.dev",
        "X-Forwarded-Proto": "https",
        "x-rider-session-mode": "scoped",
      },
      body: { challengeId: s1D.json.challengeId, otp: otpD },
    });
    process.env.NODE_ENV = origNodeEnv;
    assert.equal(s2D.status, 200);
    assert.ok(s2D.setCookies.length >= 2);
    const workersRefreshCookie = s2D.setCookies.find((c) => c.includes(`zusko_rider_refresh_${s2D.json.sessionId}`));
    const workersCsrfCookie = s2D.setCookies.find((c) => c.includes(`zusko_rider_csrf_${s2D.json.sessionId}`));
    assert.ok(workersRefreshCookie, "Expected session-scoped refresh cookie");
    assert.ok(workersCsrfCookie, "Expected session-scoped CSRF cookie");
    assert.ok(!workersRefreshCookie.includes("Domain=.zusko.in"), `Must NOT set Domain=.zusko.in on .workers.dev: ${workersRefreshCookie}`);
    assert.ok(/SameSite=None/i.test(workersRefreshCookie), `Expected SameSite=None on cross-site HTTPS: ${workersRefreshCookie}`);
    assert.ok(/;\s*Secure/i.test(workersRefreshCookie), `Expected Secure flag: ${workersRefreshCookie}`);
    assert.ok(/Path=\/(?:;|$)/i.test(workersCsrfCookie), `Expected Path=/ on CSRF cookie: ${workersCsrfCookie}`);

    // -------------------------------------------------------------
    // TEST B & TEST C: Single Shared Browser Jar Isolation (Refresh + Independent Logout + Logout-All)
    // -------------------------------------------------------------
    console.log("Test B & C: Shared browser cookie jar isolation across Rider A & Rider B...");
    const sharedBrowserJar = new CookieJar();
    const sharedA = await twoStepLogin(baseUrl, {
      email: rA.email,
      password: "RiderPass@123",
      riderId: rA.riderId,
      jar: sharedBrowserJar,
      headers: { "X-Forwarded-For": "203.0.113.55" },
    });
    const sharedB = await twoStepLogin(baseUrl, {
      email: rB.email,
      password: "RiderPass@123",
      riderId: rB.riderId,
      jar: sharedBrowserJar,
      headers: { "X-Forwarded-For": "203.0.113.55" },
    });

    assert.ok(sharedBrowserJar.get(`zusko_rider_refresh_${sharedA.json.sessionId}`));
    assert.ok(sharedBrowserJar.get(`zusko_rider_refresh_${sharedB.json.sessionId}`));

    // Refresh Rider A inside the SAME browser jar -> Rider A rotates, Rider B unaffected!
    const refreshSharedA = await apiReq(baseUrl, "/api/rider/auth/refresh", {
      method: "POST",
      jar: sharedBrowserJar,
      headers: {
        "x-rider-session-mode": "scoped",
        "x-rider-session-id": sharedA.json.sessionId,
        "x-csrf-token": sharedA.json.csrfToken,
      },
      body: { sessionId: sharedA.json.sessionId },
    });
    assert.equal(refreshSharedA.status, 200, `Expected Rider A refresh 200: ${JSON.stringify(refreshSharedA.json)}`);
    assert.equal(refreshSharedA.json.rider.riderId, rA.riderId);

    // Rider B refresh STILL succeeds independently
    const refreshSharedB = await apiReq(baseUrl, "/api/rider/auth/refresh", {
      method: "POST",
      jar: sharedBrowserJar,
      headers: {
        "x-rider-session-mode": "scoped",
        "x-rider-session-id": sharedB.json.sessionId,
        "x-csrf-token": sharedB.json.csrfToken,
      },
      body: { sessionId: sharedB.json.sessionId },
    });
    assert.equal(refreshSharedB.status, 200);
    assert.equal(refreshSharedB.json.rider.riderId, rB.riderId);

    // Logout ONLY Rider A's session in shared browser -> Rider B MUST stay authenticated & Rider B cookie MUST stay!
    const logoutSharedA = await apiReq(baseUrl, "/api/rider/auth/logout", {
      method: "POST",
      jar: sharedBrowserJar,
      token: refreshSharedA.json.accessToken,
      headers: {
        "x-rider-session-mode": "scoped",
        "x-rider-session-id": sharedA.json.sessionId,
        "x-csrf-token": refreshSharedA.json.csrfToken,
      },
      body: { sessionId: sharedA.json.sessionId },
    });
    assert.equal(logoutSharedA.status, 200);
    assert.equal(sharedBrowserJar.get(`zusko_rider_refresh_${sharedA.json.sessionId}`), null);
    assert.ok(sharedBrowserJar.get(`zusko_rider_refresh_${sharedB.json.sessionId}`), "Rider B cookie must remain intact");

    // Rider A access token is now rejected 401; Rider B access token STILL works 200!
    assert.equal(
      (await apiReq(baseUrl, "/api/rider/dashboard", { token: refreshSharedA.json.accessToken })).status,
      401
    );
    assert.equal(
      (await apiReq(baseUrl, "/api/rider/dashboard", { token: refreshSharedB.json.accessToken })).status,
      200
    );

    // Logout-All for Rider A (`loginA`) MUST NEVER revoke Rider B (`loginB` or `refreshSharedB`) or Rider C (`loginC`)
    const logoutAllA = await apiReq(baseUrl, "/api/rider/auth/logout-all", {
      method: "POST",
      token: loginA.json.accessToken,
    });
    assert.equal(logoutAllA.status, 200);
    assert.equal((await apiReq(baseUrl, "/api/rider/dashboard", { token: loginA.json.accessToken })).status, 401);
    assert.equal((await apiReq(baseUrl, "/api/rider/dashboard", { token: loginB.json.accessToken })).status, 200);
    assert.equal((await apiReq(baseUrl, "/api/rider/dashboard", { token: loginC.json.accessToken })).status, 200);

    // -------------------------------------------------------------
    // TEST D: Independent OTP Challenges & Resend Isolation
    // -------------------------------------------------------------
    console.log("Test D: Independent OTP generation, resend, and verification across Riders...");
    const otpReqE = await apiReq(baseUrl, "/api/rider/auth/login", {
      method: "POST",
      body: { email: rE.email, password: "RiderPass@123" },
    });
    const otpReqD = await apiReq(baseUrl, "/api/rider/auth/login", {
      method: "POST",
      body: { email: rD.email, password: "RiderPass@123" },
    });
    assert.equal(otpReqE.status, 200);
    assert.equal(otpReqD.status, 200);

    // Trigger resend cooldown/invalidation on Rider D ONLY (simulate >60s for D then resend)
    await RiderOtpChallenge.updateOne(
      { challengeId: otpReqD.json.challengeId },
      { $set: { createdAt: new Date(Date.now() - 65000), lastSentAt: new Date(Date.now() - 65000) } }
    );
    const resendD = await apiReq(baseUrl, "/api/rider/auth/login/resend-otp", {
      method: "POST",
      body: { challengeId: otpReqD.json.challengeId },
    });
    assert.equal(resendD.status, 200);

    // Rider E's original pending OTP challenge MUST STILL BE VALID!
    const otpCodeE = latestOtpFor(rE.riderId, "RIDER_LOGIN").otp;
    const otpCodeD = latestOtpFor(rD.riderId, "RIDER_LOGIN").otp;
    const verifyE = await apiReq(baseUrl, "/api/rider/auth/login/verify-otp", {
      method: "POST",
      body: { challengeId: otpReqE.json.challengeId, otp: otpCodeE },
    });
    const verifyD = await apiReq(baseUrl, "/api/rider/auth/login/verify-otp", {
      method: "POST",
      body: { challengeId: resendD.json.challengeId, otp: otpCodeD },
    });
    assert.equal(verifyE.status, 200);
    assert.equal(verifyD.status, 200);

    // -------------------------------------------------------------
    // TEST E: Rate Limiting & Trusted Client IP Extraction (No Cross-Rider False 429)
    // -------------------------------------------------------------
    console.log("Test E: Rate limiting isolation on shared hub network + spoofed IP protection + abuse lock...");
    // 1. Verify trusted IP parsing across Node/Nginx and Cloudflare Workers
    assert.equal(
      getTrustedClientIp({
        ip: "198.51.100.77",
        headers: { "x-forwarded-for": "1.1.1.1, 198.51.100.77" },
      }),
      "198.51.100.77"
    );
    markCloudflareWorkerRuntime();
    assert.equal(
      getTrustedClientIp({
        ip: "127.0.0.1",
        headers: { "cf-connecting-ip": "203.0.113.88", "x-forwarded-for": "1.2.3.4" },
      }),
      "203.0.113.88"
    );
    globalThis.__CLOUDFLARE_WORKER__ = false;

    // 2. Multiple different riders (F..J = riders[5..9]) log in from SAME IP & SAME User-Agent
    const sharedNatHeaders = {
      "X-Forwarded-For": "198.51.100.250",
      "User-Agent": "ZuskoRiderApp/1.0 (Android; SharedHubDevice)",
    };
    for (let idx = 5; idx < 10; idx += 1) {
      const rx = riders[idx];
      const loginRx = await twoStepLogin(baseUrl, {
        email: rx.email,
        password: "RiderPass@123",
        riderId: rx.riderId,
        headers: sharedNatHeaders,
      });
      assert.equal(loginRx.status, 200);
    }

    // 3. Exhaust OTP wrong attempts on Rider F (`riders[5]`) -> hits 429 on Rider F ONLY!
    // Advance Rider F challenge timestamp (>60s) first if needed so step1 works cleanly
    const riderF = riders[5];
    const riderG = riders[6];
    const loginF1 = await apiReq(baseUrl, "/api/rider/auth/login", {
      method: "POST",
      headers: sharedNatHeaders,
      body: { email: riderF.email, password: "RiderPass@123" },
    });
    assert.equal(loginF1.status, 200);
    const otpF = latestOtpFor(riderF.riderId, "RIDER_LOGIN").otp;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const badOtp = otpF === "000000" ? "111111" : "000000";
      const resBad = await apiReq(baseUrl, "/api/rider/auth/login/verify-otp", {
        method: "POST",
        headers: sharedNatHeaders,
        body: { challengeId: loginF1.json.challengeId, otp: badOtp },
      });
      assert.equal(resBad.status, attempt === 5 ? 429 : 401);
    }

    // Rider G on the EXACT SAME IP & User-Agent can STILL log in and verify OTP!
    const loginGAfterFAbuse = await twoStepLogin(baseUrl, {
      email: riderG.email,
      password: "RiderPass@123",
      riderId: riderG.riderId,
      headers: sharedNatHeaders,
    });
    assert.equal(loginGAfterFAbuse.status, 200);

    // 4. Actual account brute force on Rider F hits 429 with code + Retry-After header + retryAfterSeconds!
    let hitAccount429 = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const r = await apiReq(baseUrl, "/api/rider/auth/login", {
        method: "POST",
        headers: sharedNatHeaders,
        body: { email: riderF.email, password: "WrongPassword#1" },
      });
      if (r.status === 429) {
        hitAccount429 = r;
        break;
      }
    }
    assert.ok(hitAccount429, "Expected Rider F abuse condition to trigger 429");
    assert.ok(hitAccount429.json.code, "429 must include structured error code");
    assert.ok(
      Number(hitAccount429.headers.get("retry-after")) > 0 || hitAccount429.json.retryAfterSeconds > 0,
      "429 must include Retry-After header and retryAfterSeconds"
    );

    // Even after Rider F is account-rate-limited, Rider H (`riders[7]`) on SAME IP & SAME User-Agent logs in cleanly!
    const riderH = riders[7];
    const loginH = await twoStepLogin(baseUrl, {
      email: riderH.email,
      password: "RiderPass@123",
      riderId: riderH.riderId,
      headers: sharedNatHeaders,
    });
    assert.equal(loginH.status, 200);

    // -------------------------------------------------------------
    // TEST F & TEST G: Multiple Devices (Same Rider) + Socket.IO Session Isolation
    // -------------------------------------------------------------
    console.log("Test F & G: Multi-device sessions for same Rider + Socket.IO targeted disconnection...");
    const riderM = riders[10];
    const riderN = riders[11];

    // Rider M logs in on Device 1 and IMMEDIATELY on Device 2 (no 60s wait blocked after VERIFIED Device 1!)
    const dev1M = await twoStepLogin(baseUrl, {
      email: riderM.email,
      password: "RiderPass@123",
      riderId: riderM.riderId,
      headers: { "User-Agent": "Device-One-Chrome/130.0" },
    });
    const dev2M = await twoStepLogin(baseUrl, {
      email: riderM.email,
      password: "RiderPass@123",
      riderId: riderM.riderId,
      headers: { "User-Agent": "Device-Two-Firefox/131.0" },
    });
    const dev1N = await twoStepLogin(baseUrl, {
      email: riderN.email,
      password: "RiderPass@123",
      riderId: riderN.riderId,
      headers: { "User-Agent": "Rider-N-Mobile/1.0" },
    });

    // List sessions for Rider M -> shows 2 concurrent active sessions
    const listM = await apiReq(baseUrl, "/api/rider/auth/sessions", { token: dev1M.json.accessToken });
    assert.equal(listM.status, 200);
    assert.equal(listM.json.sessions.length, 2);

    // Connect Socket.IO independently for M-Device1, M-Device2, and N-Device1
    const sockM1 = await connectSocketPolling(baseUrl, dev1M.json.accessToken);
    const sockM2 = await connectSocketPolling(baseUrl, dev2M.json.accessToken);
    const sockN1 = await connectSocketPolling(baseUrl, dev1N.json.accessToken);

    assert.ok(sockM1.initialPacket.includes(dev1M.json.sessionId));
    assert.ok(sockM2.initialPacket.includes(dev2M.json.sessionId));
    assert.ok(sockN1.initialPacket.includes(dev1N.json.sessionId));

    // Emit private event ONLY to Rider M -> N must NEVER receive it
    emitRiderEvent(riderM._id, "rider:notification", { title: "Private M Alert" });

    // Logout ONLY Device 1 of Rider M!
    const logoutDev1M = await apiReq(baseUrl, "/api/rider/auth/logout", {
      method: "POST",
      token: dev1M.json.accessToken,
      body: { sessionId: dev1M.json.sessionId },
    });
    assert.equal(logoutDev1M.status, 200);

    // Device 1 HTTP + Socket.IO must be disconnected/revoked
    assert.equal((await apiReq(baseUrl, "/api/rider/dashboard", { token: dev1M.json.accessToken })).status, 401);
    const pollM1After = await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${sockM1.sid}`);
    const pollM1Text = await pollM1After.text();
    assert.ok(
      pollM1After.status === 400 || pollM1Text.includes("Session ID unknown") || pollM1Text.includes("session:revoked") || pollM1Text === "41",
      `Expected M Device 1 socket disconnected, got ${pollM1After.status}: ${pollM1Text}`
    );

    // Device 2 of Rider M AND Rider N must BOTH remain HTTP 200 & Socket.IO connected!
    assert.equal((await apiReq(baseUrl, "/api/rider/dashboard", { token: dev2M.json.accessToken })).status, 200);
    assert.equal((await apiReq(baseUrl, "/api/rider/dashboard", { token: dev1N.json.accessToken })).status, 200);

    const pollM2After = await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${sockM2.sid}`, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      body: `42${JSON.stringify(["leave:task", { taskId: "probe" }])}`,
    });
    assert.equal(pollM2After.status, 200, "Rider M Device 2 socket must still be alive");

    // Emit a live notification ONLY to Rider N after M Device 1 logged out -> N receives it instantly without hanging!
    emitRiderEvent(riderN._id, "rider:notification", { title: "Private N Alive" });
    const pollN1After = await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${sockN1.sid}`);
    const pollN1Text = await pollN1After.text();
    assert.equal(pollN1After.status, 200, `Rider N socket must still be connected: ${pollN1Text}`);
    assert.ok(pollN1Text.includes("Private N Alive"), `Expected Rider N live event, got: ${pollN1Text}`);
    assert.ok(!pollN1Text.includes("Private M Alert"), "Rider N must NOT receive Rider M's private event");

    // -------------------------------------------------------------
    // TEST H: 5-Hour Fixed Session Lifetime, Refresh Persistence & Auto-Logout
    // -------------------------------------------------------------
    console.log("Test H: Fixed 5-hour session TTL, legacy+scoped reload restore & expiry enforcement...");
    const riderFiveHr = riders[12];
    const jarFiveHr = new CookieJar();

    const loginFiveHr = await twoStepLogin(baseUrl, {
      email: riderFiveHr.email,
      password: "RiderPass@123",
      riderId: riderFiveHr.riderId,
      jar: jarFiveHr,
      scoped: true,
      headers: { "User-Agent": "Rider-FiveHr-Browser/1.0" },
    });

    assert.ok(
      loginFiveHr.json.expiresInSeconds >= 17940 && loginFiveHr.json.expiresInSeconds <= 18000,
      `Expected ~18000s (5h) expiresInSeconds, got ${loginFiveHr.json.expiresInSeconds}`
    );
    assert.ok(loginFiveHr.json.sessionExpiresAt, "Expected sessionExpiresAt in login response");
    assert.ok(
      jarFiveHr.get(`zusko_rider_refresh_${loginFiveHr.json.sessionId}`),
      "Expected scoped refresh cookie"
    );
    assert.ok(
      jarFiveHr.get("zusko_rider_refresh"),
      "Expected legacy fallback refresh cookie alongside scoped cookie for reload/new-tab persistence"
    );

    const meFiveHr = await apiReq(baseUrl, "/api/rider/auth/me", {
      token: loginFiveHr.json.accessToken,
      headers: { "X-Rider-Session-Id": loginFiveHr.json.sessionId },
    });
    assert.equal(meFiveHr.status, 200);
    assert.equal(meFiveHr.json.sessionId, loginFiveHr.json.sessionId);
    assert.equal(meFiveHr.json.sessionExpiresAt, loginFiveHr.json.sessionExpiresAt);
    assert.ok(meFiveHr.json.expiresInSeconds >= 17930 && meFiveHr.json.expiresInSeconds <= 18000);

    // Move deadline to 4h remaining and verify /refresh preserves fixed deadline & works via legacy cookie
    const fourHoursRemaining = new Date(Date.now() + 4 * 60 * 60 * 1000);
    await RiderSession.updateOne(
      { sessionId: loginFiveHr.json.sessionId },
      { $set: { expiresAt: fourHoursRemaining } }
    );

    const legacyCookieHeader = `zusko_rider_refresh=${encodeURIComponent(
      jarFiveHr.get("zusko_rider_refresh")
    )}; zusko_rider_csrf=${encodeURIComponent(jarFiveHr.get("zusko_rider_csrf"))}`;

    const refreshFiveHr = await apiReq(baseUrl, "/api/rider/auth/refresh", {
      method: "POST",
      jar: jarFiveHr,
      headers: {
        Cookie: legacyCookieHeader,
        "X-CSRF-Token": jarFiveHr.get("zusko_rider_csrf"),
      },
      body: {},
    });
    assert.equal(
      refreshFiveHr.status,
      200,
      `Legacy fallback reload refresh failed: ${refreshFiveHr.status} ${JSON.stringify(refreshFiveHr.json)}`
    );
    assert.equal(refreshFiveHr.json.sessionId, loginFiveHr.json.sessionId);
    assert.ok(
      refreshFiveHr.json.expiresInSeconds > 14000 && refreshFiveHr.json.expiresInSeconds <= 14405,
      `Expected fixed deadline preserved (~4h remaining, NOT reset to 5h), got ${refreshFiveHr.json.expiresInSeconds}`
    );

    // Simulate 5 hours elapsed: session expires and /me, /dashboard, /refresh, Socket.IO all auto-reject
    await RiderSession.updateOne(
      { sessionId: loginFiveHr.json.sessionId },
      { $set: { expiresAt: new Date(Date.now() - 5000) } }
    );

    const meExpired = await apiReq(baseUrl, "/api/rider/auth/me", {
      token: refreshFiveHr.json.accessToken,
      headers: { "X-Rider-Session-Id": loginFiveHr.json.sessionId },
    });
    assert.equal(meExpired.status, 401, "Expired session must reject /me with 401");

    const dashExpired = await apiReq(baseUrl, "/api/rider/dashboard", {
      token: refreshFiveHr.json.accessToken,
      headers: { "X-Rider-Session-Id": loginFiveHr.json.sessionId },
    });
    assert.equal(dashExpired.status, 401, "Expired session must reject /dashboard with 401");

    const refreshExpired = await apiReq(baseUrl, "/api/rider/auth/refresh", {
      method: "POST",
      jar: jarFiveHr,
      headers: {
        "X-Rider-Session-Id": loginFiveHr.json.sessionId,
        "X-CSRF-Token": refreshFiveHr.json.csrfToken,
      },
      body: { sessionId: loginFiveHr.json.sessionId },
    });
    assert.equal(refreshExpired.status, 401, "Expired session must reject /refresh with 401");

    const hsExpired = await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling`, {
      headers: { Authorization: `Bearer ${refreshFiveHr.json.accessToken}` },
    });
    const hsExpiredMeta = JSON.parse((await hsExpired.text()).slice(1));
    await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${hsExpiredMeta.sid}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${refreshFiveHr.json.accessToken}`,
        "Content-Type": "text/plain;charset=UTF-8",
      },
      body: "40",
    });
    const pollExpired = await fetch(
      `${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${hsExpiredMeta.sid}`
    );
    const pollExpiredText = await pollExpired.text();
    assert.ok(
      pollExpiredText.includes("44") || pollExpired.status === 401,
      `Expired session Socket.IO connect must be rejected, got ${pollExpired.status}: ${pollExpiredText}`
    );

    console.log("\nALL MULTI-RIDER SESSION ISOLATION + 5-HOUR EXPIRY TESTS (A THROUGH H) PASSED SUCCESSFULLY!");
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
    console.error("MULTI-RIDER ISOLATION TEST FAILED:", err);
    process.exit(1);
  });
