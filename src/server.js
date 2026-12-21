/**
 * Server Bootstrap for Tomato Live Backend
 * Connects to Redis and BullMQ, initializes Socket.IO, and starts the HTTP server.
 * @module server
 */

require("dotenv/config");
const app = require("./app");
const server = app.server;

// Connect to Redis (basic setup, full GEO and BullMQ handled in routes/services)
const { createClient } = require("redis");

async function connectRedis() {
  const client = createClient({ url: process.env.REDIS_URL || "redis://localhost:6379" });
  await client.connect();
  console.log("🔴 Redis connected");
  return client;
}

// Initialize Redis client (can be used by routes/services)
let redisClient;

connectRedis()
  .then((client) => {
    redisClient = client;
  })
  .catch((err) => {
    console.error("❌ Redis connection error:", err);
    // Don't exit - server can run without Redis for basic operations
  });

// Start server
server.listen();
console.log(`🚀 Server started on port ${process.env.PORT || 3000}`);
console.log(`📚 API docs available at http://localhost:${process.env.PORT || 3000}/docs`);