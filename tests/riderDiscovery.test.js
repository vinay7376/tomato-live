import mongoose from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Rider, RiderStatus } from "../src/models/Rider.model.js";
import { discoverNearbyEligibleRiders } from "../src/services/riderLocation.service.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_rider_discovery_test";

describe("Phase 4 Step 6: Nearby rider discovery (real MongoDB + mocked Redis)", () => {
  const now = new Date("2026-12-24T15:00:00.000Z");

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

  it("returns only fresh, existing, non-offline riders sorted by distance", async () => {
    const activeNear = await Rider.create({
      user: new mongoose.Types.ObjectId(),
      status: RiderStatus.AVAILABLE,
      currentLocation: { type: "Point", coordinates: [77.595, 12.972] },
      lastLocationUpdate: new Date(now.getTime() - 10_000),
    });
    const activeFar = await Rider.create({
      user: new mongoose.Types.ObjectId(),
      status: RiderStatus.AVAILABLE,
      currentLocation: { type: "Point", coordinates: [77.61, 12.98] },
      lastLocationUpdate: new Date(now.getTime() - 20_000),
    });
    const staleRider = await Rider.create({
      user: new mongoose.Types.ObjectId(),
      status: RiderStatus.AVAILABLE,
      currentLocation: { type: "Point", coordinates: [77.594, 12.971] },
      lastLocationUpdate: new Date(now.getTime() - 120_000),
    });
    const offlineRider = await Rider.create({
      user: new mongoose.Types.ObjectId(),
      status: RiderStatus.OFFLINE,
      currentLocation: { type: "Point", coordinates: [77.5945, 12.9715] },
      lastLocationUpdate: new Date(now.getTime() - 5_000),
    });
    const deletedRiderId = new mongoose.Types.ObjectId().toString();

    const lastSeenMap = new Map([
      [`rider:lastSeen:${activeNear._id}`, new Date(now.getTime() - 10_000).toISOString()],
      [`rider:lastSeen:${activeFar._id}`, new Date(now.getTime() - 20_000).toISOString()],
      [`rider:lastSeen:${staleRider._id}`, new Date(now.getTime() - 120_000).toISOString()],
      [`rider:lastSeen:${offlineRider._id}`, new Date(now.getTime() - 5_000).toISOString()],
      [`rider:lastSeen:${deletedRiderId}`, new Date(now.getTime() - 5_000).toISOString()],
    ]);

    const redis = {
      isOpen: true,
      geoSearchWith: vi.fn().mockResolvedValue([
        { member: deletedRiderId, distance: "0.1" },
        { member: staleRider._id.toString(), distance: "0.2" },
        { member: offlineRider._id.toString(), distance: "0.3" },
        { member: activeNear._id.toString(), distance: "0.7" },
        { member: activeFar._id.toString(), distance: "2.4" },
      ]),
      get: vi.fn((key) => Promise.resolve(lastSeenMap.get(key) ?? null)),
    };

    const result = await discoverNearbyEligibleRiders({
      latitude: 12.9716,
      longitude: 77.5946,
      radiusKm: 5,
      now,
      thresholdSeconds: 60,
      redis,
    });

    expect(result.map((r) => ({ id: r.riderId, distanceKm: r.distanceKm }))).toEqual([
      { id: activeNear._id.toString(), distanceKm: 0.7 },
      { id: activeFar._id.toString(), distanceKm: 2.4 },
    ]);
  });

  it("returns an empty array when no candidates are within radius", async () => {
    const redis = {
      isOpen: true,
      geoSearchWith: vi.fn().mockResolvedValue([]),
      get: vi.fn(),
    };

    const result = await discoverNearbyEligibleRiders({
      latitude: 12.9716,
      longitude: 77.5946,
      radiusKm: 2,
      now,
      redis,
    });

    expect(result).toEqual([]);
    expect(redis.get).not.toHaveBeenCalled();
  });

  it("fails explicitly with 503 when Redis is unavailable", async () => {
    await expect(
      discoverNearbyEligibleRiders({
        latitude: 12.9716,
        longitude: 77.5946,
        redis: { isOpen: false },
      })
    ).rejects.toMatchObject({
      statusCode: 503,
      code: "REDIS_UNAVAILABLE",
    });
  });
});
