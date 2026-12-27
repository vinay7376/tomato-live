/**
 * Production-Safe Fixed-Window API Rate Limiting Middleware.
 *
 * Strategy:
 * - Uses existing `node-redis` singleton when connected (atomic `INCR` + `PEXPIRE`).
 * - Falls back cleanly to a bounded in-memory Map when Redis is unavailable or errors,
 *   failing open on Redis faults so transient outages never block legitimate traffic.
 * - Returns consistent HTTP 429 JSON responses with `Retry-After` and `X-RateLimit-*` headers.
 * - Deliberately NOT mounted on `/api/payments/webhook` or `/api/eval/actors` so payment
 *   retries and evaluator traffic are never blocked.
 * - Never logs secrets, tokens, passwords, or request bodies.
 *
 * @module middleware/rateLimit.middleware
 */

import { getRedisClient } from "../config/redis.js";

const DEFAULT_LIMITS = Object.freeze({
  auth: Object.freeze({ max: 15, windowSeconds: 60 }),
  location: Object.freeze({ max: 120, windowSeconds: 60 }),
  support: Object.freeze({ max: 30, windowSeconds: 60 }),
});

/**
 * Reads a positive integer env var or returns `fallback`.
 * @param {string} name
 * @param {number} fallback
 * @returns {number}
 */
function readPositiveIntEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const parsed = Number.parseInt(String(raw), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Checks whether rate limiting is currently enabled (`true` unless explicitly `"false"`).
 * @returns {boolean}
 */
export function isRateLimitEnabled() {
  return process.env.RATE_LIMIT_ENABLED !== "false";
}

/**
 * Creates a configurable fixed-window rate limiter middleware.
 *
 * @param {object} options
 * @param {string} options.name - Logical limiter bucket name (e.g. "auth", "location", "support").
 * @param {() => number} options.getMaxRequests - Returns current max requests per window.
 * @param {() => number} options.getWindowSeconds - Returns current window size in seconds.
 * @param {(req: import("express").Request) => string} [options.keyGenerator] - Derives client key safely.
 * @param {() => object | null} [options.getRedis] - Optional Redis client getter (for tests).
 * @returns {import("express").RequestHandler}
 */
export function createRateLimiter({
  name,
  getMaxRequests,
  getWindowSeconds,
  keyGenerator = (req) => req.user?.id || req.ip || "unknown",
  getRedis = getRedisClient,
}) {
  const memoryStore = new Map();
  let lastPruneAt = Date.now();

  const pruneExpired = (nowMs) => {
    if (nowMs - lastPruneAt < 30_000 && memoryStore.size < 5000) return;
    lastPruneAt = nowMs;
    for (const [k, entry] of memoryStore.entries()) {
      if (entry.resetAtMs <= nowMs) {
        memoryStore.delete(k);
      }
    }
  };

  const hitMemory = (bucketKey, windowMs, nowMs) => {
    pruneExpired(nowMs);
    const existing = memoryStore.get(bucketKey);
    if (!existing || existing.resetAtMs <= nowMs) {
      const entry = { count: 1, resetAtMs: nowMs + windowMs };
      memoryStore.set(bucketKey, entry);
      return entry;
    }
    existing.count += 1;
    return existing;
  };

  const hitRedis = async (redisKey, windowMs, nowMs) => {
    const client = getRedis?.();
    if (!client || client.isOpen === false) return null;

    const count = await client.incr(redisKey);
    let ttlMs = windowMs;

    if (count === 1) {
      await client.pExpire(redisKey, windowMs);
    } else if (typeof client.pTTL === "function") {
      const remaining = await client.pTTL(redisKey);
      if (remaining > 0) {
        ttlMs = remaining;
      } else {
        await client.pExpire(redisKey, windowMs);
      }
    }

    return { count, resetAtMs: nowMs + ttlMs };
  };

  const middleware = async (req, res, next) => {
    if (!isRateLimitEnabled()) {
      return next();
    }

    const max = getMaxRequests();
    const windowSeconds = getWindowSeconds();
    const windowMs = windowSeconds * 1000;
    const nowMs = Date.now();
    const clientKey = String(keyGenerator(req) || "unknown");
    const bucketKey = `ratelimit:${name}:${clientKey}`;

    let result = null;
    try {
      result = await hitRedis(bucketKey, windowMs, nowMs);
    } catch {
      // Fail safely to in-memory limiter if Redis errors (never block legit traffic on Redis fault).
      result = null;
    }

    if (!result) {
      result = hitMemory(bucketKey, windowMs, nowMs);
    }

    const remaining = Math.max(0, max - result.count);
    const retryAfterSeconds = Math.max(1, Math.ceil((result.resetAtMs - nowMs) / 1000));
    const resetEpochSeconds = Math.ceil(result.resetAtMs / 1000);

    res.setHeader("X-RateLimit-Limit", String(max));
    res.setHeader("X-RateLimit-Remaining", String(remaining));
    res.setHeader("X-RateLimit-Reset", String(resetEpochSeconds));

    if (result.count > max) {
      res.setHeader("Retry-After", String(retryAfterSeconds));
      return res.status(429).json({
        message: "Too many requests. Please try again later.",
        code: "RATE_LIMIT_EXCEEDED",
        retryAfterSeconds,
      });
    }

    return next();
  };

  // Expose reset helper for isolated testing without touching production state.
  middleware.resetMemoryStore = () => memoryStore.clear();
  return middleware;
}

/** Stricter IP-based limiter for authentication endpoints (`/register`, `/login`). */
export const authRateLimiter = createRateLimiter({
  name: "auth",
  getMaxRequests: () => readPositiveIntEnv("RATE_LIMIT_AUTH_MAX", DEFAULT_LIMITS.auth.max),
  getWindowSeconds: () =>
    readPositiveIntEnv("RATE_LIMIT_AUTH_WINDOW_SECONDS", DEFAULT_LIMITS.auth.windowSeconds),
  keyGenerator: (req) => req.ip || "unknown",
});

/** Generous per-rider limiter for GPS updates (`POST /api/riders/:id/location`). */
export const locationRateLimiter = createRateLimiter({
  name: "location",
  getMaxRequests: () =>
    readPositiveIntEnv("RATE_LIMIT_LOCATION_MAX", DEFAULT_LIMITS.location.max),
  getWindowSeconds: () =>
    readPositiveIntEnv("RATE_LIMIT_LOCATION_WINDOW_SECONDS", DEFAULT_LIMITS.location.windowSeconds),
  keyGenerator: (req) => req.user?.id || req.ip || "unknown",
});

/** Abuse-protection per-user limiter for AI support (`POST /api/support/ask`). */
export const supportRateLimiter = createRateLimiter({
  name: "support",
  getMaxRequests: () =>
    readPositiveIntEnv("RATE_LIMIT_SUPPORT_MAX", DEFAULT_LIMITS.support.max),
  getWindowSeconds: () =>
    readPositiveIntEnv("RATE_LIMIT_SUPPORT_WINDOW_SECONDS", DEFAULT_LIMITS.support.windowSeconds),
  keyGenerator: (req) => req.user?.id || req.ip || "unknown",
});
