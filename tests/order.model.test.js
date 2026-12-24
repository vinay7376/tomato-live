import mongoose from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import Order, {
  ORDER_STATUSES,
  OrderStatus,
  PAYMENT_STATUSES,
  PaymentStatus,
} from "../src/models/Order.model.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_order_model_test";

function makeBaseOrder(overrides = {}) {
  return {
    orderNumber: `TOMO-TEST-${new mongoose.Types.ObjectId()}`,
    customer: new mongoose.Types.ObjectId(),
    restaurant: new mongoose.Types.ObjectId(),
    items: [{ name: "Masala Dosa", quantity: 2, price: 120 }],
    totalAmount: 240,
    ...overrides,
  };
}

describe("Phase 3 Step 1: Order model and state machine", () => {
  beforeAll(async () => {
    await mongoose.connect(TEST_MONGODB_URI);
    await Order.init();
  });

  beforeEach(async () => {
    await Order.deleteMany({});
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("defines frozen order and payment status enums", () => {
    expect(ORDER_STATUSES).toEqual([
      "PLACED",
      "ACCEPTED",
      "READY",
      "PICKED_UP",
      "DELIVERED",
      "CANCELLED",
    ]);
    expect(PAYMENT_STATUSES).toEqual(["PENDING", "PAID", "FAILED", "REFUNDED"]);
    expect(Object.isFrozen(OrderStatus)).toBe(true);
    expect(Object.isFrozen(PaymentStatus)).toBe(true);
  });

  it("creates an order with PLACED status, PENDING payment, and timestamps", async () => {
    const order = await Order.create(makeBaseOrder());

    expect(order.status).toBe(OrderStatus.PLACED);
    expect(order.paymentStatus).toBe(PaymentStatus.PENDING);
    expect(order.rider).toBeNull();
    expect(order.createdAt).toBeInstanceOf(Date);
    expect(order.updatedAt).toBeInstanceOf(Date);
    expect(order.toJSON().__v).toBeUndefined();
  });

  it("rejects empty items array", async () => {
    await expect(Order.create(makeBaseOrder({ items: [] }))).rejects.toMatchObject({
      name: "ValidationError",
    });
  });

  it("validates legal and illegal state machine transitions", async () => {
    const order = await Order.create(makeBaseOrder({ paymentStatus: PaymentStatus.PAID }));

    expect(order.canTransitionTo(OrderStatus.ACCEPTED)).toBe(true);
    expect(order.canTransitionTo(OrderStatus.CANCELLED)).toBe(true);
    expect(order.canTransitionTo(OrderStatus.READY)).toBe(false);
    expect(order.canTransitionTo(OrderStatus.DELIVERED)).toBe(false);

    await order.transitionTo(OrderStatus.ACCEPTED);
    await order.transitionTo(OrderStatus.READY);
    expect(order.canTransitionTo(OrderStatus.CANCELLED)).toBe(false);
    await order.transitionTo(OrderStatus.PICKED_UP);
    await order.transitionTo(OrderStatus.DELIVERED);
    expect(order.status).toBe(OrderStatus.DELIVERED);
    expect(order.canTransitionTo(OrderStatus.CANCELLED)).toBe(false);
  });

  it("prevents accepting an unpaid order with 409 PAYMENT_REQUIRED", async () => {
    const order = await Order.create(makeBaseOrder({ paymentStatus: PaymentStatus.PENDING }));

    expect(() => order.transitionTo(OrderStatus.ACCEPTED)).toThrow(/successful payment/i);
    try {
      order.transitionTo(OrderStatus.ACCEPTED);
    } catch (err) {
      expect(err.statusCode).toBe(409);
      expect(err.code).toBe("PAYMENT_REQUIRED");
    }
  });

  it("cancels orders from PLACED/ACCEPTED to CANCELLED (not DELIVERED)", async () => {
    const actorId = new mongoose.Types.ObjectId();
    const order = await Order.create(makeBaseOrder());

    await order.cancel("Changed my mind", actorId);
    expect(order.status).toBe(OrderStatus.CANCELLED);
    expect(order.cancellationReason).toBe("Changed my mind");
    expect(order.cancelledBy.toString()).toBe(actorId.toString());
    expect(order.cancelledAt).toBeInstanceOf(Date);
  });

  it("enforces unique idempotencyKey per customer while allowing orders without a key", async () => {
    const customer = new mongoose.Types.ObjectId();
    const otherCustomer = new mongoose.Types.ObjectId();

    await Order.create(makeBaseOrder({ customer }));
    await Order.create(makeBaseOrder({ customer })); // no key -> allowed

    await Order.create(makeBaseOrder({ customer, idempotencyKey: "key-1" }));
    await Order.create(makeBaseOrder({ customer: otherCustomer, idempotencyKey: "key-1" })); // different customer -> allowed

    await expect(
      Order.create(makeBaseOrder({ customer, idempotencyKey: "key-1" }))
    ).rejects.toMatchObject({ code: 11000 });
  });
});
