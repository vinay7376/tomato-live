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
import { Server } from "socket.io";
import cors from "cors";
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

// Parse JSON bodies while preserving the exact raw bytes for HMAC webhook verification.
app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = Buffer.from(buf);
    },
  })
);

// CORS configuration
const corsOptions = {
  origin: process.env.CORS_ORIGIN || "http://localhost:5173",
  methods: ["GET", "POST", "PUT", "DELETE"],
  allowedHeaders: ["Content-Type", "Authorization", "Idempotency-Key", "X-Signature"],
  credentials: true,
};
app.use(cors(corsOptions));

// Root health check
app.get("/health", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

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

// Initialize authenticated Socket.IO server
const io = new Server(server, {
  cors: {
    origin: corsOptions.origin,
    methods: ["GET", "POST"],
  },
});
initTrackingSocket(io);

export { app, server, io };
export default app;
