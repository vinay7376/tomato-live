/**
 * Payment Webhook Routes for Tomato Live Backend.
 * Uses HMAC-SHA256 signature verification over exact raw request bytes
 * with replay protection and database-backed event idempotency.
 * @module routes/payment.routes
 */

import { Router } from "express";
import { z } from "zod";
import { processPaymentWebhookEvent } from "../services/paymentWebhook.service.js";
import { verifyWebhookSignature } from "../utils/webhookSignature.js";

const router = Router();

const webhookPayloadSchema = z.object({
  id: z.string().trim().min(1, "Event id is required").max(128),
  type: z.string().trim().min(1, "Event type is required").max(100),
  data: z
    .object({
      order_id: z.string().trim().optional(),
      amount: z.number().finite().optional(),
    })
    .passthrough()
    .optional(),
});

/**
 * POST /api/payments/webhook
 * Signed payment webhook endpoint (authenticated via HMAC-SHA256, NOT user JWT).
 * Header: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>`
 * Signed payload: `<t>.<exact raw request body>`
 */
router.post("/webhook", async (req, res, next) => {
  try {
    const verification = verifyWebhookSignature({
      header: req.get("X-Signature"),
      rawBody: req.rawBody,
      secret: process.env.WEBHOOK_SECRET,
    });

    if (!verification.valid) {
      return res.status(verification.statusCode).json({
        message: verification.message,
        code: verification.code,
      });
    }

    let rawJson;
    try {
      const text = Buffer.isBuffer(req.rawBody) ? req.rawBody.toString("utf8") : req.rawBody;
      rawJson = JSON.parse(text);
    } catch {
      return res.status(400).json({
        message: "Malformed JSON webhook payload",
        code: "INVALID_JSON",
      });
    }

    const parsed = webhookPayloadSchema.safeParse(rawJson);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Invalid webhook payload",
        code: "VALIDATION_ERROR",
        errors: parsed.error.issues.map((issue) => ({
          field: issue.path.join(".") || "body",
          message: issue.message,
        })),
      });
    }

    const result = await processPaymentWebhookEvent({ event: parsed.data });
    return res.status(200).json(result);
  } catch (error) {
    return next(error);
  }
});

/**
 * GET /api/payments/health
 * Non-sensitive readiness indicator (never exposes the secret itself).
 */
router.get("/health", (_req, res) => {
  return res.status(200).json({
    status: "ok",
    webhookSecretConfigured: Boolean(process.env.WEBHOOK_SECRET?.trim()),
  });
});

export default router;
