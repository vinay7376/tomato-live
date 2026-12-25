/**
 * Evaluation Actor Seeding Service.
 * Creates real MongoDB User and Rider documents with hashed random passwords
 * and valid JWT tokens, optionally seeding Redis GEO when Redis is connected.
 * Cleans up partially created records on failure.
 * @module services/eval.service
 */

import crypto from "crypto";
import bcrypt from "bcryptjs";
import { getRedisClient } from "../config/redis.js";
import { Rider, RiderStatus } from "../models/Rider.model.js";
import { User, UserRole } from "../models/User.model.js";
import { generateToken } from "../utils/jwt.js";
import { removeRiderLocationGeo, updateRiderLocationGeo } from "./riderLocation.service.js";

const BCRYPT_SALT_ROUNDS = 10;

/**
 * Checks dynamically on every request whether the evaluation endpoint is enabled.
 * @returns {boolean}
 */
export function isEvalEndpointEnabled() {
  return process.env.ENABLE_EVAL_ENDPOINT === "true";
}

/**
 * Generates a unique synthetic email for evaluation actors.
 * @param {string} role
 * @param {string} runId
 * @param {number} index
 * @returns {string}
 */
function makeEvalEmail(role, runId, index) {
  return `eval-${role}-${runId}-${index}@tomato-live.local`;
}

/**
 * Creates a small deterministic coordinate offset around `{ lat, lng }` so seeded riders
 * are spread naturally nearby while staying inside the search radius.
 */
function offsetCoordinates(near, index) {
  const delta = index * 0.0005; // ~55 meters per rider
  const latitude = Math.max(-90, Math.min(90, near.lat + delta));
  const longitude = Math.max(-180, Math.min(180, near.lng + delta));
  return { latitude, longitude };
}

/**
 * Creates evaluation actors (riders, restaurants, customers) with real MongoDB records,
 * hashed passwords, optional Redis GEO entries, and signed JWT tokens.
 * Never returns passwords or password hashes.
 *
 * @param {object} params
 * @param {number} params.riders
 * @param {number} params.restaurants
 * @param {number} params.customers
 * @param {{ lat: number, lng: number }} [params.near]
 * @param {number} params.rider_capacity
 * @param {object} [params.redis] - Optional injected Redis client
 * @returns {Promise<{ riders: Array<{ id: string, token: string, capacity: number }>, restaurants: Array<{ id: string, token: string }>, customers: Array<{ id: string, token: string }> }>}
 */
export async function createEvaluationActors({
  riders = 0,
  restaurants = 0,
  customers = 0,
  near,
  rider_capacity = 2,
  redis,
}) {
  const runId = crypto.randomBytes(4).toString("hex");
  const now = new Date();
  const createdUserIds = [];
  const createdRiderIds = [];
  const seededRedisRiderIds = [];

  const result = {
    riders: [],
    restaurants: [],
    customers: [],
  };

  // Pre-hash a fresh random password once per batch for speed without weakening security.
  const randomPassword = crypto.randomBytes(24).toString("hex");
  const hashedPassword = await bcrypt.hash(randomPassword, BCRYPT_SALT_ROUNDS);

  const redisClient = redis !== undefined ? redis : getRedisClient();
  const canUseRedis = Boolean(redisClient && redisClient.isOpen !== false);

  try {
    for (let i = 0; i < riders; i++) {
      const user = await User.create({
        name: `Eval Rider ${i + 1}`,
        email: makeEvalEmail("rider", runId, i),
        password: hashedPassword,
        role: UserRole.RIDER,
      });
      createdUserIds.push(user._id);

      const riderData = {
        user: user._id,
        status: near ? RiderStatus.AVAILABLE : RiderStatus.OFFLINE,
        capacity: rider_capacity,
      };

      let coords = null;
      if (near) {
        coords = offsetCoordinates(near, i);
        riderData.currentLocation = {
          type: "Point",
          coordinates: [coords.longitude, coords.latitude],
        };
        riderData.lastLocationUpdate = now;
        riderData.lastPingAt = now;
      }

      const rider = await Rider.create(riderData);
      createdRiderIds.push(rider._id);

      if (coords && canUseRedis) {
        await updateRiderLocationGeo(rider._id.toString(), coords.longitude, coords.latitude, {
          timestamp: now,
          redis: redisClient,
        });
        seededRedisRiderIds.push(rider._id.toString());
      }

      result.riders.push({
        id: rider._id.toString(),
        token: generateToken(user),
        capacity: rider.capacity,
      });
    }

    for (let i = 0; i < restaurants; i++) {
      const user = await User.create({
        name: `Eval Restaurant ${i + 1}`,
        email: makeEvalEmail("restaurant", runId, i),
        password: hashedPassword,
        role: UserRole.RESTAURANT,
      });
      createdUserIds.push(user._id);

      result.restaurants.push({
        id: user._id.toString(),
        token: generateToken(user),
      });
    }

    for (let i = 0; i < customers; i++) {
      const user = await User.create({
        name: `Eval Customer ${i + 1}`,
        email: makeEvalEmail("customer", runId, i),
        password: hashedPassword,
        role: UserRole.CUSTOMER,
      });
      createdUserIds.push(user._id);

      result.customers.push({
        id: user._id.toString(),
        token: generateToken(user),
      });
    }

    return result;
  } catch (err) {
    // Best-effort cleanup of partially created actors and Redis GEO entries.
    if (canUseRedis) {
      for (const riderId of seededRedisRiderIds) {
        await removeRiderLocationGeo(riderId, { redis: redisClient }).catch(() => {});
      }
    }
    if (createdRiderIds.length > 0) {
      await Rider.deleteMany({ _id: { $in: createdRiderIds } }).catch(() => {});
    }
    if (createdUserIds.length > 0) {
      await User.deleteMany({ _id: { $in: createdUserIds } }).catch(() => {});
    }
    throw err;
  }
}
