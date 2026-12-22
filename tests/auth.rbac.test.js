import express from "express";
import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  authenticateJWT,
  isAdmin,
  isCustomer,
  isRestaurant,
  isRider,
} from "../src/middleware/auth.middleware.js";
import { errorHandler } from "../src/middleware/error.middleware.js";
import { User, UserRole } from "../src/models/User.model.js";
import { generateToken } from "../src/utils/jwt.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_rbac_test";
const TEST_JWT_SECRET = "test-jwt-secret-rbac";

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.post("/customer-only", authenticateJWT, isCustomer, (_req, res) =>
    res.json({ ok: true, area: "customer" })
  );
  app.get("/restaurant-only", authenticateJWT, isRestaurant, (_req, res) =>
    res.json({ ok: true, area: "restaurant" })
  );
  app.get("/rider-only", authenticateJWT, isRider, (_req, res) =>
    res.json({ ok: true, area: "rider" })
  );
  app.post("/admin-only", authenticateJWT, isAdmin, (_req, res) =>
    res.json({ ok: true, area: "admin" })
  );
  // Intentionally missing authenticateJWT to verify authorize() returns 401 when unauthenticated
  app.get("/unauthenticated-guard", isAdmin, (_req, res) => res.json({ ok: true }));
  app.use(errorHandler);
  return app;
}

describe("Step 5: Role-Based Authorization (RBAC)", () => {
  const app = createTestApp();
  const originalSecret = process.env.JWT_SECRET;
  const tokens = {};

  beforeAll(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    await mongoose.connect(TEST_MONGODB_URI);
    await User.init();
  });

  beforeEach(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    await User.deleteMany({});

    for (const role of Object.values(UserRole)) {
      const user = await User.create({
        name: `${role} tester`,
        email: `${role}@example.com`,
        password: "hashed-password",
        role,
      });
      tokens[role] = generateToken(user);
    }
  });

  afterAll(async () => {
    process.env.JWT_SECRET = originalSecret;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("allows each role to access its own protected route", async () => {
    const checks = [
      { method: "post", path: "/customer-only", role: UserRole.CUSTOMER },
      { method: "get", path: "/restaurant-only", role: UserRole.RESTAURANT },
      { method: "get", path: "/rider-only", role: UserRole.RIDER },
      { method: "post", path: "/admin-only", role: UserRole.ADMIN },
    ];

    for (const { method, path, role } of checks) {
      const res = await request(app)[method](path).set("Authorization", `Bearer ${tokens[role]}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, area: role });
    }
  });

  it("denies every other role with 403 Forbidden", async () => {
    const matrix = [
      { method: "post", path: "/customer-only", allowed: UserRole.CUSTOMER },
      { method: "get", path: "/restaurant-only", allowed: UserRole.RESTAURANT },
      { method: "get", path: "/rider-only", allowed: UserRole.RIDER },
      { method: "post", path: "/admin-only", allowed: UserRole.ADMIN },
    ];

    for (const { method, path, allowed } of matrix) {
      for (const role of Object.values(UserRole)) {
        if (role === allowed) continue;
        const res = await request(app)[method](path).set("Authorization", `Bearer ${tokens[role]}`);
        expect(res.status).toBe(403);
        expect(res.body.code).toBe("FORBIDDEN");
      }
    }
  });

  it("returns 401 when request is unauthenticated", async () => {
    const res1 = await request(app).post("/admin-only");
    expect(res1.status).toBe(401);
    expect(res1.body.code).toBe("TOKEN_MISSING");

    const res2 = await request(app).get("/unauthenticated-guard");
    expect(res2.status).toBe(401);
    expect(res2.body.code).toBe("AUTHENTICATION_REQUIRED");
  });

  it("ignores role spoofing attempts via request body or query params", async () => {
    const res = await request(app)
      .post("/admin-only?role=admin")
      .set("Authorization", `Bearer ${tokens[UserRole.CUSTOMER]}`)
      .send({ role: "admin" });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe("FORBIDDEN");
  });
});
