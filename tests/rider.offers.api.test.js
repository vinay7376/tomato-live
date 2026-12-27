import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/app.js";
import { DispatchOutbox } from "../src/models/DispatchOutbox.model.js";
import { DispatchStatus, Order, OrderStatus, PaymentStatus } from "../src/models/Order.model.js";
import { Rider, RiderStatus } from "../src/models/Rider.model.js";
import { OfferStatus, RiderOffer } from "../src/models/RiderOffer.model.js";
import { User, UserRole } from "../src/models/User.model.js";
import { setDispatchQueue } from "../src/queues/dispatch.queue.js";
import { generateToken } from "../src/utils/jwt.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_rider_offers_api_test";
const TEST_JWT_SECRET = "test-jwt-secret-rider-offers-api";

async function createUser(role, label) {
  const user = await User.create({
    name: `${label} User`,
    email: `${label.toLowerCase()}@example.com`,
    password: "hashed-password",
    role,
  });
  return { user, token: generateToken(user) };
}

describe("Phase 5 Step 7: Rider Offer APIs & Order READY dispatch trigger", () => {
  const originalSecret = process.env.JWT_SECRET;
  let customer;
  let restaurant;
  let riderUserA;
  let riderUserB;
  let riderA;
  let riderB;
  let mockQueue;

  beforeAll(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    await mongoose.connect(TEST_MONGODB_URI);
    await Promise.all([User.init(), Order.init(), Rider.init(), RiderOffer.init(), DispatchOutbox.init()]);
  });

  beforeEach(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    await Promise.all([
      User.deleteMany({}),
      Order.deleteMany({}),
      Rider.deleteMany({}),
      RiderOffer.deleteMany({}),
      DispatchOutbox.deleteMany({}),
    ]);

    mockQueue = { add: vi.fn().mockResolvedValue({ id: "job-1" }) };
    setDispatchQueue(mockQueue);

    customer = await createUser(UserRole.CUSTOMER, "cust");
    restaurant = await createUser(UserRole.RESTAURANT, "rest");
    riderUserA = await createUser(UserRole.RIDER, "riderA");
    riderUserB = await createUser(UserRole.RIDER, "riderB");

    riderA = await Rider.create({ user: riderUserA.user._id, status: RiderStatus.AVAILABLE, capacity: 2 });
    riderB = await Rider.create({ user: riderUserB.user._id, status: RiderStatus.AVAILABLE, capacity: 2 });
  });

  afterAll(async () => {
    setDispatchQueue(null);
    process.env.JWT_SECRET = originalSecret;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("enqueues dispatch job on ACCEPTED -> READY transition (and not on ACCEPTED)", async () => {
    const order = await Order.create({
      orderNumber: `TOMO-TRIG-${new mongoose.Types.ObjectId()}`,
      customer: customer.user._id,
      restaurant: restaurant.user._id,
      items: [{ name: "Dosa", quantity: 1, price: 120 }],
      totalAmount: 120,
      status: OrderStatus.PLACED,
      paymentStatus: PaymentStatus.PAID,
      pickupLocation: { type: "Point", coordinates: [77.5946, 12.9716] },
    });

    const acceptRes = await request(app)
      .post(`/api/orders/${order._id}/status`)
      .set("Authorization", `Bearer ${restaurant.token}`)
      .send({ status: OrderStatus.ACCEPTED });
    expect(acceptRes.status).toBe(200);
    expect(mockQueue.add).not.toHaveBeenCalled();

    const readyRes = await request(app)
      .post(`/api/orders/${order._id}/status`)
      .set("Authorization", `Bearer ${restaurant.token}`)
      .send({ status: OrderStatus.READY });
    expect(readyRes.status).toBe(200);
    expect(readyRes.body.order.dispatchStatus).toBe(DispatchStatus.PENDING);
    expect(mockQueue.add).toHaveBeenCalledTimes(1);
    expect(await DispatchOutbox.countDocuments({ order: order._id })).toBe(1);

    // Duplicate READY request returns 409 and does NOT enqueue a second job.
    const dupReady = await request(app)
      .post(`/api/orders/${order._id}/status`)
      .set("Authorization", `Bearer ${restaurant.token}`)
      .send({ status: OrderStatus.READY });
    expect(dupReady.status).toBe(409);
    expect(mockQueue.add).toHaveBeenCalledTimes(1);
  });

  it("GET /api/riders/:id/offers enforces auth, role, ownership, filtering, and pagination", async () => {
    const order1 = await Order.create({
      orderNumber: `TOMO-OFF1-${new mongoose.Types.ObjectId()}`,
      customer: customer.user._id,
      restaurant: restaurant.user._id,
      items: [{ name: "Idli", quantity: 2, price: 60 }],
      totalAmount: 120,
      status: OrderStatus.READY,
    });
    const order2 = await Order.create({
      orderNumber: `TOMO-OFF2-${new mongoose.Types.ObjectId()}`,
      customer: customer.user._id,
      restaurant: restaurant.user._id,
      items: [{ name: "Vada", quantity: 2, price: 50 }],
      totalAmount: 100,
      status: OrderStatus.READY,
    });
    await RiderOffer.create({
      order: order1._id,
      rider: riderA._id,
      status: OfferStatus.PENDING,
      expiresAt: new Date(Date.now() + 30_000),
    });
    await RiderOffer.create({
      order: order2._id,
      rider: riderA._id,
      status: OfferStatus.EXPIRED,
      expiresAt: new Date(Date.now() - 10_000),
    });

    // Missing / invalid JWT -> 401
    expect((await request(app).get(`/api/riders/${riderA._id}/offers`)).status).toBe(401);
    expect(
      (await request(app).get(`/api/riders/${riderA._id}/offers`).set("Authorization", "Bearer bad")).status
    ).toBe(401);

    // Non-rider -> 403
    expect(
      (await request(app).get(`/api/riders/${riderA._id}/offers`).set("Authorization", `Bearer ${customer.token}`))
        .status
    ).toBe(403);

    // Another rider -> 403
    expect(
      (await request(app).get(`/api/riders/${riderA._id}/offers`).set("Authorization", `Bearer ${riderUserB.token}`))
        .status
    ).toBe(403);

    // Paginated valid response
    const listRes = await request(app)
      .get(`/api/riders/${riderA._id}/offers?page=1&limit=1`)
      .set("Authorization", `Bearer ${riderUserA.token}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.offers).toHaveLength(1);
    expect(listRes.body.pagination).toEqual({ page: 1, limit: 1, total: 2, totalPages: 2 });

    // Status filter + evaluator contract aliases (`offer_id`, `order_id`, `order.total`)
    const pendingRes = await request(app)
      .get(`/api/riders/${riderA._id}/offers?status=PENDING`)
      .set("Authorization", `Bearer ${riderUserA.token}`);
    expect(pendingRes.status).toBe(200);
    expect(pendingRes.body.offers).toHaveLength(1);
    expect(pendingRes.body.offers[0].status).toBe(OfferStatus.PENDING);
    expect(pendingRes.body.offers[0].offer_id).toBe(pendingRes.body.offers[0].id);
    expect(pendingRes.body.offers[0].order_id).toBe(order1._id.toString());
    expect(pendingRes.body.offers[0].order.total).toBe(order1.totalAmount);

    // Rider with no offers returns empty array
    const emptyRes = await request(app)
      .get(`/api/riders/${riderB._id}/offers`)
      .set("Authorization", `Bearer ${riderUserB.token}`);
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.body.offers).toEqual([]);
  });

  it("POST /api/riders/:id/offers/:offerId/accept accepts valid offer and enforces ownership", async () => {
    const order = await Order.create({
      orderNumber: `TOMO-ACC-${new mongoose.Types.ObjectId()}`,
      customer: customer.user._id,
      restaurant: restaurant.user._id,
      items: [{ name: "Poha", quantity: 1, price: 80 }],
      totalAmount: 80,
      status: OrderStatus.READY,
    });
    const offer = await RiderOffer.create({
      order: order._id,
      rider: riderA._id,
      status: OfferStatus.PENDING,
      expiresAt: new Date(Date.now() + 30_000),
    });

    // Wrong rider cannot accept
    const forbidden = await request(app)
      .post(`/api/riders/${riderB._id}/offers/${offer._id}/accept`)
      .set("Authorization", `Bearer ${riderUserB.token}`);
    expect(forbidden.status).toBe(403);

    // Valid accept
    const ok = await request(app)
      .post(`/api/riders/${riderA._id}/offers/${offer._id}/accept`)
      .set("Authorization", `Bearer ${riderUserA.token}`);
    expect(ok.status).toBe(200);
    expect(ok.body.offer.status).toBe(OfferStatus.ACCEPTED);
    expect(ok.body.order.riderId).toBe(riderA._id.toString());
    expect(ok.body.order.dispatchStatus).toBe(DispatchStatus.ASSIGNED);
    expect(ok.body.rider.activeOrders).toBe(1);
  });
});
