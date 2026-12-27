/**
 * Phase 9.2 + 9.2.1 — Production Hardening & Review-Fix Tests.
 * Covers MongoDB/Redis URL validation (including multi-host & SRV), CORS origin normalization
 * and rejection (HTTP + Socket.IO), TRUST_PROXY strict validation, GET /health vs GET /ready
 * (including Redis ping timeout and MongoDB disconnect), and fail-fast API/worker startup cleanup.
 */

import { spawn } from "child_process";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import { Server as SocketIOServer } from "socket.io";
import { io as createSocketClient } from "socket.io-client";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { app } from "../src/app.js";
import {
  CANONICAL_PRODUCTION_ORIGINS,
  createCorsOriginHandler,
  getCanonicalProductionOrigins,
  normalizeHttpOrigin,
  parseCorsOrigins,
  parseTrustProxy,
  validateMongoUri,
  validateProductionEnv,
} from "../src/config/env.config.js";
import { setRedisClient } from "../src/config/redis.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const TEST_MONGODB_URI = "mongodb://127.0.0.1:27017/tomato_live_p92_test";

function runNodeScriptExpectExit(relScript, extraEnv, timeoutMs = 12_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(PROJECT_ROOT, relScript)], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let stdout = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${relScript} timed out`));
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe("Phase 9.2 + 9.2.1: Production Hardening", () => {
  beforeAll(async () => {
    await mongoose.connect(TEST_MONGODB_URI);
  });

  afterEach(() => {
    setRedisClient(null);
  });

  afterAll(async () => {
    setRedisClient(null);
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase().catch(() => {});
      await mongoose.disconnect().catch(() => {});
    }
  });

  it("accepts canonical production Swagger origin & configured origins while rejecting untrusted origins", () => {
    const canonical = getCanonicalProductionOrigins({
      RENDER_EXTERNAL_URL: "https://custom-service.onrender.com",
    });
    expect(canonical).toContain(CANONICAL_PRODUCTION_ORIGINS[0]);
    expect(canonical).toContain("https://custom-service.onrender.com");

    const handler = createCorsOriginHandler("https://frontend.tomato-live.example", {
      isProduction: true,
      extraOrigins: canonical,
    });

    const check = (origin) =>
      new Promise((resolve) => {
        handler(origin, (err, allow) => resolve({ err, allow }));
      });

    return Promise.all([
      check("https://tomato-live-3k5z.onrender.com"),
      check("https://custom-service.onrender.com"),
      check("https://frontend.tomato-live.example"),
      check("https://evil.example.com"),
      check("https://other-app.onrender.com"),
      check(undefined),
    ]).then(([selfRes, renderRes, feRes, evilRes, otherRes, noOriginRes]) => {
      expect(selfRes.err).toBeNull();
      expect(selfRes.allow).toBe(true);
      expect(renderRes.err).toBeNull();
      expect(renderRes.allow).toBe(true);
      expect(feRes.err).toBeNull();
      expect(feRes.allow).toBe(true);
      expect(evilRes.err).toMatchObject({ statusCode: 403, code: "CORS_ORIGIN_DENIED" });
      expect(otherRes.err).toMatchObject({ statusCode: 403, code: "CORS_ORIGIN_DENIED" });
      expect(noOriginRes.err).toBeNull();
      expect(noOriginRes.allow).toBe(true);
    });
  });

  it("supports OPTIONS preflight for trusted origins while keeping auth enforced on POST /api/orders", async () => {
    const preflight = await request(app)
      .options("/api/orders")
      .set("Origin", "http://localhost:3000")
      .set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "Content-Type,Authorization");
    expect([200, 204]).toContain(preflight.status);
    expect(preflight.headers["access-control-allow-origin"]).toBe("http://localhost:3000");

    // Auth remains strictly enforced after CORS.
    const unauth = await request(app)
      .post("/api/orders")
      .set("Origin", "http://localhost:3000")
      .send({ restaurantId: new mongoose.Types.ObjectId().toString(), items: [] });
    expect(unauth.status).toBe(401);
  });

  it("skips strict validation outside production", () => {
    expect(validateProductionEnv({ role: "api", env: { NODE_ENV: "development" } })).toEqual({
      ok: true,
      skipped: true,
      warnings: [],
    });
  });

  it("H1: validates MongoDB URI schemes, multi-host seed lists, SRV, and rejects localhost/malformed URIs", () => {
    expect(validateMongoUri("mongodb://localhost")).toMatchObject({ ok: true, hasLocalhost: true });
    expect(validateMongoUri("mongodb://host1:27017,localhost:27017/db")).toMatchObject({
      ok: true,
      hasLocalhost: true,
    });
    expect(validateMongoUri("mongodb://host1.example.com:27017,host2.example.com:27017/tomato")).toMatchObject({
      ok: true,
      hasLocalhost: false,
    });
    expect(validateMongoUri("mongodb+srv://user:pass@cluster0.example.net/tomato?retryWrites=true")).toMatchObject({
      ok: true,
      hasLocalhost: false,
    });
    expect(validateMongoUri("not-a-valid-mongo-uri").ok).toBe(false);
    expect(validateMongoUri("http://cluster.example.com/db").ok).toBe(false);
    expect(validateMongoUri("mongodb+srv://h1.example.com,h2.example.com/db").ok).toBe(false);

    const baseProd = {
      NODE_ENV: "production",
      REDIS_URL: "rediss://redis.example.com:6379",
      JWT_SECRET: "strong_prod_secret",
      WEBHOOK_SECRET: "whsec_prod_secret",
      CORS_ORIGIN: "https://app.tomato-live.example",
    };

    expect(() =>
      validateProductionEnv({
        role: "api",
        env: { ...baseProd, MONGODB_URI: "mongodb://host1:27017,localhost:27017/db" },
      })
    ).toThrow(/MONGODB_URI must not point to localhost/);

    expect(() =>
      validateProductionEnv({
        role: "api",
        env: { ...baseProd, MONGODB_URI: "garbage-uri-with-secret-pass" },
      })
    ).toThrow(/MONGODB_URI must use mongodb:\/\//);

    expect(
      validateProductionEnv({
        role: "api",
        env: {
          ...baseProd,
          MONGODB_URI: "mongodb://node1.example.com:27017,node2.example.com:27017/tomato",
        },
      }).ok
    ).toBe(true);

    expect(
      validateProductionEnv({
        role: "api",
        env: { ...baseProd, MONGODB_URI: "mongodb+srv://cluster.example.com/tomato" },
      }).ok
    ).toBe(true);
  });

  it("rejects missing required env vars in production without leaking secrets", () => {
    const secretProbe = "super_secret_probe_value_do_not_leak";
    let caught;
    try {
      validateProductionEnv({
        role: "api",
        env: {
          NODE_ENV: "production",
          JWT_SECRET: secretProbe,
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeDefined();
    expect(caught.code).toBe("INVALID_ENV_CONFIG");
    expect(caught.message).toContain("MONGODB_URI");
    expect(caught.message).toContain("REDIS_URL");
    expect(caught.message).toContain("WEBHOOK_SECRET");
    expect(caught.message).toContain("CORS_ORIGIN");
    expect(caught.message).not.toContain(secretProbe);
  });

  it("M3 + L1: validates and normalizes CORS_ORIGIN entries and rejects invalid/localhost/wildcard", () => {
    expect(normalizeHttpOrigin("https://app.example.com/")).toMatchObject({
      ok: true,
      origin: "https://app.example.com",
      isLocalhost: false,
    });
    expect(normalizeHttpOrigin("https://app.example.com/api").ok).toBe(false);
    expect(normalizeHttpOrigin("https://user:pass@app.example.com").ok).toBe(false);
    expect(normalizeHttpOrigin("ftp://app.example.com").ok).toBe(false);
    expect(normalizeHttpOrigin("not-a-url").ok).toBe(false);
    expect(normalizeHttpOrigin("*").ok).toBe(false);

    expect(
      parseCorsOrigins("https://app.example.com/, https://ops.example.com", { isProduction: true })
    ).toEqual(["https://app.example.com", "https://ops.example.com"]);

    const baseProd = {
      NODE_ENV: "production",
      MONGODB_URI: "mongodb+srv://cluster.example.com/tomato",
      REDIS_URL: "rediss://redis.example.com:6379",
      JWT_SECRET: "strong_prod_secret",
      WEBHOOK_SECRET: "whsec_prod_secret",
    };

    for (const badOrigin of [
      "*",
      "http://localhost:3000",
      "not-a-url",
      "https://app.example.com/subpath",
      "https://user:pass@app.example.com",
      "ws://app.example.com",
    ]) {
      expect(() =>
        validateProductionEnv({ role: "api", env: { ...baseProd, CORS_ORIGIN: badOrigin } })
      ).toThrow(/CORS_ORIGIN/);
    }
  });

  it("M3: parses valid TRUST_PROXY values and throws on unbounded true or malformed strings", () => {
    expect(parseTrustProxy(undefined)).toBe(false);
    expect(parseTrustProxy("")).toBe(false);
    expect(parseTrustProxy("false")).toBe(false);
    expect(parseTrustProxy("0")).toBe(false);
    expect(parseTrustProxy("1")).toBe(1);
    expect(parseTrustProxy("loopback")).toBe("loopback");
    expect(parseTrustProxy("linklocal, uniquelocal")).toBe("linklocal, uniquelocal");
    expect(parseTrustProxy("10.0.0.1, 192.168.0.0/16")).toBe("10.0.0.1, 192.168.0.0/16");

    expect(() => parseTrustProxy("true")).toThrow(/unbounded/);
    expect(() => parseTrustProxy("invalid-junk")).toThrow(/TRUST_PROXY/);
    expect(() => parseTrustProxy("999.999.999.999")).toThrow(/TRUST_PROXY/);
    expect(() => parseTrustProxy("10.0.0.0/99")).toThrow(/TRUST_PROXY/);

    expect(() =>
      validateProductionEnv({
        role: "api",
        env: {
          NODE_ENV: "production",
          MONGODB_URI: "mongodb+srv://cluster.example.com/tomato",
          REDIS_URL: "rediss://redis.example.com:6379",
          JWT_SECRET: "strong_prod_secret",
          WEBHOOK_SECRET: "whsec_prod_secret",
          CORS_ORIGIN: "https://app.example.com",
          TRUST_PROXY: "invalid-proxy",
        },
      })
    ).toThrow(/TRUST_PROXY/);
  });

  it("L2: enforces HTTP CORS allowed (200), origin-less (200), and rejected origin (403)", async () => {
    const allowedOrigin = "http://localhost:5173"; // default dev allow-list in src/app.js

    const okOriginRes = await request(app).get("/health").set("Origin", allowedOrigin);
    expect(okOriginRes.status).toBe(200);
    expect(okOriginRes.headers["access-control-allow-origin"]).toBe(allowedOrigin);

    const originlessRes = await request(app).get("/health");
    expect(originlessRes.status).toBe(200);

    const deniedRes = await request(app).get("/health").set("Origin", "https://evil.example.com");
    expect(deniedRes.status).toBe(403);
    expect(deniedRes.body.code).toBe("CORS_ORIGIN_DENIED");
  });

  it("L2: rejects disallowed Origin in Socket.IO CORS handler", async () => {
    const srv = http.createServer();
    const io = new SocketIOServer(srv, {
      cors: {
        origin: createCorsOriginHandler("https://allowed.example.com", { isProduction: true }),
        methods: ["GET", "POST"],
        credentials: true,
      },
    });

    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = srv.address().port;

    const client = createSocketClient(`http://127.0.0.1:${port}`, {
      transports: ["polling"],
      reconnection: false,
      extraHeaders: { Origin: "https://evil.example.com" },
    });

    const err = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(new Error("timeout")), 4000);
      client.on("connect_error", (e) => {
        clearTimeout(t);
        resolve(e);
      });
      client.on("connect", () => {
        clearTimeout(t);
        resolve(null);
      });
    });

    expect(err).not.toBeNull();
    client.disconnect();
    await new Promise((resolve) => io.close(resolve));
    await new Promise((resolve) => srv.close(resolve));
  });

  it("returns 200 on GET /health with security headers even when Redis is unavailable", async () => {
    setRedisClient(null);
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(res.headers["x-powered-by"]).toBeUndefined();
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["cross-origin-resource-policy"]).toBe("same-origin");
  });

  it("M1 + L2: returns 503 on GET /ready when Redis missing, fails, hangs (1500ms timeout), or MongoDB disconnected", async () => {
    // Missing Redis
    setRedisClient(null);
    const downRes = await request(app).get("/ready");
    expect(downRes.status).toBe(503);
    expect(downRes.body).toMatchObject({
      status: "not_ready",
      checks: { mongodb: "up", redis: "down" },
    });

    // Failing Redis ping must not leak error message or connection details
    setRedisClient({
      isOpen: true,
      ping: async () => {
        throw new Error("ECONNREFUSED rediss://secret:pass@host");
      },
    });
    const pingFailRes = await request(app).get("/ready");
    expect(pingFailRes.status).toBe(503);
    expect(JSON.stringify(pingFailRes.body)).not.toContain("secret:pass");

    // Hanging Redis ping must time out in ~1500ms and return 503 redis: "down"
    const t0 = Date.now();
    setRedisClient({
      isOpen: true,
      ping: () => new Promise(() => {}), // never resolves
    });
    const timeoutRes = await request(app).get("/ready");
    const elapsed = Date.now() - t0;
    expect(timeoutRes.status).toBe(503);
    expect(timeoutRes.body.checks.redis).toBe("down");
    expect(elapsed).toBeLessThan(3500);

    // Healthy Redis + MongoDB
    setRedisClient({
      isOpen: true,
      ping: async () => "PONG",
    });
    const okRes = await request(app).get("/ready");
    expect(okRes.status).toBe(200);
    expect(okRes.body).toMatchObject({
      status: "ready",
      checks: { mongodb: "up", redis: "up" },
    });

    // Disconnected MongoDB -> 503 with mongodb: "down"
    await mongoose.disconnect();
    const mongoDownRes = await request(app).get("/ready");
    expect(mongoDownRes.status).toBe(503);
    expect(mongoDownRes.body).toMatchObject({
      status: "not_ready",
      checks: { mongodb: "down", redis: "up" },
    });
    await mongoose.connect(TEST_MONGODB_URI);
  }, 15_000);

  it("M2: fails fast on API and worker startup when production config is missing or Redis fails after Mongo connects", async () => {
    const emptyProdEnv = {
      NODE_ENV: "production",
      MONGODB_URI: "",
      REDIS_URL: "",
      JWT_SECRET: "",
      WEBHOOK_SECRET: "",
      CORS_ORIGIN: "",
    };

    const [apiExit, workerExit] = await Promise.all([
      runNodeScriptExpectExit("src/server.js", emptyProdEnv),
      runNodeScriptExpectExit("src/workers/dispatch.worker.js", emptyProdEnv),
    ]);

    expect(apiExit.code).toBe(1);
    expect(apiExit.stderr).toContain("Invalid production configuration");
    expect(workerExit.code).toBe(1);
    expect(workerExit.stderr).toContain("Invalid production configuration");

    // Non-production worker with reachable MongoDB and unreachable Redis port must exit non-zero cleanly
    const workerRedisFail = await runNodeScriptExpectExit("src/workers/dispatch.worker.js", {
      NODE_ENV: "test",
      MONGODB_URI: TEST_MONGODB_URI,
      REDIS_URL: "redis://127.0.0.1:6399",
    });
    expect(workerRedisFail.code).toBe(1);
    expect(workerRedisFail.stdout).toContain("Worker MongoDB connected");
  }, 20_000);
});
