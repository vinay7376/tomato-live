/**
 * User Model for Tomato Live Backend
 * Manages customer, restaurant, rider, and admin accounts.
 * @module models/User.model
 */

import mongoose from "mongoose";

const { Schema, model } = mongoose;

/**
 * Supported user roles.
 * @readonly
 */
export const UserRole = Object.freeze({
  CUSTOMER: "customer",
  RESTAURANT: "restaurant",
  RIDER: "rider",
  ADMIN: "admin",
});

/**
 * Array of allowed role values for schema and runtime checks.
 */
export const USER_ROLES = Object.freeze(Object.values(UserRole));

/**
 * Removes sensitive and internal fields when serializing a User document.
 * @param {object} _doc - Original Mongoose document
 * @param {object} ret - Plain serialized object
 * @returns {object} Safe serialized user object
 */
function sanitizeUserTransform(_doc, ret) {
  delete ret.password;
  delete ret.__v;
  return ret;
}

const userSchema = new Schema(
  {
    name: {
      type: String,
      required: [true, "Name is required"],
      trim: true,
      minlength: [2, "Name must be at least 2 characters long"],
      maxlength: [100, "Name must be at most 100 characters long"],
    },
    email: {
      type: String,
      required: [true, "Email is required"],
      unique: true,
      trim: true,
      lowercase: true,
    },
    password: {
      type: String,
      required: [true, "Password is required"],
      select: false,
    },
    role: {
      type: String,
      enum: {
        values: USER_ROLES,
        message: "Role must be one of: customer, restaurant, rider, admin",
      },
      required: [true, "Role is required"],
      default: UserRole.CUSTOMER,
    },
    phone: {
      type: String,
      trim: true,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  {
    timestamps: true,
    toJSON: { transform: sanitizeUserTransform },
    toObject: { transform: sanitizeUserTransform },
  }
);

// Compound index for querying active users by role.
// Email uniqueness index is already created by `unique: true` on the email field.
userSchema.index({ role: 1, isActive: 1 });

export const User = mongoose.models.User || model("User", userSchema);

export default User;
