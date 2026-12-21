/**
 * Rider Model for Tomato Live Backend
 * Manages rider location tracking, status, and capacity.
 * Uses Mongoose with 2dsphere index for GEO queries.
 * @module models/Rider.model
 */

const mongoose = require("mongoose");
const { Schema } = mongoose;

/**
 * Rider status enum
 * @enum {string}
 */
const RiderStatus = {
  AVAILABLE: "available",
  BUSY: "busy",
  OFFLINE: "offline",
};

/**
 * Rider location schema - GeoJSON Point
 * @typedef {Object} IRiderLocation
 * @property {string} type - Must be "Point"
 * @property {[number, number]} coordinates - [longitude, latitude]
 */

/**
 * Mongoose schema for Rider
 * @type {Schema}
 */
const RiderSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: "User", required: true },
    restaurantId: { type: Schema.Types.ObjectId, ref: "User" },
    status: {
      type: String,
      enum: [RiderStatus.AVAILABLE, RiderStatus.BUSY, RiderStatus.OFFLINE],
      default: RiderStatus.OFFLINE,
    },
    currentLocation: {
      type: {
        type: String,
        enum: ["Point"],
        default: "Point",
      },
      coordinates: {
        type: [Number],
        validate: {
          validator: (coords) => coords && coords.length === 2,
          message: "Coordinates must be [longitude, latitude]",
        },
      },
    },
    lastPingAt: { type: Date, default: Date.now },
    currentOrderId: { type: Schema.Types.ObjectId, ref: "Order" },
    capacity: { type: Number, default: 3 }, // max concurrent orders
    activeOrders: { type: Number, default: 0 },
  },
  { timestamps: true }
);

// Index for GEO queries
RiderSchema.index({ currentLocation: "2dsphere" });
// Index for finding available riders
RiderSchema.index({ status: 1, currentLocation: "2dsphere" });

/**
 * Mongoose model for Rider
 * @type {import("mongoose").model<IRider, import("mongoose").Document>}
 */
const Rider = model("Rider", RiderSchema);

module.exports = Rider;
module.exports.RiderStatus = RiderStatus;