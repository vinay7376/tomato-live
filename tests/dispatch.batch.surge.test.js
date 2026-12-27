import mongoose from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BatchStatus, DispatchBatch } from "../src/models/DispatchBatch.model.js";
import { DispatchOutbox, OutboxStatus } from "../src/models/DispatchOutbox.model.js";
import { DispatchStatus, Order, OrderStatus, PaymentStatus } from "../src/models/Order.model.js";
import { Rider, RiderStatus } from "../src/models/Rider.model.js";
import { OfferStatus, RiderOffer } from "../src/models/RiderOffer.model.js";
import {
  acceptRiderOffer,
  buildBatchRouteSummary,
  computeLocalSurgeMetrics,
  findCompatibleBatchPartner,
  processDispatchJob,
  processOfferExpiryJob,
  rankSurgeAwareRiders,
  reconcileDispatchBatches,
  rollbackBatchState,
} from "../src/services/dispatch.service.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_batch_surge_test";

const ORIGIN = { longitude: 77.5946, latitude: 12.9716 };

function makeOrderDoc(overrides = {}) {
  return {
    orderNumber: `TOMO-BS-${new mongoose.Types.ObjectId()}`,
    customer: new mongoose.Types.ObjectId(),
    restaurant: new mongoose.Types.ObjectId(),
    items: [{ name: "Masala Dosa", quantity: 1, price: 180 }],
    totalAmount: 180,
    status: OrderStatus.READY,
    paymentStatus: PaymentStatus.PAID,
    pickupLocation: { type: "Point", coordinates: [ORIGIN.longitude, ORIGIN.latitude] },
    ...overrides,
  };
}

function makeFakeRedis(entries, lastSeenMap) {
  return {
    isOpen: true,
    geoSearchWith: vi.fn().mockResolvedValue(entries),
    get: vi.fn((key) => Promise.resolve(lastSeenMap.get(key) ?? null)),
  };
}

function makeFakeQueue() {
  return {
    add: vi.fn().mockResolvedValue({ id: "job-mock" }),
  };
}

function makeRiderLastSeenMap(riders, timestampIso) {
  const map = new Map();
  for (const r of riders) {
    map.set(`rider:lastSeen:${r._id}`, timestampIso);
  }
  return map;
}

describe("Bonus A & B: Two-Order Batching and Surge-Aware Dispatch (real MongoDB + mocked Redis/Queue)", () => {
  const now = new Date("2026-12-27T12:00:00.000Z");

  beforeAll(async () => {
    await mongoose.connect(TEST_MONGODB_URI);
    await Promise.all([
      Order.init(),
      Rider.init(),
      RiderOffer.init(),
      DispatchBatch.init(),
      DispatchOutbox.init(),
    ]);
  });

  beforeEach(async () => {
    await Promise.all([
      Order.deleteMany({}),
      Rider.deleteMany({}),
      RiderOffer.deleteMany({}),
      DispatchBatch.deleteMany({}),
      DispatchOutbox.deleteMany({}),
    ]);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  describe("Bonus A: Two-Order Batching on One Route", () => {
    it("batches two compatible same-restaurant paid READY orders with a deterministic straight-line routeSummary", async () => {
      const restaurantId = new mongoose.Types.ObjectId();
      const order1 = await Order.create(
        makeOrderDoc({
          restaurant: restaurantId,
          pickupLocation: { type: "Point", coordinates: [77.5946, 12.9716] },
        })
      );
      const order2 = await Order.create(
        makeOrderDoc({
          restaurant: restaurantId,
          pickupLocation: { type: "Point", coordinates: [77.596, 12.972] },
        })
      );

      const rider = await Rider.create({
        user: new mongoose.Types.ObjectId(),
        status: RiderStatus.AVAILABLE,
        capacity: 2,
        activeOrders: 0,
        currentLocation: { type: "Point", coordinates: [77.595, 12.9718] },
      });

      const redis = makeFakeRedis(
        [{ member: rider._id.toString(), distance: "0.05" }],
        makeRiderLastSeenMap([rider], now.toISOString())
      );
      const queue = makeFakeQueue();

      const res = await processDispatchJob(order1._id.toString(), { redis, queue, now });
      expect(res.status).toBe("BATCH_OFFER_CREATED");
      expect(res.isBatch).toBe(true);
      expect(res.batchId).toMatch(/^batch-/);
      expect(res.orderIds).toHaveLength(2);
      expect(res.orderIds).toEqual(expect.arrayContaining([order1._id.toString(), order2._id.toString()]));
      expect(res.routeSummary.basis).toBe("straight-line-approximate");
      expect(res.routeSummary.stops).toHaveLength(2);
      expect(res.routeSummary.stops[0].sequence).toBe(1);
      expect(res.routeSummary.stops[1].sequence).toBe(2);

      const offers = await RiderOffer.find({ batchId: res.batchId });
      expect(offers).toHaveLength(2);
      expect(offers.every((o) => o.isBatch && o.status === OfferStatus.PENDING)).toBe(true);

      // Verify customer order totals were never mutated.
      const refreshedOrders = await Order.find({ _id: { $in: [order1._id, order2._id] } });
      expect(refreshedOrders.every((o) => o.totalAmount === 180)).toBe(true);
      expect(refreshedOrders.every((o) => o.dispatchStatus === DispatchStatus.DISPATCHING)).toBe(true);
    });

    it("does NOT batch incompatible orders (different restaurant, far pickup, or unpaid)", async () => {
      const restaurantA = new mongoose.Types.ObjectId();
      const restaurantB = new mongoose.Types.ObjectId();
      const primary = await Order.create(
        makeOrderDoc({
          restaurant: restaurantA,
          pickupLocation: { type: "Point", coordinates: [77.5946, 12.9716] },
        })
      );
      await Order.create(
        makeOrderDoc({
          restaurant: restaurantB,
          pickupLocation: { type: "Point", coordinates: [77.5947, 12.9716] },
        })
      );
      await Order.create(
        makeOrderDoc({
          restaurant: restaurantA,
          pickupLocation: { type: "Point", coordinates: [77.65, 13.02] }, // > 1 km away
        })
      );
      await Order.create(
        makeOrderDoc({
          restaurant: restaurantA,
          paymentStatus: PaymentStatus.PENDING,
          pickupLocation: { type: "Point", coordinates: [77.5948, 12.9717] },
        })
      );

      const partner = await findCompatibleBatchPartner(primary, { maxPickupDistanceKm: 1.0 });
      expect(partner).toBeNull();
    });

    it("builds a deterministic route summary regardless of input order when riderCoords are given", () => {
      const oA = {
        _id: new mongoose.Types.ObjectId("676c00000000000000000001"),
        pickupLocation: { coordinates: [77.5946, 12.9716] },
      };
      const oB = {
        _id: new mongoose.Types.ObjectId("676c00000000000000000002"),
        pickupLocation: { coordinates: [77.5966, 12.9736] },
      };
      const riderCoords = [77.5945, 12.9715];

      const r1 = buildBatchRouteSummary(oA, oB, riderCoords);
      const r2 = buildBatchRouteSummary(oB, oA, riderCoords);
      expect(r1).toEqual(r2);
      expect(r1.stops[0].orderId).toBe(oA._id.toString());
    });

    it("atomically accepts both orders in a batch, sets activeOrders=2, supports idempotent replay, and blocks a 3rd order", async () => {
      const restaurantId = new mongoose.Types.ObjectId();
      const order1 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));
      const order2 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));
      const order3 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));

      const userId = new mongoose.Types.ObjectId();
      const rider = await Rider.create({
        user: userId,
        status: RiderStatus.AVAILABLE,
        capacity: 2,
        activeOrders: 0,
        currentLocation: { type: "Point", coordinates: [77.595, 12.9718] },
      });

      const redis = makeFakeRedis(
        [{ member: rider._id.toString(), distance: "0.05" }],
        makeRiderLastSeenMap([rider], now.toISOString())
      );
      const queue = makeFakeQueue();

      const dispatch = await processDispatchJob(order1._id.toString(), { redis, queue, now });
      expect(dispatch.status).toBe("BATCH_OFFER_CREATED");

      const accepted = await acceptRiderOffer({
        riderId: rider._id.toString(),
        offerId: dispatch.offerId,
        userId: userId.toString(),
        now,
      });

      expect(accepted.idempotentReplay).toBe(false);
      expect(accepted.isBatch).toBe(true);
      expect(accepted.batchOrders).toHaveLength(2);
      expect(accepted.rider.activeOrders).toBe(2);
      expect(accepted.rider.status).toBe(RiderStatus.BUSY);

      // Idempotent replay of the accepted batch offer returns batch details without incrementing capacity.
      const replay = await acceptRiderOffer({
        riderId: rider._id.toString(),
        offerId: dispatch.offerId,
        userId: userId.toString(),
        now,
      });
      expect(replay.idempotentReplay).toBe(true);
      expect(replay.isBatch).toBe(true);
      expect(replay.batchOrders).toHaveLength(2);

      const riderAfter = await Rider.findById(rider._id);
      expect(riderAfter.activeOrders).toBe(2);

      // 3rd order cannot be dispatched to this full-capacity rider.
      const thirdDispatch = await processDispatchJob(order3._id.toString(), { redis, queue, now });
      expect(thirdDispatch.status).toBe("NO_RIDER_AVAILABLE");
    });

    it("falls back to single-order dispatch when rider only has 1 remaining capacity slot", async () => {
      const restaurantId = new mongoose.Types.ObjectId();
      const order1 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));
      await Order.create(makeOrderDoc({ restaurant: restaurantId }));

      const rider = await Rider.create({
        user: new mongoose.Types.ObjectId(),
        status: RiderStatus.BUSY,
        capacity: 2,
        activeOrders: 1,
        currentLocation: { type: "Point", coordinates: [77.595, 12.9718] },
      });

      const redis = makeFakeRedis(
        [{ member: rider._id.toString(), distance: "0.05" }],
        makeRiderLastSeenMap([rider], now.toISOString())
      );
      const queue = makeFakeQueue();

      const res = await processDispatchJob(order1._id.toString(), { redis, queue, now });
      expect(res.status).toBe("OFFER_CREATED");
      expect(res.isBatch).toBeUndefined();
    });

    it("rolls back BOTH offers and releases 2 capacity slots if one order becomes unavailable before acceptance", async () => {
      const restaurantId = new mongoose.Types.ObjectId();
      const order1 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));
      const order2 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));

      const userId = new mongoose.Types.ObjectId();
      const rider = await Rider.create({
        user: userId,
        status: RiderStatus.AVAILABLE,
        capacity: 2,
        activeOrders: 0,
        currentLocation: { type: "Point", coordinates: [77.595, 12.9718] },
      });

      const redis = makeFakeRedis(
        [{ member: rider._id.toString(), distance: "0.05" }],
        makeRiderLastSeenMap([rider], now.toISOString())
      );
      const queue = makeFakeQueue();

      const dispatch = await processDispatchJob(order1._id.toString(), { redis, queue, now });
      expect(dispatch.status).toBe("BATCH_OFFER_CREATED");

      // Simulate order2 being claimed/cancelled before rider accepts.
      await Order.findByIdAndUpdate(order2._id, {
        $set: { rider: new mongoose.Types.ObjectId(), dispatchStatus: DispatchStatus.ASSIGNED },
      });

      await expect(
        acceptRiderOffer({
          riderId: rider._id.toString(),
          offerId: dispatch.offerId,
          userId: userId.toString(),
          now,
        })
      ).rejects.toMatchObject({ statusCode: 409, code: "ORDER_ALREADY_ASSIGNED" });

      // Rider capacity must be cleanly rolled back to 0 and AVAILABLE.
      const riderAfter = await Rider.findById(rider._id);
      expect(riderAfter.activeOrders).toBe(0);
      expect(riderAfter.status).toBe(RiderStatus.AVAILABLE);

      // Primary order must remain unassigned.
      const order1After = await Order.findById(order1._id);
      expect(order1After.rider).toBeNull();

      // Both batch offers must be marked EXPIRED.
      const offers = await RiderOffer.find({ batchId: dispatch.batchId });
      expect(offers).toHaveLength(2);
      expect(offers.every((o) => o.status === OfferStatus.EXPIRED)).toBe(true);
    });

    it("expires BOTH sibling offers on batch expiry and retries with the next eligible rider", async () => {
      const restaurantId = new mongoose.Types.ObjectId();
      const order1 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));
      await Order.create(makeOrderDoc({ restaurant: restaurantId }));

      const rider1 = await Rider.create({
        user: new mongoose.Types.ObjectId(),
        status: RiderStatus.AVAILABLE,
        capacity: 2,
        activeOrders: 0,
        currentLocation: { type: "Point", coordinates: [77.595, 12.9718] },
      });
      const rider2 = await Rider.create({
        user: new mongoose.Types.ObjectId(),
        status: RiderStatus.AVAILABLE,
        capacity: 2,
        activeOrders: 0,
        currentLocation: { type: "Point", coordinates: [77.597, 12.9725] },
      });

      const redis = makeFakeRedis(
        [
          { member: rider1._id.toString(), distance: "0.05" },
          { member: rider2._id.toString(), distance: "0.35" },
        ],
        makeRiderLastSeenMap([rider1, rider2], now.toISOString())
      );
      const queue = makeFakeQueue();

      const dispatch = await processDispatchJob(order1._id.toString(), {
        redis,
        queue,
        now,
        timeoutSeconds: 30,
      });
      expect(dispatch.status).toBe("BATCH_OFFER_CREATED");
      expect(dispatch.riderId).toBe(rider1._id.toString());

      // Trigger expiry at t + 31s.
      const afterExpiry = new Date(now.getTime() + 31_000);
      redis.get.mockImplementation((key) =>
        Promise.resolve(makeRiderLastSeenMap([rider1, rider2], afterExpiry.toISOString()).get(key) ?? null)
      );

      const expiryResult = await processOfferExpiryJob(dispatch.offerId, {
        redis,
        queue,
        now: afterExpiry,
      });
      expect(expiryResult.status).toBe("EXPIRED_AND_RETRIED");

      const firstBatchOffers = await RiderOffer.find({ batchId: dispatch.batchId });
      expect(firstBatchOffers).toHaveLength(2);
      expect(firstBatchOffers.every((o) => o.status === OfferStatus.EXPIRED)).toBe(true);

      // Next dispatch should move to rider2.
      expect(expiryResult.next.riderId).toBe(rider2._id.toString());

      // Late accept of expired offer is rejected with 409.
      await expect(
        acceptRiderOffer({
          riderId: rider1._id.toString(),
          offerId: dispatch.offerId,
          userId: rider1.user.toString(),
          now: afterExpiry,
        })
      ).rejects.toMatchObject({ statusCode: 409, code: "OFFER_NOT_PENDING" });
    });

    it("prevents duplicate batch creation when two dispatch workers run concurrently", async () => {
      const restaurantId = new mongoose.Types.ObjectId();
      const order1 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));
      const order2 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));

      const rider = await Rider.create({
        user: new mongoose.Types.ObjectId(),
        status: RiderStatus.AVAILABLE,
        capacity: 2,
        activeOrders: 0,
        currentLocation: { type: "Point", coordinates: [77.595, 12.9718] },
      });

      const redis = makeFakeRedis(
        [{ member: rider._id.toString(), distance: "0.05" }],
        makeRiderLastSeenMap([rider], now.toISOString())
      );
      const queue = makeFakeQueue();

      const [r1, r2] = await Promise.all([
        processDispatchJob(order1._id.toString(), { redis, queue, now }),
        processDispatchJob(order2._id.toString(), { redis, queue, now }),
      ]);

      // Regardless of race outcome, each order has at most 1 PENDING offer.
      const pendingOrder1 = await RiderOffer.countDocuments({
        order: order1._id,
        status: OfferStatus.PENDING,
      });
      const pendingOrder2 = await RiderOffer.countDocuments({
        order: order2._id,
        status: OfferStatus.PENDING,
      });
      expect(pendingOrder1).toBeLessThanOrEqual(1);
      expect(pendingOrder2).toBeLessThanOrEqual(1);
      expect([r1.status, r2.status].some((s) => s === "BATCH_OFFER_CREATED" || s === "OFFER_CREATED")).toBe(
        true
      );
    });

    it("handles simultaneous Promise.all sibling acceptance safely at capacity=2 (single reservation)", async () => {
      const restaurantId = new mongoose.Types.ObjectId();
      const order1 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));
      await Order.create(makeOrderDoc({ restaurant: restaurantId }));

      const userId = new mongoose.Types.ObjectId();
      const rider = await Rider.create({
        user: userId,
        status: RiderStatus.AVAILABLE,
        capacity: 2,
        activeOrders: 0,
        currentLocation: { type: "Point", coordinates: [77.595, 12.9718] },
      });

      const redis = makeFakeRedis(
        [{ member: rider._id.toString(), distance: "0.05" }],
        makeRiderLastSeenMap([rider], now.toISOString())
      );
      const queue = makeFakeQueue();

      const dispatch = await processDispatchJob(order1._id.toString(), { redis, queue, now });
      expect(dispatch.status).toBe("BATCH_OFFER_CREATED");

      const results = await Promise.allSettled([
        acceptRiderOffer({
          riderId: rider._id.toString(),
          offerId: dispatch.offerId,
          userId: userId.toString(),
          now,
        }),
        acceptRiderOffer({
          riderId: rider._id.toString(),
          offerId: dispatch.secondaryOfferId,
          userId: userId.toString(),
          now,
        }),
      ]);

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled.length).toBeGreaterThanOrEqual(1);
      for (const r of rejected) {
        expect(r.reason.statusCode).toBe(409);
        expect(["BATCH_ACCEPT_IN_PROGRESS", "OFFER_NOT_PENDING"]).toContain(r.reason.code);
      }

      const riderAfter = await Rider.findById(rider._id);
      expect(riderAfter.activeOrders).toBe(2);

      const batchAfter = await DispatchBatch.findOne({ batchId: dispatch.batchId });
      expect(batchAfter.status).toBe(BatchStatus.ACCEPTED);
      expect(batchAfter.capacityReserved).toBe(true);

      const batchOffers = await RiderOffer.find({ batchId: dispatch.batchId });
      expect(batchOffers.every((o) => o.status === OfferStatus.ACCEPTED)).toBe(true);
    });

    it("handles simultaneous Promise.all sibling acceptance safely at capacity=4 (never reserves 4 slots)", async () => {
      const restaurantId = new mongoose.Types.ObjectId();
      const order1 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));
      await Order.create(makeOrderDoc({ restaurant: restaurantId }));

      const userId = new mongoose.Types.ObjectId();
      const rider = await Rider.create({
        user: userId,
        status: RiderStatus.AVAILABLE,
        capacity: 4,
        activeOrders: 0,
        currentLocation: { type: "Point", coordinates: [77.595, 12.9718] },
      });

      const redis = makeFakeRedis(
        [{ member: rider._id.toString(), distance: "0.05" }],
        makeRiderLastSeenMap([rider], now.toISOString())
      );
      const queue = makeFakeQueue();

      const dispatch = await processDispatchJob(order1._id.toString(), {
        redis,
        queue,
        now,
        maxActiveOrders: 4,
      });
      expect(dispatch.status).toBe("BATCH_OFFER_CREATED");

      const results = await Promise.allSettled([
        acceptRiderOffer({
          riderId: rider._id.toString(),
          offerId: dispatch.offerId,
          userId: userId.toString(),
          now,
          maxActiveOrders: 4,
        }),
        acceptRiderOffer({
          riderId: rider._id.toString(),
          offerId: dispatch.secondaryOfferId,
          userId: userId.toString(),
          now,
          maxActiveOrders: 4,
        }),
      ]);

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled.length).toBeGreaterThanOrEqual(1);
      for (const r of rejected) {
        expect(r.reason.statusCode).toBe(409);
        expect(["BATCH_ACCEPT_IN_PROGRESS", "OFFER_NOT_PENDING"]).toContain(r.reason.code);
      }

      // CRITICAL: Even with capacity=4, exactly 2 slots are reserved for a 2-order batch.
      const riderAfter = await Rider.findById(rider._id);
      expect(riderAfter.activeOrders).toBe(2);

      const batchAfter = await DispatchBatch.findOne({ batchId: dispatch.batchId });
      expect(batchAfter.status).toBe(BatchStatus.ACCEPTED);

      const batchOrders = await Order.find({ _id: { $in: dispatch.orderIds } });
      expect(batchOrders.every((o) => o.rider?.toString() === rider._id.toString())).toBe(true);
    });

    it("re-dispatches BOTH orders on batch expiry when the next rider only has 1 available slot", async () => {
      const restaurantId = new mongoose.Types.ObjectId();
      const order1 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));
      const order2 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));

      const rider1 = await Rider.create({
        user: new mongoose.Types.ObjectId(),
        status: RiderStatus.AVAILABLE,
        capacity: 2,
        activeOrders: 0,
        currentLocation: { type: "Point", coordinates: [77.595, 12.9718] },
      });
      const rider2 = await Rider.create({
        user: new mongoose.Types.ObjectId(),
        status: RiderStatus.BUSY,
        capacity: 2,
        activeOrders: 1, // ONLY 1 remaining slot!
        currentLocation: { type: "Point", coordinates: [77.597, 12.9725] },
      });

      const redis = makeFakeRedis(
        [
          { member: rider1._id.toString(), distance: "0.05" },
          { member: rider2._id.toString(), distance: "0.35" },
        ],
        makeRiderLastSeenMap([rider1, rider2], now.toISOString())
      );
      const queue = makeFakeQueue();

      const dispatch = await processDispatchJob(order1._id.toString(), {
        redis,
        queue,
        now,
        timeoutSeconds: 30,
      });
      expect(dispatch.status).toBe("BATCH_OFFER_CREATED");

      const afterExpiry = new Date(now.getTime() + 31_000);
      redis.get.mockImplementation((key) =>
        Promise.resolve(makeRiderLastSeenMap([rider1, rider2], afterExpiry.toISOString()).get(key) ?? null)
      );

      const expiryResult = await processOfferExpiryJob(dispatch.offerId, {
        redis,
        queue,
        now: afterExpiry,
      });
      expect(expiryResult.status).toBe("EXPIRED_AND_RETRIED");
      expect(expiryResult.isBatch).toBe(true);
      expect(expiryResult.batchRetries).toHaveLength(2);

      // Both orders are actively re-dispatched (neither is stranded in DISPATCHING without an offer).
      const order1After = await Order.findById(order1._id);
      const order2After = await Order.findById(order2._id);
      expect(order1After.dispatchStatus).toBe(DispatchStatus.DISPATCHING);
      expect(order2After.dispatchStatus).toBe(DispatchStatus.DISPATCHING);

      const pendingOffer1 = await RiderOffer.findOne({ order: order1._id, status: OfferStatus.PENDING });
      const pendingOffer2 = await RiderOffer.findOne({ order: order2._id, status: OfferStatus.PENDING });
      expect(pendingOffer1).toBeTruthy();
      expect(pendingOffer2).toBeTruthy();
      expect(pendingOffer1.isBatch).toBe(false);
      expect(pendingOffer2.isBatch).toBe(false);

      // Once rider2 accepts order1 (activeOrders: 1 -> 2), accepting order2 is rejected (capacity=2 strictly enforced).
      await acceptRiderOffer({
        riderId: rider2._id.toString(),
        offerId: pendingOffer1._id.toString(),
        userId: rider2.user.toString(),
        now: afterExpiry,
      });
      await expect(
        acceptRiderOffer({
          riderId: rider2._id.toString(),
          offerId: pendingOffer2._id.toString(),
          userId: rider2.user.toString(),
          now: afterExpiry,
        })
      ).rejects.toMatchObject({ statusCode: 409, code: "RIDER_CAPACITY_FULL" });

      const rider2After = await Rider.findById(rider2._id);
      expect(rider2After.activeOrders).toBe(2);

      const batchAfter = await DispatchBatch.findOne({ batchId: dispatch.batchId });
      expect(batchAfter.status).toBe(BatchStatus.EXPIRED);
    });

    it("recovers crash after batch claim (ACCEPTING, capacityReserved=false) cleanly", async () => {
      const restaurantId = new mongoose.Types.ObjectId();
      const order1 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));
      const order2 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));
      const rider = await Rider.create({
        user: new mongoose.Types.ObjectId(),
        status: RiderStatus.AVAILABLE,
        capacity: 2,
        activeOrders: 0,
        currentLocation: { type: "Point", coordinates: [77.595, 12.9718] },
      });

      const redis = makeFakeRedis(
        [{ member: rider._id.toString(), distance: "0.05" }],
        makeRiderLastSeenMap([rider], now.toISOString())
      );
      const queue = makeFakeQueue();
      const dispatch = await processDispatchJob(order1._id.toString(), { redis, queue, now });

      // Simulate hard crash immediately after transitioning DispatchBatch PENDING -> ACCEPTING.
      await DispatchBatch.findOneAndUpdate(
        { batchId: dispatch.batchId },
        { $set: { status: BatchStatus.ACCEPTING, acceptStartedAt: now, capacityReserved: false } }
      );

      const later = new Date(Date.now() + 15_000);
      const recovery = await reconcileDispatchBatches({ graceMs: 10_000, now: later, queue });
      expect(recovery.recovered).toBe(1);
      expect(recovery.ordersRequeued).toBe(2);

      const batchAfter = await DispatchBatch.findOne({ batchId: dispatch.batchId });
      expect(batchAfter.status).toBe(BatchStatus.FAILED);

      const riderAfter = await Rider.findById(rider._id);
      expect(riderAfter.activeOrders).toBe(0);
      expect(riderAfter.status).toBe(RiderStatus.AVAILABLE);

      const o1 = await Order.findById(order1._id);
      const o2 = await Order.findById(order2._id);
      expect(o1.dispatchStatus).toBe(DispatchStatus.PENDING);
      expect(o2.dispatchStatus).toBe(DispatchStatus.PENDING);
    });

    it("recovers crash after capacity reservation (ACCEPTING, capacityReserved=true) without double-decrement on repeat", async () => {
      const restaurantId = new mongoose.Types.ObjectId();
      const order1 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));
      await Order.create(makeOrderDoc({ restaurant: restaurantId }));
      const rider = await Rider.create({
        user: new mongoose.Types.ObjectId(),
        status: RiderStatus.AVAILABLE,
        capacity: 2,
        activeOrders: 0,
        currentLocation: { type: "Point", coordinates: [77.595, 12.9718] },
      });

      const redis = makeFakeRedis(
        [{ member: rider._id.toString(), distance: "0.05" }],
        makeRiderLastSeenMap([rider], now.toISOString())
      );
      const queue = makeFakeQueue();
      const dispatch = await processDispatchJob(order1._id.toString(), { redis, queue, now });

      // Simulate hard crash immediately after Step 1 (capacity reserved = 2).
      await Rider.findByIdAndUpdate(rider._id, { $set: { activeOrders: 2, status: RiderStatus.BUSY } });
      await DispatchBatch.findOneAndUpdate(
        { batchId: dispatch.batchId },
        { $set: { status: BatchStatus.ACCEPTING, capacityReserved: true, capacityReleased: false } }
      );

      const later = new Date(Date.now() + 15_000);
      const r1 = await reconcileDispatchBatches({ graceMs: 10_000, now: later, queue });
      expect(r1.recovered).toBe(1);

      const riderAfter1 = await Rider.findById(rider._id);
      expect(riderAfter1.activeOrders).toBe(0);
      expect(riderAfter1.status).toBe(RiderStatus.AVAILABLE);

      // Simulate rider picking up another legitimate order; repeated rollback/recovery must NOT touch it.
      await Rider.findByIdAndUpdate(rider._id, { $set: { activeOrders: 1, status: RiderStatus.BUSY } });
      const r2 = await rollbackBatchState(dispatch.batchId, {
        terminalStatus: BatchStatus.FAILED,
        now: later,
      });
      expect(r2.rolledBack).toBe(false);
      const riderAfter2 = await Rider.findById(rider._id);
      expect(riderAfter2.activeOrders).toBe(1);
    });

    it("recovers crash after first offer update and after first order assignment", async () => {
      const restaurantId = new mongoose.Types.ObjectId();
      const order1 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));
      const order2 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));
      const rider = await Rider.create({
        user: new mongoose.Types.ObjectId(),
        status: RiderStatus.AVAILABLE,
        capacity: 2,
        activeOrders: 0,
        currentLocation: { type: "Point", coordinates: [77.595, 12.9718] },
      });

      const redis = makeFakeRedis(
        [{ member: rider._id.toString(), distance: "0.05" }],
        makeRiderLastSeenMap([rider], now.toISOString())
      );
      const queue = makeFakeQueue();
      const dispatch = await processDispatchJob(order1._id.toString(), { redis, queue, now });

      // Simulate crash after: capacity reserved + offer1 ACCEPTED + order1 assigned (offer2 still PENDING, order2 unassigned).
      await Rider.findByIdAndUpdate(rider._id, { $set: { activeOrders: 2, status: RiderStatus.BUSY } });
      await RiderOffer.findByIdAndUpdate(dispatch.offerId, { $set: { status: OfferStatus.ACCEPTED } });
      await Order.findByIdAndUpdate(order1._id, {
        $set: { rider: rider._id, dispatchStatus: DispatchStatus.ASSIGNED },
      });
      await DispatchBatch.findOneAndUpdate(
        { batchId: dispatch.batchId },
        {
          $set: {
            status: BatchStatus.ACCEPTING,
            capacityReserved: true,
            capacityReleased: false,
            claimedOfferIds: [dispatch.offerId],
            assignedOrderIds: [order1._id],
          },
        }
      );

      const later = new Date(Date.now() + 15_000);
      const recovery = await reconcileDispatchBatches({ graceMs: 10_000, now: later, queue });
      expect(recovery.recovered).toBe(1);
      expect(recovery.ordersRequeued).toBe(2);

      // Both orders are cleanly unassigned and back to PENDING; never one assigned + one unassigned.
      const o1 = await Order.findById(order1._id);
      const o2 = await Order.findById(order2._id);
      expect(o1.rider).toBeNull();
      expect(o2.rider).toBeNull();
      expect(o1.dispatchStatus).toBe(DispatchStatus.PENDING);
      expect(o2.dispatchStatus).toBe(DispatchStatus.PENDING);

      // Both offers are EXPIRED.
      const offers = await RiderOffer.find({ batchId: dispatch.batchId });
      expect(offers.every((o) => o.status === OfferStatus.EXPIRED)).toBe(true);

      // Rider capacity cleanly restored to 0.
      const riderAfter = await Rider.findById(rider._id);
      expect(riderAfter.activeOrders).toBe(0);
      expect(riderAfter.status).toBe(RiderStatus.AVAILABLE);
    });

    it("recovers crash during CREATING batch state and requeues both orders", async () => {
      const restaurantId = new mongoose.Types.ObjectId();
      const order1 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));
      const order2 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));
      const rider = await Rider.create({
        user: new mongoose.Types.ObjectId(),
        status: RiderStatus.AVAILABLE,
        capacity: 2,
        activeOrders: 0,
        currentLocation: { type: "Point", coordinates: [77.595, 12.9718] },
      });

      const batchId = `batch-crash-creating-${new mongoose.Types.ObjectId()}`;
      await DispatchBatch.create({
        batchId,
        rider: rider._id,
        orders: [order1._id, order2._id],
        status: BatchStatus.CREATING,
        expiresAt: new Date(now.getTime() + 30_000),
      });

      const queue = makeFakeQueue();
      const later = new Date(Date.now() + 15_000);
      const recovery = await reconcileDispatchBatches({ graceMs: 10_000, now: later, queue });
      expect(recovery.recovered).toBe(1);
      expect(recovery.ordersRequeued).toBe(2);

      const batchAfter = await DispatchBatch.findOne({ batchId });
      expect(batchAfter.status).toBe(BatchStatus.EXPIRED);
    });

    it("ISSUE 1: keeps capacityReleased=false if Rider reconciliation fails/crashes, and recovers safely on retry without affecting unrelated orders", async () => {
      const restaurantId = new mongoose.Types.ObjectId();
      const order1 = await Order.create(makeOrderDoc({ restaurant: restaurantId }));
      await Order.create(makeOrderDoc({ restaurant: restaurantId }));
      // Rider also holds 1 legitimate active order unrelated to this batch.
      const legitimateOrder = await Order.create(makeOrderDoc({ restaurant: restaurantId }));
      const rider = await Rider.create({
        user: new mongoose.Types.ObjectId(),
        status: RiderStatus.BUSY,
        capacity: 4,
        activeOrders: 3, // 1 legitimate + 2 leaked by crashed batch
        currentLocation: { type: "Point", coordinates: [77.595, 12.9718] },
      });
      await Order.findByIdAndUpdate(legitimateOrder._id, {
        $set: { rider: rider._id, dispatchStatus: DispatchStatus.ASSIGNED },
      });

      const batchId = `batch-issue1-${new mongoose.Types.ObjectId()}`;
      await DispatchBatch.create({
        batchId,
        rider: rider._id,
        orders: [order1._id, (await Order.create(makeOrderDoc({ restaurant: restaurantId })))._id],
        status: BatchStatus.ACCEPTING,
        capacityReserved: true,
        capacityReleased: false,
        expiresAt: new Date(now.getTime() + 30_000),
      });

      // Inject deterministic crash right during Rider.findOneAndUpdate before capacityReleased is flipped.
      const spy = vi.spyOn(Rider, "findOneAndUpdate").mockRejectedValueOnce(new Error("Simulated crash during capacity release"));
      await expect(
        rollbackBatchState(batchId, { terminalStatus: BatchStatus.FAILED, now })
      ).rejects.toThrow("Simulated crash during capacity release");
      spy.mockRestore();

      // capacityReleased MUST still be false after the failed rider update.
      const afterCrash = await DispatchBatch.findOne({ batchId });
      expect(afterCrash.capacityReleased).toBe(false);
      expect((await Rider.findById(rider._id)).activeOrders).toBe(3);

      // Recovery retry reconciles rider capacity down to 1 (preserving legitimate order!) and flips capacityReleased=true.
      const later = new Date(Date.now() + 15_000);
      const recovery = await reconcileDispatchBatches({ graceMs: 10_000, now: later, queue: makeFakeQueue() });
      expect(recovery.recovered).toBe(1);

      const afterRecovery = await DispatchBatch.findOne({ batchId });
      expect(afterRecovery.capacityReleased).toBe(true);
      expect(afterRecovery.redispatchCompleted).toBe(true);
      expect(afterRecovery.status).toBe(BatchStatus.FAILED);
      expect((await Rider.findById(rider._id)).activeOrders).toBe(1);

      // Repeated recovery is a strict no-op and never decrements the legitimate order.
      const repeat = await reconcileDispatchBatches({ graceMs: 10_000, now: later, queue: makeFakeQueue() });
      expect(repeat.scanned).toBe(0);
      expect(repeat.recovered).toBe(0);
      expect((await Rider.findById(rider._id)).activeOrders).toBe(1);
    });

    it("ISSUE 2: recovers terminal EXPIRED batch with redispatchCompleted=false even when DispatchOutbox was already PUBLISHED", async () => {
      const restaurantId = new mongoose.Types.ObjectId();
      const order1 = await Order.create(
        makeOrderDoc({ restaurant: restaurantId, dispatchStatus: DispatchStatus.DISPATCHING })
      );
      const order2 = await Order.create(
        makeOrderDoc({ restaurant: restaurantId, dispatchStatus: DispatchStatus.DISPATCHING })
      );
      const rider = await Rider.create({
        user: new mongoose.Types.ObjectId(),
        status: RiderStatus.AVAILABLE,
        capacity: 2,
        activeOrders: 0,
        currentLocation: { type: "Point", coordinates: [77.595, 12.9718] },
      });

      // Both orders already had PUBLISHED outbox rows from the initial dispatch before expiry.
      await DispatchOutbox.create([
        { order: order1._id, eventType: "ORDER_READY", status: OutboxStatus.PUBLISHED, attempts: 1 },
        { order: order2._id, eventType: "ORDER_READY", status: OutboxStatus.PUBLISHED, attempts: 1 },
      ]);

      // Simulate crash immediately after processOfferExpiryJob marked batch EXPIRED, BEFORE re-dispatching orders.
      const batchId = `batch-issue2-${new mongoose.Types.ObjectId()}`;
      await DispatchBatch.create({
        batchId,
        rider: rider._id,
        orders: [order1._id, order2._id],
        status: BatchStatus.EXPIRED,
        redispatchCompleted: false,
        expiresAt: new Date(now.getTime() - 1_000),
      });

      const queue = makeFakeQueue();
      const later = new Date(Date.now() + 15_000);
      const recovery = await reconcileDispatchBatches({ graceMs: 10_000, now: later, queue });
      expect(recovery.recovered).toBe(1);
      expect(recovery.ordersRequeued).toBe(2);
      expect(queue.add).toHaveBeenCalledTimes(2);

      const batchAfter = await DispatchBatch.findOne({ batchId });
      expect(batchAfter.redispatchCompleted).toBe(true);

      // Duplicate recovery sweep is a strict no-op.
      const second = await reconcileDispatchBatches({ graceMs: 10_000, now: later, queue });
      expect(second.scanned).toBe(0);
      expect(queue.add).toHaveBeenCalledTimes(2);

      // Running duplicate processDispatchJob calls afterwards never creates duplicate PENDING offers.
      const redis = makeFakeRedis(
        [{ member: rider._id.toString(), distance: "0.05" }],
        makeRiderLastSeenMap([rider], later.toISOString())
      );
      await Promise.all([
        processDispatchJob(order1._id.toString(), { redis, queue, now: later }),
        processDispatchJob(order1._id.toString(), { redis, queue, now: later }),
      ]);
      expect(
        await RiderOffer.countDocuments({ order: order1._id, status: OfferStatus.PENDING })
      ).toBeLessThanOrEqual(1);
      expect(
        await RiderOffer.countDocuments({ order: order2._id, status: OfferStatus.PENDING })
      ).toBeLessThanOrEqual(1);
    });

    it("finds a compatible batch partner beyond the first 10 busy/distant candidates deterministically", async () => {
      const restaurantId = new mongoose.Types.ObjectId();
      const primary = await Order.create(
        makeOrderDoc({
          restaurant: restaurantId,
          pickupLocation: { type: "Point", coordinates: [77.5946, 12.9716] },
          createdAt: new Date("2026-12-27T10:00:00.000Z"),
        })
      );

      // Seed 12 older candidates: 6 too far away, 6 with active PENDING offers.
      for (let i = 0; i < 6; i++) {
        await Order.create(
          makeOrderDoc({
            restaurant: restaurantId,
            pickupLocation: { type: "Point", coordinates: [77.65, 13.02] }, // > 1 km away
            createdAt: new Date(Date.UTC(2026, 11, 27, 10, 0, i + 1)),
          })
        );
      }
      for (let i = 0; i < 6; i++) {
        const busyOrder = await Order.create(
          makeOrderDoc({
            restaurant: restaurantId,
            pickupLocation: { type: "Point", coordinates: [77.5947, 12.9717] },
            createdAt: new Date(Date.UTC(2026, 11, 27, 10, 0, i + 7)),
          })
        );
        await RiderOffer.create({
          order: busyOrder._id,
          rider: new mongoose.Types.ObjectId(),
          status: OfferStatus.PENDING,
          expiresAt: new Date(now.getTime() + 30_000),
        });
      }

      // 13th candidate is valid, close, paid, READY, and has no active offer.
      const validPartner = await Order.create(
        makeOrderDoc({
          restaurant: restaurantId,
          pickupLocation: { type: "Point", coordinates: [77.5948, 12.9718] },
          createdAt: new Date("2026-12-27T10:00:30.000Z"),
        })
      );

      const found = await findCompatibleBatchPartner(primary, {
        maxPickupDistanceKm: 1.0,
        batchSize: 5,
        maxScanned: 50,
      });
      expect(found).toBeTruthy();
      expect(found._id.toString()).toBe(validPartner._id.toString());
    });

    it("returns null cleanly when scanning >10 candidates with no compatible partner", async () => {
      const restaurantId = new mongoose.Types.ObjectId();
      const primary = await Order.create(
        makeOrderDoc({
          restaurant: restaurantId,
          pickupLocation: { type: "Point", coordinates: [77.5946, 12.9716] },
        })
      );
      for (let i = 0; i < 12; i++) {
        await Order.create(
          makeOrderDoc({
            restaurant: restaurantId,
            pickupLocation: { type: "Point", coordinates: [77.65, 13.02] }, // > 1 km away
            createdAt: new Date(Date.UTC(2026, 11, 27, 10, 1, i)),
          })
        );
      }

      const found = await findCompatibleBatchPartner(primary, {
        maxPickupDistanceKm: 1.0,
        batchSize: 5,
        maxScanned: 50,
      });
      expect(found).toBeNull();
    });
  });

  describe("Bonus B: Surge-Aware Deterministic Rider Assignment", () => {
    it("preserves exact nearest-rider ordering when demand is NEUTRAL", async () => {
      const order = await Order.create(makeOrderDoc());
      const candidates = [
        { riderId: "rider-near", distanceKm: 0.2, activeOrders: 1, remainingCapacity: 1, lastSeen: now },
        { riderId: "rider-far", distanceKm: 1.0, activeOrders: 0, remainingCapacity: 2, lastSeen: now },
      ];

      const metrics = await computeLocalSurgeMetrics(order, candidates, {
        surgeRadiusKm: 5,
        surgeHighRatio: 1.5,
      });
      expect(metrics.surgeLevel).toBe("NEUTRAL");
      expect(metrics.surgeRatio).toBe(0.5);

      const ranked = rankSurgeAwareRiders(candidates, metrics, { now, enabled: true });
      expect(ranked[0].riderId).toBe("rider-near");
      expect(ranked[0].surgeMetadata.selectionReason).toBe("NEAREST_ELIGIBLE");
      expect(ranked[0].candidateScore).toBe(0.2);
    });

    it("balances load, freshness, and remaining capacity deterministically during HIGH surge", async () => {
      // 4 unassigned paid READY orders in the same 5km zone vs 2 riders -> ratio 2.0 (HIGH)
      const restaurantId = new mongoose.Types.ObjectId();
      const [order] = await Promise.all([
        Order.create(makeOrderDoc({ restaurant: restaurantId })),
        Order.create(makeOrderDoc({ restaurant: restaurantId })),
        Order.create(makeOrderDoc({ restaurant: restaurantId })),
        Order.create(makeOrderDoc({ restaurant: restaurantId })),
      ]);

      const stalePing = new Date(now.getTime() - 45_000);
      const busyNearRider = {
        riderId: "rider-busy-near",
        distanceKm: 0.3,
        activeOrders: 1,
        remainingCapacity: 1,
        lastSeen: stalePing,
      };
      const idleFreshRider = {
        riderId: "rider-idle-fresh",
        distanceKm: 0.55,
        activeOrders: 0,
        remainingCapacity: 2,
        lastSeen: now,
      };

      const metrics = await computeLocalSurgeMetrics(order, [busyNearRider, idleFreshRider], {
        surgeRadiusKm: 5,
        surgeHighRatio: 1.5,
      });
      expect(metrics.localDemand).toBe(4);
      expect(metrics.localSupply).toBe(2);
      expect(metrics.surgeRatio).toBe(2);
      expect(metrics.surgeLevel).toBe("HIGH");

      // Identical inputs yield identical deterministic ranking regardless of input ordering.
      const rank1 = rankSurgeAwareRiders([busyNearRider, idleFreshRider], metrics, {
        now,
        offlineThresholdSeconds: 60,
        enabled: true,
      });
      const rank2 = rankSurgeAwareRiders([idleFreshRider, busyNearRider], metrics, {
        now,
        offlineThresholdSeconds: 60,
        enabled: true,
      });

      expect(rank1[0].riderId).toBe("rider-idle-fresh");
      expect(rank1[0].surgeMetadata.selectionReason).toBe("SURGE_HIGH_BALANCED");
      expect(rank1.map((c) => c.riderId)).toEqual(rank2.map((c) => c.riderId));
      expect(rank1[0].candidateScore).toBe(rank2[0].candidateScore);
    });

    it("stores surgeMetadata on created offers without altering customer order pricing", async () => {
      const order = await Order.create(makeOrderDoc({ totalAmount: 420 }));
      await Order.create(makeOrderDoc({ totalAmount: 310 }));
      await Order.create(makeOrderDoc({ totalAmount: 199 }));

      const rider = await Rider.create({
        user: new mongoose.Types.ObjectId(),
        status: RiderStatus.AVAILABLE,
        capacity: 2,
        activeOrders: 0,
        currentLocation: { type: "Point", coordinates: [77.595, 12.9718] },
      });

      const redis = makeFakeRedis(
        [{ member: rider._id.toString(), distance: "0.1" }],
        makeRiderLastSeenMap([rider], now.toISOString())
      );
      const queue = makeFakeQueue();

      const res = await processDispatchJob(order._id.toString(), {
        redis,
        queue,
        now,
        enableBatching: false,
      });
      expect(res.status).toBe("OFFER_CREATED");
      expect(res.surgeMetadata).toBeDefined();
      expect(res.surgeMetadata.surgeLevel).toBe("HIGH");
      expect(res.surgeMetadata.localDemand).toBe(3);
      expect(res.surgeMetadata.localSupply).toBe(1);

      const savedOffer = await RiderOffer.findById(res.offerId);
      expect(savedOffer.surgeMetadata.surgeLevel).toBe("HIGH");

      const refreshedOrder = await Order.findById(order._id);
      expect(refreshedOrder.totalAmount).toBe(420);
    });

    it("returns NO_RIDER_AVAILABLE cleanly when no eligible riders exist", async () => {
      const order = await Order.create(makeOrderDoc());
      const redis = makeFakeRedis([], new Map());
      const queue = makeFakeQueue();

      const res = await processDispatchJob(order._id.toString(), { redis, queue, now });
      expect(res.status).toBe("NO_RIDER_AVAILABLE");
    });

    it("breaks ties deterministically by riderId when score, distance, and activeOrders match", () => {
      const surgeMetrics = { localDemand: 2, localSupply: 2, surgeRatio: 1.0, surgeLevel: "ELEVATED" };
      const cB = { riderId: "rider-b", distanceKm: 0.5, activeOrders: 0, remainingCapacity: 2, lastSeen: now };
      const cA = { riderId: "rider-a", distanceKm: 0.5, activeOrders: 0, remainingCapacity: 2, lastSeen: now };

      const ranked = rankSurgeAwareRiders([cB, cA], surgeMetrics, { now, enabled: true });
      expect(ranked.map((r) => r.riderId)).toEqual(["rider-a", "rider-b"]);
    });
  });
});
