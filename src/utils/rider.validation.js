/**
 * Zod validation schemas for rider location endpoints and discovery queries.
 * @module utils/rider.validation
 */

import { z } from "zod";

const latitudeSchema = z
  .number({
    error: "Latitude must be a valid number",
  })
  .finite("Latitude must be a finite number")
  .min(-90, "Latitude must be between -90 and 90")
  .max(90, "Latitude must be between -90 and 90");

const longitudeSchema = z
  .number({
    error: "Longitude must be a valid number",
  })
  .finite("Longitude must be a finite number")
  .min(-180, "Longitude must be between -180 and 180")
  .max(180, "Longitude must be between -180 and 180");

/**
 * Validates POST /api/riders/:id/location request body.
 * Rider identity, ownership, and timestamps are never accepted from the client body
 * (Zod strips unrecognized fields by default).
 */
export const locationUpdateSchema = z.object({
  latitude: latitudeSchema,
  longitude: longitudeSchema,
});

/**
 * Validates inputs for nearby rider discovery.
 */
export const nearbySearchSchema = z.object({
  latitude: latitudeSchema,
  longitude: longitudeSchema,
  radiusKm: z
    .number({ error: "radiusKm must be a valid number" })
    .finite("radiusKm must be a finite number")
    .gt(0, "radiusKm must be greater than 0")
    .max(50, "radiusKm cannot exceed 50 km")
    .optional(),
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
