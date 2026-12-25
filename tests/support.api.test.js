import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import app from "../src/app.js";
import { DispatchStatus, Order, OrderStatus, PaymentStatus } from "../src/models/Order.model.js";
import { Rider, RiderStatus } from "../src/models/Rider.model.js";
import { OfferStatus, RiderOffer } from "../src/models/RiderOffer.model.js";
import { User, UserRole } from "../src/models/User.model.js";
import { classifyDelayReason } from "../src/services/support.service.js";
import { generateToken } from "../src/utils/jwt.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_support_api_test";
const TEST_JWT_SECRET = "test-jwt-secret-support-api";

async function createUser(role, label) {
  const user = await User.create({
    name: `${label} User`,
    email: `${label.toLowerCase()}@example.com`,
    password: "hashed-password",
    role,
  });
  return { user, token: generateToken(user) };
}

describe("Phase 7: POST /api/support/ask (Database-Backed Tools & Security)", () => {
  const originalSecret = process.env.JWT_SECRET;
  let custA;
  let custB;
  let rest;
  let riderUser;
  let admin;

  beforeAll(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    await mongoose.connect(TEST_MONGODB_URI);
    await Promise.all([User.init(), Order.init(), Rider.init(), RiderOffer.init()]);
  });

  beforeEach(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    await Promise.all([
      User.deleteMany({}),
      Order.deleteMany({}),
      Rider.deleteMany({}),
      RiderOffer.deleteMany({}),
    ]);

    custA = await createUser(UserRole.CUSTOMER, "custA");
    custB = await createUser(UserRole.CUSTOMER, "custB");
    rest = await createUser(UserRole.RESTAURANT, "rest");
    riderUser = await createUser(UserRole.RIDER, "rider");
    admin = await createUser(UserRole.ADMIN, "admin");
  });

  afterAll(async () => {
    process.env.JWT_SECRET = originalSecret;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  async function makeOrder(overrides = {}) {
    return Order.create({
      orderNumber: `TOMO-SUP-${new mongoose.Types.ObjectId()}`,
      customer: custA.user._id,
      restaurant: rest.user._id,
      items: [{ name: "Masala Dosa", quantity: 1, price: 120 }],
      totalAmount: 120,
      status: OrderStatus.PLACED,
      paymentStatus: PaymentStatus.PENDING,
      ...overrides,
    });
  }

  it("answers 'Where is my order?' with real rider location and approximate ETA", async () => {
    const rider = await Rider.create({
      user: riderUser.user._id,
      status: RiderStatus.BUSY,
      currentLocation: { type: "Point", coordinates: [77.595, 12.972] },
      lastLocationUpdate: new Date(),
    });
    const order = await makeOrder({
      rider: rider._id,
      status: OrderStatus.PICKED_UP,
      paymentStatus: PaymentStatus.PAID,
      pickupLocation: { type: "Point", coordinates: [77.61, 12.985] },
    });

    const res = await request(app)
      .post("/api/support/ask")
      .set("Authorization", `Bearer ${custA.token}`)
      .send({ orderId: order._id.toString(), question: "Where is my order?" });

    expect(res.status).toBe(200);
    expect(res.body.supported).toBe(true);
    expect(res.body.intent).toBe("ORDER_LOCATION");
    expect(res.body.status).toBe(OrderStatus.PICKED_UP);
    expect(res.body.location.coordinates).toEqual([77.595, 12.972]);
    expect(res.body.eta.basis).toBe("straight-line-approximate");
    expect(res.body.toolsUsed).toEqual([
      "toolGetOrderStatus",
      "toolGetRiderLocationAndEta",
      "toolGetDispatchEvidence",
      "classifyDelayReason",
    ]);
  });

  it("returns null location and null ETA when coordinates are missing (never fabricates)", async () => {
    const order = await makeOrder({
      status: OrderStatus.PLACED,
      paymentStatus: PaymentStatus.PAID,
    });

    const res = await request(app)
      .post("/api/support/ask")
      .set("Authorization", `Bearer ${custA.token}`)
      .send({ orderId: order._id.toString(), question: "Where is my order?" });

    expect(res.status).toBe(200);
    expect(res.body.location).toBeNull();
    expect(res.body.eta).toBeNull();
    expect(res.body.answer).toMatch(/unavailable/i);
  });

  it("enforces JWT, role, ownership (IDOR), and ignores spoofed customerId", async () => {
    const order = await makeOrder();

    // Missing / invalid JWT -> 401
    expect((await request(app).post("/api/support/ask").send({ orderId: order._id.toString(), question: "Where is my order?" })).status).toBe(401);
    expect(
      (
        await request(app)
          .post("/api/support/ask")
          .set("Authorization", "Bearer bad.jwt")
          .send({ orderId: order._id.toString(), question: "Where is my order?" })
      ).status
    ).toBe(401);

    // Other customer (even with spoofed customerId in body) -> 403
    const idor = await request(app)
      .post("/api/support/ask")
      .set("Authorization", `Bearer ${custB.token}`)
      .send({
        orderId: order._id.toString(),
        customerId: custA.user._id.toString(),
        question: "Where is my order?",
      });
    expect(idor.status).toBe(403);
    expect(idor.body.code).toBe("FORBIDDEN");

    // Non-customer / non-admin role -> 403
    const restDenied = await request(app)
      .post("/api/support/ask")
      .set("Authorization", `Bearer ${rest.token}`)
      .send({ orderId: order._id.toString(), question: "Where is my order?" });
    expect(restDenied.status).toBe(403);

    // Admin allowed -> 200
    const adminOk = await request(app)
      .post("/api/support/ask")
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ orderId: order._id.toString(), question: "Why is my order late?" });
    expect(adminOk.status).toBe(200);
    expect(adminOk.body.delayReason.code).toBe("PAYMENT_PENDING");
  });

  it("returns 400 for invalid ObjectId and 404 for nonexistent order", async () => {
    const badId = await request(app)
      .post("/api/support/ask")
      .set("Authorization", `Bearer ${custA.token}`)
      .send({ orderId: "not-an-id", question: "Where is my order?" });
    expect(badId.status).toBe(400);
    expect(badId.body.code).toBe("VALIDATION_ERROR");

    const missing = await request(app)
      .post("/api/support/ask")
      .set("Authorization", `Bearer ${custA.token}`)
      .send({ orderId: new mongoose.Types.ObjectId().toString(), question: "Where is my order?" });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("ORDER_NOT_FOUND");
  });

  it("returns clear unsupported response for out-of-scope questions", async () => {
    const order = await makeOrder();
    const res = await request(app)
      .post("/api/support/ask")
      .set("Authorization", `Bearer ${custA.token}`)
      .send({ orderId: order._id.toString(), question: "Can you write me a poem about pizza?" });

    expect(res.status).toBe(200);
    expect(res.body.supported).toBe(false);
    expect(res.body.intent).toBe("UNSUPPORTED");
    expect(res.body.eta).toBeNull();
    expect(res.body.location).toBeNull();
  });

  it("classifies all 14 operational delay reasons strictly from persisted evidence", async () => {
    const now = new Date("2026-12-25T12:00:00.000Z");
    const staleDate = new Date(now.getTime() - 120_000);
    const freshDate = new Date(now.getTime() - 10_000);

    const cases = [
      { name: "CANCELLED", order: { status: OrderStatus.CANCELLED, cancellationReason: "Out of stock" }, expected: "CANCELLED" },
      { name: "DELIVERED", order: { status: OrderStatus.DELIVERED, paymentStatus: PaymentStatus.PAID }, expected: "DELIVERED" },
      { name: "PAYMENT_FAILED", order: { status: OrderStatus.PLACED, paymentStatus: PaymentStatus.FAILED }, expected: "PAYMENT_FAILED" },
      { name: "PAYMENT_PENDING", order: { status: OrderStatus.PLACED, paymentStatus: PaymentStatus.PENDING }, expected: "PAYMENT_PENDING" },
      { name: "AWAITING_RESTAURANT_ACCEPTANCE", order: { status: OrderStatus.PLACED, paymentStatus: PaymentStatus.PAID }, expected: "AWAITING_RESTAURANT_ACCEPTANCE" },
      { name: "RESTAURANT_PREPARING", order: { status: OrderStatus.ACCEPTED, paymentStatus: PaymentStatus.PAID }, expected: "RESTAURANT_PREPARING" },
      { name: "DISPATCH_FAILED", order: { status: OrderStatus.READY, paymentStatus: PaymentStatus.PAID, dispatchStatus: DispatchStatus.FAILED }, expected: "DISPATCH_FAILED" },
      { name: "NO_RIDER_AVAILABLE", order: { status: OrderStatus.READY, paymentStatus: PaymentStatus.PAID, dispatchStatus: DispatchStatus.NO_RIDER_AVAILABLE }, expected: "NO_RIDER_AVAILABLE" },
      { name: "OFFER_EXPIRY_RETRIES", order: { status: OrderStatus.READY, paymentStatus: PaymentStatus.PAID, rider: null }, offers: [{ status: OfferStatus.EXPIRED }], expected: "OFFER_EXPIRY_RETRIES" },
      { name: "AWAITING_RIDER_ACCEPTANCE", order: { status: OrderStatus.READY, paymentStatus: PaymentStatus.PAID, rider: null }, offers: [{ status: OfferStatus.PENDING }], expected: "AWAITING_RIDER_ACCEPTANCE" },
      { name: "AWAITING_PICKUP", order: { status: OrderStatus.READY, paymentStatus: PaymentStatus.PAID, rider: "r1" }, snapshot: { rider: { location: { lastLocationUpdate: freshDate } } }, expected: "AWAITING_PICKUP" },
      { name: "RIDER_LOCATION_STALE (PICKED_UP)", order: { status: OrderStatus.PICKED_UP, paymentStatus: PaymentStatus.PAID, rider: "r1" }, snapshot: { rider: { location: { lastLocationUpdate: staleDate } } }, expected: "RIDER_LOCATION_STALE" },
      { name: "EN_ROUTE (no location does not claim late/stale)", order: { status: OrderStatus.PICKED_UP, paymentStatus: PaymentStatus.PAID, rider: "r1" }, snapshot: { rider: { location: null } }, expected: "EN_ROUTE" },
      { name: "INSUFFICIENT_EVIDENCE", order: { status: OrderStatus.READY, paymentStatus: PaymentStatus.PAID, rider: null }, offers: [], expected: "INSUFFICIENT_EVIDENCE" },
    ];

    for (const c of cases) {
      const result = classifyDelayReason({
        order: c.order,
        snapshot: c.snapshot ?? null,
        offers: c.offers ?? [],
        outbox: null,
        now,
        offlineThresholdSeconds: 60,
      });
      expect(result.code, c.name).toBe(c.expected);
    }
  });
});
