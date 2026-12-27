# Tomato Live — Backend API

Real-time food delivery backend built for **AccioJob India AI Open Round 2**. Supports role-based JWT auth, legal order state machine with idempotency, Redis GEO rider tracking, asynchronous BullMQ dispatch with 30-second offer expiry and crash recovery, authenticated Socket.IO tracking, HMAC-SHA256 signed payment webhooks, deterministic database-backed AI support, and OpenAPI 3.0.3 / Swagger documentation.

### Live Deployment (Render + MongoDB Atlas + Upstash Redis TLS)
- **Live API Base URL:** https://tomato-live-3k5z.onrender.com
- **Swagger UI:** https://tomato-live-3k5z.onrender.com/docs/
- **OpenAPI 3.0.3 Spec:** https://tomato-live-3k5z.onrender.com/openapi.json
- **Liveness / Readiness:** [GET /health](https://tomato-live-3k5z.onrender.com/health) · [GET /ready](https://tomato-live-3k5z.onrender.com/ready)

*(Note: `GET /` returns service discovery JSON with links to `/docs/`, `/health`, `/ready`, and `/openapi.json`. On Render Free tier, the first request after idle sleep may take ~30–60s to wake up.)*

---

## Key Features Implemented

- **Authentication & RBAC (`M1`):** JWT auth for `customer`, `restaurant`, `rider`, and `admin` roles; `bcryptjs` hashing; `select: false` password protection; public admin registration blocked.
- **Order State Machine (`M2`):** Legal transitions `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` (cancellation only from `PLACED`/`ACCEPTED`), server-side total calculation, atomic `Idempotency-Key` support, and strict ownership/IDOR checks.
- **Rider Location & Redis GEO (`M3`):** GeoJSON `[longitude, latitude]` in MongoDB (`2dsphere` index) + Redis GEO (`riders:geo`) + UTC freshness tracking (`rider:lastSeen:<riderId>`); riders become offline after `60s` without a ping.
- **Async BullMQ Dispatch (`M4`):** Separate worker process (`npm run worker`), outbox + recovery loop, nearest eligible rider selection, 30-second delayed offer expiry + next-rider fallback, atomic single-winner assignment, rider capacity enforcement, and immediate capacity release on `DELIVERED`/`CANCELLED`.
- **Real-Time Tracking (`M5`):** Authenticated Socket.IO rooms (`order:<orderId>`), initial/reconnect `tracking:snapshot`, live `order:status` and `rider:location` updates, straight-line approximate ETA, plus REST `GET /api/orders/:id/track`.
- **Signed Payment Webhook (`M6`):** `POST /api/payments/webhook` verifies `X-Signature` (HMAC-SHA256 over exact raw request body + timestamp replay window), processes duplicates idempotently, recovers after crashes via `paymentEventId`, and blocks order acceptance until `paymentStatus === PAID`.
- **AI Support & Eval Actors (`M7`):** Deterministic DB-backed `POST /api/support/ask` (no external LLM integration, 14 delay reason codes) and dynamically gated `POST /api/eval/actors` (`ENABLE_EVAL_ENDPOINT=true`).
- **Bonus A — Two-Order Batching:** Coordinated same-restaurant batch offers via a durable `DispatchBatch` saga (`CREATING → PENDING → ACCEPTING → ACCEPTED / ROLLING_BACK → FAILED / EXPIRED`), atomic single-reservation acceptance, idempotent capacity rollback, crash-safe redispatch (`redispatchCompleted`), bounded cursor partner search (`batchSize = 25`, `maxScanned = 200`), and automatic single-order fallback.
- **Bonus B — Surge-Aware Assignment:** Deterministic demand-to-supply scoring using actual unassigned `PAID` + `READY` demand vs. fresh online eligible supply; preserves exact nearest-rider order when `NEUTRAL`, balances load/freshness/capacity when `ELEVATED`/`HIGH`, uses stable tie-breakers, and never alters customer pricing.
- **Bonus C — Rate Limiting:** Fixed-window limits with `429` + `Retry-After` on auth, rider location, and support endpoints (webhooks and eval endpoints intentionally excluded).
- **Production Hardening & Docs:** Fail-fast prod env validation (`env.config.js`), bounded `1500ms` `GET /ready`, unified Express + Socket.IO CORS, strict `TRUST_PROXY`, security headers, OpenAPI `3.0.3` (`/openapi.json`), Swagger UI (`/docs`), and multi-stage non-root Docker + Compose setup.

---

## Technology Stack

- **Runtime:** Node.js `>=20.0.0`, JavaScript ES Modules (`"type": "module"`)
- **HTTP & Realtime:** Express `^5.3.0`, Socket.IO `^4.8.4`, CORS `^2.8.5`
- **Data & Queues:** MongoDB + Mongoose `^9.13.6`, Redis `^6.4.0` (`node-redis` GEO), BullMQ `^6.9.0` + `ioredis` `^6.2.0`
- **Auth & Validation:** `jsonwebtoken`, `bcryptjs`, Zod `^4.6.7`, `dotenv`
- **API Docs:** OpenAPI `3.0.3`, `swagger-ui-express`
- **Testing:** Vitest `^3.0.0`, Supertest `^7.3.2`, `socket.io-client`

---

## High-Level Architecture

```mermaid
flowchart LR
  C["Clients (Web / Mobile / Evaluator)"] --> API["API Server (Express 5 + Socket.IO)<br/>npm start"]
  P["Payment Webhook (HMAC)"] --> API
  API --> M[("MongoDB 7/8<br/>Source of Truth")]
  API --> R[("Redis 7 (noeviction)<br/>GEO + BullMQ")]
  W["Dispatch Worker (BullMQ)<br/>npm run worker"] --> R
  W --> M
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for detailed sequence diagrams, state machine, data models, indexes, consistency trade-offs, and scaling notes.

---

## Repository Structure

```text
tomato-live/
├── Dockerfile                  # Multi-stage node:20-alpine non-root image
├── .dockerignore
├── docker-compose.yml          # mongodb, redis (noeviction), api, worker
├── .env.example                # Safe environment variable template
├── ARCHITECTURE.md             # Detailed architecture & Mermaid diagrams
├── package.json
├── scripts/
│   └── load-test.js            # 100-rider / 300-order isolated load test
├── src/
│   ├── app.js                  # Express + Socket.IO + /health + /ready + /docs
│   ├── server.js               # API process bootstrap & graceful shutdown
│   ├── config/                 # dispatch.config.js, env.config.js, redis.js
│   ├── docs/openapi.js         # OpenAPI 3.0.3 specification
│   ├── middleware/             # auth.middleware.js, error.middleware.js
│   ├── models/                 # User, Rider, Order, RiderOffer, DispatchBatch, DispatchOutbox, PaymentWebhookEvent
│   ├── queues/                 # dispatch.queue.js
│   ├── routes/                 # auth, order, rider, payment, support, evaluation
│   ├── services/               # dispatch, riderLocation, paymentWebhook, support, eval
│   ├── sockets/                # tracking.socket.js
│   ├── utils/                  # Zod schemas, jwt.js, eta.js, webhookSignature.js
│   ├── start-all.js            # Single-container supervisor (API + worker)
│   └── workers/                # dispatch.worker.js
└── tests/                      # 32 Vitest test files (198 tests)
```

---

## Prerequisites

- **Node.js `>= 20`** and `npm`
- **MongoDB** `7.x` or `8.x` (local or Atlas)
- **Redis `7.x`** (must support GEO commands and `maxmemory-policy noeviction` for BullMQ)
- **Docker Engine 24+ & Docker Compose v2+** (optional, for containerized runtime)

---

## Local Setup & Startup

```bash
# 1. Install dependencies
npm install

# 2. Create environment file
cp .env.example .env

# 3. Start MongoDB & Redis 7 (example Redis via Docker)
docker run -d --name tomato-live-redis-test --restart=no -p 127.0.0.1:6379:6379 redis:7-alpine

# 4. Run API server (Terminal 1)
npm run dev      # or: npm start

# 5. Run separate BullMQ dispatch worker (Terminal 2)
npm run worker

# Or run BOTH API + worker via supervisor (single-container Render Free mode)
npm run start:all
```

---

## Environment Variables

Configure these in `.env` (never commit `.env` or real secrets). See [.env.example](./.env.example):

| Variable | Default / Example | Required in Prod | Description |
| --- | --- | :---: | --- |
| `PORT` | `3000` | No | API HTTP + Socket.IO port |
| `NODE_ENV` | `development` | Recommended | Set to `production` to enforce strict startup validation |
| `MONGODB_URI` | `mongodb://localhost:27017/tomato-live` | **Yes** | Non-localhost MongoDB URI (`mongodb://` or `mongodb+srv://`) |
| `REDIS_URL` | `redis://localhost:6379` | **Yes** | Non-localhost Redis URL (`redis://` or `rediss://`) |
| `BULLMQ_REDIS_URL` | falls back to `REDIS_URL` | No | Optional dedicated BullMQ Redis URL |
| `JWT_SECRET` | placeholder in `.env.example` | **Yes** | Signing secret for JWTs |
| `JWT_EXPIRES_IN` | `1d` | No | JWT expiration window |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | **Yes** | HMAC-SHA256 secret for `POST /api/payments/webhook` |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | No | Replay-protection timestamp window (seconds) |
| `CORS_ORIGIN` | `http://localhost:3000` | **Yes** | Allowed origin(s), comma-separated; no `*` or localhost in prod |
| `TRUST_PROXY` | `false` | No | `false`, hop count (e.g. `1`), preset (`loopback`/`linklocal`/`uniquelocal`), or IP/CIDR |
| `ENABLE_EVAL_ENDPOINT` | `false` | No | Dynamically enables `POST /api/eval/actors` when `"true"` (default `false`; enabled on the live AccioJob evaluation deployment) |
| `RIDER_OFFLINE_THRESHOLD_SECONDS` | `60` | No | Freshness threshold before rider is treated as offline |
| `RIDER_SEARCH_RADIUS_KM` | `5` | No | Redis GEO candidate search radius (km) |
| `RIDER_OFFER_TIMEOUT_SECONDS` | `30` | No | Delayed expiry window for pending rider offers |
| `RIDER_MAX_ACTIVE_ORDERS` | `2` | No | Global cap on active orders per rider |
| `ENABLE_ORDER_BATCHING` | `true` | No | Bonus A: enable coordinated two-order batching on compatible same-restaurant orders |
| `BATCH_MAX_PICKUP_DISTANCE_KM` | `1.0` | No | Bonus A: maximum straight-line pickup distance (km) between batched orders |
| `ENABLE_SURGE_ASSIGNMENT` | `true` | No | Bonus B: enable deterministic demand/supply surge balancing during dispatch |
| `SURGE_RADIUS_KM` | `5` | No | Bonus B: radius (km) for local unassigned `READY` demand counting |
| `SURGE_HIGH_RATIO` | `1.5` | No | Bonus B: demand-to-supply ratio threshold classified as `HIGH` surge |
| `ETA_AVERAGE_SPEED_KMH` | `25` | No | Average speed used for straight-line approximate ETA |

---

## Docker & Docker Compose

```bash
# Validate Compose config
docker compose config

# Build production image and start mongodb, redis, api, and worker
docker compose up -d --build

# Check service status & logs
docker compose ps
docker compose logs -f api
docker compose logs -f worker

# Health checks inside Compose
docker compose exec mongodb mongosh --quiet --eval "db.adminCommand('ping').ok"
docker compose exec redis redis-cli ping

# Stop services (preserves volumes)
docker compose down
```

- `mongodb` and `redis` run on the internal Compose network only (no public host ports) with persistent volumes.
- `api` binds `127.0.0.1:${PORT:-3000}:3000` and health-checks `GET /ready`.
- `worker` shares the `tomato-live:local` image running `npm run worker` as a separate container.

---

## Testing & Verification

### Automated Test Suite
```bash
npm test
```
Latest verified run with live MongoDB and Redis 7 (`tomato-live-redis-test`):
- **Test Files:** `32 passed (32)`
- **Tests:** `198 passed (198)` (`0` failed, `0` skipped)

### Feature Status Matrix (Official Requirements)

| ID | Requirement | Status | Primary Evidence |
| --- | --- | :---: | --- |
| **M1** | JWT Auth, 4 roles, Zod validation, consistent errors | **PASS** | `src/routes/auth.routes.js`, `src/middleware/auth.middleware.js`, 6 auth test files (`38/38`) |
| **M2** | Legal state machine, cancellation, `Idempotency-Key` | **PASS** | `src/models/Order.model.js`, `src/routes/order.routes.js`, `tests/orders.api.test.js` (`15/15`) |
| **M3** | Rider location, Redis GEO, 60s offline detection | **PASS** | `src/services/riderLocation.service.js`, `src/routes/rider.routes.js`, 4 rider test files |
| **M4** | Async BullMQ dispatch, 30s expiry, retry, capacity | **PASS** | `src/services/dispatch.service.js`, `src/workers/dispatch.worker.js`, `tests/dispatch.bullmq.integration.test.js` |
| **M5** | Socket.IO tracking, room auth, updating ETA | **PASS** | `src/sockets/tracking.socket.js`, `src/utils/eta.js`, `tests/tracking.socket.test.js` (`4/4`) |
| **M6** | Signed HMAC-SHA256 webhook, replay idempotency | **PASS** | `src/utils/webhookSignature.js`, `src/services/paymentWebhook.service.js`, `tests/payment.webhook.test.js` (`9/9`) |
| **M7** | Grounded AI support & delay classification | **PASS** | `src/services/support.service.js`, `src/routes/support.routes.js`, `tests/support.api.test.js` (`6/6`) |
| **G1** | Dispatch race & crash-recovery integration tests | **PASS** | `tests/dispatch.service.test.js` (`7/7`), `tests/dispatch.reliability.test.js` (`7/7`), `tests/phase8.integration.test.js` (`4/4`) |
| **G2** | 200-order / 100 moving-rider simulator | **PASS** | `scripts/load-test.js`, `tests/load-test-movement.test.js` (`2/2`) — verified with `300` orders & `100` moving riders |
| **Bonus C** | Production-safe API rate limiting (`429` + `Retry-After`) | **PASS** | `src/middleware/rateLimit.middleware.js`, `tests/rateLimit.middleware.test.js` (webhooks & eval excluded) |
| **Bonus A** | Two-order batching on one route | **PASS** | `src/services/dispatch.service.js`, `src/models/DispatchBatch.model.js`, `src/models/RiderOffer.model.js`, `tests/dispatch.batch.surge.test.js` (`19` batch tests; durable saga, bounded cursor partner search, straight-line approx route, crash recovery) |
| **Bonus B** | Surge-aware deterministic rider assignment | **PASS** | `src/services/dispatch.service.js`, `tests/dispatch.batch.surge.test.js` (`5` surge tests; zero randomness, stable tie-breaks, no price mutation) |

### Live Production Smoke Test (`https://tomato-live-3k5z.onrender.com`)
- **`31 / 31` live checks passed** (Phase 9.8): `/health`, `/ready` (`mongodb: up`, `redis: up`), `/openapi.json` (`3.0.3`, `18` paths), `/docs/`, security headers, CORS `403`, `POST /api/eval/actors`, register/login/`/me`/401/admin block, order server-side total, `Idempotency-Key` replay, IDOR `403`, unpaid `ACCEPTED` `409`, HMAC webhook forged rejection / valid `payment.succeeded` / replay idempotency, Redis GEO location ping, Socket.IO room join + live events (`ACCEPTED → READY → rider:location → PICKED_UP → DELIVERED`), BullMQ offer creation & accept, `/api/orders/:id/track`, and `POST /api/support/ask`.

### Reproducible G2 Simulator (100 Moving Riders / 300 Orders)
Runs against isolated `tomato_live_load_test` MongoDB DB and Redis DB `/15` (never touches dev/prod data):
```bash
node scripts/load-test.js
```
Verified moving-rider run (`baseline-2026-12-26T15-53-05-212Z`, `158.28s`, separate API & worker OS processes):
- `300 / 300` orders created, paid, dispatched, assigned, picked up, and delivered (`unassignedCount: 0`)
- `100 / 100` moving riders (`600` movement updates + `100` initial pings; average step `154.3` metres, maximum step `207.71` metres per `25s` cycle)
- `13,204` HTTP requests (`83.42 RPS`), `0` HTTP `5xx`, `0` network errors, `0` failed BullMQ jobs
- `0` double assignments, `0` rider capacity violations, `0` active-order mismatches (all 100 riders returned to `activeOrders: 0`)
- `362` offers (`300` accepted, `62` expired after intentional skips)

---

## Interactive API Docs

- **Swagger UI:** `GET /docs`
- **OpenAPI 3.0.3 JSON:** `GET /openapi.json`

---

## API Endpoint Reference

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/` | Public | Service metadata and discovery links |
| `GET` | `/health` | Public | Lightweight liveness probe |
| `GET` | `/ready` | Public | Readiness probe (MongoDB + Redis `1500ms` ping timeout) |
| `GET` | `/docs` | Public | Interactive Swagger UI |
| `GET` | `/openapi.json` | Public | OpenAPI 3.0.3 specification JSON |
| `POST` | `/api/auth/register` | Public | Register `customer`, `restaurant`, or `rider` (blocks `admin`) |
| `POST` | `/api/auth/login` | Public | Authenticate and receive signed JWT |
| `GET` | `/api/auth/me` | Bearer JWT | Current authenticated user profile |
| `POST` | `/api/orders` | Customer JWT | Create order (`Idempotency-Key` optional; server-side `total` / `totalAmount`) |
| `GET` | `/api/orders/:id` | Bearer JWT | Get order (`id`, `status`, `total`, `totalAmount`; IDOR protected) |
| `POST` | `/api/orders/:id/status` | Bearer JWT | Transition order along legal state machine |
| `GET` | `/api/orders/:id/track` | Bearer JWT | Persisted tracking snapshot (`id`, `status`, `total`, ETA) |
| `POST` | `/api/riders/:id/location` | Rider JWT | Update own GPS location in Redis GEO + MongoDB + Socket.IO |
| `GET` | `/api/riders/:id/offers` | Rider JWT | Paginated offers (`offer_id`, `order_id`, status, pagination) |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | Rider JWT | Atomically accept pending unexpired offer |
| `POST` | `/api/payments/webhook` | `X-Signature` HMAC | Raw-body HMAC-SHA256 payment webhook (`payment.succeeded`) |
| `GET` | `/api/payments/health` | Public | Non-sensitive indicator whether `WEBHOOK_SECRET` is configured |
| `POST` | `/api/support/ask` | Bearer JWT | Database-backed order status & delay explanation |
| `POST` | `/api/eval/actors` | `ENABLE_EVAL_ENDPOINT=true` | Seed real test actors with valid JWTs (`404` when disabled) |
| `POST` | `/api/eval` | Admin JWT | Legacy admin-only evaluation event log endpoint |
| `GET` | `/api/eval/status` | Public | Reports whether evaluation mode is enabled |

### Socket.IO Tracking Events
Connect with `auth: { token: "<jwt>" }`. Join rooms with `socket.emit("tracking:join", orderId, ack)` (alias `join-order`) and leave with `tracking:leave` (alias `leave-order`). Server emits `tracking:snapshot`, `order:status`, `rider:location`, and `tracking:error`.

### Payment Webhook Signing Format
- Header: `X-Signature: t=<unix_seconds>,v1=<hex_hmac_sha256>`
- Signed message: `<t>.<exact_raw_request_body>` using `WEBHOOK_SECRET`.

---

## Deployment Requirements

Deploy as **two always-on services** (API + worker) connected to:
1. **MongoDB** (Atlas M0/M10 or self-hosted 7/8 — works on standalone or replica sets).
2. **Redis 7 (TCP)** supporting GEO commands, BullMQ blocking commands, and `maxmemory-policy noeviction`.
3. Production env vars configured in host secret manager (`NODE_ENV=production`; keep `ENABLE_EVAL_ENDPOINT=false` after evaluation ends — currently enabled on the live AccioJob evaluation deployment).

---

## Known Limitations & Free-Tier Constraints

- **Render Free Web Service:** Idle spin-down pauses the container (API, WebSockets, and embedded BullMQ worker) until woken (~30–60s cold start). `npm run start:all` shares one container's 512 MB RAM/CPU and must stay at **1 replica** to avoid duplicate worker contention.
- **Upstash Redis Free Tier:** Command/request quotas apply; `CONFIG GET maxmemory-policy` returns `{}` (not exposed), so verify eviction policy directly in the Upstash dashboard.
- ETA uses straight-line Haversine distance (no live traffic or road routing).
- **Bonus A:** Partner search is intentionally bounded at `maxScanned = 200` candidates (8 cursor pages of 25) to avoid unbounded scans; compatible partners beyond position 200 fall back to single-order dispatch.
- **Bonus B:** `computeLocalSurgeMetrics` currently filters unassigned `PAID` + `READY` orders in memory rather than via a MongoDB `$geoWithin` query (fine for competition scale).
- AI support (`M7`) uses deterministic MongoDB-backed tools (no external LLM integration).
- Rate limiting is enabled on `/api/auth/register`, `/api/auth/login` (`15/min/IP`), `/api/riders/:id/location` (`120/min/rider`), and `/api/support/ask` (`30/min/user`); `/api/payments/webhook` and `/api/eval/actors` are intentionally excluded.
- Socket.IO runs in-memory on a single API instance (requires Redis adapter for horizontal API scaling).
- Load-test script tracks runner memory only (not child API/worker RSS/heap).
- `npm audit` reports 3 pre-existing dev-only transitive advisories under `vitest@3` (production Docker image has **0** vulnerabilities).

---

## AI Assistance Disclosure & Usage Log

This repository was developed with AI pair-programming assistance (architecture planning, code drafting, test authoring, security/reliability audits, and documentation drafting). Every AI-assisted change was reviewed directly in Git diffs and verified against real Node.js, MongoDB, Redis, BullMQ, Socket.IO, and Docker tooling.

| Phase | How AI Assisted | How Outputs Were Verified |
| --- | --- | --- |
| **Phases 1–3** | ES Module migration, Auth/JWT/RBAC, Order state machine & `Idempotency-Key` | Real MongoDB + Supertest suites (`auth.*`, `orders.api.test.js`) |
| **Phases 4–5** | Redis GEO discovery, BullMQ worker, outbox & crash reconciliation | Live Redis 7 `GEOADD`/`GEOSEARCH` + BullMQ delayed-expiry tests |
| **Phases 6–7** | Socket.IO tracking, HMAC raw-body webhook, `paymentEventId` fix, AI support & eval actors | Raw-body signature/replay tests, live WebSocket tests, ownership/IDOR tests |
| **Phase 8 + G2** | Capacity release + Mongoose 9 `updatePipeline` fix, integration tests, moving-rider simulator | Real OS worker `SIGKILL` test + 300-order / 100-moving-rider simulator run |
| **Phase 9** | Production hardening, OpenAPI `/docs`, Dockerfile/Compose, README & `ARCHITECTURE.md` | Docker build (`0` prod vulns), historical Phase 9.8 live smoke test (`31/31` checks) |
| **Bonus A/B/C** | Two-order batching saga, surge-aware ranking, rate limiting, crash recovery | `32/32` Vitest (`198/198`), `dispatch.batch.surge.test.js` (`24/24`), `rateLimit.middleware.test.js` (`5/5`) |

---

## License

ISC
