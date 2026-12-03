import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.NODE_ENV = "test";
process.env.DISABLE_AUTO_START = "true";
process.env.REDIS_ENABLED = "false";
process.env.ALLOW_QUEUE_TEST_HOOKS = "true";
process.env.QUEUE_DRY_RUN = "true";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const { runWithWorkerContext } = await import("../utils/runtime.js");
const {
  getCache,
  setCache,
  delCache,
  delCachePattern,
  getOrSetPublicCache,
  bumpCacheVersion,
  invalidatePublicCache,
  getCacheStats,
  resetCacheStats,
  isSharedPublicKvKey,
} = await import("../utils/cache.js");
const { createRedisRateLimiter } = await import("../middleware/redisRateLimiter.js");
const {
  emailQueue,
  notificationQueue,
  orderEventsQueue,
  dispatchJob,
  sanitizeOrderForQueue,
  getQueuesStatus,
} = await import("../queues/queueManager.js");
const {
  processQueueMessageWithIdempotency,
  computeRetryDelaySeconds,
  executeQueueJob,
  getQueueConsumerStats,
} = await import("../services/queueHandlers.js");
const { getRedisClient, isRedisReady } = await import("../config/redis.js");

function createMockKV() {
  const store = new Map();
  let failReads = false;
  return {
    store,
    setFailReads: (v) => {
      failReads = v;
    },
    async get(key) {
      if (failReads) throw new Error("Simulated KV read outage");
      const entry = store.get(key);
      if (!entry) return null;
      if (entry.expiresAt && entry.expiresAt <= Date.now()) {
        store.delete(key);
        return null;
      }
      return entry.value;
    },
    async put(key, value, opts = {}) {
      if (opts.expirationTtl && opts.expirationTtl < 60) {
        throw new Error(`Invalid expiration_ttl ${opts.expirationTtl} (< 60)`);
      }
      store.set(key, {
        value,
        expiresAt: opts.expirationTtl ? Date.now() + opts.expirationTtl * 1000 : 0,
      });
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

function createMockDOSql() {
  const tables = {
    cache_entries: new Map(),
    rate_limits: new Map(),
    queue_idempotency: new Map(),
  };

  return {
    tables,
    exec(sql, ...params) {
      const q = sql.trim().replace(/\s+/g, " ");
      if (q.startsWith("SELECT value, expires_at FROM cache_entries WHERE cache_key = ?")) {
        const row = tables.cache_entries.get(params[0]);
        return row ? [{ value: row.value, expires_at: row.expires_at }] : [];
      }
      if (q.startsWith("INSERT OR REPLACE INTO cache_entries")) {
        tables.cache_entries.set(params[0], { value: params[1], expires_at: params[2] });
        return [];
      }
      if (q.startsWith("DELETE FROM cache_entries WHERE cache_key = ?")) {
        tables.cache_entries.delete(params[0]);
        return [];
      }
      if (q.startsWith("DELETE FROM cache_entries WHERE expires_at")) {
        for (const [k, v] of tables.cache_entries.entries()) {
          if (v.expires_at > 0 && v.expires_at <= params[0]) tables.cache_entries.delete(k);
        }
        return [];
      }
      if (q.startsWith("DELETE FROM cache_entries WHERE cache_key LIKE")) {
        const regex = new RegExp(`^${String(params[0]).replace(/%/g, ".*")}$`);
        for (const k of Array.from(tables.cache_entries.keys())) {
          if (regex.test(k)) tables.cache_entries.delete(k);
        }
        return [];
      }
      if (q.startsWith("SELECT COUNT(*) as cnt FROM cache_entries")) {
        return [{ cnt: tables.cache_entries.size }];
      }
      if (q.startsWith("SELECT count, reset_at FROM rate_limits WHERE rl_key = ?")) {
        const row = tables.rate_limits.get(params[0]);
        return row ? [{ count: row.count, reset_at: row.reset_at }] : [];
      }
      if (q.startsWith("INSERT OR REPLACE INTO rate_limits")) {
        tables.rate_limits.set(params[0], { count: 1, reset_at: params[1] });
        return [];
      }
      if (q.startsWith("UPDATE rate_limits SET count = ? WHERE rl_key = ?")) {
        const existing = tables.rate_limits.get(params[1]);
        if (existing) existing.count = params[0];
        return [];
      }
      if (q.startsWith("DELETE FROM rate_limits WHERE reset_at")) {
        for (const [k, v] of tables.rate_limits.entries()) {
          if (v.reset_at <= params[0]) tables.rate_limits.delete(k);
        }
        return [];
      }
      if (q.startsWith("SELECT status, expires_at FROM queue_idempotency WHERE job_key = ?")) {
        const row = tables.queue_idempotency.get(params[0]);
        return row ? [{ status: row.status, expires_at: row.expires_at }] : [];
      }
      if (q.startsWith("INSERT OR REPLACE INTO queue_idempotency")) {
        const status = q.includes("'completed'") ? "completed" : "retrying";
        tables.queue_idempotency.set(params[0], {
          queue_name: params[1],
          status,
          attempts: params[2],
          processed_at: params[3],
          expires_at: params[4],
        });
        return [];
      }
      if (q.startsWith("DELETE FROM queue_idempotency WHERE expires_at")) {
        for (const [k, v] of tables.queue_idempotency.entries()) {
          if (v.expires_at <= params[0]) tables.queue_idempotency.delete(k);
        }
        return [];
      }
      if (q.startsWith("SELECT status, COUNT(*) as cnt FROM queue_idempotency")) {
        let completed = 0;
        let retrying = 0;
        for (const v of tables.queue_idempotency.values()) {
          if (v.expires_at > params[0]) {
            if (v.status === "completed") completed += 1;
            if (v.status === "retrying") retrying += 1;
          }
        }
        return [
          { status: "completed", cnt: completed },
          { status: "retrying", cnt: retrying },
        ];
      }
      return [];
    },
  };
}

function createMockQueueBinding(name) {
  const sent = [];
  return {
    name,
    sent,
    async send(body, options = {}) {
      sent.push({ body, options });
    },
  };
}

async function runTests() {
  console.log("=== CLOUDFLARE-NATIVE ARCHITECTURE VERIFICATION ===\n");

  // 1. Zero Redis / BullMQ in active source & package.json
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert(!pkg.dependencies?.ioredis, "package.json has no ioredis dependency");
  assert(!pkg.dependencies?.bullmq, "package.json has no bullmq dependency");
  assert.equal(getRedisClient(), null, "getRedisClient returns null cleanly");
  assert.equal(isRedisReady(), false, "isRedisReady returns false cleanly");

  const srcFiles = ["config/redis.js", "queues/queueManager.js", "utils/cache.js", "server.js"];
  for (const rel of srcFiles) {
    const content = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert(!content.includes("127.0.0.1:6379"), `${rel} contains no localhost Redis reference`);
  }
  console.log("[PASS] 1. Zero Redis/BullMQ dependencies & zero 127.0.0.1:6379 references");

  // 2. Cache tiering: KV public vs DO SQLite private
  assert.equal(isSharedPublicKvKey("pricing:customer"), true);
  assert.equal(isSharedPublicKvKey("coupons:public:active"), true);
  assert.equal(isSharedPublicKvKey("careers:jobs:active"), true);
  assert.equal(isSharedPublicKvKey("otp:user@example.com"), false);
  assert.equal(isSharedPublicKvKey("tracking:65a1b2c3"), false);
  assert.equal(isSharedPublicKvKey("geo:dist:1:2"), false);
  assert.equal(isSharedPublicKvKey("coupons:available:user123:500"), false);

  const mockKv = createMockKV();
  const mockSql = createMockDOSql();
  const emailBinding = createMockQueueBinding("zusko-email-queue");
  const notifBinding = createMockQueueBinding("zusko-notification-queue");
  const orderEventsBinding = createMockQueueBinding("zusko-order-events-queue");

  const mockEnv = {
    ZUSKO_CACHE: mockKv,
    EMAIL_QUEUE: emailBinding,
    NOTIFICATION_QUEUE: notifBinding,
    ORDER_EVENTS_QUEUE: orderEventsBinding,
  };

  resetCacheStats();

  await runWithWorkerContext({ env: mockEnv, sql: mockSql, waitUntil: () => {} }, async () => {
    // Public KV write + read + sub-60s TTL expiration
    await setCache("kvtest:short-ttl", { ok: true }, 1);
    assert(mockKv.store.has("kvtest:short-ttl"), "Public key written to ZUSKO_CACHE KV");
    const immediate = await getCache("kvtest:short-ttl");
    assert.deepEqual(immediate, { ok: true }, "Cache hit reads KV value cleanly");

    // Wait > 1.1s to verify logical expiration even though KV platform expirationTtl is >= 60s
    await new Promise((r) => setTimeout(r, 1100));
    const afterExpiry = await getCache("kvtest:short-ttl");
    assert.equal(afterExpiry, null, "Sub-60s TTL cache entry expires cleanly");

    // Private key isolation (must NOT enter KV)
    await setCache("otp:test@zusko.in", "123456", 300);
    await setCache("tracking:order99", { status: "picked_up" }, 15);
    assert(!mockKv.store.has("otp:test@zusko.in"), "Private OTP key stays out of shared KV");
    assert(!mockKv.store.has("tracking:order99"), "Private tracking key stays out of shared KV");
    assert(mockSql.tables.cache_entries.has("otp:test@zusko.in"), "Private key persisted in DO SQLite");
    assert.equal(await getCache("otp:test@zusko.in"), "123456", "Private key readable from L1/DO SQLite");
    await delCachePattern("tracking:*");
    assert.equal(await getCache("tracking:order99"), null, "delCachePattern clears DO SQLite + L1");

    // Versioned cache-aside + invalidation + KV outage fallback
    let dbCalls = 0;
    const fetcher = async () => {
      dbCalls += 1;
      return [{ name: "Shirt", price: 30, call: dbCalls }];
    };

    const first = await getOrSetPublicCache({
      scope: "pricing",
      baseKey: "pricing:customer",
      ttlSeconds: 300,
      fetcher,
    });
    assert.equal(first.hit, false);
    assert.equal(first.source, "origin");
    assert.equal(dbCalls, 1);

    const second = await getOrSetPublicCache({
      scope: "pricing",
      baseKey: "pricing:customer",
      ttlSeconds: 300,
      fetcher,
    });
    assert.equal(second.hit, true);
    assert.equal(dbCalls, 1, "Cache hit skips MongoDB fetcher");

    await invalidatePublicCache({ scope: "pricing" });
    const third = await getOrSetPublicCache({
      scope: "pricing",
      baseKey: "pricing:customer",
      ttlSeconds: 300,
      fetcher,
    });
    assert.equal(third.hit, false);
    assert.equal(dbCalls, 2, "Version invalidation forces clean origin refresh");
    assert.notEqual(third.version, first.version);

    // Simulate KV outage graceful fallback
    mockKv.setFailReads(true);
    const kvOutageFetch = await getOrSetPublicCache({
      scope: "careers",
      baseKey: "careers:jobs:active",
      ttlSeconds: 600,
      fetcher,
    });
    assert.equal(kvOutageFetch.source, "origin");
    assert.equal(dbCalls, 3, "KV outage gracefully falls back to origin");
    mockKv.setFailReads(false);

    const stats = getCacheStats();
    assert(stats.kvErrors >= 1, "KV error metric tracked cleanly");
    assert(stats.invalidations >= 1, "Cache invalidation metric tracked cleanly");
    console.log("[PASS] 2. KV public caching, private DO SQLite isolation, TTL, invalidation & fallback");

    // 3. DO SQLite Rate Limiter persistence & 429
    const limiter = createRedisRateLimiter({
      prefix: "rl:test",
      windowSeconds: 60,
      max: 2,
      message: "Blocked by DO SQLite limiter",
      keyGenerator: () => "client-1",
    });

    const invokeLimiter = () =>
      new Promise((resolve) => {
        const headers = {};
        const req = { headers: {}, ip: "127.0.0.1" };
        const res = {
          statusCode: 200,
          setHeader: (k, v) => {
            headers[k] = v;
          },
          status(code) {
            this.statusCode = code;
            return this;
          },
          json(body) {
            resolve({ nextCalled: false, statusCode: this.statusCode, body, headers });
          },
        };
        limiter(req, res, () => resolve({ nextCalled: true, statusCode: 200, headers }));
      });

    const r1 = await invokeLimiter();
    const r2 = await invokeLimiter();
    const r3 = await invokeLimiter();
    assert.equal(r1.nextCalled, true);
    assert.equal(r1.headers["X-RateLimit-Remaining"], 1);
    assert.equal(r2.nextCalled, true);
    assert.equal(r2.headers["X-RateLimit-Remaining"], 0);
    assert.equal(r3.nextCalled, false);
    assert.equal(r3.statusCode, 429);
    assert.equal(mockSql.tables.rate_limits.get("rl:test:client-1").count, 3);
    console.log("[PASS] 3. Durable Object SQLite rate limiter persists counts & enforces 429");

    // 4. Cloudflare Queues payload stripping, publish, execution, retry backoff & DO SQLite idempotency
    const bloatedOrder = {
      _id: "670000000000000000000001",
      orderId: "ZSK-CF-1001",
      customerId: "670000000000000000000099",
      customerName: "Test User",
      customerEmail: "test@zusko.in",
      customerPhone: "9999999999",
      total: 450,
      items: [{ name: "Blazer", service: "Dry Clean", qty: 1, price: 450 }],
      payment: { method: "COD", status: "cod", razorpaySignature: "SECRET_SIGNATURE_DO_NOT_QUEUE" },
      internalSecretNotes: "SHOULD_BE_STRIPPED",
    };

    const stripped = sanitizeOrderForQueue(bloatedOrder);
    assert.equal(stripped.internalSecretNotes, undefined);
    assert.equal(stripped.payment.razorpaySignature, undefined);
    assert.equal(stripped.orderId, "ZSK-CF-1001");

    const pubEmail = await dispatchJob(
      emailQueue,
      "send-order-placed-email",
      { order: bloatedOrder, dryRun: true },
      null,
      { jobId: "email-ZSK-CF-1001" }
    );
    assert.equal(pubEmail.success, true);
    assert.equal(pubEmail.provider, "cloudflare-queues");
    assert.equal(emailBinding.sent.length, 1);
    assert.equal(emailBinding.sent[0].body.data.order.internalSecretNotes, undefined);

    const pubNotif = await dispatchJob(
      notificationQueue,
      "send-telegram-order-alert",
      { order: bloatedOrder, dryRun: true },
      null,
      { jobId: "tg-ZSK-CF-1001" }
    );
    assert.equal(pubNotif.provider, "cloudflare-queues");
    assert.equal(notifBinding.sent.length, 1);

    const pubEvt = await dispatchJob(
      orderEventsQueue,
      "order-created-postprocess",
      { orderId: "ZSK-CF-1001", userId: "670000000000000000000099" },
      null,
      { jobId: "evt-ZSK-CF-1001" }
    );
    assert.equal(pubEvt.provider, "cloudflare-queues");
    assert.equal(orderEventsBinding.sent.length, 1);

    // Consumer execution + idempotency
    const emailRun1 = await processQueueMessageWithIdempotency("zusko-email-queue", {
      id: "msg-email-1",
      attempts: 1,
      body: emailBinding.sent[0].body,
    });
    assert.equal(emailRun1.action, "ack");
    assert.equal(emailRun1.deduplicated, false);
    assert.equal(emailRun1.result.dryRun, true);

    const emailRun2Duplicate = await processQueueMessageWithIdempotency("zusko-email-queue", {
      id: "msg-email-2-redelivered",
      attempts: 1,
      body: emailBinding.sent[0].body, // Same jobId!
    });
    assert.equal(emailRun2Duplicate.action, "ack");
    assert.equal(emailRun2Duplicate.deduplicated, true, "Duplicate jobId skipped via DO SQLite idempotency");

    // Failed job retry + exponential backoff
    assert.equal(computeRetryDelaySeconds(1), 30);
    assert.equal(computeRetryDelaySeconds(2), 60);
    assert.equal(computeRetryDelaySeconds(3), 120);
    assert.equal(computeRetryDelaySeconds(4), 240);
    assert.equal(computeRetryDelaySeconds(5), 480);

    const retryMsgBody = {
      jobName: "test-retry-backoff",
      jobId: "retry-test-001",
      data: { simulateFailuresBeforeSuccess: 2 },
    };

    const attempt1 = await processQueueMessageWithIdempotency("zusko-order-events-queue", {
      id: "retry-msg",
      attempts: 1,
      body: retryMsgBody,
    });
    assert.equal(attempt1.action, "retry");
    assert.equal(attempt1.delaySeconds, 30);

    const attempt2 = await processQueueMessageWithIdempotency("zusko-order-events-queue", {
      id: "retry-msg",
      attempts: 2,
      body: retryMsgBody,
    });
    assert.equal(attempt2.action, "retry");
    assert.equal(attempt2.delaySeconds, 60);

    const attempt3 = await processQueueMessageWithIdempotency("zusko-order-events-queue", {
      id: "retry-msg",
      attempts: 3,
      body: retryMsgBody,
    });
    assert.equal(attempt3.action, "ack");
    assert.equal(attempt3.deduplicated, false);

    // Career email + cancel email + telegram dry-run execution
    const careerRes = await executeQueueJob("zusko-email-queue", {
      jobName: "send-career-application-email",
      data: { to: "candidate@example.com", fullName: "Asha", jobTitle: "Rider Ops" },
    });
    assert.equal(careerRes.sent, true);

    const tgRes = await executeQueueJob("zusko-notification-queue", {
      jobName: "send-telegram-text-alert",
      data: { message: "Test alert" },
    });
    assert.equal(tgRes.dryRun, true);

    const qStatus = getQueuesStatus();
    assert(qStatus.producer.enqueued >= 3);
    assert(qStatus.consumer.deduplicated >= 1);
    assert(qStatus.consumer.retried >= 2);
    console.log("[PASS] 4. Cloudflare Queues payload stripping, publish, consumer, backoff retry & idempotency");
  });

  console.log("\nALL CLOUDFLARE-NATIVE UNIT & PIPELINE CHECKS PASSED! ✅");
  process.exit(0);
}

runTests().catch((err) => {
  console.error("[FAIL] Cloudflare-native test error:", err);
  process.exit(1);
});
