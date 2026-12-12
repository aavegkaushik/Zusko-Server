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
for (const [key, val] of Object.entries(process.env)) {
  const trimmed = key.trim();
  if (trimmed !== key && !process.env[trimmed]) {
    process.env[trimmed] = typeof val === "string" ? val.trim() : val;
  }
}

if (!process.env.RAZORPAY_KEY_SECRET) {
  process.env.RAZORPAY_KEY_SECRET = "test_razorpay_secret_key";
}

const { app } = await import("../server.js");
const { default: User } = await import("../models/user.model.js");
const { default: Order } = await import("../models/order.model.js");
const { default: Pricing } = await import("../models/Pricing.js");
const { default: Promotion } = await import("../models/Promotion.js");
const { default: Coupon } = await import("../models/coupon.model.js");
const { default: CheckoutQuote } = await import("../models/CheckoutQuote.js");
const { default: PriceValidationLog } = await import("../models/PriceValidationLog.js");
const { setTestRazorpayClient } = await import("../utils/razorpayClient.js");
const { setTestDeliveryCalculator } = await import("../services/deliveryService.js");
const { setTestOrderEmailTransport } = await import("../utils/sendEmail.js");

const TEST_DB_NAME = `zusko_pv_${Date.now().toString(36)}`;

function getTomorrowIstDate() {
  const istTomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000 + 5.5 * 60 * 60 * 1000);
  return istTomorrow.toISOString().split("T")[0];
}

function signRazorpayPayment(razorpayOrderId, razorpayPaymentId) {
  const secret = process.env.RAZORPAY_KEY_SECRET || "dummy_secret";
  return crypto
    .createHmac("sha256", secret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest("hex");
}

function signWebhookPayload(bodyObj) {
  const raw = JSON.stringify(bodyObj);
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET;
  const signature = crypto.createHmac("sha256", secret).update(raw).digest("hex");
  return { raw, signature };
}

async function apiReq(
  baseUrl,
  path,
  { method = "GET", token = null, body = null, headers: extraHeaders = {} } = {}
) {
  const headers = { ...extraHeaders };
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== null && body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = typeof body === "string" ? body : JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${path}`, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function runTests() {
  const mongoUri = (process.env.MONGO_URI || "").trim();
  assert.ok(mongoUri, "MONGO_URI is required to run cart price validation tests");

  console.log(`[Test] Connecting to isolated DB: ${TEST_DB_NAME}`);
  await mongoose.connect(mongoUri, { dbName: TEST_DB_NAME });

  const httpServer = http.createServer(app);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = httpServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  // Suppress outbound email network calls
  setTestOrderEmailTransport(async () => ({
    messageId: `<test-pv-${Date.now()}@zusko.test>`,
    provider: "test_transport",
    response: "250 OK",
  }));

  // Deterministic delivery fee stub that honors live config values from pricing_settings
  setTestDeliveryCalculator(async ({ latitude, longitude, orderValue, config }) => {
    const distanceKm = 5;
    const ratePerKm = Number(config?.deliveryRatePerKm ?? 4.72);
    const freeThreshold = Number(config?.freeDeliveryThreshold ?? 499);
    const handlingFee = Number(config?.handlingFee ?? 15);
    const customSlotFee = Number(config?.customSlotFee ?? 99);
    const deliveryFee =
      Number(orderValue || 0) >= freeThreshold
        ? 0
        : Number((distanceKm * ratePerKm).toFixed(2));
    return {
      serviceable: true,
      customerLocation: { latitude: Number(latitude), longitude: Number(longitude) },
      distanceKm,
      ratePerKm,
      deliveryFee,
      freeDeliveryThreshold: freeThreshold,
      handlingFee,
      customSlotFee,
    };
  });

  // Track Razorpay calls and allow controlled refund failure testing
  const rzpStats = {
    createCalls: 0,
    refundCalls: 0,
    shouldFailRefund: false,
    ordersById: new Map(),
    paymentsById: new Map(),
  };

  setTestRazorpayClient({
    orders: {
      create: async (opts) => {
        rzpStats.createCalls += 1;
        // Brief async delay to stress concurrent Pay Now deduplication locking
        await new Promise((r) => setTimeout(r, 40));
        const id = `order_rzp_${rzpStats.createCalls}_${Date.now()}`;
        const created = {
          id,
          amount: opts.amount,
          currency: opts.currency || "INR",
          receipt: opts.receipt,
          status: "created",
          notes: opts.notes || {},
        };
        rzpStats.ordersById.set(id, created);
        return created;
      },
      fetch: async (id) => rzpStats.ordersById.get(id) || { id, status: "created", amount: 0 },
    },
    payments: {
      fetch: async (payId) => {
        const stored = rzpStats.paymentsById.get(payId);
        if (stored) return stored;
        return { id: payId, status: "captured", amount: 100000 };
      },
      refund: async (payId, opts) => {
        rzpStats.refundCalls += 1;
        if (rzpStats.shouldFailRefund) {
          throw new Error("Simulated Razorpay gateway refund outage");
        }
        return {
          id: `rfnd_test_${rzpStats.refundCalls}`,
          payment_id: payId,
          amount: opts.amount,
          status: "processed",
        };
      },
    },
  });

  const resetRzpStats = () => {
    rzpStats.createCalls = 0;
    rzpStats.refundCalls = 0;
    rzpStats.shouldFailRefund = false;
  };

  try {
    await Promise.all([
      User.syncIndexes(),
      Order.syncIndexes(),
      Pricing.syncIndexes(),
      Promotion.syncIndexes(),
      Coupon.syncIndexes(),
      CheckoutQuote.syncIndexes(),
      PriceValidationLog.syncIndexes(),
    ]);

    const customerA = await User.create({
      name: "Ananya Verma",
      email: "ananya.pv@zusko.test",
      phone: "9876540001",
      referralCode: "REFPV001",
      role: "user",
    });
    const customerB = await User.create({
      name: "Rohan Mehta",
      email: "rohan.pv@zusko.test",
      phone: "9876540002",
      referralCode: "REFPV002",
      role: "user",
    });

    const jwtSecret = process.env.JWT_SECRET;
    const tokenA = jwt.sign({ id: customerA._id, role: "user" }, jwtSecret, {
      expiresIn: "1h",
    });
    const tokenB = jwt.sign({ id: customerB._id, role: "user" }, jwtSecret, {
      expiresIn: "1h",
    });

    // Seed shared MongoDB catalog
    const shirtPricing = await Pricing.create({
      service: "Dry Clean",
      category: "Men",
      name: "Shirt",
      careLevel: "regular",
      price: 100,
      active: true,
    });
    const jeansPricing = await Pricing.create({
      service: "Wash & Iron",
      category: "Men",
      name: "Jeans",
      careLevel: "regular",
      price: 200,
      active: true,
    });

    const deliverySettingsColl = mongoose.connection.collection("pricing_settings");
    await deliverySettingsColl.insertOne({
      key: "default",
      isActive: true,
      deliveryRatePerKm: 4.72,
      freeDeliveryThreshold: 499,
      handlingFee: 15,
      customSlotFee: 99,
    });

    const baseAddress = {
      label: "Home",
      line1: "14 Hazratganj",
      city: "Lucknow",
      state: "Uttar Pradesh",
      pincode: "226001",
      location: { latitude: 26.8467, longitude: 80.9462 },
    };
    const basePickup = {
      date: getTomorrowIstDate(),
      time: "9 AM - 12 PM",
      slotType: "standard",
      isCustomSlot: false,
    };

    const makeQuotePayload = (overrides = {}) => ({
      items: [
        {
          id: String(shirtPricing._id),
          name: "Shirt",
          service: "Dry Clean",
          category: "Men",
          careLevel: "regular",
          qty: 2,
          price: Number(shirtPricing.price),
        },
        {
          id: String(jeansPricing._id),
          name: "Jeans",
          service: "Wash & Iron",
          category: "Men",
          careLevel: "regular",
          qty: 1,
          price: Number(jeansPricing.price),
        },
      ],
      address: baseAddress,
      pickup: basePickup,
      couponCode: "",
      ...overrides,
    });

    // -----------------------------------------------------------------
    // TEST 1: No price change -> quote + create-order + verify + create order succeed
    // -----------------------------------------------------------------
    console.log("1) Testing happy path (no price change)...");
    resetRzpStats();
    const q1 = await apiReq(baseUrl, "/api/orders/checkout-quote", {
      method: "POST",
      token: tokenA,
      body: makeQuotePayload({ expectedTotal: 438.6 }),
    });
    assert.equal(q1.status, 201, `Expected 201 quote creation, got ${JSON.stringify(q1.json)}`);
    assert.ok(q1.json.data.quoteId);
    assert.ok(q1.json.data.pricingVersionHash);
    // 2*100 + 1*200 = 400 subtotal; delivery 5*4.72 = 23.6; handling = 15 -> 438.6
    assert.equal(q1.json.data.pricingSummary.finalAmount, 438.6);

    const co1 = await apiReq(baseUrl, "/api/payment/create-order", {
      method: "POST",
      token: tokenA,
      body: { quoteId: q1.json.data.quoteId },
    });
    assert.equal(co1.status, 200);
    assert.equal(co1.json.data.amount, 43860);
    assert.equal(rzpStats.createCalls, 1);

    const payId1 = "pay_happy_001";
    rzpStats.paymentsById.set(payId1, { id: payId1, status: "captured", amount: 43860 });
    const sig1 = signRazorpayPayment(co1.json.data.id, payId1);

    const ver1 = await apiReq(baseUrl, "/api/payment/verify", {
      method: "POST",
      token: tokenA,
      body: {
        quoteId: q1.json.data.quoteId,
        razorpay_order_id: co1.json.data.id,
        razorpay_payment_id: payId1,
        razorpay_signature: sig1,
      },
    });
    assert.equal(ver1.status, 200);

    const ord1 = await apiReq(baseUrl, "/api/orders/create", {
      method: "POST",
      token: tokenA,
      body: {
        quoteId: q1.json.data.quoteId,
        address: baseAddress,
        pickup: basePickup,
        items: makeQuotePayload().items,
        payment: {
          method: "ONLINE",
          status: "paid",
          transactionId: payId1,
          razorpayOrderId: co1.json.data.id,
          razorpayPaymentId: payId1,
          razorpaySignature: sig1,
        },
      },
    });
    assert.equal(ord1.status, 201, `Expected 201 order created, got ${JSON.stringify(ord1.json)}`);
    assert.equal(ord1.json.data.total, 438.6);
    assert.equal(ord1.json.data.meta.quoteId, q1.json.data.quoteId);

    const consumedQ1 = await CheckoutQuote.findOne({ quoteId: q1.json.data.quoteId }).lean();
    assert.equal(consumedQ1.status, "CONSUMED");

    // -----------------------------------------------------------------
    // TEST 2: Single garment price changes -> payment blocked (409 PRICE_CHANGED)
    // -----------------------------------------------------------------
    console.log("2) Testing single garment price change block...");
    resetRzpStats();
    const q2 = await apiReq(baseUrl, "/api/orders/checkout-quote", {
      method: "POST",
      token: tokenA,
      body: makeQuotePayload({ checkClientDrift: false }),
    });
    assert.equal(q2.status, 201);

    // Admin raises Shirt price from 100 -> 130
    await Pricing.updateOne({ _id: shirtPricing._id }, { $set: { price: 130 } });

    const co2 = await apiReq(baseUrl, "/api/payment/create-order", {
      method: "POST",
      token: tokenA,
      body: { quoteId: q2.json.data.quoteId },
    });
    assert.equal(co2.status, 409, `Expected 409 PRICE_CHANGED, got ${JSON.stringify(co2.json)}`);
    assert.equal(co2.json.code, "PRICE_CHANGED");
    assert.equal(co2.json.requiresReorder, true);
    assert.equal(co2.json.changedItems.length, 1);
    assert.equal(co2.json.changedItems[0].itemName, "Shirt");
    assert.equal(co2.json.changedItems[0].oldPrice, 100);
    assert.equal(co2.json.changedItems[0].newPrice, 130);
    assert.equal(rzpStats.createCalls, 0, "Razorpay order must NOT be created on price change");

    // Direct /orders/create without quote using stale prices must also return 409
    const directStaleOrd = await apiReq(baseUrl, "/api/orders/create", {
      method: "POST",
      token: tokenA,
      body: {
        address: baseAddress,
        pickup: basePickup,
        items: [
          {
            id: String(shirtPricing._id),
            name: "Shirt",
            service: "Dry Clean",
            category: "Men",
            qty: 2,
            price: 100,
          },
          {
            id: String(jeansPricing._id),
            name: "Jeans",
            service: "Wash & Iron",
            category: "Men",
            qty: 1,
            price: 200,
          },
        ],
        total: 438.6,
        payment: { method: "COD", status: "pending" },
      },
    });
    assert.equal(directStaleOrd.status, 409);
    assert.equal(directStaleOrd.json.code, "PRICE_CHANGED");

    // Reset Shirt price back to 100
    await Pricing.updateOne({ _id: shirtPricing._id }, { $set: { price: 100 } });
    shirtPricing.price = 100;

    // -----------------------------------------------------------------
    // TEST 3: Multiple garment prices change (including opposing +/- changes where total stays equal!)
    // -----------------------------------------------------------------
    console.log("3) Testing multiple garment price changes (equal total trap)...");
    resetRzpStats();
    const equalTotalItems = [
      {
        id: String(shirtPricing._id),
        name: "Shirt",
        service: "Dry Clean",
        category: "Men",
        qty: 1,
        price: 100,
      },
      {
        id: String(jeansPricing._id),
        name: "Jeans",
        service: "Wash & Iron",
        category: "Men",
        qty: 1,
        price: 200,
      },
    ];
    const q3 = await apiReq(baseUrl, "/api/orders/checkout-quote", {
      method: "POST",
      token: tokenB,
      body: {
        items: equalTotalItems,
        address: baseAddress,
        pickup: basePickup,
        checkClientDrift: false,
      },
    });
    assert.equal(q3.status, 201);

    // Opposing unit price changes: Shirt +40 (140), Jeans -40 (160) -> total unchanged (300)
    await Pricing.updateOne({ _id: shirtPricing._id }, { $set: { price: 140 } });
    await Pricing.updateOne({ _id: jeansPricing._id }, { $set: { price: 160 } });

    const co3 = await apiReq(baseUrl, "/api/payment/create-order", {
      method: "POST",
      token: tokenB,
      body: { quoteId: q3.json.data.quoteId },
    });
    assert.equal(co3.status, 409, "Opposing unit price shifts must STILL be blocked");
    assert.equal(co3.json.code, "PRICE_CHANGED");
    assert.equal(co3.json.changedItems.length, 2);
    assert.equal(co3.json.previousTotal, co3.json.latestTotal);
    assert.equal(rzpStats.createCalls, 0);

    await Pricing.updateOne({ _id: shirtPricing._id }, { $set: { price: 100 } });
    await Pricing.updateOne({ _id: jeansPricing._id }, { $set: { price: 200 } });

    // -----------------------------------------------------------------
    // TEST 4 & 5: Promotion changes from 50% -> 30%, and then Admin disables promotion
    // -----------------------------------------------------------------
    console.log("4 & 5) Testing promotion 50% -> 30% change and Admin disable...");
    resetRzpStats();
    const promo = await Promotion.create({
      name: "Flash 50% Off",
      discountType: "percentage",
      discountValue: 50,
      applicableTo: "all",
      isActive: true,
      priority: 10,
      startDate: new Date(Date.now() - 3600 * 1000),
      endDate: new Date(Date.now() + 3600 * 1000),
    });

    const q4 = await apiReq(baseUrl, "/api/orders/checkout-quote", {
      method: "POST",
      token: tokenA,
      body: {
        items: [
          {
            id: String(shirtPricing._id),
            name: "Shirt",
            service: "Dry Clean",
            category: "Men",
            qty: 2,
            price: 100,
          },
        ],
        address: baseAddress,
        pickup: basePickup,
        checkClientDrift: false,
      },
    });
    assert.equal(q4.status, 201);
    assert.equal(q4.json.data.pricingSummary.promotionalDiscount, 100);
    assert.equal(q4.json.data.items[0].finalPrice, 50);

    // Admin updates discount from 50% -> 30%
    await Promotion.updateOne({ _id: promo._id }, { $set: { discountValue: 30 } });

    const co4 = await apiReq(baseUrl, "/api/payment/create-order", {
      method: "POST",
      token: tokenA,
      body: { quoteId: q4.json.data.quoteId },
    });
    assert.equal(co4.status, 409);
    assert.equal(co4.json.code, "PRICE_CHANGED");
    assert.equal(co4.json.changedItems[0].oldPrice, 50);
    assert.equal(co4.json.changedItems[0].newPrice, 70);
    assert.ok(
      co4.json.changedCharges.some((c) => c.key === "promotionalDiscount"),
      "Expected promotionalDiscount charge change entry"
    );

    // Now create quote at 30%, then Admin disables promotion
    const q5 = await apiReq(baseUrl, "/api/orders/checkout-quote", {
      method: "POST",
      token: tokenA,
      body: {
        items: [
          {
            id: String(shirtPricing._id),
            name: "Shirt",
            service: "Dry Clean",
            category: "Men",
            qty: 2,
            price: 100,
          },
        ],
        address: baseAddress,
        pickup: basePickup,
        checkClientDrift: false,
      },
    });
    assert.equal(q5.status, 201);
    assert.equal(q5.json.data.pricingSummary.promotionalDiscount, 60);

    await Promotion.updateOne({ _id: promo._id }, { $set: { isActive: false } });
    const co5 = await apiReq(baseUrl, "/api/payment/create-order", {
      method: "POST",
      token: tokenA,
      body: { quoteId: q5.json.data.quoteId },
    });
    assert.equal(co5.status, 409);
    assert.equal(co5.json.code, "PRICE_CHANGED");
    assert.equal(co5.json.changedItems[0].oldPrice, 70);
    assert.equal(co5.json.changedItems[0].newPrice, 100);
    const promoDisableCharge = co5.json.changedCharges.find(
      (c) => c.key === "promotionalDiscount"
    );
    assert.ok(promoDisableCharge);
    assert.equal(promoDisableCharge.reason, "PROMOTION_DISABLED");

    // -----------------------------------------------------------------
    // TEST 6: Delivery & handling charge change -> payment blocked
    // -----------------------------------------------------------------
    console.log("6) Testing delivery & handling charge change...");
    resetRzpStats();
    const q6 = await apiReq(baseUrl, "/api/orders/checkout-quote", {
      method: "POST",
      token: tokenB,
      body: makeQuotePayload({ checkClientDrift: false }),
    });
    assert.equal(q6.status, 201);
    assert.equal(q6.json.data.pricingSummary.deliveryFee, 23.6);
    assert.equal(q6.json.data.pricingSummary.handlingFee, 15);

    // Admin updates deliveryRatePerKm 4.72 -> 10, handlingFee 15 -> 25
    await deliverySettingsColl.updateOne(
      { key: "default" },
      { $set: { deliveryRatePerKm: 10, handlingFee: 25 } }
    );

    const co6 = await apiReq(baseUrl, "/api/payment/create-order", {
      method: "POST",
      token: tokenB,
      body: { quoteId: q6.json.data.quoteId },
    });
    assert.equal(co6.status, 409);
    assert.equal(co6.json.code, "PRICE_CHANGED");
    const delCharge = co6.json.changedCharges.find((c) => c.key === "deliveryFee");
    const handCharge = co6.json.changedCharges.find((c) => c.key === "handlingFee");
    assert.ok(delCharge && delCharge.oldAmount === 23.6 && delCharge.newAmount === 50);
    assert.ok(handCharge && handCharge.oldAmount === 15 && handCharge.newAmount === 25);

    await deliverySettingsColl.updateOne(
      { key: "default" },
      { $set: { deliveryRatePerKm: 4.72, handlingFee: 15 } }
    );

    // -----------------------------------------------------------------
    // TEST 7: Coupon expires or becomes ineligible while user is on payment page
    // -----------------------------------------------------------------
    console.log("7) Testing coupon expiry and ineligibility after quote creation...");
    resetRzpStats();
    const coupon = await Coupon.create({
      code: "SAVE50PV",
      title: "Flat 50 Off",
      discountType: "flat",
      discountValue: 50,
      minOrderValue: 200,
      isActive: true,
      validFrom: new Date(Date.now() - 86400000),
      validUntil: new Date(Date.now() + 86400000),
    });

    const q7 = await apiReq(baseUrl, "/api/orders/checkout-quote", {
      method: "POST",
      token: tokenA,
      body: makeQuotePayload({ couponCode: "SAVE50PV", checkClientDrift: false }),
    });
    assert.equal(q7.status, 201);
    assert.equal(q7.json.data.pricingSummary.couponDiscount, 50);
    assert.equal(q7.json.data.pricingSummary.finalAmount, 388.6);

    // Admin expires coupon while user is on payment page
    await Coupon.updateOne(
      { _id: coupon._id },
      { $set: { validUntil: new Date(Date.now() - 60000) } }
    );

    const co7 = await apiReq(baseUrl, "/api/payment/create-order", {
      method: "POST",
      token: tokenA,
      body: { quoteId: q7.json.data.quoteId },
    });
    assert.equal(co7.status, 409);
    assert.equal(co7.json.code, "PRICE_CHANGED");
    assert.ok(co7.json.couponChange);
    assert.equal(co7.json.couponChange.code, "SAVE50PV");
    assert.equal(co7.json.couponChange.previousDiscount, 50);
    assert.equal(co7.json.couponChange.newDiscount, 0);
    assert.equal(co7.json.latestTotal, 438.6);

    // Verify customer activation of non-stackable promotion also invalidates coupon
    await Coupon.updateOne(
      { _id: coupon._id },
      { $set: { validUntil: new Date(Date.now() + 86400000) } }
    );
    const q7b = await apiReq(baseUrl, "/api/orders/checkout-quote", {
      method: "POST",
      token: tokenA,
      body: makeQuotePayload({ couponCode: "SAVE50PV", checkClientDrift: false }),
    });
    assert.equal(q7b.status, 201);
    await Promotion.updateOne(
      { _id: promo._id },
      { $set: { isActive: true, discountValue: 20 } }
    );
    const co7b = await apiReq(baseUrl, "/api/payment/create-order", {
      method: "POST",
      token: tokenA,
      body: { quoteId: q7b.json.data.quoteId },
    });
    assert.equal(co7b.status, 409);
    assert.equal(co7b.json.code, "PRICE_CHANGED");
    assert.ok(co7b.json.couponChange);
    assert.equal(co7b.json.couponChange.newDiscount, 0);
    await Promotion.updateOne({ _id: promo._id }, { $set: { isActive: false } });

    // -----------------------------------------------------------------
    // TEST 8 & 9: Refresh payment page re-validates quote; old/expired/foreign quotes rejected
    // -----------------------------------------------------------------
    console.log("8 & 9) Testing payment page refresh validation, expired quotes, consumed quotes, ownership...");
    const q8 = await apiReq(baseUrl, "/api/orders/checkout-quote", {
      method: "POST",
      token: tokenB,
      body: makeQuotePayload({ checkClientDrift: false }),
    });
    assert.equal(q8.status, 201);

    // Refresh while unchanged -> 200
    const refreshOk = await apiReq(
      baseUrl,
      `/api/orders/checkout-quote/${q8.json.data.quoteId}`,
      { method: "GET", token: tokenB }
    );
    assert.equal(refreshOk.status, 200);

    // Wrong user cannot inspect Customer B's quote
    const refreshForbidden = await apiReq(
      baseUrl,
      `/api/orders/checkout-quote/${q8.json.data.quoteId}`,
      { method: "GET", token: tokenA }
    );
    assert.equal(refreshForbidden.status, 403);

    // Admin changes price, Customer B refreshes page -> 409 PRICE_CHANGED
    await Pricing.updateOne({ _id: shirtPricing._id }, { $set: { price: 115 } });
    const refreshDrifted = await apiReq(
      baseUrl,
      `/api/orders/checkout-quote/${q8.json.data.quoteId}`,
      { method: "GET", token: tokenB }
    );
    assert.equal(refreshDrifted.status, 409);
    assert.equal(refreshDrifted.json.code, "PRICE_CHANGED");
    assert.equal(refreshDrifted.json.changedItems[0].newPrice, 115);

    await Pricing.updateOne({ _id: shirtPricing._id }, { $set: { price: 100 } });

    // Old / expired checkout URL rejected
    const q9 = await apiReq(baseUrl, "/api/orders/checkout-quote", {
      method: "POST",
      token: tokenB,
      body: makeQuotePayload({ checkClientDrift: false }),
    });
    await CheckoutQuote.updateOne(
      { quoteId: q9.json.data.quoteId },
      { $set: { expiresAt: new Date(Date.now() - 5000) } }
    );
    const expiredRefresh = await apiReq(
      baseUrl,
      `/api/orders/checkout-quote/${q9.json.data.quoteId}`,
      { method: "GET", token: tokenB }
    );
    assert.equal(expiredRefresh.status, 409);
    assert.equal(expiredRefresh.json.code, "QUOTE_EXPIRED");

    // Reusing consumed quote from Test 1 rejected
    const consumedRetry = await apiReq(baseUrl, "/api/payment/create-order", {
      method: "POST",
      token: tokenA,
      body: { quoteId: q1.json.data.quoteId },
    });
    assert.equal(consumedRetry.status, 409);
    assert.equal(consumedRetry.json.code, "QUOTE_ALREADY_CONSUMED");

    // -----------------------------------------------------------------
    // TEST 10: Concurrent Pay Now clicks -> Single gateway order deduplication
    // -----------------------------------------------------------------
    console.log("10) Testing concurrent Pay Now click deduplication...");
    resetRzpStats();
    const customerC = await User.create({
      name: "Kabir Singh",
      email: "kabir.pv@zusko.test",
      phone: "9876540003",
      referralCode: "REFPV003",
      role: "user",
    });
    const tokenC = jwt.sign({ id: customerC._id, role: "user" }, jwtSecret, {
      expiresIn: "1h",
    });

    const q10 = await apiReq(baseUrl, "/api/orders/checkout-quote", {
      method: "POST",
      token: tokenC,
      body: makeQuotePayload({ checkClientDrift: false }),
    });
    assert.equal(q10.status, 201);

    const burstResponses = await Promise.all([
      apiReq(baseUrl, "/api/payment/create-order", {
        method: "POST",
        token: tokenC,
        body: { quoteId: q10.json.data.quoteId },
      }),
      apiReq(baseUrl, "/api/payment/create-order", {
        method: "POST",
        token: tokenC,
        body: { quoteId: q10.json.data.quoteId },
      }),
      apiReq(baseUrl, "/api/payment/create-order", {
        method: "POST",
        token: tokenC,
        body: { quoteId: q10.json.data.quoteId },
      }),
      apiReq(baseUrl, "/api/payment/create-order", {
        method: "POST",
        token: tokenC,
        body: { quoteId: q10.json.data.quoteId },
      }),
    ]);

    for (const r of burstResponses) {
      assert.equal(r.status, 200, `Unexpected concurrent create-order status: ${JSON.stringify(r.json)}`);
    }
    const distinctRzpIds = new Set(burstResponses.map((r) => r.json.data.id));
    assert.equal(distinctRzpIds.size, 1, "All concurrent requests must receive the exact same Razorpay order ID");
    assert.equal(rzpStats.createCalls, 1, "Gateway orders.create must only be invoked once");

    // -----------------------------------------------------------------
    // TEST 11: Price changes AFTER payment initiation -> auto-refund & reconciliation (verify + webhook + manual fallback)
    // -----------------------------------------------------------------
    console.log("11) Testing post-initiation price change reconciliation (verify, webhook, failure fallback)...");
    // 11A: /payment/verify triggers auto-refund & blocks mispriced Order creation
    resetRzpStats();
    const q11a = await apiReq(baseUrl, "/api/orders/checkout-quote", {
      method: "POST",
      token: tokenC,
      body: makeQuotePayload({ checkClientDrift: false }),
    });
    const co11a = await apiReq(baseUrl, "/api/payment/create-order", {
      method: "POST",
      token: tokenC,
      body: { quoteId: q11a.json.data.quoteId },
    });
    assert.equal(co11a.status, 200);

    // Admin changes Shirt price AFTER Razorpay order creation while customer pays
    await Pricing.updateOne({ _id: shirtPricing._id }, { $set: { price: 150 } });

    const payId11a = "pay_drift_verify_11a";
    rzpStats.paymentsById.set(payId11a, { id: payId11a, status: "captured", amount: 43860 });
    const sig11a = signRazorpayPayment(co11a.json.data.id, payId11a);

    const ver11a = await apiReq(baseUrl, "/api/payment/verify", {
      method: "POST",
      token: tokenC,
      body: {
        quoteId: q11a.json.data.quoteId,
        razorpay_order_id: co11a.json.data.id,
        razorpay_payment_id: payId11a,
        razorpay_signature: sig11a,
      },
    });
    assert.equal(ver11a.status, 409, `Expected 409 PRICE_CHANGED_AFTER_PAYMENT, got ${JSON.stringify(ver11a.json)}`);
    assert.equal(ver11a.json.code, "PRICE_CHANGED_AFTER_PAYMENT");
    assert.equal(ver11a.json.refundInitiated, true);
    assert.equal(ver11a.json.reconciliationStatus, "REFUNDED");
    assert.ok(ver11a.json.refundId);
    assert.equal(rzpStats.refundCalls, 1);

    // Retrying /payment/verify OR trying /orders/create must NOT double-refund or create an Order
    const ver11aDup = await apiReq(baseUrl, "/api/payment/verify", {
      method: "POST",
      token: tokenC,
      body: {
        quoteId: q11a.json.data.quoteId,
        razorpay_order_id: co11a.json.data.id,
        razorpay_payment_id: payId11a,
        razorpay_signature: sig11a,
      },
    });
    assert.equal(ver11aDup.status, 409);
    assert.equal(ver11aDup.json.code, "PRICE_CHANGED_AFTER_PAYMENT");
    assert.equal(rzpStats.refundCalls, 1, "Must NEVER refund the same quote/payment twice");

    const ord11aAttempt = await apiReq(baseUrl, "/api/orders/create", {
      method: "POST",
      token: tokenC,
      body: {
        quoteId: q11a.json.data.quoteId,
        address: baseAddress,
        pickup: basePickup,
        items: makeQuotePayload().items,
        payment: {
          method: "ONLINE",
          status: "paid",
          transactionId: payId11a,
          razorpayOrderId: co11a.json.data.id,
          razorpayPaymentId: payId11a,
          razorpaySignature: sig11a,
        },
      },
    });
    assert.equal(ord11aAttempt.status, 409);
    assert.equal(ord11aAttempt.json.code, "PRICE_CHANGED_AFTER_PAYMENT");
    assert.equal(rzpStats.refundCalls, 1);

    const leakedOrder11a = await Order.findOne({ "meta.quoteId": q11a.json.data.quoteId });
    assert.equal(leakedOrder11a, null, "No confirmed Order may exist for price-mismatched quote");

    const auditLog11a = await PriceValidationLog.findOne({
      quoteId: q11a.json.data.quoteId,
      action: "POST_PAYMENT_REFUNDED",
    }).lean();
    assert.ok(auditLog11a, "Expected POST_PAYMENT_REFUNDED audit log entry");

    // 11B: Razorpay webhook reconciles drifted quote even if browser closed before /verify
    await Pricing.updateOne({ _id: shirtPricing._id }, { $set: { price: 100 } });
    resetRzpStats();
    const q11b = await apiReq(baseUrl, "/api/orders/checkout-quote", {
      method: "POST",
      token: tokenC,
      body: makeQuotePayload({ checkClientDrift: false }),
    });
    const co11b = await apiReq(baseUrl, "/api/payment/create-order", {
      method: "POST",
      token: tokenC,
      body: { quoteId: q11b.json.data.quoteId },
    });
    assert.equal(co11b.status, 200);

    // Admin updates price before async webhook arrives
    await Pricing.updateOne({ _id: shirtPricing._id }, { $set: { price: 145 } });
    const payId11b = "pay_drift_webhook_11b";
    const webhookBody = {
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: payId11b,
            order_id: co11b.json.data.id,
            amount: 43860,
            status: "captured",
            notes: { quote_id: q11b.json.data.quoteId },
          },
        },
      },
    };
    const signedWebhook = signWebhookPayload(webhookBody);
    const whRes = await apiReq(baseUrl, "/api/payment/webhook", {
      method: "POST",
      body: signedWebhook.raw,
      headers: { "x-razorpay-signature": signedWebhook.signature },
    });
    assert.equal(whRes.status, 200);
    assert.equal(rzpStats.refundCalls, 1, "Webhook must trigger auto-refund on post-initiation drift");

    const updatedQ11b = await CheckoutQuote.findOne({ quoteId: q11b.json.data.quoteId }).lean();
    assert.equal(updatedQ11b.status, "PAYMENT_CAPTURED_PRICE_MISMATCH");
    assert.equal(updatedQ11b.reconciliation.status, "REFUNDED");

    // 11C: When Razorpay refund call throws, record MANUAL_REVIEW safely without confirming Order
    await Pricing.updateOne({ _id: shirtPricing._id }, { $set: { price: 100 } });
    resetRzpStats();
    const q11c = await apiReq(baseUrl, "/api/orders/checkout-quote", {
      method: "POST",
      token: tokenC,
      body: makeQuotePayload({ checkClientDrift: false }),
    });
    const co11c = await apiReq(baseUrl, "/api/payment/create-order", {
      method: "POST",
      token: tokenC,
      body: { quoteId: q11c.json.data.quoteId },
    });
    await Pricing.updateOne({ _id: shirtPricing._id }, { $set: { price: 175 } });
    rzpStats.shouldFailRefund = true;

    const payId11c = "pay_drift_manual_11c";
    rzpStats.paymentsById.set(payId11c, { id: payId11c, status: "captured", amount: 43860 });
    const sig11c = signRazorpayPayment(co11c.json.data.id, payId11c);

    const ver11c = await apiReq(baseUrl, "/api/payment/verify", {
      method: "POST",
      token: tokenC,
      body: {
        quoteId: q11c.json.data.quoteId,
        razorpay_order_id: co11c.json.data.id,
        razorpay_payment_id: payId11c,
        razorpay_signature: sig11c,
      },
    });
    assert.equal(ver11c.status, 409);
    assert.equal(ver11c.json.code, "PRICE_CHANGED_AFTER_PAYMENT");
    assert.equal(ver11c.json.refundInitiated, false);
    assert.equal(ver11c.json.reconciliationStatus, "MANUAL_REVIEW");

    const manualAudit = await PriceValidationLog.findOne({
      quoteId: q11c.json.data.quoteId,
      action: "POST_PAYMENT_MANUAL_RECONCILIATION",
    }).lean();
    assert.ok(manualAudit);

    // -----------------------------------------------------------------
    // TEST 12: Direct tampered amount bypass blocked & COD with locked quote works
    // -----------------------------------------------------------------
    console.log("12) Testing tampered payment amount block & COD happy path...");
    await Pricing.updateOne({ _id: shirtPricing._id }, { $set: { price: 100 } });
    resetRzpStats();

    const blindAmountAttempt = await apiReq(baseUrl, "/api/payment/create-order", {
      method: "POST",
      token: tokenB,
      body: { amount: 1 },
    });
    assert.equal(blindAmountAttempt.status, 400);
    assert.equal(blindAmountAttempt.json.code, "QUOTE_OR_ORDER_REQUIRED");
    assert.equal(rzpStats.createCalls, 0);

    const q12 = await apiReq(baseUrl, "/api/orders/checkout-quote", {
      method: "POST",
      token: tokenB,
      body: makeQuotePayload({ expectedTotal: 438.6 }),
    });
    assert.equal(q12.status, 201);

    const codOrd = await apiReq(baseUrl, "/api/orders/create", {
      method: "POST",
      token: tokenB,
      body: {
        quoteId: q12.json.data.quoteId,
        address: baseAddress,
        pickup: basePickup,
        items: makeQuotePayload().items,
        payment: { method: "COD", status: "pending" },
      },
    });
    assert.equal(codOrd.status, 201, `Expected COD 201, got ${JSON.stringify(codOrd.json)}`);
    assert.equal(codOrd.json.data.total, 438.6);
    assert.equal(codOrd.json.data.payment.method, "COD");

    // Clean any test log noise created by rate limiter/logger
    console.log("\nALL 12 CART PRICE VALIDATION SCENARIOS PASSED!");
  } finally {
    setTestRazorpayClient(null);
    setTestDeliveryCalculator(null);
    setTestOrderEmailTransport(null);

    try {
      if (mongoose.connection.readyState === 1) {
        console.log(`[Test] Dropping isolated test database ${TEST_DB_NAME}...`);
        await mongoose.connection.dropDatabase();
      }
    } catch (dropErr) {
      console.warn("[Test] Cleanup dropDatabase warning:", dropErr.message);
    }

    await mongoose.disconnect().catch(() => {});
    await new Promise((resolve) => httpServer.close(resolve));
  }
}

runTests().catch((err) => {
  console.error("TEST SUITE FAILED:", err);
  process.exit(1);
});
