/**
 * Centralized Redis client lifecycle manager.
 * Reuses a single connection across services and supports clean shutdown.
 * @module config/redis
 */

import { createClient } from "redis";

let redisClient = null;

/**
 * Returns the current Redis client instance (may be null if not connected yet).
 * @returns {import("redis").RedisClientType | null}
 */
export function getRedisClient() {
  return redisClient;
}

/**
 * Allows injecting a custom/mock Redis client (useful for automated tests).
 * @param {import("redis").RedisClientType | null} client
 */
export function setRedisClient(client) {
  redisClient = client;
}

/**
 * Connects to Redis using the configured URL (defaults to REDIS_URL env var).
 * @param {string} [url]
 * @returns {Promise<import("redis").RedisClientType>}
 */
export async function connectRedis(url = process.env.REDIS_URL) {
  if (!url) {
    const err = new Error("REDIS_URL environment variable is not configured");
    err.statusCode = 503;
    err.code = "REDIS_UNAVAILABLE";
    throw err;
  }

  if (redisClient?.isOpen) {
    return redisClient;
  }

  const client = createClient({ url });
  client.on("error", (err) => {
    console.error("Redis client error:", err.message);
  });

  await client.connect();
  redisClient = client;
  return client;
}

/**
 * Gracefully disconnects the active Redis client if open.
 */
export async function disconnectRedis() {
  if (redisClient?.isOpen) {
    await redisClient.quit();
  }
  redisClient = null;
}
