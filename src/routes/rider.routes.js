/**
 * Rider Routes for Tomato Live Backend
 * Handles authenticated rider location updates (Phase 4).
 * Offer acceptance and retrieval endpoints remain Phase 1 scaffolds for Phase 5.
 * @module routes/rider.routes
 */

import mongoose from "mongoose";
import { Router } from "express";
import { Rider, RiderStatus } from "../models/Rider.model.js";
import { authenticateJWT, isRider } from "../middleware/auth.middleware.js";
import {
  removeRiderLocationGeo,
  updateRiderLocationGeo,
} from "../services/riderLocation.service.js";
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
router.post("/:id/location", authenticateJWT, isRider, async (req, res, next) => {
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
 * Scaffold preserved from Phase 1 (dispatch & atomic assignment belong to Phase 5).
 */
router.post("/:id/offers/:offerId/accept", authenticateJWT, async (req, res) => {
  try {
    const { id, offerId } = req.params;

    const rider = await Rider.findById(id);

    if (!rider) {
      return res.status(404).json({ message: "Rider not found" });
    }

    if (rider.status === "busy" && rider.currentOrderId) {
      return res.status(400).json({
        message: "Rider already has an active order. Cannot accept new offer.",
      });
    }

    rider.status = "busy";
    rider.currentOrderId = offerId;
    rider.activeOrders += 1;

    await rider.save();

    res.json({
      message: "Rider offer accepted successfully",
      rider: {
        id: rider._id,
        status: rider.status,
        activeOrders: rider.activeOrders,
      },
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

/**
 * GET /api/riders/:id/offers
 * Scaffold preserved from Phase 1 (dispatch & offer expiry belong to Phase 5).
 */
router.get("/:id/offers", authenticateJWT, async (req, res) => {
  try {
    const { id } = req.params;

    const rider = await Rider.findById(id).populate("currentOrderId");

    if (!rider) {
      return res.status(404).json({ message: "Rider not found" });
    }

    res.json({
      riderId: rider._id,
      status: rider.status,
      currentOrder: rider.currentOrderId,
      activeOrders: rider.activeOrders,
      capacity: rider.capacity,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

export default router;
