/**
 * Auth Routes for Tomato Live Backend
 * Handles user registration, login, and current user profile retrieval.
 * @module routes/auth.routes
 */

import { Router } from "express";
import bcrypt from "bcryptjs";
import { User } from "../models/User.model.js";
import { formatZodErrors, registerSchema } from "../utils/auth.validation.js";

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
router.post("/register", async (req, res, next) => {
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

export default router;
