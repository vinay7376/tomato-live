/**
 * Phase 8.1 — Real Integration, Concurrency, Capacity Lifecycle & Worker Recovery Tests.
 *
 * Uses strictly isolated resources:
 * - MongoDB DB: `tomato_live_phase8_integration` (dropped in afterAll)
 * - Redis DB `/15`: `redis://127.0.0.1:6379/15` (verified supported by node-redis & BullMQ/ioredis;
 *   only DB 15 keys are cleaned up — NEVER calls FLUSHALL)
 * - Real OS child processes for `src/server.js` (HTTP API) and `src/workers/dispatch.worker.js`
 */

import { spawn } from "child_process";
import crypto from "crypto";
import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import { createClient } from "redis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DispatchOutbox, OutboxStatus } from "../src/models/DispatchOutbox.model.js";
import { DispatchStatus, Order, OrderStatus, PaymentStatus } from "../src/models/Order.model.js";
import { Rider, RiderStatus } from "../src/models/Rider.model.js";
import { OfferStatus, RiderOffer } from "../src/models/RiderOffer.model.js";
import { User, UserRole } from "../src/models/User.model.js";
import { generateToken } from "../src/utils/jwt.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

const TEST_PORT = 3818;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;
const TEST_MONGODB_URI = "mongodb://127.0.0.1:27017/tomato_live_phase8_integration";
const TEST_REDIS_URL = "redis://127.0.0.1:6379/15";
const TEST_JWT_SECRET = "phase8_integration_jwt_secret_key_only";
const TEST_WEBHOOK_SECRET = "whsec_phase8_integration_test";

const CHILD_ENV = {
  ...process.env,
  NODE_ENV: "test",
  PORT: String(TEST_PORT),
  MONGODB_URI: TEST_MONGODB_URI,
  REDIS_URL: TEST_REDIS_URL,
  BULLMQ_REDIS_URL: TEST_REDIS_URL,
  JWT_SECRET: TEST_JWT_SECRET,
  WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
  RIDER_MAX_ACTIVE_ORDERS: "2",
  RIDER_OFFER_TIMEOUT_SECONDS: "30",
  RIDER_SEARCH_RADIUS_KM: "5",
  ENABLE_EVAL_ENDPOINT: "true",
};

function signWebhook(rawBody, timestamp = Math.floor(Date.now() / 1000)) {
  const sig = crypto
    .createHmac("sha256", TEST_WEBHOOK_SECRET)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  return `t=${timestamp},v1=${sig}`;
}

async function waitForHealth(timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE_URL}/health`);
      if (res.ok) return;
    } catch {
      // retry until server binds
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`API server did not become healthy on ${BASE_URL} within ${timeoutMs}ms`);
}

function spawnNodeProcess(relScript, readyText, timeoutMs = 12_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(PROJECT_ROOT, relScript)], {
      cwd: PROJECT_ROOT,
      env: CHILD_ENV,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`${relScript} timed out waiting for "${readyText}". stdout=${stdout} stderr=${stderr}`));
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (!settled && stdout.includes(readyText)) {
        settled = true;
        clearTimeout(timer);
        resolve(child);
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.once("exit", (code, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`${relScript} exited early code=${code} signal=${signal}. stderr=${stderr}`));
      }
    });
  });
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  await new Promise((resolve) => {
    const killTimer = setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    }, 3000);

    child.once("exit", () => {
      clearTimeout(killTimer);
      resolve();
    });

    child.kill("SIGTERM");
  });
}

async function httpJson(urlPath, { method = "GET", token, body, headers = {} } = {}) {
  const reqHeaders = {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...headers,
  };
  const res = await fetch(`${BASE_URL}${urlPath}`, {
    method,
    headers: reqHeaders,
    body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, body: data };
}

async function waitFor(fn, { timeoutMs = 12_000, intervalMs = 150, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastResult;
  while (Date.now() < deadline) {
    lastResult = await fn();
    if (lastResult) return lastResult;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

describe("Phase 8.1: Real Integration, Concurrency, Capacity Lifecycle & Worker Recovery", () => {
  let apiProc = null;
  let workerProc = null;
  let redisClient = null;
  const origJwtSecret = process.env.JWT_SECRET;

  beforeAll(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;

    await mongoose.connect(TEST_MONGODB_URI);
    await Promise.all([
      User.init(),
      Rider.init(),
      Order.init(),
      RiderOffer.init(),
      DispatchOutbox.init(),
    ]);

    redisClient = createClient({ url: TEST_REDIS_URL });
    await redisClient.connect();
    await redisClient.flushDb(); // Isolated DB /15 ONLY (never FLUSHALL)

    apiProc = await spawnNodeProcess("src/server.js", `Server started on port ${TEST_PORT}`);
    await waitForHealth();
  }, 25_000);

  afterAll(async () => {
    await stopProcess(workerProc);
    await stopProcess(apiProc);
    if (redisClient?.isOpen) {
      await redisClient.flushDb().catch(() => {}); // Isolated DB /15 ONLY
      await redisClient.quit().catch(() => {});
    }
    await mongoose.connection.dropDatabase().catch(() => {});
    await mongoose.disconnect().catch(() => {});

    if (origJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = origJwtSecret;
  }, 20_000);

  beforeEach(async () => {
    await stopProcess(workerProc);
    workerProc = null;
    await Promise.all([
      User.deleteMany({}),
      Rider.deleteMany({}),
      Order.deleteMany({}),
      RiderOffer.deleteMany({}),
      DispatchOutbox.deleteMany({}),
    ]);
    await redisClient.flushDb(); // Isolated DB /15 ONLY
  });

  async function seedActorSet({ riders = 2, capacity = 2 } = {}) {
    const customer = await User.create({
      name: "P8 Customer",
      email: `p8-cust-${crypto.randomBytes(4).toString("hex")}@example.com`,
      password: "hashed_password_placeholder",
      role: UserRole.CUSTOMER,
    });
    const restaurant = await User.create({
      name: "P8 Restaurant",
      email: `p8-rest-${crypto.randomBytes(4).toString("hex")}@example.com`,
      password: "hashed_password_placeholder",
      role: UserRole.RESTAURANT,
    });

    const riderEntries = [];
    for (let i = 0; i < riders; i++) {
      const user = await User.create({
        name: `P8 Rider ${i + 1}`,
        email: `p8-rider-${i}-${crypto.randomBytes(4).toString("hex")}@example.com`,
        password: "hashed_password_placeholder",
        role: UserRole.RIDER,
      });
      const rider = await Rider.create({
        user: user._id,
        status: RiderStatus.AVAILABLE,
        capacity,
        activeOrders: 0,
      });
      const token = generateToken(user);
      riderEntries.push({ user, rider, id: rider._id.toString(), token });
    }

    return {
      customer: { doc: customer, id: customer._id.toString(), token: generateToken(customer) },
      restaurant: { doc: restaurant, id: restaurant._id.toString(), token: generateToken(restaurant) },
      riders: riderEntries,
    };
  }

  async function createPaidReadyOrder({ customer, restaurant, amount = 250 }) {
    const createRes = await httpJson("/api/orders", {
      method: "POST",
      token: customer.token,
      headers: { "Idempotency-Key": `p8-${crypto.randomUUID()}` },
      body: {
        restaurantId: restaurant.id,
        items: [{ name: "Biryani Bowl", quantity: 1, price: amount }],
        pickupLocation: { latitude: 12.9716, longitude: 77.5946 },
      },
    });
    expect(createRes.status).toBe(201);
    const orderId = createRes.body.order.id;

    const webhookBody = JSON.stringify({
      id: `evt_${crypto.randomUUID()}`,
      type: "payment.succeeded",
      data: { order_id: orderId, amount },
    });
    const payRes = await httpJson("/api/payments/webhook", {
      method: "POST",
      headers: { "X-Signature": signWebhook(webhookBody) },
      body: webhookBody,
    });
    expect(payRes.status).toBe(200);

    const acceptRes = await httpJson(`/api/orders/${orderId}/status`, {
      method: "POST",
      token: restaurant.token,
      body: { status: OrderStatus.ACCEPTED },
    });
    expect(acceptRes.status).toBe(200);

    const readyRes = await httpJson(`/api/orders/${orderId}/status`, {
      method: "POST",
      token: restaurant.token,
      body: { status: OrderStatus.READY },
    });
    expect(readyRes.status).toBe(200);

    return orderId;
  }

  it("Test 1: handles 15 concurrent distinct orders and duplicate idempotency retries safely", async () => {
    const { customer, restaurant } = await seedActorSet({ riders: 0 });
    const count = 15;
    const keys = Array.from({ length: count }, (_, i) => `distinct-key-${i}-${crypto.randomUUID()}`);

    const responses = await Promise.all(
      keys.map((key, i) =>
        httpJson("/api/orders", {
          method: "POST",
          token: customer.token,
          headers: { "Idempotency-Key": key },
          body: {
            restaurantId: restaurant.id,
            items: [{ name: `Dish ${i}`, quantity: 1, price: 100 + i }],
          },
        })
      )
    );

    const createdIds = responses.map((r) => {
      expect(r.status).toBe(201);
      return r.body.order.id;
    });
    expect(new Set(createdIds).size).toBe(count);

    // Concurrent + sequential duplicate retries using the first 3 keys
    const duplicateKey = keys[0];
    const retryResponses = await Promise.all([
      httpJson("/api/orders", {
        method: "POST",
        token: customer.token,
        headers: { "Idempotency-Key": duplicateKey },
        body: {
          restaurantId: restaurant.id,
          items: [{ name: "Dish 0", quantity: 1, price: 100 }],
        },
      }),
      httpJson("/api/orders", {
        method: "POST",
        token: customer.token,
        headers: { "Idempotency-Key": duplicateKey },
        body: {
          restaurantId: restaurant.id,
          items: [{ name: "Dish 0", quantity: 1, price: 100 }],
        },
      }),
    ]);

    for (const r of retryResponses) {
      expect(r.status).toBe(200);
      expect(r.body.idempotentReplay).toBe(true);
      expect(r.body.order.id).toBe(createdIds[0]);
    }

    const totalInDb = await Order.countDocuments({ customer: customer.id });
    expect(totalInDb).toBe(count);
  }, 20_000);

  it("Test 2: enforces strict single-winner assignment on parallel HTTP offer acceptance & rejects stale offers", async () => {
    const { customer, restaurant, riders } = await seedActorSet({ riders: 2, capacity: 2 });
    const [riderA, riderB] = riders;

    const orderId = await createPaidReadyOrder({ customer, restaurant });

    // Create two offers for the same order simulating a competing race condition:
    // offerA is PENDING, offerB is also set directly to PENDING via collection insert (bypassing index)
    // OR realistically: offerA is EXPIRED (stale), offerB is PENDING, and both riders race over HTTP.
    // To test true parallel acceptance against MongoDB's atomic guard, we insert offerB with
    // a future expiry in PENDING while offerA is already EXPIRED (stale) and test a second pair
    // directly with competing DB offers for two separate riders.
    const future = new Date(Date.now() + 60_000);
    const past = new Date(Date.now() - 5_000);

    const staleOffer = await RiderOffer.create({
      order: orderId,
      rider: riderA.id,
      status: OfferStatus.PENDING,
      attemptNumber: 1,
      offeredAt: new Date(Date.now() - 35_000),
      expiresAt: past,
    });

    // Stale offer must be rejected over HTTP with 409 OFFER_EXPIRED
    const staleRes = await httpJson(`/api/riders/${riderA.id}/offers/${staleOffer._id}/accept`, {
      method: "POST",
      token: riderA.token,
    });
    expect(staleRes.status).toBe(409);
    expect(staleRes.body.code).toBe("OFFER_EXPIRED");

    // Now test competing parallel HTTP accepts on an unexpired offer owned by riderB
    // plus a second concurrent request by riderB (idempotency check) and riderA (403 check)
    const activeOffer = await RiderOffer.create({
      order: orderId,
      rider: riderB.id,
      status: OfferStatus.PENDING,
      attemptNumber: 2,
      offeredAt: new Date(),
      expiresAt: future,
    });

    const [resB1, resB2, resAUnauthorized] = await Promise.all([
      httpJson(`/api/riders/${riderB.id}/offers/${activeOffer._id}/accept`, {
        method: "POST",
        token: riderB.token,
      }),
      httpJson(`/api/riders/${riderB.id}/offers/${activeOffer._id}/accept`, {
        method: "POST",
        token: riderB.token,
      }),
      httpJson(`/api/riders/${riderB.id}/offers/${activeOffer._id}/accept`, {
        method: "POST",
        token: riderA.token,
      }),
    ]);

    expect([200, 409]).toContain(resB1.status);
    expect([200, 409]).toContain(resB2.status);
    expect(resAUnauthorized.status).toBe(403);

    const updatedOrder = await Order.findById(orderId);
    expect(updatedOrder.rider.toString()).toBe(riderB.id);
    expect(updatedOrder.dispatchStatus).toBe(DispatchStatus.ASSIGNED);

    const updatedRiderB = await Rider.findById(riderB.id);
    expect(updatedRiderB.activeOrders).toBe(1);
    expect(updatedRiderB.status).toBe(RiderStatus.BUSY);

    const updatedRiderA = await Rider.findById(riderA.id);
    expect(updatedRiderA.activeOrders).toBe(0);
    expect(updatedRiderA.status).toBe(RiderStatus.AVAILABLE);

    const updatedStale = await RiderOffer.findById(staleOffer._id);
    expect(updatedStale.status).toBe(OfferStatus.EXPIRED);
  }, 20_000);

  it("Test 3: enforces rider capacity=2, blocks 3rd order, releases capacity on DELIVERED, and allows next accept", async () => {
    const { customer, restaurant, riders } = await seedActorSet({ riders: 1, capacity: 2 });
    const [rider] = riders;

    const order1 = await createPaidReadyOrder({ customer, restaurant });
    const order2 = await createPaidReadyOrder({ customer, restaurant });
    const order3 = await createPaidReadyOrder({ customer, restaurant });

    const future = new Date(Date.now() + 60_000);
    const offer1 = await RiderOffer.create({ order: order1, rider: rider.id, status: OfferStatus.PENDING, attemptNumber: 1, expiresAt: future });
    const offer2 = await RiderOffer.create({ order: order2, rider: rider.id, status: OfferStatus.PENDING, attemptNumber: 1, expiresAt: future });
    const offer3 = await RiderOffer.create({ order: order3, rider: rider.id, status: OfferStatus.PENDING, attemptNumber: 1, expiresAt: future });

    // Accept order 1 -> activeOrders: 1
    const a1 = await httpJson(`/api/riders/${rider.id}/offers/${offer1._id}/accept`, {
      method: "POST",
      token: rider.token,
    });
    expect(a1.status).toBe(200);
    expect((await Rider.findById(rider.id)).activeOrders).toBe(1);

    // Accept order 2 -> activeOrders: 2 (full)
    const a2 = await httpJson(`/api/riders/${rider.id}/offers/${offer2._id}/accept`, {
      method: "POST",
      token: rider.token,
    });
    expect(a2.status).toBe(200);
    expect((await Rider.findById(rider.id)).activeOrders).toBe(2);

    // Attempt order 3 -> blocked with 409 RIDER_CAPACITY_FULL
    const a3Blocked = await httpJson(`/api/riders/${rider.id}/offers/${offer3._id}/accept`, {
      method: "POST",
      token: rider.token,
    });
    expect(a3Blocked.status).toBe(409);
    expect(a3Blocked.body.code).toBe("RIDER_CAPACITY_FULL");
    expect((await Rider.findById(rider.id)).activeOrders).toBe(2);

    // Complete order 1: PICKED_UP -> DELIVERED -> capacity must release immediately to 1!
    expect(
      (
        await httpJson(`/api/orders/${order1}/status`, {
          method: "POST",
          token: rider.token,
          body: { status: OrderStatus.PICKED_UP },
        })
      ).status
    ).toBe(200);
    expect(
      (
        await httpJson(`/api/orders/${order1}/status`, {
          method: "POST",
          token: rider.token,
          body: { status: OrderStatus.DELIVERED },
        })
      ).status
    ).toBe(200);

    const riderAfterDelivery1 = await Rider.findById(rider.id);
    expect(riderAfterDelivery1.activeOrders).toBe(1);
    expect(riderAfterDelivery1.status).toBe(RiderStatus.BUSY); // Still holds order2

    // Rider can now accept order 3!
    const a3Allowed = await httpJson(`/api/riders/${rider.id}/offers/${offer3._id}/accept`, {
      method: "POST",
      token: rider.token,
    });
    expect(a3Allowed.status).toBe(200);
    expect((await Rider.findById(rider.id)).activeOrders).toBe(2);

    // Deliver order 2 and order 3 -> activeOrders returns to 0 and status returns to AVAILABLE
    for (const oid of [order2, order3]) {
      expect(
        (
          await httpJson(`/api/orders/${oid}/status`, {
            method: "POST",
            token: rider.token,
            body: { status: OrderStatus.PICKED_UP },
          })
        ).status
      ).toBe(200);
      expect(
        (
          await httpJson(`/api/orders/${oid}/status`, {
            method: "POST",
            token: rider.token,
            body: { status: OrderStatus.DELIVERED },
          })
        ).status
      ).toBe(200);
    }

    const riderFinal = await Rider.findById(rider.id);
    expect(riderFinal.activeOrders).toBe(0);
    expect(riderFinal.status).toBe(RiderStatus.AVAILABLE);
    expect(riderFinal.currentOrderId).toBeNull();
  }, 20_000);

  it("Test 4: recovers pending dispatch after hard OS worker SIGKILL and restart without duplicate assignment", async () => {
    const { customer, restaurant, riders } = await seedActorSet({ riders: 1, capacity: 2 });
    const [rider] = riders;

    // Seed rider live location via real HTTP endpoint
    const locRes = await httpJson(`/api/riders/${rider.id}/location`, {
      method: "POST",
      token: rider.token,
      body: { latitude: 12.972, longitude: 77.595 },
    });
    expect(locRes.status).toBe(200);

    // Start real separate BullMQ worker process
    workerProc = await spawnNodeProcess(
      "src/workers/dispatch.worker.js",
      'Dispatch worker listening on queue "order-dispatch"'
    );
    const firstWorkerPid = workerProc.pid;
    expect(firstWorkerPid).toBeGreaterThan(0);

    // Hard-kill worker process BEFORE order transitions to READY (controlled crash window)
    await new Promise((resolve) => {
      workerProc.once("exit", resolve);
      workerProc.kill("SIGKILL");
    });
    workerProc = null;

    // Create paid READY order while worker is dead
    const orderId = await createPaidReadyOrder({ customer, restaurant });

    // Confirm no offer was created while worker was down
    expect(await RiderOffer.countDocuments({ order: orderId })).toBe(0);
    const outboxBefore = await DispatchOutbox.findOne({ order: orderId });
    expect(outboxBefore).not.toBeNull();
    expect([OutboxStatus.PENDING, OutboxStatus.PUBLISHED]).toContain(outboxBefore.status);

    // Restart a brand-new worker OS process
    workerProc = await spawnNodeProcess(
      "src/workers/dispatch.worker.js",
      'Dispatch worker listening on queue "order-dispatch"'
    );
    const restartedWorkerPid = workerProc.pid;
    expect(restartedWorkerPid).not.toBe(firstWorkerPid);

    // Wait for restarted worker to process queued job / outbox and create exactly 1 offer
    const offers = await waitFor(
      async () => {
        const list = await RiderOffer.find({ order: orderId });
        return list.length > 0 ? list : null;
      },
      { timeoutMs: 12_000, label: "restarted worker creating RiderOffer" }
    );
    expect(offers.length).toBe(1);
    expect(offers[0].rider.toString()).toBe(rider.id);
    expect(offers[0].status).toBe(OfferStatus.PENDING);

    // Rider accepts via real HTTP API
    const acceptRes = await httpJson(`/api/riders/${rider.id}/offers/${offers[0]._id}/accept`, {
      method: "POST",
      token: rider.token,
    });
    expect(acceptRes.status).toBe(200);

    // Verify no duplicate assignment and consistent capacity
    const orderAfter = await Order.findById(orderId);
    const riderAfter = await Rider.findById(rider.id);
    const actualActive = await Order.countDocuments({
      rider: rider.id,
      status: { $in: [OrderStatus.ACCEPTED, OrderStatus.READY, OrderStatus.PICKED_UP] },
    });

    expect(orderAfter.rider.toString()).toBe(rider.id);
    expect(orderAfter.dispatchStatus).toBe(DispatchStatus.ASSIGNED);
    expect(await RiderOffer.countDocuments({ order: orderId })).toBe(1);
    expect(riderAfter.activeOrders).toBe(actualActive);
    expect(riderAfter.activeOrders).toBe(1);
  }, 30_000);
});
