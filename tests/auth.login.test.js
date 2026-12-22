import express from "express";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import authRoutes from "../src/routes/auth.routes.js";
import { errorHandler } from "../src/middleware/error.middleware.js";
import { User, UserRole } from "../src/models/User.model.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_login_test";
const TEST_JWT_SECRET = "test-jwt-secret-for-unit-tests-only";

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRoutes);
  app.use(errorHandler);
  return app;
}

describe("Step 3: POST /api/auth/login", () => {
  const app = createTestApp();
  const originalSecret = process.env.JWT_SECRET;
  const originalExpiresIn = process.env.JWT_EXPIRES_IN;

  beforeAll(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.JWT_EXPIRES_IN = "1h";
    await mongoose.connect(TEST_MONGODB_URI);
    await User.init();
  });

  beforeEach(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.JWT_EXPIRES_IN = "1h";
    await User.deleteMany({});
  });

  afterAll(async () => {
    process.env.JWT_SECRET = originalSecret;
    process.env.JWT_EXPIRES_IN = originalExpiresIn;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("logs in with valid credentials and returns a signed JWT and safe user", async () => {
    const hashedPassword = await bcrypt.hash("Password123", 10);
    const created = await User.create({
      name: "Meera Nair",
      email: "meera@example.com",
      password: hashedPassword,
      role: UserRole.CUSTOMER,
    });

    const res = await request(app).post("/api/auth/login").send({
      email: "  MEERA@Example.com ",
      password: "Password123",
    });

    expect(res.status).toBe(200);
    expect(res.body.message).toBe("Login successful");
    expect(typeof res.body.token).toBe("string");
    expect(res.body.user).toMatchObject({
      id: created._id.toString(),
      name: "Meera Nair",
      email: "meera@example.com",
      role: UserRole.CUSTOMER,
      isActive: true,
    });
    expect(res.body.user.password).toBeUndefined();

    const decoded = jwt.verify(res.body.token, TEST_JWT_SECRET);
    expect(decoded.id).toBe(created._id.toString());
    expect(decoded.sub).toBe(created._id.toString());
    expect(decoded.email).toBe("meera@example.com");
    expect(decoded.role).toBe(UserRole.CUSTOMER);
    expect(typeof decoded.exp).toBe("number");
  });

  it("returns generic 401 for incorrect password", async () => {
    const hashedPassword = await bcrypt.hash("Password123", 10);
    await User.create({
      name: "Wrong Pass User",
      email: "wrong@example.com",
      password: hashedPassword,
      role: UserRole.CUSTOMER,
    });

    const res = await request(app).post("/api/auth/login").send({
      email: "wrong@example.com",
      password: "WrongPassword999",
    });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("INVALID_CREDENTIALS");
    expect(res.body.message).toBe("Invalid email or password");
  });

  it("returns the same generic 401 for unknown email", async () => {
    const res = await request(app).post("/api/auth/login").send({
      email: "nobody@example.com",
      password: "Password123",
    });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("INVALID_CREDENTIALS");
    expect(res.body.message).toBe("Invalid email or password");
  });

  it("returns generic 401 for inactive user", async () => {
    const hashedPassword = await bcrypt.hash("Password123", 10);
    await User.create({
      name: "Inactive User",
      email: "inactive@example.com",
      password: hashedPassword,
      role: UserRole.RIDER,
      isActive: false,
    });

    const res = await request(app).post("/api/auth/login").send({
      email: "inactive@example.com",
      password: "Password123",
    });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("INVALID_CREDENTIALS");
    expect(res.body.message).toBe("Invalid email or password");
  });

  it("rejects missing fields with 400", async () => {
    const res = await request(app).post("/api/auth/login").send({});

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    const fields = res.body.errors.map((e) => e.field);
    expect(fields).toEqual(expect.arrayContaining(["email", "password"]));
  });

  it("fails safely when JWT_SECRET is missing", async () => {
    const hashedPassword = await bcrypt.hash("Password123", 10);
    await User.create({
      name: "Config Check User",
      email: "config@example.com",
      password: hashedPassword,
      role: UserRole.CUSTOMER,
    });

    delete process.env.JWT_SECRET;

    const res = await request(app).post("/api/auth/login").send({
      email: "config@example.com",
      password: "Password123",
    });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe("JWT_SECRET_MISSING");
  });
});
