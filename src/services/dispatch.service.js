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

import crypto from "crypto";
import {
  getBatchMaxPickupDistanceKm,
  getDispatchSearchRadiusKm,
  getMaxActiveOrdersPerRider,
  getOfferTimeoutSeconds,
  getSurgeHighRatio,
  getSurgeRadiusKm,
  isOrderBatchingEnabled,
  isSurgeAssignmentEnabled,
} from "../config/dispatch.config.js";
import { BatchStatus, DispatchBatch } from "../models/DispatchBatch.model.js";
import { DispatchOutbox, OutboxStatus } from "../models/DispatchOutbox.model.js";
import { DispatchStatus, Order, OrderStatus, PaymentStatus } from "../models/Order.model.js";
import { Rider, RiderStatus } from "../models/Rider.model.js";
import { OfferStatus, RiderOffer } from "../models/RiderOffer.model.js";
import { enqueueOfferExpiry, enqueueOrderDispatch } from "../queues/dispatch.queue.js";
import { haversineDistanceKm } from "../utils/eta.js";
import { discoverNearbyEligibleRiders, getOfflineThresholdSeconds } from "./riderLocation.service.js";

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
  }).select("_id activeOrders capacity currentLocation");

  const riderDocMap = new Map(eligibleRiders.map((r) => [r._id.toString(), r]));

  return filteredIds
    .filter((id) => riderDocMap.has(id))
    .map((id) => {
      const doc = riderDocMap.get(id);
      const effectiveCapacity = Math.min(doc.capacity, maxActiveOrders);
      return {
        ...distanceMap.get(id),
        activeOrders: doc.activeOrders,
        capacity: doc.capacity,
        effectiveCapacity,
        remainingCapacity: Math.max(0, effectiveCapacity - doc.activeOrders),
        coordinates: doc.currentLocation?.coordinates ?? null,
      };
    });
}

/**
 * Bonus B: Computes deterministic local demand-to-supply surge metrics around an order's pickup point.
 * Counts only actual unassigned, PAID, READY orders in MongoDB within `surgeRadiusKm`.
 * Never alters order pricing or customer charges.
 * @param {object} order
 * @param {Array<object>} eligibleCandidates
 * @param {object} [options]
 * @returns {Promise<{ localDemand: number, localSupply: number, surgeRatio: number, surgeLevel: "NEUTRAL"|"ELEVATED"|"HIGH" }>}
 */
export async function computeLocalSurgeMetrics(
  order,
  eligibleCandidates = [],
  { surgeRadiusKm = getSurgeRadiusKm(), surgeHighRatio = getSurgeHighRatio() } = {}
) {
  const coords = order?.pickupLocation?.coordinates;
  let localDemand = 0;

  if (Array.isArray(coords) && coords.length === 2) {
    const [refLon, refLat] = coords;
    const readyUnassigned = await Order.find({
      status: OrderStatus.READY,
      paymentStatus: PaymentStatus.PAID,
      rider: null,
    })
      .select("pickupLocation")
      .lean();

    for (const candidateOrder of readyUnassigned) {
      const oCoords = candidateOrder?.pickupLocation?.coordinates;
      if (!Array.isArray(oCoords) || oCoords.length !== 2) continue;
      const dist = haversineDistanceKm(refLon, refLat, oCoords[0], oCoords[1]);
      if (dist <= surgeRadiusKm) {
        localDemand += 1;
      }
    }
  }

  const localSupply = eligibleCandidates.length;
  const rawRatio = localSupply > 0 ? localDemand / localSupply : localDemand;
  const surgeRatio = Math.round(rawRatio * 100) / 100;

  let surgeLevel = "NEUTRAL";
  if (surgeRatio >= surgeHighRatio) {
    surgeLevel = "HIGH";
  } else if (surgeRatio >= 1.0) {
    surgeLevel = "ELEVATED";
  }

  return { localDemand, localSupply, surgeRatio, surgeLevel };
}

/**
 * Bonus B: Deterministically ranks eligible riders using distance and (when surge is ELEVATED/HIGH)
 * fairness (activeOrders), freshness, and remaining capacity. No randomness; stable tie-breakers.
 * When surge is NEUTRAL, preserves exact nearest-rider ordering.
 * @param {Array<object>} candidates
 * @param {{ localDemand: number, localSupply: number, surgeRatio: number, surgeLevel: string }} surgeMetrics
 * @param {object} [options]
 * @returns {Array<object>}
 */
export function rankSurgeAwareRiders(
  candidates,
  surgeMetrics,
  { now = new Date(), offlineThresholdSeconds = getOfflineThresholdSeconds(), enabled = isSurgeAssignmentEnabled() } = {}
) {
  const threshold = Math.max(1, offlineThresholdSeconds);

  const scored = candidates.map((c) => {
    const activeOrders = c.activeOrders ?? 0;
    const remainingCapacity = c.remainingCapacity ?? 1;
    const lastSeenMs = c.lastSeen ? new Date(c.lastSeen).getTime() : now.getTime();
    const ageSeconds = Math.max(0, (now.getTime() - lastSeenMs) / 1000);
    const stalenessFactor = Math.min(1, ageSeconds / threshold);

    const isSurgeActive = enabled && surgeMetrics.surgeLevel !== "NEUTRAL";
    const candidateScore = isSurgeActive
      ? Math.round(
          (c.distanceKm + activeOrders * 0.6 + stalenessFactor * 0.35 - Math.min(remainingCapacity - 1, 2) * 0.25) *
            1000
        ) / 1000
      : c.distanceKm;

    const selectionReason = isSurgeActive
      ? `SURGE_${surgeMetrics.surgeLevel}_BALANCED`
      : "NEAREST_ELIGIBLE";

    return {
      ...c,
      candidateScore,
      surgeMetadata: {
        surgeRatio: surgeMetrics.surgeRatio,
        surgeLevel: surgeMetrics.surgeLevel,
        localDemand: surgeMetrics.localDemand,
        localSupply: surgeMetrics.localSupply,
        distanceKm: c.distanceKm,
        activeOrders,
        remainingCapacity,
        candidateScore,
        selectionReason,
      },
    };
  });

  scored.sort((a, b) => {
    if (a.candidateScore !== b.candidateScore) return a.candidateScore - b.candidateScore;
    if (a.distanceKm !== b.distanceKm) return a.distanceKm - b.distanceKm;
    if ((a.activeOrders ?? 0) !== (b.activeOrders ?? 0)) {
      return (a.activeOrders ?? 0) - (b.activeOrders ?? 0);
    }
    return String(a.riderId).localeCompare(String(b.riderId));
  });

  return scored;
}

/**
 * Bonus A: Computes a deterministic straight-line route summary for two batched orders.
 * Clearly labeled `straight-line-approximate` (does not claim road routing).
 * @param {object} primaryOrder
 * @param {object} secondaryOrder
 * @param {number[] | null} riderCoords - [longitude, latitude]
 * @returns {object}
 */
export function buildBatchRouteSummary(primaryOrder, secondaryOrder, riderCoords = null) {
  const c1 = primaryOrder.pickupLocation.coordinates;
  const c2 = secondaryOrder.pickupLocation.coordinates;
  const pickupSeparationKm = Math.round(haversineDistanceKm(c1[0], c1[1], c2[0], c2[1]) * 1000) / 1000;

  const entries = [
    { order: primaryOrder, coords: c1 },
    { order: secondaryOrder, coords: c2 },
  ];

  if (Array.isArray(riderCoords) && riderCoords.length === 2) {
    entries.sort((a, b) => {
      const da = haversineDistanceKm(riderCoords[0], riderCoords[1], a.coords[0], a.coords[1]);
      const db = haversineDistanceKm(riderCoords[0], riderCoords[1], b.coords[0], b.coords[1]);
      if (da !== db) return da - db;
      return a.order._id.toString().localeCompare(b.order._id.toString());
    });
  } else {
    entries.sort((a, b) => {
      const ta = a.order.createdAt ? new Date(a.order.createdAt).getTime() : 0;
      const tb = b.order.createdAt ? new Date(b.order.createdAt).getTime() : 0;
      if (ta !== tb) return ta - tb;
      return a.order._id.toString().localeCompare(b.order._id.toString());
    });
  }

  const riderToFirstKm =
    Array.isArray(riderCoords) && riderCoords.length === 2
      ? Math.round(
          haversineDistanceKm(riderCoords[0], riderCoords[1], entries[0].coords[0], entries[0].coords[1]) * 1000
        ) / 1000
      : 0;

  return {
    basis: "straight-line-approximate",
    pickupSeparationKm,
    totalDistanceKm: Math.round((riderToFirstKm + pickupSeparationKm) * 1000) / 1000,
    stops: entries.map((entry, idx) => ({
      sequence: idx + 1,
      orderId: entry.order._id.toString(),
      coordinates: entry.coords,
    })),
  };
}

/**
 * Bonus A: Finds one compatible unassigned, paid, READY order from the same restaurant
 * within `maxPickupDistanceKm` that has no active PENDING/ACCEPTED offer.
 * Paginates deterministically in bounded chunks (default `batchSize = 25`, `maxScanned = 200`)
 * so busy/far older orders do not hide compatible partners beyond the first 10 records,
 * while never issuing an unbounded collection scan.
 * @param {object} primaryOrder
 * @param {object} [options]
 * @param {number} [options.maxPickupDistanceKm]
 * @param {number} [options.batchSize]
 * @param {number} [options.maxScanned]
 * @returns {Promise<object | null>}
 */
export async function findCompatibleBatchPartner(
  primaryOrder,
  {
    maxPickupDistanceKm = getBatchMaxPickupDistanceKm(),
    batchSize = 25,
    maxScanned = 200,
  } = {}
) {
  if (primaryOrder.paymentStatus !== PaymentStatus.PAID) return null;
  const pCoords = primaryOrder?.pickupLocation?.coordinates;
  if (!Array.isArray(pCoords) || pCoords.length !== 2) return null;

  const pageSize = Math.max(1, Math.min(50, Math.floor(batchSize)));
  const scanCap = Math.max(pageSize, Math.min(500, Math.floor(maxScanned)));
  const baseFilter = {
    _id: { $ne: primaryOrder._id },
    restaurant: primaryOrder.restaurant,
    status: OrderStatus.READY,
    paymentStatus: PaymentStatus.PAID,
    rider: null,
  };

  let scanned = 0;
  let lastCreatedAt = null;
  let lastId = null;

  while (scanned < scanCap) {
    const remaining = scanCap - scanned;
    const limit = Math.min(pageSize, remaining);
    const pageFilter =
      lastId === null
        ? baseFilter
        : {
            ...baseFilter,
            $or: [
              { createdAt: { $gt: lastCreatedAt } },
              { createdAt: lastCreatedAt, _id: { $gt: lastId } },
            ],
          };

    const candidates = await Order.find(pageFilter)
      .sort({ createdAt: 1, _id: 1 })
      .limit(limit);

    if (candidates.length === 0) break;

    scanned += candidates.length;
    const tail = candidates[candidates.length - 1];
    lastCreatedAt = tail.createdAt;
    lastId = tail._id;

    const candidateIds = candidates.map((o) => o._id);
    const activeOffers = await RiderOffer.find({
      order: { $in: candidateIds },
      status: { $in: [OfferStatus.PENDING, OfferStatus.ACCEPTED] },
    })
      .select("order")
      .lean();
    const busyOrderIds = new Set(activeOffers.map((o) => o.order.toString()));

    const compatible = [];
    for (const cand of candidates) {
      if (busyOrderIds.has(cand._id.toString())) continue;
      const cCoords = cand?.pickupLocation?.coordinates;
      if (!Array.isArray(cCoords) || cCoords.length !== 2) continue;
      const separationKm = haversineDistanceKm(pCoords[0], pCoords[1], cCoords[0], cCoords[1]);
      if (separationKm <= maxPickupDistanceKm) {
        compatible.push({ order: cand, separationKm });
      }
    }

    if (compatible.length > 0) {
      compatible.sort((a, b) => {
        if (a.separationKm !== b.separationKm) return a.separationKm - b.separationKm;
        return a.order._id.toString().localeCompare(b.order._id.toString());
      });
      return compatible[0].order;
    }

    if (candidates.length < limit) break;
  }

  return null;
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
    enableBatching = isOrderBatchingEnabled(),
    batchMaxPickupDistanceKm = getBatchMaxPickupDistanceKm(),
    enableSurge = isSurgeAssignmentEnabled(),
    surgeRadiusKm = getSurgeRadiusKm(),
    surgeHighRatio = getSurgeHighRatio(),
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
        ...(activeOffer.isBatch ? { isBatch: true, batchId: activeOffer.batchId } : {}),
      };
    }

    // Previous offer expired without the delayed job running yet (crash/restart recovery).
    if (activeOffer.isBatch && activeOffer.batchId) {
      await RiderOffer.updateMany(
        { batchId: activeOffer.batchId, status: OfferStatus.PENDING },
        { $set: { status: OfferStatus.EXPIRED, respondedAt: now } }
      );
    } else {
      await RiderOffer.findOneAndUpdate(
        { _id: activeOffer._id, status: OfferStatus.PENDING },
        { $set: { status: OfferStatus.EXPIRED, respondedAt: now } }
      );
    }
  }

  const previousOffers = await RiderOffer.find({ order: order._id }).select("rider");
  const excludeRiderIds = previousOffers.map((o) => o.rider.toString());

  const rawCandidates = await selectNearestEligibleRiders(order, {
    radiusKm,
    now,
    redis,
    excludeRiderIds,
    maxActiveOrders,
  });

  if (rawCandidates.length === 0) {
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

  // Bonus B: Deterministic demand-to-supply surge scoring (preserves nearest-rider when neutral).
  const surgeMetrics = await computeLocalSurgeMetrics(order, rawCandidates, {
    surgeRadiusKm,
    surgeHighRatio,
  });
  const rankedCandidates = rankSurgeAwareRiders(rawCandidates, surgeMetrics, {
    now,
    enabled: enableSurge,
  });

  const expiresAt = new Date(now.getTime() + timeoutSeconds * 1000);
  const attemptNumber = previousOffers.length + 1;

  // Bonus A: Attempt coordinated 2-order batch when enabled & a rider has >= 2 free slots.
  if (enableBatching) {
    const batchRider = rankedCandidates.find((c) => (c.remainingCapacity ?? 0) >= 2);
    if (batchRider) {
      const partner = await findCompatibleBatchPartner(order, {
        maxPickupDistanceKm: batchMaxPickupDistanceKm,
      });
      if (partner) {
        const batchId = `batch-${crypto.randomUUID()}`;
        const routeSummary = buildBatchRouteSummary(order, partner, batchRider.coordinates);
        const batchOrderIds = routeSummary.stops.map((s) => s.orderId);

        // Bonus A: Coordinate batch creation durably via DispatchBatch (CREATING -> PENDING).
        let batchDoc = null;
        let primaryOffer = null;
        let secondaryOffer = null;
        try {
          batchDoc = await DispatchBatch.create({
            batchId,
            rider: batchRider.riderId,
            orders: batchOrderIds,
            offers: [],
            status: BatchStatus.CREATING,
            routeSummary,
            surgeMetadata: batchRider.surgeMetadata,
            reservedSlotCount: 2,
            capacityReserved: false,
            capacityReleased: false,
            offeredAt: now,
            expiresAt,
          });

          primaryOffer = await RiderOffer.create({
            order: order._id,
            rider: batchRider.riderId,
            status: OfferStatus.PENDING,
            attemptNumber,
            distanceKm: batchRider.distanceKm,
            offeredAt: now,
            expiresAt,
            isBatch: true,
            batchId,
            batchOrders: batchOrderIds,
            routeSummary,
            surgeMetadata: batchRider.surgeMetadata,
          });

          const partnerPrevCount = await RiderOffer.countDocuments({ order: partner._id });
          secondaryOffer = await RiderOffer.create({
            order: partner._id,
            rider: batchRider.riderId,
            status: OfferStatus.PENDING,
            attemptNumber: partnerPrevCount + 1,
            distanceKm: batchRider.distanceKm,
            offeredAt: now,
            expiresAt,
            isBatch: true,
            batchId,
            batchOrders: batchOrderIds,
            routeSummary,
            surgeMetadata: batchRider.surgeMetadata,
          });

          await DispatchBatch.findByIdAndUpdate(batchDoc._id, {
            $set: {
              offers: [primaryOffer._id, secondaryOffer._id],
              status: BatchStatus.PENDING,
            },
          });

          await Order.updateMany(
            { _id: { $in: [order._id, partner._id] }, status: OrderStatus.READY, rider: null },
            {
              $set: {
                dispatchStatus: DispatchStatus.DISPATCHING,
                dispatchFailureReason: null,
              },
            }
          );

          await enqueueOfferExpiry(primaryOffer._id.toString(), timeoutSeconds * 1000, { queue });

          return {
            status: "BATCH_OFFER_CREATED",
            isBatch: true,
            batchId,
            offerId: primaryOffer._id.toString(),
            secondaryOfferId: secondaryOffer._id.toString(),
            orderIds: batchOrderIds,
            riderId: batchRider.riderId,
            routeSummary,
            surgeMetadata: batchRider.surgeMetadata,
            expiresAt: expiresAt.toISOString(),
          };
        } catch (err) {
          // If partner reservation collided (11000), roll back batch & offers cleanly
          // and fall through to standard single-order dispatch.
          if (secondaryOffer) {
            await RiderOffer.deleteOne({ _id: secondaryOffer._id }).catch(() => {});
          }
          if (primaryOffer) {
            await RiderOffer.deleteOne({ _id: primaryOffer._id }).catch(() => {});
          }
          if (batchDoc) {
            await DispatchBatch.deleteOne({ _id: batchDoc._id }).catch(() => {});
          }
          if (err?.code !== 11000) {
            throw err;
          }
        }
      }
    }
  }

  const selected = rankedCandidates[0];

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
      surgeMetadata: selected.surgeMetadata,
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
    surgeMetadata: selected.surgeMetadata,
    expiresAt: expiresAt.toISOString(),
  };
}

/**
 * Bonus A: Idempotent rollback/compensation for a DispatchBatch.
 * Safely unassigns any READY orders assigned by this batch, expires all batch offers,
 * and reconciles rider capacity down to actual assigned active orders BEFORE marking
 * `capacityReleased: true` so a crash between the two writes is always recoverable.
 * @param {string} batchId
 * @param {object} [options]
 * @returns {Promise<{ rolledBack: boolean, terminalStatus?: string, orderIds?: string[], capacityReconciled?: boolean }>}
 */
export async function rollbackBatchState(
  batchId,
  { terminalStatus = BatchStatus.FAILED, reason = null, now = new Date() } = {}
) {
  const batch = await DispatchBatch.findOne({ batchId });
  if (!batch) {
    return { rolledBack: false };
  }

  if (
    batch.status === BatchStatus.ACCEPTED ||
    ((batch.status === BatchStatus.FAILED || batch.status === BatchStatus.EXPIRED) &&
      batch.redispatchCompleted &&
      (!batch.capacityReserved || batch.capacityReleased))
  ) {
    return {
      rolledBack: false,
      terminalStatus: batch.status,
      orderIds: batch.orders.map((o) => o.toString()),
      capacityReconciled: false,
    };
  }

  // Transition into ROLLING_BACK durably so concurrent workers know recovery owns this batch.
  if (
    batch.status !== BatchStatus.ROLLING_BACK &&
    batch.status !== BatchStatus.FAILED &&
    batch.status !== BatchStatus.EXPIRED
  ) {
    await DispatchBatch.findOneAndUpdate(
      { _id: batch._id, status: { $nin: [BatchStatus.ACCEPTED] } },
      {
        $set: {
          status: BatchStatus.ROLLING_BACK,
          ...(reason ? { lastError: String(reason) } : {}),
        },
      }
    );
  }

  // 1. Unassign any READY orders that were partially assigned by this batch.
  await Order.updateMany(
    { _id: { $in: batch.orders }, rider: batch.rider, status: OrderStatus.READY },
    { $set: { rider: null, dispatchStatus: DispatchStatus.PENDING, dispatchFailureReason: null } }
  );

  // Reset any still-unassigned READY orders out of DISPATCHING so retries can pick them up.
  await Order.updateMany(
    { _id: { $in: batch.orders }, rider: null, status: OrderStatus.READY },
    { $set: { dispatchStatus: DispatchStatus.PENDING, dispatchFailureReason: null } }
  );

  // 2. Expire all non-terminal offers belonging to this batch.
  await RiderOffer.updateMany(
    { batchId, status: { $in: [OfferStatus.PENDING, OfferStatus.ACCEPTED] } },
    { $set: { status: OfferStatus.EXPIRED, respondedAt: now } }
  );

  // 3. Reconcile rider capacity FIRST using ground-truth active order count (100% idempotent),
  //    and ONLY mark `capacityReleased: true` AFTER the rider update completes.
  let capacityReconciled = false;
  if (batch.capacityReserved && !batch.capacityReleased) {
    const rider = await Rider.findById(batch.rider).select("_id activeOrders status");
    if (rider) {
      const actualActive = await Order.countDocuments({
        rider: rider._id,
        status: { $in: ACTIVE_ASSIGNED_ORDER_STATUSES },
      });
      if (rider.activeOrders > actualActive) {
        const update = { activeOrders: actualActive };
        if (actualActive === 0 && rider.status === RiderStatus.BUSY) {
          update.status = RiderStatus.AVAILABLE;
        }
        await Rider.findOneAndUpdate(
          { _id: rider._id, activeOrders: rider.activeOrders },
          { $set: update }
        );
        capacityReconciled = true;
      }
    }
    await DispatchBatch.findOneAndUpdate(
      { _id: batch._id, capacityReserved: true, capacityReleased: false },
      { $set: { capacityReleased: true } }
    );
  }

  // 4. Mark batch terminal (leaving `redispatchCompleted: false` until caller finishes requeue/retry).
  await DispatchBatch.findOneAndUpdate(
    { _id: batch._id, status: { $nin: [BatchStatus.ACCEPTED] } },
    {
      $set: {
        status: terminalStatus,
        completedAt: batch.completedAt || now,
        ...(reason ? { lastError: String(reason) } : {}),
      },
    }
  );

  return {
    rolledBack: true,
    terminalStatus,
    orderIds: batch.orders.map((o) => o.toString()),
    capacityReconciled,
  };
}

/**
 * Bonus A: Recovers DispatchBatch records stuck in intermediate states
 * (`CREATING`, `ACCEPTING`, `ROLLING_BACK`), overdue `PENDING` batches whose
 * delayed expiry job never ran, and terminal `EXPIRED`/`FAILED` batches whose
 * post-expiry re-dispatch did not yet complete (`redispatchCompleted: false`).
 * Safe to call repeatedly (strictly idempotent).
 * @param {object} [options]
 * @returns {Promise<{ scanned: number, recovered: number, ordersRequeued: number }>}
 */
export async function reconcileDispatchBatches({
  graceMs = 10_000,
  now = new Date(),
  limit = 25,
  queue,
} = {}) {
  const cutoff = new Date(now.getTime() - graceMs);
  const staleBatches = await DispatchBatch.find({
    $or: [
      {
        status: { $in: [BatchStatus.CREATING, BatchStatus.ACCEPTING, BatchStatus.ROLLING_BACK] },
        updatedAt: { $lte: cutoff },
      },
      {
        status: BatchStatus.PENDING,
        expiresAt: { $lte: now },
      },
      {
        status: { $in: [BatchStatus.EXPIRED, BatchStatus.FAILED] },
        redispatchCompleted: false,
        updatedAt: { $lte: cutoff },
      },
    ],
  })
    .sort({ updatedAt: 1 })
    .limit(limit);

  let recovered = 0;
  let ordersRequeued = 0;

  for (const batch of staleBatches) {
    const terminalStatus =
      batch.status === BatchStatus.FAILED
        ? BatchStatus.FAILED
        : batch.status === BatchStatus.PENDING ||
            batch.status === BatchStatus.CREATING ||
            batch.status === BatchStatus.EXPIRED
          ? BatchStatus.EXPIRED
          : BatchStatus.FAILED;

    const res = await rollbackBatchState(batch.batchId, {
      terminalStatus,
      reason:
        batch.status === BatchStatus.EXPIRED || batch.status === BatchStatus.FAILED
          ? batch.lastError || `Recovered incomplete redispatch for ${batch.status} batch`
          : `Recovered stale ${batch.status} batch`,
      now,
    });

    if (res.rolledBack) {
      recovered += 1;
      let allEnqueued = true;
      for (const orderId of batch.orders) {
        const order = await Order.findById(orderId).select("_id status rider");
        if (order && order.status === OrderStatus.READY && !order.rider) {
          // Force a durable outbox re-enqueue even if the initial ORDER_READY event was already PUBLISHED.
          await DispatchOutbox.findOneAndUpdate(
            { order: order._id },
            {
              $setOnInsert: { eventType: "ORDER_READY", attempts: 0 },
              $set: { status: OutboxStatus.PENDING, lastError: null },
            },
            { upsert: true }
          );
          const dispatchRes = await triggerOrderDispatch(order._id, { queue });
          if (dispatchRes.enqueued) {
            ordersRequeued += 1;
          } else {
            allEnqueued = false;
          }
        }
      }
      if (allEnqueued) {
        await DispatchBatch.findByIdAndUpdate(batch._id, {
          $set: { redispatchCompleted: true },
        });
      }
    }
  }

  return { scanned: staleBatches.length, recovered, ordersRequeued };
}

/**
 * Processes an `expire-offer` delayed BullMQ job.
 * Atomically expires the offer if it is still PENDING and past `expiresAt`,
 * then advances dispatch to the next eligible rider.
 * For batches (Bonus A), expires ALL sibling offers and re-dispatches EVERY
 * eligible unassigned READY order in the batch so no secondary order is stranded.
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

  // Bonus A: Expire ALL sibling offers & batch coordinator, then re-dispatch EVERY order in the batch.
  if (expired.isBatch && expired.batchId) {
    await RiderOffer.updateMany(
      { batchId: expired.batchId, status: OfferStatus.PENDING },
      { $set: { status: OfferStatus.EXPIRED, respondedAt: now } }
    );

    const batch = await DispatchBatch.findOneAndUpdate(
      { batchId: expired.batchId, status: { $in: [BatchStatus.PENDING, BatchStatus.CREATING] } },
      { $set: { status: BatchStatus.EXPIRED, completedAt: now } },
      { returnDocument: "after" }
    );

    const batchOrderIds = batch
      ? batch.orders.map((id) => id.toString())
      : Array.isArray(expired.batchOrders) && expired.batchOrders.length > 0
        ? expired.batchOrders.map((id) => id.toString())
        : [expired.order.toString()];

    // Ensure every still-unassigned READY order leaves DISPATCHING before retry.
    await Order.updateMany(
      { _id: { $in: batchOrderIds }, status: OrderStatus.READY, rider: null },
      { $set: { dispatchStatus: DispatchStatus.PENDING, dispatchFailureReason: null } }
    );

    // Re-dispatch primary order first, then every remaining eligible sibling order.
    const primaryId = expired.order.toString();
    const orderedIds = [primaryId, ...batchOrderIds.filter((id) => id !== primaryId)];
    const results = [];
    for (const targetOrderId of orderedIds) {
      const nextRes = await processDispatchJob(targetOrderId, {
        redis,
        queue,
        now,
        timeoutSeconds,
        radiusKm,
        maxActiveOrders,
      });
      results.push({ orderId: targetOrderId, ...nextRes });
    }

    // Mark redispatch completed ONLY AFTER all sibling orders were processed.
    if (batch) {
      await DispatchBatch.findByIdAndUpdate(batch._id, {
        $set: { redispatchCompleted: true },
      });
    }

    return {
      status: "EXPIRED_AND_RETRIED",
      isBatch: true,
      batchId: expired.batchId,
      expiredOfferId: expired._id.toString(),
      next: results[0],
      batchRetries: results,
    };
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
 * Atomically compensates or releases `count` rider active order capacity slots.
 * Never decrements `activeOrders` below 0, transitions BUSY -> AVAILABLE only
 * when `activeOrders` reaches 0, and clears `currentOrderId` if it matches `orderId`.
 * @param {string | object} riderId
 * @param {object} [options]
 * @param {string | object} [options.orderId]
 * @param {number} [options.count]
 */
export async function releaseRiderCapacity(riderId, { orderId, count = 1 } = {}) {
  const decrement = Math.max(1, Math.floor(count));
  const pipeline = [
    {
      $set: {
        activeOrders: { $subtract: ["$activeOrders", decrement] },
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
    { _id: riderId, activeOrders: { $gte: decrement } },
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

  // Idempotent replay: same rider re-submitting accept for their already-won order (or batch).
  if (offer.status === OfferStatus.ACCEPTED) {
    const existingOrder = await Order.findById(offer.order);
    if (existingOrder && existingOrder.rider?.toString() === riderId) {
      if (offer.isBatch && offer.batchId && Array.isArray(offer.batchOrders) && offer.batchOrders.length > 0) {
        const batchOrders = await Order.find({
          _id: { $in: offer.batchOrders },
          rider: rider._id,
        });
        return {
          offer,
          order: existingOrder,
          batchOrders,
          rider,
          idempotentReplay: true,
          isBatch: true,
        };
      }
      return { offer, order: existingOrder, rider, idempotentReplay: true };
    }
    throw createAppError("Offer is no longer valid for assignment", 409, "OFFER_NOT_PENDING");
  }

  if (offer.status !== OfferStatus.PENDING) {
    throw createAppError(`Offer cannot be accepted in ${offer.status} state`, 409, "OFFER_NOT_PENDING");
  }

  if (offer.expiresAt.getTime() <= now.getTime()) {
    if (offer.isBatch && offer.batchId) {
      await RiderOffer.updateMany(
        { batchId: offer.batchId, status: OfferStatus.PENDING },
        { $set: { status: OfferStatus.EXPIRED, respondedAt: now } }
      );
    } else {
      await RiderOffer.findOneAndUpdate(
        { _id: offer._id, status: OfferStatus.PENDING },
        { $set: { status: OfferStatus.EXPIRED, respondedAt: now } }
      );
    }
    throw createAppError("Offer has expired", 409, "OFFER_EXPIRED");
  }

  // Bonus A: All-or-nothing coordinated acceptance via durable DispatchBatch saga.
  if (offer.isBatch && offer.batchId) {
    // Atomically transition batch PENDING -> ACCEPTING (only ONE request across all siblings can win).
    const claimedBatch = await DispatchBatch.findOneAndUpdate(
      {
        batchId: offer.batchId,
        rider: rider._id,
        status: BatchStatus.PENDING,
        expiresAt: { $gt: now },
      },
      {
        $set: {
          status: BatchStatus.ACCEPTING,
          acceptStartedAt: now,
        },
      },
      { returnDocument: "after" }
    );

    if (!claimedBatch) {
      const latestBatch = await DispatchBatch.findOne({ batchId: offer.batchId });
      if (latestBatch?.status === BatchStatus.ACCEPTED) {
        const assignedOrders = await Order.find({
          _id: { $in: latestBatch.orders },
          rider: rider._id,
        });
        if (assignedOrders.length === 2) {
          const primaryAssigned =
            assignedOrders.find((o) => o._id.toString() === offer.order.toString()) || assignedOrders[0];
          return {
            offer,
            order: primaryAssigned,
            batchOrders: assignedOrders,
            rider,
            idempotentReplay: true,
            isBatch: true,
          };
        }
      }
      if (latestBatch?.status === BatchStatus.ACCEPTING || latestBatch?.status === BatchStatus.ROLLING_BACK) {
        throw createAppError(
          "Batch offer acceptance is already in progress",
          409,
          "BATCH_ACCEPT_IN_PROGRESS"
        );
      }
      if (
        latestBatch?.status === BatchStatus.EXPIRED ||
        (latestBatch && latestBatch.expiresAt.getTime() <= now.getTime())
      ) {
        await rollbackBatchState(offer.batchId, {
          terminalStatus: BatchStatus.EXPIRED,
          reason: "Batch offer expired",
          now,
        });
        throw createAppError("Offer has expired", 409, "OFFER_EXPIRED");
      }
      throw createAppError("Batch offer is no longer pending", 409, "OFFER_NOT_PENDING");
    }

    const batchOffers = await RiderOffer.find({
      batchId: offer.batchId,
      rider: rider._id,
    }).sort({ createdAt: 1, _id: 1 });

    if (batchOffers.length !== 2 || batchOffers.some((o) => o.status !== OfferStatus.PENDING)) {
      await rollbackBatchState(offer.batchId, {
        terminalStatus: BatchStatus.FAILED,
        reason: "Batch offer documents missing or not pending",
        now,
      });
      throw createAppError("Batch offer is no longer pending", 409, "OFFER_NOT_PENDING");
    }

    // Step 1: Atomically reserve BOTH capacity slots (exactly once per batch).
    const reservedBatchRider = await Rider.findOneAndUpdate(
      {
        _id: rider._id,
        status: { $ne: RiderStatus.OFFLINE },
        $expr: {
          $lte: [{ $add: ["$activeOrders", 2] }, { $min: ["$capacity", maxActiveOrders] }],
        },
      },
      {
        $inc: { activeOrders: 2 },
        $set: { status: RiderStatus.BUSY },
      },
      { returnDocument: "after" }
    );

    if (!reservedBatchRider) {
      await rollbackBatchState(offer.batchId, {
        terminalStatus: BatchStatus.FAILED,
        reason: "Insufficient rider capacity for 2-order batch",
        now,
      });
      throw createAppError(
        "Rider does not have enough capacity for a 2-order batch",
        409,
        "RIDER_CAPACITY_FULL"
      );
    }

    await DispatchBatch.findByIdAndUpdate(claimedBatch._id, {
      $set: { capacityReserved: true },
    });

    // Step 2: Atomically claim both PENDING unexpired offers, recording progress durably.
    const claimedOffers = [];
    for (const bo of batchOffers) {
      const claimed = await RiderOffer.findOneAndUpdate(
        { _id: bo._id, rider: rider._id, status: OfferStatus.PENDING, expiresAt: { $gt: now } },
        { $set: { status: OfferStatus.ACCEPTED, respondedAt: now } },
        { returnDocument: "after" }
      );
      if (!claimed) {
        await rollbackBatchState(offer.batchId, {
          terminalStatus: BatchStatus.FAILED,
          reason: "Batch offer could not be claimed atomically",
          now,
        });
        throw createAppError("Batch offer could not be claimed atomically", 409, "OFFER_NOT_PENDING");
      }
      claimedOffers.push(claimed);
      await DispatchBatch.findByIdAndUpdate(claimedBatch._id, {
        $addToSet: { claimedOfferIds: claimed._id },
      });
    }

    // Step 3: Atomically assign both READY unassigned orders; roll back completely on any failure.
    const assignedOrders = [];
    for (const co of claimedOffers) {
      const assigned = await Order.findOneAndUpdate(
        { _id: co.order, status: OrderStatus.READY, rider: null },
        { $set: { rider: rider._id, dispatchStatus: DispatchStatus.ASSIGNED, dispatchFailureReason: null } },
        { returnDocument: "after" }
      );
      if (!assigned) {
        await rollbackBatchState(offer.batchId, {
          terminalStatus: BatchStatus.FAILED,
          reason: "One or more orders in the batch are no longer available for assignment",
          now,
        });
        throw createAppError(
          "One or more orders in the batch are no longer available for assignment",
          409,
          "ORDER_ALREADY_ASSIGNED"
        );
      }
      assignedOrders.push(assigned);
      await DispatchBatch.findByIdAndUpdate(claimedBatch._id, {
        $addToSet: { assignedOrderIds: assigned._id },
      });
    }

    const primaryAssigned =
      assignedOrders.find((o) => o._id.toString() === offer.order.toString()) || assignedOrders[0];

    await Promise.all([
      Rider.findByIdAndUpdate(rider._id, { $set: { currentOrderId: primaryAssigned._id } }),
      DispatchBatch.findByIdAndUpdate(claimedBatch._id, {
        $set: { status: BatchStatus.ACCEPTED, completedAt: now },
      }),
    ]);

    return {
      offer: claimedOffers.find((c) => c._id.toString() === offer._id.toString()) || claimedOffers[0],
      order: primaryAssigned,
      batchOrders: assignedOrders,
      rider: reservedBatchRider,
      idempotentReplay: false,
      isBatch: true,
    };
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
