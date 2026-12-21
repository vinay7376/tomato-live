/**
 * User Model for Tomato Live Backend
 * Manages customer, restaurant, rider, and admin accounts.
 * Uses Mongoose for MongoDB interaction.
 * @module models/User.model
 */

const mongoose = require("mongoose");
const { Schema } = mongoose;

/**
 * User roles enum
 * @enum {string}
 */
const UserRole = {
  CUSTOMER: "customer",
  RESTAURANT: "restaurant",
  RIDER: "rider",
  ADMIN: "admin",
};

/**
 * Mongoose schema for User
 * @type {Schema}
 */
const UserSchema = new Schema(
  {
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    password: { type: String, required: true },
    role: {
      type: String,
      enum: [UserRole.CUSTOMER, UserRole.RESTAURANT, UserRole.RIDER, UserRole.ADMIN],
      required: true,
    },
    phone: { type: String },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

// Indexes for common queries
UserSchema.index({ email: 1 }, { unique: true });
UserSchema.index({ role: 1, isActive: 1 });

/**
 * User class for Mongoose model
 * @typedef {import("mongoose").Document<IUser>} IUser
 * @property {string} name
 * @property {string} email
 * @property {string} password
 * @property {string} role
 * @property {string} [phone]
 * @property {boolean} isActive
 * @property {Date} createdAt
 * @property {Date} updatedAt
 */

/**
 * Mongoose model for User
 * @type {import("mongoose").model<IUser, import("mongoose").Document>}
 */
const User = model("User", UserSchema);

module.exports = User;
module.exports.UserRole = UserRole;