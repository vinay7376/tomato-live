import { describe, expect, it, vi } from "vitest";
import {
  RIDER_GEO_KEY,
  findNearbyRiderCandidates,
  getDefaultSearchRadiusKm,
  getOfflineThresholdSeconds,
  getRiderLastSeen,
  removeRiderLocationGeo,
  riderLastSeenKey,
  updateRiderLocationGeo,
} from "../src/services/riderLocation.service.js";

function createMockRedis(overrides = {}) {
  return {
    isOpen: true,
    geoAdd: vi.fn().mockResolvedValue(1),
    geoSearchWith: vi.fn().mockResolvedValue([]),
    set: vi.fn().mockResolvedValue("OK"),
    get: vi.fn().mockResolvedValue(null),
    zRem: vi.fn().mockResolvedValue(1),
    del: vi.fn().mockResolvedValue(1),
    ...overrides,
  };
}

describe("Phase 4 Step 2: Redis GEO location service (mocked Redis client)", () => {
  it("uses centralized Redis key conventions and sensible defaults", () => {
    expect(RIDER_GEO_KEY).toBe("riders:geo");
    expect(riderLastSeenKey("rider-1")).toBe("rider:lastSeen:rider-1");
    expect(getOfflineThresholdSeconds()).toBe(60);
    expect(getDefaultSearchRadiusKm()).toBe(5);
  });

  it("updates rider GEO location and UTC last-seen timestamp", async () => {
    const redis = createMockRedis();
    const now = new Date("2026-12-24T15:00:00.000Z");

    const result = await updateRiderLocationGeo("r1", 77.5946, 12.9716, {
      timestamp: now,
      redis,
    });

    expect(redis.geoAdd).toHaveBeenCalledWith("riders:geo", {
      longitude: 77.5946,
      latitude: 12.9716,
      member: "r1",
    });
    expect(redis.set).toHaveBeenCalledWith("rider:lastSeen:r1", "2026-12-24T15:00:00.000Z");
    expect(result).toEqual({
      riderId: "r1",
      longitude: 77.5946,
      latitude: 12.9716,
      lastSeen: "2026-12-24T15:00:00.000Z",
    });
  });

  it("finds nearby rider candidates sorted ascending with numeric distances", async () => {
    const redis = createMockRedis({
      geoSearchWith: vi.fn().mockResolvedValue([
        { member: "r-near", distance: "0.8" },
        { member: "r-far", distance: "3.2" },
      ]),
    });

    const candidates = await findNearbyRiderCandidates(77.5946, 12.9716, {
      radiusKm: 4,
      redis,
    });

    expect(redis.geoSearchWith).toHaveBeenCalledWith(
      "riders:geo",
      { longitude: 77.5946, latitude: 12.9716 },
      { radius: 4, unit: "km" },
      ["WITHDIST"],
      { SORT: "ASC", COUNT: 50 }
    );
    expect(candidates).toEqual([
      { riderId: "r-near", distanceKm: 0.8 },
      { riderId: "r-far", distanceKm: 3.2 },
    ]);
  });

  it("removes rider from GEO index and deletes last-seen timestamp", async () => {
    const redis = createMockRedis();
    await removeRiderLocationGeo("r1", { redis });

    expect(redis.zRem).toHaveBeenCalledWith("riders:geo", "r1");
    expect(redis.del).toHaveBeenCalledWith("rider:lastSeen:r1");
  });

  it("retrieves valid last-seen timestamps and returns null for missing/invalid values", async () => {
    const validRedis = createMockRedis({
      get: vi.fn().mockResolvedValue("2026-12-24T15:00:00.000Z"),
    });
    const ts = await getRiderLastSeen("r1", { redis: validRedis });
    expect(ts).toBeInstanceOf(Date);
    expect(ts.toISOString()).toBe("2026-12-24T15:00:00.000Z");

    const invalidRedis = createMockRedis({
      get: vi.fn().mockResolvedValue("not-a-date"),
    });
    expect(await getRiderLastSeen("r1", { redis: invalidRedis })).toBeNull();
  });

  it("fails explicitly with 503 REDIS_UNAVAILABLE when Redis is unavailable or closed", async () => {
    await expect(
      updateRiderLocationGeo("r1", 77.59, 12.97, { redis: { isOpen: false } })
    ).rejects.toMatchObject({
      statusCode: 503,
      code: "REDIS_UNAVAILABLE",
    });

    await expect(
      findNearbyRiderCandidates(77.59, 12.97, { redis: null })
    ).rejects.toMatchObject({
      statusCode: 503,
      code: "REDIS_UNAVAILABLE",
    });
  });

  it("propagates Redis command failures instead of reporting success", async () => {
    const redis = createMockRedis({
      geoAdd: vi.fn().mockRejectedValue(new Error("ECONNRESET")),
    });

    await expect(
      updateRiderLocationGeo("r1", 77.59, 12.97, { redis })
    ).rejects.toThrow("ECONNRESET");
  });
});
