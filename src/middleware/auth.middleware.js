/**
 * Authentication Middleware for Tomato Live Backend
 * JWT verification and role-based authorization.
 * @module middleware/auth.middleware
 */

const jwt = require("jsonwebtoken");
const { User } = require("../models/User.model");

/**
 * Extended Request object with user property
 * @typedef {Object} AuthRequest
 * @property {Object} [user]
 * @property {string} [user.id]
 * @property {string} [user.role]
 * @property {string} [user.email]
 */

/**
 * JWT Authentication middleware
 * Verifies the Bearer token and attaches user to request.
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 * @param {Function} next - Express next middleware function
 * @returns {void}
 */
const authenticateJWT = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ message: "Authorization header missing or invalid" });
    }

    const token = authHeader.split(" ")[1];

    if (!token) {
      return res.status(401).json({ message: "Token missing" });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    // Check for decoded with id or _id property
    const userId = decoded.id || decoded._id;

    if (!userId) {
      return res.status(401).json({ message: "Invalid token payload" });
    }

    const user = await User.findById(userId).select("-password");

    if (!user || !user.isActive) {
      return res.status(401).json({ message: "User not found or inactive" });
    }

    req.user = {
      id: user._id.toString(),
      role: user.role,
      email: user.email,
    };

    next();
  } catch (error) {
    if (error.name === "JsonWebTokenError") {
      return res.status(401).json({ message: "Invalid token" });
    }
    if (error.name === "TokenExpiredError") {
      return res.status(401).json({ message: "Token expired" });
    }
    return res.status(500).json({ message: "Internal server error" });
  }
};

/**
 * Role-based authorization middleware
 * @param  {...string} roles - Required roles to access the route
 * @returns {Function} Express middleware function
 */
const authorize = (...roles) => {
  return async (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ message: "Unauthorized - no user in request" });
    }

    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ message: `Access denied. Required roles: ${roles.join(", ")}` });
    }

    next();
  };
};

// Convenience middleware for each role
module.exports.isCustomer = authorize("customer");
module.exports.isRestaurant = authorize("restaurant");
module.exports.isRider = authorize("rider");
module.exports.isAdmin = authorize("admin");
module.exports.isAuthenticated = authorize("customer", "restaurant", "rider", "admin");
module.exports.authenticateJWT = authenticateJWT;