import mongoose from "mongoose";
import logger from "../utils/logger.js";
import dotenv from "dotenv";
import { isCloudflareWorker } from "../utils/runtime.js";

if (!isCloudflareWorker()) {
  dotenv.config();
}

let isConnected = false;
let connectInFlight = null;

const parseEnvInt = (val, defaultVal) => {
  const parsed = parseInt(val, 10);
  return Number.isNaN(parsed) || parsed <= 0 ? defaultVal : parsed;
};

export const connectDB = async (retries = 5, retryDelayMs = 2000) => {
  if (isConnected && mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }

  if (connectInFlight) {
    return connectInFlight;
  }

  const runConnect = async () => {
    const mongoUri = process.env.MONGO_URI;
    if (!mongoUri) {
      throw new Error("MONGO_URI is not defined in environment variables");
    }

    const inWorker = isCloudflareWorker();
    const maxAttempts = inWorker ? Math.min(retries, 2) : retries;
    const delayMs = inWorker ? 500 : retryDelayMs;

    const options = {
      maxPoolSize: parseEnvInt(process.env.MONGO_MAX_POOL_SIZE, inWorker ? 5 : 100),
      minPoolSize: parseEnvInt(process.env.MONGO_MIN_POOL_SIZE, inWorker ? 1 : 10),
      maxIdleTimeMS: inWorker ? 60000 : 30000,
      waitQueueTimeoutMS: 10000,
      serverSelectionTimeoutMS: inWorker ? 8000 : 5000,
      socketTimeoutMS: inWorker ? 30000 : 45000,
      ...(inWorker ? {} : { family: 4 }),
    };

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const conn = await mongoose.connect(mongoUri, options);
        isConnected = true;
        logger.info(
          `MongoDB connected: ${conn.connection.host} (pool: ${options.minPoolSize}-${options.maxPoolSize})`
        );
        return conn.connection || mongoose.connection;
      } catch (error) {
        logger.error(
          `MongoDB connection attempt ${attempt}/${maxAttempts} failed: ${error.message}`
        );
        if (attempt === maxAttempts) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  };

  connectInFlight = runConnect().finally(() => {
    connectInFlight = null;
  });
  return connectInFlight;
};

// CRITICAL: Prevent unhandled EventEmitter 'error' crash
mongoose.connection.on("error", (err) => {
  isConnected = false;
  logger.error(`MongoDB runtime connection error: ${err.message}`);
});

mongoose.connection.on("disconnected", () => {
  isConnected = false;
  logger.warn("MongoDB disconnected. Mongoose will attempt automatic reconnection.");
});

mongoose.connection.on("reconnected", () => {
  isConnected = true;
  logger.info("MongoDB reconnected successfully.");
});

export const isDBConnected = () => isConnected && mongoose.connection.readyState === 1;

export default connectDB;
