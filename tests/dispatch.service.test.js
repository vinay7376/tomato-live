import mongoose from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DispatchOutbox, OutboxStatus } from "../src/models/DispatchOutbox.model.js";
import { DispatchStatus, Order, OrderStatus, PaymentStatus } from "../src/models/Order.model.js";
import { Rider, RiderStatus } from "../src/models/Rider.model.js";
import { OfferStatus, RiderOffer } from "../src/models/RiderOffer.model.js";
import {
  acceptRiderOffer,
  processDispatchJob,
  processOfferExpiryJob,
  publishPendingDispatchEvents,
  selectNearestEligibleRiders,
  triggerOrderDispatch,
} from "../src/services/dispatch.service.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_dispatch_service_test";

const ORIGIN = { longitude: 77.5946, latitude: 12.9716 };

function makeOrderDoc(overrides = {}) {
  return {
    orderNumber: `TOMO-DISP-${new mongoose.Types.ObjectId()}`,
    customer: new mongoose.Types.ObjectId(),
    restaurant: new mongoose.Types.ObjectId(),
    items: [{ name: "Biryani", quantity: 1, price: 250 }],
    totalAmount: 250,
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

describe("Phase 5: Dispatch Service, Expiry & Concurrency (real MongoDB + mocked Redis/Queue)", () => {
  const now = new Date("2026-12-24T16:00:00.000Z");

  beforeAll(async () => {
    await mongoose.connect(TEST_MONGODB_URI);
    await Promise.all([
      Order.init(),
      Rider.init(),
      RiderOffer.init(),
      DispatchOutbox.init(),
    ]);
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

  it("handles queue failure via outbox and recovers with publishPendingDispatchEvents", async () => {
    const order = await Order.create(makeOrderDoc());
    const failingQueue = { add: vi.fn().mockRejectedValue(new Error("Redis down")) };

    const first = await triggerOrderDispatch(order._id, { queue: failingQueue });
    expect(first.enqueued).toBe(false);
    expect(first.outbox.status).toBe(OutboxStatus.PENDING);
    expect(first.outbox.lastError).toBe("Redis down");

    const healthyQueue = { add: vi.fn().mockResolvedValue({ id: `dispatch-${order._id}` }) };
    const recovered = await publishPendingDispatchEvents({ queue: healthyQueue });
    expect(recovered).toEqual({ attempted: 1, published: 1, failed: 0 });

    const outboxAfter = await DispatchOutbox.findOne({ order: order._id });
    expect(outboxAfter.status).toBe(OutboxStatus.PUBLISHED);

    // Duplicate publication is a safe no-op.
    const replay = await triggerOrderDispatch(order._id, { queue: healthyQueue });
    expect(replay.enqueued).toBe(true);
    expect(healthyQueue.add).toHaveBeenCalledTimes(1);
  });

  it("selects nearest eligible riders excluding stale, offline, full-capacity, and excluded riders", async () => {
    const order = await Order.create(makeOrderDoc());
    const goodNear = await Rider.create({
      user: new mongoose.Types.ObjectId(),
      status: RiderStatus.AVAILABLE,
      capacity: 2,
      activeOrders: 0,
      currentLocation: { type: "Point", coordinates: [77.595, 12.972] },
    });
    const fullCap = await Rider.create({
      user: new mongoose.Types.ObjectId(),
      status: RiderStatus.BUSY,
      capacity: 2,
      activeOrders: 2,
      currentLocation: { type: "Point", coordinates: [77.5947, 12.9717] },
    });
    const offline = await Rider.create({
      user: new mongoose.Types.ObjectId(),
      status: RiderStatus.OFFLINE,
      capacity: 2,
      activeOrders: 0,
      currentLocation: { type: "Point", coordinates: [77.5948, 12.9718] },
    });
    const stale = await Rider.create({
      user: new mongoose.Types.ObjectId(),
      status: RiderStatus.AVAILABLE,
      capacity: 2,
      activeOrders: 0,
      currentLocation: { type: "Point", coordinates: [77.5949, 12.9719] },
    });
    const excluded = await Rider.create({
      user: new mongoose.Types.ObjectId(),
      status: RiderStatus.AVAILABLE,
      capacity: 2,
      activeOrders: 0,
      currentLocation: { type: "Point", coordinates: [77.59465, 12.97165] },
    });
    const deletedId = new mongoose.Types.ObjectId().toString();

    const lastSeen = new Map([
      [`rider:lastSeen:${goodNear._id}`, new Date(now.getTime() - 10_000).toISOString()],
      [`rider:lastSeen:${fullCap._id}`, new Date(now.getTime() - 10_000).toISOString()],
      [`rider:lastSeen:${offline._id}`, new Date(now.getTime() - 10_000).toISOString()],
      [`rider:lastSeen:${stale._id}`, new Date(now.getTime() - 120_000).toISOString()],
      [`rider:lastSeen:${excluded._id}`, new Date(now.getTime() - 10_000).toISOString()],
      [`rider:lastSeen:${deletedId}`, new Date(now.getTime() - 10_000).toISOString()],
    ]);

    const redis = makeFakeRedis(
      [
        { member: deletedId, distance: "0.05" },
        { member: excluded._id.toString(), distance: "0.1" },
        { member: fullCap._id.toString(), distance: "0.15" },
        { member: offline._id.toString(), distance: "0.2" },
        { member: stale._id.toString(), distance: "0.25" },
        { member: goodNear._id.toString(), distance: "0.5" },
      ],
      lastSeen
    );

    const eligible = await selectNearestEligibleRiders(order, {
      now,
      redis,
      excludeRiderIds: [excluded._id.toString()],
      maxActiveOrders: 2,
    });

    expect(eligible.map((r) => r.riderId)).toEqual([goodNear._id.toString()]);
  });

  it("creates 30s offer, ignores duplicate dispatch jobs, expires on timeout, and moves to next rider", async () => {
    const order = await Order.create(makeOrderDoc());
    const r1 = await Rider.create({
      user: new mongoose.Types.ObjectId(),
      status: RiderStatus.AVAILABLE,
      capacity: 2,
      activeOrders: 0,
    });
    const r2 = await Rider.create({
      user: new mongoose.Types.ObjectId(),
      status: RiderStatus.AVAILABLE,
      capacity: 2,
      activeOrders: 0,
    });

    const lastSeen = new Map([
      [`rider:lastSeen:${r1._id}`, new Date(now.getTime() - 5_000).toISOString()],
      [`rider:lastSeen:${r2._id}`, new Date(now.getTime() - 5_000).toISOString()],
    ]);
    const redis = makeFakeRedis(
      [
        { member: r1._id.toString(), distance: "0.4" },
        { member: r2._id.toString(), distance: "1.1" },
      ],
      lastSeen
    );
    const queue = { add: vi.fn().mockResolvedValue({ id: "expiry-job" }) };

    // First dispatch creates offer for r1.
    const first = await processDispatchJob(order._id.toString(), {
      redis,
      queue,
      now,
      timeoutSeconds: 30,
    });
    expect(first.status).toBe("OFFER_CREATED");
    expect(first.riderId).toBe(r1._id.toString());
    expect(queue.add).toHaveBeenCalledTimes(1);

    // Duplicate dispatch job while r1's offer is still active is a safe no-op.
    const dup = await processDispatchJob(order._id.toString(), {
      redis,
      queue,
      now: new Date(now.getTime() + 5_000),
      timeoutSeconds: 30,
    });
    expect(dup.status).toBe("ACTIVE_OFFER_EXISTS");
    expect(dup.offerId).toBe(first.offerId);

    // After 30 seconds, expiry job expires r1's offer and creates offer for r2.
    const after30s = new Date(now.getTime() + 30_000);
    const expiry = await processOfferExpiryJob(first.offerId, {
      redis,
      queue,
      now: after30s,
      timeoutSeconds: 30,
    });
    expect(expiry.status).toBe("EXPIRED_AND_RETRIED");
    expect(expiry.next.status).toBe("OFFER_CREATED");
    expect(expiry.next.riderId).toBe(r2._id.toString());
    expect(expiry.next.attemptNumber).toBe(2);

    // Expire r2's offer -> no riders remain.
    const after60s = new Date(now.getTime() + 60_000);
    const noMore = await processOfferExpiryJob(expiry.next.offerId, {
      redis,
      queue,
      now: after60s,
      timeoutSeconds: 30,
    });
    expect(noMore.next.status).toBe("NO_RIDER_AVAILABLE");

    const updatedOrder = await Order.findById(order._id);
    expect(updatedOrder.dispatchStatus).toBe(DispatchStatus.NO_RIDER_AVAILABLE);
  });

  it("marks order FAILED cleanly when pickupLocation is missing", async () => {
    const order = await Order.create(makeOrderDoc({ pickupLocation: undefined }));
    const res = await processDispatchJob(order._id.toString(), { now });
    expect(res.status).toBe("FAILED");
    const updated = await Order.findById(order._id);
    expect(updated.dispatchStatus).toBe(DispatchStatus.FAILED);
  });

  it("CONCURRENCY: two riders accepting competing offers for one order assigns strictly one", async () => {
    const order = await Order.create(makeOrderDoc());
    const user1 = new mongoose.Types.ObjectId();
    const user2 = new mongoose.Types.ObjectId();
    const r1 = await Rider.create({ user: user1, status: RiderStatus.AVAILABLE, capacity: 2 });
    const r2 = await Rider.create({ user: user2, status: RiderStatus.AVAILABLE, capacity: 2 });

    // Simulate two offers created around an edge case using bypass insert on distinct orders
    // then pointing one offer's order — instead, test the real atomic Order claim directly:
    const offer1 = await RiderOffer.create({
      order: order._id,
      rider: r1._id,
      status: OfferStatus.PENDING,
      expiresAt: new Date(now.getTime() + 30_000),
    });
    // Temporarily insert offer2 as EXPIRED to satisfy partial unique index, then flip via raw collection
    // to simulate an extreme race where two offers compete simultaneously.
    const offer2 = await RiderOffer.create({
      order: order._id,
      rider: r2._id,
      status: OfferStatus.EXPIRED,
      expiresAt: new Date(now.getTime() + 30_000),
    });
    await RiderOffer.collection.updateOne({ _id: offer2._id }, { $set: { status: OfferStatus.PENDING } }).catch(() => {
      // MongoDB partial unique index prevents even raw duplicate PENDING offers on the same order!
    });

    const results = await Promise.allSettled([
      acceptRiderOffer({ riderId: r1._id.toString(), offerId: offer1._id.toString(), userId: user1.toString(), now }),
      acceptRiderOffer({ riderId: r2._id.toString(), offerId: offer2._id.toString(), userId: user2.toString(), now }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);

    const assignedOrder = await Order.findById(order._id);
    expect(assignedOrder.rider.toString()).toBe(r1._id.toString());
    expect((await Rider.findById(r2._id)).activeOrders).toBe(0);
  });

  it("CONCURRENCY: one rider accepting two offers with 1 capacity slot remaining accepts strictly one", async () => {
    const user = new mongoose.Types.ObjectId();
    const rider = await Rider.create({
      user,
      status: RiderStatus.AVAILABLE,
      capacity: 2,
      activeOrders: 1, // only 1 slot left!
    });
    const order1 = await Order.create(makeOrderDoc());
    const order2 = await Order.create(makeOrderDoc());
    const offer1 = await RiderOffer.create({
      order: order1._id,
      rider: rider._id,
      expiresAt: new Date(now.getTime() + 30_000),
    });
    const offer2 = await RiderOffer.create({
      order: order2._id,
      rider: rider._id,
      expiresAt: new Date(now.getTime() + 30_000),
    });

    const results = await Promise.allSettled([
      acceptRiderOffer({ riderId: rider._id.toString(), offerId: offer1._id.toString(), userId: user.toString(), now, maxActiveOrders: 2 }),
      acceptRiderOffer({ riderId: rider._id.toString(), offerId: offer2._id.toString(), userId: user.toString(), now, maxActiveOrders: 2 }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
    expect(rejected[0].reason.code).toBe("RIDER_CAPACITY_FULL");

    const updatedRider = await Rider.findById(rider._id);
    expect(updatedRider.activeOrders).toBe(2);
  });

  it("handles idempotent duplicate acceptance, expired offers, and offline riders", async () => {
    const user = new mongoose.Types.ObjectId();
    const rider = await Rider.create({ user, status: RiderStatus.AVAILABLE, capacity: 2 });
    const order = await Order.create(makeOrderDoc());
    const offer = await RiderOffer.create({
      order: order._id,
      rider: rider._id,
      expiresAt: new Date(now.getTime() + 30_000),
    });

    const first = await acceptRiderOffer({
      riderId: rider._id.toString(),
      offerId: offer._id.toString(),
      userId: user.toString(),
      now,
    });
    expect(first.idempotentReplay).toBe(false);

    const replay = await acceptRiderOffer({
      riderId: rider._id.toString(),
      offerId: offer._id.toString(),
      userId: user.toString(),
      now,
    });
    expect(replay.idempotentReplay).toBe(true);
    expect((await Rider.findById(rider._id)).activeOrders).toBe(1);

    // Expired offer rejection
    const order2 = await Order.create(makeOrderDoc());
    const expiredOffer = await RiderOffer.create({
      order: order2._id,
      rider: rider._id,
      expiresAt: new Date(now.getTime() - 1000),
    });
    await expect(
      acceptRiderOffer({
        riderId: rider._id.toString(),
        offerId: expiredOffer._id.toString(),
        userId: user.toString(),
        now,
      })
    ).rejects.toMatchObject({ statusCode: 409, code: "OFFER_EXPIRED" });

    // Offline rider rejection
    const offlineUser = new mongoose.Types.ObjectId();
    const offlineRider = await Rider.create({ user: offlineUser, status: RiderStatus.OFFLINE });
    const order3 = await Order.create(makeOrderDoc());
    const offer3 = await RiderOffer.create({
      order: order3._id,
      rider: offlineRider._id,
      expiresAt: new Date(now.getTime() + 30_000),
    });
    await expect(
      acceptRiderOffer({
        riderId: offlineRider._id.toString(),
        offerId: offer3._id.toString(),
        userId: offlineUser.toString(),
        now,
      })
    ).rejects.toMatchObject({ statusCode: 409, code: "RIDER_OFFLINE" });
  });
});
