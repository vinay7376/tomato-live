/**
 * Tomato Live — Phase 8.2 Reproducible Baseline Load Test Runner.
 *
 * Workload: 100 riders (capacity 2), 10 restaurants, 50 customers, 300 distinct orders
 * over a 120-second window against:
 * - Isolated MongoDB DB: `tomato_live_load_test`
 * - Isolated Redis DB: `/15` (verified for both node-redis and BullMQ/ioredis; NEVER FLUSHALL)
 * - Separate real OS processes for `src/server.js` (API) and `src/workers/dispatch.worker.js`
 *
 * Does NOT modify any production performance settings or bypass HTTP/BullMQ dispatch.
 */

import { spawn } from "child_process";
import crypto from "crypto";
import path from "path";
import { fileURLToPath } from "url";
import { Queue } from "bullmq";
import mongoose from "mongoose";
import { createClient } from "redis";
import { DISPATCH_QUEUE_NAME, getBullMQConnectionOptions } from "../src/config/dispatch.config.js";
import { DispatchOutbox } from "../src/models/DispatchOutbox.model.js";
import { DispatchStatus, Order, OrderStatus } from "../src/models/Order.model.js";
import { PaymentWebhookEvent } from "../src/models/PaymentWebhookEvent.model.js";
import { Rider, RiderStatus } from "../src/models/Rider.model.js";
import { OfferStatus, RiderOffer } from "../src/models/RiderOffer.model.js";
import { User, UserRole } from "../src/models/User.model.js";
import { generateToken } from "../src/utils/jwt.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

const RUN_ID = process.env.LOAD_RUN_ID || `baseline-${new Date().toISOString().replace(/[:.]/g, "-")}`;
const TEST_PORT = Number(process.env.LOAD_API_PORT || 3828);
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;

const LOAD_MONGODB_DB = "tomato_live_load_test";
const LOAD_MONGODB_URI = `mongodb://127.0.0.1:27017/${LOAD_MONGODB_DB}`;
const LOAD_REDIS_DB_INDEX = 15;
const LOAD_REDIS_URL = `redis://127.0.0.1:6379/${LOAD_REDIS_DB_INDEX}`;

const TOTAL_RIDERS = 100;
const RIDER_CAPACITY = 2;
const TOTAL_RESTAURANTS = 10;
const TOTAL_CUSTOMERS = 50;
const TOTAL_ORDERS = 300;
const WORKLOAD_DURATION_MS = 120_000;
const DRAIN_TIMEOUT_MS = 55_000;

const JWT_SECRET = "tomato_live_load_test_jwt_secret_only";
const WEBHOOK_SECRET = "whsec_tomato_live_load_test";
const HUB = { lat: 12.9716, lng: 77.5946 };
const PING_INTERVAL_SECONDS = 25;
const MAX_SIM_RADIUS_DEG = 0.035; // ~3.9 km around hub (stays inside 5 km search radius)

/**
 * Advances a rider's coordinates deterministically along their heading at realistic
 * urban speed (15–30 km/h), reflecting smoothly back toward `hub` if they approach
 * `maxRadiusDeg` and clamping strictly to valid Earth bounds.
 *
 * @param {{ lat: number, lng: number, headingRad: number, speedKmh: number }} rider
 * @param {number} [elapsedSeconds]
 * @param {{ lat: number, lng: number }} [hub]
 * @param {number} [maxRadiusDeg]
 * @returns {{ lat: number, lng: number, headingRad: number, stepMeters: number }}
 */
export function advanceRiderPosition(
  rider,
  elapsedSeconds = PING_INTERVAL_SECONDS,
  hub = HUB,
  maxRadiusDeg = MAX_SIM_RADIUS_DEG
) {
  const prevLat = rider.lat;
  const prevLng = rider.lng;
  const distanceKm = (rider.speedKmh * elapsedSeconds) / 3600;
  const dLat = (distanceKm / 111.32) * Math.sin(rider.headingRad);
  const cosLat = Math.max(0.1, Math.cos((prevLat * Math.PI) / 180));
  const dLng = (distanceKm / (111.32 * cosLat)) * Math.cos(rider.headingRad);

  let nextLat = prevLat + dLat;
  let nextLng = prevLng + dLng;
  let nextHeading = rider.headingRad;

  const offLat = nextLat - hub.lat;
  const offLng = nextLng - hub.lng;
  if (Math.hypot(offLat, offLng) > maxRadiusDeg) {
    // Turn deterministically back toward hub with slight tangent so riders keep circulating.
    nextHeading = Math.atan2(hub.lat - prevLat, hub.lng - prevLng) + 0.25;
    const bounceLat = (distanceKm / 111.32) * Math.sin(nextHeading);
    const bounceLng = (distanceKm / (111.32 * cosLat)) * Math.cos(nextHeading);
    nextLat = prevLat + bounceLat;
    nextLng = prevLng + bounceLng;
  }

  nextLat = Number(Math.max(-90, Math.min(90, nextLat)).toFixed(6));
  nextLng = Number(Math.max(-180, Math.min(180, nextLng)).toFixed(6));

  const actualDLatM = (nextLat - prevLat) * 111_320;
  const actualDLngM = (nextLng - prevLng) * 111_320 * cosLat;
  const stepMeters = Number(Math.hypot(actualDLatM, actualDLngM).toFixed(2));

  rider.lat = nextLat;
  rider.lng = nextLng;
  rider.headingRad = nextHeading;

  return { lat: nextLat, lng: nextLng, headingRad: nextHeading, stepMeters };
}

const CHILD_ENV = {
  ...process.env,
  NODE_ENV: "test",
  PORT: String(TEST_PORT),
  MONGODB_URI: LOAD_MONGODB_URI,
  REDIS_URL: LOAD_REDIS_URL,
  BULLMQ_REDIS_URL: LOAD_REDIS_URL,
  JWT_SECRET,
  WEBHOOK_SECRET,
  RIDER_OFFLINE_THRESHOLD_SECONDS: "60",
  RIDER_SEARCH_RADIUS_KM: "5",
  RIDER_OFFER_TIMEOUT_SECONDS: "30",
  RIDER_MAX_ACTIVE_ORDERS: "2",
  ENABLE_EVAL_ENDPOINT: "false",
};

// Deterministic PRNG (Mulberry32) for reproducible actor placement & expiry selection.
function createRng(seed = 20261225) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function signWebhook(rawBody, timestamp = Math.floor(Date.now() / 1000)) {
  const sig = crypto
    .createHmac("sha256", WEBHOOK_SECRET)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  return `t=${timestamp},v1=${sig}`;
}

class MetricsCollector {
  constructor() {
    this.endpoints = new Map();
    this.totalRequests = 0;
    this.totalSuccess = 0;
    this.total4xx = 0;
    this.total5xx = 0;
    this.totalNetworkErr = 0;
    this.workerErrors = 0;
    this.workerJobFailed = 0;
    this.workerJobCompleted = 0;
    this.duplicateOrderRetries = 0;
    this.duplicateWebhookRetries = 0;
    this.intentionalExpiries = 0;
    this.peakRssMb = 0;
    this.peakHeapMb = 0;
  }

  record(endpoint, ms, status) {
    if (!this.endpoints.has(endpoint)) {
      this.endpoints.set(endpoint, { latencies: [], ok: 0, s4xx: 0, s5xx: 0, netErr: 0 });
    }
    const bucket = this.endpoints.get(endpoint);
    bucket.latencies.push(ms);
    this.totalRequests += 1;
    if (status === 0) {
      bucket.netErr += 1;
      this.totalNetworkErr += 1;
    } else if (status >= 200 && status < 300) {
      bucket.ok += 1;
      this.totalSuccess += 1;
    } else if (status >= 400 && status < 500) {
      bucket.s4xx += 1;
      this.total4xx += 1;
    } else if (status >= 500) {
      bucket.s5xx += 1;
      this.total5xx += 1;
    }
  }

  sampleMemory() {
    const m = process.memoryUsage();
    this.peakRssMb = Math.max(this.peakRssMb, m.rss / (1024 * 1024));
    this.peakHeapMb = Math.max(this.peakHeapMb, m.heapUsed / (1024 * 1024));
  }

  summarizeEndpoints() {
    const out = {};
    for (const [name, b] of this.endpoints.entries()) {
      out[name] = {
        count: b.latencies.length,
        ok: b.ok,
        s4xx: b.s4xx,
        s5xx: b.s5xx,
        netErr: b.netErr,
        p50Ms: percentile(b.latencies, 50),
        p95Ms: percentile(b.latencies, 95),
        p99Ms: percentile(b.latencies, 99),
        maxMs: percentile(b.latencies, 100),
      };
    }
    return out;
  }
}

const metrics = new MetricsCollector();

async function trackedFetch(endpointLabel, urlPath, { method = "GET", token, body, headers = {} } = {}) {
  const start = performance.now();
  try {
    const res = await fetch(`${BASE_URL}${urlPath}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    metrics.record(endpointLabel, performance.now() - start, res.status);
    return { status: res.status, body: data };
  } catch (err) {
    metrics.record(endpointLabel, performance.now() - start, 0);
    return { status: 0, body: { error: err.message } };
  }
}

function spawnNodeProcess(relScript, readyText, onOutput, timeoutMs = 15_000) {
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
        reject(new Error(`${relScript} timed out waiting for "${readyText}". stderr=${stderr}`));
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      stdout += text;
      if (onOutput) onOutput("stdout", text);
      if (!settled && stdout.includes(readyText)) {
        settled = true;
        clearTimeout(timer);
        resolve(child);
      }
    });

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderr += text;
      if (onOutput) onOutput("stderr", text);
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
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    }, 4000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

async function waitForHealth(timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE_URL}/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`API server did not become healthy on ${BASE_URL}`);
}

async function runWithConcurrency(items, concurrency, fn) {
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const current = idx++;
      await fn(items[current], current);
    }
  });
  await Promise.all(workers);
}

async function main() {
  process.env.JWT_SECRET = JWT_SECRET;
  const rng = createRng(20261225);

  let apiProc = null;
  let workerProc = null;
  let redisClient = null;
  let queue = null;

  const createdUserIds = [];
  const createdRiderIds = [];
  const createdOrderIds = [];

  try {
    console.log(`[load-test] Starting runId=${RUN_ID}`);
    console.log(`[load-test] Target DB=${LOAD_MONGODB_DB}, Redis DB=/${LOAD_REDIS_DB_INDEX}`);

    // 1. Connect isolated MongoDB and verify exact DB name.
    await mongoose.connect(LOAD_MONGODB_URI);
    if (mongoose.connection.name !== LOAD_MONGODB_DB) {
      throw new Error(`Safety abort: expected DB "${LOAD_MONGODB_DB}", got "${mongoose.connection.name}"`);
    }
    await Promise.all([
      User.init(),
      Rider.init(),
      Order.init(),
      RiderOffer.init(),
      DispatchOutbox.init(),
      PaymentWebhookEvent.init(),
    ]);

    // 2. Verify isolated Redis DB /15 for BOTH node-redis and BullMQ/ioredis.
    redisClient = createClient({ url: LOAD_REDIS_URL });
    await redisClient.connect();
    const bullOpts = getBullMQConnectionOptions(LOAD_REDIS_URL);
    if (bullOpts.db !== LOAD_REDIS_DB_INDEX) {
      throw new Error(`Safety abort: BullMQ DB option expected ${LOAD_REDIS_DB_INDEX}, got ${bullOpts.db}`);
    }
    await redisClient.flushDb(); // Isolated DB /15 ONLY (never FLUSHALL)

    // 3. Start separate API and BullMQ worker OS processes.
    apiProc = await spawnNodeProcess(
      "src/server.js",
      `Server started on port ${TEST_PORT}`,
      (stream, text) => {
        if (stream === "stderr" && text.trim()) {
          // track server errors softly without spamming console
        }
      }
    );
    await waitForHealth();

    workerProc = await spawnNodeProcess(
      "src/workers/dispatch.worker.js",
      `Dispatch worker listening on queue "${DISPATCH_QUEUE_NAME}"`,
      (stream, text) => {
        if (stream === "stdout") {
          const completedMatches = text.match(/completed:/g);
          if (completedMatches) metrics.workerJobCompleted += completedMatches.length;
        }
        if (stream === "stderr") {
          const failMatches = text.match(/failed:/g);
          if (failMatches) metrics.workerJobFailed += failMatches.length;
          if (text.trim()) metrics.workerErrors += 1;
        }
      }
    );

    queue = new Queue(DISPATCH_QUEUE_NAME, { connection: bullOpts });
    console.log(`[load-test] API pid=${apiProc.pid}, Worker pid=${workerProc.pid}`);

    // 4. Seed 100 riders, 10 restaurants, 50 customers (deterministic positions inside ~3km).
    const riderUsers = [];
    const riders = [];
    const restaurants = [];
    const customers = [];

    for (let i = 0; i < TOTAL_RESTAURANTS; i++) {
      const user = await User.create({
        name: `LT Restaurant ${i + 1}`,
        email: `lt-rest-${RUN_ID}-${i}@load.local`,
        password: "load_test_hashed_password",
        role: UserRole.RESTAURANT,
      });
      createdUserIds.push(user._id);
      restaurants.push({ id: user._id.toString(), token: generateToken(user) });
    }

    for (let i = 0; i < TOTAL_CUSTOMERS; i++) {
      const user = await User.create({
        name: `LT Customer ${i + 1}`,
        email: `lt-cust-${RUN_ID}-${i}@load.local`,
        password: "load_test_hashed_password",
        role: UserRole.CUSTOMER,
      });
      createdUserIds.push(user._id);
      customers.push({ id: user._id.toString(), token: generateToken(user) });
    }

    for (let i = 0; i < TOTAL_RIDERS; i++) {
      const user = await User.create({
        name: `LT Rider ${i + 1}`,
        email: `lt-rider-${RUN_ID}-${i}@load.local`,
        password: "load_test_hashed_password",
        role: UserRole.RIDER,
      });
      createdUserIds.push(user._id);
      riderUsers.push(user);

      const angle = (i / TOTAL_RIDERS) * Math.PI * 2;
      const radiusDeg = 0.002 + rng() * 0.02; // ~0.2km to ~2.5km around hub
      const lat = HUB.lat + Math.sin(angle) * radiusDeg;
      const lng = HUB.lng + Math.cos(angle) * radiusDeg;

      const rider = await Rider.create({
        user: user._id,
        status: RiderStatus.AVAILABLE,
        capacity: RIDER_CAPACITY,
        activeOrders: 0,
      });
      createdRiderIds.push(rider._id);
      const headingRad = angle + (Math.PI / 2) + (rng() - 0.5) * 0.6;
      const speedKmh = 15 + rng() * 15; // realistic 15–30 km/h urban delivery speed
      riders.push({
        id: rider._id.toString(),
        token: generateToken(user),
        lat: Number(lat.toFixed(6)),
        lng: Number(lng.toFixed(6)),
        headingRad,
        speedKmh,
      });
    }

    // Initial live location ping via real HTTP API so Redis GEO + lastSeen are seeded cleanly.
    await runWithConcurrency(riders, 20, async (r) => {
      await trackedFetch("POST /api/riders/:id/location", `/api/riders/${r.id}/location`, {
        method: "POST",
        token: r.token,
        body: { latitude: r.lat, longitude: r.lng },
      });
    });

    console.log(
      `[load-test] Seeded ${riders.length} riders, ${restaurants.length} restaurants, ${customers.length} customers`
    );

    const startTime = Date.now();
    let workloadDone = false;
    const ignoredFirstOffers = new Set();
    const scheduledDeliveries = new Map(); // orderId -> { deliverAt, riderToken }
    const memTimer = setInterval(() => metrics.sampleMemory(), 2000);

    // Background rider location refresher every 25s (moves every rider deterministically & keeps lastSeen < 60s).
    const movedRiderIds = new Set();
    let totalMovementUpdates = 0;
    let totalStepMeters = 0;
    let maxStepMeters = 0;

    const pingTimer = setInterval(() => {
      if (workloadDone) return;
      runWithConcurrency(riders, 15, async (r) => {
        const move = advanceRiderPosition(r, PING_INTERVAL_SECONDS, HUB);
        if (move.stepMeters > 0) {
          movedRiderIds.add(r.id);
          totalMovementUpdates += 1;
          totalStepMeters += move.stepMeters;
          maxStepMeters = Math.max(maxStepMeters, move.stepMeters);
        }
        await trackedFetch("POST /api/riders/:id/location", `/api/riders/${r.id}/location`, {
          method: "POST",
          token: r.token,
          body: { latitude: r.lat, longitude: r.lng },
        });
      }).catch(() => {});
    }, PING_INTERVAL_SECONDS * 1000);

    // Background rider offer poller & delivery simulator (exercises real HTTP accept, expiry, and capacity recycling).
    const riderLoopPromise = (async () => {
      while (!workloadDone) {
        // Complete any due deliveries first to recycle rider capacity.
        const now = Date.now();
        const due = [];
        for (const [orderId, info] of scheduledDeliveries.entries()) {
          if (now >= info.deliverAt) {
            due.push({ orderId, riderToken: info.riderToken });
            scheduledDeliveries.delete(orderId);
          }
        }
        if (due.length > 0) {
          await runWithConcurrency(due, 10, async ({ orderId, riderToken }) => {
            const p = await trackedFetch("POST /api/orders/:id/status (PICKED_UP)", `/api/orders/${orderId}/status`, {
              method: "POST",
              token: riderToken,
              body: { status: OrderStatus.PICKED_UP },
            });
            if (p.status === 200) {
              await trackedFetch("POST /api/orders/:id/status (DELIVERED)", `/api/orders/${orderId}/status`, {
                method: "POST",
                token: riderToken,
                body: { status: OrderStatus.DELIVERED },
              });
            }
          });
        }

        // Poll a rotating slice of riders for pending offers.
        await runWithConcurrency(riders, 15, async (r) => {
          const offersRes = await trackedFetch(
            "GET /api/riders/:id/offers",
            `/api/riders/${r.id}/offers?status=PENDING`,
            { token: r.token }
          );
          if (offersRes.status !== 200 || !Array.isArray(offersRes.body.offers)) return;

          for (const offer of offersRes.body.offers) {
            const offerId = offer._id || offer.id;
            // Intentionally skip ~12% of attempt-1 offers to trigger real 30s expiry + retry fallback.
            if (offer.attemptNumber === 1 && !ignoredFirstOffers.has(offerId)) {
              const hash = offerId.charCodeAt(offerId.length - 1) % 100;
              if (hash < 12) {
                ignoredFirstOffers.add(offerId);
                metrics.intentionalExpiries += 1;
                continue;
              }
            } else if (ignoredFirstOffers.has(offerId)) {
              continue;
            }

            const acceptRes = await trackedFetch(
              "POST /api/riders/:id/offers/:offerId/accept",
              `/api/riders/${r.id}/offers/${offerId}/accept`,
              { method: "POST", token: r.token }
            );
            if (acceptRes.status === 200 && acceptRes.body?.order?.id) {
              const orderId = acceptRes.body.order.id;
              if (!scheduledDeliveries.has(orderId)) {
                scheduledDeliveries.set(orderId, {
                  deliverAt: Date.now() + 4000 + Math.floor(rng() * 4000),
                  riderToken: r.token,
                });
              }
            }
          }
        });

        await new Promise((r) => setTimeout(r, 1000));
      }
    })();

    // 5. Order producer: 300 distinct orders paced evenly across 120 seconds (plus 15 duplicate retries).
    const intervalMs = WORKLOAD_DURATION_MS / TOTAL_ORDERS; // 400ms per order (~2.5 orders/sec)
    const orderPromises = [];
    let createdCount = 0;

    for (let i = 0; i < TOTAL_ORDERS; i++) {
      const targetTime = startTime + Math.floor(i * intervalMs);
      const waitMs = targetTime - Date.now();
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));

      const customer = customers[i % customers.length];
      const restaurant = restaurants[i % restaurants.length];
      const amount = 150 + (i % 10) * 25;
      const idemKey = `lt-${RUN_ID}-order-${i}`;
      const eventId = `evt-${RUN_ID}-${i}`;

      const task = (async () => {
        const orderRes = await trackedFetch("POST /api/orders", "/api/orders", {
          method: "POST",
          token: customer.token,
          headers: { "Idempotency-Key": idemKey },
          body: {
            restaurantId: restaurant.id,
            items: [{ name: `Load Meal ${i}`, quantity: 1, price: amount }],
            pickupLocation: { latitude: HUB.lat, longitude: HUB.lng },
          },
        });
        if (orderRes.status !== 201 || !orderRes.body?.order?.id) return;

        const orderId = orderRes.body.order.id;
        createdOrderIds.push(orderId);
        createdCount += 1;

        // Every 20th order, send a duplicate Idempotency-Key retry.
        if (i % 20 === 0) {
          metrics.duplicateOrderRetries += 1;
          await trackedFetch("POST /api/orders (dup retry)", "/api/orders", {
            method: "POST",
            token: customer.token,
            headers: { "Idempotency-Key": idemKey },
            body: {
              restaurantId: restaurant.id,
              items: [{ name: `Load Meal ${i}`, quantity: 1, price: amount }],
              pickupLocation: { latitude: HUB.lat, longitude: HUB.lng },
            },
          });
        }

        const webhookBody = JSON.stringify({
          id: eventId,
          type: "payment.succeeded",
          data: { order_id: orderId, amount },
        });
        const payRes = await trackedFetch("POST /api/payments/webhook", "/api/payments/webhook", {
          method: "POST",
          headers: { "X-Signature": signWebhook(webhookBody) },
          body: webhookBody,
        });
        if (payRes.status !== 200) return;

        // Every 20th order, replay identical payment webhook.
        if (i % 20 === 0) {
          metrics.duplicateWebhookRetries += 1;
          await trackedFetch("POST /api/payments/webhook (replay)", "/api/payments/webhook", {
            method: "POST",
            headers: { "X-Signature": signWebhook(webhookBody) },
            body: webhookBody,
          });
        }

        const accRes = await trackedFetch(
          "POST /api/orders/:id/status (ACCEPTED)",
          `/api/orders/${orderId}/status`,
          { method: "POST", token: restaurant.token, body: { status: OrderStatus.ACCEPTED } }
        );
        if (accRes.status !== 200) return;

        await trackedFetch(
          "POST /api/orders/:id/status (READY)",
          `/api/orders/${orderId}/status`,
          { method: "POST", token: restaurant.token, body: { status: OrderStatus.READY } }
        );
      })();

      orderPromises.push(task);
    }

    await Promise.all(orderPromises);
    console.log(`[load-test] Order generation done (${createdCount}/${TOTAL_ORDERS}). Draining for up to ${DRAIN_TIMEOUT_MS / 1000}s...`);

    // 6. Bounded drain window so delayed expiries, retries, and deliveries settle.
    const drainDeadline = Date.now() + DRAIN_TIMEOUT_MS;
    while (Date.now() < drainDeadline) {
      const remaining = await Order.countDocuments({
        _id: { $in: createdOrderIds },
        status: OrderStatus.READY,
        rider: null,
      });
      if (remaining === 0 && scheduledDeliveries.size === 0) break;
      await new Promise((r) => setTimeout(r, 2000));
    }

    workloadDone = true;
    clearInterval(pingTimer);
    clearInterval(memTimer);
    await riderLoopPromise;

    const totalElapsedSec = ((Date.now() - startTime) / 1000).toFixed(2);
    metrics.sampleMemory();

    // 7. Capture BullMQ job counts before shutdown.
    const jobCounts = await queue.getJobCounts("waiting", "active", "delayed", "completed", "failed");

    // 8. Verify hard MongoDB invariants directly.
    const allOrders = await Order.find({ _id: { $in: createdOrderIds } }).select(
      "_id status paymentStatus rider dispatchStatus dispatchFailureReason"
    );
    const allRiders = await Rider.find({ _id: { $in: createdRiderIds } }).select(
      "_id status capacity activeOrders"
    );
    const allOffers = await RiderOffer.find({ order: { $in: createdOrderIds } }).select(
      "_id order rider status attemptNumber"
    );

    const pendingByOrder = new Map();
    const acceptedByOrder = new Map();
    let offerAcceptedCount = 0;
    let offerExpiredCount = 0;
    let offerPendingCount = 0;

    for (const o of allOffers) {
      const oid = o.order.toString();
      if (o.status === OfferStatus.PENDING) {
        offerPendingCount += 1;
        pendingByOrder.set(oid, (pendingByOrder.get(oid) || 0) + 1);
      } else if (o.status === OfferStatus.ACCEPTED) {
        offerAcceptedCount += 1;
        acceptedByOrder.set(oid, (acceptedByOrder.get(oid) || 0) + 1);
      } else if (o.status === OfferStatus.EXPIRED) {
        offerExpiredCount += 1;
      }
    }

    const ordersWithMultiplePending = [...pendingByOrder.values()].filter((c) => c > 1).length;
    const ordersWithMultipleAccepted = [...acceptedByOrder.values()].filter((c) => c > 1).length;

    const riderCapacityViolations = [];
    const riderActiveMismatches = [];
    const capacityHistogram = {};
    let maxRiderActiveOrders = 0;

    for (const r of allRiders) {
      maxRiderActiveOrders = Math.max(maxRiderActiveOrders, r.activeOrders);
      capacityHistogram[r.activeOrders] = (capacityHistogram[r.activeOrders] || 0) + 1;
      if (r.activeOrders > Math.min(r.capacity, RIDER_CAPACITY)) {
        riderCapacityViolations.push({ riderId: r._id.toString(), activeOrders: r.activeOrders, capacity: r.capacity });
      }
      const actualActive = await Order.countDocuments({
        rider: r._id,
        status: { $in: [OrderStatus.ACCEPTED, OrderStatus.READY, OrderStatus.PICKED_UP] },
      });
      if (r.activeOrders !== actualActive) {
        riderActiveMismatches.push({ riderId: r._id.toString(), stored: r.activeOrders, actual: actualActive });
      }
    }

    const statusCounts = {};
    const dispatchCounts = {};
    const unassignedReasons = {};
    let unassignedCount = 0;
    let deliveredCount = 0;
    let assignedOrDeliveredCount = 0;

    for (const ord of allOrders) {
      statusCounts[ord.status] = (statusCounts[ord.status] || 0) + 1;
      dispatchCounts[ord.dispatchStatus] = (dispatchCounts[ord.dispatchStatus] || 0) + 1;
      if (ord.status === OrderStatus.DELIVERED) deliveredCount += 1;
      if (ord.rider) {
        assignedOrDeliveredCount += 1;
      } else {
        unassignedCount += 1;
        const key = `${ord.dispatchStatus}:${ord.dispatchFailureReason || "none"}`;
        unassignedReasons[key] = (unassignedReasons[key] || 0) + 1;
      }
    }

    const duplicatePaymentEvents = await PaymentWebhookEvent.countDocuments({
      status: "PROCESSED",
      eventId: { $regex: `^evt-${RUN_ID}-` },
    });

    const report = {
      runId: RUN_ID,
      elapsedSeconds: Number(totalElapsedSec),
      workload: {
        riders: TOTAL_RIDERS,
        riderCapacity: RIDER_CAPACITY,
        restaurants: TOTAL_RESTAURANTS,
        customers: TOTAL_CUSTOMERS,
        targetOrders: TOTAL_ORDERS,
        ordersCreatedInDb: allOrders.length,
        duplicateOrderRetries: metrics.duplicateOrderRetries,
        duplicateWebhookRetries: metrics.duplicateWebhookRetries,
        intentionalExpiries: metrics.intentionalExpiries,
      },
      http: {
        totalRequests: metrics.totalRequests,
        totalSuccess: metrics.totalSuccess,
        total4xx: metrics.total4xx,
        total5xx: metrics.total5xx,
        totalNetworkErr: metrics.totalNetworkErr,
        rps: Number((metrics.totalRequests / Number(totalElapsedSec)).toFixed(2)),
        endpoints: metrics.summarizeEndpoints(),
      },
      dispatch: {
        assignedOrDeliveredCount,
        deliveredCount,
        unassignedCount,
        statusCounts,
        dispatchCounts,
        unassignedReasons,
        offers: {
          total: allOffers.length,
          accepted: offerAcceptedCount,
          expired: offerExpiredCount,
          pending: offerPendingCount,
        },
        bullmqJobCounts: jobCounts,
        workerJobCompleted: metrics.workerJobCompleted,
        workerJobFailed: metrics.workerJobFailed,
        workerErrors: metrics.workerErrors,
      },
      invariants: {
        ordersCreatedMatchesTarget: allOrders.length === TOTAL_ORDERS,
        ordersWithMultiplePending,
        ordersWithMultipleAccepted,
        doubleAssignments: ordersWithMultipleAccepted,
        maxRiderActiveOrders,
        riderCapacityViolations: riderCapacityViolations.length,
        riderActiveMismatches: riderActiveMismatches.length,
        riderActiveMismatchDetails: riderActiveMismatches.slice(0, 10),
        processedPaymentEvents: duplicatePaymentEvents,
        capacityHistogram,
      },
      resources: {
        runnerPeakRssMb: Number(metrics.peakRssMb.toFixed(2)),
        runnerPeakHeapMb: Number(metrics.peakHeapMb.toFixed(2)),
      },
      movement: {
        movingRiders: movedRiderIds.size,
        totalMovementUpdates,
        avgStepMeters:
          totalMovementUpdates > 0
            ? Number((totalStepMeters / totalMovementUpdates).toFixed(2))
            : 0,
        maxStepMeters: Number(maxStepMeters.toFixed(2)),
      },
    };

    console.log("=== BASELINE_LOAD_TEST_REPORT ===");
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await stopProcess(workerProc);
    await stopProcess(apiProc);
    if (queue) {
      await queue.close().catch(() => {});
    }
    if (redisClient?.isOpen) {
      // Safety check: ONLY clean isolated DB 15, NEVER FLUSHALL.
      await redisClient.flushDb().catch(() => {});
      await redisClient.quit().catch(() => {});
    }
    if (mongoose.connection.readyState === 1 && mongoose.connection.name === LOAD_MONGODB_DB) {
      await Order.deleteMany({ _id: { $in: createdOrderIds } }).catch(() => {});
      await RiderOffer.deleteMany({ order: { $in: createdOrderIds } }).catch(() => {});
      await DispatchOutbox.deleteMany({ order: { $in: createdOrderIds } }).catch(() => {});
      await PaymentWebhookEvent.deleteMany({ eventId: { $regex: `^evt-${RUN_ID}-` } }).catch(() => {});
      await Rider.deleteMany({ _id: { $in: createdRiderIds } }).catch(() => {});
      await User.deleteMany({ _id: { $in: createdUserIds } }).catch(() => {});
      await mongoose.disconnect().catch(() => {});
    }
  }
}

if (process.argv[1] && process.argv[1].endsWith("load-test.js")) {
  main().catch((err) => {
    console.error("[load-test] FATAL:", err);
    process.exit(1);
  });
}
