import mongoose from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import Rider, { RIDER_STATUSES, RiderStatus } from "../src/models/Rider.model.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_rider_model_test";

describe("Phase 4 Step 1: Rider location data model", () => {
  beforeAll(async () => {
    await mongoose.connect(TEST_MONGODB_URI);
    await Rider.init();
  });

  beforeEach(async () => {
    await Rider.deleteMany({});
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("defines frozen rider status enum", () => {
    expect(RIDER_STATUSES).toEqual(["available", "busy", "offline"]);
    expect(Object.isFrozen(RiderStatus)).toBe(true);
  });

  it("creates a rider without fake default coordinates and works with 2dsphere index", async () => {
    const rider = await Rider.create({
      user: new mongoose.Types.ObjectId(),
      status: RiderStatus.OFFLINE,
    });

    expect(rider.currentLocation).toBeUndefined();
    expect(rider.lastLocationUpdate).toBeNull();
    expect(rider.capacity).toBe(3);
    expect(rider.activeOrders).toBe(0);
  });

  it("stores valid GeoJSON Point coordinates [longitude, latitude] and lastLocationUpdate", async () => {
    const now = new Date();
    const rider = await Rider.create({
      user: new mongoose.Types.ObjectId(),
      status: RiderStatus.AVAILABLE,
      currentLocation: {
        type: "Point",
        coordinates: [77.5946, 12.9716],
      },
      lastLocationUpdate: now,
    });

    expect(rider.currentLocation.type).toBe("Point");
    expect(rider.currentLocation.coordinates).toEqual([77.5946, 12.9716]);
    expect(rider.lastLocationUpdate.toISOString()).toBe(now.toISOString());
  });

  it("rejects out-of-range longitude and latitude coordinates", async () => {
    await expect(
      Rider.create({
        user: new mongoose.Types.ObjectId(),
        currentLocation: { type: "Point", coordinates: [181, 12.97] },
      })
    ).rejects.toMatchObject({ name: "ValidationError" });

    await expect(
      Rider.create({
        user: new mongoose.Types.ObjectId(),
        currentLocation: { type: "Point", coordinates: [77.59, -91] },
      })
    ).rejects.toMatchObject({ name: "ValidationError" });
  });

  it("rejects malformed coordinate arrays and non-Point GeoJSON types", async () => {
    await expect(
      Rider.create({
        user: new mongoose.Types.ObjectId(),
        currentLocation: { type: "Point", coordinates: [77.59] },
      })
    ).rejects.toMatchObject({ name: "ValidationError" });

    await expect(
      Rider.create({
        user: new mongoose.Types.ObjectId(),
        currentLocation: { type: "LineString", coordinates: [77.59, 12.97] },
      })
    ).rejects.toMatchObject({ name: "ValidationError" });
  });
});
