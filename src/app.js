/**
 * Main Application Entry Point for Tomato Live Backend
 * Sets up Express app, CORS, raw-body capture, routes, Socket.IO, and error handlers.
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

const app = express();

// Parse JSON bodies and capture exact raw body for future webhook HMAC verification.
app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString("utf8");
    },
  })
);

// CORS configuration
const corsOptions = {
  origin: process.env.CORS_ORIGIN || "http://localhost:5173",
  methods: ["GET", "POST", "PUT", "DELETE"],
  allowedHeaders: ["Content-Type", "Authorization"],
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
app.use("/api/payments", authenticateJWT, paymentRoutes);
app.use("/api/eval", authenticateJWT, evaluationRoutes);

// 404 handler
app.use(notFoundHandler);

// Error handler (should be after all routes)
app.use(errorHandler);

const server = http.createServer(app);

// Initialize Socket.IO
const io = new Server(server, {
  cors: {
    origin: corsOptions.origin,
    methods: ["GET", "POST"],
  },
});

io.on("connection", (socket) => {
  console.log("Client connected:", socket.id);

  socket.on("join-order", (orderId) => {
    socket.join(`order:${orderId}`);
  });

  socket.on("leave-order", (orderId) => {
    socket.leave(`order:${orderId}`);
  });

  socket.on("disconnect", () => {
    console.log("Client disconnected:", socket.id);
  });
});

export { app, server, io };
export default app;
