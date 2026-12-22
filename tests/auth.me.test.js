import express from "express";
import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import authRoutes from "../src/routes/auth.routes.js";
import { errorHandler } from "../src/middleware/error.middleware.js";
import { User, UserRole } from "../src/models/User.model.js";
import { generateToken } from "../src/utils/jwt.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_me_test";
const TEST_JWT_SECRET = "test-jwt-secret-me";

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRoutes);
  app.use(errorHandler);
  return app;
}

describe("Step 6: GET /api/auth/me", () => {
  const app = createTestApp();
  const originalSecret = process.env.JWT_SECRET;

  beforeAll(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    await mongoose.connect(TEST_MONGODB_URI);
    await User.init();
  });

  beforeEach(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    await User.deleteMany({});
  });

  afterAll(async () => {
    process.env.JWT_SECRET = originalSecret;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("returns the authenticated user's safe profile without password or __v", async () => {
    const user = await User.create({
      name: "Ananya Verma",
      email: "ananya@example.com",
      password: "hashed-password",
      role: UserRole.RESTAURANT,
      phone: "+919123456789",
    });
    const token = generateToken(user);

    const res = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({
      id: user._id.toString(),
      name: "Ananya Verma",
      email: "ananya@example.com",
      role: UserRole.RESTAURANT,
      phone: "+919123456789",
      isActive: true,
    });
    expect(res.body.user.password).toBeUndefined();
    expect(res.body.user.__v).toBeUndefined();
    expect(res.body.user._id).toBeUndefined();
  });

  it("rejects missing token with 401", async () => {
    const res = await request(app).get("/api/auth/me");

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("TOKEN_MISSING");
  });

  it("rejects invalid token with 401", async () => {
    const res = await request(app)
      .get("/api/auth/me")
      .set("Authorization", "Bearer not-a-real-jwt");

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("TOKEN_INVALID");
  });

  it("returns 401 when the token belongs to a deleted user", async () => {
    const user = await User.create({
      name: "Deleted User",
      email: "deleted@example.com",
      password: "hashed-password",
      role: UserRole.CUSTOMER,
    });
    const token = generateToken(user);
    await User.findByIdAndDelete(user._id);

    const res = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("USER_NOT_FOUND");
  });

  it("returns 401 when the user account is inactive", async () => {
    const user = await User.create({
      name: "Inactive Me User",
      email: "inactive-me@example.com",
      password: "hashed-password",
      role: UserRole.RIDER,
      isActive: false,
    });
    const token = generateToken(user);

    const res = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("USER_INACTIVE");
  });
});
