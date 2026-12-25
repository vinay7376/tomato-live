/**
 * Server Bootstrap for Tomato Live Backend
 * Connects to MongoDB and Redis, starts HTTP + Socket.IO server,
 * and handles graceful shutdown on SIGTERM/SIGINT.
 * @module server
 */

import "dotenv/config";
import mongoose from "mongoose";
import { io, server } from "./app.js";
import { validateProductionEnv } from "./config/env.config.js";
import { connectRedis, disconnectRedis } from "./config/redis.js";

const PORT = process.env.PORT || 3000;
const isProduction = process.env.NODE_ENV === "production";
const MONGODB_URI = isProduction
  ? process.env.MONGODB_URI
  : process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/tomato-live";

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}. Shutting down gracefully...`);

  await new Promise((resolve) => io.close(resolve));
  await new Promise((resolve) => server.close(resolve));
  await disconnectRedis().catch((err) => console.error("Redis disconnect error:", err.message));
  await mongoose.disconnect().catch((err) => console.error("MongoDB disconnect error:", err.message));

  process.exit(0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

async function startServer() {
  try {
    const validation = validateProductionEnv({ role: "api" });
    for (const warning of validation.warnings) {
      console.warn("Production config warning:", warning);
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  try {
    await mongoose.connect(MONGODB_URI);
    console.log("MongoDB connected");
  } catch (err) {
    console.error("MongoDB connection error:", err.message);
    process.exit(1);
  }

  if (process.env.REDIS_URL || isProduction) {
    try {
      await connectRedis(process.env.REDIS_URL);
      console.log("Redis connected");
    } catch (err) {
      console.error("Redis connection error:", err.message);
      if (isProduction) {
        await mongoose.disconnect().catch(() => {});
        process.exit(1);
      }
    }
  }

  server.listen(PORT, () => {
    console.log(`Server started on port ${PORT}`);
  });
}

startServer();
