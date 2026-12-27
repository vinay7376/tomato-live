# Tomato Live — Architecture Guide

This document describes the **actual implemented architecture** of the Tomato Live backend (`src/`, `tests/`, `scripts/`, `Dockerfile`, `docker-compose.yml`).

---

## 1. System Overview

Tomato Live is an **ES Module Node.js (≥ 20) + Express 5** backend designed as **two independently runnable OS processes** communicating through MongoDB and Redis:

- **API Server (`src/server.js` → `src/app.js`):** Serves REST endpoints, OpenAPI JSON (`/openapi.json`), Swagger UI (`/docs`), health/readiness probes (`/health`, `/ready`), and an authenticated Socket.IO 4 server on the same HTTP port.
- **Dispatch Worker (`src/workers/dispatch.worker.js`):** Consumes BullMQ jobs from `"order-dispatch"` (`concurrency: 5`) and runs a `5000ms` reconciliation loop for missing outbox rows, pending outbox events, and crashed rider capacity reservations.
- **MongoDB (authoritative source of truth):** Persists users, riders, orders, offers, dispatch outbox events, and payment webhook events.
- **Redis 7 (`noeviction`):** Powers fast `GEOADD`/`GEOSEARCH` rider discovery (`riders:geo`), 60-second freshness tracking (`rider:lastSeen:<riderId>`), and BullMQ queues/delayed expiry jobs.

---

## 2. High-Level Component Diagram

```mermaid
flowchart LR
  Clients["Customers / Restaurants / Riders / Evaluators"]
  Payments["Payment Provider (HMAC Webhook)"]

  subgraph DockerHost["Application Runtime"]
    API["API Server (Express 5 + Socket.IO)<br/>npm start"]
    Worker["Dispatch Worker (BullMQ)<br/>npm run worker"]
  end

  Mongo[("MongoDB 7/8<br/>Authoritative Source of Truth")]
  Redis[("Redis 7 (noeviction)<br/>GEO + lastSeen + BullMQ")]

  Clients -- "REST + JWT / WebSocket" --> API
  Payments -- "POST /api/payments/webhook (X-Signature)" --> API
  API -- "Mongoose CRUD + Atomic findOneAndUpdate" --> Mongo
  API -- "GEOADD / SET lastSeen / Queue.add" --> Redis
  Worker -- "BRPOP / Delayed Jobs (ioredis)" --> Redis
  Worker -- "GEOSEARCH / GET lastSeen (node-redis)" --> Redis
  Worker -- "Offers / Outbox / Reconciliation" --> Mongo
```

---

## 3. API Request Lifecycle

1. **Security & Proxy Middleware (`src/app.js`):** `x-powered-by` disabled, explicit `TRUST_PROXY` (`src/config/env.config.js`), lightweight security headers (`nosniff`, `DENY`, `no-referrer`, `same-origin`).
2. **Raw-Body Capture:** `express.json({ verify })` preserves exact bytes on `req.rawBody` for HMAC-SHA256 webhook verification.
3. **Unified CORS Policy:** `createCorsOriginHandler` shared across Express and Socket.IO; allows origin-less server-to-server requests (webhooks/CLI) and rejects unauthorized browser origins with `403 CORS_ORIGIN_DENIED`.
4. **Authentication & RBAC (`src/middleware/auth.middleware.js`):** Protected routes verify JWT Bearer tokens, reload the user from MongoDB (rejects deleted/inactive accounts), and check role helpers (`isCustomer`, `isRestaurant`, `isRider`, `isAdmin`).
5. **Validation & Domain Logic:** Zod schemas strip unknown client fields (`totalAmount`, `customerId`, `riderId`, `status` spoofing) and return structured `400 VALIDATION_ERROR` responses.
6. **Error Normalization (`src/middleware/error.middleware.js`):** Converts Mongoose validation (`400`), duplicate key (`409`), `CastError` (`400`), and application errors into `{ message, code, errors? }`; masks `500` details when `NODE_ENV=production`.

---

## 4. Order Lifecycle State Machine

Implemented in `src/models/Order.model.js` and enforced atomically in `src/routes/order.routes.js`.

```mermaid
stateDiagram-v2
  [*] --> PLACED: Customer POST /api/orders
  PLACED --> ACCEPTED: Restaurant (requires paymentStatus=PAID)
  PLACED --> CANCELLED: Customer / Restaurant / Admin
  ACCEPTED --> READY: Restaurant (upserts DispatchOutbox + enqueues BullMQ)
  ACCEPTED --> CANCELLED: Customer / Restaurant / Admin (releases rider if set)
  READY --> PICKED_UP: Assigned Rider
  PICKED_UP --> DELIVERED: Assigned Rider (releases rider capacity)
  DELIVERED --> [*]
  CANCELLED --> [*]
```

- Invalid transitions return `409 INVALID_STATUS_TRANSITION` (or `409 CANCELLATION_NOT_ALLOWED`).
- Accepting an unpaid order returns `409 PAYMENT_REQUIRED`.
- Concurrent state updates use atomic `Order.findOneAndUpdate({ _id, status: currentStatus }, { $set: updateFields })` — losers receive `409 ORDER_STATE_CONFLICT`.

---

## 5. Asynchronous Dispatch Sequence Diagram

```mermaid
sequenceDiagram
  participant Rest as Restaurant
  participant API as API Server
  participant DB as MongoDB
  participant Q as Redis / BullMQ
  participant W as Dispatch Worker
  participant R as Nearest Eligible Rider

  Rest->>API: POST /api/orders/:id/status { READY }
  API->>DB: Update Order status=READY, dispatchStatus=PENDING
  API->>DB: Upsert DispatchOutbox (order, status=PENDING)
  API->>Q: enqueueOrderDispatch(jobId="dispatch-<orderId>")
  API-->>Rest: 200 OK (non-blocking)

  Q->>W: Deliver dispatch-order job
  W->>Q: GEOSEARCH riders:geo (radius 5km, COUNT 50)
  W->>Q: Filter fresh lastSeen <= 60s
  W->>DB: Verify status!=offline, capacity, not previously offered
  W->>DB: Create RiderOffer (status=PENDING, expiresAt=+30s)
  W->>Q: Schedule delayed expire-offer job (+30s)

  R->>API: GET /api/riders/:id/offers?status=PENDING
  R->>API: POST /api/riders/:id/offers/:offerId/accept
  API->>DB: 1. Reserve rider activeOrders (+1)
  API->>DB: 2. Claim offer PENDING -> ACCEPTED
  API->>DB: 3. Assign order (status=READY, rider=null)
  API-->>R: 200 OK (assigned)
```

---

## 6. Rider Offer Expiry & Retry Flow

1. When `processDispatchJob` creates a `RiderOffer`, it schedules a delayed BullMQ job `expire-offer-<offerId>` with delay `RIDER_OFFER_TIMEOUT_SECONDS * 1000` (default `30s`).
2. When that job runs, `processOfferExpiryJob` performs an atomic conditional update:
   ```js
   RiderOffer.findOneAndUpdate(
     { _id: offerId, status: "PENDING", expiresAt: { $lte: now } },
     { $set: { status: "EXPIRED", respondedAt: now } }
   )
   ```
   - If the offer was already `ACCEPTED`, the job cleanly returns `{ status: "NO_OP" }`.
   - If it expired, `processDispatchJob` immediately runs again, excludes all riders who already received an offer for this order, and offers the next nearest eligible rider.
3. If no riders remain eligible, the order transitions to `dispatchStatus: "NO_RIDER_AVAILABLE"`.

---

## 7. Concurrent Assignment Protection

Because local/single-node MongoDB may run standalone without multi-document ACID transactions, Tomato Live guarantees safety through **ordered single-document atomic `findOneAndUpdate` predicates + partial unique indexes + explicit compensation**:

- **At most one active offer per order:** Partial unique index `{ order: 1 }` where `status: "PENDING"` on `RiderOffer`.
- **Single-winner offer acceptance (`acceptRiderOffer`):**
  1. Reserve rider capacity slot (`$lt: ["$activeOrders", { $min: ["$capacity", maxActiveOrders] }]`, `$inc: { activeOrders: 1 }`).
  2. Atomically claim unexpired `PENDING` offer (`PENDING → ACCEPTED`). On failure, call `releaseRiderCapacity()`.
  3. Atomically assign order (`{ _id, status: "READY", rider: null }`). On failure, call `releaseRiderCapacity()` and flip offer to `EXPIRED`.
- **Idempotent replay:** Winning rider re-sending accept on their already-assigned order receives `200 { idempotentReplay: true }`.

---

## 8. Rider Capacity Lifecycle

- Effective capacity per rider: `min(rider.capacity, RIDER_MAX_ACTIVE_ORDERS)` (default `RIDER_MAX_ACTIVE_ORDERS=2`).
- **Reservation:** Incremented atomically inside `acceptRiderOffer`; rider status becomes `busy`.
- **Release (`releaseRiderCapacity`):** Uses an atomic MongoDB aggregation pipeline update with `{ updatePipeline: true }` (required by Mongoose 9):
  - Decrements `activeOrders` only when `activeOrders > 0`.
  - Transitions `busy → available` only when `activeOrders` reaches `0`.
  - Clears `currentOrderId` only if it equals the completed/cancelled `orderId`.
  - Called immediately in `src/routes/order.routes.js` after atomic persistence of `DELIVERED` or `CANCELLED` (when a rider is assigned), and during rollback compensation in `acceptRiderOffer`.
- **Crash Reconciliation:** `reconcileRiderCapacity` (every `5s`, `10s` grace window) expires orphaned `ACCEPTED` offers and safely lowers `activeOrders` down to actual assigned active orders (`ACCEPTED`, `READY`, `PICKED_UP`).

---

## 9. MongoDB Data Model & Key Indexes

| Collection / Model | Purpose | Key Indexes |
| --- | --- | --- |
| `User` | Accounts (`customer`, `restaurant`, `rider`, `admin`), `password` (`select: false`) | Unique normalized `email` |
| `Rider` | GeoJSON `currentLocation` (no fake default), `status`, `capacity`, `activeOrders` | `2dsphere` on `currentLocation`; `{ status: 1, currentLocation: "2dsphere" }` |
| `Order` | Lifecycle state machine, `items`, server `totalAmount`, `paymentStatus`, `paymentEventId`, `dispatchStatus`, `idempotencyKey` | Unique `orderNumber`; unique partial `{ customer: 1, idempotencyKey: 1 }`; `{ status: 1 }`; `{ customer: 1, createdAt: -1 }`; `{ restaurant: 1, status: 1 }`; `{ rider: 1, status: 1 }` |
| `RiderOffer` | Timed per-rider dispatch offers (optional Bonus A batch & Bonus B surge metadata) | Unique partial `{ order: 1 }` (`status: "PENDING"`); sparse `{ batchId: 1 }`; `{ rider: 1, status: 1, createdAt: -1 }`; `{ order: 1, rider: 1 }`; `{ status: 1, expiresAt: 1 }` |
| `DispatchOutbox` | Reliable at-least-once dispatch events | Unique `{ order: 1 }`; `{ status: 1, createdAt: 1 }` |
| `PaymentWebhookEvent` | Idempotent webhook processing log | Unique `eventId`; stale `PROCESSING` recovery via `updatedAt` |

---

## 10. Redis GEO Location Design

Implemented in `src/services/riderLocation.service.js` using `redis@6.4.0`:

- **`riders:geo`:** Redis GEO sorted set storing `[longitude, latitude]` per rider ID.
- **`rider:lastSeen:<riderId>`:** UTC ISO timestamp of the rider's last ping.
- **Write ordering (`POST /api/riders/:id/location`):** Writes Redis GEO + `lastSeen` **first** (fails fast with `503` during Redis outage before mutating MongoDB), then persists MongoDB; performs best-effort Redis rollback if MongoDB save fails.
- **Discovery (`discoverNearbyEligibleRiders`):** `GEOSEARCH ... WITHDIST SORT ASC COUNT 50` → filter `elapsed <= RIDER_OFFLINE_THRESHOLD_SECONDS` (`60s`) → revalidate in MongoDB (`status != "offline"`).

---

## 11. BullMQ Queue & Worker Architecture

- **Queue name:** `"order-dispatch"` (`src/config/dispatch.config.js`).
- **Job types:** `dispatch-order` (idempotent `jobId: dispatch-<orderId>`) and `expire-offer` (delayed, `jobId: expire-offer-<offerId>`).
- **Retry policy:** `attempts: 3`, exponential backoff (`1000ms` base), `removeOnComplete` (`age: 3600, count: 1000`), `removeOnFail` (`age: 86400, count: 1000`).
- **Worker connection:** Dedicated `ioredis` configuration with `maxRetriesPerRequest: null` (required by BullMQ). Requires Redis `maxmemory-policy noeviction`.
- **Worker concurrency:** `5` concurrent jobs per worker process.
- **Reconciliation loop (`5000ms`):**
  1. `reconcileMissingDispatchOutbox({ limit: 25, graceMs: 5000 })` — recovers `READY` orders missing an outbox row.
  2. `publishPendingDispatchEvents({ limit: 25 })` — retries unpublished `PENDING` outbox rows.
  3. `reconcileRiderCapacity({ limit: 50, graceMs: 10000 })` — reclaims capacity leaked by hard crashes.

---

## 12. Real-Time Socket.IO Tracking Architecture

Implemented in `src/sockets/tracking.socket.js`:

- **Handshake Auth:** Requires valid JWT via `socket.handshake.auth.token`; reloads user from MongoDB to reject deleted/inactive accounts.
- **Room Authorization:** Room name `order:<orderId>`. Only owning customer, owning restaurant, assigned rider, or admin can join (`tracking:join` / `join-order`).
- **Initial Snapshot:** Immediately returns/emits `tracking:snapshot` on join or reconnect with status, rider location, and approximate ETA.
- **Broadcast Isolation:**
  - `rider:location` emitted only to rooms of that rider's currently assigned active orders (`ACCEPTED`, `READY`, `PICKED_UP`).
  - `order:status` emitted only after successful MongoDB `findOneAndUpdate`.
- **ETA (`src/utils/eta.js`):** Haversine straight-line distance divided by `ETA_AVERAGE_SPEED_KMH` (`25` km/h default), labeled `basis: "straight-line-approximate"`. Returns `null` when coordinates are unavailable.

---

## 13. Payment Webhook HMAC Verification & Idempotency

Implemented in `src/routes/payment.routes.js`, `src/utils/webhookSignature.js`, and `src/services/paymentWebhook.service.js`:

- **Header:** `X-Signature: t=<unix_seconds>,v1=<hex_hmac_sha256>`.
- **Exact raw body verification:** Computes `HMAC_SHA256(WEBHOOK_SECRET, "<t>.<exact raw request body>")` using timing-safe comparison (`crypto.timingSafeEqual`). Any whitespace or JSON key-order change invalidates the signature.
- **Replay protection:** Rejects timestamps outside `WEBHOOK_TOLERANCE_SECONDS` (default `300s`).
- **Idempotency & crash recovery:** Unique `eventId` in `PaymentWebhookEvent`. Stores winning `paymentEventId` atomically on `Order` alongside `paymentStatus: "PAID"` so a retry after a crash recovers idempotently (`200 { duplicate: true, recovered: true }`), while a **different** event ID against an already-paid order is rejected with `409 ORDER_ALREADY_PAID`.

---

## 14. AI Support Tools & Flow

Implemented in `src/routes/support.routes.js` and `src/services/support.service.js` (deterministic, database-backed, zero paid external LLM dependency):

- Identity comes strictly from JWT (`req.user`); spoofed `customerId` in body is stripped by Zod.
- Ownership is enforced **before** any tracking or dispatch tool runs (`403` for another customer's order, `404` for nonexistent).
- Tools:
  1. `toolGetOrderStatus` — fetches real `Order` document.
  2. `toolGetRiderLocationAndEta` — reuses `buildTrackingSnapshot` (`null` if missing; never fabricates).
  3. `toolGetDispatchEvidence` — fetches persisted `RiderOffer` / `DispatchOutbox` history.
  4. `classifyDelayReason` — classifies strictly from persisted DB evidence into 14 codes (`PAYMENT_PENDING`, `PAYMENT_FAILED`, `AWAITING_RESTAURANT_ACCEPTANCE`, `RESTAURANT_PREPARING`, `NO_RIDER_AVAILABLE`, `DISPATCH_FAILED`, `OFFER_EXPIRY_RETRIES`, `AWAITING_RIDER_ACCEPTANCE`, `RIDER_LOCATION_STALE`, `AWAITING_PICKUP`, `EN_ROUTE`, `DELIVERED`, `CANCELLED`, `INSUFFICIENT_EVIDENCE`).

---

## 15. Authentication & Authorization Boundaries

- **Roles:** `customer`, `restaurant`, `rider`, `admin` (public `/api/auth/register` forbids `admin`).
- **Passwords:** Hashed with `bcryptjs` (salt rounds `10`); `password` field uses `select: false` and is stripped from serialization.
- **Evaluation endpoint:** `POST /api/eval/actors` dynamically checks `ENABLE_EVAL_ENDPOINT === "true"` on every request (`404 EVAL_DISABLED` otherwise). Legacy `POST /api/eval` retains `authenticateJWT` + admin-only `403`.
- **Production env validation (`src/config/env.config.js`):** In `NODE_ENV=production`, validates `MONGODB_URI` (`mongodb://` / `mongodb+srv://`, multi-host seed list check), `REDIS_URL` (`redis://` / `rediss://`), `JWT_SECRET`, `WEBHOOK_SECRET`, `CORS_ORIGIN` (no wildcard `*`, no paths/credentials, no localhost), and explicit `TRUST_PROXY` (no unbounded `true`). Never logs secrets.
- **Redis initial connect retry (`src/config/redis.js`):** Caps initial startup retries at `3` so API/worker fail fast and disconnect MongoDB on dead Redis; keeps automatic exponential backoff reconnection (up to `5000ms`) after first `"ready"` event.

---

## 16. Failure Handling & Consistency Trade-offs

- **No distributed 2PC:** MongoDB and Redis do not share one transaction. Writes are ordered to fail safely (`Redis → MongoDB` on location pings; `MongoDB Order → DispatchOutbox → BullMQ` on `READY`; `MongoDB Order+paymentEventId → PaymentWebhookEvent` on payment).
- **Standalone MongoDB compatibility:** Single-document atomic `findOneAndUpdate` + partial unique indexes + compensation + periodic reconciliation eliminate the need for multi-document transactions.
- **Bounded readiness probe:** `GET /ready` wraps Redis `ping()` with a `1500ms` timeout so stalled TCP sockets return `503` promptly without leaking internals.

---

## 17. Docker Deployment Architecture

`Dockerfile` uses a 2-stage `node:20-alpine` build (`npm ci --omit=dev --ignore-scripts`, `USER node`, `NODE_ENV=production`). `docker-compose.yml` defines four separate services:

- `mongodb` (`mongo:7`, internal-only, persistent volume `mongodb_data`, `mongosh` healthcheck)
- `redis` (`redis:7-alpine`, `--appendonly yes --maxmemory-policy noeviction`, internal-only, persistent volume `redis_data`, `redis-cli ping` healthcheck)
- `api` (`npm start`, bound `127.0.0.1:${PORT:-3000}:3000`, healthcheck on `GET /ready`)
- `worker` (`npm run worker`, same image, separate process, no HTTP healthcheck)

---

## 18. Scaling Considerations (50,000 Orders/Day)

At 50,000 orders/day (~`0.58` orders/sec average, ~`5–10` orders/sec peak):

- **Current G2 simulator verified:** `300` orders / `100` moving riders (`600` movement updates, avg `154.3` m, max `207.71` m) in `158.28s` (`13,204` requests, `83.42 RPS`, `0` 5xx, `0` double assignments, `0` capacity violations).
- **Known optimizations before heavy multi-region scale:**
  1. Batch `filterOnlineRiderCandidates` Redis `GET` calls into a single `MGET`.
  2. Make `findNearbyRiderCandidates` `COUNT` configurable above `50` for dense hubs.
  3. Add compound index `{ status: 1, dispatchStatus: 1, updatedAt: 1 }` on `Order` for `reconcileMissingDispatchOutbox`.
  4. Add an overlap guard on the worker's `5000ms` reconciliation `setInterval`.
  5. Attach `@socket.io/redis-adapter` if horizontally scaling API replicas > 1.
  6. Add Redis-backed rate limiting tuned separately for webhooks, rider GPS pings, and auth.

---

## 20. Bonus A & B: Two-Order Batching & Surge-Aware Assignment

### Bonus A — Two-Order Route Batching (`ENABLE_ORDER_BATCHING=true`)
- **Eligibility:** When a rider has `remainingCapacity >= 2` and `findCompatibleBatchPartner` finds one other unassigned, `PAID`, `READY` order from the **same restaurant** within `BATCH_MAX_PICKUP_DISTANCE_KM` (default `1.0 km`) with no active `PENDING`/`ACCEPTED` offer.
- **Route Summary:** `buildBatchRouteSummary` orders both pickups deterministically using straight-line Haversine distance (`basis: "straight-line-approximate"`, no road routing or traffic claims).
- **Coordination & Safety:** Creates two linked `RiderOffer` documents sharing `batchId` and `batchOrders`. The existing partial unique index `{ order: 1 }` (`status: "PENDING"`) prevents either order from being offered concurrently by another worker; if the second insert hits `11000`, the primary offer is deleted and dispatch falls back to single-order mode.
- **All-or-Nothing Acceptance:** `acceptRiderOffer` atomically (1) reserves `2` rider capacity slots (`activeOrders + 2 <= min(capacity, maxActiveOrders)`), (2) claims both unexpired `PENDING` offers, and (3) assigns both `READY` unassigned orders. Any failure rolls back assigned orders, marks batch offers `EXPIRED`, and calls `releaseRiderCapacity(riderId, { count: 2 })`.
- **Expiry:** `processOfferExpiryJob` expires all sibling `PENDING` offers sharing `batchId` before retrying dispatch.
- **Idempotent Replay:** Re-accepting an already-`ACCEPTED` batch offer returns `200 { idempotentReplay: true, isBatch: true, batchOrders }` without incrementing capacity.

### Bonus B — Surge-Aware Deterministic Assignment (`ENABLE_SURGE_ASSIGNMENT=true`)
- **Demand vs. Supply:** `computeLocalSurgeMetrics` counts actual unassigned `PAID` + `READY` orders in MongoDB within `SURGE_RADIUS_KM` (default `5 km`) divided by `eligibleCandidates.length`:
  - `NEUTRAL` (`ratio < 1.0`): Preserves exact nearest-rider order (`NEAREST_ELIGIBLE`).
  - `ELEVATED` (`1.0 <= ratio < SURGE_HIGH_RATIO`) / `HIGH` (`ratio >= SURGE_HIGH_RATIO`, default `1.5`): Activates deterministic balancing (`SURGE_ELEVATED_BALANCED` / `SURGE_HIGH_BALANCED`).
- **Deterministic Score:** `distanceKm + activeOrders * 0.6 + stalenessFactor * 0.35 - Math.min(remainingCapacity - 1, 2) * 0.25`.
- **Stable Tie-Breakers:** `candidateScore` → `distanceKm` → `activeOrders` → `riderId`. Zero randomness; never mutates customer `total`/`totalAmount`.
- **Observability:** Persists `surgeMetadata` (`surgeRatio`, `surgeLevel`, `localDemand`, `localSupply`, `distanceKm`, `activeOrders`, `remainingCapacity`, `candidateScore`, `selectionReason`) on created `RiderOffer` documents and exposes it on `GET /api/riders/:id/offers`.

---

## 21. Known Limitations & Future Improvements

- ETA is straight-line (Haversine), not road-network routing or live traffic.
- AI support is deterministic tool-based (no external LLM natural-language generation).
- Rate limiting is not yet enabled.
- Socket.IO runs in-memory on a single API instance (needs Redis adapter for horizontal API scaling).
- Load-test runner (`scripts/load-test.js`) tracks runner process RSS/heap, not child API/worker memory.
- 3 pre-existing dev-only transitive `npm audit` advisories under `vitest@3` (production image has **0** vulnerabilities).
