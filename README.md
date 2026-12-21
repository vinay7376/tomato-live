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

## License
MIT