import mongoose from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import User, { USER_ROLES, UserRole } from "../src/models/User.model.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_step1_test";

describe("Step 1: User model and roles", () => {
  beforeAll(async () => {
    await mongoose.connect(TEST_MONGODB_URI);
    await User.init();
  });

  beforeEach(async () => {
    await User.deleteMany({});
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("defines the four required roles", () => {
    expect(UserRole).toEqual({
      CUSTOMER: "customer",
      RESTAURANT: "restaurant",
      RIDER: "rider",
      ADMIN: "admin",
    });
    expect(USER_ROLES).toEqual(["customer", "restaurant", "rider", "admin"]);
    expect(Object.isFrozen(UserRole)).toBe(true);
    expect(Object.isFrozen(USER_ROLES)).toBe(true);
  });

  it("creates valid users for all supported roles with safe defaults", async () => {
    for (const role of USER_ROLES) {
      const user = await User.create({
        name: `  ${role} user  `,
        email: `  ${role.toUpperCase()}@Example.COM `,
        password: "hashed-password-placeholder",
        role,
        phone: "  +919999999999  ",
      });

      expect(user.name).toBe(`${role} user`);
      expect(user.email).toBe(`${role}@example.com`);
      expect(user.role).toBe(role);
      expect(user.phone).toBe("+919999999999");
      expect(user.isActive).toBe(true);
      expect(user.createdAt).toBeInstanceOf(Date);
      expect(user.updatedAt).toBeInstanceOf(Date);
    }
  });

  it("defaults role to customer when omitted", async () => {
    const user = await User.create({
      name: "Default Role User",
      email: "default@example.com",
      password: "hashed-password-placeholder",
    });

    expect(user.role).toBe(UserRole.CUSTOMER);
  });

  it("requires name, email, and password", async () => {
    await expect(User.create({})).rejects.toMatchObject({
      name: "ValidationError",
      errors: expect.objectContaining({
        name: expect.anything(),
        email: expect.anything(),
        password: expect.anything(),
      }),
    });
  });

  it("rejects invalid roles", async () => {
    await expect(
      User.create({
        name: "Invalid Role",
        email: "invalid@example.com",
        password: "hashed-password-placeholder",
        role: "superadmin",
      })
    ).rejects.toMatchObject({
      name: "ValidationError",
      errors: expect.objectContaining({
        role: expect.anything(),
      }),
    });
  });

  it("enforces email uniqueness after normalization", async () => {
    await User.create({
      name: "First User",
      email: "duplicate@example.com",
      password: "hashed-password-placeholder",
      role: UserRole.CUSTOMER,
    });

    await expect(
      User.create({
        name: "Second User",
        email: "  DUPLICATE@Example.com ",
        password: "another-hashed-password",
        role: UserRole.RIDER,
      })
    ).rejects.toMatchObject({
      code: 11000,
    });
  });

  it("does not expose password by default in queries or serialization", async () => {
    const created = await User.create({
      name: "Safe User",
      email: "safe@example.com",
      password: "secret-hash-value",
      role: UserRole.CUSTOMER,
    });

    const createdJson = created.toJSON();
    expect(createdJson.password).toBeUndefined();
    expect(createdJson.__v).toBeUndefined();

    const fetched = await User.findById(created._id);
    expect(fetched).not.toBeNull();
    expect(fetched.password).toBeUndefined();
    expect(fetched.toJSON().password).toBeUndefined();
    expect(fetched.toObject().password).toBeUndefined();

    const fetchedWithPassword = await User.findById(created._id).select("+password");
    expect(fetchedWithPassword.password).toBe("secret-hash-value");
    expect(fetchedWithPassword.toJSON().password).toBeUndefined();
    expect(fetchedWithPassword.toObject().password).toBeUndefined();
  });
});
