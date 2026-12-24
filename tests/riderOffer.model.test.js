import mongoose from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import RiderOffer, { OFFER_STATUSES, OfferStatus } from "../src/models/RiderOffer.model.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_rider_offer_model_test";

describe("Phase 5 Step 4: RiderOffer model & partial unique index", () => {
  beforeAll(async () => {
    await mongoose.connect(TEST_MONGODB_URI);
    await RiderOffer.init();
  });

  beforeEach(async () => {
    await RiderOffer.deleteMany({});
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("defines frozen offer statuses", () => {
    expect(OFFER_STATUSES).toEqual(["PENDING", "ACCEPTED", "EXPIRED", "REJECTED"]);
    expect(Object.isFrozen(OfferStatus)).toBe(true);
  });

  it("prevents two simultaneously PENDING offers for the same order", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const rider1 = new mongoose.Types.ObjectId();
    const rider2 = new mongoose.Types.ObjectId();
    const expiresAt = new Date(Date.now() + 30_000);

    await RiderOffer.create({ order: orderId, rider: rider1, expiresAt, attemptNumber: 1 });

    await expect(
      RiderOffer.create({ order: orderId, rider: rider2, expiresAt, attemptNumber: 2 })
    ).rejects.toMatchObject({ code: 11000 });
  });

  it("allows a new PENDING offer for the same order once the previous offer expires/rejects", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const rider1 = new mongoose.Types.ObjectId();
    const rider2 = new mongoose.Types.ObjectId();
    const expiresAt = new Date(Date.now() + 30_000);

    const first = await RiderOffer.create({ order: orderId, rider: rider1, expiresAt, attemptNumber: 1 });
    first.status = OfferStatus.EXPIRED;
    await first.save();

    const second = await RiderOffer.create({ order: orderId, rider: rider2, expiresAt, attemptNumber: 2 });
    expect(second.status).toBe(OfferStatus.PENDING);
    expect(second.attemptNumber).toBe(2);
  });

  it("allows a single rider to hold multiple PENDING offers for different orders", async () => {
    const riderId = new mongoose.Types.ObjectId();
    const expiresAt = new Date(Date.now() + 30_000);

    const o1 = await RiderOffer.create({
      order: new mongoose.Types.ObjectId(),
      rider: riderId,
      expiresAt,
    });
    const o2 = await RiderOffer.create({
      order: new mongoose.Types.ObjectId(),
      rider: riderId,
      expiresAt,
    });

    expect(o1._id.toString()).not.toBe(o2._id.toString());
  });
});
