import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/app.js";
import { setRedisClient } from "../src/config/redis.js";
import { Rider } from "../src/models/Rider.model.js";
import { User, UserRole } from "../src/models/User.model.js";
import { createEvaluationActors } from "../src/services/eval.service.js";
import { generateToken } from "../src/utils/jwt.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_eval_actors_test";
const TEST_JWT_SECRET = "test-jwt-secret-eval-actors";

describe("Phase 7: POST /api/eval/actors (Evaluation Hooks)", () => {
  const originalSecret = process.env.JWT_SECRET;
  const originalFlag = process.env.ENABLE_EVAL_ENDPOINT;
  let mockRedis;

  beforeAll(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    await mongoose.connect(TEST_MONGODB_URI);
    await Promise.all([User.init(), Rider.init()]);
  });

  beforeEach(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    await Promise.all([User.deleteMany({}), Rider.deleteMany({})]);
    mockRedis = {
      isOpen: true,
      geoAdd: vi.fn().mockResolvedValue(1),
      set: vi.fn().mockResolvedValue("OK"),
      zRem: vi.fn().mockResolvedValue(1),
      del: vi.fn().mockResolvedValue(1),
    };
    setRedisClient(mockRedis);
  });

  afterAll(async () => {
    setRedisClient(null);
    process.env.JWT_SECRET = originalSecret;
    process.env.ENABLE_EVAL_ENDPOINT = originalFlag;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("blocks POST /api/eval/actors with 404 EVAL_DISABLED when ENABLE_EVAL_ENDPOINT is false", async () => {
    process.env.ENABLE_EVAL_ENDPOINT = "false";

    const res = await request(app).post("/api/eval/actors").send({
      riders: 2,
      restaurants: 1,
      customers: 3,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe("EVAL_DISABLED");
    expect(await User.countDocuments({})).toBe(0);
  });

  it("creates real actors with hashed passwords, GeoJSON [lng, lat], Redis GEO seeding, and working JWTs", async () => {
    process.env.ENABLE_EVAL_ENDPOINT = "true";

    const res = await request(app).post("/api/eval/actors").send({
      riders: 2,
      restaurants: 1,
      customers: 3,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });

    expect(res.status).toBe(201);
    expect(res.body.riders).toHaveLength(2);
    expect(res.body.restaurants).toHaveLength(1);
    expect(res.body.customers).toHaveLength(3);

    // Verify exact shape and no password/hash exposure
    for (const r of res.body.riders) {
      expect(typeof r.id).toBe("string");
      expect(typeof r.token).toBe("string");
      expect(r.capacity).toBe(2);
      expect(r.password).toBeUndefined();
    }

    // Verify GeoJSON [longitude, latitude] ordering in MongoDB and Redis GEO seeding
    const dbRider = await Rider.findById(res.body.riders[0].id);
    expect(dbRider).not.toBeNull();
    expect(dbRider.currentLocation.type).toBe("Point");
    expect(dbRider.currentLocation.coordinates).toEqual([77.5946, 12.9716]);
    expect(mockRedis.geoAdd).toHaveBeenCalledTimes(2);

    // Verify returned JWTs authenticate cleanly against existing APIs
    const custToken = res.body.customers[0].token;
    const meRes = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${custToken}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user.role).toBe(UserRole.CUSTOMER);
    expect(meRes.body.user.password).toBeUndefined();

    // Verify customer token can place a real order targeting the seeded restaurant
    const orderRes = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${custToken}`)
      .send({
        restaurantId: res.body.restaurants[0].id,
        items: [{ name: "Test Meal", quantity: 1, price: 150 }],
      });
    expect(orderRes.status).toBe(201);
    expect(orderRes.body.order.totalAmount).toBe(150);
  });

  it("rejects invalid counts and out-of-range coordinates with 400", async () => {
    process.env.ENABLE_EVAL_ENDPOINT = "true";

    const badCount = await request(app).post("/api/eval/actors").send({
      riders: -1,
      rider_capacity: 2,
    });
    expect(badCount.status).toBe(400);
    expect(badCount.body.code).toBe("VALIDATION_ERROR");

    const badCoords = await request(app).post("/api/eval/actors").send({
      riders: 1,
      near: { lat: 95, lng: 77.59 },
    });
    expect(badCoords.status).toBe(400);
    expect(badCoords.body.code).toBe("VALIDATION_ERROR");
  });

  it("cleans up partially created MongoDB and Redis records on mid-batch failure", async () => {
    const failingRedis = {
      isOpen: true,
      geoAdd: vi
        .fn()
        .mockResolvedValueOnce(1)
        .mockRejectedValueOnce(new Error("Redis write failed")),
      set: vi.fn().mockResolvedValue("OK"),
      zRem: vi.fn().mockResolvedValue(1),
      del: vi.fn().mockResolvedValue(1),
    };

    await expect(
      createEvaluationActors({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
        redis: failingRedis,
      })
    ).rejects.toThrow("Redis write failed");

    // Partial records must be cleaned up!
    expect(await User.countDocuments({})).toBe(0);
    expect(await Rider.countDocuments({})).toBe(0);
    expect(failingRedis.zRem).toHaveBeenCalledTimes(1);
    expect(failingRedis.del).toHaveBeenCalledTimes(1);
  });

  it("preserves backward compatibility on legacy POST /api/eval (admin-only JWT)", async () => {
    const customer = await User.create({
      name: "Legacy Cust",
      email: "legacy@example.com",
      password: "hash",
      role: UserRole.CUSTOMER,
    });
    const custToken = generateToken(customer);

    expect((await request(app).post("/api/eval").send({ actorType: "x", actorId: "1", action: "a" })).status).toBe(401);
    expect(
      (
        await request(app)
          .post("/api/eval")
          .set("Authorization", `Bearer ${custToken}`)
          .send({ actorType: "x", actorId: "1", action: "a" })
      ).status
    ).toBe(403);
  });
});
