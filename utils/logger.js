import winston from "winston";
import { isCloudflareWorker } from "./runtime.js";

let logger;

if (isCloudflareWorker()) {
  const emitLog = (level, message, meta = {}) => {
    const payload = {
      level,
      message: message instanceof Error ? message.message : String(message ?? ""),
      timestamp: new Date().toISOString(),
      ...(meta instanceof Error
        ? { error: meta.message, stack: meta.stack }
        : meta && typeof meta === "object"
          ? meta
          : { meta }),
    };
    const serialized = JSON.stringify(payload);
    if (level === "error") {
      console.error(serialized);
    } else if (level === "warn") {
      console.warn(serialized);
    } else {
      console.log(serialized);
    }
  };

  logger = {
    info: (msg, meta) => emitLog("info", msg, meta),
    warn: (msg, meta) => emitLog("warn", msg, meta),
    error: (msg, meta) => emitLog("error", msg, meta),
    debug: (msg, meta) => emitLog("debug", msg, meta),
  };
} else {
  logger = winston.createLogger({
    level: "info",

    format: winston.format.combine(
      winston.format.timestamp(),
      winston.format.errors({ stack: true }),
      winston.format.json()
    ),

    transports: [
      new winston.transports.Console(),

      new winston.transports.File({
        filename: "logs/error.log",
        level: "error",
      }),

      new winston.transports.File({
        filename: "logs/combined.log",
      }),
    ],
  });
}

export default logger;
