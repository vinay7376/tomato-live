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
Documentation available at `/docs` endpoint when running in development mode.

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

## License
MIT