import express from "express";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { authenticateJWT } from "../src/middleware/auth.middleware.js";
import { errorHandler } from "../src/middleware/error.middleware.js";
import { User, UserRole } from "../src/models/User.model.js";
import { generateToken } from "../src/utils/jwt.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_middleware_test";
const TEST_JWT_SECRET = "test-jwt-secret-middleware";

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.get("/protected", authenticateJWT, (req, res) => {
    res.json({ user: req.user });
  });
  app.use(errorHandler);
  return app;
}

describe("Step 4: authenticateJWT middleware", () => {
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

  it("allows requests with a valid JWT and attaches safe user profile", async () => {
    const user = await User.create({
      name: "Kiran Rao",
      email: "kiran@example.com",
      password: "hashed-password",
      role: UserRole.CUSTOMER,
    });
    const token = generateToken(user);

    const res = await request(app)
      .get("/protected")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({
      id: user._id.toString(),
      name: "Kiran Rao",
      email: "kiran@example.com",
      role: UserRole.CUSTOMER,
      isActive: true,
    });
    expect(res.body.user.password).toBeUndefined();
  });

  it("rejects missing Authorization header with 401", async () => {
    const res = await request(app).get("/protected");

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("TOKEN_MISSING");
  });

  it("rejects malformed Authorization headers with 401", async () => {
    const badHeaders = ["Basic abc123", "Bearer", "Bearer one two", "rawtoken"];

    for (const header of badHeaders) {
      const res = await request(app).get("/protected").set("Authorization", header);
      expect(res.status).toBe(401);
      expect(res.body.code).toBe("TOKEN_MALFORMED");
    }
  });

  it("rejects invalid JWT signature with 401", async () => {
    const forgedToken = jwt.sign(
      { id: new mongoose.Types.ObjectId().toString(), role: UserRole.CUSTOMER },
      "wrong-secret",
      { expiresIn: "1h" }
    );

    const res = await request(app)
      .get("/protected")
      .set("Authorization", `Bearer ${forgedToken}`);

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("TOKEN_INVALID");
  });

  it("rejects expired JWT with 401", async () => {
    const user = await User.create({
      name: "Expired User",
      email: "expired@example.com",
      password: "hashed-password",
      role: UserRole.CUSTOMER,
    });

    const expiredToken = jwt.sign(
      { id: user._id.toString(), email: user.email, role: user.role },
      TEST_JWT_SECRET,
      { expiresIn: -10 }
    );

    const res = await request(app)
      .get("/protected")
      .set("Authorization", `Bearer ${expiredToken}`);

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("TOKEN_EXPIRED");
  });

  it("rejects inactive user with 401", async () => {
    const user = await User.create({
      name: "Blocked User",
      email: "blocked@example.com",
      password: "hashed-password",
      role: UserRole.RIDER,
      isActive: false,
    });
    const token = generateToken(user);

    const res = await request(app)
      .get("/protected")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("USER_INACTIVE");
  });
});
