import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_JOB_OPTIONS,
  DISPATCH_JOB_NAMES,
  getBullMQConnectionOptions,
  getDispatchSearchRadiusKm,
  getMaxActiveOrdersPerRider,
  getOfferTimeoutSeconds,
} from "../src/config/dispatch.config.js";
import {
  enqueueOfferExpiry,
  enqueueOrderDispatch,
} from "../src/queues/dispatch.queue.js";

describe("Phase 5 Step 1: BullMQ dispatch queue configuration", () => {
  it("parses BullMQ Redis connection options with maxRetriesPerRequest: null", () => {
    const opts = getBullMQConnectionOptions("redis://user:pass@localhost:6380/2");
    expect(opts).toEqual({
      host: "localhost",
      port: 6380,
      username: "user",
      password: "pass",
      db: 2,
      maxRetriesPerRequest: null,
    });
  });

  it("provides sensible configurable defaults", () => {
    expect(getOfferTimeoutSeconds()).toBe(30);
    expect(getMaxActiveOrdersPerRider()).toBe(2);
    expect(getDispatchSearchRadiusKm()).toBe(5);
    expect(DEFAULT_JOB_OPTIONS.attempts).toBe(3);
  });

  it("enqueues idempotent dispatch jobs keyed by orderId", async () => {
    const mockQueue = { add: vi.fn().mockResolvedValue({ id: "dispatch-abc" }) };
    await enqueueOrderDispatch("abc", { queue: mockQueue });

    expect(mockQueue.add).toHaveBeenCalledWith(
      DISPATCH_JOB_NAMES.DISPATCH_ORDER,
      { orderId: "abc" },
      expect.objectContaining({ jobId: "dispatch-abc", attempts: 3 })
    );
  });

  it("schedules delayed offer expiry jobs keyed by offerId", async () => {
    const mockQueue = { add: vi.fn().mockResolvedValue({ id: "expire-offer-xyz" }) };
    await enqueueOfferExpiry("xyz", 30_000, { queue: mockQueue });

    expect(mockQueue.add).toHaveBeenCalledWith(
      DISPATCH_JOB_NAMES.EXPIRE_OFFER,
      { offerId: "xyz" },
      expect.objectContaining({ jobId: "expire-offer-xyz", delay: 30_000 })
    );
  });
});
