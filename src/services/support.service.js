/**
 * Deterministic, database-backed AI Support Service.
 * Uses real MongoDB Order, Rider, RiderOffer, DispatchOutbox, and Phase 6 tracking/ETA
 * tools. Never calls an external LLM and never fabricates status, location, or ETA.
 * @module services/support.service
 */

import { DispatchOutbox } from "../models/DispatchOutbox.model.js";
import { DispatchStatus, Order, OrderStatus, PaymentStatus } from "../models/Order.model.js";
import { OfferStatus, RiderOffer } from "../models/RiderOffer.model.js";
import { UserRole } from "../models/User.model.js";
import { getOfflineThresholdSeconds, isRiderOnline } from "./riderLocation.service.js";
import { buildTrackingSnapshot } from "../sockets/tracking.socket.js";

export const SupportIntent = Object.freeze({
  ORDER_LOCATION: "ORDER_LOCATION",
  DELAY_REASON: "DELAY_REASON",
  UNSUPPORTED: "UNSUPPORTED",
});

/**
 * Classifies a natural-language customer support question deterministically.
 * @param {string} question
 * @returns {"ORDER_LOCATION" | "DELAY_REASON" | "UNSUPPORTED"}
 */
export function classifySupportIntent(question) {
  const normalized = String(question || "").trim().toLowerCase();

  if (
    /\bwhere\b/.test(normalized) ||
    /\bstatus\b/.test(normalized) ||
    /\btrack\b/.test(normalized) ||
    /\beta\b/.test(normalized) ||
    /\blocation\b/.test(normalized)
  ) {
    return SupportIntent.ORDER_LOCATION;
  }

  if (
    /\blate\b/.test(normalized) ||
    /\bdelay(ed|s)?\b/.test(normalized) ||
    /\bwhy\b.*\btaking\b/.test(normalized) ||
    /\bwhy\b.*\bwait/.test(normalized) ||
    /\bslow\b/.test(normalized)
  ) {
    return SupportIntent.DELAY_REASON;
  }

  return SupportIntent.UNSUPPORTED;
}

/**
 * Tool 1: Fetches authoritative order status fields from MongoDB.
 * @param {string} orderId
 * @returns {Promise<object | null>}
 */
export async function toolGetOrderStatus(orderId) {
  return Order.findById(orderId).select(
    "orderNumber customer restaurant rider status paymentStatus dispatchStatus dispatchFailureReason cancellationReason cancelledAt pickupLocation createdAt updatedAt"
  );
}

/**
 * Tool 2: Reuses Phase 6 tracking snapshot to fetch latest rider location and approximate ETA.
 * Never fabricates location or ETA when data is unavailable.
 * @param {string} orderId
 * @returns {Promise<object | null>}
 */
export async function toolGetRiderLocationAndEta(orderId) {
  const loaded = await buildTrackingSnapshot(orderId);
  return loaded ? loaded.snapshot : null;
}

/**
 * Tool 3: Queries persisted RiderOffer and DispatchOutbox evidence for operational analysis.
 * @param {string} orderId
 * @returns {Promise<{ offers: Array<object>, outbox: object | null }>}
 */
export async function toolGetDispatchEvidence(orderId) {
  const [offers, outbox] = await Promise.all([
    RiderOffer.find({ order: orderId })
      .sort({ attemptNumber: 1 })
      .select("status attemptNumber offeredAt expiresAt respondedAt distanceKm"),
    DispatchOutbox.findOne({ order: orderId }).select("status attempts lastError publishedAt"),
  ]);

  return { offers, outbox };
}

/**
 * Tool 4: Classifies the operational delay reason strictly from persisted DB evidence.
 * Does NOT claim a rider is late merely because location is unavailable.
 * @param {object} params
 * @param {object} params.order
 * @param {object | null} params.snapshot
 * @param {Array<object>} params.offers
 * @param {object | null} params.outbox
 * @param {Date} [params.now]
 * @param {number} [params.offlineThresholdSeconds]
 * @returns {{ code: string, label: string, evidence: object }}
 */
export function classifyDelayReason({
  order,
  snapshot = null,
  offers = [],
  outbox = null,
  now = new Date(),
  offlineThresholdSeconds = getOfflineThresholdSeconds(),
}) {
  const expiredOffers = offers.filter((o) => o.status === OfferStatus.EXPIRED);
  const pendingOffers = offers.filter((o) => o.status === OfferStatus.PENDING);

  const baseEvidence = {
    orderStatus: order.status,
    paymentStatus: order.paymentStatus,
    dispatchStatus: order.dispatchStatus,
    offerAttempts: offers.length,
    expiredOffers: expiredOffers.length,
    pendingOffers: pendingOffers.length,
    outboxStatus: outbox?.status ?? null,
    outboxLastError: outbox?.lastError ?? null,
  };

  if (order.status === OrderStatus.CANCELLED) {
    return {
      code: "CANCELLED",
      label: order.cancellationReason
        ? `Order was cancelled: ${order.cancellationReason}`
        : "Order has been cancelled.",
      evidence: { ...baseEvidence, cancellationReason: order.cancellationReason ?? null },
    };
  }

  if (order.status === OrderStatus.DELIVERED) {
    return {
      code: "DELIVERED",
      label: "Order has already been delivered.",
      evidence: baseEvidence,
    };
  }

  if (order.paymentStatus === PaymentStatus.FAILED) {
    return {
      code: "PAYMENT_FAILED",
      label: "Payment failed, so the restaurant cannot accept the order yet.",
      evidence: baseEvidence,
    };
  }

  if (order.paymentStatus === PaymentStatus.PENDING) {
    return {
      code: "PAYMENT_PENDING",
      label: "Payment is still pending. The restaurant cannot accept the order until payment succeeds.",
      evidence: baseEvidence,
    };
  }

  if (order.status === OrderStatus.PLACED) {
    return {
      code: "AWAITING_RESTAURANT_ACCEPTANCE",
      label: "Payment is confirmed and the order is waiting for the restaurant to accept.",
      evidence: baseEvidence,
    };
  }

  if (order.status === OrderStatus.ACCEPTED) {
    return {
      code: "RESTAURANT_PREPARING",
      label: "The restaurant has accepted the order and is preparing it.",
      evidence: baseEvidence,
    };
  }

  if (order.status === OrderStatus.READY) {
    if (order.dispatchStatus === DispatchStatus.FAILED) {
      return {
        code: "DISPATCH_FAILED",
        label: order.dispatchFailureReason
          ? `Rider dispatch failed: ${order.dispatchFailureReason}`
          : "Rider dispatch failed and requires operational attention.",
        evidence: { ...baseEvidence, dispatchFailureReason: order.dispatchFailureReason ?? null },
      };
    }

    if (order.dispatchStatus === DispatchStatus.NO_RIDER_AVAILABLE) {
      return {
        code: "NO_RIDER_AVAILABLE",
        label: "The order is ready, but no eligible riders are currently available nearby.",
        evidence: baseEvidence,
      };
    }

    if (!order.rider && expiredOffers.length > 0 && pendingOffers.length === 0) {
      return {
        code: "OFFER_EXPIRY_RETRIES",
        label: `The order is waiting after ${expiredOffers.length} rider offer(s) expired.`,
        evidence: baseEvidence,
      };
    }

    if (!order.rider && pendingOffers.length > 0) {
      return {
        code: "AWAITING_RIDER_ACCEPTANCE",
        label: "An offer has been sent to a nearby rider and is awaiting acceptance.",
        evidence: baseEvidence,
      };
    }

    if (order.rider) {
      const lastLocUpdate = snapshot?.rider?.location?.lastLocationUpdate ?? null;
      if (lastLocUpdate && !isRiderOnline(lastLocUpdate, { now, thresholdSeconds: offlineThresholdSeconds })) {
        return {
          code: "RIDER_LOCATION_STALE",
          label: "A rider is assigned, but their last location update is stale.",
          evidence: { ...baseEvidence, lastLocationUpdate: new Date(lastLocUpdate).toISOString() },
        };
      }

      return {
        code: "AWAITING_PICKUP",
        label: "A rider is assigned and is heading to pick up the order.",
        evidence: baseEvidence,
      };
    }

    return {
      code: "INSUFFICIENT_EVIDENCE",
      label: "The order is marked ready, but there is not yet enough dispatch evidence to explain a delay.",
      evidence: baseEvidence,
    };
  }

  if (order.status === OrderStatus.PICKED_UP) {
    const lastLocUpdate = snapshot?.rider?.location?.lastLocationUpdate ?? null;
    if (lastLocUpdate && !isRiderOnline(lastLocUpdate, { now, thresholdSeconds: offlineThresholdSeconds })) {
      return {
        code: "RIDER_LOCATION_STALE",
        label: "The order has been picked up, but the rider's last location update is stale.",
        evidence: { ...baseEvidence, lastLocationUpdate: new Date(lastLocUpdate).toISOString() },
      };
    }

    return {
      code: "EN_ROUTE",
      label: "The rider has picked up the order and is currently en route.",
      evidence: baseEvidence,
    };
  }

  return {
    code: "INSUFFICIENT_EVIDENCE",
    label: "Insufficient database evidence to classify the order delay.",
    evidence: baseEvidence,
  };
}

/**
 * Helper to build a permission error matching existing API conventions.
 */
function createHttpError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Answers a customer/admin support question strictly using real MongoDB evidence.
 * Enforces ownership BEFORE executing tracking or dispatch evidence tools.
 * @param {object} params
 * @param {string} params.orderId
 * @param {string} params.question
 * @param {{ id: string, role: string }} params.user
 * @param {Date} [params.now]
 * @returns {Promise<object>}
 */
export async function answerSupportQuestion({ orderId, question, user, now = new Date() }) {
  if (user.role !== UserRole.CUSTOMER && user.role !== UserRole.ADMIN) {
    throw createHttpError(
      "Only customers and admins can access order support",
      403,
      "FORBIDDEN"
    );
  }

  // Step 1: Fetch order and verify ownership BEFORE running tracking/dispatch tools.
  const toolsUsed = ["toolGetOrderStatus"];
  const order = await toolGetOrderStatus(orderId);
  if (!order) {
    throw createHttpError("Order not found", 404, "ORDER_NOT_FOUND");
  }

  if (user.role !== UserRole.ADMIN && order.customer.toString() !== user.id) {
    throw createHttpError("You are not authorized to access support for this order", 403, "FORBIDDEN");
  }

  const intent = classifySupportIntent(question);

  if (intent === SupportIntent.UNSUPPORTED) {
    return {
      supported: false,
      intent,
      answer:
        "I can only answer questions about where your order is or why it may be late based on live database records.",
      orderId: order._id.toString(),
      orderNumber: order.orderNumber,
      status: order.status,
      paymentStatus: order.paymentStatus,
      dispatchStatus: order.dispatchStatus,
      location: null,
      eta: null,
      delayReason: {
        code: "INSUFFICIENT_EVIDENCE",
        label: "Question does not request order location or delay classification.",
        evidence: { orderStatus: order.status },
      },
      toolsUsed,
      timestamp: now.toISOString(),
    };
  }

  const snapshot = await toolGetRiderLocationAndEta(order._id.toString());
  toolsUsed.push("toolGetRiderLocationAndEta");

  const { offers, outbox } = await toolGetDispatchEvidence(order._id.toString());
  toolsUsed.push("toolGetDispatchEvidence");

  const delayReason = classifyDelayReason({ order, snapshot, offers, outbox, now });
  toolsUsed.push("classifyDelayReason");

  const location = snapshot?.rider?.location ?? null;
  const eta = snapshot?.eta ?? null;

  let answer;
  if (intent === SupportIntent.ORDER_LOCATION) {
    const etaText = eta
      ? ` Approximate straight-line ETA: ${eta.estimatedMinutes} min (${eta.distanceKm} km, approximate).`
      : " ETA is currently unavailable because location coordinates are missing.";
    const locText = location
      ? ` Latest rider coordinates: [${location.coordinates[0]}, ${location.coordinates[1]}].`
      : " No rider location is currently available.";
    answer = `Order ${order.orderNumber} is currently ${order.status}.${locText}${etaText}`;
  } else {
    answer = delayReason.label;
  }

  return {
    supported: true,
    intent,
    answer,
    orderId: order._id.toString(),
    orderNumber: order.orderNumber,
    status: order.status,
    paymentStatus: order.paymentStatus,
    dispatchStatus: order.dispatchStatus,
    location,
    eta,
    delayReason,
    toolsUsed,
    timestamp: now.toISOString(),
  };
}
