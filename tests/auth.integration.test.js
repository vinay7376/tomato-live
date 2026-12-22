import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import app from "../src/app.js";
import { User, UserRole } from "../src/models/User.model.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_integration_test";
const TEST_JWT_SECRET = "test-jwt-secret-app-integration";

describe("Integration Audit: real src/app.js Express app", () => {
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

  it("responds to GET /health", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
  });

  it("runs full register -> login -> /api/auth/me -> invalid token -> role check flow on real app", async () => {
    // 1. Register a customer
    const registerRes = await request(app).post("/api/auth/register").send({
      name: "Integration Customer",
      email: "integration@example.com",
      password: "Password123",
    });
    expect(registerRes.status).toBe(201);
    expect(registerRes.body.user.role).toBe(UserRole.CUSTOMER);
    expect(registerRes.body.user.password).toBeUndefined();

    // 2. Login with the registered account
    const loginRes = await request(app).post("/api/auth/login").send({
      email: "integration@example.com",
      password: "Password123",
    });
    expect(loginRes.status).toBe(200);
    expect(typeof loginRes.body.token).toBe("string");
    const token = loginRes.body.token;

    // 3. Access GET /api/auth/me with returned JWT
    const meRes = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${token}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user.email).toBe("integration@example.com");
    expect(meRes.body.user.password).toBeUndefined();

    // 4. Verify missing and invalid token handling
    const missingRes = await request(app).get("/api/auth/me");
    expect(missingRes.status).toBe(401);
    expect(missingRes.body.code).toBe("TOKEN_MISSING");

    const invalidRes = await request(app)
      .get("/api/auth/me")
      .set("Authorization", "Bearer invalid.token.value");
    expect(invalidRes.status).toBe(401);
    expect(invalidRes.body.code).toBe("TOKEN_INVALID");

    // 5. Verify protected mounted route enforces authentication
    const ordersNoAuth = await request(app).get("/api/orders/507f1f77bcf86cd799439011");
    expect(ordersNoAuth.status).toBe(401);
    expect(ordersNoAuth.body.code).toBe("TOKEN_MISSING");

    // 6. Verify admin-only evaluation route denies customer with 403
    const evalForbidden = await request(app)
      .post("/api/eval")
      .set("Authorization", `Bearer ${token}`)
      .send({ actorType: "customer", actorId: "1", action: "test" });
    expect(evalForbidden.status).toBe(403);
  });
});
