/**
 * PaymentWebhookEvent Model.
 * Provides durable database-level idempotency and crash-recovery state tracking
 * for incoming payment webhook events.
 * @module models/PaymentWebhookEvent.model
 */

import mongoose from "mongoose";

const { Schema, model } = mongoose;

export const WebhookEventStatus = Object.freeze({
  PROCESSING: "PROCESSING",
  PROCESSED: "PROCESSED",
  IGNORED: "IGNORED",
  FAILED: "FAILED",
});

export const WEBHOOK_EVENT_STATUSES = Object.freeze(Object.values(WebhookEventStatus));

const paymentWebhookEventSchema = new Schema(
  {
    eventId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    type: {
      type: String,
      required: true,
      trim: true,
    },
    orderId: {
      type: String,
      trim: true,
      default: null,
    },
    status: {
      type: String,
      enum: WEBHOOK_EVENT_STATUSES,
      default: WebhookEventStatus.PROCESSING,
      required: true,
    },
    attempts: {
      type: Number,
      default: 1,
      min: 1,
    },
    lastError: {
      type: String,
      default: null,
    },
    processedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

paymentWebhookEventSchema.index({ status: 1, updatedAt: 1 });

export const PaymentWebhookEvent =
  mongoose.models.PaymentWebhookEvent ||
  model("PaymentWebhookEvent", paymentWebhookEventSchema);

export default PaymentWebhookEvent;
