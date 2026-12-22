/**
 * Zod validation schemas for authentication endpoints.
 * @module utils/auth.validation
 */

import { z } from "zod";
import { UserRole } from "../models/User.model.js";

/**
 * Roles allowed during public self-registration.
 * Admin accounts can never be created through the public register endpoint.
 */
export const PUBLIC_REGISTER_ROLES = Object.freeze([
  UserRole.CUSTOMER,
  UserRole.RESTAURANT,
  UserRole.RIDER,
]);

/**
 * Validation schema for POST /api/auth/register
 */
export const registerSchema = z.object({
  name: z
    .string({ required_error: "Name is required" })
    .trim()
    .min(2, "Name must be at least 2 characters long")
    .max(100, "Name must be at most 100 characters long"),
  email: z
    .string({ required_error: "Email is required" })
    .trim()
    .toLowerCase()
    .email("Please provide a valid email address"),
  password: z
    .string({ required_error: "Password is required" })
    .min(8, "Password must be at least 8 characters long")
    .max(128, "Password must be at most 128 characters long")
    .regex(/[A-Za-z]/, "Password must contain at least one letter")
    .regex(/\d/, "Password must contain at least one number"),
  role: z
    .enum(PUBLIC_REGISTER_ROLES, {
      error: "Role must be one of: customer, restaurant, rider. Admin registration is not allowed.",
    })
    .default(UserRole.CUSTOMER),
  phone: z
    .string()
    .trim()
    .min(7, "Phone number must be at least 7 characters long")
    .max(20, "Phone number must be at most 20 characters long")
    .optional(),
});

/**
 * Validation schema for POST /api/auth/login
 */
export const loginSchema = z.object({
  email: z
    .string({ required_error: "Email is required" })
    .trim()
    .toLowerCase()
    .email("Please provide a valid email address"),
  password: z
    .string({ required_error: "Password is required" })
    .min(1, "Password is required"),
});

/**
 * Formats Zod validation issues into a consistent field-error array.
 * @param {import("zod").ZodError} zodError
 * @returns {Array<{ field: string, message: string }>}
 */
export function formatZodErrors(zodError) {
  return zodError.issues.map((issue) => ({
    field: issue.path.join(".") || "body",
    message: issue.message,
  }));
}
