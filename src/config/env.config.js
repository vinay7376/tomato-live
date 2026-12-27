/**
 * Production Environment, CORS, and Proxy Configuration Helpers.
 * Ensures fail-fast validation in `NODE_ENV=production` without leaking secret values
 * and provides a single consistent CORS policy for Express and Socket.IO.
 * @module config/env.config
 */

import net from "net";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);
const EXPRESS_TRUST_PROXY_PRESETS = new Set(["loopback", "linklocal", "uniquelocal"]);
const DEV_DEFAULT_ORIGINS = Object.freeze(["http://localhost:5173", "http://localhost:3000"]);

/**
 * Canonical self-origin(s) used by the deployed API / Swagger UI.
 * Prevents same-origin Swagger `POST` requests from failing CORS when
 * `CORS_ORIGIN` only lists external frontend origins.
 */
export const CANONICAL_PRODUCTION_ORIGINS = Object.freeze([
  "https://tomato-live-3k5z.onrender.com",
]);

/**
 * Returns normalized canonical production origins (including Render's `RENDER_EXTERNAL_URL`
 * if present and valid non-localhost HTTP(S)).
 * @param {Record<string, string | undefined>} [env]
 * @returns {string[]}
 */
export function getCanonicalProductionOrigins(env = process.env) {
  const origins = new Set(CANONICAL_PRODUCTION_ORIGINS);
  if (typeof env.RENDER_EXTERNAL_URL === "string" && env.RENDER_EXTERNAL_URL.trim()) {
    const normalized = normalizeHttpOrigin(env.RENDER_EXTERNAL_URL);
    if (normalized.ok && !normalized.isLocalhost) {
      origins.add(normalized.origin);
    }
  }
  return [...origins];
}

function isLoopbackHost(rawHost) {
  if (!rawHost) return false;
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return LOOPBACK_HOSTS.has(host) || host.endsWith(".localhost");
}

/**
 * Extracts hostname (without port) from a single MongoDB seed host token.
 * Supports IPv4, DNS names, and bracketed IPv6 (`[::1]:27017`).
 * @param {string} hostToken
 * @returns {string | null}
 */
function extractMongoHost(hostToken) {
  const token = hostToken.trim();
  if (!token) return null;

  if (token.startsWith("[")) {
    const closeIdx = token.indexOf("]");
    if (closeIdx === -1) return null;
    const host = token.slice(1, closeIdx);
    const rest = token.slice(closeIdx + 1);
    if (rest && !/^:\d+$/.test(rest)) return null;
    return host || null;
  }

  const colonCount = (token.match(/:/g) || []).length;
  if (colonCount > 1) return null; // unbracketed IPv6 is invalid in URI authority
  const [host, port] = token.split(":");
  if (!host || /\s/.test(host)) return null;
  if (port !== undefined && !/^\d+$/.test(port)) return null;
  return host;
}

/**
 * Validates a MongoDB URI (`mongodb://` or `mongodb+srv://`), including multi-host seed lists.
 * Never returns or echoes the raw URI or embedded credentials.
 * @param {string} rawUri
 * @returns {{ ok: boolean, reason?: string, hasLocalhost?: boolean }}
 */
export function validateMongoUri(rawUri) {
  if (typeof rawUri !== "string" || !rawUri.trim()) {
    return { ok: false, reason: "must be a non-empty URI" };
  }

  const trimmed = rawUri.trim();
  const match = trimmed.match(/^(mongodb(?:\+srv)?):\/\/(.+)$/i);
  if (!match) {
    return { ok: false, reason: "must use mongodb:// or mongodb+srv:// scheme" };
  }

  const scheme = match[1].toLowerCase();
  const afterScheme = match[2];
  const authorityAndRest = afterScheme.split(/[/?#]/)[0];
  if (!authorityAndRest) {
    return { ok: false, reason: "is missing host information" };
  }

  // Strip optional userinfo (`user:pass@`) from the last `@` so passwords containing `@` don't break host extraction.
  const atIdx = authorityAndRest.lastIndexOf("@");
  const hostsSegment = atIdx >= 0 ? authorityAndRest.slice(atIdx + 1) : authorityAndRest;
  const hostTokens = hostsSegment.split(",");

  if (scheme === "mongodb+srv" && hostTokens.length > 1) {
    return { ok: false, reason: "mongodb+srv:// cannot contain multiple comma-separated hosts" };
  }

  let hasLocalhost = false;
  for (const token of hostTokens) {
    const host = extractMongoHost(token);
    if (!host) {
      return { ok: false, reason: "contains a malformed host entry" };
    }
    if (isLoopbackHost(host)) {
      hasLocalhost = true;
    }
  }

  return { ok: true, hasLocalhost };
}

/**
 * Validates a Redis URL (`redis://` or `rediss://`).
 * Never returns or echoes the raw URL or embedded credentials.
 * @param {string} rawUrl
 * @returns {{ ok: boolean, reason?: string, hasLocalhost?: boolean }}
 */
export function validateRedisUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return { ok: false, reason: "must be a non-empty URL" };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: "is malformed" };
  }

  if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
    return { ok: false, reason: "must use redis:// or rediss:// scheme" };
  }

  if (!parsed.hostname) {
    return { ok: false, reason: "is missing host information" };
  }

  return { ok: true, hasLocalhost: isLoopbackHost(parsed.hostname) };
}

/**
 * Checks whether a URL string points at a localhost / loopback address.
 * For MongoDB URIs, delegates to `validateMongoUri` so multi-host seed lists are inspected.
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isLocalhostUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  const trimmed = rawUrl.trim();
  if (/^mongodb(\+srv)?:\/\//i.test(trimmed)) {
    const result = validateMongoUri(trimmed);
    return result.hasLocalhost === true;
  }
  try {
    const parsed = new URL(trimmed);
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Validates and normalizes a single HTTP(S) origin string via `URL.origin`.
 * Rejects wildcard, credentials, non-root paths, query/hash, and non-HTTP(S) schemes.
 * @param {string} rawOrigin
 * @returns {{ ok: boolean, origin?: string, reason?: string, isLocalhost?: boolean }}
 */
export function normalizeHttpOrigin(rawOrigin) {
  if (typeof rawOrigin !== "string" || !rawOrigin.trim()) {
    return { ok: false, reason: "must be a non-empty origin" };
  }

  const trimmed = rawOrigin.trim();
  if (trimmed === "*") {
    return { ok: false, reason: "wildcard '*' is not allowed" };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "is malformed" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "must use http:// or https:// scheme" };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: "must not contain credentials" };
  }

  if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
    return { ok: false, reason: "must not contain a path, query, or hash" };
  }

  return {
    ok: true,
    origin: parsed.origin,
    isLocalhost: isLoopbackHost(parsed.hostname),
  };
}

/**
 * Parses a comma-separated `CORS_ORIGIN` list into normalized origin strings.
 * @param {string | undefined} rawOrigin
 * @param {object} [options]
 * @param {boolean} [options.isProduction]
 * @returns {string[]}
 */
export function parseCorsOrigins(
  rawOrigin,
  { isProduction = process.env.NODE_ENV === "production" } = {}
) {
  if (!rawOrigin || !rawOrigin.trim()) {
    return isProduction ? [] : [...DEV_DEFAULT_ORIGINS];
  }

  const normalized = [];
  for (const item of rawOrigin.split(",")) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (!isProduction && trimmed === "*") {
      normalized.push("*");
      continue;
    }
    const result = normalizeHttpOrigin(trimmed);
    if (result.ok) {
      normalized.push(result.origin);
    }
  }
  return normalized;
}

/**
 * Validates a single IP or CIDR entry (e.g. `10.0.0.1` or `10.0.0.0/8`).
 * @param {string} entry
 * @returns {boolean}
 */
function isValidIpOrCidr(entry) {
  const parts = entry.split("/");
  if (parts.length > 2) return false;
  const ip = parts[0].trim();
  const ipVersion = net.isIP(ip);
  if (ipVersion === 0) return false;
  if (parts.length === 1) return true;

  const prefixRaw = parts[1].trim();
  if (!/^\d+$/.test(prefixRaw)) return false;
  const prefix = Number(prefixRaw);
  return ipVersion === 4 ? prefix >= 0 && prefix <= 32 : prefix >= 0 && prefix <= 128;
}

/**
 * Parses explicit `TRUST_PROXY` configuration without blindly trusting all proxies.
 * Accepts: `false`, `""`, `"0"`, non-negative integer hop counts, Express presets
 * (`loopback`, `linklocal`, `uniquelocal`), or comma-separated valid IP/CIDR entries.
 * Throws on unbounded `"true"` or malformed values.
 * @param {string | undefined} rawValue
 * @returns {boolean | number | string}
 */
export function parseTrustProxy(rawValue = process.env.TRUST_PROXY) {
  if (rawValue === undefined || rawValue === null) return false;
  const trimmed = String(rawValue).trim();
  if (!trimmed || trimmed.toLowerCase() === "false" || trimmed === "0") return false;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);

  const lower = trimmed.toLowerCase();
  if (lower === "true") {
    const err = new Error("TRUST_PROXY must not be unbounded 'true'; specify hop count, preset, or IP/CIDR");
    err.code = "INVALID_TRUST_PROXY";
    throw err;
  }

  const entries = trimmed
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);

  if (entries.length === 0) {
    const err = new Error("TRUST_PROXY contains no valid entries");
    err.code = "INVALID_TRUST_PROXY";
    throw err;
  }

  for (const entry of entries) {
    if (EXPRESS_TRUST_PROXY_PRESETS.has(entry.toLowerCase()) || isValidIpOrCidr(entry)) {
      continue;
    }
    const err = new Error("TRUST_PROXY must be false, a hop count, a preset (loopback/linklocal/uniquelocal), or valid IP/CIDR");
    err.code = "INVALID_TRUST_PROXY";
    throw err;
  }

  return entries.join(", ");
}

/**
 * Validates required environment variables when `NODE_ENV === "production"`.
 * Throws a safe error containing only variable names and violation reasons (never values).
 * @param {object} [options]
 * @param {"api" | "worker"} [options.role]
 * @param {Record<string, string | undefined>} [options.env]
 * @returns {{ ok: boolean, skipped?: boolean, warnings: string[] }}
 */
export function validateProductionEnv({ role = "api", env = process.env } = {}) {
  const warnings = [];
  if (env.NODE_ENV !== "production") {
    return { ok: true, skipped: true, warnings };
  }

  const errors = [];
  const required =
    role === "worker"
      ? ["MONGODB_URI", "REDIS_URL"]
      : ["MONGODB_URI", "REDIS_URL", "JWT_SECRET", "WEBHOOK_SECRET", "CORS_ORIGIN"];

  for (const name of required) {
    const val = env[name];
    if (typeof val !== "string" || !val.trim()) {
      errors.push(`${name} is required in production`);
    }
  }

  if (typeof env.MONGODB_URI === "string" && env.MONGODB_URI.trim()) {
    const mongoCheck = validateMongoUri(env.MONGODB_URI);
    if (!mongoCheck.ok) {
      errors.push(`MONGODB_URI ${mongoCheck.reason}`);
    } else if (mongoCheck.hasLocalhost) {
      errors.push("MONGODB_URI must not point to localhost in production");
    }
  }

  for (const name of ["REDIS_URL", "BULLMQ_REDIS_URL"]) {
    const val = env[name];
    if (typeof val === "string" && val.trim()) {
      const redisCheck = validateRedisUrl(val);
      if (!redisCheck.ok) {
        errors.push(`${name} ${redisCheck.reason}`);
      } else if (redisCheck.hasLocalhost) {
        errors.push(`${name} must not point to localhost in production`);
      }
    }
  }

  if (role === "api" && typeof env.CORS_ORIGIN === "string" && env.CORS_ORIGIN.trim()) {
    const items = env.CORS_ORIGIN.split(",").map((s) => s.trim()).filter(Boolean);
    if (items.length === 0) {
      errors.push("CORS_ORIGIN must specify at least one allowed origin in production");
    }
    for (const item of items) {
      const check = normalizeHttpOrigin(item);
      if (!check.ok) {
        errors.push(`CORS_ORIGIN entry ${check.reason}`);
        break;
      }
      if (check.isLocalhost) {
        errors.push("CORS_ORIGIN must not contain localhost origins in production");
        break;
      }
    }
  }

  if (role === "api" && env.TRUST_PROXY !== undefined && String(env.TRUST_PROXY).trim()) {
    try {
      parseTrustProxy(env.TRUST_PROXY);
    } catch (err) {
      errors.push(err.message);
    }
  }

  if (role === "api" && env.ENABLE_EVAL_ENDPOINT === "true") {
    warnings.push("ENABLE_EVAL_ENDPOINT is enabled in production");
  }

  if (errors.length > 0) {
    const err = new Error(`Invalid production configuration: ${errors.join("; ")}`);
    err.code = "INVALID_ENV_CONFIG";
    err.details = errors;
    throw err;
  }

  return { ok: true, skipped: false, warnings };
}

/**
 * Builds a single consistent CORS origin checker shared by Express and Socket.IO.
 * Allows requests with no `Origin` header (server-to-server webhooks, health checks, CLI).
 * @param {string | undefined} rawOrigin
 * @param {object} [options]
 * @param {boolean} [options.isProduction]
 * @param {string[]} [options.extraOrigins]
 * @returns {(origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => void}
 */
export function createCorsOriginHandler(
  rawOrigin = process.env.CORS_ORIGIN,
  { isProduction = process.env.NODE_ENV === "production", extraOrigins = [] } = {}
) {
  const allowedOrigins = new Set(parseCorsOrigins(rawOrigin, { isProduction }));
  for (const extra of extraOrigins) {
    const normalized = normalizeHttpOrigin(extra);
    if (normalized.ok && !(isProduction && normalized.isLocalhost)) {
      allowedOrigins.add(normalized.origin);
    }
  }

  return (origin, callback) => {
    // Allow non-browser requests with no Origin header (webhooks, curl, Supertest).
    if (!origin) {
      return callback(null, true);
    }

    if (!isProduction && allowedOrigins.has("*")) {
      return callback(null, true);
    }

    if (allowedOrigins.has(origin)) {
      return callback(null, true);
    }

    const err = new Error("Origin not allowed by CORS policy");
    err.statusCode = 403;
    err.code = "CORS_ORIGIN_DENIED";
    return callback(err);
  };
}
