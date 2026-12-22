/**
 * Server Bootstrap for Tomato Live Backend
 * Connects to MongoDB (and Redis optionally), then starts the HTTP + Socket.IO server.
 * @module server
 */

import "dotenv/config";
import mongoose from "mongoose";
import { createClient } from "redis";
import { server } from "./app.js";

const PORT = process.env.PORT || 3000;
const MONGODB_URI = process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/tomato-live";

async function startServer() {
  try {
    await mongoose.connect(MONGODB_URI);
    console.log("MongoDB connected");
  } catch (err) {
    console.error("MongoDB connection error:", err.message);
    process.exit(1);
  }

  // Optional Redis bootstrap (full GEO/BullMQ features belong to later phases).
  if (process.env.REDIS_URL) {
    try {
      const client = createClient({ url: process.env.REDIS_URL });
      client.on("error", (err) => console.error("Redis client error:", err.message));
      await client.connect();
      console.log("Redis connected");
    } catch (err) {
      console.error("Redis connection error:", err.message);
    }
  }

  server.listen(PORT, () => {
    console.log(`Server started on port ${PORT}`);
  });
}

startServer();
