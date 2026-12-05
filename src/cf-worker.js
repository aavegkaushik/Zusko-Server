import { DurableObject } from "cloudflare:workers";
import {
  markCloudflareWorkerRuntime,
  syncProcessEnvFromWorkerEnv,
  setWorkerRuntimeState,
  runWithWorkerContext,
} from "../utils/runtime.js";

markCloudflareWorkerRuntime();

const INTERNAL_PORT = 8787;

function extractWsToken(request, url) {
  const queryToken = url.searchParams.get("token");
  if (queryToken && queryToken.trim()) {
    return queryToken.startsWith("Bearer ") ? queryToken.slice(7).trim() : queryToken.trim();
  }

  const authHeader = request.headers.get("Authorization");
  if (authHeader && authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7).trim();
  }

  const protocolHeader = request.headers.get("Sec-WebSocket-Protocol");
  if (protocolHeader) {
    const parts = protocolHeader.split(",").map((s) => s.trim());
    if (parts.length >= 2 && parts[0].toLowerCase() === "bearer") {
      return parts[1];
    }
  }

  return "";
}

const DEFAULT_CORS_ORIGINS = [
  "http://localhost:5173",
  "http://localhost:5174",
  "http://localhost:4173",
  "http://127.0.0.1:5173",
  "https://zusko.in",
  "https://www.zusko.in",
  "https://rider.zusko.in",
  "https://zusko-rider.pages.dev",
  "https://admin.zusko.in",
  "https://business.zusko.in",
  "https://adminzusko.vercel.app",
];

function isWorkerCorsOriginAllowed(origin, env) {
  if (!origin) return false;
  const normalized = String(origin).trim().replace(/\/+$/, "").toLowerCase();
  const extra = String(env?.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, "").toLowerCase())
    .filter(Boolean);
  const allowed = new Set([
    ...DEFAULT_CORS_ORIGINS.map((o) => o.toLowerCase()),
    ...extra,
  ]);
  if (allowed.has(normalized)) return true;
  return /^https:\/\/[a-z0-9-]+\.zusko-rider\.pages\.dev$/i.test(normalized);
}

function buildCorsPreflightResponse(origin, env) {
  const headers = new Headers();
  if (origin && isWorkerCorsOriginAllowed(origin, env)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Vary", "Origin");
    headers.set("Access-Control-Allow-Credentials", "true");
    headers.set("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
    headers.set(
      "Access-Control-Allow-Headers",
      "Content-Type,Authorization,X-CSRF-Token,Idempotency-Key,X-Request-Id,X-Requested-With,Accept,Origin"
    );
    headers.set("Access-Control-Expose-Headers", "X-RateLimit-Limit,X-RateLimit-Remaining");
    headers.set("Access-Control-Max-Age", "86400");
  }
  return new Response(null, { status: 204, headers });
}

function attachCorsToResponse(response, origin, env) {
  if (!origin || !isWorkerCorsOriginAllowed(origin, env)) {
    return response;
  }
  if (response.headers.get("Access-Control-Allow-Origin")) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Vary", "Origin");
  headers.set("Access-Control-Allow-Credentials", "true");
  headers.set("Access-Control-Expose-Headers", "X-RateLimit-Limit,X-RateLimit-Remaining");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export class ZuskoBackendDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    markCloudflareWorkerRuntime();
    syncProcessEnvFromWorkerEnv(env);
    this.syncEnv = syncProcessEnvFromWorkerEnv;
    this.runWithWorkerContext = runWithWorkerContext;
    this.setRuntimeState = setWorkerRuntimeState;
    setWorkerRuntimeState({
      waitUntil: (promise) => ctx.waitUntil(promise),
      env,
      sql: ctx.storage.sql,
    });

    this.bootPromise = null;
    this.schemaReady = false;
    this.handleAsNodeRequest = null;
    this.connectDB = null;
    this.isDBConnected = null;
    this.authenticateSocketPrincipal = null;
    this.resolveTaskForSocketJoin = null;
    this.getAllowedOrigins = null;
    this.processQueueMessageWithIdempotency = null;
  }

  ensureDOSchema() {
    if (this.schemaReady) return;

    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS cache_entries (
        cache_key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cache_expires ON cache_entries(expires_at);

      CREATE TABLE IF NOT EXISTS rate_limits (
        rl_key TEXT PRIMARY KEY,
        count INTEGER NOT NULL,
        reset_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rl_reset ON rate_limits(reset_at);

      CREATE TABLE IF NOT EXISTS queue_idempotency (
        job_key TEXT PRIMARY KEY,
        queue_name TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 1,
        processed_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_qi_expires ON queue_idempotency(expires_at);
    `);

    this.schemaReady = true;
  }

  getWsStats() {
    const sockets = this.ctx.getWebSockets();
    const riders = new Set();

    for (const ws of sockets) {
      try {
        const att = ws.deserializeAttachment();
        if (att?.principal?.type === "RIDER" && att.principal.id) {
          riders.add(String(att.principal.id));
        }
      } catch {
        // Ignore stale attachment
      }
    }

    return {
      activeWebSockets: sockets.length,
      connectedRiders: riders.size,
    };
  }

  broadcastLogisticsWs({
    riderObjectId = null,
    taskObjectId = null,
    riderEvent = null,
    adminEvent = null,
    taskEvent = null,
    payload = {},
  } = {}) {
    const sendFrame = (ws, eventName) => {
      try {
        ws.send(JSON.stringify({ event: eventName, data: payload }));
      } catch {
        // Socket closing/closed
      }
    };

    if (riderObjectId && riderEvent) {
      const sockets = this.ctx.getWebSockets(`rider:${String(riderObjectId)}`);
      for (const ws of sockets) {
        sendFrame(ws, riderEvent);
      }
    }

    if (adminEvent) {
      const sockets = this.ctx.getWebSockets("admin:operations");
      for (const ws of sockets) {
        sendFrame(ws, adminEvent);
      }
    }

    if (taskObjectId && taskEvent) {
      const targetTaskId = String(taskObjectId);
      const sockets = this.ctx.getWebSockets("logistics");
      for (const ws of sockets) {
        try {
          const att = ws.deserializeAttachment();
          if (Array.isArray(att?.tasks) && att.tasks.includes(targetTaskId)) {
            sendFrame(ws, taskEvent);
          }
        } catch {
          // Ignore invalid attachment
        }
      }
    }
  }

  getRuntimeContextObj() {
    return {
      waitUntil: (promise) => this.ctx.waitUntil(promise),
      env: this.env,
      sql: this.ctx.storage.sql,
      wsBroadcaster: (evt) => this.broadcastLogisticsWs(evt),
      wsStatsGetter: () => this.getWsStats(),
    };
  }

  async ensureBootstrapped() {
    this.ensureDOSchema();
    if (this.handleAsNodeRequest) return;
    if (this.bootPromise) return this.bootPromise;

    this.bootPromise = this.ctx.blockConcurrencyWhile(async () => {
      if (this.handleAsNodeRequest) return;

      this.ensureDOSchema();

      markCloudflareWorkerRuntime();
      syncProcessEnvFromWorkerEnv(this.env);
      this.setRuntimeState(this.getRuntimeContextObj());

      const [
        { default: http },
        cfNodeMod,
        dbMod,
        serverMod,
        socketMod,
        queueHandlersMod,
      ] = await Promise.all([
        import("node:http"),
        import("cloudflare:node"),
        import("../config/db.js"),
        import("../server.js"),
        import("../socket/riderSocket.js"),
        import("../services/queueHandlers.js"),
      ]);

      this.connectDB = dbMod.connectDB;
      this.isDBConnected = dbMod.isDBConnected;
      this.authenticateSocketPrincipal = socketMod.authenticateSocketPrincipal;
      this.resolveTaskForSocketJoin = socketMod.resolveTaskForSocketJoin;
      this.getAllowedOrigins = socketMod.getAllowedOrigins;
      this.processQueueMessageWithIdempotency =
        queueHandlersMod.processQueueMessageWithIdempotency;

      try {
        await dbMod.connectDB(
          2,
          300,
          this.env?.MONGO_URI || this.env?.MONGODB_URI || null
        );
      } catch (err) {
        console.warn(
          "[ZuskoBackendDO] Initial MongoDB connect deferred:",
          err?.message || err
        );
      }

      const httpServer = http.createServer(serverMod.app);
      await new Promise((resolve) => {
        httpServer.listen(INTERNAL_PORT, resolve);
      });

      this.httpServer = httpServer;
      this.handleAsNodeRequest = cfNodeMod.handleAsNodeRequest;
    });

    try {
      await this.bootPromise;
    } catch (err) {
      this.bootPromise = null;
      throw err;
    }
  }

  async handleWebSocketUpgrade(request, url) {
    await this.ensureBootstrapped();
    this.syncEnv?.(this.env);

    return this.runWithWorkerContext(this.getRuntimeContextObj(), async () => {
      const origin = request.headers.get("Origin");
      if (origin && this.getAllowedOrigins) {
        const allowed = this.getAllowedOrigins();
        if (!allowed.includes(origin)) {
          return new Response(
            JSON.stringify({ success: false, message: "Origin not allowed." }),
            { status: 403, headers: { "Content-Type": "application/json" } }
          );
        }
      }

      if (this.isDBConnected && !this.isDBConnected()) {
        await this.connectDB(2, 300).catch(() => {});
      }

      const token = extractWsToken(request, url);
      let principal;
      try {
        principal = await this.authenticateSocketPrincipal(token);
      } catch (authErr) {
        return new Response(
          JSON.stringify({
            success: false,
            message: authErr?.message || "Unauthorized WebSocket connection.",
          }),
          { status: 401, headers: { "Content-Type": "application/json" } }
        );
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      const tags = ["logistics"];
      if (principal.type === "RIDER") {
        tags.push(`rider:${principal.id}`);
        if (principal.riderId) tags.push(`rider:code:${principal.riderId}`);
      } else {
        tags.push("admin:operations");
      }

      this.ctx.acceptWebSocket(server, tags);
      server.serializeAttachment({
        principal,
        rooms: tags,
        tasks: [],
        connectedAt: Date.now(),
      });

      server.send(
        JSON.stringify({
          event: "socket:connected",
          data: {
            success: true,
            principalType: principal.type,
            riderId: principal.riderId || null,
            rooms: tags,
            transport: "do-hibernated-websocket",
            timestamp: new Date().toISOString(),
          },
        })
      );

      return new Response(null, {
        status: 101,
        webSocket: client,
      });
    });
  }

  async webSocketMessage(ws, message) {
    let parsed = null;
    if (typeof message === "string") {
      if (message === "ping") {
        ws.send(JSON.stringify({ event: "pong", data: { timestamp: new Date().toISOString() } }));
        return;
      }
      try {
        parsed = JSON.parse(message);
      } catch {
        return;
      }
    } else {
      return;
    }

    const eventName = parsed?.event || parsed?.type;
    const data = parsed?.data || parsed?.payload || {};

    if (eventName === "ping") {
      ws.send(JSON.stringify({ event: "pong", data: { timestamp: new Date().toISOString() } }));
      return;
    }

    if (eventName === "join:task" || eventName === "leave:task") {
      await this.ensureBootstrapped();
      this.syncEnv?.(this.env);
      const attachment = ws.deserializeAttachment() || {};
      const principal = attachment.principal;
      if (!principal) return;

      const taskIdentifier = data?.taskId || data?.id;
      if (!taskIdentifier) return;

      if (eventName === "join:task") {
        if (this.isDBConnected && !this.isDBConnected()) {
          await this.connectDB(2, 300).catch(() => {});
        }
        const task = await this.resolveTaskForSocketJoin(taskIdentifier);
        if (!task) {
          ws.send(
            JSON.stringify({
              event: "task:error",
              data: { success: false, message: "Task not found." },
            })
          );
          return;
        }
        if (principal.type === "RIDER" && String(task.riderId) !== principal.id) {
          ws.send(
            JSON.stringify({
              event: "task:error",
              data: { success: false, message: "Unauthorized task room." },
            })
          );
          return;
        }
        const tasks = Array.isArray(attachment.tasks) ? [...attachment.tasks] : [];
        const taskKey = String(task._id);
        if (!tasks.includes(taskKey)) {
          if (tasks.length >= 100) tasks.shift();
          tasks.push(taskKey);
        }
        ws.serializeAttachment({ ...attachment, tasks });
        ws.send(
          JSON.stringify({
            event: "task:joined",
            data: { success: true, taskId: task.taskId, room: `task:${taskKey}` },
          })
        );
      } else {
        const task = await this.resolveTaskForSocketJoin(taskIdentifier).catch(() => null);
        const taskKey = task ? String(task._id) : String(taskIdentifier);
        const tasks = (Array.isArray(attachment.tasks) ? attachment.tasks : []).filter(
          (id) => id !== taskKey
        );
        ws.serializeAttachment({ ...attachment, tasks });
        ws.send(
          JSON.stringify({
            event: "task:left",
            data: { success: true, taskId: taskIdentifier },
          })
        );
      }
    }
  }

  async webSocketClose(ws, code, reason) {
    try {
      ws.close(code || 1000, reason || "Closed");
    } catch {
      // Already closed
    }
  }

  async webSocketError(ws, error) {
    console.warn("[ZuskoBackendDO] WebSocket error:", error?.message || error);
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // Ignore
    }
  }

  async handleQueueBatch(queueName, messages = []) {
    await this.ensureBootstrapped();
    this.syncEnv?.(this.env);

    return this.runWithWorkerContext(this.getRuntimeContextObj(), async () => {
      if (this.isDBConnected && !this.isDBConnected()) {
        await this.connectDB(2, 300).catch((err) => {
          console.warn("[ZuskoBackendDO] Queue DB connect deferred:", err?.message || err);
        });
      }

      const outcomes = [];
      for (const msg of messages) {
        const decision = await this.processQueueMessageWithIdempotency(queueName, msg);
        outcomes.push(decision);
      }
      return outcomes;
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const isWsUpgrade =
      request.headers.get("Upgrade")?.toLowerCase() === "websocket" &&
      (url.pathname === "/ws" || url.pathname === "/ws/logistics");

    if (isWsUpgrade) {
      return this.handleWebSocketUpgrade(request, url);
    }

    // Answer CORS preflight immediately at edge DO level without waiting on MongoDB cold boot
    if (request.method === "OPTIONS") {
      return buildCorsPreflightResponse(origin, this.env);
    }

    try {
      await this.ensureBootstrapped();
      this.syncEnv?.(this.env);

      const doExecContext = {
        waitUntil: (promise) => this.ctx.waitUntil(promise),
        passThroughOnException: () => {},
      };

      const res = await this.runWithWorkerContext(this.getRuntimeContextObj(), () =>
        this.handleAsNodeRequest(
          { port: INTERNAL_PORT },
          request,
          this.env,
          doExecContext
        )
      );
      return attachCorsToResponse(res, origin, this.env);
    } catch (err) {
      console.error("[ZuskoBackendDO] Unhandled fetch error:", err?.message || err);
      const errRes = new Response(
        JSON.stringify({
          success: false,
          message: "Temporary server error. Please retry.",
        }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }
      );
      return attachCorsToResponse(errRes, origin, this.env);
    }
  }
}

export default {
  async fetch(request, env, _ctx) {
    markCloudflareWorkerRuntime();
    syncProcessEnvFromWorkerEnv(env);
    const singletonId = env.ZUSKO_BACKEND_DO.idFromName("zusko-api-primary-v1");
    const stub = env.ZUSKO_BACKEND_DO.get(singletonId);
    return stub.fetch(request);
  },

  async queue(batch, env, ctx) {
    markCloudflareWorkerRuntime();
    syncProcessEnvFromWorkerEnv(env);
    const singletonId = env.ZUSKO_BACKEND_DO.idFromName("zusko-api-primary-v1");
    const stub = env.ZUSKO_BACKEND_DO.get(singletonId);

    const serializedMessages = batch.messages.map((msg) => ({
      id: msg.id,
      attempts: msg.attempts || 1,
      timestamp: msg.timestamp ? new Date(msg.timestamp).toISOString() : null,
      body: msg.body,
    }));

    const decisions = await stub.handleQueueBatch(batch.queue, serializedMessages);
    const decisionById = new Map(decisions.map((d) => [d.id, d]));

    for (const msg of batch.messages) {
      const decision = decisionById.get(msg.id);
      if (decision && decision.action === "retry") {
        msg.retry({ delaySeconds: decision.delaySeconds || 30 });
      } else {
        msg.ack();
      }
    }
  },
};
