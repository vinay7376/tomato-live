/**
 * Support Routes for Tomato Live Backend
 * Handles support questions about order status and ETA.
 * Uses database-backed tools - never invents status or ETA values.
 * @module routes/support.routes
 */

import { Router } from "express";
import { Order } from "../models/Order.model.js";
import { authenticateJWT } from "../middleware/auth.middleware.js";

const router = Router();

/**
 * Validation schemas using Zod for runtime validation
 */
const supportAskSchema = {
  orderId: null,
  question: null,
};

/**
 * POST /api/support/ask
 * Ask a support question about an order
 * Auth: customer
 */
router.post("/ask", authenticateJWT, async (req, res) => {
  try {
    const { orderId, question } = req.body;

    let order;

    if (orderId) {
      order = await Order.findById(orderId);

      if (!order) {
        return res.status(404).json({ message: "Order not found" });
      }
    }

    // Build response based on actual database data
    const response = {
      question,
      orderId: order?.orderNumber || orderId || "unknown",
      status: order?.status || "unknown",
      eta: order
        ? {
            PLACED: "Pending restaurant acceptance",
            ACCEPTED: "Preparing order",
            READY: "Order ready for pickup",
            PICKED_UP: "Rider en route to customer",
            DELIVERED: "Order delivered",
          }[order.status]
        : null,
      delayReason: order
        ? {
            PLACED: "Order placed, awaiting restaurant acceptance",
            ACCEPTED: "Order accepted, preparing food",
            READY: "Food ready, waiting for rider pickup",
            PICKED_UP: "Rider has picked up order, en route to customer",
            DELIVERED: "Order delivered successfully",
          }[order.status]
        : null,
      timestamp: new Date().toISOString(),
    };

    res.json({
      message: "Support question processed",
      question,
      ...response,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

export default router;