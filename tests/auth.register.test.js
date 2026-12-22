import express from "express";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import authRoutes from "../src/routes/auth.routes.js";
import { errorHandler } from "../src/middleware/error.middleware.js";
import { User, UserRole } from "../src/models/User.model.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_register_test";

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRoutes);
  app.use(errorHandler);
  return app;
}

describe("Step 2: POST /api/auth/register", () => {
  const app = createTestApp();

  beforeAll(async () => {
    await mongoose.connect(TEST_MONGODB_URI);
    await User.init();
  });

  beforeEach(async () => {
    await User.deleteMany({});
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("registers a user with default customer role and hashes password", async () => {
    const res = await request(app).post("/api/auth/register").send({
      name: "  Aarav Sharma  ",
      email: "  AARAV@Example.COM ",
      password: "Password123",
      phone: "+919876543210",
    });

    expect(res.status).toBe(201);
    expect(res.body.message).toBe("User registered successfully");
    expect(res.body.user).toMatchObject({
      name: "Aarav Sharma",
      email: "aarav@example.com",
      role: UserRole.CUSTOMER,
      phone: "+919876543210",
      isActive: true,
    });
    expect(res.body.user.password).toBeUndefined();

    const stored = await User.findOne({ email: "aarav@example.com" }).select("+password");
    expect(stored).not.toBeNull();
    expect(stored.password).not.toBe("Password123");
    expect(await bcrypt.compare("Password123", stored.password)).toBe(true);
  });

  it("registers restaurant and rider accounts", async () => {
    const restaurantRes = await request(app).post("/api/auth/register").send({
      name: "Spice Hub",
      email: "spice@example.com",
      password: "Password123",
      role: UserRole.RESTAURANT,
    });
    expect(restaurantRes.status).toBe(201);
    expect(restaurantRes.body.user.role).toBe(UserRole.RESTAURANT);

    const riderRes = await request(app).post("/api/auth/register").send({
      name: "Ravi Kumar",
      email: "ravi@example.com",
      password: "Password123",
      role: UserRole.RIDER,
    });
    expect(riderRes.status).toBe(201);
    expect(riderRes.body.user.role).toBe(UserRole.RIDER);
  });

  it("rejects duplicate email with 409", async () => {
    await request(app).post("/api/auth/register").send({
      name: "First User",
      email: "dup@example.com",
      password: "Password123",
    });

    const res = await request(app).post("/api/auth/register").send({
      name: "Second User",
      email: "DUP@example.com",
      password: "Password456",
    });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("EMAIL_ALREADY_EXISTS");
  });

  it("rejects invalid email with 400", async () => {
    const res = await request(app).post("/api/auth/register").send({
      name: "Bad Email",
      email: "not-an-email",
      password: "Password123",
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expect(res.body.errors.some((e) => e.field === "email")).toBe(true);
  });

  it("rejects weak password with 400", async () => {
    const res = await request(app).post("/api/auth/register").send({
      name: "Weak Pass",
      email: "weak@example.com",
      password: "short",
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expect(res.body.errors.some((e) => e.field === "password")).toBe(true);
  });

  it("rejects missing required fields with 400", async () => {
    const res = await request(app).post("/api/auth/register").send({});

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    const fields = res.body.errors.map((e) => e.field);
    expect(fields).toEqual(expect.arrayContaining(["name", "email", "password"]));
  });

  it("rejects invalid role with 400", async () => {
    const res = await request(app).post("/api/auth/register").send({
      name: "Invalid Role",
      email: "invalidrole@example.com",
      password: "Password123",
      role: "manager",
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expect(res.body.errors.some((e) => e.field === "role")).toBe(true);
  });

  it("prevents public admin registration with 400", async () => {
    const res = await request(app).post("/api/auth/register").send({
      name: "Sneaky Admin",
      email: "admin@example.com",
      password: "Password123",
      role: UserRole.ADMIN,
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expect(await User.findOne({ email: "admin@example.com" })).toBeNull();
  });
});
