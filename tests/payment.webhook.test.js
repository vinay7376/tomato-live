import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/app.js";
import { Order, OrderStatus, PaymentStatus } from "../src/models/Order.model.js";
import {
  PaymentWebhookEvent,
  WebhookEventStatus,
} from "../src/models/PaymentWebhookEvent.model.js";
import { computeWebhookSignature } from "../src/utils/webhookSignature.js";

const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/tomato_live_payment_webhook_test";
const TEST_WEBHOOK_SECRET = "whsec_aiopen_r2_test";

function signRawBody(rawBody, timestamp = Math.floor(Date.now() / 1000), secret = TEST_WEBHOOK_SECRET) {
  const sig = computeWebhookSignature(secret, timestamp, rawBody);
  return `t=${timestamp},v1=${sig}`;
}

async function createTestOrder(overrides = {}) {
  return Order.create({
    orderNumber: `TOMO-PAY-${new mongoose.Types.ObjectId()}`,
    customer: new mongoose.Types.ObjectId(),
    restaurant: new mongoose.Types.ObjectId(),
    items: [{ name: "Paneer Bowl", quantity: 2, price: 250 }],
    totalAmount: 500,
    status: OrderStatus.PLACED,
    paymentStatus: PaymentStatus.PENDING,
    ...overrides,
  });
}

describe("Phase 6: Signed Payment Webhook (POST /api/payments/webhook)", () => {
  const originalSecret = process.env.WEBHOOK_SECRET;

  beforeAll(async () => {
    process.env.WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
    await mongoose.connect(TEST_MONGODB_URI);
    await Promise.all([Order.init(), PaymentWebhookEvent.init()]);
  });

  beforeEach(async () => {
    process.env.WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
    await Promise.all([Order.deleteMany({}), PaymentWebhookEvent.deleteMany({})]);
  });

  afterAll(async () => {
    process.env.WEBHOOK_SECRET = originalSecret;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("verifies exact raw body (with unusual whitespace/key order) and marks order PAID without JWT", async () => {
    const order = await createTestOrder();
    const rawBody = `{\n  "data": { "amount": 500,  "order_id": "${order._id}" },\n  "type": "payment.succeeded",\n  "id": "evt_raw_1"\n}`;
    const signature = signRawBody(rawBody);

    const res = await request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("X-Signature", signature)
      .send(rawBody);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      received: true,
      duplicate: false,
      eventId: "evt_raw_1",
      type: "payment.succeeded",
      orderId: order._id.toString(),
      paymentStatus: PaymentStatus.PAID,
    });

    const updated = await Order.findById(order._id);
    expect(updated.paymentStatus).toBe(PaymentStatus.PAID);
    expect(updated.status).toBe(OrderStatus.PLACED); // Restaurant still accepts via state machine

    // Unrelated protected route remains protected by JWT.
    const protectedRes = await request(app).get(`/api/orders/${order._id}`);
    expect(protectedRes.status).toBe(401);
  });

  it("rejects signature mismatch caused by JSON whitespace change", async () => {
    const order = await createTestOrder();
    const signedBody = JSON.stringify({
      id: "evt_ws_1",
      type: "payment.succeeded",
      data: { order_id: order._id.toString(), amount: 500 },
    });
    const tamperedBody = `{ "id": "evt_ws_1", "type": "payment.succeeded", "data": { "order_id": "${order._id}", "amount": 500 } }`;
    const signature = signRawBody(signedBody);

    const res = await request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("X-Signature", signature)
      .send(tamperedBody);

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("WEBHOOK_SIGNATURE_INVALID");
    expect((await Order.findById(order._id)).paymentStatus).toBe(PaymentStatus.PENDING);
  });

  it("rejects missing, malformed, and invalid-signature headers", async () => {
    const rawBody = JSON.stringify({ id: "evt_bad", type: "payment.succeeded", data: {} });

    const missing = await request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .send(rawBody);
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe("WEBHOOK_SIGNATURE_MISSING");

    for (const badHeader of [
      "invalid",
      "t=abc,v1=" + "a".repeat(64),
      "t=12345,v1=shorthex",
      "v1=" + "a".repeat(64),
    ]) {
      const res = await request(app)
        .post("/api/payments/webhook")
        .set("Content-Type", "application/json")
        .set("X-Signature", badHeader)
        .send(rawBody);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("WEBHOOK_SIGNATURE_MALFORMED");
    }

    const wrongSig = await request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("X-Signature", signRawBody(rawBody, Math.floor(Date.now() / 1000), "wrong_secret"))
      .send(rawBody);
    expect(wrongSig.status).toBe(401);
    expect(wrongSig.body.code).toBe("WEBHOOK_SIGNATURE_INVALID");
  });

  it("rejects expired timestamps and missing WEBHOOK_SECRET", async () => {
    const rawBody = JSON.stringify({ id: "evt_exp", type: "payment.succeeded", data: {} });
    const oldTs = Math.floor(Date.now() / 1000) - 600; // 10 min ago > 5 min tolerance

    const expired = await request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("X-Signature", signRawBody(rawBody, oldTs))
      .send(rawBody);
    expect(expired.status).toBe(400);
    expect(expired.body.code).toBe("WEBHOOK_TIMESTAMP_OUT_OF_TOLERANCE");

    delete process.env.WEBHOOK_SECRET;
    const noSecret = await request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("X-Signature", signRawBody(rawBody))
      .send(rawBody);
    expect(noSecret.status).toBe(500);
    expect(noSecret.body.code).toBe("WEBHOOK_SECRET_MISSING");
  });

  it("rejects amount mismatch, unknown order, cancelled order, and already-paid order", async () => {
    const order = await createTestOrder({ totalAmount: 500 });

    // Amount mismatch
    const mismatchBody = JSON.stringify({
      id: "evt_amt",
      type: "payment.succeeded",
      data: { order_id: order._id.toString(), amount: 100 },
    });
    const mismatchRes = await request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("X-Signature", signRawBody(mismatchBody))
      .send(mismatchBody);
    expect(mismatchRes.status).toBe(400);
    expect(mismatchRes.body.code).toBe("AMOUNT_MISMATCH");
    expect((await Order.findById(order._id)).paymentStatus).toBe(PaymentStatus.PENDING);

    // Unknown order
    const unknownBody = JSON.stringify({
      id: "evt_unknown",
      type: "payment.succeeded",
      data: { order_id: new mongoose.Types.ObjectId().toString(), amount: 500 },
    });
    const unknownRes = await request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("X-Signature", signRawBody(unknownBody))
      .send(unknownBody);
    expect(unknownRes.status).toBe(404);
    expect(unknownRes.body.code).toBe("ORDER_NOT_FOUND");

    // Cancelled order
    const cancelled = await createTestOrder({ status: OrderStatus.CANCELLED });
    const cancelBody = JSON.stringify({
      id: "evt_cancel",
      type: "payment.succeeded",
      data: { order_id: cancelled._id.toString(), amount: 500 },
    });
    const cancelRes = await request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("X-Signature", signRawBody(cancelBody))
      .send(cancelBody);
    expect(cancelRes.status).toBe(409);
    expect(cancelRes.body.code).toBe("ORDER_CANCELLED");

    // Already-paid order with a DIFFERENT event ID
    const paid = await createTestOrder({ paymentStatus: PaymentStatus.PAID });
    const paidBody = JSON.stringify({
      id: "evt_paid_2",
      type: "payment.succeeded",
      data: { order_id: paid._id.toString(), amount: 500 },
    });
    const paidRes = await request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("X-Signature", signRawBody(paidBody))
      .send(paidBody);
    expect(paidRes.status).toBe(409);
    expect(paidRes.body.code).toBe("ORDER_ALREADY_PAID");
  });

  it("processes duplicate and concurrent duplicate deliveries idempotently", async () => {
    const order = await createTestOrder();
    const rawBody = JSON.stringify({
      id: "evt_dup_1",
      type: "payment.succeeded",
      data: { order_id: order._id.toString(), amount: 500 },
    });
    const sig = signRawBody(rawBody);

    // Concurrent deliveries of same event ID
    const responses = await Promise.all([
      request(app)
        .post("/api/payments/webhook")
        .set("Content-Type", "application/json")
        .set("X-Signature", sig)
        .send(rawBody),
      request(app)
        .post("/api/payments/webhook")
        .set("Content-Type", "application/json")
        .set("X-Signature", sig)
        .send(rawBody),
    ]);

    expect(responses.some((r) => r.status === 200 && r.body.duplicate === false)).toBe(true);
    expect(
      responses.every((r) => r.status === 200 || r.status === 409)
    ).toBe(true);

    // Subsequent replay returns 200 duplicate: true
    const replay = await request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("X-Signature", sig)
      .send(rawBody);
    expect(replay.status).toBe(200);
    expect(replay.body.duplicate).toBe(true);
    expect(await PaymentWebhookEvent.countDocuments({ eventId: "evt_dup_1" })).toBe(1);
    expect((await Order.findById(order._id)).paymentStatus).toBe(PaymentStatus.PAID);
  });

  it("ignores unknown event types safely and handles payment.failed cleanly", async () => {
    const unknownEvent = JSON.stringify({ id: "evt_misc", type: "customer.updated", data: {} });
    const miscRes = await request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("X-Signature", signRawBody(unknownEvent))
      .send(unknownEvent);
    expect(miscRes.status).toBe(200);
    expect(miscRes.body.ignored).toBe(true);
    expect((await PaymentWebhookEvent.findOne({ eventId: "evt_misc" })).status).toBe(
      WebhookEventStatus.IGNORED
    );

    const order = await createTestOrder();
    const failEvent = JSON.stringify({
      id: "evt_fail_1",
      type: "payment.failed",
      data: { order_id: order._id.toString(), amount: 500 },
    });
    const failRes = await request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("X-Signature", signRawBody(failEvent))
      .send(failEvent);
    expect(failRes.status).toBe(200);
    const updated = await Order.findById(order._id);
    expect(updated.paymentStatus).toBe(PaymentStatus.FAILED);
    expect(updated.status).toBe(OrderStatus.PLACED); // Never falsely marked DELIVERED!
  });

  it("recovers from transient DB failure and stale PROCESSING crash state on retry", async () => {
    const order = await createTestOrder();
    const rawBody = JSON.stringify({
      id: "evt_recover_1",
      type: "payment.succeeded",
      data: { order_id: order._id.toString(), amount: 500 },
    });
    const sig = signRawBody(rawBody);

    // Simulate transient DB failure during Order update.
    const spy = vi
      .spyOn(Order, "findOneAndUpdate")
      .mockRejectedValueOnce(new Error("Transient DB error"));
    const first = await request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("X-Signature", sig)
      .send(rawBody);
    spy.mockRestore();

    expect(first.status).toBe(500);
    expect((await PaymentWebhookEvent.findOne({ eventId: "evt_recover_1" })).status).toBe(
      WebhookEventStatus.FAILED
    );

    // Retry succeeds cleanly.
    const retry = await request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("X-Signature", sig)
      .send(rawBody);
    expect(retry.status).toBe(200);
    expect(retry.body.paymentStatus).toBe(PaymentStatus.PAID);

    // Simulate stale PROCESSING event after a hard crash.
    const order2 = await createTestOrder();
    const staleBody = JSON.stringify({
      id: "evt_stale_proc",
      type: "payment.succeeded",
      data: { order_id: order2._id.toString(), amount: 500 },
    });
    await PaymentWebhookEvent.create({
      eventId: "evt_stale_proc",
      type: "payment.succeeded",
      orderId: order2._id.toString(),
      status: WebhookEventStatus.PROCESSING,
    });
    await PaymentWebhookEvent.collection.updateOne(
      { eventId: "evt_stale_proc" },
      { $set: { updatedAt: new Date(Date.now() - 60_000) } }
    );

    const recovered = await request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("X-Signature", signRawBody(staleBody))
      .send(staleBody);
    expect(recovered.status).toBe(200);
    expect(recovered.body.paymentStatus).toBe(PaymentStatus.PAID);
  });

  it("recovers cleanly when process crashes AFTER Order becomes PAID (same paymentEventId) and rejects different event IDs", async () => {
    const order = await createTestOrder({
      paymentStatus: PaymentStatus.PAID,
      paymentEventId: "evt_crash_win_1",
    });

    await PaymentWebhookEvent.create({
      eventId: "evt_crash_win_1",
      type: "payment.succeeded",
      orderId: order._id.toString(),
      status: WebhookEventStatus.PROCESSING,
    });
    await PaymentWebhookEvent.collection.updateOne(
      { eventId: "evt_crash_win_1" },
      { $set: { updatedAt: new Date(Date.now() - 60_000) } }
    );

    // Retry with the SAME winning event ID -> 200 duplicate/recovered, event marked PROCESSED!
    const sameBody = JSON.stringify({
      id: "evt_crash_win_1",
      type: "payment.succeeded",
      data: { order_id: order._id.toString(), amount: 500 },
    });
    const retryRes = await request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("X-Signature", signRawBody(sameBody))
      .send(sameBody);

    expect(retryRes.status).toBe(200);
    expect(retryRes.body).toMatchObject({
      received: true,
      duplicate: true,
      recovered: true,
      eventId: "evt_crash_win_1",
      paymentStatus: PaymentStatus.PAID,
    });
    expect((await PaymentWebhookEvent.findOne({ eventId: "evt_crash_win_1" })).status).toBe(
      WebhookEventStatus.PROCESSED
    );

    // A DIFFERENT event ID against the same paid order is rejected with 409 and cannot overwrite paymentEventId!
    const diffBody = JSON.stringify({
      id: "evt_other_payer",
      type: "payment.succeeded",
      data: { order_id: order._id.toString(), amount: 500 },
    });
    const diffRes = await request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("X-Signature", signRawBody(diffBody))
      .send(diffBody);

    expect(diffRes.status).toBe(409);
    expect(diffRes.body.code).toBe("ORDER_ALREADY_PAID");
    expect((await Order.findById(order._id)).paymentEventId).toBe("evt_crash_win_1");
  });
});
