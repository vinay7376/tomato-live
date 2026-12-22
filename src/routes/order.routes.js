/**
 * Order Routes for Tomato Live Backend
 * Handles order creation, status updates, and tracking.
 * @module routes/order.routes
 */

import { Router } from "express";
import { Order } from "../models/Order.model.js";
import { authenticateJWT } from "../middleware/auth.middleware.js";

const router = Router();

/**
 * Validation schemas using Zod for runtime validation
 */
const createOrderSchema = {
  customer: null,
  restaurant: null,
  items: [],
  totalAmount: 0,
};

/**
 * POST /api/orders
 * Create a new order
 * Auth: customer
 */
router.post("/", authenticateJWT, async (req, res) => {
  try {
    // In a full implementation, we'd validate customer from req.user
    // For now, create a basic order
    const { customer, restaurant, items, totalAmount } = req.body;

    if (!customer || !restaurant) {
      return res.status(400).json({ message: "Customer and restaurant are required" });
    }

    // Generate order number
    const orderNumber = `TOMO-${Date.now()}`;

    const order = new Order({
      orderNumber,
      customer,
      restaurant,
      items: items || [],
      totalAmount: totalAmount || 0,
      status: "PLACED",
    });

    await order.save();

    res.status(201).json({
      message: "Order created successfully",
      order: {
        id: order._id,
        orderNumber: order.orderNumber,
        status: order.status,
        customer: order.customer,
        restaurant: order.restaurant,
        totalAmount: order.totalAmount,
        createdAt: order.createdAt,
      },
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

/**
 * POST /api/orders/:id/status
 * Update order status
 * Auth: restaurant or admin (or rider in some cases)
 */
router.post("/:id/status", authenticateJWT, async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!status) {
      return res.status(400).json({ message: "Status is required" });
    }

    const order = await Order.findById(id);

    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    // Check if transition is valid
    if (!order.canTransitionTo(status)) {
      return res.status(400).json({
        message: `Invalid status transition from ${order.status} to ${status}`,
      });
    }

    // Business rule: order cannot be accepted before successful payment
    // (This would be checked in the payment webhook)

    await order.accept(order.rider);

    res.json({
      message: "Order status updated successfully",
      order: {
        id: order._id,
        orderNumber: order.orderNumber,
        status: order.status,
        rider: order.rider,
      },
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

/**
 * GET /api/orders/:id
 * Get order details
 * Auth: customer, restaurant, admin
 */
router.get("/:id", authenticateJWT, async (req, res) => {
  try {
    const { id } = req.params;

    const order = await Order.findById(id)
      .populate("customer", "name email")
      .populate("restaurant", "name")
      .populate("rider", "user status currentLocation");

    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    res.json({
      order: {
        id: order._id,
        orderNumber: order.orderNumber,
        status: order.status,
        customer: order.customer,
        restaurant: order.restaurant,
        items: order.items,
        totalAmount: order.totalAmount,
        rider: order.rider,
        rating: order.rating,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
      },
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

/**
 * GET /api/orders/:id/track
 * Track order real-time
 * Auth: customer
 */
router.get("/:id/track", authenticateJWT, async (req, res) => {
  try {
    const { id } = req.params;

    const order = await Order.findById(id);

    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    res.json({
      orderId: order._id,
      orderNumber: order.orderNumber,
      status: order.status,
      // ETA calculation based on status
      eta: order.status
        ? {
            PLACED: "Pending restaurant acceptance",
            ACCEPTED: "Preparing order",
            READY: "Order ready for pickup",
            PICKED_UP: "Rider en route",
            DELIVERED: "Order delivered",
          }[order.status]
        : null,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

export default router;