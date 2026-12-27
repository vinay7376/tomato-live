/**
 * Standalone BullMQ Dispatch Worker Process.
 * Run separately from the HTTP API server via: `npm run worker`.
 * @module workers/dispatch.worker
 */

import "dotenv/config";
import mongoose from "mongoose";
import { Worker } from "bullmq";
import {
  DISPATCH_JOB_NAMES,
  DISPATCH_QUEUE_NAME,
  getBullMQConnectionOptions,
} from "../config/dispatch.config.js";
import { connectRedis, disconnectRedis } from "../config/redis.js";
import { validateProductionEnv } from "../config/env.config.js";
import { closeDispatchQueue } from "../queues/dispatch.queue.js";
import {
  processDispatchJob,
  processOfferExpiryJob,
  publishPendingDispatchEvents,
  reconcileDispatchBatches,
  reconcileMissingDispatchOutbox,
  reconcileRiderCapacity,
} from "../services/dispatch.service.js";

const isProduction = process.env.NODE_ENV === "production";
const MONGODB_URI = isProduction
  ? process.env.MONGODB_URI
  : process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/tomato-live";
const REDIS_URL = isProduction
  ? process.env.REDIS_URL
  : process.env.REDIS_URL || "redis://127.0.0.1:6379";

let workerInstance = null;
let outboxTimer = null;
let shuttingDown = false;

/**
 * Handles an individual BullMQ job from the order-dispatch queue.
 * @param {import("bullmq").Job} job
 */
export async function handleDispatchWorkerJob(job) {
  if (job.name === DISPATCH_JOB_NAMES.DISPATCH_ORDER) {
    return processDispatchJob(job.data.orderId);
  }

  if (job.name === DISPATCH_JOB_NAMES.EXPIRE_OFFER) {
    return processOfferExpiryJob(job.data.offerId);
  }

  throw new Error(`Unknown dispatch job name: ${job.name}`);
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Worker received ${signal}. Shutting down gracefully...`);

  if (outboxTimer) clearInterval(outboxTimer);
  if (workerInstance) await workerInstance.close().catch((err) => console.error(err.message));
  await closeDispatchQueue().catch((err) => console.error(err.message));
  await disconnectRedis().catch((err) => console.error(err.message));
  await mongoose.disconnect().catch((err) => console.error(err.message));
  process.exit(0);
}

async function startWorker() {
  validateProductionEnv({ role: "worker" });

  await mongoose.connect(MONGODB_URI);
  console.log("Worker MongoDB connected");

  try {
    await connectRedis(REDIS_URL);
    console.log("Worker Redis GEO client connected");
  } catch (err) {
    await mongoose.disconnect().catch(() => {});
    throw err;
  }

  workerInstance = new Worker(DISPATCH_QUEUE_NAME, handleDispatchWorkerJob, {
    connection: getBullMQConnectionOptions(),
    concurrency: 5,
  });

  workerInstance.on("completed", (job, result) => {
    console.log(`Job ${job.name} (${job.id}) completed:`, result);
  });

  workerInstance.on("failed", (job, err) => {
    console.error(`Job ${job?.name} (${job?.id}) failed:`, err.message);
  });

  // Periodically reconcile stale batches, orphaned READY orders, retry pending outbox events,
  // and reclaim rider capacity leaked by hard process crashes.
  outboxTimer = setInterval(() => {
    reconcileDispatchBatches({ limit: 25 })
      .then(() => reconcileMissingDispatchOutbox({ limit: 25 }))
      .then(() => publishPendingDispatchEvents({ limit: 25 }))
      .then(() => reconcileRiderCapacity({ limit: 50 }))
      .catch((err) => console.error("Dispatch reconciliation error:", err.message));
  }, 5000);

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  console.log(`Dispatch worker listening on queue "${DISPATCH_QUEUE_NAME}"`);
}

// Run only when executed directly via `node src/workers/dispatch.worker.js`.
if (process.argv[1] && process.argv[1].endsWith("dispatch.worker.js")) {
  startWorker().catch((err) => {
    console.error("Dispatch worker failed to start:", err.message);
    process.exit(1);
  });
}
