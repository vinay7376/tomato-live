/**
 * Zod validation schemas for Evaluation actor seeding endpoints.
 * @module utils/eval.validation
 */

import { z } from "zod";

export const evalActorsSchema = z.object({
  riders: z
    .number({ error: "riders must be an integer" })
    .int("riders must be an integer")
    .min(0, "riders cannot be negative")
    .max(100, "riders cannot exceed 100")
    .default(0),
  restaurants: z
    .number({ error: "restaurants must be an integer" })
    .int("restaurants must be an integer")
    .min(0, "restaurants cannot be negative")
    .max(50, "restaurants cannot exceed 50")
    .default(0),
  customers: z
    .number({ error: "customers must be an integer" })
    .int("customers must be an integer")
    .min(0, "customers cannot be negative")
    .max(100, "customers cannot exceed 100")
    .default(0),
  near: z
    .object({
      lat: z.number().finite().min(-90, "lat must be between -90 and 90").max(90),
      lng: z.number().finite().min(-180, "lng must be between -180 and 180"),
    })
    .optional(),
  rider_capacity: z
    .number({ error: "rider_capacity must be an integer" })
    .int("rider_capacity must be an integer")
    .min(1, "rider_capacity must be at least 1")
    .max(20, "rider_capacity cannot exceed 20")
    .default(2),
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
