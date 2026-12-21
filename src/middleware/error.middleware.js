/**
 * Error Middleware for Tomato Live Backend
 * Handles Mongoose errors and Express error handling.
 * @module middleware/error.middleware
 */

const errorHandler = (err, req, res, next) => {
  console.error("ERROR HANDLER:", err);

  // Mongoose validation error
  if (err.name === "ValidationError") {
    const messages = Object.values(err.errors).map((e) => e.message);
    return res.status(400).json({ message: "Validation error", errors: messages });
  }

  // Mongoose duplicate key error
  if (err.code === 11000) {
    return res.status(409).json({ message: "Duplicate field value entered" });
  }

  // Mongoose CastError (invalid ObjectId)
  if (err.name === "CastError") {
    return res.status(400).json({ message: "Invalid ID format" });
  }

  // Custom application errors
  if (err.statusCode) {
    return res.status(err.statusCode).json({ message: err.message });
  }

  // Default error
  const statusCode = err.statusCode || 500;
  const message = err.message || "Internal Server Error";

  return res.status(statusCode).json({ message });
};

/**
 * Not found handler for undefined routes
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 * @returns {void}
 */
const notFoundHandler = (req, res) => {
  res.status(404).json({ message: `${req.method} ${req.path} not found` });
};

module.exports = { errorHandler, notFoundHandler };