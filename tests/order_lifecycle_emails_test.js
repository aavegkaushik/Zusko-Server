import assert from "node:assert/strict";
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

const { app } = await import("../server.js");
const { default: User } = await import("../models/user.model.js");
const { default: Order } = await import("../models/order.model.js");
const { default: Rider } = await import("../models/Rider.js");
const { default: RiderOrderTask } = await import("../models/RiderOrderTask.js");
const { default: OrderEmailNotification } = await import(
  "../models/OrderEmailNotification.js"
);
const { setTestOrderEmailTransport } = await import("../utils/sendEmail.js");
const { setTestInvoiceGenerator } = await import("../utils/orderInvoicePdf.js");
const { buildAdminCancelledOrderEmail } = await import("../utils/orderEmails.js");
const {
  ORDER_EMAIL_EVENTS,
  processOrderLifecycleEmailOnce,
  processOrderLifecycleEmailWithRetry,
  dispatchOrderLifecycleEmailAsync,
  waitForPendingOrderEmailTasks,
} = await import("../services/orderEmailNotificationService.js");
const { transitionTaskComplete } = await import(
  "../services/riderOrderLifecycleService.js"
);

const TEST_DB_NAME = `zusko_em_t_${Date.now().toString(36)}`;

async function apiReq(baseUrl, path, { method = "GET", token = null, body = null } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== null && body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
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

function makeOrderPayload({
  orderId,
  customer,
  customerEmail,
  status = "pending",
  paymentStatus = "paid",
  paymentMethod = "UPI",
  refundStatus = "none",
  notes = "INTERNAL: VIP priority route, handle quietly",
  total = 499,
}) {
  return {
    orderId,
    vendorId: new mongoose.Types.ObjectId(),
    customerId: customer._id,
    customerName: customer.name,
    customerPhone: customer.phone,
    customerEmail,
    address: {
      line1: "221B Baker Street",
      city: "Lucknow",
      state: "Uttar Pradesh",
      pincode: "226010",
    },
    items: [
      {
        name: "Executive Cotton Shirt",
        service: "Dry Clean",
        qty: 2,
        price: 150,
        finalPrice: 125,
        lineTotal: 250,
      },
      {
        name: "Denim Jeans",
        service: "Wash & Steam Iron",
        qty: 1,
        price: 249,
        finalPrice: 249,
        lineTotal: 249,
      },
    ],
    total,
    finalAmount: total,
    subtotal: total,
    notes,
    payment: {
      method: paymentMethod,
      status: paymentStatus,
      amount: total,
      transactionId: paymentStatus === "paid" ? `pay_${orderId}` : "",
    },
    refund: {
      status: refundStatus,
      amount: refundStatus === "none" ? 0 : total,
    },
    status,
  };
}

async function runTests() {
  const mongoUri = (process.env.MONGO_URI || "").trim();
  assert.ok(mongoUri, "MONGO_URI is required to run lifecycle email tests");

  console.log(`[Test] Connecting to isolated test DB: ${TEST_DB_NAME}`);
  await mongoose.connect(mongoUri, { dbName: TEST_DB_NAME });

  const httpServer = http.createServer(app);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = httpServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const sentEmails = [];
  let transportImpl = async (mail) => {
    sentEmails.push(mail);
    return {
      messageId: `<msg-${sentEmails.length}@zusko.test>`,
      provider: "test_transport",
      response: "250 OK",
    };
  };
  setTestOrderEmailTransport(async (mail) => transportImpl(mail));

  try {
    await Promise.all([
      User.syncIndexes(),
      Order.syncIndexes(),
      OrderEmailNotification.syncIndexes(),
    ]);

    const customer = await User.create({
      name: "Aarav Sharma",
      email: "aarav.customer@zusko.test",
      phone: "9876543210",
      referralCode: "REFCUST01",
      role: "user",
    });

    const adminUser = await User.create({
      name: "Ops Admin",
      email: "ops.admin@zusko.test",
      phone: "9876500000",
      referralCode: "REFADM01",
      role: "admin",
    });

    const jwtSecret = process.env.JWT_SECRET;
    const customerToken = jwt.sign({ id: customer._id, role: "user" }, jwtSecret, {
      expiresIn: "1h",
    });
    const adminToken = jwt.sign({ id: adminUser._id, role: "admin" }, jwtSecret, {
      expiresIn: "1h",
    });

    // ---------------------------------------------------------
    // 1. Delivered Order -> One Email with Invoice PDF Attached
    // 2. Duplicate Completion API Calls -> No Duplicate Email / Invoice
    // 9. Ignore untrusted frontend totals/payment status
    // ---------------------------------------------------------
    console.log("1) Testing ORDER_DELIVERED email + PDF attachment + idempotency...");
    const deliveredOrder = await Order.create(
      makeOrderPayload({
        orderId: "ZSK_TEST_DEL_001",
        customer,
        customerEmail: customer.email,
        status: "out-for-delivery",
        paymentStatus: "paid",
        total: 649,
      })
    );

    const completeRes1 = await apiReq(baseUrl, `/api/orders/${deliveredOrder._id}/status`, {
      method: "PATCH",
      token: adminToken,
      body: {
        status: "completed",
        total: 1, // Should be ignored; authoritative DB total ₹649 must be used
      },
    });
    assert.equal(completeRes1.status, 200);
    await waitForPendingOrderEmailTasks();

    // Repeat API call + concurrent service dispatch -> must remain 1 email
    const completeRes2 = await apiReq(baseUrl, `/api/orders/${deliveredOrder._id}/status`, {
      method: "PATCH",
      token: adminToken,
      body: { status: "completed" },
    });
    assert.equal(completeRes2.status, 200);
    await Promise.all([
      processOrderLifecycleEmailOnce({
        eventType: ORDER_EMAIL_EVENTS.ORDER_DELIVERED,
        orderMongoId: deliveredOrder._id,
        actor: "admin",
      }),
      processOrderLifecycleEmailOnce({
        eventType: ORDER_EMAIL_EVENTS.ORDER_DELIVERED,
        orderMongoId: deliveredOrder._id,
        actor: "rider",
      }),
    ]);
    await waitForPendingOrderEmailTasks();

    const delEmails = sentEmails.filter((m) => m.subject.includes("Delivered"));
    assert.equal(delEmails.length, 1, "Must send exactly 1 delivery email");
    assert.equal(
      delEmails[0].subject,
      "Your ZUSKO Order Has Been Successfully Delivered! 🧺"
    );
    assert.equal(delEmails[0].to, "aarav.customer@zusko.test");
    assert.ok(delEmails[0].html.includes("#FFD700") && delEmails[0].html.includes("#0A0A0A"));
    assert.ok(delEmails[0].html.includes("649") && !delEmails[0].html.includes(">₹1<"));
    assert.ok(delEmails[0].text.includes("Team ZUSKO"));
    assert.equal(delEmails[0].attachments.length, 1);
    assert.equal(delEmails[0].attachments[0].contentType, "application/pdf");
    assert.equal(
      delEmails[0].attachments[0].content.subarray(0, 5).toString("ascii"),
      "%PDF-"
    );

    const updatedDeliveredOrder = await Order.findById(deliveredOrder._id).lean();
    assert.ok(updatedDeliveredOrder.invoiceFinalizedAt, "invoiceFinalizedAt must be saved");
    const firstInvoiceNum = updatedDeliveredOrder.invoiceNumber;
    assert.ok(firstInvoiceNum);

    const delAudit = await OrderEmailNotification.findOne({
      eventKey: "ORDER_DELIVERED_ZSK_TEST_DEL_001",
    }).lean();
    assert.equal(delAudit.status, "sent");
    assert.equal(delAudit.invoiceAttached, true);
    assert.ok(delAudit.providerMessageId);

    // ---------------------------------------------------------
    // 10. Rider Delivery Task Completion -> ORDER_DELIVERED Email
    // ---------------------------------------------------------
    console.log("2) Testing Rider delivery completion lifecycle email trigger...");
    const rider = await Rider.create({
      riderId: "RDR-EMAIL-01",
      name: "Rohan Rider",
      email: "rohan.rider@zusko.test",
      phone: "9988776655",
      passwordHash: "hash",
      accountStatus: "ACTIVE",
      isActive: true,
    });
    const riderOrder = await Order.create(
      makeOrderPayload({
        orderId: "ZSK_TEST_RDR_002",
        customer,
        customerEmail: "temp@zusko.test",
        status: "out-for-delivery",
        paymentStatus: "paid",
        total: 399,
      })
    );
    // Simulate legacy order missing customerEmail directly in DB -> service must resolve from User DB record
    await Order.collection.updateOne({ _id: riderOrder._id }, { $unset: { customerEmail: "" } });
    const deliveryTask = await RiderOrderTask.create({
      taskId: "TASK-EMAIL-DEL-01",
      orderId: riderOrder._id,
      orderNumber: riderOrder.orderId,
      riderId: rider._id,
      operationType: "DELIVERY",
      scheduledDate: "2026-12-12",
      slotId: "SLOT_15_18",
      slotLabel: "3 PM - 6 PM",
      taskStatus: "ARRIVED",
      customerSnapshot: {
        name: customer.name,
        phone: customer.phone,
        address: "221B Baker Street",
      },
    });
    await transitionTaskComplete({
      rider,
      taskIdentifier: deliveryTask._id,
      confirmationDetails: { notes: "Delivered cleanly" },
    });
    await waitForPendingOrderEmailTasks();

    const riderDelEmails = sentEmails.filter((m) =>
      m.html.includes("ZSK_TEST_RDR_002")
    );
    assert.equal(riderDelEmails.length, 1, "Rider completion must dispatch ORDER_DELIVERED email");
    assert.equal(riderDelEmails[0].to, "aarav.customer@zusko.test");
    assert.equal(riderDelEmails[0].attachments.length, 1);

    // ---------------------------------------------------------
    // 3. Customer Cancels WITHOUT Reason -> Allowed + Asks Feedback + Feedback Link Works
    // ---------------------------------------------------------
    console.log("3) Testing Customer cancellation (no reason required) + feedback endpoint...");
    const custCancelCodOrder = await Order.create(
      makeOrderPayload({
        orderId: "ZSK_TEST_CCAN_003",
        customer,
        customerEmail: customer.email,
        status: "pending",
        paymentStatus: "cod",
        paymentMethod: "COD",
        refundStatus: "none",
        total: 299,
      })
    );

    const custCancelRes1 = await apiReq(baseUrl, `/api/orders/${custCancelCodOrder._id}/cancel`, {
      method: "PATCH",
      token: customerToken,
      body: {}, // No reason -> must succeed!
    });
    assert.equal(custCancelRes1.status, 200);
    await waitForPendingOrderEmailTasks();

    // Duplicate cancel API call -> rejected 400 and no duplicate email
    const custCancelResDup = await apiReq(baseUrl, `/api/orders/${custCancelCodOrder._id}/cancel`, {
      method: "PATCH",
      token: customerToken,
      body: { reason: "Repeated call" },
    });
    assert.equal(custCancelResDup.status, 400);

    const custCancelEmails = sentEmails.filter((m) =>
      m.html.includes("ZSK_TEST_CCAN_003")
    );
    assert.equal(custCancelEmails.length, 1, "Must send exactly 1 customer cancellation email");
    assert.equal(custCancelEmails[0].subject, "Your ZUSKO Order Has Been Cancelled");
    assert.ok(custCancelEmails[0].html.includes("Pricing concerns?"));
    assert.ok(custCancelEmails[0].html.includes("Change in plans?"));
    assert.ok(custCancelEmails[0].html.includes("Incorrect order details?"));
    assert.ok(custCancelEmails[0].html.includes("Pickup or delivery timing?"));
    assert.ok(!custCancelEmails[0].html.includes("Refund Initiated")); // Never falsely promise refund on COD!

    // Extract HMAC feedback URL from email HTML and test public feedback route WITHOUT Bearer JWT
    const urlMatch = custCancelEmails[0].text.match(/https?:\/\/[^\s]+\?token=([a-f0-9]+)/i);
    assert.ok(urlMatch, "Email must contain signed HMAC feedback link");
    const feedbackToken = urlMatch[1];

    const badFb = await apiReq(
      baseUrl,
      `/api/orders/${custCancelCodOrder._id}/cancellation-feedback?token=badtoken`
    );
    assert.equal(badFb.status, 401);

    const getFb = await apiReq(
      baseUrl,
      `/api/orders/${custCancelCodOrder._id}/cancellation-feedback?token=${feedbackToken}`
    );
    assert.equal(getFb.status, 200);
    assert.equal(getFb.json.data.orderId, "ZSK_TEST_CCAN_003");

    const postFb = await apiReq(
      baseUrl,
      `/api/orders/${custCancelCodOrder._id}/cancellation-feedback`,
      {
        method: "POST",
        body: { reason: "Pickup or delivery timing", token: feedbackToken },
      }
    );
    assert.equal(postFb.status, 200);
    const fbOrderAfter = await Order.findById(custCancelCodOrder._id).lean();
    assert.equal(fbOrderAfter.customerCancellationReason, "Pickup or delivery timing");

    // ---------------------------------------------------------
    // 4. Admin Cancellation -> Requires Reason + Separate Apology Email + Never Leaks notes
    // ---------------------------------------------------------
    console.log("4) Testing Admin cancellation validation, apology email & notes privacy...");
    const adminCancelOrder = await Order.create(
      makeOrderPayload({
        orderId: "ZSK_TEST_ACAN_004",
        customer,
        customerEmail: customer.email,
        status: "accepted",
        paymentStatus: "cod",
        paymentMethod: "COD",
        notes: "SECRET INTERNAL ADMIN NOTE: Staff shortage at Gomti Nagar hub",
        total: 550,
      })
    );

    const missingReasonRes = await apiReq(
      baseUrl,
      `/api/orders/${adminCancelOrder._id}/admin-cancel`,
      {
        method: "PATCH",
        token: adminToken,
        body: {},
      }
    );
    assert.equal(missingReasonRes.status, 400);
    assert.equal(missingReasonRes.json.code, "ADMIN_CANCELLATION_REASON_REQUIRED");

    const validAdminCancelRes = await apiReq(
      baseUrl,
      `/api/orders/${adminCancelOrder._id}/admin-cancel`,
      {
        method: "PATCH",
        token: adminToken,
        body: { adminCancellationReason: "Store machinery under emergency maintenance" },
      }
    );
    assert.equal(validAdminCancelRes.status, 200);
    await waitForPendingOrderEmailTasks();

    const adminEmails = sentEmails.filter((m) => m.html.includes("ZSK_TEST_ACAN_004"));
    assert.equal(adminEmails.length, 1);
    assert.equal(
      adminEmails[0].subject,
      "We Apologize! Your ZUSKO Order Has Been Cancelled"
    );
    assert.ok(adminEmails[0].html.includes("Store machinery under emergency maintenance"));
    assert.ok(!adminEmails[0].html.includes("SECRET INTERNAL ADMIN NOTE"));
    assert.ok(!adminEmails[0].text.includes("SECRET INTERNAL ADMIN NOTE"));

    // Legacy record with missing admin reason falls back neutrally without exposing notes
    const legacyEmail = buildAdminCancelledOrderEmail({
      orderId: "ZSK_LEGACY",
      customerName: "Legacy User",
      total: 200,
      notes: "CONFIDENTIAL OPS NOTE",
    });
    assert.ok(legacyEmail.html.includes("unforeseen operational"));
    assert.ok(!legacyEmail.html.includes("CONFIDENTIAL OPS NOTE"));

    // ---------------------------------------------------------
    // 5. Missing Customer Email -> Logged Without Breaking Order Processing
    // ---------------------------------------------------------
    console.log("5) Testing unavailable customer email handling...");
    const noEmailUser = await User.create({
      name: "No Email User",
      email: "temp-noemail@zusko.test",
      phone: "9111111111",
      referralCode: "REFNOEM01",
      role: "user",
    });
    await User.collection.updateOne({ _id: noEmailUser._id }, { $unset: { email: "" } });
    const noEmailOrder = await Order.create(
      makeOrderPayload({
        orderId: "ZSK_TEST_NOEMAIL_005",
        customer: noEmailUser,
        customerEmail: "temp-unset@zusko.test",
        status: "pending",
        paymentStatus: "cod",
        paymentMethod: "COD",
      })
    );
    await Order.collection.updateOne({ _id: noEmailOrder._id }, { $unset: { customerEmail: "" } });
    const noEmailCancelRes = await apiReq(baseUrl, `/api/orders/${noEmailOrder._id}/cancel`, {
      method: "PATCH",
      token: adminToken,
      body: { reason: "Area restricted" },
    });
    assert.equal(noEmailCancelRes.status, 200, "Order cancellation must succeed even if email missing");
    await waitForPendingOrderEmailTasks();
    const noEmailAudit = await OrderEmailNotification.findOne({
      eventKey: "ADMIN_CANCELLED_ZSK_TEST_NOEMAIL_005",
    }).lean();
    assert.equal(noEmailAudit.status, "failed");
    assert.match(noEmailAudit.lastError, /unavailable/i);

    // ---------------------------------------------------------
    // 6. Temporary Email Provider Failure -> Retry Recovers cleanly
    // ---------------------------------------------------------
    console.log("6) Testing email provider transient failure & retry recovery...");
    const retryOrder = await Order.create(
      makeOrderPayload({
        orderId: "ZSK_TEST_RETRY_006",
        customer,
        customerEmail: customer.email,
        status: "pending",
        paymentStatus: "cod",
        paymentMethod: "COD",
      })
    );
    await Order.updateOne(
      { _id: retryOrder._id },
      { $set: { status: "cancelled", customerCancellationReason: "Change in plans" } }
    );

    let failCount = 0;
    const baseTransport = transportImpl;
    transportImpl = async (mail) => {
      failCount += 1;
      if (failCount <= 2) {
        throw new Error("Transient 421 SMTP timeout");
      }
      return baseTransport(mail);
    };

    const retryRes = await processOrderLifecycleEmailWithRetry({
      eventType: ORDER_EMAIL_EVENTS.CUSTOMER_CANCELLED,
      orderMongoId: retryOrder._id,
      actor: "customer",
      retryDelaysMs: [10, 15, 20],
    });
    transportImpl = baseTransport;

    assert.equal(retryRes.success, true);
    const retryAudit = await OrderEmailNotification.findOne({
      eventKey: "CUSTOMER_CANCELLED_ZSK_TEST_RETRY_006",
    }).lean();
    assert.equal(retryAudit.status, "sent");
    assert.equal(retryAudit.attempts, 3);
    assert.equal(
      sentEmails.filter((m) => m.html.includes("ZSK_TEST_RETRY_006")).length,
      1
    );

    // ---------------------------------------------------------
    // 7. Invoice Generation Failure -> Aborts Delivery Email, Retries & Attaches PDF
    // ---------------------------------------------------------
    console.log("7) Testing invoice generation failure guard & retry...");
    const invFailOrder = await Order.create(
      makeOrderPayload({
        orderId: "ZSK_TEST_INVFAIL_007",
        customer,
        customerEmail: customer.email,
        status: "completed",
        paymentStatus: "paid",
        total: 880,
      })
    );

    let pdfFailOnce = true;
    setTestInvoiceGenerator(async () => {
      if (pdfFailOnce) {
        pdfFailOnce = false;
        throw new Error("Simulated PDF buffer corruption");
      }
      return null; // Fall back to real PDFKit generator on attempt 2!
    });

    const emailsBeforeInvFail = sentEmails.length;
    const attempt1 = await processOrderLifecycleEmailOnce({
      eventType: ORDER_EMAIL_EVENTS.ORDER_DELIVERED,
      orderMongoId: invFailOrder._id,
      actor: "admin",
    });
    assert.equal(attempt1.success, false);
    assert.equal(attempt1.retryable, true);
    assert.equal(attempt1.reason, "invoice_generation_failed");
    assert.equal(
      sentEmails.length,
      emailsBeforeInvFail,
      "MUST NOT send delivery email when invoice PDF fails!"
    );

    const invFailAudit = await OrderEmailNotification.findOne({
      eventKey: "ORDER_DELIVERED_ZSK_TEST_INVFAIL_007",
    }).lean();
    assert.equal(invFailAudit.status, "failed");
    assert.equal(invFailAudit.invoiceAttached, false);

    // Retry attempt 2 -> PDF succeeds -> email sent with real PDF
    setTestInvoiceGenerator(null);
    const attempt2 = await processOrderLifecycleEmailOnce({
      eventType: ORDER_EMAIL_EVENTS.ORDER_DELIVERED,
      orderMongoId: invFailOrder._id,
      actor: "admin",
    });
    assert.equal(attempt2.success, true);
    const invRecoveredEmail = sentEmails.find((m) =>
      m.html.includes("ZSK_TEST_INVFAIL_007")
    );
    assert.ok(invRecoveredEmail);
    assert.equal(invRecoveredEmail.attachments.length, 1);
    assert.equal(
      invRecoveredEmail.attachments[0].content.subarray(0, 5).toString("ascii"),
      "%PDF-"
    );

    // Confirm admin audit log endpoint works too
    const logsRes = await apiReq(
      baseUrl,
      `/api/orders/${invFailOrder._id}/email-notifications`,
      { token: adminToken }
    );
    assert.equal(logsRes.status, 200);
    assert.equal(logsRes.json.data.notifications[0].status, "sent");

    console.log("PASS: All 10 Zusko Server order lifecycle email scenarios passed!");
  } finally {
    setTestOrderEmailTransport(null);
    setTestInvoiceGenerator(null);
    await waitForPendingOrderEmailTasks();
    try {
      await mongoose.connection.dropDatabase();
    } catch {
      // ignore cleanup error
    }
    await mongoose.disconnect();
    await new Promise((resolve) => httpServer.close(resolve));
  }
}

runTests().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
