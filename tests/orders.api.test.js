import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import app from "../src/app.js";
import { Order, OrderStatus, PaymentStatus } from "../src/models/Order.model.js";
import { Rider } from "../src/models/Rider.model.js";
import { User, UserRole } from "../src/models/User.model.js";
import { generateToken } from "../src/utils/jwt.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_orders_api_test";
const TEST_JWT_SECRET = "test-jwt-secret-orders-api";

async function createUser(role, label) {
  const user = await User.create({
    name: `${label} User`,
    email: `${label.toLowerCase()}@example.com`,
    password: "hashed-password",
    role,
  });
  return { user, token: generateToken(user) };
}

describe("Phase 3 Steps 2-7: Orders API & State Machine", () => {
  const originalSecret = process.env.JWT_SECRET;
  let customerA;
  let customerB;
  let restaurantA;
  let restaurantB;
  let riderUserA;
  let riderUserB;
  let riderDocA;
  let admin;

  beforeAll(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    await mongoose.connect(TEST_MONGODB_URI);
    await Promise.all([User.init(), Order.init(), Rider.init()]);
  });

  beforeEach(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    await Promise.all([User.deleteMany({}), Order.deleteMany({}), Rider.deleteMany({})]);

    customerA = await createUser(UserRole.CUSTOMER, "customerA");
    customerB = await createUser(UserRole.CUSTOMER, "customerB");
    restaurantA = await createUser(UserRole.RESTAURANT, "restaurantA");
    restaurantB = await createUser(UserRole.RESTAURANT, "restaurantB");
    riderUserA = await createUser(UserRole.RIDER, "riderA");
    riderUserB = await createUser(UserRole.RIDER, "riderB");
    admin = await createUser(UserRole.ADMIN, "admin");

    riderDocA = await Rider.create({
      user: riderUserA.user._id,
      status: "available",
      capacity: 3,
      currentLocation: { type: "Point", coordinates: [77.5946, 12.9716] },
    });
  });

  afterAll(async () => {
    process.env.JWT_SECRET = originalSecret;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  describe("POST /api/orders (creation & pricing)", () => {
    it("creates an order for a customer and calculates totalAmount strictly server-side", async () => {
      const res = await request(app)
        .post("/api/orders")
        .set("Authorization", `Bearer ${customerA.token}`)
        .send({
          restaurantId: restaurantA.user._id.toString(),
          items: [
            { name: "Paneer Tikka", quantity: 2, price: 150.5 },
            { name: "Garlic Naan", quantity: 3, price: 45 },
          ],
          // Attempted spoofing — must be ignored by server!
          totalAmount: 1,
          status: "DELIVERED",
          paymentStatus: "PAID",
          customer: customerB.user._id.toString(),
        });

      expect(res.status).toBe(201);
      expect(res.body.order.status).toBe(OrderStatus.PLACED);
      expect(res.body.order.paymentStatus).toBe(PaymentStatus.PENDING);
      expect(res.body.order.totalAmount).toBe(436); // 2*150.5 + 3*45
      expect(res.body.order.total).toBe(436);
      expect(res.body.order.customer.toString()).toBe(customerA.user._id.toString());
      expect(res.body.order.restaurant.toString()).toBe(restaurantA.user._id.toString());

      // Verify GET /api/orders/:id also exposes `id`, `status`, `total` matching `totalAmount`
      const getRes = await request(app)
        .get(`/api/orders/${res.body.order.id}`)
        .set("Authorization", `Bearer ${customerA.token}`);
      expect(getRes.status).toBe(200);
      expect(getRes.body.order.id).toBe(res.body.order.id);
      expect(getRes.body.order.status).toBe(OrderStatus.PLACED);
      expect(getRes.body.order.total).toBe(436);
      expect(getRes.body.order.totalAmount).toBe(436);

      // Verify GET /api/orders/:id/track exposes `id`, `status`, `total`
      const trackRes = await request(app)
        .get(`/api/orders/${res.body.order.id}/track`)
        .set("Authorization", `Bearer ${customerA.token}`);
      expect(trackRes.status).toBe(200);
      expect(trackRes.body.id).toBe(res.body.order.id);
      expect(trackRes.body.status).toBe(OrderStatus.PLACED);
      expect(trackRes.body.total).toBe(436);
      expect(trackRes.body.totalAmount).toBe(436);
    });

    it("rejects non-customer roles with 403", async () => {
      const res = await request(app)
        .post("/api/orders")
        .set("Authorization", `Bearer ${restaurantA.token}`)
        .send({
          restaurantId: restaurantA.user._id.toString(),
          items: [{ name: "Biryani", quantity: 1, price: 250 }],
        });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe("FORBIDDEN");
    });

    it("rejects unauthenticated requests with 401", async () => {
      const res = await request(app).post("/api/orders").send({});
      expect(res.status).toBe(401);
    });

    it("rejects missing fields, invalid prices, and malformed restaurantId with 400", async () => {
      const missingRes = await request(app)
        .post("/api/orders")
        .set("Authorization", `Bearer ${customerA.token}`)
        .send({});
      expect(missingRes.status).toBe(400);
      expect(missingRes.body.code).toBe("VALIDATION_ERROR");

      const badPriceRes = await request(app)
        .post("/api/orders")
        .set("Authorization", `Bearer ${customerA.token}`)
        .send({
          restaurantId: restaurantA.user._id.toString(),
          items: [{ name: "Bad Item", quantity: 1, price: -10 }],
        });
      expect(badPriceRes.status).toBe(400);
      expect(badPriceRes.body.code).toBe("VALIDATION_ERROR");

      const badIdRes = await request(app)
        .post("/api/orders")
        .set("Authorization", `Bearer ${customerA.token}`)
        .send({
          restaurantId: "not-an-object-id",
          items: [{ name: "Dosa", quantity: 1, price: 100 }],
        });
      expect(badIdRes.status).toBe(400);
      expect(badIdRes.body.code).toBe("VALIDATION_ERROR");
    });

    it("rejects nonexistent or non-restaurant target with 404", async () => {
      const res = await request(app)
        .post("/api/orders")
        .set("Authorization", `Bearer ${customerA.token}`)
        .send({
          restaurantId: customerB.user._id.toString(), // customer, not restaurant
          items: [{ name: "Dosa", quantity: 1, price: 100 }],
        });

      expect(res.status).toBe(404);
      expect(res.body.code).toBe("RESTAURANT_NOT_FOUND");
    });
  });

  describe("Idempotent order creation (Idempotency-Key)", () => {
    it("returns the existing order on sequential duplicate Idempotency-Key", async () => {
      const payload = {
        restaurantId: restaurantA.user._id.toString(),
        items: [{ name: "Idli", quantity: 2, price: 60 }],
      };

      const first = await request(app)
        .post("/api/orders")
        .set("Authorization", `Bearer ${customerA.token}`)
        .set("Idempotency-Key", "order-key-123")
        .send(payload);

      const second = await request(app)
        .post("/api/orders")
        .set("Authorization", `Bearer ${customerA.token}`)
        .set("Idempotency-Key", "order-key-123")
        .send(payload);

      expect(first.status).toBe(201);
      expect(second.status).toBe(200);
      expect(second.body.idempotentReplay).toBe(true);
      expect(second.body.order.id).toBe(first.body.order.id);
      expect(second.body.order.status).toBe(OrderStatus.PLACED);
      expect(second.body.order.totalAmount).toBe(120);
      expect(second.body.order.total).toBe(second.body.order.totalAmount);
      expect(await Order.countDocuments({ customer: customerA.user._id })).toBe(1);
    });

    it("handles concurrent duplicate Idempotency-Key requests safely without duplicates", async () => {
      const payload = {
        restaurantId: restaurantA.user._id.toString(),
        items: [{ name: "Chole Bhature", quantity: 1, price: 180 }],
      };

      const responses = await Promise.all(
        Array.from({ length: 5 }, () =>
          request(app)
            .post("/api/orders")
            .set("Authorization", `Bearer ${customerA.token}`)
            .set("Idempotency-Key", "concurrent-key-999")
            .send(payload)
        )
      );

      const orderIds = new Set(responses.map((r) => r.body.order.id));
      expect(orderIds.size).toBe(1);
      expect(responses.every((r) => r.status === 201 || r.status === 200)).toBe(true);
      expect(await Order.countDocuments({ customer: customerA.user._id })).toBe(1);
    });
  });

  describe("POST /api/orders/:id/status (state machine & ownership)", () => {
    it("prevents accepting an unpaid order with 409 PAYMENT_REQUIRED", async () => {
      const createRes = await request(app)
        .post("/api/orders")
        .set("Authorization", `Bearer ${customerA.token}`)
        .send({
          restaurantId: restaurantA.user._id.toString(),
          items: [{ name: "Pizza", quantity: 1, price: 300 }],
        });

      const orderId = createRes.body.order.id;

      const res = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set("Authorization", `Bearer ${restaurantA.token}`)
        .send({ status: OrderStatus.ACCEPTED });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe("PAYMENT_REQUIRED");
    });

    it("walks the full legal lifecycle PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED", async () => {
      const order = await Order.create({
        orderNumber: `TOMO-LIFE-${new mongoose.Types.ObjectId()}`,
        customer: customerA.user._id,
        restaurant: restaurantA.user._id,
        rider: riderDocA._id,
        items: [{ name: "Thali", quantity: 1, price: 220 }],
        totalAmount: 220,
        status: OrderStatus.PLACED,
        paymentStatus: PaymentStatus.PAID,
      });

      const acceptRes = await request(app)
        .post(`/api/orders/${order._id}/status`)
        .set("Authorization", `Bearer ${restaurantA.token}`)
        .send({ status: OrderStatus.ACCEPTED });
      expect(acceptRes.status).toBe(200);
      expect(acceptRes.body.order.status).toBe(OrderStatus.ACCEPTED);

      const readyRes = await request(app)
        .post(`/api/orders/${order._id}/status`)
        .set("Authorization", `Bearer ${restaurantA.token}`)
        .send({ status: OrderStatus.READY });
      expect(readyRes.status).toBe(200);
      expect(readyRes.body.order.status).toBe(OrderStatus.READY);

      const pickedUpRes = await request(app)
        .post(`/api/orders/${order._id}/status`)
        .set("Authorization", `Bearer ${riderUserA.token}`)
        .send({ status: OrderStatus.PICKED_UP });
      expect(pickedUpRes.status).toBe(200);
      expect(pickedUpRes.body.order.status).toBe(OrderStatus.PICKED_UP);

      const deliveredRes = await request(app)
        .post(`/api/orders/${order._id}/status`)
        .set("Authorization", `Bearer ${riderUserA.token}`)
        .send({ status: OrderStatus.DELIVERED });
      expect(deliveredRes.status).toBe(200);
      expect(deliveredRes.body.order.status).toBe(OrderStatus.DELIVERED);
    });

    it("rejects skipping lifecycle stages with 409 INVALID_STATUS_TRANSITION", async () => {
      const order = await Order.create({
        orderNumber: `TOMO-SKIP-${new mongoose.Types.ObjectId()}`,
        customer: customerA.user._id,
        restaurant: restaurantA.user._id,
        items: [{ name: "Burger", quantity: 1, price: 150 }],
        totalAmount: 150,
        status: OrderStatus.PLACED,
        paymentStatus: PaymentStatus.PAID,
      });

      const res = await request(app)
        .post(`/api/orders/${order._id}/status`)
        .set("Authorization", `Bearer ${restaurantA.token}`)
        .send({ status: OrderStatus.READY });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe("INVALID_STATUS_TRANSITION");
    });

    it("enforces role and ownership permissions on status updates", async () => {
      const order = await Order.create({
        orderNumber: `TOMO-OWN-${new mongoose.Types.ObjectId()}`,
        customer: customerA.user._id,
        restaurant: restaurantA.user._id,
        rider: riderDocA._id,
        items: [{ name: "Noodles", quantity: 1, price: 190 }],
        totalAmount: 190,
        status: OrderStatus.PLACED,
        paymentStatus: PaymentStatus.PAID,
      });

      // Customer cannot accept own order
      const custAccept = await request(app)
        .post(`/api/orders/${order._id}/status`)
        .set("Authorization", `Bearer ${customerA.token}`)
        .send({ status: OrderStatus.ACCEPTED });
      expect(custAccept.status).toBe(403);

      // Different restaurant cannot accept order
      const otherRest = await request(app)
        .post(`/api/orders/${order._id}/status`)
        .set("Authorization", `Bearer ${restaurantB.token}`)
        .send({ status: OrderStatus.ACCEPTED });
      expect(otherRest.status).toBe(403);

      // Unassigned rider cannot pick up order even when READY
      order.status = OrderStatus.READY;
      await order.save();
      const otherRider = await request(app)
        .post(`/api/orders/${order._id}/status`)
        .set("Authorization", `Bearer ${riderUserB.token}`)
        .send({ status: OrderStatus.PICKED_UP });
      expect(otherRider.status).toBe(403);
    });

    it("enforces cancellation rules and ownership", async () => {
      const order = await Order.create({
        orderNumber: `TOMO-CANCEL-${new mongoose.Types.ObjectId()}`,
        customer: customerA.user._id,
        restaurant: restaurantA.user._id,
        items: [{ name: "Pasta", quantity: 1, price: 240 }],
        totalAmount: 240,
        status: OrderStatus.PLACED,
      });

      // Another customer cannot cancel
      const otherCust = await request(app)
        .post(`/api/orders/${order._id}/status`)
        .set("Authorization", `Bearer ${customerB.token}`)
        .send({ status: OrderStatus.CANCELLED, reason: "Trying to cancel" });
      expect(otherCust.status).toBe(403);

      // Owning customer can cancel PLACED order
      const cancelRes = await request(app)
        .post(`/api/orders/${order._id}/status`)
        .set("Authorization", `Bearer ${customerA.token}`)
        .send({ status: OrderStatus.CANCELLED, reason: "Ordered by mistake" });
      expect(cancelRes.status).toBe(200);
      expect(cancelRes.body.order.status).toBe(OrderStatus.CANCELLED);
      expect(cancelRes.body.order.cancellationReason).toBe("Ordered by mistake");

      // Cannot cancel once READY
      const readyOrder = await Order.create({
        orderNumber: `TOMO-READY-${new mongoose.Types.ObjectId()}`,
        customer: customerA.user._id,
        restaurant: restaurantA.user._id,
        items: [{ name: "Soup", quantity: 1, price: 110 }],
        totalAmount: 110,
        status: OrderStatus.READY,
      });
      const lateCancel = await request(app)
        .post(`/api/orders/${readyOrder._id}/status`)
        .set("Authorization", `Bearer ${customerA.token}`)
        .send({ status: OrderStatus.CANCELLED });
      expect(lateCancel.status).toBe(409);
      expect(lateCancel.body.code).toBe("CANCELLATION_NOT_ALLOWED");
    });

    it("returns 400 for malformed order ID", async () => {
      const res = await request(app)
        .post("/api/orders/bad-id/status")
        .set("Authorization", `Bearer ${restaurantA.token}`)
        .send({ status: OrderStatus.ACCEPTED });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("INVALID_ID");
    });
  });

  describe("GET /api/orders/:id (access control / IDOR protection)", () => {
    it("allows owning customer, owning restaurant, assigned rider, and admin; blocks everyone else", async () => {
      const order = await Order.create({
        orderNumber: `TOMO-GET-${new mongoose.Types.ObjectId()}`,
        customer: customerA.user._id,
        restaurant: restaurantA.user._id,
        rider: riderDocA._id,
        items: [{ name: "Biryani", quantity: 1, price: 280 }],
        totalAmount: 280,
      });

      for (const token of [
        customerA.token,
        restaurantA.token,
        riderUserA.token,
        admin.token,
      ]) {
        const res = await request(app)
          .get(`/api/orders/${order._id}`)
          .set("Authorization", `Bearer ${token}`);
        expect(res.status).toBe(200);
        expect(res.body.order.id).toBe(order._id.toString());
        expect(res.body.order.customer.password).toBeUndefined();
      }

      // Blocked: unrelated customer, restaurant, rider
      for (const token of [customerB.token, restaurantB.token, riderUserB.token]) {
        const res = await request(app)
          .get(`/api/orders/${order._id}`)
          .set("Authorization", `Bearer ${token}`);
        expect(res.status).toBe(403);
        expect(res.body.code).toBe("FORBIDDEN");
      }
    });

    it("returns 400 for malformed ID and 404 for nonexistent order", async () => {
      const badIdRes = await request(app)
        .get("/api/orders/not-valid-id")
        .set("Authorization", `Bearer ${customerA.token}`);
      expect(badIdRes.status).toBe(400);
      expect(badIdRes.body.code).toBe("INVALID_ID");

      const notFoundRes = await request(app)
        .get(`/api/orders/${new mongoose.Types.ObjectId()}`)
        .set("Authorization", `Bearer ${customerA.token}`);
      expect(notFoundRes.status).toBe(404);
      expect(notFoundRes.body.code).toBe("ORDER_NOT_FOUND");
    });
  });
});
