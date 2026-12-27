/**
 * Rider Routes for Tomato Live Backend
 * Handles authenticated rider location updates, offer retrieval, and atomic offer acceptance.
 * @module routes/rider.routes
 */

import mongoose from "mongoose";
import { Router } from "express";
import { Order } from "../models/Order.model.js";
import { Rider, RiderStatus } from "../models/Rider.model.js";
import { RiderOffer, OFFER_STATUSES } from "../models/RiderOffer.model.js";
import { authenticateJWT, isRider } from "../middleware/auth.middleware.js";
import { locationRateLimiter } from "../middleware/rateLimit.middleware.js";
import { ACTIVE_ASSIGNED_ORDER_STATUSES, acceptRiderOffer } from "../services/dispatch.service.js";
import {
  removeRiderLocationGeo,
  updateRiderLocationGeo,
} from "../services/riderLocation.service.js";
import { emitRiderLocationUpdate } from "../sockets/tracking.socket.js";
import { formatZodErrors, locationUpdateSchema } from "../utils/rider.validation.js";

const router = Router();

/**
 * POST /api/riders/:id/location
 * Updates the authenticated rider's own location in Redis GEO and MongoDB.
 *
 * Consistency strategy (MongoDB and Redis are separate stores — no distributed atomicity):
 * 1. Write to Redis GEO + lastSeen first so a Redis outage fails fast (503) before
 *    mutating MongoDB.
 * 2. Update MongoDB as the durable source of truth. If MongoDB fails after Redis
 *    succeeded, perform a best-effort Redis cleanup and return 500 so callers never
 *    receive a false success.
 */
router.post("/:id/location", authenticateJWT, isRider, locationRateLimiter, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({
        message: "Invalid rider ID format",
        code: "INVALID_ID",
      });
    }

    const parsed = locationUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Validation failed",
        code: "VALIDATION_ERROR",
        errors: formatZodErrors(parsed.error),
      });
    }

    const rider = await Rider.findById(id);
    if (!rider) {
      return res.status(404).json({
        message: "Rider profile not found",
        code: "RIDER_NOT_FOUND",
      });
    }

    // Strict ownership check: a rider may only update their own Rider profile.
    if (rider.user.toString() !== req.user.id) {
      return res.status(403).json({
        message: "You are not authorized to update another rider's location",
        code: "FORBIDDEN",
      });
    }

    const { latitude, longitude } = parsed.data;
    const updatedAt = new Date();
    const riderId = rider._id.toString();

    // 1. Update Redis GEO + last-seen first (fails fast if Redis is unavailable).
    await updateRiderLocationGeo(riderId, longitude, latitude, { timestamp: updatedAt });

    // 2. Persist authoritative state in MongoDB.
    try {
      rider.currentLocation = {
        type: "Point",
        coordinates: [longitude, latitude],
      };
      rider.lastLocationUpdate = updatedAt;
      rider.lastPingAt = updatedAt;
      if (rider.status === RiderStatus.OFFLINE) {
        rider.status = RiderStatus.AVAILABLE;
      }
      await rider.save();
    } catch (mongoError) {
      // Best-effort rollback in Redis to reduce cross-store divergence.
      try {
        await removeRiderLocationGeo(riderId);
      } catch (rollbackError) {
        console.error(
          `Reconciliation needed for rider ${riderId}: MongoDB save failed and Redis rollback failed:`,
          rollbackError.message
        );
      }
      return next(mongoError);
    }

    // Broadcast location only to this rider's currently assigned active order rooms.
    const activeOrders = await Order.find({
      rider: rider._id,
      status: { $in: ACTIVE_ASSIGNED_ORDER_STATUSES },
    }).select("_id pickupLocation");
    emitRiderLocationUpdate(activeOrders, {
      riderId,
      latitude,
      longitude,
      timestamp: updatedAt,
    });

    return res.status(200).json({
      message: "Rider location updated successfully",
      rider: {
        id: riderId,
        status: rider.status,
        location: {
          type: "Point",
          coordinates: [longitude, latitude],
        },
        lastLocationUpdate: updatedAt.toISOString(),
      },
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * POST /api/riders/:id/offers/:offerId/accept
 * Atomically accepts a PENDING, unexpired offer belonging to the authenticated rider.
 * Enforces rider capacity and single-rider order ownership.
 */
router.post("/:id/offers/:offerId/accept", authenticateJWT, isRider, async (req, res, next) => {
  try {
    const { id, offerId } = req.params;
    if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(offerId)) {
      return res.status(400).json({
        message: "Invalid rider ID or offer ID format",
        code: "INVALID_ID",
      });
    }

    const result = await acceptRiderOffer({
      riderId: id,
      offerId,
      userId: req.user.id,
    });

    return res.status(200).json({
      message: result.idempotentReplay
        ? "Offer already accepted (idempotent replay)"
        : "Rider offer accepted successfully",
      idempotentReplay: result.idempotentReplay,
      offer: {
        id: result.offer._id.toString(),
        offer_id: result.offer._id.toString(),
        order_id: result.offer.order.toString(),
        orderId: result.offer.order.toString(),
        riderId: result.offer.rider.toString(),
        status: result.offer.status,
        attemptNumber: result.offer.attemptNumber,
        respondedAt: result.offer.respondedAt,
        ...(result.isBatch
          ? {
              isBatch: true,
              batchId: result.offer.batchId,
              batchOrderIds: (result.batchOrders || []).map((o) => o._id.toString()),
              routeSummary: result.offer.routeSummary ?? null,
            }
          : {}),
      },
      order: {
        id: result.order._id.toString(),
        orderNumber: result.order.orderNumber,
        status: result.order.status,
        dispatchStatus: result.order.dispatchStatus,
        riderId: result.order.rider?.toString() ?? null,
      },
      rider: {
        id: result.rider._id.toString(),
        status: result.rider.status,
        activeOrders: result.rider.activeOrders,
        capacity: result.rider.capacity,
      },
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * GET /api/riders/:id/offers
 * Returns paginated offers belonging strictly to the authenticated rider.
 * Supports optional `?status=PENDING|ACCEPTED|EXPIRED|REJECTED&page=1&limit=20`.
 */
router.get("/:id/offers", authenticateJWT, isRider, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({
        message: "Invalid rider ID format",
        code: "INVALID_ID",
      });
    }

    const rider = await Rider.findById(id).select("_id user status activeOrders capacity");
    if (!rider) {
      return res.status(404).json({
        message: "Rider profile not found",
        code: "RIDER_NOT_FOUND",
      });
    }

    if (rider.user.toString() !== req.user.id) {
      return res.status(403).json({
        message: "You are not authorized to view another rider's offers",
        code: "FORBIDDEN",
      });
    }

    const filter = { rider: rider._id };
    if (req.query.status !== undefined) {
      const requestedStatus = String(req.query.status).toUpperCase();
      if (!OFFER_STATUSES.includes(requestedStatus)) {
        return res.status(400).json({
          message: `Invalid status filter. Allowed: ${OFFER_STATUSES.join(", ")}`,
          code: "VALIDATION_ERROR",
        });
      }
      filter.status = requestedStatus;
    }

    const page = Math.max(1, Number.parseInt(String(req.query.page ?? "1"), 10) || 1);
    const limit = Math.min(
      50,
      Math.max(1, Number.parseInt(String(req.query.limit ?? "20"), 10) || 20)
    );
    const skip = (page - 1) * limit;

    const [offers, total] = await Promise.all([
      RiderOffer.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate("order", "orderNumber status totalAmount pickupLocation dispatchStatus"),
      RiderOffer.countDocuments(filter),
    ]);

    return res.status(200).json({
      riderId: rider._id.toString(),
      status: rider.status,
      activeOrders: rider.activeOrders,
      capacity: rider.capacity,
      offers: offers.map((offer) => {
        const offerId = offer._id.toString();
        const orderId = offer.order ? offer.order._id.toString() : null;
        return {
          id: offerId,
          offer_id: offerId,
          order_id: orderId,
          status: offer.status,
          attemptNumber: offer.attemptNumber,
          distanceKm: offer.distanceKm,
          offeredAt: offer.offeredAt,
          expiresAt: offer.expiresAt,
          respondedAt: offer.respondedAt,
          ...(offer.isBatch
            ? {
                isBatch: true,
                batchId: offer.batchId,
                batchOrderIds: (offer.batchOrders || []).map((id) => id.toString()),
                routeSummary: offer.routeSummary ?? null,
              }
            : {}),
          ...(offer.surgeMetadata ? { surgeMetadata: offer.surgeMetadata } : {}),
          order: offer.order
            ? {
                id: orderId,
                orderNumber: offer.order.orderNumber,
                status: offer.order.status,
                totalAmount: offer.order.totalAmount,
                total: offer.order.totalAmount,
                dispatchStatus: offer.order.dispatchStatus,
              }
            : null,
        };
      }),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    return next(error);
  }
});

export default router;
