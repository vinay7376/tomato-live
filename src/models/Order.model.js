/**
 * Order Model for Tomato Live Backend
 * Manages the order lifecycle state machine:
 * PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
 * Cancellation is permitted only from PLACED or ACCEPTED.
 * @module models/Order.model
 */

import mongoose from "mongoose";

const { Schema, model } = mongoose;

/**
 * Supported order lifecycle statuses.
 * @readonly
 */
export const OrderStatus = Object.freeze({
  PLACED: "PLACED",
  ACCEPTED: "ACCEPTED",
  READY: "READY",
  PICKED_UP: "PICKED_UP",
  DELIVERED: "DELIVERED",
  CANCELLED: "CANCELLED",
});

export const ORDER_STATUSES = Object.freeze(Object.values(OrderStatus));

/**
 * Payment states tracked on an order.
 * Payment webhook updates belong to Phase 6; orders start in PENDING.
 * @readonly
 */
export const PaymentStatus = Object.freeze({
  PENDING: "PENDING",
  PAID: "PAID",
  FAILED: "FAILED",
  REFUNDED: "REFUNDED",
});

export const PAYMENT_STATUSES = Object.freeze(Object.values(PaymentStatus));

/**
 * Asynchronous dispatch states tracked on an order.
 * @readonly
 */
export const DispatchStatus = Object.freeze({
  NONE: "NONE",
  PENDING: "PENDING",
  DISPATCHING: "DISPATCHING",
  ASSIGNED: "ASSIGNED",
  NO_RIDER_AVAILABLE: "NO_RIDER_AVAILABLE",
  FAILED: "FAILED",
});

export const DISPATCH_STATUSES = Object.freeze(Object.values(DispatchStatus));

/**
 * Explicit allowed transitions for the order state machine.
 * DELIVERED and CANCELLED are terminal states.
 */
export const ORDER_STATUS_TRANSITIONS = Object.freeze({
  [OrderStatus.PLACED]: Object.freeze([OrderStatus.ACCEPTED, OrderStatus.CANCELLED]),
  [OrderStatus.ACCEPTED]: Object.freeze([OrderStatus.READY, OrderStatus.CANCELLED]),
  [OrderStatus.READY]: Object.freeze([OrderStatus.PICKED_UP]),
  [OrderStatus.PICKED_UP]: Object.freeze([OrderStatus.DELIVERED]),
  [OrderStatus.DELIVERED]: Object.freeze([]),
  [OrderStatus.CANCELLED]: Object.freeze([]),
});

/**
 * States from which an order can be cancelled.
 */
export const CANCELLABLE_STATUSES = Object.freeze([
  OrderStatus.PLACED,
  OrderStatus.ACCEPTED,
]);

/**
 * Removes internal Mongoose fields when serializing an Order document.
 * @param {object} _doc
 * @param {object} ret
 * @returns {object}
 */
function sanitizeOrderTransform(_doc, ret) {
  delete ret.__v;
  return ret;
}

const orderItemSchema = new Schema(
  {
    name: {
      type: String,
      required: [true, "Item name is required"],
      trim: true,
      minlength: [1, "Item name cannot be empty"],
      maxlength: [100, "Item name must be at most 100 characters"],
    },
    quantity: {
      type: Number,
      required: [true, "Item quantity is required"],
      min: [1, "Item quantity must be at least 1"],
      validate: {
        validator: Number.isInteger,
        message: "Item quantity must be a whole number",
      },
    },
    price: {
      type: Number,
      required: [true, "Item price is required"],
      min: [0.01, "Item price must be greater than 0"],
    },
  },
  { _id: false }
);

const pickupPointSchema = new Schema(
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
        validator: (coords) => {
          if (!Array.isArray(coords) || coords.length !== 2) return false;
          const [lon, lat] = coords;
          return (
            Number.isFinite(lon) &&
            Number.isFinite(lat) &&
            lon >= -180 &&
            lon <= 180 &&
            lat >= -90 &&
            lat <= 90
          );
        },
        message: "pickupLocation coordinates must be [longitude, latitude]",
      },
    },
  },
  { _id: false }
);

const orderSchema = new Schema(
  {
    orderNumber: {
      type: String,
      required: [true, "Order number is required"],
      unique: true,
      trim: true,
    },
    customer: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: [true, "Customer is required"],
    },
    restaurant: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: [true, "Restaurant is required"],
    },
    rider: {
      type: Schema.Types.ObjectId,
      ref: "Rider",
      default: null,
    },
    items: {
      type: [orderItemSchema],
      required: [true, "Order items are required"],
      validate: {
        validator: (items) => Array.isArray(items) && items.length > 0,
        message: "Order must contain at least one item",
      },
    },
    totalAmount: {
      type: Number,
      required: [true, "Total amount is required"],
      min: [0, "Total amount cannot be negative"],
    },
    status: {
      type: String,
      enum: {
        values: ORDER_STATUSES,
        message: "Invalid order status",
      },
      default: OrderStatus.PLACED,
      required: true,
    },
    paymentStatus: {
      type: String,
      enum: {
        values: PAYMENT_STATUSES,
        message: "Invalid payment status",
      },
      default: PaymentStatus.PENDING,
      required: true,
    },
    // Stores the winning webhook event ID atomically alongside paymentStatus=PAID
    // so retries after a crash before PaymentWebhookEvent completion succeed idempotently.
    paymentEventId: {
      type: String,
      trim: true,
      default: null,
    },
    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: [128, "Idempotency-Key must be at most 128 characters"],
    },
    pickupLocation: {
      type: pickupPointSchema,
      default: undefined,
    },
    dispatchStatus: {
      type: String,
      enum: DISPATCH_STATUSES,
      default: DispatchStatus.NONE,
      required: true,
    },
    dispatchFailureReason: {
      type: String,
      trim: true,
      default: null,
    },
    cancellationReason: {
      type: String,
      trim: true,
      maxlength: [300, "Cancellation reason must be at most 300 characters"],
    },
    cancelledBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
    },
    cancelledAt: {
      type: Date,
    },
    rating: {
      type: Number,
      min: 1,
      max: 5,
    },
    review: {
      type: String,
      trim: true,
      maxlength: 500,
    },
  },
  {
    timestamps: true,
    toJSON: { transform: sanitizeOrderTransform },
    toObject: { transform: sanitizeOrderTransform },
  }
);

// Query indexes for orders by status, customer, restaurant, and rider.
orderSchema.index({ status: 1 });
orderSchema.index({ customer: 1, createdAt: -1 });
orderSchema.index({ restaurant: 1, status: 1 });
orderSchema.index({ rider: 1, status: 1 });

// Unique partial index guarantees idempotency per customer without colliding
// on orders that do not provide an Idempotency-Key header.
orderSchema.index(
  { customer: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string" } },
  }
);

/**
 * Checks whether transitioning from the current status to `nextStatus` is legal.
 * @param {string} nextStatus
 * @returns {boolean}
 */
orderSchema.methods.canTransitionTo = function (nextStatus) {
  const allowed = ORDER_STATUS_TRANSITIONS[this.status];
  return Array.isArray(allowed) ? allowed.includes(nextStatus) : false;
};

/**
 * Checks whether the order can still be cancelled in its current status.
 * @returns {boolean}
 */
orderSchema.methods.canBeCancelled = function () {
  return CANCELLABLE_STATUSES.includes(this.status);
};

/**
 * Transitions the order to `nextStatus` after enforcing state-machine and payment guards.
 * @param {string} nextStatus
 * @param {object} [options]
 * @param {string | mongoose.Types.ObjectId} [options.actorId]
 * @param {string} [options.reason]
 * @returns {Promise<import("mongoose").Document>}
 */
orderSchema.methods.transitionTo = function (nextStatus, { actorId, reason } = {}) {
  if (!this.canTransitionTo(nextStatus)) {
    const error = new Error(`Invalid status transition from ${this.status} to ${nextStatus}`);
    error.statusCode = 409;
    error.code = "INVALID_STATUS_TRANSITION";
    throw error;
  }

  if (nextStatus === OrderStatus.ACCEPTED && this.paymentStatus !== PaymentStatus.PAID) {
    const error = new Error("Order cannot be accepted before successful payment");
    error.statusCode = 409;
    error.code = "PAYMENT_REQUIRED";
    throw error;
  }

  this.status = nextStatus;

  if (nextStatus === OrderStatus.CANCELLED) {
    this.cancelledAt = new Date();
    if (actorId) this.cancelledBy = actorId;
    if (reason) this.cancellationReason = reason;
  }

  return this.save();
};

/**
 * Cancels an order if it is in PLACED or ACCEPTED status.
 * @param {string} [reason]
 * @param {string | mongoose.Types.ObjectId} [cancelledBy]
 * @returns {Promise<import("mongoose").Document>}
 */
orderSchema.methods.cancel = function (reason, cancelledBy) {
  if (!this.canBeCancelled()) {
    const error = new Error(`Cannot cancel order in ${this.status} state`);
    error.statusCode = 409;
    error.code = "CANCELLATION_NOT_ALLOWED";
    throw error;
  }

  return this.transitionTo(OrderStatus.CANCELLED, { actorId: cancelledBy, reason });
};

export const Order = mongoose.models.Order || model("Order", orderSchema);

export default Order;
