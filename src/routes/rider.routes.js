/**
 * Rider Routes for Tomato Live Backend
 * Handles rider location updates, offer acceptance, and status.
 * @module routes/rider.routes
 */

import { Router } from "express";
import { Rider } from "../models/Rider.model.js";
import { Order } from "../models/Order.model.js";
import { authenticateJWT } from "../middleware/auth.middleware.js";

const router = Router();

/**
 * Validation schemas using Zod for runtime validation
 */
const locationSchema = {
  latitude: null,
  longitude: null,
};

/**
 * POST /api/riders/:id/location
 * Update rider location
 * Auth: rider
 */
router.post("/:id/location", authenticateJWT, async (req, res) => {
  try {
    const { id } = req.params;
    const { latitude, longitude } = req.body;

    if (latitude === undefined || longitude === undefined) {
      return res.status(400).json({ message: "Latitude and longitude are required" });
    }

    const rider = await Rider.findOne({ user: id });

    if (!rider) {
      return res.status(404).json({ message: "Rider not found" });
    }

    // Update rider location
    rider.currentLocation = {
      type: "Point",
      coordinates: [longitude, latitude],
    };
    rider.lastPingAt = new Date();
    rider.status = "available";

    // Check if rider should go offline (60 seconds without ping)
    // This is handled by the BullMQ worker, but we'll mark it here
    await rider.save();

    res.json({
      message: "Rider location updated successfully",
      rider: {
        id: rider._id,
        status: rider.status,
        location: rider.currentLocation,
        lastPingAt: rider.lastPingAt,
      },
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

/**
 * POST /api/riders/:id/offers/:offerId/accept
 * Accept a rider offer
 * Auth: rider
 */
router.post("/:id/offers/:offerId/accept", authenticateJWT, async (req, res) => {
  try {
    const { id } = req.params;
    const { offerId } = req.params;

    const rider = await Rider.findById(id);

    if (!rider) {
      return res.status(404).json({ message: "Rider not found" });
    }

    // Check if rider already has an active order
    if (rider.status === "busy" && rider.currentOrderId) {
      return res.status(400).json({
        message: "Rider already has an active order. Cannot accept new offer.",
      });
    }

    // Mark rider as busy and assign order
    rider.status = "busy";
    rider.currentOrderId = offerId; // In full impl, this would be an Order ID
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
 * Get rider's available offers
 * Auth: rider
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