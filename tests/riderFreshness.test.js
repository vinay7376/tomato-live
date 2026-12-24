import { describe, expect, it, vi } from "vitest";
import {
  filterOnlineRiderCandidates,
  isRiderOnline,
} from "../src/services/riderLocation.service.js";

describe("Phase 4 Step 5: Online / offline rider freshness detection", () => {
  const now = new Date("2026-12-24T15:00:00.000Z");

  it("treats a rider who pinged within 60 seconds as online", () => {
    const thirtySecondsAgo = new Date(now.getTime() - 30_000);
    expect(isRiderOnline(thirtySecondsAgo, { now, thresholdSeconds: 60 })).toBe(true);
  });

  it("treats a rider exactly at the 60-second threshold as online", () => {
    const exactlySixtySecondsAgo = new Date(now.getTime() - 60_000);
    expect(isRiderOnline(exactlySixtySecondsAgo, { now, thresholdSeconds: 60 })).toBe(true);
  });

  it("treats a rider older than 60 seconds as offline", () => {
    const sixtyOneSecondsAgo = new Date(now.getTime() - 61_000);
    expect(isRiderOnline(sixtyOneSecondsAgo, { now, thresholdSeconds: 60 })).toBe(false);
  });

  it("treats missing or invalid timestamps as offline", () => {
    expect(isRiderOnline(null, { now })).toBe(false);
    expect(isRiderOnline(undefined, { now })).toBe(false);
    expect(isRiderOnline("not-a-timestamp", { now })).toBe(false);
  });

  it("filters out stale and missing-timestamp Redis GEO entries", async () => {
    const store = new Map([
      ["rider:lastSeen:fresh", new Date(now.getTime() - 15_000).toISOString()],
      ["rider:lastSeen:stale", new Date(now.getTime() - 120_000).toISOString()],
    ]);

    const redis = {
      isOpen: true,
      get: vi.fn((key) => Promise.resolve(store.get(key) ?? null)),
    };

    const result = await filterOnlineRiderCandidates(
      [
        { riderId: "fresh", distanceKm: 0.5 },
        { riderId: "stale", distanceKm: 0.2 },
        { riderId: "missing", distanceKm: 0.1 },
      ],
      { now, thresholdSeconds: 60, redis }
    );

    expect(result).toHaveLength(1);
    expect(result[0].riderId).toBe("fresh");
    expect(result[0].distanceKm).toBe(0.5);
  });
});
