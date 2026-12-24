/**
 * BullMQ Producer Queue for Asynchronous Order Dispatch.
 * Reuses a single Queue instance across HTTP requests and supports test overrides.
 * @module queues/dispatch.queue
 */

import { Queue } from "bullmq";
import {
  DEFAULT_JOB_OPTIONS,
  DISPATCH_JOB_NAMES,
  DISPATCH_QUEUE_NAME,
  getBullMQConnectionOptions,
} from "../config/dispatch.config.js";

let queueInstance = null;

/**
 * Returns (or lazily initializes) the singleton BullMQ dispatch Queue.
 * @param {object} [connectionOptions]
 * @returns {Queue}
 */
export function getDispatchQueue(connectionOptions) {
  if (!queueInstance) {
    queueInstance = new Queue(DISPATCH_QUEUE_NAME, {
      connection: connectionOptions || getBullMQConnectionOptions(),
      defaultJobOptions: DEFAULT_JOB_OPTIONS,
    });
  }
  return queueInstance;
}

/**
 * Overrides the dispatch queue instance (for isolated unit testing).
 * @param {Queue | object | null} customQueue
 */
export function setDispatchQueue(customQueue) {
  queueInstance = customQueue;
}

/**
 * Enqueues an idempotent order dispatch job keyed by `dispatch-<orderId>`.
 * @param {string} orderId
 * @param {object} [options]
 * @param {Queue | object} [options.queue]
 * @returns {Promise<object>}
 */
export async function enqueueOrderDispatch(orderId, { queue } = {}) {
  const targetQueue = queue || getDispatchQueue();
  const id = String(orderId);
  const jobId = `dispatch-${id}`;

  return targetQueue.add(
    DISPATCH_JOB_NAMES.DISPATCH_ORDER,
    { orderId: id },
    {
      ...DEFAULT_JOB_OPTIONS,
      jobId,
    }
  );
}

/**
 * Schedules a delayed BullMQ job to expire a pending rider offer after `delayMs`.
 * @param {string} offerId
 * @param {number} delayMs
 * @param {object} [options]
 * @param {Queue | object} [options.queue]
 * @returns {Promise<object>}
 */
export async function enqueueOfferExpiry(offerId, delayMs, { queue } = {}) {
  const targetQueue = queue || getDispatchQueue();
  const id = String(offerId);
  const jobId = `expire-offer-${id}`;

  return targetQueue.add(
    DISPATCH_JOB_NAMES.EXPIRE_OFFER,
    { offerId: id },
    {
      ...DEFAULT_JOB_OPTIONS,
      jobId,
      delay: Math.max(0, Math.floor(delayMs)),
    }
  );
}

/**
 * Gracefully closes the singleton dispatch queue if open.
 */
export async function closeDispatchQueue() {
  if (queueInstance && typeof queueInstance.close === "function") {
    await queueInstance.close();
  }
  queueInstance = null;
}
