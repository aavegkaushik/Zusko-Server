import http from "http";
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import helmet from "helmet";
import hpp from "hpp";
import compression from "compression";
import cookieParser from "cookie-parser";
import mongoose from "mongoose";

import connectDB, { isDBConnected } from "./config/db.js";
import { getCacheStats } from "./utils/cache.js";
import { getQueuesStatus } from "./queues/queueManager.js";
import logger from "./utils/logger.js";
import {
  initRiderSocket,
  closeRiderSocket,
  getRiderIOStatus,
  getAllowedOrigins,
  isOriginAllowed,
} from "./socket/riderSocket.js";
import { isCloudflareWorker } from "./utils/runtime.js";

import authRoutes from "./routes/auth.routes.js";
import orderRoutes from "./routes/order.routes.js";
import paymentRoute from "./routes/payment.routes.js";
import userRoutes from "./routes/userRoutes.js";
import addressRoutes from "./routes/addressRoutes.js";
import securityRoutes from "./routes/securityRoutes.js";
import careerRoutes from "./routes/career.routes.js";
import businessLeadRoutes from "./routes/businessLead.routes.js";
import couponRoutes from "./routes/coupon.routes.js";
import pricingRoutes from "./routes/pricing.routes.js";
import riderAuthRoutes from "./routes/riderAuth.routes.js";
import riderRoutes from "./routes/rider.routes.js";
import adminRiderRoutes from "./routes/adminRider.routes.js";

import { generalLimiter } from "./middleware/rateLimiter.js";
import errorHandler from "./middleware/error.middleware.js";
import requestTimeoutMiddleware from "./middleware/timeout.middleware.js";
import { protect, verifyAdmin } from "./middleware/auth.middleware.js";
import { createCoupon } from "./controllers/coupon.controller.js";

if (!isCloudflareWorker()) {
  dotenv.config();
}

const app = express();
const PORT = process.env.PORT || 5000;

// Configure secure reverse proxy trust for local Nginx topology (or single Cloudflare proxy hop)
app.set(
  "trust proxy",
  isCloudflareWorker() ? 1 : process.env.TRUST_PROXY || "loopback"
);

// Allowed frontend origins (explicit Rider + Customer + Admin origins + env overrides)
const EXPLICIT_ALLOWED_ORIGINS = [
  "https://zusko.in",
  "https://www.zusko.in",
  "https://rider.zusko.in",
  "https://zusko-rider.pages.dev",
  "https://admin.zusko.in",
  "https://business.zusko.in",
  "https://adminzusko.vercel.app",
];

const corsOptions = {
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    const normalized = String(origin).trim().replace(/\/+$/, "").toLowerCase();
    const allowedSet = new Set(
      [...EXPLICIT_ALLOWED_ORIGINS, ...getAllowedOrigins()].map((o) =>
        o.trim().replace(/\/+$/, "").toLowerCase()
      )
    );
    if (allowedSet.has(normalized) || isOriginAllowed(origin)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-CSRF-Token",
    "Idempotency-Key",
    "X-Request-Id",
    "X-Requested-With",
    "Accept",
    "Origin",
  ],
  exposedHeaders: ["X-RateLimit-Limit", "X-RateLimit-Remaining"],
  optionsSuccessStatus: 204,
  maxAge: 86400,
};

// Apply CORS & preflight handler FIRST so errors/timeouts/limiters never drop CORS headers
app.use(cors(corsOptions));
app.options("/{*path}", cors(corsOptions));

// Request timeout middleware: terminates hanging connections under high concurrency
app.use(requestTimeoutMiddleware(30000));

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  })
);
app.use(hpp());
app.use(cookieParser());

// HTTP Response Compression (Edge proxy handles compression in Cloudflare Workers)
if (!isCloudflareWorker()) {
  app.use(
    compression({
      filter: (req, res) => {
        if (req.headers["x-no-compression"]) {
          return false;
        }
        return compression.filter(req, res);
      },
      level: 6,
      threshold: 1024,
    })
  );
}

// Body Parsing with memory exhaustion protection
const maxBodySize = process.env.MAX_BODY_SIZE || "2mb";
app.use(
  express.json({
    limit: maxBodySize,
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(
  express.urlencoded({
    extended: true,
    limit: maxBodySize,
  })
);

// Version Check
app.use("/version", (req, res) => {
  res.send("Version June 26");
});

// Resilient Health Check Endpoints (Non-blocking O(1) checks)
const healthHandler = async (req, res) => {
  if (isCloudflareWorker() && !isDBConnected()) {
    try {
      await connectDB(1, 200);
    } catch {
      // Allow degraded health JSON when DB is unreachable
    }
  }

  const dbStatus = isDBConnected() ? "connected" : "disconnected";
  const cacheStats = getCacheStats();
  const queueStats = getQueuesStatus();
  const mem =
    typeof process.memoryUsage === "function"
      ? process.memoryUsage()
      : { heapUsed: 0, heapTotal: 0, rss: 0 };
  const uptimeSeconds =
    typeof process.uptime === "function" ? Math.floor(process.uptime()) : 0;

  res.status(200).json({
    status: isDBConnected() ? "healthy" : "degraded",
    runtime: isCloudflareWorker() ? "cloudflare-workers" : "nodejs",
    uptime: uptimeSeconds,
    timestamp: new Date().toISOString(),
    pid: process.pid || 0,
    memory: {
      heapUsedMB: Math.round((mem.heapUsed || 0) / 1024 / 1024),
      heapTotalMB: Math.round((mem.heapTotal || 0) / 1024 / 1024),
      rssMB: Math.round((mem.rss || 0) / 1024 / 1024),
    },
    services: {
      database: dbStatus,
      cache: cacheStats,
      queues: queueStats,
      socketIo: getRiderIOStatus(),
    },
  });
};

app.get("/health", healthHandler);
app.get("/api/health", healthHandler);

// Ensure MongoDB stays connected across DO idle evictions or transient disconnects
app.use("/api", async (req, res, next) => {
  if (isCloudflareWorker() && !isDBConnected()) {
    try {
      await connectDB(2, 300);
    } catch (dbErr) {
      logger.error(`Worker DB reconnect failed: ${dbErr.message}`);
      return res.status(503).json({
        success: false,
        code: "DATABASE_UNAVAILABLE",
        message: "Database connection unavailable. Please try again shortly.",
      });
    }
  }
  return next();
});

// Customer, Rider & Admin API Routes
app.use("/api", generalLimiter);
app.use("/api/auth", authRoutes);
app.use("/api/user", userRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/payment", paymentRoute);
app.use("/api/addresses", addressRoutes);
app.use("/api/careers", careerRoutes);
app.use("/api/security", securityRoutes);
app.use("/api/coupons", couponRoutes);
app.use("/api/pricing", pricingRoutes);
app.use("/api/business-leads", businessLeadRoutes);
app.use("/api/rider/auth", riderAuthRoutes);
app.use("/api/rider", riderRoutes);
app.use("/api/admin", adminRiderRoutes);

// Root Admin Route
app.post("/", protect, verifyAdmin, createCoupon);

// Central Error Handling Middleware
app.use(errorHandler);

// HTTP Server and Process Lifecycle Management
let server = null;
let isShuttingDown = false;

const startServer = async () => {
  try {
    await connectDB();

    const httpServer = http.createServer(app);
    initRiderSocket(httpServer);

    server = httpServer.listen(PORT, () => {
      logger.info(`Server running on port ${PORT} [PID: ${process.pid}]`);
      // Zero-downtime cluster ready signal to PM2
      if (process.send) {
        process.send("ready");
      }
    });

    // Production socket timeouts: prevent 502s behind reverse proxies & slowloris attacks
    server.keepAliveTimeout = 65000; // 65s (exceeds proxy keep-alive)
    server.headersTimeout = 66000; // 66s (exceeds keepAliveTimeout)
    server.requestTimeout = 30000; // 30s request socket timeout
  } catch (err) {
    logger.error(`Database connection failed on startup: ${err.message}`);
    process.exit(1);
  }
};

// Graceful Shutdown to drain in-flight requests without dropping customer orders
const gracefulShutdown = async (signal) => {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info(`Received ${signal}. Initiating graceful shutdown...`);

  const forceExitTimer = setTimeout(() => {
    logger.error("Graceful shutdown timeout exceeded (15s). Forcing process exit.");
    process.exit(1);
  }, 15000);
  forceExitTimer.unref();

  try {
    await closeRiderSocket();
    if (server) {
      await new Promise((resolve, reject) => {
        server.close((err) => {
          if (err) return reject(err);
          resolve();
        });
      });
      logger.info("HTTP server closed to new connections.");
    }

    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.close(false);
      logger.info("MongoDB connection closed cleanly.");
    }

    logger.info("Graceful shutdown completed successfully.");
    process.exit(0);
  } catch (err) {
    logger.error(`Error during graceful shutdown: ${err.message}`);
    process.exit(1);
  }
};

if (!isCloudflareWorker()) {
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));

  // Global Process Crash Immunity Handlers
  process.on("uncaughtException", (err) => {
    logger.error("FATAL: Uncaught Exception caught at process level:", {
      name: err.name,
      message: err.message,
      stack: err.stack,
    });
    // Gracefully drain and exit so PM2 cluster restarts the worker cleanly
    gracefulShutdown("uncaughtException");
  });

  process.on("unhandledRejection", (reason) => {
    logger.error("Unhandled Rejection caught at process level:", {
      reason: reason instanceof Error ? reason.message : reason,
      stack: reason instanceof Error ? reason.stack : undefined,
    });
    // Do NOT terminate process on unhandled rejection: protect all active requests
  });

  if (process.env.DISABLE_AUTO_START !== "true") {
    startServer();
  }
}

export { app };
export default app;
