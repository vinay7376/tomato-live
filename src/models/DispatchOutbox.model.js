/**
 * DispatchOutbox Model (Reliable At-Least-Once Dispatch Event Record).
 * Tracks orders transitioned to READY so dispatch jobs are never silently lost
 * if Redis/BullMQ is temporarily unavailable.
 * @module models/DispatchOutbox.model
 */

import mongoose from "mongoose";

const { Schema, model } = mongoose;

export const OutboxStatus = Object.freeze({
  PENDING: "PENDING",
  PUBLISHED: "PUBLISHED",
  FAILED: "FAILED",
});

export const OUTBOX_STATUSES = Object.freeze(Object.values(OutboxStatus));

const dispatchOutboxSchema = new Schema(
  {
    order: {
      type: Schema.Types.ObjectId,
      ref: "Order",
      required: true,
      unique: true,
    },
    eventType: {
      type: String,
      enum: ["ORDER_READY"],
      default: "ORDER_READY",
      required: true,
    },
    status: {
      type: String,
      enum: OUTBOX_STATUSES,
      default: OutboxStatus.PENDING,
      required: true,
    },
    attempts: {
      type: Number,
      default: 0,
      min: 0,
    },
    lastError: {
      type: String,
      default: null,
    },
    publishedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

dispatchOutboxSchema.index({ status: 1, createdAt: 1 });

export const DispatchOutbox =
  mongoose.models.DispatchOutbox || model("DispatchOutbox", dispatchOutboxSchema);

export default DispatchOutbox;
