import mongoose from "mongoose";
import { Queue, Worker } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getBullMQConnectionOptions } from "../src/config/dispatch.config.js";
import { connectRedis, disconnectRedis } from "../src/config/redis.js";
import { Order, OrderStatus, PaymentStatus } from "../src/models/Order.model.js";
import { Rider, RiderStatus } from "../src/models/Rider.model.js";
import { OfferStatus, RiderOffer } from "../src/models/RiderOffer.model.js";
import { enqueueOrderDispatch } from "../src/queues/dispatch.queue.js";
import { processDispatchJob, processOfferExpiryJob } from "../src/services/dispatch.service.js";
import { removeRiderLocationGeo, updateRiderLocationGeo } from "../src/services/riderLocation.service.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_bullmq_real_test";
const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";
const TEST_QUEUE_NAME = `dispatch-real-test-${Date.now()}`;

describe("Phase 5 Real Infrastructure Integration: BullMQ Worker + Redis 7 + MongoDB", () => {
  let queue;
  let worker;
  let rider1;
  let rider2;
  let order;

  beforeAll(async () => {
    await mongoose.connect(TEST_MONGODB_URI);
    await Promise.all([Order.init(), Rider.init(), RiderOffer.init()]);
    await Promise.all([Order.deleteMany({}), Rider.deleteMany({}), RiderOffer.deleteMany({})]);
    await connectRedis(REDIS_URL);

    const connection = getBullMQConnectionOptions(REDIS_URL);
    queue = new Queue(TEST_QUEUE_NAME, { connection });

    worker = new Worker(
      TEST_QUEUE_NAME,
      async (job) => {
        if (job.name === "dispatch-order") {
          return processDispatchJob(job.data.orderId, {
            queue,
            timeoutSeconds: 1, // Short configurable timeout for real delayed-job verification
            radiusKm: 5,
          });
        }
        if (job.name === "expire-offer") {
          return processOfferExpiryJob(job.data.offerId, {
            queue,
            timeoutSeconds: 1,
            radiusKm: 5,
          });
        }
        return null;
      },
      { connection }
    );
  });

  afterAll(async () => {
    if (worker) await worker.close();
    if (queue) {
      await queue.obliterate({ force: true }).catch(() => {});
      await queue.close();
    }
    if (rider1) await removeRiderLocationGeo(rider1._id.toString()).catch(() => {});
    if (rider2) await removeRiderLocationGeo(rider2._id.toString()).catch(() => {});
    await disconnectRedis().catch(() => {});
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("dispatches nearest rider, expires after delayed BullMQ job, and retries next rider", async () => {
    rider1 = await Rider.create({
      user: new mongoose.Types.ObjectId(),
      status: RiderStatus.AVAILABLE,
      capacity: 2,
      currentLocation: { type: "Point", coordinates: [77.595, 12.972] },
    });
    rider2 = await Rider.create({
      user: new mongoose.Types.ObjectId(),
      status: RiderStatus.AVAILABLE,
      capacity: 2,
      currentLocation: { type: "Point", coordinates: [77.605, 12.98] },
    });

    await updateRiderLocationGeo(rider1._id.toString(), 77.595, 12.972);
    await updateRiderLocationGeo(rider2._id.toString(), 77.605, 12.98);

    order = await Order.create({
      orderNumber: `TOMO-REAL-${new mongoose.Types.ObjectId()}`,
      customer: new mongoose.Types.ObjectId(),
      restaurant: new mongoose.Types.ObjectId(),
      items: [{ name: "Real Queue Meal", quantity: 1, price: 199 }],
      totalAmount: 199,
      status: OrderStatus.READY,
      paymentStatus: PaymentStatus.PAID,
      pickupLocation: { type: "Point", coordinates: [77.5946, 12.9716] },
    });

    await enqueueOrderDispatch(order._id.toString(), { queue });

    // Wait up to 8s for initial offer (rider1) -> 1s delayed expiry -> second offer (rider2).
    let offers = [];
    for (let i = 0; i < 40; i++) {
      offers = await RiderOffer.find({ order: order._id }).sort({ attemptNumber: 1 });
      if (offers.length >= 2) break;
      await new Promise((r) => setTimeout(r, 200));
    }

    expect(offers.length).toBe(2);
    expect(offers[0].rider.toString()).toBe(rider1._id.toString());
    expect(offers[0].status).toBe(OfferStatus.EXPIRED);
    expect(offers[1].rider.toString()).toBe(rider2._id.toString());
    expect(offers[1].status).toBe(OfferStatus.PENDING);
  }, 15_000);
});
