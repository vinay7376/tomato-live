/**
 * Zod validation schemas for AI Support endpoints.
 * Unknown client fields (e.g. spoofed `customerId`) are stripped automatically.
 * @module utils/support.validation
 */

import mongoose from "mongoose";
import { z } from "zod";

export const supportAskSchema = z.object({
  orderId: z
    .string({ error: "orderId is required" })
    .trim()
    .refine((val) => mongoose.isValidObjectId(val), {
      message: "orderId must be a valid ObjectId",
    }),
  question: z
    .string({ error: "question is required" })
    .trim()
    .min(2, "question must be at least 2 characters long")
    .max(500, "question must be at most 500 characters long"),
});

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
