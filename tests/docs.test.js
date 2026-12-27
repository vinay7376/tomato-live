/**
 * Phase 9.3 — OpenAPI 3.0.3 & Swagger UI Documentation Tests.
 * Verifies `/docs` and `/openapi.json` serve valid documentation covering all required
 * competition endpoints, security schemes, and WebSocket tracking events without
 * altering existing endpoint authentication or evaluation-flag behavior.
 */

import request from "supertest";
import { describe, expect, it } from "vitest";
import { app } from "../src/app.js";

const REQUIRED_PATHS = [
  "/",
  "/health",
  "/ready",
  "/api/auth/register",
  "/api/auth/login",
  "/api/auth/me",
  "/api/orders",
  "/api/orders/{id}",
  "/api/orders/{id}/status",
  "/api/orders/{id}/track",
  "/api/riders/{id}/location",
  "/api/riders/{id}/offers",
  "/api/riders/{id}/offers/{offerId}/accept",
  "/api/payments/webhook",
  "/api/payments/health",
  "/api/support/ask",
  "/api/eval/actors",
  "/api/eval",
  "/api/eval/status",
];

describe("Phase 9.3: OpenAPI 3.0.3 & Swagger UI", () => {
  it("returns service discovery JSON at GET / without exposing internal details", async () => {
    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.body).toEqual({
      name: "Tomato Live API",
      status: "running",
      description: "Food delivery order dispatch and live tracking backend",
      documentation: "/docs/",
      health: "/health",
      readiness: "/ready",
      openapi: "/openapi.json",
    });
  });

  it("serves interactive Swagger UI at GET /docs", async () => {
    const res = await request(app).get("/docs/");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.text).toContain("Tomato Live API Docs");
    expect(res.text).toContain("swagger-ui");
  });

  it("redirects GET /docs cleanly to /docs/", async () => {
    const res = await request(app).get("/docs");
    expect([200, 301, 302]).toContain(res.status);
  });

  it("serves a valid OpenAPI 3.0.3 JSON specification at GET /openapi.json", async () => {
    const res = await request(app).get("/openapi.json");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.body.openapi).toBe("3.0.3");
    expect(res.body.info?.title).toBe("Tomato Live API");

    for (const p of REQUIRED_PATHS) {
      expect(res.body.paths).toHaveProperty(p);
    }

    // Security schemes
    expect(res.body.components?.securitySchemes).toHaveProperty("bearerAuth");
    expect(res.body.components?.securitySchemes).toHaveProperty("webhookSignature");
    expect(res.body.components.securitySchemes.webhookSignature.name).toBe("X-Signature");

    // Idempotency-Key header documented on POST /api/orders
    const orderParams = res.body.paths["/api/orders"].post.parameters || [];
    expect(orderParams.some((p) => p.in === "header" && p.name === "Idempotency-Key")).toBe(true);

    // WebSocket Socket.IO events documented
    expect(res.body.info.description).toContain("tracking:join");
    expect(res.body.info.description).toContain("order:status");
    expect(res.body.info.description).toContain("rider:location");

    // ApproximateEta schema matches actual src/utils/eta.js field name
    expect(res.body.components?.schemas?.ApproximateEta?.properties).toHaveProperty(
      "estimatedMinutes"
    );
  });

  it("preserves authentication on protected endpoints and ENABLE_EVAL_ENDPOINT gating on /api/eval/actors", async () => {
    const origFlag = process.env.ENABLE_EVAL_ENDPOINT;
    process.env.ENABLE_EVAL_ENDPOINT = "false";

    try {
      const meRes = await request(app).get("/api/auth/me");
      expect(meRes.status).toBe(401);

      const ordersRes = await request(app).post("/api/orders").send({});
      expect(ordersRes.status).toBe(401);

      const evalRes = await request(app).post("/api/eval/actors").send({});
      expect(evalRes.status).toBe(404);
      expect(evalRes.body.code).toBe("EVAL_DISABLED");
    } finally {
      if (origFlag === undefined) delete process.env.ENABLE_EVAL_ENDPOINT;
      else process.env.ENABLE_EVAL_ENDPOINT = origFlag;
    }
  });
});
