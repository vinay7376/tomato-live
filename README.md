# Tomato Live - Backend

## Overview
Backend service for the Tomato Live India AI Open Round 2 competition. A real-time food delivery platform with rider tracking, order state management, and real-time updates.

## Technology Stack
- **Node.js** with **Express.js** - API server
- **MongoDB** with **Mongoose** - Database
- **Redis** with GEO support - Rider location tracking
- **BullMQ** - Asynchronous task processing
- **Socket.IO** - Real-time updates
- **JWT** - Authentication
- **Zod** - Input validation
- **Vitest** + **Supertest** - Testing

## Getting Started

### Prerequisites
- Node.js >= 20
- MongoDB instance
- Redis instance

### Environment Configuration
Copy `.env.example` to `.env` and fill in the values:

```bash
cp .env.example .env
```

### Installation
```bash
npm install
```

### Development
```bash
npm run dev
```

### Testing
```bash
npm test
```

### Build
```bash
npm run build
```

## API Documentation
Interactive Swagger UI is available at `/docs` and the OpenAPI 3.0.3 JSON specification is available at `/openapi.json`.

## Project Structure
```
src/
├── models/         - Mongoose schemas and models
├── routes/         - Express routes
├── middleware/     - Express middleware (auth, error handling)
├── services/       - Business logic services
├── utils/          - Utilities (validation, helpers)
├── app.ts          - Application entry point
└── server.ts       - Server setup
```

## Key Features
1. JWT authentication with customer, restaurant, rider, and admin roles
2. Legal order state machine (PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED)
3. Redis GEO location storage with rider offline detection (60s without ping)
4. Asynchronous BullMQ dispatch with nearest rider selection
5. Socket.IO real-time customer tracking
6. Signed payment webhook with HMAC-SHA256
7. Support ticket system with database-backed status

## Rider Location & Redis GEO (Phase 4)

### Redis Key Structure
- `riders:geo` — Redis GEO sorted set storing active rider positions (`[longitude, latitude]`).
- `rider:lastSeen:<riderId>` — Server-generated UTC ISO timestamp of the rider's last location ping.

### GeoJSON Coordinate Format (MongoDB)
MongoDB stores rider coordinates in GeoJSON order (`[longitude, latitude]`):
```json
{
  "type": "Point",
  "coordinates": [77.5946, 12.9716]
}
```
Riders without a location ping have no `currentLocation` field (no fake default coordinates), so the `2dsphere` index cleanly ignores them.

### Location Update Endpoint
`POST /api/riders/:id/location` (requires `Authorization: Bearer <rider_jwt>`, rider may only update their own profile)

Request body (recommended ping interval: every **5 seconds**):
```json
{
  "latitude": 12.9716,
  "longitude": 77.5946
}
```

Response (`200 OK`):
```json
{
  "message": "Rider location updated successfully",
  "rider": {
    "id": "<riderId>",
    "status": "available",
    "location": {
      "type": "Point",
      "coordinates": [77.5946, 12.9716]
    },
    "lastLocationUpdate": "2026-12-24T15:00:00.000Z"
  }
}
```

### Online / Offline Threshold & Nearby Discovery
- Riders are considered **online** if their last-seen UTC timestamp is within **60 seconds** (`RIDER_OFFLINE_THRESHOLD_SECONDS=60`). Older or missing timestamps are treated as **offline**.
- `discoverNearbyEligibleRiders()` queries Redis GEO within `RIDER_SEARCH_RADIUS_KM` (default `5` km), filters out stale entries, and verifies remaining riders in MongoDB (excluding deleted or `offline` riders).
- Redis is used strictly for candidate discovery; MongoDB remains the authoritative source of truth.

## Asynchronous Smart Dispatch (Phase 5 — BullMQ)

### Running Separate Processes
- **API server:** `npm run dev` (or `npm start`)
- **Dispatch worker:** `npm run worker`

### Architecture & Reliability
- **Trigger:** When a restaurant transitions an order to `READY`, the order's `dispatchStatus` is set to `PENDING` and a `DispatchOutbox` record is upserted in MongoDB before enqueuing an idempotent BullMQ job (`jobId: dispatch-<orderId>`).
- **At-least-once recovery:** Because local MongoDB may run standalone without multi-document transactions, if Redis/BullMQ is down during `READY`, the outbox record remains `PENDING` and the worker's periodic publisher retries `publishPendingDispatchEvents()`.
- **Worker & expiry:** BullMQ (`ioredis` connection with `maxRetriesPerRequest: null`) discovers fresh eligible riders via Phase 4's Redis GEO service, verifies capacity and status in MongoDB, creates a single `PENDING` `RiderOffer` (enforced by a partial unique index on `{ order: 1 }`), and schedules a delayed expiry job (`RIDER_OFFER_TIMEOUT_SECONDS=30`). If unanswered, the offer expires and the next eligible rider is offered automatically.
- **Atomic acceptance & capacity:** `POST /api/riders/:id/offers/:offerId/accept` uses ordered single-document conditional `findOneAndUpdate` calls with explicit compensation/rollback to guarantee:
  - An order is never assigned to two riders.
  - A rider never exceeds `min(rider.capacity, RIDER_MAX_ACTIVE_ORDERS)`.
  - Duplicate accepts by the winning rider are idempotent.

### Rider Offer Endpoints
- `GET /api/riders/:id/offers` — Paginated offers for the authenticated rider (`?status=PENDING&page=1&limit=20`).
- `POST /api/riders/:id/offers/:offerId/accept` — Atomically accepts a `PENDING`, unexpired offer.

## Real-Time Tracking (Phase 6 — Socket.IO)

### Socket Authentication
Connect with a valid JWT via `socket.handshake.auth.token`:
```js
import { io } from "socket.io-client";
const socket = io("http://localhost:3000", { auth: { token: "<jwt>" } });
```
Deleted, inactive, invalid, or expired tokens are rejected during handshake.

### Order Tracking Rooms & Events
- **Subscribe:** `socket.emit("tracking:join", orderId, (ack) => ...)` (also supports `join-order`).
  - Authorized strictly server-side for the owning customer, owning restaurant, assigned rider, or admin.
  - Room format: `order:<orderId>`.
  - Returns & emits `tracking:snapshot` immediately on join (and after reconnect) with current status, payment status, latest rider location, and approximate ETA.
- **Live events:**
  - `rider:location` — `{ orderId, riderId, location, eta, timestamp }` broadcast strictly to the rider's active assigned orders.
  - `order:status` — `{ orderId, orderNumber, status, previousStatus, paymentStatus, dispatchStatus, timestamp }` emitted only after DB persistence succeeds.
- **REST snapshot:** `GET /api/orders/:id/track` (JWT + strict ownership/IDOR protection).

### Approximate ETA
Uses straight-line (Haversine) distance and `ETA_AVERAGE_SPEED_KMH` (default `25` km/h). Clearly labeled `basis: "straight-line-approximate"`. Does not include road routing or live traffic, and returns `null` when coordinates are unavailable.

## Signed Payment Webhook (Phase 6)

- **Endpoint:** `POST /api/payments/webhook` (authenticated via HMAC-SHA256, NOT user JWT).
- **Header:** `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>`
- **Signature formula:** `HMAC_SHA256(WEBHOOK_SECRET, "<t>.<exact raw request body>")`
- **Replay protection:** `WEBHOOK_TOLERANCE_SECONDS` (default `300` seconds).
- **Test secret (`.env.example`):** `whsec_aiopen_r2_test`
- **Payload:**
```json
{
  "id": "evt_123",
  "type": "payment.succeeded",
  "data": { "order_id": "<orderId>", "amount": 500 }
}
```
- **Idempotency & recovery:** Processed event IDs are stored in MongoDB (`PaymentWebhookEvent`) with a unique index on `eventId`. Duplicate deliveries return `200 { duplicate: true }`. Failed or stale `PROCESSING` events can be safely retried.

## License
MIT