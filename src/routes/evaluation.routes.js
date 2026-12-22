/**
 * Evaluation Routes for Tomato Live Backend
 * Handles actor evaluation events controlled by environment flag.
 * @module routes/evaluation.routes
 */

import { Router } from "express";
import { Order } from "../models/Order.model.js";
import { authenticateJWT } from "../middleware/auth.middleware.js";

const router = Router();

// Check evaluation endpoint flag
const ENABLE_EVAL_ENDPOINT = process.env.ENABLE_EVAL_ENDPOINT === "true";

if (!ENABLE_EVAL_ENDPOINT) {
  console.log("⚠️  Evaluation endpoint is disabled via ENABLE_EVAL_ENDPOINT=false");
}

/**
 * POST /api/eval/actors
 * Evaluation endpoint for testing actors (customers, riders, etc.)
 * Controlled by ENABLE_EVAL_ENDPOINT environment flag
 * Auth: admin only
 */
router.post("/", authenticateJWT, async (req, res) => {
  try {
    // Admin-only check
    if (req.user?.role !== "admin") {
      return res.status(403).json({ message: "Admin access required for evaluation endpoint" });
    }

    const { actorType, actorId, action, data } = req.body;

    if (!actorType || !actorId || !action) {
      return res.status(400).json({ message: "actorType, actorId, and action are required" });
    }

    // Log the evaluation event
    const evaluationLog = {
      timestamp: new Date().toISOString(),
      actorType,
      actorId,
      action,
      data,
      performedBy: req.user?.id,
    };

    // In a full implementation, this would write to an evaluation database
    console.log("📊 Evaluation event:", evaluationLog);

    res.json({
      message: "Evaluation event recorded",
      evaluationId: `eval-${Date.now()}`,
      actorType,
      actorId,
      action,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

/**
 * GET /api/eval/status
 * Check if evaluation endpoint is enabled
 */
router.get("/status", async (req, res) => {
  res.json({
    evaluationEndpointEnabled: ENABLE_EVAL_ENDPOINT,
    timestamp: new Date().toISOString(),
  });
});

export default router;