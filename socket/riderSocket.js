import { Server } from "socket.io";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import Rider from "../models/Rider.js";
import RiderSession from "../models/RiderSession.js";
import RiderOrderTask from "../models/RiderOrderTask.js";
import Vendor from "../models/Vendor.js";
import User from "../models/user.model.js";
import logger from "../utils/logger.js";
import { getRiderJwtSecret } from "../middleware/riderAuth.middleware.js";
import { getWsBroadcaster, getWsStats, isCloudflareWorker } from "../utils/runtime.js";

let ioInstance = null;
const connectedRiderSockets = new Map(); // riderObjectId -> Set<socketId>

const BASE_ALLOWED_ORIGINS = [
  "http://localhost:5173",
  "http://localhost:5174",
  "http://localhost:5175",
  "http://localhost:5176",
  "http://localhost:5177",
  "http://localhost:4173",
  "http://127.0.0.1:5173",
  "http://127.0.0.1:5174",
  "http://127.0.0.1:4173",
  "https://zusko.in",
  "https://www.zusko.in",
  "https://rider.zusko.in",
  "https://zusko-rider.pages.dev",
  "https://admin.zusko.in",
  "https://business.zusko.in",
  "https://adminzusko.vercel.app",
];

function normalizeOrigin(origin) {
  return typeof origin === "string" ? origin.trim().replace(/\/+$/, "").toLowerCase() : "";
}

export function getAllowedOrigins() {
  const extra = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  const runtimeUrls = [process.env.FRONTEND_URL, process.env.ADMIN_URL, process.env.RIDER_APP_URL]
    .map((u) => (typeof u === "string" ? u.trim() : ""))
    .filter(Boolean);
  return Array.from(
    new Set([...BASE_ALLOWED_ORIGINS, ...extra, ...runtimeUrls].map((o) => o.replace(/\/+$/, "")))
  );
}

export function isOriginAllowed(origin) {
  const normalized = normalizeOrigin(origin);
  if (!normalized) return true;
  if (getAllowedOrigins().some((allowed) => normalizeOrigin(allowed) === normalized)) {
    return true;
  }
  if (/^https:\/\/[a-z0-9-]+\.zusko-rider\.pages\.dev$/i.test(normalized)) {
    return true;
  }
  return false;
}

export const SOCKET_ALLOWED_ORIGINS = getAllowedOrigins();

function extractHandshakeToken(socket) {
  const authToken = socket.handshake?.auth?.token;
  if (authToken && typeof authToken === "string") {
    return authToken.startsWith("Bearer ") ? authToken.slice(7).trim() : authToken.trim();
  }

  const headerAuth = socket.handshake?.headers?.authorization;
  if (headerAuth && typeof headerAuth === "string") {
    return headerAuth.startsWith("Bearer ") ? headerAuth.slice(7).trim() : headerAuth.trim();
  }

  const queryToken = socket.handshake?.query?.token;
  if (queryToken && typeof queryToken === "string") {
    return queryToken.startsWith("Bearer ") ? queryToken.slice(7).trim() : queryToken.trim();
  }

  return "";
}

export async function authenticateSocketPrincipal(token) {
  if (!token) {
    throw new Error("AUTH_REQUIRED: Missing Socket.IO authentication token.");
  }

  // Try Rider JWT first (strict issuer/audience)
  try {
    const decoded = jwt.verify(token, getRiderJwtSecret(), {
      issuer: "zusko-api",
      audience: "zusko-rider",
    });

    if (decoded.tokenType === "rider_access" && decoded.role === "RIDER") {
      const rider = await Rider.findById(decoded.id).select("+tokenVersion").lean();
      if (!rider) {
        throw new Error("AUTH_INVALID: Rider account not found.");
      }
      if (
        !rider.isActive ||
        rider.accountStatus !== "ACTIVE" ||
        !rider.emailVerified ||
        rider.adminApproved === false
      ) {
        throw new Error(`AUTH_FORBIDDEN: Rider account is ${rider.accountStatus}.`);
      }
      if (Number(rider.tokenVersion || 0) !== Number(decoded.tokenVersion ?? -1)) {
        throw new Error("AUTH_REVOKED: Rider session token version mismatch.");
      }

      if (decoded.sessionId) {
        const session = await RiderSession.findOne({
          sessionId: decoded.sessionId,
          riderId: rider._id,
          isRevoked: false,
          expiresAt: { $gt: new Date() },
        })
          .select("_id")
          .lean();

        if (!session) {
          throw new Error("AUTH_REVOKED: Rider session has been revoked or expired.");
        }
      }

      return {
        type: "RIDER",
        id: String(rider._id),
        riderId: rider.riderId,
        name: rider.name,
        role: "RIDER",
      };
    }
  } catch (err) {
    // Only fall through to Admin verification if JWT wasn't a rejected Rider token
    if (String(err.message || "").startsWith("AUTH_")) {
      throw err;
    }
  }

  // Try Admin / Vendor JWT
  let decodedAdmin;
  try {
    decodedAdmin = jwt.verify(token, process.env.JWT_SECRET);
  } catch (err) {
    throw new Error(
      err.name === "TokenExpiredError"
        ? "AUTH_EXPIRED: Authentication token expired."
        : "AUTH_INVALID: Invalid Socket.IO token."
    );
  }

  if (
    decodedAdmin.tokenType === "rider_access" ||
    String(decodedAdmin.role || "").toUpperCase() === "RIDER"
  ) {
    throw new Error("AUTH_FORBIDDEN: Rider credentials cannot authenticate as admin.");
  }

  if (!decodedAdmin.id) {
    throw new Error("AUTH_INVALID: Token missing principal identifier.");
  }

  const vendor = await Vendor.findById(decodedAdmin.id).select("name email role isActive").lean();
  if (vendor) {
    if (vendor.isActive === false) {
      throw new Error("AUTH_FORBIDDEN: Admin account deactivated.");
    }
    const role = String(vendor.role || decodedAdmin.role || "vendor").toLowerCase();
    if (!["admin", "vendor", "superadmin"].includes(role)) {
      throw new Error("AUTH_FORBIDDEN: Insufficient privileges.");
    }
    return {
      type: "ADMIN",
      id: String(vendor._id),
      name: vendor.name || vendor.email || "Admin",
      role: role.toUpperCase(),
    };
  }

  const user = await User.findById(decodedAdmin.id).select("fullName email role").lean();
  if (user && String(user.role || "").toLowerCase() === "admin") {
    return {
      type: "ADMIN",
      id: String(user._id),
      name: user.fullName || user.email || "Admin",
      role: "ADMIN",
    };
  }

  throw new Error("AUTH_FORBIDDEN: Admin authorization required.");
}

export async function resolveTaskForSocketJoin(taskIdentifier) {
  if (!taskIdentifier) return null;
  const raw = String(taskIdentifier).trim();
  if (mongoose.isValidObjectId(raw)) {
    const byId = await RiderOrderTask.findById(raw).select("_id taskId riderId orderId").lean();
    if (byId) return byId;
  }
  return RiderOrderTask.findOne({ taskId: raw }).select("_id taskId riderId orderId").lean();
}

export function initRiderSocket(httpServer) {
  if (ioInstance) return ioInstance;

  const io = new Server(httpServer, {
    cors: {
      origin: (origin, callback) => {
        if (!origin || isOriginAllowed(origin)) {
          return callback(null, true);
        }
        return callback(new Error(`Origin ${origin} not allowed by Socket.IO CORS`));
      },
      methods: ["GET", "POST"],
      credentials: true,
    },
    pingTimeout: 25000,
    pingInterval: 20000,
    transports: ["websocket", "polling"],
  });

  // Strict authentication middleware before socket connection enters handlers
  io.use(async (socket, next) => {
    try {
      const token = extractHandshakeToken(socket);
      const principal = await authenticateSocketPrincipal(token);
      socket.data.principal = principal;
      next();
    } catch (err) {
      logger.warn("Socket.IO auth rejected:", { message: err.message });
      next(new Error(err.message || "Unauthorized socket connection."));
    }
  });

  io.on("connection", (socket) => {
    const principal = socket.data.principal;
    if (!principal) {
      socket.disconnect(true);
      return;
    }

    if (principal.type === "RIDER") {
      const riderRoom = `rider:${principal.id}`;
      socket.join(riderRoom);
      if (principal.riderId) {
        socket.join(`rider:code:${principal.riderId}`);
      }

      if (!connectedRiderSockets.has(principal.id)) {
        connectedRiderSockets.set(principal.id, new Set());
      }
      const sockSet = connectedRiderSockets.get(principal.id);
      const wasOffline = sockSet.size === 0;
      sockSet.add(socket.id);

      socket.emit("socket:connected", {
        success: true,
        principalType: "RIDER",
        riderId: principal.riderId,
        rooms: [riderRoom],
        timestamp: new Date().toISOString(),
      });

      if (wasOffline) {
        io.to("admin:operations").emit("rider:online", {
          riderObjectId: principal.id,
          riderId: principal.riderId,
          name: principal.name,
          timestamp: new Date().toISOString(),
        });
      }
    } else if (principal.type === "ADMIN") {
      socket.join("admin:operations");
      socket.join("admin_dashboard");
      socket.join("orders");

      socket.emit("socket:connected", {
        success: true,
        principalType: "ADMIN",
        role: principal.role,
        rooms: ["admin:operations", "admin_dashboard"],
        timestamp: new Date().toISOString(),
      });
    }

    // Dynamic room authorization for task-level live streaming (e.g., QR payment updates)
    socket.on("join:task", async (payload = {}, ack) => {
      try {
        const identifier = typeof payload === "string" ? payload : payload?.taskId;
        const task = await resolveTaskForSocketJoin(identifier);
        if (!task) {
          const errRes = { success: false, code: "TASK_NOT_FOUND", message: "Task not found." };
          if (typeof ack === "function") ack(errRes);
          return;
        }

        if (principal.type === "RIDER" && String(task.riderId) !== String(principal.id)) {
          const errRes = {
            success: false,
            code: "FORBIDDEN_TASK_ROOM",
            message: "You are not authorized to subscribe to another rider's task.",
          };
          if (typeof ack === "function") ack(errRes);
          return;
        }

        const roomByObj = `task:${task._id}`;
        const roomByCode = task.taskId ? `task:code:${task.taskId}` : null;
        socket.join(roomByObj);
        if (roomByCode) socket.join(roomByCode);

        const okRes = {
          success: true,
          rooms: roomByCode ? [roomByObj, roomByCode] : [roomByObj],
        };
        if (typeof ack === "function") ack(okRes);
      } catch (err) {
        const errRes = { success: false, message: err.message };
        if (typeof ack === "function") ack(errRes);
      }
    });

    socket.on("leave:task", (payload = {}, ack) => {
      const identifier = typeof payload === "string" ? payload : payload?.taskId;
      if (identifier) {
        socket.leave(`task:${identifier}`);
        socket.leave(`task:code:${identifier}`);
      }
      if (typeof ack === "function") ack({ success: true });
    });

    // Reject attempts by Riders to join privileged rooms
    socket.on("join:admin", (_payload, ack) => {
      if (principal.type !== "ADMIN") {
        if (typeof ack === "function") {
          ack({ success: false, code: "FORBIDDEN", message: "Admin authorization required." });
        }
        return;
      }
      socket.join("admin:operations");
      if (typeof ack === "function") ack({ success: true });
    });

    socket.on("disconnect", (reason) => {
      if (principal.type === "RIDER") {
        const sockSet = connectedRiderSockets.get(principal.id);
        if (sockSet) {
          sockSet.delete(socket.id);
          if (sockSet.size === 0) {
            connectedRiderSockets.delete(principal.id);
            io.to("admin:operations").emit("rider:offline", {
              riderObjectId: principal.id,
              riderId: principal.riderId,
              name: principal.name,
              reason,
              timestamp: new Date().toISOString(),
            });
          }
        }
      }
    });
  });

  ioInstance = io;
  logger.info("Socket.IO Logistics Hub initialized.");
  return io;
}

export function getRiderIO() {
  return ioInstance;
}

export function getRiderIOStatus() {
  if (isCloudflareWorker()) {
    const wsStats = getWsStats();
    return {
      initialized: true,
      transport: "do-hibernated-websocket",
      connectedRiders: wsStats?.connectedRiders ?? 0,
      activeWebSockets: wsStats?.activeWebSockets ?? 0,
    };
  }
  return {
    initialized: Boolean(ioInstance),
    transport: "socket.io",
    connectedRiders: connectedRiderSockets.size,
  };
}

export async function closeRiderSocket() {
  if (!ioInstance) return;
  await new Promise((resolve) => {
    ioInstance.close(() => resolve());
  });
  ioInstance = null;
  connectedRiderSockets.clear();
}

export function emitRiderEvent(riderObjectId, event, data) {
  if (!riderObjectId || !event) return;
  if (ioInstance) {
    ioInstance.to(`rider:${String(riderObjectId)}`).emit(event, data);
  }
  const broadcaster = getWsBroadcaster();
  if (broadcaster) {
    broadcaster({ riderObjectId, riderEvent: event, payload: data });
  }
}

export function emitAdminEvent(event, data) {
  if (!event) return;
  if (ioInstance) {
    ioInstance.to("admin:operations").emit(event, data);
    ioInstance.to("admin_dashboard").emit(event, data);
  }
  const broadcaster = getWsBroadcaster();
  if (broadcaster) {
    broadcaster({ adminEvent: event, payload: data });
  }
}

export function emitTaskEvent(taskObjectId, event, data) {
  if (!taskObjectId || !event) return;
  if (ioInstance) {
    ioInstance.to(`task:${String(taskObjectId)}`).emit(event, data);
  }
  const broadcaster = getWsBroadcaster();
  if (broadcaster) {
    broadcaster({ taskObjectId, taskEvent: event, payload: data });
  }
}

/**
 * Unified non-blocking dispatcher for logistics & payment real-time events.
 * Routes both to Socket.IO (EC2/Node) and Cloudflare DO Hibernatable WebSockets.
 */
export function emitLogisticsEvent({
  riderObjectId = null,
  taskObjectId = null,
  riderEvent = null,
  adminEvent = null,
  taskEvent = null,
  payload = {},
}) {
  const broadcaster = getWsBroadcaster();
  if (!ioInstance && !broadcaster) return;

  const enriched = {
    ...payload,
    emittedAt: payload.emittedAt || new Date().toISOString(),
  };

  if (ioInstance) {
    if (riderObjectId && riderEvent) {
      ioInstance.to(`rider:${String(riderObjectId)}`).emit(riderEvent, enriched);
    }
    if (adminEvent) {
      ioInstance.to("admin:operations").emit(adminEvent, enriched);
      ioInstance.to("admin_dashboard").emit(adminEvent, enriched);
    }
    if (taskObjectId && taskEvent) {
      ioInstance.to(`task:${String(taskObjectId)}`).emit(taskEvent, enriched);
    }
  }

  if (broadcaster) {
    broadcaster({
      riderObjectId,
      taskObjectId,
      riderEvent,
      adminEvent,
      taskEvent,
      payload: enriched,
    });
  }
}
