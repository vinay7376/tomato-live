/**
 * DispatchBatch Model for Durable Two-Order Batch Coordination (Bonus A).
 *
 * Standalone MongoDB does not support multi-document transactions. This model
 * acts as the durable saga coordinator guaranteeing:
 * - Only one concurrent request can claim a batch (PENDING -> ACCEPTING).
 * - Rider capacity is reserved at most once per batch (`capacityReserved`).
 * - Capacity release and rollback are strictly idempotent (`capacityReleased`).
 * - Intermediate crash states (`CREATING`, `ACCEPTING`, `ROLLING_BACK`) are
 *   deterministically recovered by `reconcileDispatchBatches`.
 *
 * @module models/DispatchBatch.model
 */

import mongoose from "mongoose";

const { Schema, model } = mongoose;

/**
 * Durable batch coordination lifecycle states.
 * @readonly
 */
export const BatchStatus = Object.freeze({
  CREATING: "CREATING",
  PENDING: "PENDING",
  ACCEPTING: "ACCEPTING",
  ACCEPTED: "ACCEPTED",
  ROLLING_BACK: "ROLLING_BACK",
  EXPIRED: "EXPIRED",
  FAILED: "FAILED",
});

export const BATCH_STATUSES = Object.freeze(Object.values(BatchStatus));

const dispatchBatchSchema = new Schema(
  {
    batchId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    rider: {
      type: Schema.Types.ObjectId,
      ref: "Rider",
      required: true,
    },
    orders: {
      type: [{ type: Schema.Types.ObjectId, ref: "Order" }],
      required: true,
      validate: {
        validator: (arr) => Array.isArray(arr) && arr.length === 2,
        message: "DispatchBatch must reference exactly 2 orders",
      },
    },
    offers: {
      type: [{ type: Schema.Types.ObjectId, ref: "RiderOffer" }],
      default: [],
    },
    status: {
      type: String,
      enum: BATCH_STATUSES,
      default: BatchStatus.CREATING,
      required: true,
    },
    routeSummary: {
      type: Schema.Types.Mixed,
      default: null,
    },
    surgeMetadata: {
      type: Schema.Types.Mixed,
      default: null,
    },
    reservedSlotCount: {
      type: Number,
      default: 2,
      min: 1,
    },
    capacityReserved: {
      type: Boolean,
      default: false,
    },
    capacityReleased: {
      type: Boolean,
      default: false,
    },
    redispatchCompleted: {
      type: Boolean,
      default: false,
    },
    claimedOfferIds: {
      type: [{ type: Schema.Types.ObjectId, ref: "RiderOffer" }],
      default: [],
    },
    assignedOrderIds: {
      type: [{ type: Schema.Types.ObjectId, ref: "Order" }],
      default: [],
    },
    offeredAt: {
      type: Date,
      default: Date.now,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    acceptStartedAt: {
      type: Date,
      default: null,
    },
    completedAt: {
      type: Date,
      default: null,
    },
    lastError: {
      type: String,
      default: null,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform(_doc, ret) {
        delete ret.__v;
        return ret;
      },
    },
    toObject: {
      transform(_doc, ret) {
        delete ret.__v;
        return ret;
      },
    },
  }
);

// Fast lookup for recovery scans over intermediate states and expiry sweeps.
dispatchBatchSchema.index({ status: 1, updatedAt: 1 });
dispatchBatchSchema.index({ status: 1, expiresAt: 1 });
dispatchBatchSchema.index({ status: 1, redispatchCompleted: 1, updatedAt: 1 });
dispatchBatchSchema.index({ rider: 1, status: 1 });

export const DispatchBatch =
  mongoose.models.DispatchBatch || model("DispatchBatch", dispatchBatchSchema);

export default DispatchBatch;
