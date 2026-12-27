/**
 * Order Routes for Tomato Live Backend
 * Handles order creation (with idempotency), state machine status transitions,
 * cancellation rules, and ownership-checked order retrieval.
 * @module routes/order.routes
 */

import crypto from "crypto";
import mongoose from "mongoose";
import { Router } from "express";
import { DispatchStatus, Order, OrderStatus, PaymentStatus } from "../models/Order.model.js";
import { Rider } from "../models/Rider.model.js";
import { User, UserRole } from "../models/User.model.js";
import { authenticateJWT, isCustomer } from "../middleware/auth.middleware.js";
import { releaseRiderCapacity, triggerOrderDispatch } from "../services/dispatch.service.js";
import { buildTrackingSnapshot, emitOrderStatusUpdate } from "../sockets/tracking.socket.js";
import {
  calculateOrderTotal,
  createOrderSchema,
  formatZodErrors,
  idempotencyKeySchema,
  updateOrderStatusSchema,
} from "../utils/order.validation.js";

const router = Router();

/**
 * Generates a collision-resistant human-readable order number.
 * @returns {string}
 */
function generateOrderNumber() {
  return `TOMO-${crypto.randomBytes(6).toString("hex").toUpperCase()}`;
}

/**
 * Returns a consistent safe JSON representation of an Order document.
 * @param {object} order
 * @returns {object}
 */
function serializeOrder(order) {
  const data = typeof order.toJSON === "function" ? order.toJSON() : order;
  const serialized = {
    id: (data._id || data.id).toString(),
    orderNumber: data.orderNumber,
    status: data.status,
    paymentStatus: data.paymentStatus,
    customer: data.customer,
    restaurant: data.restaurant,
    rider: data.rider ?? null,
    items: data.items,
    totalAmount: data.totalAmount,
    total: data.totalAmount,
    dispatchStatus: data.dispatchStatus ?? DispatchStatus.NONE,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  };

  if (data.pickupLocation) serialized.pickupLocation = data.pickupLocation;
  if (data.dispatchFailureReason) serialized.dispatchFailureReason = data.dispatchFailureReason;

  if (data.cancellationReason) serialized.cancellationReason = data.cancellationReason;
  if (data.cancelledBy) serialized.cancelledBy = data.cancelledBy;
  if (data.cancelledAt) serialized.cancelledAt = data.cancelledAt;
  if (data.rating !== undefined) serialized.rating = data.rating;
  if (data.review !== undefined) serialized.review = data.review;

  return serialized;
}

/**
 * Extracts a string ID from either a raw ObjectId/string or a populated document.
 * @param {any} ref
 * @returns {string | null}
 */
function extractRefId(ref) {
  if (!ref) return null;
  if (typeof ref === "string") return ref;
  if (ref._id) return ref._id.toString();
  if (typeof ref.toString === "function") return ref.toString();
  return null;
}

/**
 * Resolves the User ID linked to the order's assigned Rider document, if any.
 * @param {any} riderRef
 * @returns {Promise<string | null>}
 */
async function getAssignedRiderUserId(riderRef) {
  if (!riderRef) return null;
  if (typeof riderRef === "object" && riderRef.user) {
    return extractRefId(riderRef.user);
  }
  const riderId = extractRefId(riderRef);
  if (!riderId || !mongoose.isValidObjectId(riderId)) return null;
  const rider = await Rider.findById(riderId).select("user");
  return rider ? extractRefId(rider.user) : null;
}

/**
 * Checks whether `user` is permitted to perform `nextStatus` on `order`.
 * @param {object} order
 * @param {string} nextStatus
 * @param {object} user
 * @param {string | null} assignedRiderUserId
 * @returns {boolean}
 */
function canPerformTransition(order, nextStatus, user, assignedRiderUserId) {
  const isOwnerCustomer = extractRefId(order.customer) === user.id;
  const isOwnerRestaurant = extractRefId(order.restaurant) === user.id;
  const isAssignedRider = assignedRiderUserId !== null && assignedRiderUserId === user.id;

  if (nextStatus === OrderStatus.CANCELLED) {
    return (
      user.role === UserRole.ADMIN ||
      (user.role === UserRole.CUSTOMER && isOwnerCustomer) ||
      (user.role === UserRole.RESTAURANT && isOwnerRestaurant)
    );
  }

  if (nextStatus === OrderStatus.ACCEPTED || nextStatus === OrderStatus.READY) {
    return user.role === UserRole.RESTAURANT && isOwnerRestaurant;
  }

  if (nextStatus === OrderStatus.PICKED_UP || nextStatus === OrderStatus.DELIVERED) {
    return user.role === UserRole.RIDER && isAssignedRider;
  }

  return false;
}

/**
 * Checks whether `user` is permitted to view `order` (prevents IDOR).
 * @param {object} order
 * @param {object} user
 * @param {string | null} assignedRiderUserId
 * @returns {boolean}
 */
function canViewOrder(order, user, assignedRiderUserId) {
  if (user.role === UserRole.ADMIN) return true;
  if (user.role === UserRole.CUSTOMER) return extractRefId(order.customer) === user.id;
  if (user.role === UserRole.RESTAURANT) return extractRefId(order.restaurant) === user.id;
  if (user.role === UserRole.RIDER) {
    return assignedRiderUserId !== null && assignedRiderUserId === user.id;
  }
  return false;
}

/**
 * POST /api/orders
 * Creates a new order for the authenticated customer.
 * Supports atomic idempotency via the optional `Idempotency-Key` header.
 * Totals are always computed server-side from line items.
 */
router.post("/", authenticateJWT, isCustomer, async (req, res, next) => {
  try {
    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Validation failed",
        code: "VALIDATION_ERROR",
        errors: formatZodErrors(parsed.error),
      });
    }

    const rawIdempotencyKey = req.get("Idempotency-Key");
    let idempotencyKey;
    if (rawIdempotencyKey !== undefined) {
      const keyResult = idempotencyKeySchema.safeParse(rawIdempotencyKey);
      if (!keyResult.success) {
        return res.status(400).json({
          message: "Invalid Idempotency-Key header",
          code: "INVALID_IDEMPOTENCY_KEY",
          errors: formatZodErrors(keyResult.error),
        });
      }
      idempotencyKey = keyResult.data;

      const existing = await Order.findOne({ customer: req.user.id, idempotencyKey });
      if (existing) {
        return res.status(200).json({
          message: "Order already created (idempotent replay)",
          idempotentReplay: true,
          order: serializeOrder(existing),
        });
      }
    }

    const { restaurantId, items, pickupLocation } = parsed.data;

    const restaurant = await User.findOne({
      _id: restaurantId,
      role: UserRole.RESTAURANT,
      isActive: true,
    });
    if (!restaurant) {
      return res.status(404).json({
        message: "Restaurant not found or inactive",
        code: "RESTAURANT_NOT_FOUND",
      });
    }

    // Server-side calculation guarantees client-supplied totals are never trusted.
    const totalAmount = calculateOrderTotal(items);

    const order = await Order.create({
      orderNumber: generateOrderNumber(),
      customer: req.user.id,
      restaurant: restaurant._id,
      items,
      totalAmount,
      status: OrderStatus.PLACED,
      paymentStatus: PaymentStatus.PENDING,
      ...(pickupLocation
        ? {
            pickupLocation: {
              type: "Point",
              coordinates: [pickupLocation.longitude, pickupLocation.latitude],
            },
          }
        : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });

    return res.status(201).json({
      message: "Order created successfully",
      order: serializeOrder(order),
    });
  } catch (error) {
    // Handle concurrent duplicate requests carrying the same (customer, Idempotency-Key).
    if (error?.code === 11000 && req.get("Idempotency-Key")) {
      const key = req.get("Idempotency-Key").trim();
      const existing = await Order.findOne({ customer: req.user.id, idempotencyKey: key });
      if (existing) {
        return res.status(200).json({
          message: "Order already created (idempotent replay)",
          idempotentReplay: true,
          order: serializeOrder(existing),
        });
      }
    }
    return next(error);
  }
});

/**
 * POST /api/orders/:id/status
 * Transitions an order along the legal state machine with role, ownership,
 * payment, and atomic concurrency checks.
 */
router.post("/:id/status", authenticateJWT, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({
        message: "Invalid order ID format",
        code: "INVALID_ID",
      });
    }

    const parsed = updateOrderStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Validation failed",
        code: "VALIDATION_ERROR",
        errors: formatZodErrors(parsed.error),
      });
    }

    const { status: nextStatus, reason } = parsed.data;

    const order = await Order.findById(id);
    if (!order) {
      return res.status(404).json({
        message: "Order not found",
        code: "ORDER_NOT_FOUND",
      });
    }

    const assignedRiderUserId =
      nextStatus === OrderStatus.PICKED_UP || nextStatus === OrderStatus.DELIVERED
        ? await getAssignedRiderUserId(order.rider)
        : null;

    if (!canPerformTransition(order, nextStatus, req.user, assignedRiderUserId)) {
      return res.status(403).json({
        message: `You are not authorized to transition this order to ${nextStatus}`,
        code: "FORBIDDEN",
      });
    }

    if (!order.canTransitionTo(nextStatus)) {
      const code =
        nextStatus === OrderStatus.CANCELLED
          ? "CANCELLATION_NOT_ALLOWED"
          : "INVALID_STATUS_TRANSITION";
      return res.status(409).json({
        message: `Invalid status transition from ${order.status} to ${nextStatus}`,
        code,
      });
    }

    if (nextStatus === OrderStatus.ACCEPTED && order.paymentStatus !== PaymentStatus.PAID) {
      return res.status(409).json({
        message: "Order cannot be accepted before successful payment",
        code: "PAYMENT_REQUIRED",
      });
    }

    const updateFields = { status: nextStatus };
    if (nextStatus === OrderStatus.READY) {
      updateFields.dispatchStatus = DispatchStatus.PENDING;
      updateFields.dispatchFailureReason = null;
    }
    if (nextStatus === OrderStatus.CANCELLED) {
      updateFields.cancelledAt = new Date();
      updateFields.cancelledBy = req.user.id;
      if (reason) updateFields.cancellationReason = reason;
    }

    // Atomic conditional update prevents two concurrent transitions from both succeeding.
    const updatedOrder = await Order.findOneAndUpdate(
      { _id: order._id, status: order.status },
      { $set: updateFields },
      { returnDocument: "after" }
    );

    if (!updatedOrder) {
      return res.status(409).json({
        message: "Order status was modified concurrently. Please retry.",
        code: "ORDER_STATE_CONFLICT",
      });
    }

    // Record outbox event and attempt async BullMQ enqueue without blocking assignment.
    if (nextStatus === OrderStatus.READY) {
      await triggerOrderDispatch(updatedOrder._id);
    }

    // Release rider capacity slot immediately after terminal delivery or cancellation.
    if (
      (nextStatus === OrderStatus.DELIVERED || nextStatus === OrderStatus.CANCELLED) &&
      updatedOrder.rider
    ) {
      await releaseRiderCapacity(updatedOrder.rider, { orderId: updatedOrder._id });
    }

    // Broadcast status update strictly after successful database persistence.
    emitOrderStatusUpdate(updatedOrder, {
      previousStatus: order.status,
      timestamp: new Date(),
    });

    return res.status(200).json({
      message: "Order status updated successfully",
      order: serializeOrder(updatedOrder),
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * GET /api/orders/:id
 * Retrieves a single order for authorized parties only (customer, restaurant,
 * assigned rider, or admin). Prevents IDOR access.
 */
router.get("/:id", authenticateJWT, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({
        message: "Invalid order ID format",
        code: "INVALID_ID",
      });
    }

    const order = await Order.findById(id)
      .populate("customer", "name email")
      .populate("restaurant", "name")
      .populate("rider", "user status");

    if (!order) {
      return res.status(404).json({
        message: "Order not found",
        code: "ORDER_NOT_FOUND",
      });
    }

    const assignedRiderUserId = await getAssignedRiderUserId(order.rider);
    if (!canViewOrder(order, req.user, assignedRiderUserId)) {
      return res.status(403).json({
        message: "You are not authorized to view this order",
        code: "FORBIDDEN",
      });
    }

    return res.status(200).json({
      order: serializeOrder(order),
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * GET /api/orders/:id/track
 * Returns the current persisted tracking snapshot (status, payment status,
 * latest rider location, and approximate ETA) with strict ownership/IDOR checks.
 */
router.get("/:id/track", authenticateJWT, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({
        message: "Invalid order ID format",
        code: "INVALID_ID",
      });
    }

    const loaded = await buildTrackingSnapshot(id);
    if (!loaded) {
      return res.status(404).json({
        message: "Order not found",
        code: "ORDER_NOT_FOUND",
      });
    }

    if (!canViewOrder(loaded.order, req.user, loaded.assignedRiderUserId)) {
      return res.status(403).json({
        message: "You are not authorized to track this order",
        code: "FORBIDDEN",
      });
    }

    return res.status(200).json(loaded.snapshot);
  } catch (error) {
    return next(error);
  }
});

export default router;
