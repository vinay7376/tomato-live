/**
 * Unit tests for deterministic rider movement in `scripts/load-test.js` (G2 simulator).
 */

import { describe, expect, it } from "vitest";
import { advanceRiderPosition } from "../scripts/load-test.js";

describe("Load-test rider movement (G2)", () => {
  it("moves riders deterministically with changing coordinates and realistic step sizes", () => {
    const hub = { lat: 12.9716, lng: 77.5946 };
    const rA = { lat: 12.975, lng: 77.598, headingRad: 0.4, speedKmh: 21.6 }; // 6 m/s -> 150m in 25s
    const rB = { ...rA };

    const m1 = advanceRiderPosition(rA, 25, hub);
    const m1Repeat = advanceRiderPosition(rB, 25, hub);

    expect(m1).toEqual(m1Repeat);
    expect(rA.lat).not.toBe(12.975);
    expect(rA.lng).not.toBe(77.598);
    expect(m1.stepMeters).toBeGreaterThan(100);
    expect(m1.stepMeters).toBeLessThan(200);

    const prevLat = rA.lat;
    const prevLng = rA.lng;
    const m2 = advanceRiderPosition(rA, 25, hub);
    expect(rA.lat !== prevLat || rA.lng !== prevLng).toBe(true);
    expect(m2.stepMeters).toBeGreaterThan(100);
    expect(m2.stepMeters).toBeLessThan(200);
  });

  it("keeps riders inside valid Earth bounds and turns back toward the hub near the boundary", () => {
    const hub = { lat: 12.9716, lng: 77.5946 };
    const boundaryRider = { lat: 13.02, lng: 77.5946, headingRad: Math.PI / 2, speedKmh: 25 };

    const res = advanceRiderPosition(boundaryRider, 25, hub, 0.035);
    expect(res.lat).toBeGreaterThanOrEqual(-90);
    expect(res.lat).toBeLessThanOrEqual(90);
    expect(res.lng).toBeGreaterThanOrEqual(-180);
    expect(res.lng).toBeLessThanOrEqual(180);
    expect(res.lat).toBeLessThan(13.02); // turned back southward toward hub
    expect(res.stepMeters).toBeLessThan(250);
  });
});
