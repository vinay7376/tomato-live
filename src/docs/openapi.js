/**
 * OpenAPI 3.0.3 Specification for Tomato Live Backend.
 * Strictly mirrors the actual implemented Express routes, Zod validation schemas,
 * HTTP status codes, authentication schemes, and Socket.IO tracking events.
 * @module docs/openapi
 */

export const openApiSpec = {
  openapi: "3.0.3",
  info: {
    title: "Tomato Live API",
    version: "1.0.0",
    description: [
      "Real-time food delivery backend for **AccioJob India AI Open Round 2**.",
      "",
      "### Authentication",
      "- **JWT Bearer (`bearerAuth`)**: Pass `Authorization: Bearer <token>` obtained from `POST /api/auth/login`.",
      "- **Webhook HMAC-SHA256 (`webhookSignature`)**: `POST /api/payments/webhook` verifies `X-Signature: t=<unix_seconds>,v1=<hex_hmac_sha256>` over `<t>.<exact_raw_request_body>`.",
      "- **Evaluation Actors**: `POST /api/eval/actors` is dynamically gated by `ENABLE_EVAL_ENDPOINT === \"true\"` (`404 EVAL_DISABLED` otherwise).",
      "",
      "### Real-Time Tracking (Socket.IO WebSocket)",
      "Socket.IO is mounted on the same HTTP server as Express.",
      "- **Auth**: Pass JWT in handshake `auth: { token: \"<jwt>\" }`.",
      "- **Room format**: `order:<orderId>` (strictly authorized server-side for owning customer, owning restaurant, assigned rider, or admin).",
      "- **Client → Server events**: `tracking:join` (alias `join-order`) with `(orderId, ack)`, `tracking:leave` (alias `leave-order`) with `(orderId, ack)`.",
      "- **Server → Client events**:",
      "  - `tracking:snapshot`: Sent on join/reconnect with `{ orderId, orderNumber, status, paymentStatus, dispatchStatus, pickupLocation, rider, eta, updatedAt }`.",
      "  - `order:status`: `{ orderId, orderNumber, status, previousStatus, paymentStatus, dispatchStatus, timestamp }` (emitted only after DB persistence).",
      "  - `rider:location`: `{ orderId, riderId, location: { type: \"Point\", coordinates: [lng, lat] }, eta, timestamp }` (broadcast only to assigned active orders).",
      "  - `tracking:error`: `{ ok: false, code, message }`.",
    ].join("\n"),
  },
  servers: [
    {
      url: "/",
      description: "Current server",
    },
  ],
  tags: [
    { name: "System", description: "Liveness and readiness probes" },
    { name: "Auth", description: "Registration, login, and profile retrieval" },
    { name: "Orders", description: "Order lifecycle, idempotency, and tracking snapshot" },
    { name: "Riders", description: "Redis GEO location updates and dispatch offers" },
    { name: "Payments", description: "Signed HMAC-SHA256 payment webhook" },
    { name: "Support", description: "Database-backed AI support queries" },
    { name: "Evaluation", description: "Environment-gated evaluation actor seeding" },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
        description: "JWT token from POST /api/auth/login",
      },
      webhookSignature: {
        type: "apiKey",
        in: "header",
        name: "X-Signature",
        description:
          "HMAC-SHA256 signature header formatted as `t=<unix_seconds>,v1=<hex_hmac_sha256>` computed over `<t>.<exact_raw_request_body>` using `WEBHOOK_SECRET`.",
      },
    },
    schemas: {
      ErrorResponse: {
        type: "object",
        description: "Standard error envelope returned across all 4xx/5xx responses (`code` varies per error).",
        properties: {
          message: { type: "string", example: "Validation failed" },
          code: { type: "string", example: "VALIDATION_ERROR" },
          errors: {
            type: "array",
            items: {
              type: "object",
              properties: {
                field: { type: "string", example: "email" },
                message: { type: "string", example: "Please provide a valid email address" },
              },
            },
          },
        },
        required: ["message", "code"],
      },
      GeoPoint: {
        type: "object",
        properties: {
          type: { type: "string", enum: ["Point"], example: "Point" },
          coordinates: {
            type: "array",
            description: "GeoJSON coordinate order: [longitude, latitude]",
            minItems: 2,
            maxItems: 2,
            items: { type: "number" },
            example: [77.5946, 12.9716],
          },
        },
        required: ["type", "coordinates"],
      },
      UserPublic: {
        type: "object",
        properties: {
          id: { type: "string", example: "676c1f2e3a4b5c6d7e8f9a0b" },
          name: { type: "string", example: "Aarav Sharma" },
          email: { type: "string", format: "email", example: "aarav@example.com" },
          role: { type: "string", enum: ["customer", "restaurant", "rider", "admin"] },
          phone: { type: "string", example: "9876543210" },
          isActive: { type: "boolean", example: true },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      OrderItemInput: {
        type: "object",
        required: ["name", "quantity", "price"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 100, example: "Paneer Tikka" },
          quantity: { type: "integer", minimum: 1, maximum: 50, example: 2 },
          price: { type: "number", exclusiveMinimum: 0, maximum: 100000, example: 250 },
        },
      },
      Order: {
        type: "object",
        properties: {
          id: { type: "string", example: "676c1f2e3a4b5c6d7e8f9a0c" },
          orderNumber: { type: "string", example: "TOMO-A1B2C3D4E5F6" },
          status: {
            type: "string",
            enum: ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"],
          },
          paymentStatus: {
            type: "string",
            enum: ["PENDING", "PAID", "FAILED", "REFUNDED"],
          },
          dispatchStatus: {
            type: "string",
            enum: ["NONE", "PENDING", "DISPATCHING", "ASSIGNED", "NO_RIDER_AVAILABLE", "FAILED"],
          },
          customer: { description: "Customer user ID or populated object" },
          restaurant: { description: "Restaurant user ID or populated object" },
          rider: { nullable: true, description: "Assigned rider ID/object or null" },
          items: { type: "array", items: { $ref: "#/components/schemas/OrderItemInput" } },
          totalAmount: { type: "number", example: 500 },
          total: { type: "number", description: "Alias of server-calculated totalAmount", example: 500 },
          pickupLocation: { $ref: "#/components/schemas/GeoPoint" },
          dispatchFailureReason: { type: "string", nullable: true },
          cancellationReason: { type: "string" },
          cancelledBy: { type: "string" },
          cancelledAt: { type: "string", format: "date-time" },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      ApproximateEta: {
        type: "object",
        nullable: true,
        properties: {
          distanceKm: { type: "number", example: 1.42 },
          estimatedMinutes: { type: "number", example: 4 },
          averageSpeedKmh: { type: "number", example: 25 },
          basis: { type: "string", enum: ["straight-line-approximate"] },
          disclaimer: { type: "string" },
        },
      },
      TrackingSnapshot: {
        type: "object",
        properties: {
          id: { type: "string" },
          orderId: { type: "string" },
          orderNumber: { type: "string" },
          status: {
            type: "string",
            enum: ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"],
          },
          totalAmount: { type: "number", example: 500 },
          total: { type: "number", description: "Alias of server-calculated totalAmount", example: 500 },
          paymentStatus: {
            type: "string",
            enum: ["PENDING", "PAID", "FAILED", "REFUNDED"],
          },
          dispatchStatus: {
            type: "string",
            enum: ["NONE", "PENDING", "DISPATCHING", "ASSIGNED", "NO_RIDER_AVAILABLE", "FAILED"],
          },
          pickupLocation: { nullable: true, $ref: "#/components/schemas/GeoPoint" },
          rider: {
            nullable: true,
            type: "object",
            properties: {
              id: { type: "string" },
              status: { type: "string", enum: ["available", "busy", "offline"] },
              location: {
                nullable: true,
                type: "object",
                properties: {
                  type: { type: "string", enum: ["Point"] },
                  coordinates: { type: "array", items: { type: "number" }, example: [77.595, 12.972] },
                  lastLocationUpdate: { type: "string", format: "date-time", nullable: true },
                },
              },
            },
          },
          eta: { $ref: "#/components/schemas/ApproximateEta" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
    },
  },
  paths: {
    "/": {
      get: {
        tags: ["System"],
        summary: "API root service info",
        description: "Returns basic service metadata and discovery links without exposing internal configuration.",
        responses: {
          200: {
            description: "Service info",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    name: { type: "string", example: "Tomato Live API" },
                    status: { type: "string", example: "running" },
                    description: {
                      type: "string",
                      example: "Food delivery order dispatch and live tracking backend",
                    },
                    documentation: { type: "string", example: "/docs/" },
                    health: { type: "string", example: "/health" },
                    readiness: { type: "string", example: "/ready" },
                    openapi: { type: "string", example: "/openapi.json" },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/health": {
      get: {
        tags: ["System"],
        summary: "Liveness probe",
        description: "Lightweight health check that does not query external dependencies.",
        responses: {
          200: {
            description: "Process is alive",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", example: "ok" },
                    timestamp: { type: "string", format: "date-time" },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/ready": {
      get: {
        tags: ["System"],
        summary: "Readiness probe",
        description:
          "Checks MongoDB readiness and Redis ping (bounded 1500ms timeout). Returns 503 without exposing secrets or internal error details when any dependency is down.",
        responses: {
          200: {
            description: "MongoDB and Redis are ready",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", example: "ready" },
                    checks: {
                      type: "object",
                      properties: {
                        mongodb: { type: "string", enum: ["up", "down"], example: "up" },
                        redis: { type: "string", enum: ["up", "down"], example: "up" },
                      },
                    },
                    timestamp: { type: "string", format: "date-time" },
                  },
                },
              },
            },
          },
          503: {
            description: "One or more dependencies are unavailable",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", example: "not_ready" },
                    checks: {
                      type: "object",
                      properties: {
                        mongodb: { type: "string", enum: ["up", "down"] },
                        redis: { type: "string", enum: ["up", "down"] },
                      },
                    },
                    timestamp: { type: "string", format: "date-time" },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/api/auth/register": {
      post: {
        tags: ["Auth"],
        summary: "Register a new user",
        description: "Public self-registration for customer, restaurant, or rider. Admin registration is disallowed.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["name", "email", "password"],
                properties: {
                  name: { type: "string", minLength: 2, maxLength: 100, example: "Aarav Sharma" },
                  email: { type: "string", format: "email", example: "aarav@example.com" },
                  password: { type: "string", minLength: 8, maxLength: 128, example: "Password123!" },
                  role: { type: "string", enum: ["customer", "restaurant", "rider"], default: "customer" },
                  phone: { type: "string", minLength: 7, maxLength: 20, example: "9876543210" },
                },
              },
            },
          },
        },
        responses: {
          201: {
            description: "User registered",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    message: { type: "string" },
                    user: { $ref: "#/components/schemas/UserPublic" },
                  },
                },
              },
            },
          },
          400: { description: "Validation failed", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          409: { description: "Email already exists", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          429: { description: "Rate limit exceeded (includes Retry-After header)", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
        },
      },
    },
    "/api/auth/login": {
      post: {
        tags: ["Auth"],
        summary: "Authenticate and obtain a JWT",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["email", "password"],
                properties: {
                  email: { type: "string", format: "email", example: "aarav@example.com" },
                  password: { type: "string", example: "Password123!" },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: "Login successful",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    message: { type: "string" },
                    token: { type: "string" },
                    user: { $ref: "#/components/schemas/UserPublic" },
                  },
                },
              },
            },
          },
          400: { description: "Validation failed", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          401: { description: "Invalid credentials", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          429: { description: "Rate limit exceeded (includes Retry-After header)", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
        },
      },
    },
    "/api/auth/me": {
      get: {
        tags: ["Auth"],
        summary: "Get current authenticated user profile",
        security: [{ bearerAuth: [] }],
        responses: {
          200: {
            description: "Authenticated user profile",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { user: { $ref: "#/components/schemas/UserPublic" } },
                },
              },
            },
          },
          401: { description: "Missing, invalid, or expired JWT", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
        },
      },
    },
    "/api/orders": {
      post: {
        tags: ["Orders"],
        summary: "Create a new order",
        description:
          "Customer-only endpoint. Totals are always calculated strictly server-side from line items. Supports atomic per-customer idempotency via the optional `Idempotency-Key` header.",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: false,
            schema: { type: "string", minLength: 1, maxLength: 128 },
            description: "Optional key preventing duplicate order creation for retries by the same customer.",
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["restaurantId", "items"],
                properties: {
                  restaurantId: { type: "string", example: "676c1f2e3a4b5c6d7e8f9a01" },
                  items: { type: "array", minItems: 1, maxItems: 50, items: { $ref: "#/components/schemas/OrderItemInput" } },
                  pickupLocation: {
                    type: "object",
                    required: ["latitude", "longitude"],
                    properties: {
                      latitude: { type: "number", minimum: -90, maximum: 90, example: 12.9716 },
                      longitude: { type: "number", minimum: -180, maximum: 180, example: 77.5946 },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          201: {
            description: "Order created",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    message: { type: "string" },
                    order: { $ref: "#/components/schemas/Order" },
                  },
                },
              },
            },
          },
          200: {
            description: "Idempotent replay returned existing order",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    message: { type: "string" },
                    idempotentReplay: { type: "boolean", example: true },
                    order: { $ref: "#/components/schemas/Order" },
                  },
                },
              },
            },
          },
          400: {
            description: "Validation failed or invalid Idempotency-Key",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
                example: { message: "Validation failed", code: "VALIDATION_ERROR" },
              },
            },
          },
          401: {
            description: "Missing, invalid, or expired JWT",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
                example: { message: "Authentication token is required", code: "UNAUTHORIZED" },
              },
            },
          },
          403: {
            description: "Customer role required (or denied by CORS policy)",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
                example: { message: "Customer access required", code: "FORBIDDEN" },
              },
            },
          },
          404: {
            description: "Restaurant not found or inactive",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
                example: { message: "Restaurant not found", code: "RESTAURANT_NOT_FOUND" },
              },
            },
          },
        },
      },
    },
    "/api/orders/{id}": {
      get: {
        tags: ["Orders"],
        summary: "Get order details",
        description: "Authorized strictly for owning customer, owning restaurant, assigned rider, or admin (IDOR protected).",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "Order details",
            content: {
              "application/json": {
                schema: { type: "object", properties: { order: { $ref: "#/components/schemas/Order" } } },
              },
            },
          },
          400: { description: "Invalid order ID", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          403: { description: "Forbidden", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          404: { description: "Order not found", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
        },
      },
    },
    "/api/orders/{id}/status": {
      post: {
        tags: ["Orders"],
        summary: "Transition order status along legal state machine",
        description: [
          "Legal transitions: `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`. Cancellation permitted only from `PLACED` or `ACCEPTED`.",
          "- Restaurant owner: `ACCEPTED` (requires `paymentStatus === PAID`), `READY` (triggers async BullMQ dispatch outbox), `CANCELLED`.",
          "- Assigned rider: `PICKED_UP`, `DELIVERED` (immediately releases rider capacity slot).",
          "- Customer owner: `CANCELLED` (from `PLACED` or `ACCEPTED`).",
          "- Admin: `CANCELLED`.",
          "Emits Socket.IO `order:status` strictly after DB persistence.",
        ].join("\n"),
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["status"],
                properties: {
                  status: {
                    type: "string",
                    enum: ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"],
                  },
                  reason: { type: "string", minLength: 1, maxLength: 300 },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: "Order status updated",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    message: { type: "string" },
                    order: { $ref: "#/components/schemas/Order" },
                  },
                },
              },
            },
          },
          400: { description: "Invalid ID or body", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          403: { description: "Forbidden for role or ownership", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          404: { description: "Order not found", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          409: {
            description: "Invalid transition, payment required, cancellation disallowed, or concurrent state conflict",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
    "/api/orders/{id}/track": {
      get: {
        tags: ["Orders"],
        summary: "Get persisted order tracking snapshot",
        description:
          "Returns current order status, payment/dispatch status, latest persisted rider location, and straight-line approximate ETA (or null when coordinates are unavailable). For live push updates, subscribe to Socket.IO room `order:<orderId>` via event `tracking:join` (see API description above).",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "Tracking snapshot",
            content: { "application/json": { schema: { $ref: "#/components/schemas/TrackingSnapshot" } } },
          },
          400: { description: "Invalid order ID", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          403: { description: "Forbidden", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          404: { description: "Order not found", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
        },
      },
    },
    "/api/riders/{id}/location": {
      post: {
        tags: ["Riders"],
        summary: "Update authenticated rider's location",
        description:
          "Writes to Redis GEO (`riders:geo`) + `rider:lastSeen:<riderId>` first (fails fast with 503 if Redis is unavailable), persists GeoJSON `[longitude, latitude]` in MongoDB, and emits Socket.IO `rider:location` strictly to active assigned order rooms.",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" }, description: "Rider document ID owned by the authenticated user" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["latitude", "longitude"],
                properties: {
                  latitude: { type: "number", minimum: -90, maximum: 90, example: 12.9716 },
                  longitude: { type: "number", minimum: -180, maximum: 180, example: 77.5946 },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: "Location updated",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    message: { type: "string" },
                    rider: {
                      type: "object",
                      properties: {
                        id: { type: "string" },
                        status: { type: "string", enum: ["available", "busy", "offline"] },
                        location: { $ref: "#/components/schemas/GeoPoint" },
                        lastLocationUpdate: { type: "string", format: "date-time" },
                      },
                    },
                  },
                },
              },
            },
          },
          400: { description: "Invalid rider ID or coordinates", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          403: { description: "Rider role or ownership required", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          404: { description: "Rider profile not found", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          429: { description: "Rate limit exceeded (includes Retry-After header)", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          503: { description: "Redis unavailable", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
        },
      },
    },
    "/api/riders/{id}/offers": {
      get: {
        tags: ["Riders"],
        summary: "List offers for authenticated rider",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
          {
            name: "status",
            in: "query",
            required: false,
            schema: { type: "string", enum: ["PENDING", "ACCEPTED", "EXPIRED", "REJECTED"] },
          },
          { name: "page", in: "query", required: false, schema: { type: "integer", minimum: 1, default: 1 } },
          { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 50, default: 20 } },
        ],
        responses: {
          200: {
            description: "Paginated list of rider offers",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    riderId: { type: "string" },
                    status: { type: "string" },
                    activeOrders: { type: "integer" },
                    capacity: { type: "integer" },
                    offers: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          id: { type: "string" },
                          offer_id: { type: "string", description: "Alias of id (RiderOffer ID)" },
                          order_id: { type: "string", nullable: true, description: "Associated Order ID" },
                          status: { type: "string", enum: ["PENDING", "ACCEPTED", "EXPIRED", "REJECTED"] },
                          attemptNumber: { type: "integer" },
                          distanceKm: { type: "number", nullable: true },
                          offeredAt: { type: "string", format: "date-time" },
                          expiresAt: { type: "string", format: "date-time" },
                          respondedAt: { type: "string", format: "date-time", nullable: true },
                          isBatch: { type: "boolean", description: "True when offer is part of a 2-order route batch (Bonus A)" },
                          batchId: { type: "string", nullable: true, description: "Shared identifier linking both offers in a batch" },
                          batchOrderIds: { type: "array", items: { type: "string" }, description: "Ordered list of order IDs in the batch route" },
                          routeSummary: {
                            type: "object",
                            nullable: true,
                            description: "Deterministic straight-line-approximate pickup route summary (no road routing)",
                          },
                          surgeMetadata: {
                            type: "object",
                            nullable: true,
                            description: "Local demand/supply surge classification and deterministic scoring breakdown (Bonus B)",
                          },
                          order: { type: "object", nullable: true },
                        },
                      },
                    },
                    pagination: {
                      type: "object",
                      properties: {
                        page: { type: "integer" },
                        limit: { type: "integer" },
                        total: { type: "integer" },
                        totalPages: { type: "integer" },
                      },
                    },
                  },
                },
              },
            },
          },
          400: { description: "Invalid rider ID or status filter", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          403: { description: "Forbidden", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          404: { description: "Rider not found", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
        },
      },
    },
    "/api/riders/{id}/offers/{offerId}/accept": {
      post: {
        tags: ["Riders"],
        summary: "Atomically accept a pending dispatch offer",
        description:
          "Enforces single-rider order ownership and `min(rider.capacity, RIDER_MAX_ACTIVE_ORDERS)` using atomic conditional updates with rollback compensation. Duplicate accepts by the winning rider are idempotent.",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
          { name: "offerId", in: "path", required: true, schema: { type: "string" } },
        ],
        responses: {
          200: {
            description: "Offer accepted (or idempotent replay)",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    message: { type: "string" },
                    idempotentReplay: { type: "boolean" },
                    offer: { type: "object" },
                    order: { type: "object" },
                    rider: { type: "object" },
                  },
                },
              },
            },
          },
          400: { description: "Invalid rider ID or offer ID", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          403: { description: "Forbidden", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          404: { description: "Rider or offer not found", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          409: {
            description: "Expired offer, full rider capacity, offline rider, or order already assigned",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
    "/api/payments/webhook": {
      post: {
        tags: ["Payments"],
        summary: "Signed payment webhook",
        description:
          "Authenticated via HMAC-SHA256 (`X-Signature` header) over the exact raw request body — NOT user JWT. Validates timestamp replay tolerance (`WEBHOOK_TOLERANCE_SECONDS`, default 300s), enforces idempotency via `PaymentWebhookEvent`, and stores `paymentEventId` atomically on the order for crash recovery.",
        security: [{ webhookSignature: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["id", "type"],
                properties: {
                  id: { type: "string", minLength: 1, maxLength: 128, example: "evt_123" },
                  type: { type: "string", example: "payment.succeeded" },
                  data: {
                    type: "object",
                    properties: {
                      order_id: { type: "string", example: "676c1f2e3a4b5c6d7e8f9a0c" },
                      amount: { type: "number", example: 500 },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: "Webhook processed or idempotently replayed",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    received: { type: "boolean", example: true },
                    duplicate: { type: "boolean", example: false },
                    recovered: { type: "boolean" },
                    eventId: { type: "string" },
                    type: { type: "string" },
                    orderId: { type: "string" },
                    paymentStatus: { type: "string" },
                  },
                },
              },
            },
          },
          400: { description: "Missing/malformed signature, invalid JSON, validation error, or amount mismatch", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          401: { description: "Invalid signature or expired timestamp", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          404: { description: "Order not found", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          409: { description: "Order cancelled, already paid with different event, or concurrent conflict", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
        },
      },
    },
    "/api/payments/health": {
      get: {
        tags: ["Payments"],
        summary: "Payment webhook secret configuration indicator",
        responses: {
          200: {
            description: "Non-sensitive status indicator",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", example: "ok" },
                    webhookSecretConfigured: { type: "boolean", example: true },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/api/support/ask": {
      post: {
        tags: ["Support"],
        summary: "Ask a database-backed order support question",
        description:
          "Deterministic tool-based support endpoint (no external paid LLM). Answers `Where is my order?` and `Why is my order late?` strictly from persisted MongoDB order, dispatch, and tracking evidence. Never trusts client-supplied `customerId`.",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["orderId", "question"],
                properties: {
                  orderId: { type: "string", example: "676c1f2e3a4b5c6d7e8f9a0c" },
                  question: { type: "string", minLength: 2, maxLength: 500, example: "Where is my order?" },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: "Evidence-backed answer",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    orderId: { type: "string" },
                    intent: { type: "string" },
                    status: { type: "string" },
                    answer: { type: "string" },
                    eta: { $ref: "#/components/schemas/ApproximateEta" },
                    delayReason: { type: "object", nullable: true },
                    timestamp: { type: "string", format: "date-time" },
                  },
                },
              },
            },
          },
          400: { description: "Validation failed", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          401: { description: "Unauthorized", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          403: { description: "Forbidden (another customer's order)", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          404: { description: "Order not found", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          429: { description: "Rate limit exceeded (includes Retry-After header)", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
        },
      },
    },
    "/api/eval/actors": {
      post: {
        tags: ["Evaluation"],
        summary: "Seed evaluation actors with valid JWTs",
        description:
          "Dynamically gated on every request by `ENABLE_EVAL_ENDPOINT === \"true\"`. Returns `404 EVAL_DISABLED` when disabled. Creates real MongoDB `User` and `Rider` documents with hashed random passwords and optionally seeds Redis GEO.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  riders: { type: "integer", minimum: 0, maximum: 100, default: 0, example: 2 },
                  restaurants: { type: "integer", minimum: 0, maximum: 50, default: 0, example: 1 },
                  customers: { type: "integer", minimum: 0, maximum: 100, default: 0, example: 3 },
                  near: {
                    type: "object",
                    properties: {
                      lat: { type: "number", minimum: -90, maximum: 90, example: 12.9716 },
                      lng: { type: "number", minimum: -180, maximum: 180, example: 77.5946 },
                    },
                  },
                  rider_capacity: { type: "integer", minimum: 1, maximum: 20, default: 2, example: 2 },
                },
              },
            },
          },
        },
        responses: {
          201: {
            description: "Evaluation actors created",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    riders: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          id: { type: "string" },
                          token: { type: "string" },
                          capacity: { type: "integer" },
                        },
                      },
                    },
                    restaurants: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: { id: { type: "string" }, token: { type: "string" } },
                      },
                    },
                    customers: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: { id: { type: "string" }, token: { type: "string" } },
                      },
                    },
                  },
                },
              },
            },
          },
          400: { description: "Validation failed", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
          404: { description: "Disabled via ENABLE_EVAL_ENDPOINT", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
        },
      },
    },
    "/api/eval": {
      post: {
        tags: ["Evaluation"],
        summary: "Legacy admin-only evaluation event endpoint",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["actorType", "actorId", "action"],
                properties: {
                  actorType: { type: "string" },
                  actorId: { type: "string" },
                  action: { type: "string" },
                  data: { type: "object" },
                },
              },
            },
          },
        },
        responses: {
          200: { description: "Evaluation event recorded" },
          400: { description: "Validation error" },
          401: { description: "Unauthorized" },
          403: { description: "Admin access required" },
        },
      },
    },
    "/api/eval/status": {
      get: {
        tags: ["Evaluation"],
        summary: "Check if evaluation endpoints are enabled",
        responses: {
          200: {
            description: "Current evaluation flag status",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    evaluationEndpointEnabled: { type: "boolean" },
                    timestamp: { type: "string", format: "date-time" },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};

export default openApiSpec;
