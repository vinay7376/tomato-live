/**
 * Zod validation schemas and server-side pricing helpers for order endpoints.
 * @module utils/order.validation
 */

import { z } from "zod";
import mongoose from "mongoose";
import { ORDER_STATUSES } from "../models/Order.model.js";

const objectIdSchema = z
  .string({ required_error: "ID is required" })
  .trim()
  .refine((val) => mongoose.isValidObjectId(val), {
    message: "Must be a valid ObjectId",
  });

/**
 * Validates a single item in POST /api/orders.
 */
export const orderItemSchema = z.object({
  name: z
    .string({ required_error: "Item name is required" })
    .trim()
    .min(1, "Item name cannot be empty")
    .max(100, "Item name must be at most 100 characters"),
  quantity: z
    .number({ required_error: "Item quantity is required" })
    .int("Item quantity must be a whole number")
    .min(1, "Item quantity must be at least 1")
    .max(50, "Item quantity cannot exceed 50"),
  price: z
    .number({ required_error: "Item price is required" })
    .finite("Item price must be a finite number")
    .gt(0, "Item price must be greater than 0")
    .max(100000, "Item price exceeds allowed limit"),
});

/**
 * Validates POST /api/orders body.
 * Client-supplied fields like `totalAmount`, `status`, `paymentStatus`, `customer`, or `rider`
 * are stripped automatically by Zod so they can never be spoofed.
 */
export const createOrderSchema = z.object({
  restaurantId: objectIdSchema,
  items: z
    .array(orderItemSchema, { required_error: "Items are required" })
    .min(1, "Order must contain at least one item")
    .max(50, "Order cannot contain more than 50 line items"),
  pickupLocation: z
    .object({
      latitude: z.number().finite().min(-90).max(90),
      longitude: z.number().finite().min(-180).max(180),
    })
    .optional(),
});

/**
 * Validates POST /api/orders/:id/status body.
 */
export const updateOrderStatusSchema = z.object({
  status: z.enum(ORDER_STATUSES, {
    error: `Status must be one of: ${ORDER_STATUSES.join(", ")}`,
  }),
  reason: z
    .string()
    .trim()
    .min(1, "Reason cannot be empty")
    .max(300, "Reason must be at most 300 characters")
    .optional(),
});

/**
 * Validates optional Idempotency-Key request header.
 */
export const idempotencyKeySchema = z
  .string()
  .trim()
  .min(1, "Idempotency-Key cannot be empty")
  .max(128, "Idempotency-Key must be at most 128 characters");

/**
 * Calculates the order total strictly on the server rounded to 2 decimal places.
 * @param {Array<{ quantity: number, price: number }>} items
 * @returns {number}
 */
export function calculateOrderTotal(items) {
  const sum = items.reduce((acc, item) => acc + item.price * item.quantity, 0);
  return Math.round(sum * 100) / 100;
}

/**
 * Formats Zod validation issues into the API's standard field-error list.
 * @param {import("zod").ZodError} zodError
 * @returns {Array<{ field: string, message: string }>}
 */
export function formatZodErrors(zodError) {
  return zodError.issues.map((issue) => ({
    field: issue.path.join(".") || "body",
    message: issue.message,
  }));
}
