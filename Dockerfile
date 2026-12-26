# Multi-stage production Dockerfile for Tomato Live Backend
# Same image runs either the API server (`npm start`) or BullMQ worker (`npm run worker`).

# Stage 1: Install production-only dependencies deterministically
FROM node:20-alpine AS deps
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# Stage 2: Minimal non-root runtime image
FROM node:20-alpine AS runtime
ENV NODE_ENV=production
ENV PORT=3000

WORKDIR /app

COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node src ./src

# Drop privileges to the built-in non-root node user
USER node

EXPOSE 3000

# Default command starts the HTTP + Socket.IO API server.
# Override command to ["npm", "run", "worker"] for the BullMQ dispatch worker.
CMD ["npm", "start"]
