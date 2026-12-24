import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/app.js";
import { setRedisClient } from "../src/config/redis.js";
import { Rider, RiderStatus } from "../src/models/Rider.model.js";
import { User, UserRole } from "../src/models/User.model.js";
import { generateToken } from "../src/utils/jwt.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_rider_api_test";
const TEST_JWT_SECRET = "test-jwt-secret-rider-api";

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

async function createUser(role, label) {
  const user = await User.create({
    name: `${label} User`,
    email: `${label.toLowerCase()}@example.com`,
    password: "hashed-password",
    role,
  });
  return { user, token: generateToken(user) };
}

describe("Phase 4 Step 4: POST /api/riders/:id/location (mocked Redis + real MongoDB)", () => {
  const originalSecret = process.env.JWT_SECRET;
  let riderUserA;
  let riderUserB;
  let customerUser;
  let riderDocA;
  let riderDocB;
  let mockRedis;

  beforeAll(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    await mongoose.connect(TEST_MONGODB_URI);
    await Promise.all([User.init(), Rider.init()]);
  });

  beforeEach(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    await Promise.all([User.deleteMany({}), Rider.deleteMany({})]);

    mockRedis = createMockRedis();
    setRedisClient(mockRedis);

    riderUserA = await createUser(UserRole.RIDER, "riderA");
    riderUserB = await createUser(UserRole.RIDER, "riderB");
    customerUser = await createUser(UserRole.CUSTOMER, "customer");

    riderDocA = await Rider.create({ user: riderUserA.user._id, status: RiderStatus.OFFLINE });
    riderDocB = await Rider.create({ user: riderUserB.user._id, status: RiderStatus.OFFLINE });
  });

  afterAll(async () => {
    setRedisClient(null);
    process.env.JWT_SECRET = originalSecret;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("updates location in both Redis GEO and MongoDB and returns server timestamp", async () => {
    const res = await request(app)
      .post(`/api/riders/${riderDocA._id}/location`)
      .set("Authorization", `Bearer ${riderUserA.token}`)
      .send({ latitude: 12.9716, longitude: 77.5946 });

    expect(res.status).toBe(200);
    expect(res.body.rider.id).toBe(riderDocA._id.toString());
    expect(res.body.rider.status).toBe(RiderStatus.AVAILABLE);
    expect(res.body.rider.location).toEqual({
      type: "Point",
      coordinates: [77.5946, 12.9716],
    });
    expect(typeof res.body.rider.lastLocationUpdate).toBe("string");

    expect(mockRedis.geoAdd).toHaveBeenCalledWith("riders:geo", {
      longitude: 77.5946,
      latitude: 12.9716,
      member: riderDocA._id.toString(),
    });
    expect(mockRedis.set).toHaveBeenCalledWith(
      `rider:lastSeen:${riderDocA._id.toString()}`,
      res.body.rider.lastLocationUpdate
    );

    const saved = await Rider.findById(riderDocA._id);
    expect(saved.currentLocation.coordinates).toEqual([77.5946, 12.9716]);
    expect(saved.lastLocationUpdate.toISOString()).toBe(res.body.rider.lastLocationUpdate);
  });

  it("rejects missing and invalid tokens with 401", async () => {
    const missing = await request(app)
      .post(`/api/riders/${riderDocA._id}/location`)
      .send({ latitude: 12.97, longitude: 77.59 });
    expect(missing.status).toBe(401);

    const invalid = await request(app)
      .post(`/api/riders/${riderDocA._id}/location`)
      .set("Authorization", "Bearer bad.jwt.token")
      .send({ latitude: 12.97, longitude: 77.59 });
    expect(invalid.status).toBe(401);
  });

  it("rejects non-rider users with 403", async () => {
    const res = await request(app)
      .post(`/api/riders/${riderDocA._id}/location`)
      .set("Authorization", `Bearer ${customerUser.token}`)
      .send({ latitude: 12.97, longitude: 77.59 });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("FORBIDDEN");
  });

  it("rejects a rider trying to update another rider's location with 403", async () => {
    const res = await request(app)
      .post(`/api/riders/${riderDocB._id}/location`)
      .set("Authorization", `Bearer ${riderUserA.token}`)
      .send({ latitude: 12.97, longitude: 77.59 });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("FORBIDDEN");
    expect(mockRedis.geoAdd).not.toHaveBeenCalled();
  });

  it("rejects invalid latitude, invalid longitude, and malformed ID with 400", async () => {
    const badLat = await request(app)
      .post(`/api/riders/${riderDocA._id}/location`)
      .set("Authorization", `Bearer ${riderUserA.token}`)
      .send({ latitude: 95, longitude: 77.59 });
    expect(badLat.status).toBe(400);
    expect(badLat.body.code).toBe("VALIDATION_ERROR");

    const badLon = await request(app)
      .post(`/api/riders/${riderDocA._id}/location`)
      .set("Authorization", `Bearer ${riderUserA.token}`)
      .send({ latitude: 12.97, longitude: -185 });
    expect(badLon.status).toBe(400);
    expect(badLon.body.code).toBe("VALIDATION_ERROR");

    const badId = await request(app)
      .post("/api/riders/not-an-id/location")
      .set("Authorization", `Bearer ${riderUserA.token}`)
      .send({ latitude: 12.97, longitude: 77.59 });
    expect(badId.status).toBe(400);
    expect(badId.body.code).toBe("INVALID_ID");
  });

  it("returns 404 when rider profile does not exist", async () => {
    const res = await request(app)
      .post(`/api/riders/${new mongoose.Types.ObjectId()}/location`)
      .set("Authorization", `Bearer ${riderUserA.token}`)
      .send({ latitude: 12.97, longitude: 77.59 });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("RIDER_NOT_FOUND");
  });

  it("fails with 503 when Redis is unavailable and does NOT mutate MongoDB", async () => {
    setRedisClient({ isOpen: false });

    const res = await request(app)
      .post(`/api/riders/${riderDocA._id}/location`)
      .set("Authorization", `Bearer ${riderUserA.token}`)
      .send({ latitude: 12.97, longitude: 77.59 });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe("REDIS_UNAVAILABLE");

    const untouched = await Rider.findById(riderDocA._id);
    expect(untouched.currentLocation).toBeUndefined();
    expect(untouched.lastLocationUpdate).toBeNull();
  });

  it("attempts best-effort Redis rollback and returns 500 when MongoDB save fails", async () => {
    const saveSpy = vi
      .spyOn(Rider.prototype, "save")
      .mockRejectedValueOnce(new Error("Mongo write error"));

    const res = await request(app)
      .post(`/api/riders/${riderDocA._id}/location`)
      .set("Authorization", `Bearer ${riderUserA.token}`)
      .send({ latitude: 12.97, longitude: 77.59 });

    saveSpy.mockRestore();

    expect(res.status).toBe(500);
    expect(mockRedis.zRem).toHaveBeenCalledWith("riders:geo", riderDocA._id.toString());
    expect(mockRedis.del).toHaveBeenCalledWith(`rider:lastSeen:${riderDocA._id.toString()}`);
  });
});
