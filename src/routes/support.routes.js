/**
 * AI Support Routes for Tomato Live Backend.
 * Answers customer/admin questions about order location and delay reasons strictly
 * from persisted database and tracking evidence (zero external LLM, zero hallucination).
 * @module routes/support.routes
 */

import { Router } from "express";
import { authenticateJWT } from "../middleware/auth.middleware.js";
import { supportRateLimiter } from "../middleware/rateLimit.middleware.js";
import { answerSupportQuestion } from "../services/support.service.js";
import { formatZodErrors, supportAskSchema } from "../utils/support.validation.js";

const router = Router();

/**
 * POST /api/support/ask
 * Authenticated customer or admin asks about their own order's location or delay reason.
 * Never trusts `customerId` from request body.
 */
router.post("/ask", authenticateJWT, supportRateLimiter, async (req, res, next) => {
  try {
    const parsed = supportAskSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Validation failed",
        code: "VALIDATION_ERROR",
        errors: formatZodErrors(parsed.error),
      });
    }

    const result = await answerSupportQuestion({
      orderId: parsed.data.orderId,
      question: parsed.data.question,
      user: req.user,
    });

    return res.status(200).json(result);
  } catch (error) {
    return next(error);
  }
});

export default router;
