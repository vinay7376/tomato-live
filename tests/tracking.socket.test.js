import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import request from "supertest";
import { io as createSocketClient } from "socket.io-client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import app, { server } from "../src/app.js";
import { setRedisClient } from "../src/config/redis.js";
import { Order, OrderStatus, PaymentStatus } from "../src/models/Order.model.js";
import { Rider, RiderStatus } from "../src/models/Rider.model.js";
import { User, UserRole } from "../src/models/User.model.js";
import { setDispatchQueue } from "../src/queues/dispatch.queue.js";
import { calculateApproximateEta } from "../src/utils/eta.js";
import { generateToken } from "../src/utils/jwt.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_tracking_socket_test";
const TEST_JWT_SECRET = "test-jwt-secret-tracking-socket";

async function createUser(role, label, extra = {}) {
  const user = await User.create({
    name: `${label} User`,
    email: `${label.toLowerCase()}@example.com`,
    password: "hashed-password",
    role,
    ...extra,
  });
  return { user, token: generateToken(user) };
}

function connectClient(baseUrl, token) {
  return new Promise((resolve, reject) => {
    const client = createSocketClient(baseUrl, {
      auth: token ? { token } : {},
      transports: ["websocket"],
      reconnection: false,
      forceNew: true,
    });
    const timer = setTimeout(() => {
      client.disconnect();
      reject(new Error("Socket connect timeout"));
    }, 5000);

    client.once("connect", () => {
      clearTimeout(timer);
      resolve(client);
    });
    client.once("connect_error", (err) => {
      clearTimeout(timer);
      client.disconnect();
      reject(err);
    });
  });
}

function joinOrderWithAck(client, orderId) {
  return new Promise((resolve) => {
    client.emit("tracking:join", orderId, (res) => resolve(res));
  });
}

describe("Phase 6: Real-Time Socket.IO Tracking & GET /api/orders/:id/track", () => {
  const originalSecret = process.env.JWT_SECRET;
  let baseUrl;
  let customerA;
  let customerB;
  let restaurantA;
  let restaurantB;
  let riderUserA;
  let riderUserB;
  let riderDocA;
  let mockRedis;
  const openClients = [];

  function track(client) {
    openClients.push(client);
    return client;
  }

  beforeAll(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    await mongoose.connect(TEST_MONGODB_URI);
    await Promise.all([User.init(), Order.init(), Rider.init()]);

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  beforeEach(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    await Promise.all([User.deleteMany({}), Order.deleteMany({}), Rider.deleteMany({})]);

    mockRedis = {
      isOpen: true,
      geoAdd: vi.fn().mockResolvedValue(1),
      set: vi.fn().mockResolvedValue("OK"),
      zRem: vi.fn().mockResolvedValue(1),
      del: vi.fn().mockResolvedValue(1),
    };
    setRedisClient(mockRedis);
    setDispatchQueue({ add: vi.fn().mockResolvedValue({ id: "job-1" }) });

    customerA = await createUser(UserRole.CUSTOMER, "custA");
    customerB = await createUser(UserRole.CUSTOMER, "custB");
    restaurantA = await createUser(UserRole.RESTAURANT, "restA");
    restaurantB = await createUser(UserRole.RESTAURANT, "restB");
    riderUserA = await createUser(UserRole.RIDER, "riderA");
    riderUserB = await createUser(UserRole.RIDER, "riderB");

    riderDocA = await Rider.create({
      user: riderUserA.user._id,
      status: RiderStatus.BUSY,
      currentLocation: { type: "Point", coordinates: [77.595, 12.972] },
      lastLocationUpdate: new Date(),
    });
  });

  afterAll(async () => {
    for (const c of openClients) {
      if (c.connected) c.disconnect();
    }
    setRedisClient(null);
    setDispatchQueue(null);
    await new Promise((resolve) => server.close(resolve));
    process.env.JWT_SECRET = originalSecret;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("estimates approximate ETA from valid coords and returns null when missing", () => {
    const eta = calculateApproximateEta({
      riderLocation: { type: "Point", coordinates: [77.5946, 12.9716] },
      targetLocation: { type: "Point", coordinates: [77.61, 12.985] },
      averageSpeedKmh: 25,
    });
    expect(eta).not.toBeNull();
    expect(eta.basis).toBe("straight-line-approximate");
    expect(eta.estimatedMinutes).toBeGreaterThanOrEqual(1);
    expect(calculateApproximateEta({ riderLocation: null, targetLocation: null })).toBeNull();
  });

  it("rejects missing, invalid, expired, deleted, and inactive JWT socket connections", async () => {
    await expect(connectClient(baseUrl, null)).rejects.toThrow("TOKEN_MISSING");
    await expect(connectClient(baseUrl, "not-a-jwt")).rejects.toThrow("TOKEN_INVALID");

    const expired = jwt.sign(
      { id: customerA.user._id.toString(), role: UserRole.CUSTOMER },
      TEST_JWT_SECRET,
      { expiresIn: -10 }
    );
    await expect(connectClient(baseUrl, expired)).rejects.toThrow("TOKEN_EXPIRED");

    const inactive = await createUser(UserRole.CUSTOMER, "inactive", { isActive: false });
    await expect(connectClient(baseUrl, inactive.token)).rejects.toThrow("USER_INACTIVE");

    const temp = await createUser(UserRole.CUSTOMER, "deleted");
    await User.findByIdAndDelete(temp.user._id);
    await expect(connectClient(baseUrl, temp.token)).rejects.toThrow("USER_NOT_FOUND");
  });

  it("enforces strict order room authorization and returns initial tracking snapshot", async () => {
    const order = await Order.create({
      orderNumber: `TOMO-TRK-${new mongoose.Types.ObjectId()}`,
      customer: customerA.user._id,
      restaurant: restaurantA.user._id,
      rider: riderDocA._id,
      items: [{ name: "Dosa", quantity: 1, price: 120 }],
      totalAmount: 120,
      status: OrderStatus.PICKED_UP,
      paymentStatus: PaymentStatus.PAID,
      pickupLocation: { type: "Point", coordinates: [77.61, 12.985] },
    });

    const cA = track(await connectClient(baseUrl, customerA.token));
    const cB = track(await connectClient(baseUrl, customerB.token));
    const rB = track(await connectClient(baseUrl, restaurantB.token));
    const dA = track(await connectClient(baseUrl, riderUserA.token));
    const dB = track(await connectClient(baseUrl, riderUserB.token));

    const okCust = await joinOrderWithAck(cA, order._id.toString());
    expect(okCust.ok).toBe(true);
    expect(okCust.snapshot.orderId).toBe(order._id.toString());
    expect(okCust.snapshot.status).toBe(OrderStatus.PICKED_UP);
    expect(okCust.snapshot.rider.location.coordinates).toEqual([77.595, 12.972]);
    expect(okCust.snapshot.eta.basis).toBe("straight-line-approximate");

    expect((await joinOrderWithAck(dA, order._id.toString())).ok).toBe(true);
    expect((await joinOrderWithAck(cB, order._id.toString())).code).toBe("FORBIDDEN");
    expect((await joinOrderWithAck(rB, order._id.toString())).code).toBe("FORBIDDEN");
    expect((await joinOrderWithAck(dB, order._id.toString())).code).toBe("FORBIDDEN");

    // REST tracking endpoint enforces same IDOR rules.
    expect(
      (await request(app).get(`/api/orders/${order._id}/track`).set("Authorization", `Bearer ${customerA.token}`))
        .status
    ).toBe(200);
    expect(
      (await request(app).get(`/api/orders/${order._id}/track`).set("Authorization", `Bearer ${customerB.token}`))
        .status
    ).toBe(403);
  });

  it("broadcasts rider location only to assigned active orders (multi-order safe) and status only after DB success", async () => {
    const order1 = await Order.create({
      orderNumber: `TOMO-L1-${new mongoose.Types.ObjectId()}`,
      customer: customerA.user._id,
      restaurant: restaurantA.user._id,
      rider: riderDocA._id,
      items: [{ name: "Idli", quantity: 1, price: 60 }],
      totalAmount: 60,
      status: OrderStatus.ACCEPTED,
      paymentStatus: PaymentStatus.PAID,
      pickupLocation: { type: "Point", coordinates: [77.6, 12.98] },
    });
    const order2 = await Order.create({
      orderNumber: `TOMO-L2-${new mongoose.Types.ObjectId()}`,
      customer: customerA.user._id,
      restaurant: restaurantA.user._id,
      rider: riderDocA._id,
      items: [{ name: "Vada", quantity: 1, price: 50 }],
      totalAmount: 50,
      status: OrderStatus.PICKED_UP,
      paymentStatus: PaymentStatus.PAID,
      pickupLocation: { type: "Point", coordinates: [77.61, 12.99] },
    });
    const unrelatedOrder = await Order.create({
      orderNumber: `TOMO-U-${new mongoose.Types.ObjectId()}`,
      customer: customerB.user._id,
      restaurant: restaurantB.user._id,
      items: [{ name: "Tea", quantity: 1, price: 20 }],
      totalAmount: 20,
      status: OrderStatus.ACCEPTED,
      paymentStatus: PaymentStatus.PAID,
    });

    const cA = track(await connectClient(baseUrl, customerA.token));
    const cB = track(await connectClient(baseUrl, customerB.token));
    await joinOrderWithAck(cA, order1._id.toString());
    await joinOrderWithAck(cA, order2._id.toString());
    await joinOrderWithAck(cB, unrelatedOrder._id.toString());

    const locEvents = [];
    const unrelatedEvents = [];
    cA.on("rider:location", (e) => locEvents.push(e));
    cB.on("rider:location", (e) => unrelatedEvents.push(e));

    const pingRes = await request(app)
      .post(`/api/riders/${riderDocA._id}/location`)
      .set("Authorization", `Bearer ${riderUserA.token}`)
      .send({ latitude: 12.975, longitude: 77.599 });
    expect(pingRes.status).toBe(200);

    await new Promise((r) => setTimeout(r, 150));
    expect(locEvents.map((e) => e.orderId).sort()).toEqual(
      [order1._id.toString(), order2._id.toString()].sort()
    );
    expect(unrelatedEvents.length).toBe(0);

    // Status broadcast after valid transition, none after failed transition.
    const statusEvents = [];
    cA.on("order:status", (e) => statusEvents.push(e));

    // Invalid transition (PICKED_UP -> READY) must NOT emit an event.
    const badStatus = await request(app)
      .post(`/api/orders/${order2._id}/status`)
      .set("Authorization", `Bearer ${restaurantA.token}`)
      .send({ status: OrderStatus.READY });
    expect(badStatus.status).toBe(409);

    // Valid transition (ACCEPTED -> READY) MUST emit `order:status`.
    const goodStatus = await request(app)
      .post(`/api/orders/${order1._id}/status`)
      .set("Authorization", `Bearer ${restaurantA.token}`)
      .send({ status: OrderStatus.READY });
    expect(goodStatus.status).toBe(200);

    await new Promise((r) => setTimeout(r, 150));
    expect(statusEvents.length).toBe(1);
    expect(statusEvents[0]).toMatchObject({
      orderId: order1._id.toString(),
      previousStatus: OrderStatus.ACCEPTED,
      status: OrderStatus.READY,
    });

    // Reconnect and recover latest persisted state snapshot.
    cA.disconnect();
    const reconnected = track(await connectClient(baseUrl, customerA.token));
    const resnap = await joinOrderWithAck(reconnected, order1._id.toString());
    expect(resnap.ok).toBe(true);
    expect(resnap.snapshot.status).toBe(OrderStatus.READY);
    expect(resnap.snapshot.rider.location.coordinates).toEqual([77.599, 12.975]);
  });
});
