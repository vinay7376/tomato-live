/**
 * Evaluation Routes for Tomato Live Backend.
 * - `POST /api/eval/actors`: Official evaluator actor-seeding endpoint, gated dynamically
 *   by `ENABLE_EVAL_ENDPOINT === "true"` on every request.
 * - `POST /api/eval`: Backward-compatible admin-only evaluation event endpoint.
 * - `GET /api/eval/status`: Reports whether evaluation mode is currently enabled.
 * @module routes/evaluation.routes
 */

import { Router } from "express";
import { authenticateJWT } from "../middleware/auth.middleware.js";
import { createEvaluationActors, isEvalEndpointEnabled } from "../services/eval.service.js";
import { evalActorsSchema, formatZodErrors } from "../utils/eval.validation.js";

const router = Router();

/**
 * POST /api/eval/actors
 * Seeds real test actors (riders, restaurants, customers) with JWT tokens.
 * Dynamically blocked (404 EVAL_DISABLED) whenever ENABLE_EVAL_ENDPOINT !== "true".
 * Does not impose an unsupported admin-only restriction when explicitly enabled.
 */
router.post("/actors", async (req, res, next) => {
  try {
    if (!isEvalEndpointEnabled()) {
      return res.status(404).json({
        message: "Evaluation endpoint is disabled",
        code: "EVAL_DISABLED",
      });
    }

    const parsed = evalActorsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Validation failed",
        code: "VALIDATION_ERROR",
        errors: formatZodErrors(parsed.error),
      });
    }

    const actors = await createEvaluationActors(parsed.data);
    return res.status(201).json(actors);
  } catch (error) {
    return next(error);
  }
});

/**
 * POST /api/eval
 * Preserved backward-compatible admin-only evaluation log endpoint.
 */
router.post("/", authenticateJWT, async (req, res) => {
  try {
    if (req.user?.role !== "admin") {
      return res.status(403).json({
        message: "Admin access required for evaluation endpoint",
        code: "FORBIDDEN",
      });
    }

    const { actorType, actorId, action, data } = req.body;

    if (!actorType || !actorId || !action) {
      return res.status(400).json({
        message: "actorType, actorId, and action are required",
        code: "VALIDATION_ERROR",
      });
    }

    return res.json({
      message: "Evaluation event recorded",
      evaluationId: `eval-${Date.now()}`,
      actorType,
      actorId,
      action,
      data,
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
});

/**
 * GET /api/eval/status
 * Reports dynamically whether evaluation endpoints are enabled.
 */
router.get("/status", (_req, res) => {
  return res.json({
    evaluationEndpointEnabled: isEvalEndpointEnabled(),
    timestamp: new Date().toISOString(),
  });
});

export default router;
