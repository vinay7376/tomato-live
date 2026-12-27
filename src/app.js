/**
 * Main Application Entry Point for Tomato Live Backend
 * Sets up Express app, CORS, raw-body capture, routes, Socket.IO tracking, and error handlers.
 * Connection startup and server.listen() live in src/server.js so this app can be
 * imported cleanly by tests without side effects.
 * @module app
 */

import "dotenv/config";
import express from "express";
import http from "http";
import mongoose from "mongoose";
import { Server } from "socket.io";
import cors from "cors";
import swaggerUi from "swagger-ui-express";
import {
  createCorsOriginHandler,
  getCanonicalProductionOrigins,
  parseTrustProxy,
} from "./config/env.config.js";
import { getRedisClient } from "./config/redis.js";
import { openApiSpec } from "./docs/openapi.js";
import orderRoutes from "./routes/order.routes.js";
import riderRoutes from "./routes/rider.routes.js";
import authRoutes from "./routes/auth.routes.js";
import supportRoutes from "./routes/support.routes.js";
import paymentRoutes from "./routes/payment.routes.js";
import evaluationRoutes from "./routes/evaluation.routes.js";
import { errorHandler, notFoundHandler } from "./middleware/error.middleware.js";
import { authenticateJWT } from "./middleware/auth.middleware.js";
import { initTrackingSocket } from "./sockets/tracking.socket.js";

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", parseTrustProxy(process.env.TRUST_PROXY));

// Lightweight production security headers (no extra dependency).
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-XSS-Protection", "0");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  next();
});

// Parse JSON bodies while preserving the exact raw bytes for HMAC webhook verification.
app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = Buffer.from(buf);
    },
  })
);

// Unified CORS configuration shared by Express and Socket.IO.
// In production, also allow the service's own canonical origin (Swagger UI same-origin POSTs).
const extraCorsOrigins =
  process.env.NODE_ENV === "production" ? getCanonicalProductionOrigins() : [];
const corsOriginHandler = createCorsOriginHandler(process.env.CORS_ORIGIN, {
  extraOrigins: extraCorsOrigins,
});
const corsOptions = {
  origin: corsOriginHandler,
  methods: ["GET", "POST", "PUT", "DELETE"],
  allowedHeaders: ["Content-Type", "Authorization", "Idempotency-Key", "X-Signature"],
  credentials: true,
};
app.use(cors(corsOptions));

// Root service discovery endpoint
app.get("/", (_req, res) => {
  res.status(200).json({
    name: "Tomato Live API",
    status: "running",
    description: "Food delivery order dispatch and live tracking backend",
    documentation: "/docs/",
    health: "/health",
    readiness: "/ready",
    openapi: "/openapi.json",
  });
});

// Root liveness probe (lightweight — does not query external dependencies).
app.get("/health", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

// Readiness probe — returns 200 only when MongoDB and Redis are connected and ready.
// Uses a bounded 1500ms timeout around Redis ping so stalled sockets never hang probes.
// Never exposes connection strings, credentials, or internal error messages.
const READY_PING_TIMEOUT_MS = 1500;

async function pingRedisWithTimeout(client, timeoutMs = READY_PING_TIMEOUT_MS) {
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(() => client.ping()),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("REDIS_PING_TIMEOUT")), timeoutMs);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

app.get("/ready", async (_req, res) => {
  const mongoUp = mongoose.connection.readyState === 1;
  let redisUp = false;

  const client = getRedisClient();
  if (client && client.isOpen === true) {
    redisUp =
      typeof client.ping === "function" ? await pingRedisWithTimeout(client) : true;
  }

  const ready = mongoUp && redisUp;
  return res.status(ready ? 200 : 503).json({
    status: ready ? "ready" : "not_ready",
    checks: {
      mongodb: mongoUp ? "up" : "down",
      redis: redisUp ? "up" : "down",
    },
    timestamp: new Date().toISOString(),
  });
});

// OpenAPI 3.0.3 JSON specification & interactive Swagger UI
app.get("/openapi.json", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  return res.status(200).json(openApiSpec);
});
app.use(
  "/docs",
  swaggerUi.serve,
  swaggerUi.setup(openApiSpec, {
    customSiteTitle: "Tomato Live API Docs",
    swaggerOptions: {
      persistAuthorization: true,
    },
  })
);

// API routes
app.use("/api/auth", authRoutes);
app.use("/api/orders", authenticateJWT, orderRoutes);
app.use("/api/riders", authenticateJWT, riderRoutes);
app.use("/api/support", authenticateJWT, supportRoutes);
// Payment webhook authenticates via HMAC-SHA256 (X-Signature), not user JWT.
app.use("/api/payments", paymentRoutes);
// Eval routes handle their own guards (`POST /actors` uses ENABLE_EVAL_ENDPOINT flag;
// legacy `POST /` keeps authenticateJWT + admin check).
app.use("/api/eval", evaluationRoutes);

// 404 handler
app.use(notFoundHandler);

// Error handler (should be after all routes)
app.use(errorHandler);

const server = http.createServer(app);

// Initialize authenticated Socket.IO server sharing the same CORS policy.
const io = new Server(server, {
  cors: {
    origin: corsOriginHandler,
    methods: ["GET", "POST"],
    credentials: true,
  },
});
initTrackingSocket(io);

export { app, server, io };
export default app;
