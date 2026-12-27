/**
 * Auth Routes for Tomato Live Backend
 * Handles user registration, login, and current user profile retrieval.
 * @module routes/auth.routes
 */

import { Router } from "express";
import bcrypt from "bcryptjs";
import { User } from "../models/User.model.js";
import { formatZodErrors, loginSchema, registerSchema } from "../utils/auth.validation.js";
import { generateToken } from "../utils/jwt.js";
import { authenticateJWT } from "../middleware/auth.middleware.js";
import { authRateLimiter } from "../middleware/rateLimit.middleware.js";

const router = Router();
const BCRYPT_SALT_ROUNDS = 10;

/**
 * Converts a Mongoose User document into a safe public object.
 * @param {import("mongoose").Document} user
 * @returns {object}
 */
function toSafeUser(user) {
  return {
    id: user._id.toString(),
    name: user.name,
    email: user.email,
    role: user.role,
    ...(user.phone ? { phone: user.phone } : {}),
    isActive: user.isActive,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

/**
 * POST /api/auth/register
 * Registers a new customer, restaurant, or rider account.
 * Public admin registration is explicitly disallowed.
 */
router.post("/register", authRateLimiter, async (req, res, next) => {
  try {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Validation failed",
        code: "VALIDATION_ERROR",
        errors: formatZodErrors(parsed.error),
      });
    }

    const { name, email, password, role, phone } = parsed.data;

    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(409).json({
        message: "An account with this email already exists",
        code: "EMAIL_ALREADY_EXISTS",
      });
    }

    const hashedPassword = await bcrypt.hash(password, BCRYPT_SALT_ROUNDS);

    const user = await User.create({
      name,
      email,
      password: hashedPassword,
      role,
      ...(phone ? { phone } : {}),
    });

    return res.status(201).json({
      message: "User registered successfully",
      user: toSafeUser(user),
    });
  } catch (error) {
    // Handle concurrent duplicate registration race condition cleanly.
    if (error?.code === 11000) {
      return res.status(409).json({
        message: "An account with this email already exists",
        code: "EMAIL_ALREADY_EXISTS",
      });
    }
    return next(error);
  }
});

/**
 * POST /api/auth/login
 * Authenticates an existing user by email and password and returns a signed JWT.
 */
router.post("/login", authRateLimiter, async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: "Validation failed",
        code: "VALIDATION_ERROR",
        errors: formatZodErrors(parsed.error),
      });
    }

    const { email, password } = parsed.data;

    // Explicitly include password because UserSchema sets `select: false`.
    const user = await User.findOne({ email }).select("+password");

    // Use a single generic error for unknown email, inactive account, or wrong password
    // to prevent account enumeration.
    if (!user || !user.isActive) {
      return res.status(401).json({
        message: "Invalid email or password",
        code: "INVALID_CREDENTIALS",
      });
    }

    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) {
      return res.status(401).json({
        message: "Invalid email or password",
        code: "INVALID_CREDENTIALS",
      });
    }

    const token = generateToken(user);

    return res.status(200).json({
      message: "Login successful",
      token,
      user: toSafeUser(user),
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * GET /api/auth/me
 * Returns the currently authenticated user's safe profile.
 */
router.get("/me", authenticateJWT, (req, res) => {
  return res.status(200).json({
    user: req.user,
  });
});

export default router;
