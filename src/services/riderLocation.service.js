/**
 * Redis GEO Location Service for Tomato Live Backend.
 * Stores rider coordinates in Redis GEO for fast nearby candidate discovery.
 * MongoDB remains the authoritative source of truth for rider profiles and status.
 * @module services/riderLocation.service
 */

import mongoose from "mongoose";
import { getRedisClient } from "../config/redis.js";
import { Rider, RiderStatus } from "../models/Rider.model.js";

/** Centralized Redis key storing all rider coordinates via GEOADD/GEOSEARCH. */
export const RIDER_GEO_KEY = "riders:geo";

/**
 * Builds the Redis key storing a rider's last-seen UTC ISO timestamp.
 * @param {string} riderId
 * @returns {string}
 */
export function riderLastSeenKey(riderId) {
  return `rider:lastSeen:${riderId}`;
}

/**
 * Default threshold (in seconds) after which a rider without a ping is considered offline.
 * @returns {number}
 */
export function getOfflineThresholdSeconds() {
  const value = Number(process.env.RIDER_OFFLINE_THRESHOLD_SECONDS);
  return Number.isFinite(value) && value > 0 ? value : 60;
}

/**
 * Default search radius (in km) for nearby rider candidate discovery.
 * @returns {number}
 */
export function getDefaultSearchRadiusKm() {
  const value = Number(process.env.RIDER_SEARCH_RADIUS_KM);
  return Number.isFinite(value) && value > 0 ? value : 5;
}

/**
 * Ensures a usable, connected Redis client is available; otherwise throws 503.
 * @param {object} [injectedClient]
 * @returns {object}
 */
function requireRedisClient(injectedClient) {
  const client = injectedClient ?? getRedisClient();
  if (!client || client.isOpen === false) {
    const err = new Error("Redis location service is unavailable");
    err.statusCode = 503;
    err.code = "REDIS_UNAVAILABLE";
    throw err;
  }
  return client;
}

/**
 * Adds or updates a rider's coordinates in Redis GEO and records their UTC last-seen timestamp.
 * @param {string} riderId
 * @param {number} longitude
 * @param {number} latitude
 * @param {object} [options]
 * @param {Date} [options.timestamp] - Server-generated UTC timestamp
 * @param {object} [options.redis] - Optional injected Redis client for testing
 * @returns {Promise<{ riderId: string, longitude: number, latitude: number, lastSeen: string }>}
 */
export async function updateRiderLocationGeo(
  riderId,
  longitude,
  latitude,
  { timestamp = new Date(), redis } = {}
) {
  const client = requireRedisClient(redis);
  const id = String(riderId);
  const lastSeenIso = timestamp.toISOString();

  await client.geoAdd(RIDER_GEO_KEY, {
    longitude,
    latitude,
    member: id,
  });
  await client.set(riderLastSeenKey(id), lastSeenIso);

  return { riderId: id, longitude, latitude, lastSeen: lastSeenIso };
}

/**
 * Finds nearby rider candidates from Redis GEO within `radiusKm`, sorted nearest-first.
 * @param {number} longitude
 * @param {number} latitude
 * @param {object} [options]
 * @param {number} [options.radiusKm]
 * @param {number} [options.count]
 * @param {object} [options.redis]
 * @returns {Promise<Array<{ riderId: string, distanceKm: number }>>}
 */
export async function findNearbyRiderCandidates(
  longitude,
  latitude,
  { radiusKm = getDefaultSearchRadiusKm(), count = 50, redis } = {}
) {
  const client = requireRedisClient(redis);

  const results = await client.geoSearchWith(
    RIDER_GEO_KEY,
    { longitude, latitude },
    { radius: radiusKm, unit: "km" },
    ["WITHDIST"],
    { SORT: "ASC", COUNT: count }
  );

  return (results || []).map((entry) => ({
    riderId: String(entry.member),
    distanceKm: Number(entry.distance),
  }));
}

/**
 * Removes a rider from the Redis GEO index and deletes their last-seen timestamp.
 * @param {string} riderId
 * @param {object} [options]
 * @param {object} [options.redis]
 * @returns {Promise<void>}
 */
export async function removeRiderLocationGeo(riderId, { redis } = {}) {
  const client = requireRedisClient(redis);
  const id = String(riderId);

  await client.zRem(RIDER_GEO_KEY, id);
  await client.del(riderLastSeenKey(id));
}

/**
 * Retrieves a rider's last-seen UTC Date from Redis, or null if absent/invalid.
 * @param {string} riderId
 * @param {object} [options]
 * @param {object} [options.redis]
 * @returns {Promise<Date | null>}
 */
export async function getRiderLastSeen(riderId, { redis } = {}) {
  const client = requireRedisClient(redis);
  const raw = await client.get(riderLastSeenKey(String(riderId)));
  if (!raw) return null;

  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Determines whether a rider is considered online based on their last-seen UTC timestamp.
 * - Missing or invalid timestamp => offline (false).
 * - Elapsed time <= thresholdSeconds (default 60s) => online (true).
 * - Elapsed time > thresholdSeconds => offline (false).
 * @param {Date | string | null | undefined} lastSeen
 * @param {object} [options]
 * @param {Date} [options.now] - Reference server UTC time
 * @param {number} [options.thresholdSeconds]
 * @returns {boolean}
 */
export function isRiderOnline(
  lastSeen,
  { now = new Date(), thresholdSeconds = getOfflineThresholdSeconds() } = {}
) {
  if (!lastSeen) return false;
  const seenDate = lastSeen instanceof Date ? lastSeen : new Date(lastSeen);
  if (Number.isNaN(seenDate.getTime())) return false;

  const elapsedMs = now.getTime() - seenDate.getTime();
  return elapsedMs <= thresholdSeconds * 1000;
}

/**
 * Filters a list of Redis GEO candidates down to riders whose Redis last-seen timestamp is fresh.
 * @param {Array<{ riderId: string, distanceKm: number }>} candidates
 * @param {object} [options]
 * @param {Date} [options.now]
 * @param {number} [options.thresholdSeconds]
 * @param {object} [options.redis]
 * @returns {Promise<Array<{ riderId: string, distanceKm: number, lastSeen: string }>>}
 */
export async function filterOnlineRiderCandidates(
  candidates,
  { now = new Date(), thresholdSeconds = getOfflineThresholdSeconds(), redis } = {}
) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return [];
  }

  const client = requireRedisClient(redis);
  const fresh = [];

  for (const candidate of candidates) {
    const lastSeen = await getRiderLastSeen(candidate.riderId, { redis: client });
    if (isRiderOnline(lastSeen, { now, thresholdSeconds })) {
      fresh.push({
        ...candidate,
        lastSeen: lastSeen.toISOString(),
      });
    }
  }

  return fresh;
}

/**
 * Discovers nearby eligible riders for a given restaurant/order coordinate:
 * 1. Queries Redis GEO for candidates within `radiusKm` sorted nearest-first.
 * 2. Excludes stale candidates whose last-seen timestamp is older than `thresholdSeconds`.
 * 3. Verifies remaining candidates in MongoDB (authoritative source of truth),
 *    excluding deleted or offline riders.
 *
 * Deliberately does NOT assign orders or create dispatch offers (Phase 5 scope).
 * @param {object} params
 * @param {number} params.latitude
 * @param {number} params.longitude
 * @param {number} [params.radiusKm]
 * @param {number} [params.count]
 * @param {Date} [params.now]
 * @param {number} [params.thresholdSeconds]
 * @param {object} [params.redis]
 * @param {object} [params.riderModel]
 * @returns {Promise<Array<{ riderId: string, distanceKm: number, lastSeen: string }>>}
 */
export async function discoverNearbyEligibleRiders({
  latitude,
  longitude,
  radiusKm = getDefaultSearchRadiusKm(),
  count = 50,
  now = new Date(),
  thresholdSeconds = getOfflineThresholdSeconds(),
  redis,
  riderModel = Rider,
}) {
  const geoCandidates = await findNearbyRiderCandidates(longitude, latitude, {
    radiusKm,
    count,
    redis,
  });

  if (geoCandidates.length === 0) {
    return [];
  }

  const onlineCandidates = await filterOnlineRiderCandidates(geoCandidates, {
    now,
    thresholdSeconds,
    redis,
  });

  if (onlineCandidates.length === 0) {
    return [];
  }

  const validIds = onlineCandidates
    .map((c) => c.riderId)
    .filter((id) => mongoose.isValidObjectId(id));

  if (validIds.length === 0) {
    return [];
  }

  const dbRiders = await riderModel
    .find({
      _id: { $in: validIds },
      status: { $ne: RiderStatus.OFFLINE },
    })
    .select("_id status");

  const eligibleIdSet = new Set(dbRiders.map((r) => r._id.toString()));

  return onlineCandidates
    .filter((candidate) => eligibleIdSet.has(candidate.riderId))
    .map(({ riderId, distanceKm, lastSeen }) => ({
      riderId,
      distanceKm,
      lastSeen,
    }));
}
