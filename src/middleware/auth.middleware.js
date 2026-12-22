/**
 * Authentication Middleware.
 * @module middleware/auth.middleware
 */

import mongoose from "mongoose";
import { User } from "../models/User.model.js";
import { verifyToken } from "../utils/jwt.js";

/**
 * Extracts a Bearer token from the Authorization header.
 * Returns null if the header is missing or malformed.
 * @param {string | undefined} authHeader
 * @returns {string | null}
 */
function extractBearerToken(authHeader) {
  if (typeof authHeader !== "string") {
    return null;
  }

  const parts = authHeader.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0] !== "Bearer" || !parts[1]) {
    return null;
  }

  return parts[1];
}

/**
 * Verifies the JWT Bearer token and attaches the authenticated user's safe profile to req.user.
 * @param {import("express").Request} req
 * @param {import("express").Response} res
 * @param {import("express").NextFunction} next
 */
export async function authenticateJWT(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      return res.status(401).json({
        message: "Authorization token is required",
        code: "TOKEN_MISSING",
      });
    }

    const token = extractBearerToken(authHeader);
    if (!token) {
      return res.status(401).json({
        message: "Authorization header must follow the format: Bearer <token>",
        code: "TOKEN_MALFORMED",
      });
    }

    let decoded;
    try {
      decoded = verifyToken(token);
    } catch (err) {
      if (err?.code === "JWT_SECRET_MISSING") {
        return next(err);
      }
      if (err?.name === "TokenExpiredError") {
        return res.status(401).json({
          message: "Token has expired",
          code: "TOKEN_EXPIRED",
        });
      }
      return res.status(401).json({
        message: "Invalid authentication token",
        code: "TOKEN_INVALID",
      });
    }

    const userId = decoded?.id || decoded?.sub || decoded?._id;
    if (!userId || !mongoose.isValidObjectId(userId)) {
      return res.status(401).json({
        message: "Invalid token payload",
        code: "TOKEN_INVALID",
      });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(401).json({
        message: "Authenticated user no longer exists",
        code: "USER_NOT_FOUND",
      });
    }

    if (!user.isActive) {
      return res.status(401).json({
        message: "User account is inactive",
        code: "USER_INACTIVE",
      });
    }

    // Attach only safe, verified database fields — never password hashes or untrusted client data.
    req.user = {
      id: user._id.toString(),
      name: user.name,
      email: user.email,
      role: user.role,
      ...(user.phone ? { phone: user.phone } : {}),
      isActive: user.isActive,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };

    return next();
  } catch (error) {
    return next(error);
  }
}
