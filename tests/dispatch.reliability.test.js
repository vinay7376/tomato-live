import mongoose from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DispatchOutbox, OutboxStatus } from "../src/models/DispatchOutbox.model.js";
import { DispatchStatus, Order, OrderStatus, PaymentStatus } from "../src/models/Order.model.js";
import { Rider, RiderStatus } from "../src/models/Rider.model.js";
import { OfferStatus, RiderOffer } from "../src/models/RiderOffer.model.js";
import {
  processDispatchJob,
  publishPendingDispatchEvents,
  reconcileMissingDispatchOutbox,
  reconcileRiderCapacity,
} from "../src/services/dispatch.service.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_dispatch_reliability_test";

function makeOrder(overrides = {}) {
  return {
    orderNumber: `TOMO-REL-${new mongoose.Types.ObjectId()}`,
    customer: new mongoose.Types.ObjectId(),
    restaurant: new mongoose.Types.ObjectId(),
    items: [{ name: "Thali", quantity: 1, price: 200 }],
    totalAmount: 200,
    status: OrderStatus.READY,
    paymentStatus: PaymentStatus.PAID,
    pickupLocation: { type: "Point", coordinates: [77.5946, 12.9716] },
    ...overrides,
  };
}

describe("Phase 5 Reliability Audit: simulated crash & reconciliation tests (real MongoDB)", () => {
  const now = new Date("2026-12-24T17:00:00.000Z");
  const oldTime = new Date(now.getTime() - 30_000);

  beforeAll(async () => {
    await mongoose.connect(TEST_MONGODB_URI);
    await Promise.all([Order.init(), Rider.init(), RiderOffer.init(), DispatchOutbox.init()]);
  });

  beforeEach(async () => {
    await Promise.all([
      Order.deleteMany({}),
      Rider.deleteMany({}),
      RiderOffer.deleteMany({}),
      DispatchOutbox.deleteMany({}),
    ]);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  describe("Outbox crash consistency", () => {
    it("recovers a READY order whose outbox record was lost in a crash, ignoring recent in-flight orders", async () => {
      // Orphaned READY order older than graceMs with NO DispatchOutbox document.
      const orphaned = await Order.create(
        makeOrder({ dispatchStatus: DispatchStatus.PENDING })
      );
      await Order.collection.updateOne(
        { _id: orphaned._id },
        { $set: { updatedAt: oldTime } }
      );

      // Fresh in-flight READY order (must NOT be touched yet).
      const inFlight = await Order.create(
        makeOrder({ dispatchStatus: DispatchStatus.PENDING })
      );
      await Order.collection.updateOne(
        { _id: inFlight._id },
        { $set: { updatedAt: new Date(now.getTime() - 1000) } }
      );

      // Order already DISPATCHING (must NOT be touched).
      const dispatching = await Order.create(
        makeOrder({ dispatchStatus: DispatchStatus.DISPATCHING })
      );
      await Order.collection.updateOne(
        { _id: dispatching._id },
        { $set: { updatedAt: oldTime } }
      );

      const queue = { add: vi.fn().mockResolvedValue({ id: `dispatch-${orphaned._id}` }) };
      const result = await reconcileMissingDispatchOutbox({ graceMs: 5000, now, queue });

      expect(result).toEqual({ scanned: 1, recovered: 1, failed: 0 });
      expect(queue.add).toHaveBeenCalledTimes(1);
      const outbox = await DispatchOutbox.findOne({ order: orphaned._id });
      expect(outbox).not.toBeNull();
      expect(outbox.status).toBe(OutboxStatus.PUBLISHED);
      expect(await DispatchOutbox.findOne({ order: inFlight._id })).toBeNull();
    });

    it("handles crash after queue.add succeeded but before outbox was marked PUBLISHED", async () => {
      const order = await Order.create(makeOrder({ dispatchStatus: DispatchStatus.PENDING }));
      await DispatchOutbox.create({
        order: order._id,
        status: OutboxStatus.PENDING,
        attempts: 1,
      });

      const queue = { add: vi.fn().mockResolvedValue({ id: `dispatch-${order._id}` }) };
      const res = await publishPendingDispatchEvents({ queue });
      expect(res).toEqual({ attempted: 1, published: 1, failed: 0 });
      expect(queue.add).toHaveBeenCalledWith(
        "dispatch-order",
        { orderId: order._id.toString() },
        expect.objectContaining({ jobId: `dispatch-${order._id}` })
      );

      // Subsequent publication skips PUBLISHED outbox.
      const res2 = await publishPendingDispatchEvents({ queue });
      expect(res2).toEqual({ attempted: 0, published: 0, failed: 0 });
    });
  });

  describe("Rider capacity crash consistency", () => {
    it("reclaims leaked activeOrders when process crashes after capacity reserve (no order assigned)", async () => {
      const rider = await Rider.create({
        user: new mongoose.Types.ObjectId(),
        status: RiderStatus.BUSY,
        capacity: 2,
        activeOrders: 1, // Leaked! Zero actual assigned orders in DB.
      });
      await Rider.collection.updateOne(
        { _id: rider._id },
        { $set: { updatedAt: oldTime } }
      );

      const res = await reconcileRiderCapacity({ graceMs: 10_000, now });
      expect(res).toEqual({ ridersReconciled: 1, offersRecovered: 0 });

      const healed = await Rider.findById(rider._id);
      expect(healed.activeOrders).toBe(0);
      expect(healed.status).toBe(RiderStatus.AVAILABLE);
    });

    it("expires orphaned ACCEPTED offer and reclaims capacity when crash occurs before Order update", async () => {
      const rider = await Rider.create({
        user: new mongoose.Types.ObjectId(),
        status: RiderStatus.BUSY,
        capacity: 2,
        activeOrders: 1,
      });
      const order = await Order.create(makeOrder({ rider: null }));
      const offer = await RiderOffer.create({
        order: order._id,
        rider: rider._id,
        status: OfferStatus.ACCEPTED,
        expiresAt: new Date(now.getTime() + 30_000),
      });

      await Rider.collection.updateOne({ _id: rider._id }, { $set: { updatedAt: oldTime } });
      await RiderOffer.collection.updateOne({ _id: offer._id }, { $set: { updatedAt: oldTime } });

      const res = await reconcileRiderCapacity({ graceMs: 10_000, now });
      expect(res).toEqual({ ridersReconciled: 1, offersRecovered: 1 });

      expect((await RiderOffer.findById(offer._id)).status).toBe(OfferStatus.EXPIRED);
      expect((await Rider.findById(rider._id)).activeOrders).toBe(0);
    });

    it("NEVER decrements activeOrders below the rider's actual assigned active order count", async () => {
      const rider = await Rider.create({
        user: new mongoose.Types.ObjectId(),
        status: RiderStatus.BUSY,
        capacity: 2,
        activeOrders: 2, // 1 real order + 1 leaked slot
      });
      await Order.create(makeOrder({ rider: rider._id, status: OrderStatus.PICKED_UP }));
      await Rider.collection.updateOne({ _id: rider._id }, { $set: { updatedAt: oldTime } });

      const res = await reconcileRiderCapacity({ graceMs: 10_000, now });
      expect(res.ridersReconciled).toBe(1);

      const updated = await Rider.findById(rider._id);
      expect(updated.activeOrders).toBe(1); // Matches the 1 real PICKED_UP order!
      expect(updated.status).toBe(RiderStatus.BUSY);
    });

    it("ignores riders updated within graceMs so in-flight accepts are never disrupted", async () => {
      const rider = await Rider.create({
        user: new mongoose.Types.ObjectId(),
        status: RiderStatus.BUSY,
        capacity: 2,
        activeOrders: 1,
      });
      await Rider.collection.updateOne(
        { _id: rider._id },
        { $set: { updatedAt: new Date(now.getTime() - 1000) } }
      );

      const res = await reconcileRiderCapacity({ graceMs: 10_000, now });
      expect(res).toEqual({ ridersReconciled: 0, offersRecovered: 0 });
      expect((await Rider.findById(rider._id)).activeOrders).toBe(1);
    });
  });

  describe("Expired offer recovery after worker restart", () => {
    it("expires a past-due PENDING offer encountered during processDispatchJob and offers next rider", async () => {
      const order = await Order.create(makeOrder());
      const r1 = await Rider.create({ user: new mongoose.Types.ObjectId(), status: RiderStatus.AVAILABLE });
      const r2 = await Rider.create({ user: new mongoose.Types.ObjectId(), status: RiderStatus.AVAILABLE });

      const staleOffer = await RiderOffer.create({
        order: order._id,
        rider: r1._id,
        status: OfferStatus.PENDING,
        attemptNumber: 1,
        expiresAt: new Date(now.getTime() - 5000),
      });

      const lastSeen = new Map([
        [`rider:lastSeen:${r1._id}`, now.toISOString()],
        [`rider:lastSeen:${r2._id}`, now.toISOString()],
      ]);
      const redis = {
        isOpen: true,
        geoSearchWith: vi.fn().mockResolvedValue([
          { member: r1._id.toString(), distance: "0.3" },
          { member: r2._id.toString(), distance: "1.0" },
        ]),
        get: vi.fn((k) => Promise.resolve(lastSeen.get(k) ?? null)),
      };
      const queue = { add: vi.fn().mockResolvedValue({ id: "exp-2" }) };

      const result = await processDispatchJob(order._id.toString(), { redis, queue, now });
      expect(result.status).toBe("OFFER_CREATED");
      expect(result.riderId).toBe(r2._id.toString());
      expect(result.attemptNumber).toBe(2);
      expect((await RiderOffer.findById(staleOffer._id)).status).toBe(OfferStatus.EXPIRED);
    });
  });
});
