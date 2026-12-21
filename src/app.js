/**
 * Main Application Entry Point for Tomato Live Backend
 * Sets up Express app, MongoDB connection, CORS, routes, and Socket.IO.
 * @module app
 */

require("dotenv/config");
const express = require("express");
const mongoose = require("mongoose");
const http = require("http");
const { Server } = require("socket.io");
const cors = require("cors");
const orderRoutes = require("./routes/order.routes");
const riderRoutes = require("./routes/rider.routes");
const authRoutes = require("./routes/auth.routes");
const supportRoutes = require("./routes/support.routes");
const paymentRoutes = require("./routes/payment.routes");
const evaluationRoutes = require("./routes/evaluation.routes");
const { errorHandler, notFoundHandler } = require("./middleware/error.middleware");
const { authenticateJWT } = require("./middleware/auth.middleware");

const app = express();

// Parse JSON bodies
app.use(express.json());

// CRITICAL: Capture raw body for webhook signature verification
// Must be set BEFORE express.json() processes the body
app.use((req, res, next) => {
  if (req.method === "POST" && req.headers["content-type"]?.includes("application/json")) {
    let data = "";
    req.on("data", (chunk) => { data += chunk; });
    req.on("end", () => {
      req.rawBody = data;
      next();
    });
  } else {
    next();
  }
});

// CORS configuration
const corsOptions = {
  origin: process.env.CORS_ORIGIN || "http://localhost:5173",
  methods: ["GET", "POST", "PUT", "DELETE"],
  allowedHeaders: ["Content-Type", "Authorization"],
  credentials: true,
};
app.use(cors(corsOptions));

// Connect to MongoDB
mongoose
  .connect(process.env.MONGODB_URI)
  .then(() => {
    console.log("✅ MongoDB connected");
  })
  .catch((err) => {
    console.error("❌ MongoDB connection error:", err);
    process.exit(1);
  });

// Root health check
app.get("/health", (req, res) => {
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

const PORT = process.env.PORT || 3000;

const server = http.createServer(app);

// Initialize Socket.IO
const io = new Server(server, {
  cors: {
    origin: corsOptions.origin,
    methods: ["GET", "POST"],
  },
});

let ioInstance = io;

io.on("connection", (socket) => {
  console.log("🔌 Client connected:", socket.id);

  // Join order tracking room
  socket.on("join-order", (orderId) => {
    socket.join(`order:${orderId}`);
    console.log(`📍 Socket ${socket.id} joined order ${orderId}`);
  });

  // Leave order tracking room
  socket.on("leave-order", (orderId) => {
    socket.leave(`order:${orderId}`);
  });

  // Handle disconnect
  socket.on("disconnect", () => {
    console.log("❌ Client disconnected:", socket.id);
  });
});

// Start server
server.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
  console.log(`📚 API docs available at http://localhost:${PORT}/docs`);
});

module.exports = app;
module.exports.server = server;
module.exports.io = io;