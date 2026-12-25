/**
 * Asynchronous Smart Dispatch Service.
 * Orchestrates reliable outbox publishing, nearest eligible rider selection,
 * timed 30-second rider offers, expiry fallback, and atomic offer acceptance.
 *
 * Concurrency & MongoDB topology note:
 * Local MongoDB may run as a standalone instance without multi-document transactions.
 * All state transitions use single-document atomic conditional `findOneAndUpdate`
 * predicates with explicit compensation/rollback on downstream failures.
 * @module services/dispatch.service
 */

import {
  getDispatchSearchRadiusKm,
  getMaxActiveOrdersPerRider,
  getOfferTimeoutSeconds,
} from "../config/dispatch.config.js";
import { DispatchOutbox, OutboxStatus } from "../models/DispatchOutbox.model.js";
import { DispatchStatus, Order, OrderStatus } from "../models/Order.model.js";
import { Rider, RiderStatus } from "../models/Rider.model.js";
import { OfferStatus, RiderOffer } from "../models/RiderOffer.model.js";
import { enqueueOfferExpiry, enqueueOrderDispatch } from "../queues/dispatch.queue.js";
import { discoverNearbyEligibleRiders } from "./riderLocation.service.js";

/**
 * Helper to construct an application error with HTTP statusCode and code.
 * @param {string} message
 * @param {number} statusCode
 * @param {string} code
 * @returns {Error}
 */
function createAppError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Records a READY dispatch event in MongoDB outbox and attempts to enqueue it in BullMQ.
 * If BullMQ/Redis fails, the outbox record stays PENDING with `lastError` so a recovery
 * publisher can retry safely (at-least-once delivery with idempotent processing).
 * @param {string | object} orderId
 * @param {object} [options]
 * @param {object} [options.queue]
 * @returns {Promise<{ outbox: object, enqueued: boolean, error?: string }>}
 */
export async function triggerOrderDispatch(orderId, { queue } = {}) {
  const id = String(orderId);

  const outbox = await DispatchOutbox.findOneAndUpdate(
    { order: id },
    {
      $setOnInsert: {
        order: id,
        eventType: "ORDER_READY",
        status: OutboxStatus.PENDING,
        attempts: 0,
      },
    },
    { upsert: true, returnDocument: "after" }
  );

  if (outbox.status === OutboxStatus.PUBLISHED) {
    return { outbox, enqueued: true };
  }

  try {
    await enqueueOrderDispatch(id, { queue });
    const published = await DispatchOutbox.findOneAndUpdate(
      { _id: outbox._id, status: { $ne: OutboxStatus.PUBLISHED } },
      {
        $set: {
          status: OutboxStatus.PUBLISHED,
          publishedAt: new Date(),
          lastError: null,
        },
        $inc: { attempts: 1 },
      },
      { returnDocument: "after" }
    );
    return { outbox: published || outbox, enqueued: true };
  } catch (err) {
    const updated = await DispatchOutbox.findOneAndUpdate(
      { _id: outbox._id },
      {
        $set: {
          status: OutboxStatus.PENDING,
          lastError: err.message,
        },
        $inc: { attempts: 1 },
      },
      { returnDocument: "after" }
    );
    return { outbox: updated || outbox, enqueued: false, error: err.message };
  }
}

/**
 * Re-publishes PENDING DispatchOutbox events into BullMQ (recovery worker / cron helper).
 * @param {object} [options]
 * @param {number} [options.limit]
 * @param {object} [options.queue]
 * @returns {Promise<{ attempted: number, published: number, failed: number }>}
 */
export async function publishPendingDispatchEvents({ limit = 25, queue } = {}) {
  const pending = await DispatchOutbox.find({ status: OutboxStatus.PENDING })
    .sort({ createdAt: 1 })
    .limit(limit);

  let published = 0;
  let failed = 0;

  for (const event of pending) {
    const result = await triggerOrderDispatch(event.order, { queue });
    if (result.enqueued) published += 1;
    else failed += 1;
  }

  return { attempted: pending.length, published, failed };
}

/** Order statuses where a rider is actively holding an assigned order. */
export const ACTIVE_ASSIGNED_ORDER_STATUSES = Object.freeze([
  OrderStatus.ACCEPTED,
  OrderStatus.READY,
  OrderStatus.PICKED_UP,
]);

/**
 * Reconciles READY orders whose DispatchOutbox record was never created
 * (e.g., process crashed or DB write failed between Order READY update and outbox upsert).
 * Uses a grace window (`graceMs`) so it never races with in-flight HTTP requests.
 * Only touches orders with `{ status: READY, rider: null, dispatchStatus: PENDING }`.
 * @param {object} [options]
 * @param {number} [options.limit]
 * @param {number} [options.graceMs]
 * @param {Date} [options.now]
 * @param {object} [options.queue]
 * @returns {Promise<{ scanned: number, recovered: number, failed: number }>}
 */
export async function reconcileMissingDispatchOutbox({
  limit = 25,
  graceMs = 5000,
  now = new Date(),
  queue,
} = {}) {
  const cutoff = new Date(now.getTime() - graceMs);
  const orphanedOrders = await Order.find({
    status: OrderStatus.READY,
    rider: null,
    dispatchStatus: DispatchStatus.PENDING,
    updatedAt: { $lte: cutoff },
  })
    .select("_id")
    .limit(limit);

  let recovered = 0;
  let failed = 0;

  for (const order of orphanedOrders) {
    const existingOutbox = await DispatchOutbox.findOne({ order: order._id }).select("_id status");
    if (existingOutbox && existingOutbox.status === OutboxStatus.PUBLISHED) {
      continue;
    }
    const result = await triggerOrderDispatch(order._id, { queue });
    if (result.enqueued) recovered += 1;
    else failed += 1;
  }

  return { scanned: orphanedOrders.length, recovered, failed };
}

/**
 * Safely reconciles rider capacity leaked by hard crashes between
 * Step 1 (capacity increment), Step 2 (offer claim), and Step 3 (order assignment).
 *
 * Guarantees:
 * - Never decrements `activeOrders` below the rider's actual assigned active Order count.
 * - Uses conditional update matching the observed `activeOrders` so concurrent accepts win cleanly.
 * - Ignores documents updated within `graceMs` so in-flight accept requests are never disrupted.
 * - Expires orphaned ACCEPTED offers whose Order was never assigned (`rider: null`).
 *
 * @param {object} [options]
 * @param {number} [options.graceMs]
 * @param {Date} [options.now]
 * @param {number} [options.limit]
 * @returns {Promise<{ ridersReconciled: number, offersRecovered: number }>}
 */
export async function reconcileRiderCapacity({
  graceMs = 10_000,
  now = new Date(),
  limit = 50,
} = {}) {
  const cutoff = new Date(now.getTime() - graceMs);

  // 1. Recover orphaned ACCEPTED offers older than graceMs whose order is still unassigned.
  const staleAcceptedOffers = await RiderOffer.find({
    status: OfferStatus.ACCEPTED,
    updatedAt: { $lte: cutoff },
  })
    .select("_id order rider")
    .limit(limit);

  let offersRecovered = 0;
  for (const offer of staleAcceptedOffers) {
    const order = await Order.findById(offer.order).select("_id rider");
    if (!order || !order.rider || order.rider.toString() !== offer.rider.toString()) {
      const flipped = await RiderOffer.findOneAndUpdate(
        { _id: offer._id, status: OfferStatus.ACCEPTED },
        { $set: { status: OfferStatus.EXPIRED, respondedAt: now } },
        { returnDocument: "after" }
      );
      if (flipped) offersRecovered += 1;
    }
  }

  // 2. Reconcile riders whose activeOrders exceeds actual assigned active orders in MongoDB.
  const riders = await Rider.find({
    activeOrders: { $gt: 0 },
    updatedAt: { $lte: cutoff },
  })
    .select("_id activeOrders status")
    .limit(limit);

  let ridersReconciled = 0;
  for (const rider of riders) {
    const actualActive = await Order.countDocuments({
      rider: rider._id,
      status: { $in: ACTIVE_ASSIGNED_ORDER_STATUSES },
    });

    if (rider.activeOrders > actualActive) {
      const update = { activeOrders: actualActive };
      if (actualActive === 0 && rider.status === RiderStatus.BUSY) {
        update.status = RiderStatus.AVAILABLE;
      }

      const fixed = await Rider.findOneAndUpdate(
        { _id: rider._id, activeOrders: rider.activeOrders },
        { $set: update },
        { returnDocument: "after" }
      );
      if (fixed) ridersReconciled += 1;
    }
  }

  return { ridersReconciled, offersRecovered };
}

/**
 * Selects nearby eligible riders for an order:
 * 1. Discovers fresh candidates from Redis GEO via Phase 4 service.
 * 2. Excludes riders who already received an offer for this order.
 * 3. Revalidates remaining riders in MongoDB for non-offline status and remaining capacity.
 * 4. Returns unique candidates sorted ascending by distance.
 * @param {object} order
 * @param {object} [options]
 * @returns {Promise<Array<{ riderId: string, distanceKm: number, lastSeen: string }>>}
 */
export async function selectNearestEligibleRiders(
  order,
  {
    radiusKm = getDispatchSearchRadiusKm(),
    now = new Date(),
    redis,
    excludeRiderIds = [],
    maxActiveOrders = getMaxActiveOrdersPerRider(),
  } = {}
) {
  const coords = order?.pickupLocation?.coordinates;
  if (!Array.isArray(coords) || coords.length !== 2) {
    return [];
  }

  const [longitude, latitude] = coords;
  const discovered = await discoverNearbyEligibleRiders({
    latitude,
    longitude,
    radiusKm,
    now,
    redis,
  });

  if (discovered.length === 0) return [];

  const excludedSet = new Set(excludeRiderIds.map(String));
  const seen = new Set();
  const filteredIds = [];
  const distanceMap = new Map();

  for (const candidate of discovered) {
    if (excludedSet.has(candidate.riderId) || seen.has(candidate.riderId)) continue;
    seen.add(candidate.riderId);
    filteredIds.push(candidate.riderId);
    distanceMap.set(candidate.riderId, candidate);
  }

  if (filteredIds.length === 0) return [];

  const eligibleRiders = await Rider.find({
    _id: { $in: filteredIds },
    status: { $ne: RiderStatus.OFFLINE },
    $expr: {
      $lt: ["$activeOrders", { $min: ["$capacity", maxActiveOrders] }],
    },
  }).select("_id");

  const eligibleSet = new Set(eligibleRiders.map((r) => r._id.toString()));

  return filteredIds
    .filter((id) => eligibleSet.has(id))
    .map((id) => distanceMap.get(id));
}

/**
 * Processes a `dispatch-order` BullMQ job.
 * Creates at most one PENDING offer for the nearest eligible rider and schedules
 * its delayed expiry job.
 * @param {string} orderId
 * @param {object} [options]
 * @returns {Promise<object>}
 */
export async function processDispatchJob(
  orderId,
  {
    redis,
    queue,
    now = new Date(),
    timeoutSeconds = getOfferTimeoutSeconds(),
    radiusKm = getDispatchSearchRadiusKm(),
    maxActiveOrders = getMaxActiveOrdersPerRider(),
  } = {}
) {
  const order = await Order.findById(orderId);
  if (!order) {
    return { status: "SKIPPED", reason: "ORDER_NOT_FOUND" };
  }

  if (order.status !== OrderStatus.READY) {
    return { status: "SKIPPED", reason: `ORDER_STATUS_${order.status}` };
  }

  if (order.rider) {
    return { status: "SKIPPED", reason: "ALREADY_ASSIGNED" };
  }

  const coords = order?.pickupLocation?.coordinates;
  if (!Array.isArray(coords) || coords.length !== 2) {
    await Order.findByIdAndUpdate(order._id, {
      $set: {
        dispatchStatus: DispatchStatus.FAILED,
        dispatchFailureReason: "Missing pickupLocation coordinates for dispatch",
      },
    });
    return { status: "FAILED", reason: "MISSING_PICKUP_LOCATION" };
  }

  // Check if an active PENDING offer already exists.
  const activeOffer = await RiderOffer.findOne({
    order: order._id,
    status: OfferStatus.PENDING,
  });

  if (activeOffer) {
    if (activeOffer.expiresAt.getTime() > now.getTime()) {
      return {
        status: "ACTIVE_OFFER_EXISTS",
        offerId: activeOffer._id.toString(),
      };
    }

    // Previous offer expired without the delayed job running yet (crash/restart recovery).
    await RiderOffer.findOneAndUpdate(
      { _id: activeOffer._id, status: OfferStatus.PENDING },
      { $set: { status: OfferStatus.EXPIRED, respondedAt: now } }
    );
  }

  const previousOffers = await RiderOffer.find({ order: order._id }).select("rider");
  const excludeRiderIds = previousOffers.map((o) => o.rider.toString());

  const candidates = await selectNearestEligibleRiders(order, {
    radiusKm,
    now,
    redis,
    excludeRiderIds,
    maxActiveOrders,
  });

  if (candidates.length === 0) {
    await Order.findOneAndUpdate(
      { _id: order._id, status: OrderStatus.READY, rider: null },
      {
        $set: {
          dispatchStatus: DispatchStatus.NO_RIDER_AVAILABLE,
          dispatchFailureReason: "No eligible riders available within search radius",
        },
      }
    );
    return { status: "NO_RIDER_AVAILABLE" };
  }

  const selected = candidates[0];
  const expiresAt = new Date(now.getTime() + timeoutSeconds * 1000);
  const attemptNumber = previousOffers.length + 1;

  let offer;
  try {
    offer = await RiderOffer.create({
      order: order._id,
      rider: selected.riderId,
      status: OfferStatus.PENDING,
      attemptNumber,
      distanceKm: selected.distanceKm,
      offeredAt: now,
      expiresAt,
    });
  } catch (err) {
    // Partial unique index caught a concurrent worker creating an active offer first.
    if (err?.code === 11000) {
      return { status: "CONCURRENT_OFFER_SKIPPED" };
    }
    throw err;
  }

  await Order.findOneAndUpdate(
    { _id: order._id, status: OrderStatus.READY, rider: null },
    {
      $set: {
        dispatchStatus: DispatchStatus.DISPATCHING,
        dispatchFailureReason: null,
      },
    }
  );

  await enqueueOfferExpiry(offer._id.toString(), timeoutSeconds * 1000, { queue });

  return {
    status: "OFFER_CREATED",
    offerId: offer._id.toString(),
    riderId: selected.riderId,
    attemptNumber,
    expiresAt: expiresAt.toISOString(),
  };
}

/**
 * Processes an `expire-offer` delayed BullMQ job.
 * Atomically expires the offer if it is still PENDING and past `expiresAt`,
 * then advances dispatch to the next eligible rider.
 * @param {string} offerId
 * @param {object} [options]
 * @returns {Promise<object>}
 */
export async function processOfferExpiryJob(
  offerId,
  {
    redis,
    queue,
    now = new Date(),
    timeoutSeconds = getOfferTimeoutSeconds(),
    radiusKm = getDispatchSearchRadiusKm(),
    maxActiveOrders = getMaxActiveOrdersPerRider(),
  } = {}
) {
  const expired = await RiderOffer.findOneAndUpdate(
    {
      _id: offerId,
      status: OfferStatus.PENDING,
      expiresAt: { $lte: now },
    },
    {
      $set: {
        status: OfferStatus.EXPIRED,
        respondedAt: now,
      },
    },
    { returnDocument: "after" }
  );

  if (!expired) {
    return { status: "NO_OP" };
  }

  const nextResult = await processDispatchJob(expired.order.toString(), {
    redis,
    queue,
    now,
    timeoutSeconds,
    radiusKm,
    maxActiveOrders,
  });

  return {
    status: "EXPIRED_AND_RETRIED",
    expiredOfferId: expired._id.toString(),
    next: nextResult,
  };
}

/**
 * Atomically compensates or releases a rider's active order capacity slot.
 * Never decrements `activeOrders` below 0, transitions BUSY -> AVAILABLE only
 * when `activeOrders` reaches 0, and clears `currentOrderId` if it matches `orderId`.
 * @param {string | object} riderId
 * @param {object} [options]
 * @param {string | object} [options.orderId]
 */
export async function releaseRiderCapacity(riderId, { orderId } = {}) {
  const pipeline = [
    {
      $set: {
        activeOrders: { $subtract: ["$activeOrders", 1] },
      },
    },
    {
      $set: {
        status: {
          $cond: [
            { $and: [{ $eq: ["$status", RiderStatus.BUSY] }, { $eq: ["$activeOrders", 0] }] },
            RiderStatus.AVAILABLE,
            "$status",
          ],
        },
      },
    },
  ];

  if (orderId) {
    pipeline.push({
      $set: {
        currentOrderId: {
          $cond: [{ $eq: ["$currentOrderId", orderId] }, null, "$currentOrderId"],
        },
      },
    });
  }

  return Rider.findOneAndUpdate(
    { _id: riderId, activeOrders: { $gt: 0 } },
    pipeline,
    { returnDocument: "after", updatePipeline: true }
  );
}

/**
 * Atomically accepts a rider offer while guaranteeing:
 * - An order can never be assigned to two riders.
 * - A rider can never exceed min(rider.capacity, RIDER_MAX_ACTIVE_ORDERS).
 * - Expired, rejected, or non-owned offers cannot be accepted.
 * - Duplicate accept by the winning rider is idempotent.
 *
 * @param {object} params
 * @param {string} params.riderId
 * @param {string} params.offerId
 * @param {string} params.userId
 * @param {Date} [params.now]
 * @param {number} [params.maxActiveOrders]
 * @returns {Promise<{ offer: object, order: object, rider: object, idempotentReplay: boolean }>}
 */
export async function acceptRiderOffer({
  riderId,
  offerId,
  userId,
  now = new Date(),
  maxActiveOrders = getMaxActiveOrdersPerRider(),
}) {
  const rider = await Rider.findById(riderId);
  if (!rider) {
    throw createAppError("Rider profile not found", 404, "RIDER_NOT_FOUND");
  }

  if (rider.user.toString() !== userId) {
    throw createAppError("You are not authorized to accept offers for another rider", 403, "FORBIDDEN");
  }

  if (rider.status === RiderStatus.OFFLINE) {
    throw createAppError("Offline riders cannot accept offers", 409, "RIDER_OFFLINE");
  }

  const offer = await RiderOffer.findById(offerId);
  if (!offer) {
    throw createAppError("Offer not found", 404, "OFFER_NOT_FOUND");
  }

  if (offer.rider.toString() !== riderId) {
    throw createAppError("You are not authorized to accept another rider's offer", 403, "FORBIDDEN");
  }

  // Idempotent replay: same rider re-submitting accept for their already-won order.
  if (offer.status === OfferStatus.ACCEPTED) {
    const existingOrder = await Order.findById(offer.order);
    if (existingOrder && existingOrder.rider?.toString() === riderId) {
      return { offer, order: existingOrder, rider, idempotentReplay: true };
    }
    throw createAppError("Offer is no longer valid for assignment", 409, "OFFER_NOT_PENDING");
  }

  if (offer.status !== OfferStatus.PENDING) {
    throw createAppError(`Offer cannot be accepted in ${offer.status} state`, 409, "OFFER_NOT_PENDING");
  }

  if (offer.expiresAt.getTime() <= now.getTime()) {
    await RiderOffer.findOneAndUpdate(
      { _id: offer._id, status: OfferStatus.PENDING },
      { $set: { status: OfferStatus.EXPIRED, respondedAt: now } }
    );
    throw createAppError("Offer has expired", 409, "OFFER_EXPIRED");
  }

  // Step 1: Atomically reserve one capacity slot on the Rider.
  const reservedRider = await Rider.findOneAndUpdate(
    {
      _id: rider._id,
      status: { $ne: RiderStatus.OFFLINE },
      $expr: {
        $lt: ["$activeOrders", { $min: ["$capacity", maxActiveOrders] }],
      },
    },
    {
      $inc: { activeOrders: 1 },
      $set: { status: RiderStatus.BUSY },
    },
    { returnDocument: "after" }
  );

  if (!reservedRider) {
    throw createAppError("Rider has reached maximum active order capacity", 409, "RIDER_CAPACITY_FULL");
  }

  // Step 2: Atomically claim the PENDING, unexpired RiderOffer.
  const claimedOffer = await RiderOffer.findOneAndUpdate(
    {
      _id: offer._id,
      rider: rider._id,
      status: OfferStatus.PENDING,
      expiresAt: { $gt: now },
    },
    {
      $set: { status: OfferStatus.ACCEPTED, respondedAt: now },
    },
    { returnDocument: "after" }
  );

  if (!claimedOffer) {
    await releaseRiderCapacity(rider._id.toString());
    const latest = await RiderOffer.findById(offer._id);
    if (latest?.status === OfferStatus.EXPIRED || (latest && latest.expiresAt.getTime() <= now.getTime())) {
      throw createAppError("Offer has expired", 409, "OFFER_EXPIRED");
    }
    throw createAppError("Offer is no longer pending", 409, "OFFER_NOT_PENDING");
  }

  // Step 3: Atomically assign the Order only if READY and unassigned.
  const assignedOrder = await Order.findOneAndUpdate(
    {
      _id: offer.order,
      status: OrderStatus.READY,
      rider: null,
    },
    {
      $set: {
        rider: rider._id,
        dispatchStatus: DispatchStatus.ASSIGNED,
        dispatchFailureReason: null,
      },
    },
    { returnDocument: "after" }
  );

  if (!assignedOrder) {
    await releaseRiderCapacity(rider._id.toString());
    await RiderOffer.findByIdAndUpdate(offer._id, {
      $set: { status: OfferStatus.EXPIRED, respondedAt: now },
    });
    throw createAppError(
      "Order has already been assigned to another rider or is no longer ready",
      409,
      "ORDER_ALREADY_ASSIGNED"
    );
  }

  await Rider.findByIdAndUpdate(rider._id, { $set: { currentOrderId: assignedOrder._id } });

  return {
    offer: claimedOffer,
    order: assignedOrder,
    rider: reservedRider,
    idempotentReplay: false,
  };
}
