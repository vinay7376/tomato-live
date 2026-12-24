/**
 * HMAC-SHA256 webhook signature parsing and timing-safe verification.
 *
 * Expected header format:
 *   X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>
 *
 * Signed payload formula:
 *   HMAC_SHA256(secret, "<t>.<raw request body>")
 *
 * @module utils/webhookSignature
 */

import crypto from "crypto";

const SHA256_HEX_LENGTH = 64;

/**
 * Returns configured webhook replay tolerance in seconds (default: 300s / 5 minutes).
 * @returns {number}
 */
export function getWebhookToleranceSeconds() {
  const val = Number(process.env.WEBHOOK_TOLERANCE_SECONDS);
  return Number.isFinite(val) && val > 0 ? Math.floor(val) : 300;
}

/**
 * Parses `X-Signature: t=<unix>,v1=<hex>` strictly.
 * @param {string | undefined} header
 * @returns {{ timestamp: number, signature: string } | null}
 */
export function parseSignatureHeader(header) {
  if (typeof header !== "string" || header.trim().length === 0) {
    return null;
  }

  let timestampStr = null;
  let signature = null;

  for (const part of header.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) return null;

    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();

    if (key === "t") {
      if (!/^\d+$/.test(value)) return null;
      timestampStr = value;
    } else if (key === "v1") {
      if (!/^[0-9a-fA-F]+$/.test(value)) return null;
      signature = value.toLowerCase();
    }
  }

  if (!timestampStr || !signature || signature.length !== SHA256_HEX_LENGTH) {
    return null;
  }

  const timestamp = Number(timestampStr);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    return null;
  }

  return { timestamp, signature };
}

/**
 * Computes the expected lowercase hex HMAC-SHA256 signature over `<timestamp>.<rawBody>`.
 * Uses raw bytes directly without re-serializing JSON.
 * @param {string} secret
 * @param {number | string} timestamp
 * @param {Buffer | string} rawBody
 * @returns {string}
 */
export function computeWebhookSignature(secret, timestamp, rawBody) {
  const bodyBuffer = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, "utf8");
  const signedPayload = Buffer.concat([Buffer.from(`${timestamp}.`, "utf8"), bodyBuffer]);
  return crypto.createHmac("sha256", secret).update(signedPayload).digest("hex");
}

/**
 * Verifies an incoming webhook `X-Signature` header against the exact raw request body.
 * Never logs the secret or full signature.
 * @param {object} params
 * @param {string | undefined} params.header
 * @param {Buffer | string | undefined} params.rawBody
 * @param {string | undefined} params.secret
 * @param {number} [params.toleranceSeconds]
 * @param {number} [params.nowSeconds]
 * @returns {{ valid: true, timestamp: number } | { valid: false, statusCode: number, code: string, message: string }}
 */
export function verifyWebhookSignature({
  header,
  rawBody,
  secret,
  toleranceSeconds = getWebhookToleranceSeconds(),
  nowSeconds = Math.floor(Date.now() / 1000),
}) {
  if (!secret || typeof secret !== "string" || secret.trim().length === 0) {
    return {
      valid: false,
      statusCode: 500,
      code: "WEBHOOK_SECRET_MISSING",
      message: "Webhook secret is not configured",
    };
  }

  if (!header) {
    return {
      valid: false,
      statusCode: 400,
      code: "WEBHOOK_SIGNATURE_MISSING",
      message: "Missing X-Signature header",
    };
  }

  const parsed = parseSignatureHeader(header);
  if (!parsed) {
    return {
      valid: false,
      statusCode: 400,
      code: "WEBHOOK_SIGNATURE_MALFORMED",
      message: "Malformed X-Signature header. Expected: t=<unix>,v1=<hex>",
    };
  }

  if (!rawBody || (Buffer.isBuffer(rawBody) ? rawBody.length === 0 : rawBody.length === 0)) {
    return {
      valid: false,
      statusCode: 400,
      code: "WEBHOOK_RAW_BODY_MISSING",
      message: "Missing raw request body for signature verification",
    };
  }

  const ageSeconds = Math.abs(nowSeconds - parsed.timestamp);
  if (ageSeconds > toleranceSeconds) {
    return {
      valid: false,
      statusCode: 400,
      code: "WEBHOOK_TIMESTAMP_OUT_OF_TOLERANCE",
      message: "Webhook timestamp is outside the allowed replay tolerance window",
    };
  }

  const expectedHex = computeWebhookSignature(secret, parsed.timestamp, rawBody);
  const expectedBuf = Buffer.from(expectedHex, "hex");
  const actualBuf = Buffer.from(parsed.signature, "hex");

  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    return {
      valid: false,
      statusCode: 401,
      code: "WEBHOOK_SIGNATURE_INVALID",
      message: "Invalid webhook signature",
    };
  }

  return { valid: true, timestamp: parsed.timestamp };
}
