/**
 * JWT utility helpers for signing and verifying authentication tokens.
 * Reads secret and expiry strictly from environment variables.
 * @module utils/jwt
 */

import jwt from "jsonwebtoken";

/**
 * Returns the configured JWT secret or throws a clear configuration error.
 * @returns {string}
 */
export function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.trim().length === 0) {
    const error = new Error("JWT_SECRET environment variable is not configured");
    error.statusCode = 500;
    error.code = "JWT_SECRET_MISSING";
    throw error;
  }
  return secret;
}

/**
 * Generates a signed JWT containing minimal, non-sensitive identity claims.
 * @param {object} user - Mongoose User document or plain user object
 * @returns {string} Signed JWT string
 */
export function generateToken(user) {
  const secret = getJwtSecret();
  const expiresIn = process.env.JWT_EXPIRES_IN || "1d";
  const userId = user._id ? user._id.toString() : String(user.id);

  return jwt.sign(
    {
      id: userId,
      email: user.email,
      role: user.role,
    },
    secret,
    {
      expiresIn,
      subject: userId,
    }
  );
}

/**
 * Verifies a JWT's signature and expiration using the configured secret.
 * @param {string} token - Raw JWT string
 * @returns {object} Decoded JWT payload
 */
export function verifyToken(token) {
  const secret = getJwtSecret();
  return jwt.verify(token, secret);
}
