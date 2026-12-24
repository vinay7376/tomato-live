/**
 * Rider Model for Tomato Live Backend
 * Manages rider location tracking (GeoJSON Point), status, and capacity.
 * Uses a 2dsphere index for geospatial queries while keeping MongoDB as source of truth.
 * @module models/Rider.model
 */

import mongoose from "mongoose";

const { Schema, model } = mongoose;

/**
 * Supported rider availability statuses.
 * @readonly
 */
export const RiderStatus = Object.freeze({
  AVAILABLE: "available",
  BUSY: "busy",
  OFFLINE: "offline",
});

export const RIDER_STATUSES = Object.freeze(Object.values(RiderStatus));

/**
 * Validates GeoJSON Point coordinates: [longitude, latitude].
 * Longitude must be in [-180, 180] and latitude must be in [-90, 90].
 * @param {number[]} coords
 * @returns {boolean}
 */
function isValidGeoCoordinates(coords) {
  if (!Array.isArray(coords) || coords.length !== 2) return false;
  const [longitude, latitude] = coords;
  if (typeof longitude !== "number" || typeof latitude !== "number") return false;
  if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return false;
  return longitude >= -180 && longitude <= 180 && latitude >= -90 && latitude <= 90;
}

const geoPointSchema = new Schema(
  {
    type: {
      type: String,
      enum: ["Point"],
      required: true,
    },
    coordinates: {
      type: [Number],
      required: true,
      validate: {
        validator: isValidGeoCoordinates,
        message: "Coordinates must be [longitude, latitude] within valid Earth bounds",
      },
    },
  },
  { _id: false }
);

const RiderSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: "User", required: true },
    restaurantId: { type: Schema.Types.ObjectId, ref: "User" },
    status: {
      type: String,
      enum: RIDER_STATUSES,
      default: RiderStatus.OFFLINE,
    },
    // Optional GeoJSON Point — deliberately has no fake default coordinates
    // so MongoDB's 2dsphere index cleanly skips riders who have never pinged.
    currentLocation: {
      type: geoPointSchema,
      default: undefined,
    },
    lastLocationUpdate: {
      type: Date,
      default: null,
    },
    // Retained for backward compatibility with Phase 1 scaffold.
    lastPingAt: {
      type: Date,
      default: null,
    },
    currentOrderId: { type: Schema.Types.ObjectId, ref: "Order" },
    capacity: { type: Number, default: 3 },
    activeOrders: { type: Number, default: 0 },
  },
  { timestamps: true }
);

// Geospatial indexes for candidate discovery and status filtering.
RiderSchema.index({ currentLocation: "2dsphere" });
RiderSchema.index({ status: 1, currentLocation: "2dsphere" });

export const Rider = mongoose.models.Rider || model("Rider", RiderSchema);

export default Rider;
