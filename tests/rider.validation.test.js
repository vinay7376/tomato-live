import { describe, expect, it } from "vitest";
import {
  formatZodErrors,
  locationUpdateSchema,
  nearbySearchSchema,
} from "../src/utils/rider.validation.js";

describe("Phase 4 Step 3: Rider location Zod validation", () => {
  it("accepts valid latitude and longitude including boundary values", () => {
    expect(locationUpdateSchema.safeParse({ latitude: 12.9716, longitude: 77.5946 }).success).toBe(
      true
    );
    expect(locationUpdateSchema.safeParse({ latitude: -90, longitude: -180 }).success).toBe(true);
    expect(locationUpdateSchema.safeParse({ latitude: 90, longitude: 180 }).success).toBe(true);
  });

  it("strips client-supplied identity, timestamp, and status fields", () => {
    const parsed = locationUpdateSchema.safeParse({
      latitude: 12.97,
      longitude: 77.59,
      riderId: "spoofed-id",
      userId: "spoofed-user",
      lastLocationUpdate: "2020-01-01T00:00:00.000Z",
      status: "offline",
    });

    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ latitude: 12.97, longitude: 77.59 });
  });

  it("rejects out-of-range latitude and longitude", () => {
    expect(locationUpdateSchema.safeParse({ latitude: 90.1, longitude: 77.59 }).success).toBe(false);
    expect(locationUpdateSchema.safeParse({ latitude: -91, longitude: 77.59 }).success).toBe(false);
    expect(locationUpdateSchema.safeParse({ latitude: 12.97, longitude: 181 }).success).toBe(false);
    expect(locationUpdateSchema.safeParse({ latitude: 12.97, longitude: -181 }).success).toBe(false);
  });

  it("rejects NaN, Infinity, strings, null, and missing values", () => {
    for (const bad of [
      {},
      { latitude: 12.97 },
      { longitude: 77.59 },
      { latitude: "12.97", longitude: "77.59" },
      { latitude: Number.NaN, longitude: 77.59 },
      { latitude: 12.97, longitude: Number.POSITIVE_INFINITY },
      { latitude: null, longitude: 77.59 },
    ]) {
      const result = locationUpdateSchema.safeParse(bad);
      expect(result.success).toBe(false);
      expect(formatZodErrors(result.error).length).toBeGreaterThan(0);
    }
  });

  it("validates nearbySearchSchema radius bounds", () => {
    expect(nearbySearchSchema.safeParse({ latitude: 12.97, longitude: 77.59 }).success).toBe(true);
    expect(
      nearbySearchSchema.safeParse({ latitude: 12.97, longitude: 77.59, radiusKm: 10 }).success
    ).toBe(true);
    expect(
      nearbySearchSchema.safeParse({ latitude: 12.97, longitude: 77.59, radiusKm: 0 }).success
    ).toBe(false);
    expect(
      nearbySearchSchema.safeParse({ latitude: 12.97, longitude: 77.59, radiusKm: 51 }).success
    ).toBe(false);
  });
});
