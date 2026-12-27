/**
 * RiderOffer Model for Asynchronous Order Dispatch.
 * Tracks individual timed offers sent to riders with a strict single-active-offer-per-order
 * partial unique index enforced by MongoDB.
 * @module models/RiderOffer.model
 */

import mongoose from "mongoose";

const { Schema, model } = mongoose;

/**
 * Supported offer lifecycle statuses.
 * @readonly
 */
export const OfferStatus = Object.freeze({
  PENDING: "PENDING",
  ACCEPTED: "ACCEPTED",
  EXPIRED: "EXPIRED",
  REJECTED: "REJECTED",
});

export const OFFER_STATUSES = Object.freeze(Object.values(OfferStatus));

const riderOfferSchema = new Schema(
  {
    order: {
      type: Schema.Types.ObjectId,
      ref: "Order",
      required: [true, "Order reference is required"],
    },
    rider: {
      type: Schema.Types.ObjectId,
      ref: "Rider",
      required: [true, "Rider reference is required"],
    },
    status: {
      type: String,
      enum: OFFER_STATUSES,
      default: OfferStatus.PENDING,
      required: true,
    },
    attemptNumber: {
      type: Number,
      required: true,
      min: 1,
      default: 1,
    },
    distanceKm: {
      type: Number,
      min: 0,
      default: null,
    },
    offeredAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    expiresAt: {
      type: Date,
      required: [true, "Offer expiration time is required"],
    },
    respondedAt: {
      type: Date,
      default: null,
    },
    // Bonus A: Coordinated two-order batching metadata (null/false for single-order offers).
    isBatch: {
      type: Boolean,
      default: false,
    },
    batchId: {
      type: String,
      trim: true,
      default: null,
    },
    batchOrders: {
      type: [{ type: Schema.Types.ObjectId, ref: "Order" }],
      default: undefined,
    },
    routeSummary: {
      type: Schema.Types.Mixed,
      default: null,
    },
    // Bonus B: Deterministic surge-aware selection evidence (internal/dispatch observability).
    surgeMetadata: {
      type: Schema.Types.Mixed,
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

// CRITICAL: At most ONE simultaneously PENDING offer may exist for a given order.
riderOfferSchema.index(
  { order: 1 },
  {
    unique: true,
    partialFilterExpression: { status: OfferStatus.PENDING },
  }
);

// Fast lookup for a rider's offer history and active offers (NOT unique across rider).
riderOfferSchema.index({ rider: 1, status: 1, createdAt: -1 });
riderOfferSchema.index({ order: 1, rider: 1 });
riderOfferSchema.index({ status: 1, expiresAt: 1 });
riderOfferSchema.index({ batchId: 1 }, { sparse: true });

export const RiderOffer = mongoose.models.RiderOffer || model("RiderOffer", riderOfferSchema);

export default RiderOffer;
