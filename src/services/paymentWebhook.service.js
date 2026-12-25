/**
 * Idempotent Payment Webhook Event Processor.
 *
 * Designed for standalone MongoDB (no multi-document ACID transactions):
 * - Claims each event ID via a unique index in `PROCESSING` state first.
 * - Never marks an event `PROCESSED` until the Order payment update succeeds.
 * - Recovers `FAILED` or stale `PROCESSING` events safely on retry.
 * - Validates payment amount strictly against `order.totalAmount`.
 * - Preserves Phase 3 order lifecycle (updates `paymentStatus`, not `order.status`).
 *
 * @module services/paymentWebhook.service
 */

import mongoose from "mongoose";
import { Order, OrderStatus, PaymentStatus } from "../models/Order.model.js";
import {
  PaymentWebhookEvent,
  WebhookEventStatus,
} from "../models/PaymentWebhookEvent.model.js";

const DEFAULT_STALE_PROCESSING_MS = 30_000;

function createAppError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Atomically claims an event ID for processing.
 * Returns `{ claimed: true, record }` if caller owns processing,
 * or `{ claimed: false, duplicate: true, record }` if already completed.
 * Throws `409 EVENT_IN_PROGRESS` if another active worker is currently processing it.
 * @param {object} params
 */
async function claimWebhookEvent({ eventId, type, orderId, now, staleProcessingMs }) {
  try {
    const record = await PaymentWebhookEvent.create({
      eventId,
      type,
      orderId: orderId ? String(orderId) : null,
      status: WebhookEventStatus.PROCESSING,
      attempts: 1,
    });
    return { claimed: true, record };
  } catch (err) {
    if (err?.code !== 11000) throw err;
  }

  const existing = await PaymentWebhookEvent.findOne({ eventId });
  if (!existing) {
    throw createAppError("Webhook event state changed concurrently; please retry", 409, "EVENT_RETRY");
  }

  if (
    existing.status === WebhookEventStatus.PROCESSED ||
    existing.status === WebhookEventStatus.IGNORED
  ) {
    return { claimed: false, duplicate: true, record: existing };
  }

  const isStaleProcessing =
    existing.status === WebhookEventStatus.PROCESSING &&
    now.getTime() - existing.updatedAt.getTime() >= staleProcessingMs;

  if (existing.status === WebhookEventStatus.FAILED || isStaleProcessing) {
    const reclaimed = await PaymentWebhookEvent.findOneAndUpdate(
      { _id: existing._id, status: existing.status, updatedAt: existing.updatedAt },
      {
        $set: { status: WebhookEventStatus.PROCESSING, lastError: null },
        $inc: { attempts: 1 },
      },
      { returnDocument: "after" }
    );
    if (reclaimed) {
      return { claimed: true, record: reclaimed };
    }
  }

  throw createAppError("Webhook event is currently being processed", 409, "EVENT_IN_PROGRESS");
}

/**
 * Processes a verified payment webhook event idempotently.
 * @param {object} params
 * @param {{ id: string, type: string, data?: { order_id?: string, amount?: number } }} params.event
 * @param {Date} [params.now]
 * @param {number} [params.staleProcessingMs]
 * @returns {Promise<object>}
 */
export async function processPaymentWebhookEvent({
  event,
  now = new Date(),
  staleProcessingMs = DEFAULT_STALE_PROCESSING_MS,
}) {
  const { id: eventId, type, data = {} } = event;
  const orderId = data.order_id;
  const amount = data.amount;

  const claim = await claimWebhookEvent({ eventId, type, orderId, now, staleProcessingMs });
  if (!claim.claimed) {
    return {
      received: true,
      duplicate: true,
      eventId,
      type,
      status: claim.record.status,
    };
  }

  const record = claim.record;

  try {
    if (type !== "payment.succeeded" && type !== "payment.failed") {
      await PaymentWebhookEvent.findByIdAndUpdate(record._id, {
        $set: { status: WebhookEventStatus.IGNORED, processedAt: now },
      });
      return { received: true, duplicate: false, ignored: true, eventId, type };
    }

    if (!orderId || !mongoose.isValidObjectId(orderId)) {
      await PaymentWebhookEvent.findByIdAndUpdate(record._id, {
        $set: { status: WebhookEventStatus.FAILED, lastError: "Invalid or missing order_id" },
      });
      throw createAppError("Invalid or missing data.order_id", 400, "INVALID_ORDER_ID");
    }

    const order = await Order.findById(orderId);
    if (!order) {
      await PaymentWebhookEvent.findByIdAndUpdate(record._id, {
        $set: { status: WebhookEventStatus.FAILED, lastError: "Order not found" },
      });
      throw createAppError("Order not found", 404, "ORDER_NOT_FOUND");
    }

    if (order.status === OrderStatus.CANCELLED) {
      await PaymentWebhookEvent.findByIdAndUpdate(record._id, {
        $set: { status: WebhookEventStatus.IGNORED, lastError: "Order is cancelled", processedAt: now },
      });
      throw createAppError("Cannot apply payment to a cancelled order", 409, "ORDER_CANCELLED");
    }

    if (type === "payment.succeeded") {
      if (order.paymentStatus === PaymentStatus.PAID) {
        // Crash-recovery path: same winning event ID retried after Order became PAID
        // but before PaymentWebhookEvent was marked PROCESSED.
        if (order.paymentEventId && order.paymentEventId === eventId) {
          await PaymentWebhookEvent.findByIdAndUpdate(record._id, {
            $set: { status: WebhookEventStatus.PROCESSED, processedAt: now, lastError: null },
          });
          return {
            received: true,
            duplicate: true,
            recovered: true,
            eventId,
            type,
            orderId: order._id.toString(),
            paymentStatus: order.paymentStatus,
          };
        }

        await PaymentWebhookEvent.findByIdAndUpdate(record._id, {
          $set: { status: WebhookEventStatus.IGNORED, lastError: "Order already paid", processedAt: now },
        });
        throw createAppError("Order has already been paid", 409, "ORDER_ALREADY_PAID");
      }

      if (typeof amount !== "number" || !Number.isFinite(amount)) {
        await PaymentWebhookEvent.findByIdAndUpdate(record._id, {
          $set: { status: WebhookEventStatus.FAILED, lastError: "Missing or invalid amount" },
        });
        throw createAppError("Valid numeric data.amount is required", 400, "INVALID_AMOUNT");
      }

      if (Math.abs(amount - order.totalAmount) > 0.001) {
        await PaymentWebhookEvent.findByIdAndUpdate(record._id, {
          $set: {
            status: WebhookEventStatus.FAILED,
            lastError: `Amount mismatch: expected ${order.totalAmount}, received ${amount}`,
          },
        });
        throw createAppError("Payment amount does not match order total", 400, "AMOUNT_MISMATCH");
      }

      // Single-document atomic update stores both paymentStatus and winning paymentEventId together.
      const updatedOrder = await Order.findOneAndUpdate(
        {
          _id: order._id,
          status: { $ne: OrderStatus.CANCELLED },
          paymentStatus: { $in: [PaymentStatus.PENDING, PaymentStatus.FAILED] },
        },
        { $set: { paymentStatus: PaymentStatus.PAID, paymentEventId: eventId } },
        { returnDocument: "after" }
      );

      if (!updatedOrder) {
        const latest = await Order.findById(order._id).select("paymentStatus paymentEventId");
        if (latest?.paymentStatus === PaymentStatus.PAID && latest.paymentEventId === eventId) {
          await PaymentWebhookEvent.findByIdAndUpdate(record._id, {
            $set: { status: WebhookEventStatus.PROCESSED, processedAt: now, lastError: null },
          });
          return {
            received: true,
            duplicate: true,
            recovered: true,
            eventId,
            type,
            orderId: order._id.toString(),
            paymentStatus: latest.paymentStatus,
          };
        }

        await PaymentWebhookEvent.findByIdAndUpdate(record._id, {
          $set: { status: WebhookEventStatus.IGNORED, lastError: "Concurrent payment state change", processedAt: now },
        });
        throw createAppError("Order payment state changed concurrently", 409, "ORDER_ALREADY_PAID");
      }

      await PaymentWebhookEvent.findByIdAndUpdate(record._id, {
        $set: { status: WebhookEventStatus.PROCESSED, processedAt: now, lastError: null },
      });

      return {
        received: true,
        duplicate: false,
        eventId,
        type,
        orderId: updatedOrder._id.toString(),
        paymentStatus: updatedOrder.paymentStatus,
      };
    }

    // type === "payment.failed"
    const updatedFailed = await Order.findOneAndUpdate(
      {
        _id: order._id,
        status: { $ne: OrderStatus.CANCELLED },
        paymentStatus: PaymentStatus.PENDING,
      },
      { $set: { paymentStatus: PaymentStatus.FAILED } },
      { returnDocument: "after" }
    );

    await PaymentWebhookEvent.findByIdAndUpdate(record._id, {
      $set: { status: WebhookEventStatus.PROCESSED, processedAt: now, lastError: null },
    });

    return {
      received: true,
      duplicate: false,
      eventId,
      type,
      orderId: order._id.toString(),
      paymentStatus: updatedFailed ? updatedFailed.paymentStatus : order.paymentStatus,
    };
  } catch (err) {
    // Only flip still-PROCESSING records to FAILED on unexpected infrastructure errors.
    if (!err.statusCode || err.statusCode >= 500) {
      await PaymentWebhookEvent.findOneAndUpdate(
        { _id: record._id, status: WebhookEventStatus.PROCESSING },
        { $set: { status: WebhookEventStatus.FAILED, lastError: err.message } }
      ).catch(() => {});
    }
    throw err;
  }
}
