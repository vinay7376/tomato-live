/**
 * Centralized dispatch configuration values read from environment variables.
 * Keeps all timeouts, radii, capacities, and BullMQ Redis settings in one place.
 * @module config/dispatch.config
 */

export const DISPATCH_QUEUE_NAME = "order-dispatch";

export const DISPATCH_JOB_NAMES = Object.freeze({
  DISPATCH_ORDER: "dispatch-order",
  EXPIRE_OFFER: "expire-offer",
});

/**
 * Returns the configured rider offer expiration window in seconds (default: 30s).
 * @returns {number}
 */
export function getOfferTimeoutSeconds() {
  const val = Number(process.env.RIDER_OFFER_TIMEOUT_SECONDS);
  return Number.isFinite(val) && val > 0 ? val : 30;
}

/**
 * Returns the configured maximum active orders allowed per rider (default: 2).
 * @returns {number}
 */
export function getMaxActiveOrdersPerRider() {
  const val = Number(process.env.RIDER_MAX_ACTIVE_ORDERS);
  return Number.isFinite(val) && val > 0 ? Math.floor(val) : 2;
}

/**
 * Returns the configured nearby rider search radius in km (default: 5km).
 * @returns {number}
 */
export function getDispatchSearchRadiusKm() {
  const val = Number(process.env.RIDER_SEARCH_RADIUS_KM);
  return Number.isFinite(val) && val > 0 ? val : 5;
}

/**
 * Bonus A: Returns whether two-order route batching is enabled (default: true).
 * @returns {boolean}
 */
export function isOrderBatchingEnabled() {
  return process.env.ENABLE_ORDER_BATCHING !== "false";
}

/**
 * Bonus A: Maximum pickup-to-pickup straight-line distance (km) for batching 2 orders (default: 1.0 km).
 * @returns {number}
 */
export function getBatchMaxPickupDistanceKm() {
  const val = Number(process.env.BATCH_MAX_PICKUP_DISTANCE_KM);
  return Number.isFinite(val) && val > 0 ? val : 1.0;
}

/**
 * Bonus B: Returns whether surge-aware deterministic rider scoring is enabled (default: true).
 * @returns {boolean}
 */
export function isSurgeAssignmentEnabled() {
  return process.env.ENABLE_SURGE_ASSIGNMENT !== "false";
}

/**
 * Bonus B: Radius (km) used to count local demand for surge calculation (default: 5 km).
 * @returns {number}
 */
export function getSurgeRadiusKm() {
  const val = Number(process.env.SURGE_RADIUS_KM);
  return Number.isFinite(val) && val > 0 ? val : 5;
}

/**
 * Bonus B: Demand-to-supply ratio threshold classified as HIGH surge (default: 1.5).
 * @returns {number}
 */
export function getSurgeHighRatio() {
  const val = Number(process.env.SURGE_HIGH_RATIO);
  return Number.isFinite(val) && val > 0 ? val : 1.5;
}

/**
 * Builds BullMQ-compatible Redis connection options from BULLMQ_REDIS_URL or REDIS_URL.
 * Sets `maxRetriesPerRequest: null` as required by BullMQ workers.
 * @param {string} [redisUrl]
 * @returns {object}
 */
export function getBullMQConnectionOptions(
  redisUrl = process.env.BULLMQ_REDIS_URL || process.env.REDIS_URL || "redis://127.0.0.1:6379"
) {
  const parsed = new URL(redisUrl);
  const options = {
    host: parsed.hostname || "127.0.0.1",
    port: parsed.port ? Number(parsed.port) : 6379,
    maxRetriesPerRequest: null,
  };

  if (parsed.username) options.username = decodeURIComponent(parsed.username);
  if (parsed.password) options.password = decodeURIComponent(parsed.password);
  if (parsed.pathname && parsed.pathname.length > 1) {
    const db = Number(parsed.pathname.slice(1));
    if (Number.isInteger(db) && db >= 0) options.db = db;
  }
  if (parsed.protocol === "rediss:") options.tls = {};

  return options;
}

/**
 * Default BullMQ job retry and retention policy.
 */
export const DEFAULT_JOB_OPTIONS = Object.freeze({
  attempts: 3,
  backoff: {
    type: "exponential",
    delay: 1000,
  },
  removeOnComplete: {
    age: 3600,
    count: 1000,
  },
  removeOnFail: {
    age: 86400,
    count: 1000,
  },
});
