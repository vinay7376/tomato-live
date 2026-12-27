/**
 * Authenticated Socket.IO Real-Time Order Tracking Module.
 *
 * Security invariants:
 * - Every socket connection must authenticate with a valid JWT via `socket.handshake.auth.token`.
 * - User is re-loaded from MongoDB on connection (rejects deleted/inactive users).
 * - Order room subscriptions (`order:<orderId>`) are strictly authorized server-side
 *   against the persisted Order and Rider records (prevents IDOR).
 * - Client-provided user IDs, roles, or raw room names are never trusted.
 *
 * @module sockets/tracking.socket
 */

import mongoose from "mongoose";
import { Order } from "../models/Order.model.js";
import { Rider } from "../models/Rider.model.js";
import { User, UserRole } from "../models/User.model.js";
import { calculateApproximateEta } from "../utils/eta.js";
import { verifyToken } from "../utils/jwt.js";

let ioInstance = null;

/**
 * Returns the canonical Socket.IO room name for an order.
 * @param {string | object} orderId
 * @returns {string}
 */
export function orderRoomName(orderId) {
  return `order:${String(orderId)}`;
}

/**
 * Extracts a string ID from a raw ObjectId/string or populated subdocument.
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
 * Checks whether an authenticated user is allowed to track an order.
 * @param {object} order - Order document (raw or populated)
 * @param {{ id: string, role: string }} user
 * @param {string | null} assignedRiderUserId
 * @returns {boolean}
 */
export function canAccessOrderTracking(order, user, assignedRiderUserId) {
  if (!user || !order) return false;
  if (user.role === UserRole.ADMIN) return true;
  if (user.role === UserRole.CUSTOMER) return extractRefId(order.customer) === user.id;
  if (user.role === UserRole.RESTAURANT) return extractRefId(order.restaurant) === user.id;
  if (user.role === UserRole.RIDER) {
    return assignedRiderUserId !== null && assignedRiderUserId === user.id;
  }
  return false;
}

/**
 * Resolves the User ID linked to an order's Rider reference.
 * @param {any} riderRef
 * @returns {Promise<string | null>}
 */
async function resolveAssignedRiderUserId(riderRef) {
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
 * Builds a safe, database-backed tracking snapshot for an order, including
 * the latest persisted rider location and an explicitly labeled approximate ETA.
 * @param {string | object} orderId
 * @returns {Promise<{ order: object, assignedRiderUserId: string | null, snapshot: object } | null>}
 */
export async function buildTrackingSnapshot(orderId) {
  const order = await Order.findById(orderId).populate(
    "rider",
    "user status currentLocation lastLocationUpdate"
  );
  if (!order) return null;

  const assignedRiderUserId = await resolveAssignedRiderUserId(order.rider);
  const riderDoc = order.rider && typeof order.rider === "object" ? order.rider : null;

  const riderLocation = riderDoc?.currentLocation?.coordinates
    ? {
        type: "Point",
        coordinates: riderDoc.currentLocation.coordinates,
        lastLocationUpdate: riderDoc.lastLocationUpdate ?? null,
      }
    : null;

  const eta = calculateApproximateEta({
    riderLocation: riderDoc?.currentLocation ?? null,
    targetLocation: order.pickupLocation ?? null,
  });

  const snapshot = {
    id: order._id.toString(),
    orderId: order._id.toString(),
    orderNumber: order.orderNumber,
    status: order.status,
    totalAmount: order.totalAmount,
    total: order.totalAmount,
    paymentStatus: order.paymentStatus,
    dispatchStatus: order.dispatchStatus,
    pickupLocation: order.pickupLocation?.coordinates
      ? {
          type: "Point",
          coordinates: order.pickupLocation.coordinates,
        }
      : null,
    rider: riderDoc
      ? {
          id: riderDoc._id.toString(),
          status: riderDoc.status,
          location: riderLocation,
        }
      : null,
    eta,
    updatedAt: order.updatedAt ? order.updatedAt.toISOString() : new Date().toISOString(),
  };

  return { order, assignedRiderUserId, snapshot };
}

/**
 * Authenticates an incoming Socket.IO handshake using `socket.handshake.auth.token`.
 * @param {import("socket.io").Socket} socket
 * @param {Function} next
 */
export async function socketAuthMiddleware(socket, next) {
  try {
    const token = socket.handshake?.auth?.token;
    if (!token || typeof token !== "string") {
      const err = new Error("TOKEN_MISSING");
      err.data = { code: "TOKEN_MISSING" };
      return next(err);
    }

    let decoded;
    try {
      decoded = verifyToken(token);
    } catch (verifyErr) {
      const code =
        verifyErr?.name === "TokenExpiredError" ? "TOKEN_EXPIRED" : "TOKEN_INVALID";
      const err = new Error(code);
      err.data = { code };
      return next(err);
    }

    const userId = decoded?.id || decoded?.sub || decoded?._id;
    if (!userId || !mongoose.isValidObjectId(userId)) {
      const err = new Error("TOKEN_INVALID");
      err.data = { code: "TOKEN_INVALID" };
      return next(err);
    }

    const user = await User.findById(userId).select("name email role isActive");
    if (!user) {
      const err = new Error("USER_NOT_FOUND");
      err.data = { code: "USER_NOT_FOUND" };
      return next(err);
    }

    if (!user.isActive) {
      const err = new Error("USER_INACTIVE");
      err.data = { code: "USER_INACTIVE" };
      return next(err);
    }

    socket.data.user = {
      id: user._id.toString(),
      name: user.name,
      email: user.email,
      role: user.role,
    };

    return next();
  } catch {
    const err = new Error("AUTH_ERROR");
    err.data = { code: "AUTH_ERROR" };
    return next(err);
  }
}

/**
 * Attaches JWT authentication and authorized order tracking handlers to a Socket.IO server.
 * @param {import("socket.io").Server} io
 */
export function initTrackingSocket(io) {
  ioInstance = io;
  io.use(socketAuthMiddleware);

  io.on("connection", (socket) => {
    const handleJoinOrder = async (rawOrderId, ack) => {
      const respond = (payload) => {
        if (typeof ack === "function") ack(payload);
      };

      try {
        const orderId = typeof rawOrderId === "string" ? rawOrderId.trim() : "";
        if (!mongoose.isValidObjectId(orderId)) {
          const error = { ok: false, code: "INVALID_ID", message: "Invalid order ID format" };
          socket.emit("tracking:error", error);
          return respond(error);
        }

        const loaded = await buildTrackingSnapshot(orderId);
        if (!loaded) {
          const error = { ok: false, code: "ORDER_NOT_FOUND", message: "Order not found" };
          socket.emit("tracking:error", error);
          return respond(error);
        }

        if (!canAccessOrderTracking(loaded.order, socket.data.user, loaded.assignedRiderUserId)) {
          const error = {
            ok: false,
            code: "FORBIDDEN",
            message: "You are not authorized to track this order",
          };
          socket.emit("tracking:error", error);
          return respond(error);
        }

        await socket.join(orderRoomName(orderId));
        socket.emit("tracking:snapshot", loaded.snapshot);
        return respond({ ok: true, snapshot: loaded.snapshot });
      } catch {
        const error = { ok: false, code: "TRACKING_ERROR", message: "Failed to join order tracking" };
        socket.emit("tracking:error", error);
        return respond(error);
      }
    };

    const handleLeaveOrder = async (rawOrderId, ack) => {
      if (typeof rawOrderId === "string" && mongoose.isValidObjectId(rawOrderId.trim())) {
        await socket.leave(orderRoomName(rawOrderId.trim()));
      }
      if (typeof ack === "function") ack({ ok: true });
    };

    socket.on("tracking:join", handleJoinOrder);
    socket.on("join-order", handleJoinOrder);
    socket.on("tracking:leave", handleLeaveOrder);
    socket.on("leave-order", handleLeaveOrder);
  });

  return io;
}

/**
 * Emits an `order:status` event to the authorized order room strictly after DB persistence.
 * @param {object} order - Persisted updated order document
 * @param {object} [options]
 * @param {string} [options.previousStatus]
 * @param {Date} [options.timestamp]
 */
export function emitOrderStatusUpdate(
  order,
  { previousStatus = null, timestamp = new Date() } = {}
) {
  if (!ioInstance || !order?._id) return;

  const orderId = order._id.toString();
  ioInstance.to(orderRoomName(orderId)).emit("order:status", {
    orderId,
    orderNumber: order.orderNumber,
    status: order.status,
    previousStatus,
    paymentStatus: order.paymentStatus,
    dispatchStatus: order.dispatchStatus,
    timestamp: timestamp.toISOString(),
  });
}

/**
 * Broadcasts a rider's validated location strictly to the rooms of their assigned active orders.
 * Never leaks another order's details.
 * @param {Array<{ _id: object, pickupLocation?: object }>} activeOrders
 * @param {object} payload
 * @param {string} payload.riderId
 * @param {number} payload.latitude
 * @param {number} payload.longitude
 * @param {Date} payload.timestamp
 */
export function emitRiderLocationUpdate(
  activeOrders,
  { riderId, latitude, longitude, timestamp }
) {
  if (!ioInstance || !Array.isArray(activeOrders) || activeOrders.length === 0) return;

  const riderLocation = {
    type: "Point",
    coordinates: [longitude, latitude],
  };

  for (const order of activeOrders) {
    const orderId = order._id.toString();
    const eta = calculateApproximateEta({
      riderLocation,
      targetLocation: order.pickupLocation ?? null,
    });

    ioInstance.to(orderRoomName(orderId)).emit("rider:location", {
      orderId,
      riderId: String(riderId),
      location: riderLocation,
      eta,
      timestamp: timestamp.toISOString(),
    });
  }
}
