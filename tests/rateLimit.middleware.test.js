/**
 * Bonus C — Production-Safe API Rate Limiting Tests.
 * Covers within-limit headers, 429 + Retry-After, independent client isolation,
 * Redis-backed counting, safe fail-open fallback on Redis errors, auth/location/support
 * integration, and confirming webhooks & eval endpoints are never rate-limited.
 */

import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { app } from "../src/app.js";
import {
  authRateLimiter,
  createRateLimiter,
  locationRateLimiter,
  supportRateLimiter,
} from "../src/middleware/rateLimit.middleware.js";

function buildMiniApp(limiter) {
  const mini = express();
  mini.use((req, _res, next) => {
    const mockUserId = req.get("X-Mock-User");
    if (mockUserId) req.user = { id: mockUserId };
    next();
  });
  mini.post("/limited", limiter, (_req, res) => res.status(200).json({ ok: true }));
  return mini;
}

describe("Bonus C: Production-Safe API Rate Limiting", () => {
  const origEnabled = process.env.RATE_LIMIT_ENABLED;
  const origAuthMax = process.env.RATE_LIMIT_AUTH_MAX;
  const origEvalFlag = process.env.ENABLE_EVAL_ENDPOINT;

  afterEach(() => {
    if (origEnabled === undefined) delete process.env.RATE_LIMIT_ENABLED;
    else process.env.RATE_LIMIT_ENABLED = origEnabled;

    if (origAuthMax === undefined) delete process.env.RATE_LIMIT_AUTH_MAX;
    else process.env.RATE_LIMIT_AUTH_MAX = origAuthMax;

    if (origEvalFlag === undefined) delete process.env.ENABLE_EVAL_ENDPOINT;
    else process.env.ENABLE_EVAL_ENDPOINT = origEvalFlag;

    authRateLimiter.resetMemoryStore();
    locationRateLimiter.resetMemoryStore();
    supportRateLimiter.resetMemoryStore();
  });

  it("allows requests within limit, sets X-RateLimit-* headers, and returns 429 with Retry-After when exceeded", async () => {
    const limiter = createRateLimiter({
      name: "test-basic",
      getMaxRequests: () => 2,
      getWindowSeconds: () => 60,
      getRedis: () => null,
    });
    const mini = buildMiniApp(limiter);

    const r1 = await request(mini).post("/limited").set("X-Mock-User", "u1");
    expect(r1.status).toBe(200);
    expect(r1.headers["x-ratelimit-limit"]).toBe("2");
    expect(r1.headers["x-ratelimit-remaining"]).toBe("1");
    expect(r1.headers["x-ratelimit-reset"]).toBeDefined();

    const r2 = await request(mini).post("/limited").set("X-Mock-User", "u1");
    expect(r2.status).toBe(200);
    expect(r2.headers["x-ratelimit-remaining"]).toBe("0");

    const r3 = await request(mini).post("/limited").set("X-Mock-User", "u1");
    expect(r3.status).toBe(429);
    expect(r3.body.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(r3.body.retryAfterSeconds).toBeGreaterThan(0);
    expect(Number(r3.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("isolates rate limits independently per client", async () => {
    const limiter = createRateLimiter({
      name: "test-isolation",
      getMaxRequests: () => 1,
      getWindowSeconds: () => 60,
      getRedis: () => null,
    });
    const mini = buildMiniApp(limiter);

    expect((await request(mini).post("/limited").set("X-Mock-User", "user-a")).status).toBe(200);
    expect((await request(mini).post("/limited").set("X-Mock-User", "user-a")).status).toBe(429);
    // Independent client is unaffected
    expect((await request(mini).post("/limited").set("X-Mock-User", "user-b")).status).toBe(200);
  });

  it("uses Redis INCR/PEXPIRE when available and fails safely to memory when Redis throws", async () => {
    const counts = new Map();
    let shouldFail = false;

    const fakeRedis = {
      isOpen: true,
      incr: async (key) => {
        if (shouldFail) throw new Error("Redis temporary error");
        const next = (counts.get(key) || 0) + 1;
        counts.set(key, next);
        return next;
      },
      pExpire: async () => 1,
      pTTL: async () => 45_000,
    };

    const limiter = createRateLimiter({
      name: "test-redis",
      getMaxRequests: () => 2,
      getWindowSeconds: () => 60,
      getRedis: () => fakeRedis,
    });
    const mini = buildMiniApp(limiter);

    expect((await request(mini).post("/limited").set("X-Mock-User", "redis-u")).status).toBe(200);
    expect((await request(mini).post("/limited").set("X-Mock-User", "redis-u")).status).toBe(200);
    expect((await request(mini).post("/limited").set("X-Mock-User", "redis-u")).status).toBe(429);

    // Simulate Redis error -> must fail open cleanly to memory fallback without 500
    shouldFail = true;
    const fallbackRes = await request(mini).post("/limited").set("X-Mock-User", "redis-fallback-u");
    expect(fallbackRes.status).toBe(200);
  });

  it("enforces RATE_LIMIT_AUTH_MAX on real POST /api/auth/login and honors RATE_LIMIT_ENABLED=false", async () => {
    process.env.RATE_LIMIT_AUTH_MAX = "2";

    const r1 = await request(app).post("/api/auth/login").send({});
    const r2 = await request(app).post("/api/auth/login").send({});
    const r3 = await request(app).post("/api/auth/login").send({});

    expect(r1.status).toBe(400); // validation runs normally inside limit
    expect(r2.status).toBe(400);
    expect(r3.status).toBe(429);
    expect(r3.body.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(r3.headers["retry-after"]).toBeDefined();

    // Disable flag bypasses cleanly
    process.env.RATE_LIMIT_ENABLED = "false";
    const bypassed = await request(app).post("/api/auth/login").send({});
    expect(bypassed.status).toBe(400);
  });

  it("keeps authentication active on location/support and never rate-limits payment webhooks or eval endpoints", async () => {
    process.env.ENABLE_EVAL_ENDPOINT = "false";

    // Auth still runs before location & support limiters
    expect((await request(app).post("/api/riders/000000000000000000000000/location").send({})).status).toBe(401);
    expect((await request(app).post("/api/support/ask").send({})).status).toBe(401);

    // Payment webhook must never return 429 even on bursts
    for (let i = 0; i < 20; i++) {
      const w = await request(app).post("/api/payments/webhook").send({});
      expect(w.status).not.toBe(429);
    }

    // Eval endpoint must never return 429
    for (let i = 0; i < 20; i++) {
      const e = await request(app).post("/api/eval/actors").send({});
      expect(e.status).toBe(404);
    }
  });
});
