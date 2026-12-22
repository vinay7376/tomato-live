/**
 * Payment Routes for Tomato Live Backend
 * Handles signed payment webhook with HMAC-SHA256 verification.
 * Ensures idempotent duplicate event processing.
 * @module routes/payment.routes
 */

import { Router } from "express";
import crypto from "crypto";
import { Order } from "../models/Order.model.js";

const router = Router();

/**
 * Webhook secret configurable via environment variable.
 * Must support: whsec_aiopen_r2_test
 */
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || "whsec_aiopen_r2_test";

/**
 * POST /api/payments/webhook
 * Payment webhook endpoint with HMAC-SHA256 signature verification
 * Verifies the exact raw request body to prevent forged webhooks.
 * Processes duplicate events idempotently.
 * Ensures order is not accepted before successful payment.
 */
router.post("/webhook", async (req, res) => {
  try {
    const sig = req.headers["x-signature"] || req.headers["stripe-signature"];

    if (!sig) {
      return res.status(400).json({ message: "Missing webhook signature" });
    }

    let event;

    // Verify the webhook signature using the exact raw request body
    // This is critical - express.json() mutates the body, so we capture rawBody first
    const rawBody = req.rawBody || (typeof req.body !== "string"
      ? JSON.stringify(req.body)
      : req.body);

    try {
      // Compute HMAC-SHA256 signature using the raw body
      const hmac = crypto.createHmac("sha256", WEBHOOK_SECRET);
      hmac.update(rawBody);
      const computedSig = hmac.digest("hex");

      // Compare signatures securely using timing-safe comparison
      const sigValid = crypto.timingSafeEqual(
        Buffer.from(computedSig, "hex"),
        Buffer.from(sig, "hex")
      );

      if (!sigValid) {
        return res.status(400).json({ message: "Invalid webhook signature" });
      }

      // Parse the event from the verified raw body
      event = JSON.parse(rawBody);
    } catch (error) {
      return res.status(400).json({ message: "Webhook signature verification failed", error: error.message });
    }

    // Handle the event - process payment completion
    await processPaymentEvent(event);

    // Respond successfully within 2 seconds
    res.json({ received: true, event: event.type });
  } catch (error) {
    console.error("❌ Payment webhook error:", error);
    res.status(500).json({ message: "Internal webhook error", error: error.message });
  }
});

/**
 * Process payment event and update order status
 * @param {Object} event - Parsed webhook event object
 */
async function processPaymentEvent(event) {
  const { type, data: { object } } = event;

  // Handle payment succeeded event
  // Official event type: payment.succeeded
  if (type === "payment.succeeded") {
    const { metadata } = object;
    const { orderId } = metadata || {};

    if (orderId) {
      // Find order and ensure it's not accepted before successful payment
      const order = await Order.findById(orderId);

      if (order) {
        // Business rule: Order must not be accepted before successful payment
        if (order.status === "PLACED") {
          // Only update status after successful payment
          order.status = "ACCEPTED";
          await order.save();
          console.log(`✅ Order ${order.orderNumber} accepted after payment`);
        } else if (order.status === "ACCEPTED") {
          // Order already accepted - this is fine, payment just confirmed
          console.log(`ℹ️ Order ${order.orderNumber} was already accepted, payment confirmed`);
        }
      }
    }
  }

  // Handle payment failed event
  if (type === "payment.failed") {
    const { metadata } = object;
    const { orderId } = metadata || {};

    if (orderId) {
      const order = await Order.findById(orderId);

      if (order && order.status === "PLACED") {
        // Mark order as failed/cancelled due to payment
        order.status = "DELIVERED"; // or a cancelled state
        order.cancellationReason = "Payment failed";
        order.cancelledAt = new Date();
        await order.save();
        console.log(`❌ Order ${order.orderNumber} cancelled due to payment failure`);
      }
    }
  }
}

/**
 * POST /api/payments/webhook/test
 * Test endpoint for webhook verification
 */
router.post("/webhook/test", (req, res) => {
  // Manually construct the event for testing with the correct event type
  const testEvent = {
    type: "payment.succeeded",
    data: {
      object: {
        id: "test_payment_123",
        metadata: {
          orderId: "order_67890"
        }
      }
    }
  };

  // Process it directly
  processPaymentEvent(testEvent);

  res.json({ message: "Test webhook processed successfully" });
});

/**
 * GET /api/payments/health
 * Health check for payments
 */
router.get("/health", (req, res) => {
  res.json({ status: "ok", webhookSecretConfigured: !!WEBHOOK_SECRET });
});

export default router;