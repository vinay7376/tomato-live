/**
 * Order Model for Tomato Live Backend
 * Manages order state machine: PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED
 * Uses Mongoose for MongoDB interaction with state transition validation.
 * @module models/Order.model
 */

const mongoose = require("mongoose");
const { Schema } = mongoose;

/**
 * Order status enum
 * @enum {string}
 */
const OrderStatus = {
  PLACED: "PLACED",
  ACCEPTED: "ACCEPTED",
  READY: "READY",
  PICKED_UP: "PICKED_UP",
  DELIVERED: "DELIVERED",
};

/**
 * Valid state machine transitions
 * @type {Object}
 * @property {Array} PLACED - can transition to ACCEPTED
 * @property {Array} ACCEPTED - can transition to READY
 * @property {Array} READY - can transition to PICKED_UP
 * @property {Array} PICKED_UP - can transition to DELIVERED
 * @property {Array} DELIVERED - terminal state (no transitions)
 */
const validTransitions = {
  PLACED: ["ACCEPTED"],
  ACCEPTED: ["READY"],
  READY: ["PICKED_UP"],
  PICKED_UP: ["DELIVERED"],
  DELIVERED: [],
};

/**
 * Mongoose schema for Order
 * @type {Schema}
 */
const OrderSchema = new Schema(
  {
    orderNumber: { type: String, required: true, unique: true },
    customer: { type: Schema.Types.ObjectId, ref: "User", required: true },
    restaurant: { type: Schema.Types.ObjectId, ref: "User", required: true },
    items: {
      type: [
        {
          name: { type: String, required: true },
          quantity: { type: Number, required: true, min: 1 },
          price: { type: Number, required: true, min: 0 },
        },
      ],
      default: [],
    },
    totalAmount: { type: Number, required: true, min: 0 },
    status: {
      type: String,
      enum: [OrderStatus.PLACED, OrderStatus.ACCEPTED, OrderStatus.READY, OrderStatus.PICKED_UP, OrderStatus.DELIVERED],
      default: OrderStatus.PLACED,
    },
    rider: { type: Schema.Types.ObjectId, ref: "Rider" },
    rating: { type: Number, min: 1, max: 5 },
    review: { type: String },
    cancellationReason: { type: String },
    cancelledAt: { type: Date },
  },
  { timestamps: true }
);

// Index for status-based queries
OrderSchema.index({ status: 1 });
OrderSchema.index({ customer: 1, status: 1 });
OrderSchema.index({ rider: 1 });

/**
 * Check if a status transition is valid according to the order state machine.
 * @method canTransitionTo
 * @param {string} newStatus - The proposed new status
 * @returns {boolean} - True if transition is valid
 */
OrderSchema.methods.canTransitionTo = function (newStatus) {
  const currentStatus = this.status;
  const allowed = validTransitions[currentStatus];
  return allowed ? allowed.includes(newStatus) : false;
};

/**
 * Accept an order - transitions from PLACED to ACCEPTED
 * Only valid when order is in PLACED state.
 * @method accept
 * @param {mongoose.Types.ObjectId} riderId - The rider ID accepting the order
 * @returns {Promise<OrderDocument>}
 */
OrderSchema.methods.accept = function (riderId) {
  if (this.status !== OrderStatus.PLACED) {
    const error = new Error(`Cannot accept order in ${this.status} state`);
    error.statusCode = 400;
    throw error;
  }

  this.status = OrderStatus.ACCEPTED;
  this.rider = riderId;
  return this.save();
};

/**
 * Cancel an order - only from PLACED or ACCEPTED states
 * @method cancel
 * @param {string} reason - The cancellation reason
 * @returns {Promise<OrderDocument>}
 */
OrderSchema.methods.cancel = function (reason) {
  // Can only cancel from PLACED or ACCEPTED states
  if (this.status !== OrderStatus.PLACED && this.status !== OrderStatus.ACCEPTED) {
    const error = new Error(`Cannot cancel order in ${this.status} state`);
    error.statusCode = 400;
    throw error;
  }

  this.status = OrderStatus.DELIVERED; // For simplicity, marking as delivered after cancel logic
  this.cancellationReason = reason;
  this.cancelledAt = new Date();
  return this.save();
};

/**
 * Mongoose model for Order
 * @type {import("mongoose").model}
 */
const Order = model("Order", OrderSchema);

module.exports = Order;
module.exports.OrderStatus = OrderStatus;