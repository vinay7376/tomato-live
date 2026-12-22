/**
 * Error Middleware for Tomato Live Backend
 * Handles Mongoose errors and Express error handling with a consistent format.
 * @module middleware/error.middleware
 */

/**
 * Global Express error-handling middleware.
 * @param {any} err
 * @param {import("express").Request} _req
 * @param {import("express").Response} res
 * @param {import("express").NextFunction} _next
 */
export function errorHandler(err, _req, res, _next) {
  // Mongoose validation error
  if (err?.name === "ValidationError") {
    const errors = Object.values(err.errors || {}).map((e) => ({
      field: e.path || "field",
      message: e.message,
    }));
    return res.status(400).json({
      message: "Validation failed",
      code: "VALIDATION_ERROR",
      errors,
    });
  }

  // Mongoose duplicate key error
  if (err?.code === 11000) {
    return res.status(409).json({
      message: "A record with this value already exists",
      code: "DUPLICATE_KEY",
    });
  }

  // Mongoose CastError (invalid ObjectId)
  if (err?.name === "CastError") {
    return res.status(400).json({
      message: "Invalid ID format",
      code: "INVALID_ID",
    });
  }

  // Custom application errors
  const statusCode = err?.statusCode || 500;
  const code = err?.code || (statusCode >= 500 ? "INTERNAL_SERVER_ERROR" : "REQUEST_ERROR");
  const message =
    statusCode >= 500 && process.env.NODE_ENV === "production"
      ? "Internal server error"
      : err?.message || "Internal server error";

  return res.status(statusCode).json({
    message,
    code,
    ...(err?.errors ? { errors: err.errors } : {}),
  });
}

/**
 * Not found handler for undefined routes.
 * @param {import("express").Request} req
 * @param {import("express").Response} res
 */
export function notFoundHandler(req, res) {
  return res.status(404).json({
    message: `${req.method} ${req.path} not found`,
    code: "NOT_FOUND",
  });
}
