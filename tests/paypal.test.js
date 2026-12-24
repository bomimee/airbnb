// PLAN P3-3: PayPal checkout through the API, with the fake adapter
// (lib/payments/fake.js). No test reaches PayPal.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { createFakePayPal, fakeWebhookHeaders } from "../lib/payments/fake.js";
import { DEFAULT_CANCELLATION_POLICY, policyRefund } from "../lib/cancellation.js";
import { todayInVillaTz } from "../lib/dates.js";
import { CAPTURE_ANSWER_WAIT_MINUTES } from "../lib/payments/timing.js";
import { PAYPAL_ORDERS_ACCOUNT } from "../lib/rateLimits.js";

let env;
let server;
let paypal;
let guest;
let host;
let villaId;
let nextDay = 20;

before(async () => {
  env = await startTestEnv();
  server = await import("../server.js");
  host = await env.createUser({ role: "host" });
  villaId = await env.seedVilla({ price: 100 });
});
after(() => env?.stop());
// A new guest for each test: one account may start only MAX_HOLDS_PER_HOUR
// holds an hour (P1-8), and these tests hold many stays.
beforeEach(async () => {
  guest = await env.createUser();
  paypal = createFakePayPal();
  server.setPaymentAdapter(paypal);
});

// A fresh 2-night hold (total 274.00: 2 × 100 + 50 cleaning + 24 tax) for
// `who`, on nights no other test uses.
const hold = async (who = guest) => {
  const checkIn = daysFromNow(nextDay);
  nextDay += 3;
  const res = await env.api("/api/bookings", { token: who.token, body: { villaId, checkInDate: checkIn, checkOutDate: daysFromNow(nextDay - 1), guests: 2 } });
  assert.equal(res.status, 201, res.text);
  return res.json.booking;
};
const order = (booking, who = guest, body = {}) => env.api(`/api/bookings/${booking.id}/paypal-order`, { token: who.token, body });
const capture = (booking, orderId, who = guest) =>
  env.api(`/api/bookings/${booking.id}/paypal-capture`, { token: who.token, body: { orderId } });
const webhook = async (rawBody, { headers = fakeWebhookHeaders(), path = "/api/webhooks/paypal" } = {}) => {
  const response = await fetch(`${env.baseUrl}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: rawBody });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null };
};
const row = async (sql, params) => (await env.pool.query(sql, params)).rows;
const bookingRow = async (id) => (await row("SELECT * FROM bookings WHERE id = $1", [id]))[0];
const paymentsOf = (id) => row("SELECT * FROM payments WHERE booking_id = $1 ORDER BY id", [id]);
const refundsOf = (id) => row("SELECT * FROM refunds WHERE booking_id = $1 ORDER BY id", [id]);
const expireHold = (id) => env.pool.query("UPDATE bookings SET hold_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1", [id]);
const callsOf = (method) => paypal.calls.filter((call) => call.method === method);
// The booking's capture calls with no answer, as if PayPal had had its time
// to answer them (CAPTURE_ANSWER_WAIT_MINUTES, #140, #162).
const pastAnswerWait = (bookingId) =>
  env.pool.query(
    `UPDATE payments
        SET metadata = metadata || jsonb_build_object('capture_unanswered_at', NOW() - make_interval(mins => $2 + 1))
      WHERE booking_id = $1 AND metadata ? 'capture_unanswered_at'`,
    [bookingId, CAPTURE_ANSWER_WAIT_MINUTES],
  );

test("pay with PayPal: the order is for the server's total, the capture confirms the booking", async () => {
  const booking = await hold();
  // A tampering client cannot change what is charged (#23, invariant 4).
  const created = await order(booking, guest, { amount: 1, currency: "KRW", totalAmount: 1 });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const [orderCall] = callsOf("createOrder");
  assert.equal(orderCall.amountMinor, 27400);
  assert.equal(orderCall.currency, "USD");
  assert.equal(orderCall.bookingId, booking.id);
  assert.equal(orderCall.requestId, `order-${(await paymentsOf(booking.id))[0].id}`);

  const paid = await capture(booking, created.json.orderId);
  assert.equal(paid.status, 200, JSON.stringify(paid.json));
  assert.equal(paid.json.outcome, "confirmed");
  assert.equal(paid.json.booking.booking_status, "confirmed");
  assert.equal(paid.json.booking.payment_status, "paid");

  const [payment] = await paymentsOf(booking.id);
  assert.equal(payment.provider, "paypal");
  assert.equal(payment.provider_reference, created.json.orderId);
  assert.equal(payment.status, "succeeded");
  assert.equal(Number(payment.amount_minor), 27400);
  assert.equal(payment.currency, "USD");
  assert.ok(payment.provider_capture_id);
  assert.equal(callsOf("captureOrder")[0].requestId, `capture-${payment.id}`);
  assert.equal((await refundsOf(booking.id)).length, 0);

  // The guest sees it; the public calendar shows the nights as taken.
  const mine = await env.api(`/api/bookings/${booking.id}`, { token: guest.token });
  assert.equal(mine.json.booking.booking_status, "confirmed");
  const cal = await env.api(`/api/properties/${villaId}/calendar?from=${booking.check_in_date}&to=${booking.check_out_date}`);
  assert.ok(cal.json.days.every((day) => !day.available), JSON.stringify(cal.json.days));
});

test("capture and webhook both arriving confirm once, in either order, and redeliveries change nothing", async () => {
  // Capture call first, then the webhook, then the webhook again.
  const first = await hold();
  const firstOrder = (await order(first)).json.orderId;
  assert.equal((await capture(first, firstOrder)).json.outcome, "confirmed");
  const event = paypal.captureEvent(firstOrder);
  assert.deepEqual((await webhook(event)).json, { received: true, outcome: "already_recorded" });
  assert.deepEqual((await webhook(event)).json, { received: true, outcome: "duplicate" });
  assert.equal((await capture(first, firstOrder)).json.outcome, "confirmed", "a retried capture call is answered from the record");
  assert.equal(callsOf("captureOrder").length, 1, "PayPal was asked to capture once");
  assert.equal((await row("SELECT * FROM webhook_events WHERE event_id = $1", [JSON.parse(event).id])).length, 1);

  // Webhook first (PayPal captured, the server's answer was lost), then the call.
  const second = await hold();
  const secondOrder = (await order(second)).json.orderId;
  paypal.captureBehindTheScenes(secondOrder);
  assert.equal((await webhook(paypal.captureEvent(secondOrder))).json.outcome, "confirmed");
  const late = await capture(second, secondOrder);
  assert.equal(late.status, 200);
  assert.equal(late.json.outcome, "confirmed");
  for (const id of [first.id, second.id]) {
    const booking = await bookingRow(id);
    assert.equal(booking.booking_status, "confirmed");
    assert.equal(booking.payment_status, "paid");
    assert.equal((await refundsOf(id)).length, 0);
  }

  // Both at the same moment: one confirms, the other finds it recorded.
  for (let round = 0; round < 3; round++) {
    const booking = await hold();
    const orderId = (await order(booking)).json.orderId;
    paypal.captureBehindTheScenes(orderId);
    const [call, hook] = await Promise.all([capture(booking, orderId), webhook(paypal.captureEvent(orderId))]);
    assert.equal(call.json.outcome, "confirmed");
    assert.ok(["confirmed", "already_recorded"].includes(hook.json.outcome), hook.json.outcome);
    assert.equal((await bookingRow(booking.id)).booking_status, "confirmed");
    assert.equal((await refundsOf(booking.id)).length, 0);
  }
});

test("a capture for another amount confirms nothing and is refunded in full", async () => {
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  paypal.nextCapture({ amountMinor: 100 });
  const res = await capture(booking, orderId);
  assert.equal(res.status, 409);
  assert.equal(res.json.code, "NOT_CONFIRMED");
  assert.equal((await bookingRow(booking.id)).booking_status, "pending");

  const [refund] = await refundsOf(booking.id);
  assert.equal(Number(refund.amount_minor), 100, "what was taken goes back");
  assert.equal(refund.status, "succeeded");
  assert.equal(refund.kind, "unconfirmed_payment");
  const [refundCall] = callsOf("refundCapture");
  assert.equal(refundCall.requestId, `refund-${refund.id}`);
  assert.equal((await paymentsOf(booking.id))[0].status, "refunded");
});

test("a hold that ended is never captured", async () => {
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  await expireHold(booking.id);
  const res = await capture(booking, orderId);
  assert.equal(res.status, 409);
  assert.equal(res.json.code, "HOLD_EXPIRED");
  assert.equal(callsOf("captureOrder").length, 0);
  assert.notEqual((await bookingRow(booking.id)).booking_status, "confirmed");

  // The guest cancelled in another tab: same.
  const other = await hold();
  const otherOrder = (await order(other)).json.orderId;
  assert.equal((await env.api(`/api/bookings/${other.id}/cancel`, { token: guest.token, body: {} })).status, 200);
  assert.equal((await capture(other, otherOrder)).json.code, "HOLD_EXPIRED");
  assert.equal(callsOf("captureOrder").length, 0);
});

test("a payment that arrives for an expired hold is refunded in full", async () => {
  // PayPal took the money but the server's capture answer was lost, and the
  // hold ran out before the webhook came (formerly the P1-4 todo test).
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  paypal.captureBehindTheScenes(orderId);
  await expireHold(booking.id);
  const res = await webhook(paypal.captureEvent(orderId));
  assert.deepEqual(res.json, { received: true, outcome: "booking_not_live" });

  const current = await bookingRow(booking.id);
  assert.notEqual(current.booking_status, "confirmed");
  assert.equal(current.payment_status, "refunded");
  const [refund] = await refundsOf(booking.id);
  assert.equal(Number(refund.amount_minor), 27400);
  assert.equal(refund.status, "succeeded");
  assert.equal(callsOf("refundCapture").length, 1);
  // Redelivered: no second refund.
  await webhook(paypal.captureEvent(orderId));
  assert.equal(callsOf("refundCapture").length, 1);
  assert.equal((await refundsOf(booking.id)).length, 1);
});

test("a second payment for a booking that is paid is not captured, or refunded if PayPal took it", async () => {
  const booking = await hold();
  const one = (await order(booking)).json.orderId;
  const two = (await order(booking)).json.orderId;
  assert.equal((await capture(booking, one)).json.outcome, "confirmed");
  const again = await capture(booking, two);
  assert.equal(again.status, 409);
  assert.equal(again.json.code, "ALREADY_PAID");
  assert.equal(callsOf("captureOrder").length, 1);

  // If PayPal captured the second order anyway, its webhook refunds it.
  paypal.captureBehindTheScenes(two);
  assert.equal((await webhook(paypal.captureEvent(two))).json.outcome, "booking_already_paid");
  const current = await bookingRow(booking.id);
  assert.equal(current.booking_status, "confirmed");
  assert.equal(current.payment_status, "paid", "the first payment still pays for it");
  const refunds = await refundsOf(booking.id);
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].payment_id, (await paymentsOf(booking.id))[1].id);
});

test("declines, a capture PayPal is still processing, and a lost answer", async () => {
  // Card declined in the PayPal window: the guest picks another way to pay.
  const declined = await hold();
  const declinedOrder = (await order(declined)).json.orderId;
  paypal.nextCapture({ error: { issue: "INSTRUMENT_DECLINED", status: 422, kind: "restart" } });
  const first = await capture(declined, declinedOrder);
  assert.equal(first.status, 422);
  assert.equal(first.json.code, "PAYMENT_METHOD_DECLINED");
  // The fake answers a refused request id with the same refusal, as PayPal may:
  // the next try must use a new one.
  assert.equal((await capture(declined, declinedOrder)).json.outcome, "confirmed");
  const [refusedTry, nextTry] = callsOf("captureOrder").filter((call) => call.orderId === declinedOrder);
  assert.notEqual(refusedTry.requestId, nextTry.requestId);

  // PayPal refuses outright.
  const denied = await hold();
  const deniedOrder = (await order(denied)).json.orderId;
  paypal.nextCapture({ error: { issue: "PAYMENT_DENIED", status: 422, kind: "declined" } });
  assert.equal((await capture(denied, deniedOrder)).json.code, "PAYMENT_DECLINED");
  assert.equal((await paymentsOf(denied.id))[0].status, "failed");
  assert.equal((await bookingRow(denied.id)).booking_status, "pending");

  // Captured but pending at PayPal: confirmed when its webhook says completed.
  const pending = await hold();
  const pendingOrder = (await order(pending)).json.orderId;
  paypal.nextCapture({ status: "PENDING" });
  const waiting = await capture(pending, pendingOrder);
  assert.equal(waiting.status, 202);
  assert.equal(waiting.json.booking.booking_status, "pending");
  paypal.orders.get(pendingOrder).capture.status = "COMPLETED";
  assert.equal((await webhook(paypal.captureEvent(pendingOrder))).json.outcome, "confirmed");

  // No answer from PayPal, though it captured: 502, and the retry (same
  // request id) gets the same capture back instead of a second one.
  const lost = await hold();
  const lostOrder = (await order(lost)).json.orderId;
  paypal.nextCapture({ error: { kind: "unknown" }, afterEffect: true });
  const noAnswer = await capture(lost, lostOrder);
  assert.equal(noAnswer.status, 502);
  assert.equal(noAnswer.json.code, "PAYMENT_PROVIDER_ERROR");
  assert.equal((await bookingRow(lost.id)).booking_status, "pending");
  assert.equal((await capture(lost, lostOrder)).json.outcome, "confirmed");
  const lostCalls = callsOf("captureOrder").filter((call) => call.orderId === lostOrder);
  assert.equal(lostCalls.length, 2);
  assert.equal(lostCalls[0].requestId, lostCalls[1].requestId);
});

// PLAN #115: a capture PayPal declined or refused leaves a failed payment and
// a pending hold. The same order can still be paid: captured again (with a new
// request id), or completed at PayPal and reported by its webhook. Either way
// the failed payment becomes the booking's payment, once, and nothing is refunded.
test("a declined or refused capture, then a capture or COMPLETED webhook for the same order, confirms the booking (#115)", async () => {
  const noes = [
    { error: { issue: "PAYMENT_DENIED", status: 422, kind: "declined" }, code: "PAYMENT_DECLINED" },
    { error: { issue: "UNPROCESSABLE_ENTITY", status: 422, kind: "rejected" }, code: "PAYMENT_NOT_COMPLETED" },
  ];
  // Captures the hold's order and gets a definite no; returns the failed payment.
  const turnedDown = async (booking, orderId, no) => {
    paypal.nextCapture({ error: no.error });
    const answer = await capture(booking, orderId);
    assert.equal(answer.status, 422, JSON.stringify(answer.json));
    assert.equal(answer.json.code, no.code);
    const payments = await paymentsOf(booking.id);
    assert.equal(payments.length, 1);
    assert.equal(payments[0].status, "failed");
    assert.equal(payments[0].provider_capture_id, null);
    assert.equal((await bookingRow(booking.id)).booking_status, "pending");
    return payments[0];
  };
  const paidBy = async (booking, failed) => {
    const [payment, ...others] = await paymentsOf(booking.id);
    assert.equal(others.length, 0, "no second payment row");
    assert.equal(payment.id, failed.id, "the failed payment is the one that pays");
    assert.equal(payment.status, "succeeded");
    assert.equal(Number(payment.amount_minor), 27400);
    assert.ok(payment.provider_capture_id);
    const current = await bookingRow(booking.id);
    assert.equal(current.booking_status, "confirmed");
    assert.equal(current.payment_status, "paid");
    assert.equal((await refundsOf(booking.id)).length, 0);
  };

  for (const no of noes) {
    // The guest presses PayPal's button again for the same order.
    const again = await hold();
    const againOrder = (await order(again)).json.orderId;
    const failed = await turnedDown(again, againOrder, no);
    const paid = await capture(again, againOrder);
    assert.equal(paid.status, 200, `${no.code}: ${JSON.stringify(paid.json)}`);
    assert.equal(paid.json.outcome, "confirmed");
    const [refusedTry, nextTry] = callsOf("captureOrder").filter((call) => call.orderId === againOrder);
    assert.notEqual(refusedTry.requestId, nextTry.requestId, "PayPal would answer the refused request id with the same no");
    await paidBy(again, failed);

    // PayPal completes the capture after all, and says so by webhook.
    const later = await hold();
    const laterOrder = (await order(later)).json.orderId;
    const laterFailed = await turnedDown(later, laterOrder, no);
    paypal.captureBehindTheScenes(laterOrder);
    const event = paypal.captureEvent(laterOrder);
    assert.equal((await webhook(event)).json.outcome, "confirmed", no.code);
    await paidBy(later, laterFailed);
    // Its redelivery, and the guest's page asking about the order, change nothing.
    assert.equal((await webhook(event)).json.outcome, "duplicate");
    assert.equal((await capture(later, laterOrder)).json.outcome, "confirmed");
    await paidBy(later, laterFailed);
  }
});

test("a refund PayPal does not answer stays pending, and is sent once when retried", async () => {
  const { issueRefund } = await import("../lib/payments/checkout.js");
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  paypal.nextCapture({ amountMinor: 27500 });
  paypal.nextRefund({ error: { kind: "unknown" } });
  assert.equal((await capture(booking, orderId)).json.code, "NOT_CONFIRMED");
  let [refund] = await refundsOf(booking.id);
  assert.equal(refund.status, "pending", "never 'succeeded' without PayPal saying so");
  assert.match(refund.last_error, /fake PayPal/);

  await issueRefund(paypal, refund.id);
  await issueRefund(paypal, refund.id);
  [refund] = await refundsOf(booking.id);
  assert.equal(refund.status, "succeeded");
  assert.equal(callsOf("refundCapture").length, 2, "the failed try and one retry; the third call saw it done");

  // A refund PayPal reports as pending completes with its webhook.
  const later = await hold();
  const laterOrder = (await order(later)).json.orderId;
  paypal.nextCapture({ amountMinor: 100 });
  paypal.nextRefund({ status: "PENDING" });
  await capture(later, laterOrder);
  let [laterRefund] = await refundsOf(later.id);
  assert.equal(laterRefund.status, "pending");
  assert.ok(laterRefund.provider_refund_id);
  const refundEvent = JSON.stringify({
    id: "WH-REFUND-1",
    event_type: "PAYMENT.CAPTURE.REFUNDED",
    resource: {
      id: laterRefund.provider_refund_id,
      status: "COMPLETED",
      amount: { currency_code: "USD", value: "1.00" },
      links: [{ rel: "up", href: "https://api-m.sandbox.paypal.com/v2/payments/captures/X" }],
    },
  });
  assert.equal((await webhook(refundEvent)).json.outcome, "refund_completed");
  [laterRefund] = await refundsOf(later.id);
  assert.equal(laterRefund.status, "succeeded");
  assert.equal((await bookingRow(later.id)).payment_status, "refunded");
});

test("webhooks: a signature PayPal does not confirm is refused on every path spelling", async () => {
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  paypal.captureBehindTheScenes(orderId);
  const event = paypal.captureEvent(orderId);
  for (const path of ["/api/webhooks/paypal", "/api/webhooks/paypal/", "/API/Webhooks/PayPal"]) {
    assert.equal((await webhook(event, { path, headers: fakeWebhookHeaders("forged") })).status, 401, path);
    assert.equal((await webhook(event, { path, headers: {} })).status, 401, path);
  }
  assert.equal((await bookingRow(booking.id)).booking_status, "pending");
  assert.equal((await row("SELECT * FROM webhook_events WHERE booking_id = $1", [booking.id])).length, 0);

  assert.equal((await webhook("{not json")).status, 400);
  assert.equal((await webhook("[]")).status, 400);
  assert.equal((await webhook("")).status, 400);
  // A spelling variant with a valid signature is handled like the original.
  assert.equal((await webhook(event, { path: "/API/Webhooks/PayPal/" })).json.outcome, "confirmed");

  // Not configured: 503 so PayPal retries instead of dropping the event (#30).
  server.setPaymentAdapter(createFakePayPal({ webhooks: false }));
  assert.equal((await webhook(event)).status, 503);
  server.setPaymentAdapter(null);
  assert.equal((await webhook(event)).status, 503);
});

test("webhooks: other events are stored once and alerts are kept for the host", async () => {
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  assert.equal((await capture(booking, orderId)).json.outcome, "confirmed");
  const captured = paypal.orders.get(orderId).capture;
  const send = (id, type, resource) => webhook(JSON.stringify({ id, event_type: type, resource }));

  assert.equal((await send("WH-OTHER-1", "CHECKOUT.ORDER.APPROVED", { id: orderId })).json.outcome, "ignored");
  assert.equal((await send("WH-OTHER-1", "CHECKOUT.ORDER.APPROVED", { id: orderId })).json.outcome, "duplicate");
  assert.equal((await send("WH-REV-1", "PAYMENT.CAPTURE.REVERSED", { id: captured.id })).json.outcome, "needs_host_attention");
  assert.equal((await send("WH-DISPUTE-1", "CUSTOMER.DISPUTE.CREATED", { dispute_id: "PP-D-1" })).json.outcome, "needs_host_attention");
  assert.equal(
    (await send("WH-UNKNOWN-1", "PAYMENT.CAPTURE.COMPLETED", { id: "NOT-OURS", status: "COMPLETED", amount: { currency_code: "USD", value: "5.00" } })).json.outcome,
    "payment_not_found",
  );
  const [reversal] = await row("SELECT * FROM webhook_events WHERE event_id = 'WH-REV-1'");
  assert.equal(reversal.booking_id, booking.id, "the host can find which booking it concerns");
  assert.equal(reversal.payload.event_type, "PAYMENT.CAPTURE.REVERSED");

  // An event that names another booking in custom_id confirms nothing.
  const pending = await hold();
  const pendingOrder = (await order(pending)).json.orderId;
  paypal.captureBehindTheScenes(pendingOrder);
  const forged = JSON.parse(paypal.captureEvent(pendingOrder));
  forged.resource.custom_id = "999999";
  assert.equal((await webhook(JSON.stringify(forged))).json.outcome, "booking_mismatch");
  assert.equal((await bookingRow(pending.id)).booking_status, "pending");
});

test("a webhook event is stored as what the site read from it, never with the buyer PayPal names in it (#172)", async () => {
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  assert.equal((await capture(booking, orderId)).json.outcome, "confirmed");
  const captured = paypal.orders.get(orderId).capture;
  // Who the buyer is, as PayPal's messages may say it.
  const buyer = { name: { given_name: "Jane", surname: "Buyer" }, email_address: "jane.buyer@example.com" };
  const address = { address_line_1: "1 Example Street", admin_area_2: "Springfield", postal_code: "12345" };
  const stored = async (eventId) => (await row("SELECT payload FROM webhook_events WHERE event_id = $1", [eventId]))[0].payload;
  const noBuyer = (payload) => {
    const text = JSON.stringify(payload);
    for (const part of ["Jane", "Buyer", "example.com", "Example Street", "Springfield", "12345"]) assert.ok(!text.includes(part), `${part} in ${text}`);
  };

  const captureEvent = JSON.parse(paypal.captureEvent(orderId, { eventId: "WH-172-CAPTURE" }));
  captureEvent.resource.payer = buyer;
  captureEvent.resource.shipping = { address };
  assert.equal((await webhook(JSON.stringify(captureEvent))).json.outcome, "already_recorded");
  const capturePayload = await stored("WH-172-CAPTURE");
  noBuyer(capturePayload);
  assert.deepEqual(capturePayload, {
    id: "WH-172-CAPTURE",
    event_type: "PAYMENT.CAPTURE.COMPLETED",
    kind: "capture",
    capture: {
      id: captured.id,
      status: "COMPLETED",
      amountMinor: captured.amountMinor,
      currency: "USD",
      orderId,
      invoiceId: captureEvent.resource.invoice_id,
      customId: String(booking.id),
      feeMinor: captured.feeMinor ?? null,
    },
  });

  const refundEvent = {
    id: "WH-172-REFUND",
    event_type: "PAYMENT.CAPTURE.REFUNDED",
    resource: {
      id: "REFUND-172",
      status: "COMPLETED",
      amount: { currency_code: "USD", value: "10.00" },
      note_to_payer: "Sorry, Jane Buyer",
      payer: buyer,
      links: [{ rel: "up", href: "https://api.sandbox.paypal.com/v2/payments/captures/NOT-OURS-172" }],
    },
  };
  assert.equal((await webhook(JSON.stringify(refundEvent))).json.outcome, "refund_not_ours");
  const refundPayload = await stored("WH-172-REFUND");
  noBuyer(refundPayload);
  assert.deepEqual(refundPayload, {
    id: "WH-172-REFUND",
    event_type: "PAYMENT.CAPTURE.REFUNDED",
    kind: "refund",
    refund: { id: "REFUND-172", status: "COMPLETED", amountMinor: 1000, currency: "USD", captureId: "NOT-OURS-172", feeReturnedMinor: null },
  });

  // A dispute names the buyer, and what they wrote; the host finds it in PayPal by its id.
  const disputeEvent = {
    id: "WH-172-DISPUTE",
    event_type: "CUSTOMER.DISPUTE.CREATED",
    summary: "A new dispute opened by Jane Buyer",
    resource: {
      dispute_id: "PP-D-172",
      status: "OPEN",
      reason: "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
      dispute_amount: { currency_code: "USD", value: "274.00" },
      disputed_transactions: [{ seller_transaction_id: captured.id, buyer: { name: "Jane Buyer", email: "jane.buyer@example.com" } }],
      messages: [{ posted_by: "BUYER", content: "I live at 1 Example Street, Springfield 12345" }],
    },
  };
  assert.equal((await webhook(JSON.stringify(disputeEvent))).json.outcome, "needs_host_attention");
  const disputePayload = await stored("WH-172-DISPUTE");
  noBuyer(disputePayload);
  assert.deepEqual(disputePayload, { id: "WH-172-DISPUTE", event_type: "CUSTOMER.DISPUTE.CREATED", kind: "alert", dispute: { id: "PP-D-172" } });

  // An event the site does not handle keeps nothing of its resource.
  const approved = { id: "WH-172-OTHER", event_type: "CHECKOUT.ORDER.APPROVED", resource: { id: orderId, payer: buyer, purchase_units: [{ shipping: { address } }] } };
  assert.equal((await webhook(JSON.stringify(approved))).json.outcome, "ignored");
  assert.deepEqual(await stored("WH-172-OTHER"), { id: "WH-172-OTHER", event_type: "CHECKOUT.ORDER.APPROVED", kind: "other" });
});

test("only the booking's guest pays; ids and order ids are checked", async () => {
  const booking = await hold();
  const stranger = await env.createUser();
  const orderId = (await order(booking)).json.orderId;

  assert.equal((await order(booking, stranger)).status, 403);
  assert.equal((await order(booking, host)).status, 403, "the host does not pay for a guest");
  assert.equal((await capture(booking, orderId, stranger)).status, 403);
  assert.equal((await env.api(`/api/bookings/${booking.id}`, { token: stranger.token })).status, 403);
  assert.equal((await env.api(`/api/bookings/${booking.id}`, { token: host.token })).status, 200);
  assert.equal((await env.api(`/api/bookings/${booking.id}/paypal-order`, { method: "POST" })).status, 401);
  assert.equal((await env.api(`/api/bookings/${booking.id}/paypal-capture`, { body: { orderId } })).status, 401);

  for (const id of ["abc", "0", "1.5", "-3", "99999999999999999"]) {
    assert.equal((await env.api(`/api/bookings/${id}/paypal-order`, { token: guest.token, body: {} })).status, 400, id);
  }
  assert.equal((await env.api("/api/bookings/999999999/paypal-order", { token: guest.token, body: {} })).status, 404);
  for (const bad of [undefined, "", 42, "ORDER 1", "x".repeat(65), "../1"]) {
    assert.equal((await capture(booking, bad)).status, 400, String(bad));
  }
  // An order of another booking is not this booking's payment.
  const other = await hold(stranger);
  const otherOrder = (await order(other, stranger)).json.orderId;
  assert.equal((await capture(booking, otherOrder)).status, 404);
  assert.equal(callsOf("captureOrder").length, 0);
});

test("a hold about to end gets no order; asking for the stay again extends it once (P1-8)", async () => {
  // As if `minutes` passed: every hold time of the guest moves back.
  const elapse = (minutes) =>
    env.pool.query("UPDATE bookings SET hold_expires_at = hold_expires_at - make_interval(mins => $2) WHERE guest_id = $1", [guest.id, minutes]);
  const booking = await hold();
  await elapse(13);
  const late = await order(booking);
  assert.equal(late.status, 409);
  assert.equal(late.json.code, "HOLD_ENDING");
  assert.equal(callsOf("createOrder").length, 0);

  const askAgain = () =>
    env.api("/api/bookings", {
      token: guest.token,
      body: { villaId, checkInDate: booking.check_in_date, checkOutDate: booking.check_out_date, guests: 2 },
    });
  const again = await askAgain();
  assert.equal(again.status, 201, "a new hold, not the old one back");
  assert.notEqual(again.json.booking.id, booking.id);
  assert.equal(again.json.booking.hold_extended, true);
  assert.ok(again.json.booking.hold_seconds_left > 9 * 60 && again.json.booking.hold_seconds_left <= 10 * 60, again.text);
  assert.equal((await bookingRow(booking.id)).booking_status, "cancelled");
  assert.equal((await order(again.json.booking)).status, 201);

  // Only once: coming back late again keeps the end, which is too close to pay.
  await elapse(8);
  const third = await askAgain();
  assert.equal(third.status, 201, third.text);
  assert.ok(third.json.booking.hold_seconds_left <= 2 * 60, third.text);
  assert.equal((await order(third.json.booking)).json.code, "HOLD_ENDING");

  // A confirmed booking is not waiting for payment.
  const paid = await hold();
  await capture(paid, (await order(paid)).json.orderId);
  assert.equal((await order(paid)).json.code, "NOT_PAYABLE");
});

test("with payments off the checkout says so and nothing is created", async () => {
  server.setPaymentAdapter(null);
  assert.deepEqual((await env.api("/api/payments/config")).json, { paypal: null });
  const booking = await hold();
  const res = await order(booking);
  assert.equal(res.status, 503);
  assert.equal(res.json.code, "PAYMENTS_OFF");
  assert.equal((await capture(booking, "ORDER1")).status, 503);
  assert.equal((await paymentsOf(booking.id)).length, 0);

  server.setPaymentAdapter(paypal);
  assert.deepEqual((await env.api("/api/payments/config")).json, { paypal: { provider: "paypal", clientId: "fake-client-id", currency: "USD" } });
});

// ───────────── Review findings (P3-3) ─────────────

test("a PayPal-paid booking: the guest cancels online under the policy, the host sees both refunds (#45 lifted by P3-2)", async () => {
  const booking = await hold();
  await capture(booking, (await order(booking)).json.orderId);

  const preview = (who) => env.api(`/api/bookings/${booking.id}/cancellation-preview`, { token: who.token });
  // What the booking's policy gives a guest cancelling today.
  const owed = Number(booking.total_amount);
  const asked = policyRefund({
    checkInDate: booking.check_in_date,
    today: todayInVillaTz(),
    amountMinor: Math.round(owed * 100),
    firstNightMinor: Math.round(Number(booking.first_night_amount) * 100),
    policy: DEFAULT_CANCELLATION_POLICY,
  });
  assert.equal(asked.firstNightKeptMinor, undefined, "far enough ahead for a full refund");
  assert.deepEqual((await preview(guest)).json, {
    canCancel: true,
    refundRate: asked.refundRate,
    refundAmount: asked.refundMinor / 100,
    currency: "USD",
    reason: asked.reason,
    refundIssued: false,
  });
  // The host may refund everything, or what the policy gives a guest who asked.
  assert.deepEqual((await preview(host)).json, {
    canCancel: true,
    refundRate: 1,
    refundAmount: owed,
    currency: "USD",
    reason: "Cancelled by the host: full refund.",
    refundIssued: false,
    policyRefund: { refundRate: asked.refundRate, refundAmount: asked.refundMinor / 100, reason: asked.reason },
  });

  const byGuest = await env.api(`/api/bookings/${booking.id}/cancel`, { token: guest.token, body: {} });
  assert.equal(byGuest.status, 200, JSON.stringify(byGuest.json));
  assert.equal(byGuest.json.refundIssued, true);
  assert.equal(byGuest.json.refundAmount, asked.refundMinor / 100);
  const current = await bookingRow(booking.id);
  assert.deepEqual([current.booking_status, current.payment_status], ["cancelled", "refunded"]);
  assert.equal((await paymentsOf(booking.id))[0].status, "refunded");
  const [refund] = await refundsOf(booking.id);
  assert.deepEqual([refund.kind, refund.status, Number(refund.amount_minor)], ["cancellation", "succeeded", asked.refundMinor]);
  assert.equal(callsOf("refundCapture").length, 1);
});

test("after a lost answer the server asks PayPal before saying nobody was charged", async () => {
  // The hold ran out before the guest pressed "Check the payment".
  const expired = await hold();
  const expiredOrder = (await order(expired)).json.orderId;
  paypal.nextCapture({ error: { kind: "unknown" }, afterEffect: true });
  assert.equal((await capture(expired, expiredOrder)).status, 502);
  await expireHold(expired.id);
  const retry = await capture(expired, expiredOrder);
  assert.equal(retry.status, 409);
  assert.equal(retry.json.code, "NOT_CONFIRMED", "charged, so refunded, not 'you have not been charged'");
  assert.equal((await refundsOf(expired.id))[0].status, "succeeded");

  // An order that was never captured is still told the truth.
  const unpaid = await hold();
  const unpaidOrder = (await order(unpaid)).json.orderId;
  await expireHold(unpaid.id);
  assert.equal((await capture(unpaid, unpaidOrder)).json.code, "HOLD_EXPIRED");
  assert.equal((await refundsOf(unpaid.id)).length, 0);
});

test("when PayPal cannot be asked about an order, the guest is told to check, never 'you have not been charged' (#114)", async () => {
  // A definite-looking refusal of the lookup itself (here a 401) says nothing
  // about whether money moved.
  const lookupFails = () => paypal.nextGetOrderCapture({ error: { status: 401, issue: "AUTHENTICATION_FAILURE", kind: "rejected" } });
  const checkAgain = (res, what) => {
    assert.equal(res.status, 502, `${what}: ${res.text}`);
    assert.equal(res.json.code, "PAYMENT_PROVIDER_ERROR", what);
    assert.doesNotMatch(res.text, /not been charged|AUTHENTICATION_FAILURE/, what);
  };

  // 1. PayPal says the order was captured already (by another request).
  const taken = await hold();
  const takenOrder = (await order(taken)).json.orderId;
  paypal.captureBehindTheScenes(takenOrder);
  lookupFails();
  checkAgain(await capture(taken, takenOrder), "already captured");
  assert.equal((await bookingRow(taken.id)).booking_status, "pending");
  const [unsure] = await paymentsOf(taken.id);
  assert.equal(unsure.status, "pending", "nothing recorded as refused");
  assert.equal(unsure.metadata?.capture_attempt, undefined);
  const confirmed = await capture(taken, takenOrder);
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.json.outcome, "confirmed");
  const captureIds = callsOf("captureOrder").filter((call) => call.orderId === takenOrder).map((call) => call.requestId);
  assert.equal(captureIds.length, 2);
  assert.equal(captureIds[0], captureIds[1], "the same request id: PayPal captures once");

  // 2. The hold ended (or the booking was cancelled) after a capture that got no answer.
  const ended = await hold();
  const endedOrder = (await order(ended)).json.orderId;
  paypal.nextCapture({ error: { kind: "unknown" }, afterEffect: true });
  assert.equal((await capture(ended, endedOrder)).status, 502);
  await expireHold(ended.id);
  lookupFails();
  checkAgain(await capture(ended, endedOrder), "hold ended");
  assert.equal((await refundsOf(ended.id)).length, 0, "nothing decided yet");
  const refunding = await capture(ended, endedOrder);
  assert.equal(refunding.json.code, "NOT_CONFIRMED", "charged, so refunded");
  assert.equal((await refundsOf(ended.id))[0].status, "succeeded");

  // 3. A capture PayPal is still processing, asked about again.
  const slow = await hold();
  const slowOrder = (await order(slow)).json.orderId;
  paypal.nextCapture({ status: "PENDING" });
  assert.equal((await capture(slow, slowOrder)).status, 202);
  lookupFails();
  checkAgain(await capture(slow, slowOrder), "capture pending");
  assert.equal((await paymentsOf(slow.id))[0].status, "pending");
  paypal.orders.get(slowOrder).capture.status = "COMPLETED";
  assert.equal((await capture(slow, slowOrder)).json.outcome, "confirmed");

  // 4. The access token cannot be fetched (a refused 401) before asking.
  const tokenless = await hold();
  const tokenlessOrder = (await order(tokenless)).json.orderId;
  paypal.nextCapture({ error: { kind: "unknown" }, afterEffect: true });
  assert.equal((await capture(tokenless, tokenlessOrder)).status, 502);
  paypal.nextWarmUp({ error: { status: 401, issue: "invalid_client", kind: "rejected" } });
  checkAgain(await capture(tokenless, tokenlessOrder), "no access token");
  assert.equal((await capture(tokenless, tokenlessOrder)).json.outcome, "confirmed");

  // An order PayPal answers with no capture is still told the truth.
  const unpaid = await hold();
  const unpaidOrder = (await order(unpaid)).json.orderId;
  await expireHold(unpaid.id);
  assert.equal((await capture(unpaid, unpaidOrder)).json.code, "HOLD_EXPIRED");
});

test("after a capture with no answer, a hold that ended is not told 'not charged' while PayPal may still finish it (#140)", async () => {
  const unanswered = async () => {
    const booking = await hold();
    const orderId = (await order(booking)).json.orderId;
    // No answer, and PayPal has not captured it (yet).
    paypal.nextCapture({ error: { kind: "unknown" } });
    const res = await capture(booking, orderId);
    assert.equal(res.status, 502, res.text);
    assert.equal(res.json.code, "PAYMENT_PROVIDER_ERROR");
    return { booking, orderId };
  };
  const stillChecking = (res, what, { holdLive = false } = {}) => {
    assert.equal(res.status, 202, `${what}: ${res.text}`);
    assert.equal(res.json.code, "CAPTURE_UNCONFIRMED", what);
    assert.equal(res.json.outcome, "capture_unconfirmed", what);
    assert.doesNotMatch(res.json.message, /not been charged/, what);
    // A live hold is confirmed if the payment lands; one that ended is refunded.
    assert.match(res.json.message, holdLive ? /your booking is confirmed/ : /can no longer confirm/, what);
  };

  // The hold ends; PayPal shows no capture yet: still being checked.
  const { booking, orderId } = await unanswered();
  const [payment] = await paymentsOf(booking.id);
  assert.ok(payment.metadata.capture_unanswered_at, "the unanswered capture is kept");
  assert.equal(payment.status, "pending");
  await expireHold(booking.id);
  stillChecking(await capture(booking, orderId), "hold ended");
  assert.equal(callsOf("captureOrder").filter((call) => call.orderId === orderId).length, 1, "not captured again");
  // PayPal finishes it: the next check refunds it in full (the hold ended).
  paypal.captureBehindTheScenes(orderId);
  const refunding = await capture(booking, orderId);
  assert.equal(refunding.json.code, "NOT_CONFIRMED", refunding.text);
  assert.equal((await refundsOf(booking.id))[0].status, "succeeded");

  // Nights another channel took meanwhile, while the hold is live: the same.
  const taken = await unanswered();
  await env.pool.query(
    `INSERT INTO availability_blocks (villa_id, start_date, end_date, source, external_uid) VALUES ($1, $2, $3, 'ical:1', $4)`,
    [villaId, taken.booking.check_in_date, taken.booking.check_out_date, `uid-${taken.orderId}`],
  );
  stillChecking(await capture(taken.booking, taken.orderId), "dates taken", { holdLive: true });
  await env.pool.query("DELETE FROM availability_blocks WHERE external_uid = $1", [`uid-${taken.orderId}`]);
  // Its hold ends, so the guest can hold another stay (#152).
  await expireHold(taken.booking.id);

  // Another payment confirmed the booking meanwhile, with an order made
  // before the call (another tab; none is made after it, #162): it is paid,
  // and this one is refunded if it lands.
  const twiceBooking = await hold();
  const twiceOrder = (await order(twiceBooking)).json.orderId;
  const other = (await order(twiceBooking)).json.orderId;
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(twiceBooking, twiceOrder)).status, 502);
  // Not captured while PayPal may still be taking the first (#162), but once
  // PayPal has had its time to answer.
  assert.equal((await capture(twiceBooking, other)).json.code, "PAYMENT_BEING_CHECKED");
  await pastAnswerWait(twiceBooking.id);
  assert.equal((await capture(twiceBooking, other)).json.outcome, "confirmed");
  const paid = await capture(twiceBooking, twiceOrder);
  assert.equal(paid.json.code, "ALREADY_PAID", paid.text);
  assert.doesNotMatch(paid.json.error, /not taken|not been charged/);

  // A definite no from PayPal answers the capture that got none.
  const refused = await unanswered();
  paypal.nextCapture({ error: { status: 422, issue: "ORDER_NOT_APPROVED", kind: "rejected" } });
  assert.equal((await capture(refused.booking, refused.orderId)).json.code, "ORDER_NOT_APPROVED");
  assert.equal((await paymentsOf(refused.booking.id))[0].metadata.capture_unanswered_at, undefined);
  await expireHold(refused.booking.id);
  assert.equal((await capture(refused.booking, refused.orderId)).json.code, "HOLD_EXPIRED");

  // A payment PayPal refused (failed), whose order is captured again with a
  // new request id and gets no answer: the same.
  const retried = await hold();
  const retriedOrder = (await order(retried)).json.orderId;
  paypal.nextCapture({ error: { status: 422, issue: "MAX_NUMBER_OF_PAYMENT_ATTEMPTS_EXCEEDED", kind: "rejected" } });
  assert.equal((await capture(retried, retriedOrder)).status, 422);
  assert.equal((await paymentsOf(retried.id))[0].status, "failed");
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(retried, retriedOrder)).status, 502);
  await expireHold(retried.id);
  stillChecking(await capture(retried, retriedOrder), "retried after a refusal");

  // PayPal says the order was captured, then shows no capture: no answer.
  const claimed = await hold();
  const claimedOrder = (await order(claimed)).json.orderId;
  paypal.nextCapture({ error: { status: 422, issue: "ORDER_ALREADY_CAPTURED", kind: "rejected" } });
  const claim = await capture(claimed, claimedOrder);
  assert.equal(claim.status, 502, claim.text);
  assert.equal(claim.json.code, "PAYMENT_PROVIDER_ERROR");
  assert.ok((await paymentsOf(claimed.id))[0].metadata.capture_unanswered_at);
  await expireHold(claimed.id);
  stillChecking(await capture(claimed, claimedOrder), "captured, yet no capture shown");

  // Long after the unanswered capture, an order still without one was not
  // captured: the guest is told so.
  const late = await unanswered();
  await env.pool.query(
    `UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_at', NOW() - INTERVAL '16 minutes') WHERE booking_id = $1`,
    [late.booking.id],
  );
  await expireHold(late.booking.id);
  assert.equal((await capture(late.booking, late.orderId)).json.code, "HOLD_EXPIRED");
});

test("while PayPal processes a capture, no second payment starts, and asking again settles it", async () => {
  const booking = await hold();
  const first = (await order(booking)).json.orderId;
  const second = (await order(booking)).json.orderId;
  paypal.nextCapture({ status: "PENDING" });
  assert.equal((await capture(booking, first)).status, 202);

  const another = await order(booking);
  assert.equal(another.status, 409);
  assert.equal(another.json.code, "PAYMENT_IN_PROGRESS");
  assert.equal((await capture(booking, second)).json.code, "PAYMENT_IN_PROGRESS");
  assert.equal(callsOf("captureOrder").length, 1);

  // Asking for the same stay keeps this hold even when it is about to end.
  await env.pool.query("UPDATE bookings SET hold_expires_at = NOW() + INTERVAL '1 minute' WHERE id = $1", [booking.id]);
  const again = await env.api("/api/bookings", {
    token: guest.token,
    body: { villaId, checkInDate: booking.check_in_date, checkOutDate: booking.check_out_date, guests: 2 },
  });
  assert.equal(again.status, 200);
  assert.equal(again.json.booking.id, booking.id);

  // No webhook (a local server gets none): the next capture call asks PayPal.
  assert.equal((await capture(booking, first)).status, 202, "still pending at PayPal");
  paypal.orders.get(first).capture.status = "COMPLETED";
  const settled = await capture(booking, first);
  assert.equal(settled.status, 200);
  assert.equal(settled.json.outcome, "confirmed");
});

test("a refund that never reached PayPal is sent again, once", async () => {
  const { retryUnsentRefunds } = await import("../lib/payments/checkout.js");
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  paypal.nextCapture({ amountMinor: 100 });
  paypal.nextRefund({ error: { kind: "unknown" } });
  await capture(booking, orderId);
  assert.equal((await refundsOf(booking.id))[0].status, "pending");

  // A refund webhook for that capture that comes before the server recorded
  // PayPal's id is sent back to be delivered again, not filed as "not ours".
  const early = await webhook(
    JSON.stringify({
      id: "WH-EARLY-REFUND",
      event_type: "PAYMENT.CAPTURE.REFUNDED",
      resource: {
        id: "SOME-REFUND",
        status: "COMPLETED",
        amount: { currency_code: "USD", value: "1.00" },
        links: [{ rel: "up", href: `https://api-m.sandbox.paypal.com/v2/payments/captures/${paypal.orders.get(orderId).capture.id}` }],
      },
    }),
  );
  assert.equal(early.status, 500);
  assert.equal((await row("SELECT * FROM webhook_events WHERE event_id = 'WH-EARLY-REFUND'")).length, 0);

  // Calling the capture again sends it.
  assert.equal((await capture(booking, orderId)).json.code, "NOT_CONFIRMED");
  assert.equal((await refundsOf(booking.id))[0].status, "succeeded");

  // And at server start, for one left behind.
  const later = await hold();
  const laterOrder = (await order(later)).json.orderId;
  paypal.nextCapture({ amountMinor: 100 });
  paypal.nextRefund({ error: { kind: "unknown" } });
  await capture(later, laterOrder);
  await retryUnsentRefunds(paypal);
  await retryUnsentRefunds(paypal);
  assert.equal((await refundsOf(later.id))[0].status, "succeeded");
  const laterRefund = (await refundsOf(later.id))[0];
  assert.equal(callsOf("refundCapture").filter((call) => call.requestId === `refund-${laterRefund.id}`).length, 2, "the failed try and one resend");
});

test("a slow PayPal capture: others wait at most a few seconds, a cancel meanwhile is refused", async () => {
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  // The next request goes once the capture is at PayPal, holding the server's
  // locks (#93: not after a fixed wait, which a busy machine can outrun).
  let reachedPayPal;
  const atPayPal = new Promise((resolve) => {
    reachedPayPal = resolve;
  });
  paypal.nextCapture({ delayMs: 9500, onStart: () => reachedPayPal() });
  const paying = capture(booking, orderId);
  await atPayPal;

  // Another guest asking for the same nights waits for the villa lock, then
  // is told to try again instead of hanging with a connection.
  const other = await env.createUser();
  const started = Date.now();
  const waiting = await env.api("/api/bookings", {
    token: other.token,
    body: { villaId, checkInDate: booking.check_in_date, checkOutDate: booking.check_out_date, guests: 2 },
  });
  assert.equal(waiting.status, 503);
  assert.ok(Date.now() - started < 9000, "gave up before the capture finished");
  // Requests that take no lock are not held up.
  assert.equal((await env.api("/api/bookings/me", { token: guest.token })).status, 200);

  const cancel = env.api(`/api/bookings/${booking.id}/cancel`, { token: guest.token, body: {} });
  assert.equal((await paying).json.outcome, "confirmed");
  assert.equal((await cancel).status, 409, "the cancel waited for the capture and found it confirmed");
  assert.equal((await bookingRow(booking.id)).booking_status, "confirmed");
});

test("asking about a capture PayPal is still processing holds no lock while PayPal answers (#145)", async () => {
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  paypal.nextCapture({ status: "PENDING" });
  assert.equal((await capture(booking, orderId)).status, 202);

  // The payment page asks again; PayPal is slow to answer.
  let reachedPayPal;
  const atPayPal = new Promise((resolve) => {
    reachedPayPal = resolve;
  });
  paypal.nextGetOrderCapture({ delayMs: 4000, onStart: () => reachedPayPal() });
  let asked = false;
  const asking = capture(booking, orderId).then((res) => {
    asked = true;
    return res;
  });
  await atPayPal;

  // Another guest holds other nights of the villa meanwhile, without waiting
  // for PayPal's answer.
  const started = Date.now();
  const other = await hold(await env.createUser());
  assert.ok(other.id);
  assert.equal(asked, false, "held before PayPal answered");
  assert.ok(Date.now() - started < 3000, `waited ${Date.now() - started} ms`);

  // PayPal finishes before it answers: the answer it gave before the locks
  // confirms the booking, without asking PayPal again under them.
  paypal.orders.get(orderId).capture.status = "COMPLETED";
  const res = await asking;
  assert.equal(res.json.outcome, "confirmed", res.text);
  assert.equal(callsOf("getOrderCapture").length, 1);
  assert.equal(callsOf("captureOrder").length, 1);
  const booking2 = await bookingRow(booking.id);
  assert.deepEqual([booking2.booking_status, booking2.payment_status], ["confirmed", "paid"]);
  assert.equal((await paymentsOf(booking.id))[0].status, "succeeded");
});

test("asking again about a capture call with no answer, once the hold has ended, holds no lock while PayPal answers (#145)", async () => {
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(booking, orderId)).status, 502);
  await expireHold(booking.id);
  const other = await env.createUser();

  let reachedPayPal;
  const atPayPal = new Promise((resolve) => {
    reachedPayPal = resolve;
  });
  paypal.nextGetOrderCapture({ delayMs: 4000, onStart: () => reachedPayPal() });
  let asked = false;
  const asking = capture(booking, orderId).then((res) => {
    asked = true;
    return res;
  });
  await atPayPal;
  const started = Date.now();
  assert.ok((await hold(other)).id);
  assert.equal(asked, false, "held before PayPal answered");
  assert.ok(Date.now() - started < 3000, `waited ${Date.now() - started} ms`);

  // PayPal shows no capture yet, a minute after the call: still being checked.
  const res = await asking;
  assert.equal(res.status, 202, res.text);
  assert.equal(res.json.code, "CAPTURE_UNCONFIRMED");
  assert.equal(callsOf("getOrderCapture").length, 1, "asked once, before the locks");
  assert.equal(callsOf("captureOrder").length, 1);
});

test("\"not charged\" after a hold ended rests on PayPal's answer under the locks, not the one from before them (#145)", async () => {
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(booking, orderId)).status, 502);
  await expireHold(booking.id);
  // Past the wait for the unanswered call (#140).
  await env.pool.query(
    "UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_at', NOW() - INTERVAL '16 minutes') WHERE booking_id = $1",
    [booking.id],
  );
  // PayPal shows no capture before the locks; the order is captured just
  // after (another call of it finishing), as the answer under them shows.
  paypal.nextGetOrderCapture({});
  paypal.nextGetOrderCapture({ onStart: () => paypal.captureBehindTheScenes(orderId) });
  const res = await capture(booking, orderId);
  assert.equal(res.json.code, "NOT_CONFIRMED", res.text);
  assert.equal(callsOf("getOrderCapture").length, 2);
  const refunds = await refundsOf(booking.id);
  assert.deepEqual(
    refunds.map((refund) => [refund.kind, Number(refund.amount_minor)]),
    [["unconfirmed_payment", 27400]],
  );

  // Never captured: not charged, after asking PayPal under the locks too.
  const another = await hold();
  const anotherOrder = (await order(another)).json.orderId;
  await expireHold(another.id);
  const before = callsOf("getOrderCapture").length;
  const notCharged = await capture(another, anotherOrder);
  assert.equal(notCharged.json.code, "HOLD_EXPIRED", notCharged.text);
  assert.equal(callsOf("getOrderCapture").length - before, 2);
});

test("asking for the stay again near the hold's end replaces a hold whose capture call just got no answer (#148)", async () => {
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(booking, orderId)).status, 502);
  // Less time left than a new order needs. The guest gets a fresh hold they
  // can pay for; keeping the old one would leave them waiting on a call that
  // may never be answered. Money the old call took is refunded in full
  // (PLAN #148(3)).
  await env.pool.query("UPDATE bookings SET hold_expires_at = NOW() + INTERVAL '1 minute' WHERE id = $1", [booking.id]);
  const again = await env.api("/api/bookings", {
    token: guest.token,
    body: { villaId, checkInDate: booking.check_in_date, checkOutDate: booking.check_out_date, guests: 2 },
  });
  assert.equal(again.status, 201, again.text);
  assert.notEqual(again.json.booking.id, booking.id, "a fresh hold");
  assert.equal(again.json.booking.booking_status, "pending");
  assert.equal((await bookingRow(booking.id)).booking_status, "cancelled");
  assert.equal((await order(again.json.booking)).status, 201);
});

test("a guest whose payment PayPal may still be taking holds no other stay until it is settled (#152)", async () => {
  const attempt = (checkIn, checkOut) =>
    env.api("/api/bookings", { token: guest.token, body: { villaId, checkInDate: daysFromNow(checkIn), checkOutDate: daysFromNow(checkOut), guests: 2 } });
  const refused = async (checkIn, checkOut) => {
    const res = await attempt(checkIn, checkOut);
    assert.equal(res.status, 409, res.text);
    assert.equal(res.json.code, "OTHER_PAYMENT_IN_PROGRESS");
    assert.ok(res.json.retryAfterSeconds > 0 && res.json.retryAfterSeconds <= 15 * 60, res.text);
    assert.match(res.json.error, /My bookings/);
  };

  // A capture PayPal is processing: the hold stays, and neither another stay
  // nor nights overlapping it can be held meanwhile.
  const processingStart = nextDay;
  const processing = await hold();
  const processingOrder = (await order(processing)).json.orderId;
  paypal.nextCapture({ status: "PENDING" });
  assert.equal((await capture(processing, processingOrder)).status, 202);
  await refused(nextDay, nextDay + 2);
  await refused(processingStart + 1, processingStart + 3);
  // The same stay for more guests is another stay: refused too.
  const more = await env.api("/api/bookings", {
    token: guest.token,
    body: { villaId, checkInDate: processing.check_in_date, checkOutDate: processing.check_out_date, guests: 3 },
  });
  assert.equal(more.json.code, "OTHER_PAYMENT_IN_PROGRESS", more.text);
  // The guest is told to wait until that hold ends.
  await env.pool.query("UPDATE bookings SET hold_expires_at = NOW() + INTERVAL '2 minutes' WHERE id = $1", [processing.id]);
  const wait = await attempt(nextDay, nextDay + 2);
  assert.ok(wait.json.retryAfterSeconds > 100 && wait.json.retryAfterSeconds <= 120, wait.text);
  assert.match(wait.json.error, /try again in 2 minutes/);
  assert.equal((await bookingRow(processing.id)).booking_status, "pending");
  const held = await row("SELECT COUNT(*)::int AS n FROM bookings WHERE guest_id = $1", [guest.id]);
  assert.equal(held[0].n, 1, "nothing else was held");

  // PayPal finishes: the stay is confirmed, and the guest can hold again.
  paypal.orders.get(processingOrder).capture.status = "COMPLETED";
  assert.equal((await webhook(paypal.captureEvent(processingOrder))).json.outcome, "confirmed");
  const unpaid = await hold();

  // A hold nobody paid for is still let go when the guest holds another stay.
  const late = await hold();
  assert.equal((await bookingRow(unpaid.id)).booking_status, "cancelled");

  // A capture call that just got no answer: PayPal may still finish it, and
  // when it does, the hold it pays for is still there to confirm.
  const lateOrder = (await order(late)).json.orderId;
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(late, lateOrder)).status, 502);
  await refused(nextDay, nextDay + 2);
  paypal.captureBehindTheScenes(lateOrder);
  assert.equal((await webhook(paypal.captureEvent(lateOrder))).json.outcome, "confirmed");
  assert.equal((await refundsOf(late.id)).length, 0);

  // The same for a payment PayPal refused once and that was captured again
  // with no answer. Once PayPal has had its time to answer, the guest can hold
  // another stay and the unanswered hold is let go like any other.
  const unanswered = await hold();
  const unansweredOrder = (await order(unanswered)).json.orderId;
  paypal.nextCapture({ error: { status: 422, issue: "MAX_NUMBER_OF_PAYMENT_ATTEMPTS_EXCEEDED", kind: "rejected" } });
  assert.equal((await capture(unanswered, unansweredOrder)).status, 422);
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(unanswered, unansweredOrder)).status, 502);
  assert.equal((await paymentsOf(unanswered.id))[0].status, "pending", "waiting on PayPal again (#159)");
  await refused(nextDay, nextDay + 2);
  await env.pool.query(
    `UPDATE payments
        SET metadata = metadata || jsonb_build_object('capture_unanswered_at', NOW() - make_interval(mins => $2 + 1))
      WHERE booking_id = $1`,
    [unanswered.id, CAPTURE_ANSWER_WAIT_MINUTES],
  );
  const afterWait = await hold();
  assert.equal((await bookingRow(unanswered.id)).booking_status, "cancelled");

  // A capture PayPal is processing whose hold has ended no longer holds the
  // guest back.
  const ended = await hold();
  assert.equal((await bookingRow(afterWait.id)).booking_status, "cancelled");
  const endedOrder = (await order(ended)).json.orderId;
  paypal.nextCapture({ status: "PENDING" });
  assert.equal((await capture(ended, endedOrder)).status, 202);
  await refused(nextDay, nextDay + 2);
  await expireHold(ended.id);
  assert.equal((await bookingRow((await hold()).id)).booking_status, "pending");
});

test("nights of a hold whose capture call got no answer: the refusal says when they can be held again, and once it ended that PayPal had not answered (#160)", async () => {
  const attempt = (checkIn, checkOut) =>
    env.api("/api/bookings", { token: guest.token, body: { villaId, checkInDate: daysFromNow(checkIn), checkOutDate: daysFromNow(checkOut), guests: 2 } });
  const first = nextDay;
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(booking, orderId)).status, 502);
  await env.pool.query("UPDATE bookings SET hold_expires_at = NOW() + INTERVAL '10 minutes' WHERE id = $1", [booking.id]);

  // Nights of that hold are refused to the guest for a while after it ends
  // too (P1-8): the wait counts that.
  const overlapping = await attempt(first + 1, first + 3);
  assert.equal(overlapping.status, 409, overlapping.text);
  assert.equal(overlapping.json.code, "OTHER_PAYMENT_IN_PROGRESS");
  assert.ok(overlapping.json.retryAfterSeconds > 39 * 60 && overlapping.json.retryAfterSeconds <= 40 * 60, overlapping.text);
  assert.match(overlapping.json.error, /My bookings/);
  assert.match(overlapping.json.error, /hold these nights again in 40 minutes/);
  // Other nights: once the hold ends, as before (#152).
  const other = await attempt(nextDay, nextDay + 2);
  assert.equal(other.json.code, "OTHER_PAYMENT_IN_PROGRESS");
  assert.ok(other.json.retryAfterSeconds > 9 * 60 && other.json.retryAfterSeconds <= 10 * 60, other.text);
  assert.match(other.json.error, /try again in 10 minutes/);

  // The hold ends with no answer: the nights are refused for that while,
  // saying why, and that money PayPal took is refunded.
  await expireHold(booking.id);
  const ended = await attempt(first + 1, first + 3);
  assert.equal(ended.status, 409, ended.text);
  assert.equal(ended.json.code, "HOLD_ENDED");
  assert.ok(ended.json.retryAfterSeconds > 29 * 60 && ended.json.retryAfterSeconds <= 30 * 60, ended.text);
  assert.match(ended.json.error, /before PayPal answered about your payment/);
  assert.match(ended.json.error, /refunded in full/);
  assert.match(ended.json.error, /My bookings/);
  assert.match(ended.json.error, /hold them again in 30 minutes/);

  // PayPal declined it after all: a hold that ended, nothing more.
  await env.pool.query("UPDATE payments SET status = 'failed' WHERE booking_id = $1", [booking.id]);
  const declined = await attempt(first + 1, first + 3);
  assert.equal(declined.json.code, "HOLD_ENDED");
  assert.doesNotMatch(declined.json.error, /PayPal/);
});

test("the wait told for nights of a hold PayPal has not answered counts the guest's other recent holds on them (#160 review)", async () => {
  const attempt = (checkIn, checkOut) =>
    env.api("/api/bookings", { token: guest.token, body: { villaId, checkInDate: daysFromNow(checkIn), checkOutDate: daysFromNow(checkOut), guests: 2 } });
  const first = nextDay;
  nextDay += 5;
  const earlier = (await attempt(first, first + 2)).json.booking;
  const paying = (await attempt(first + 2, first + 4)).json.booking;
  assert.equal((await bookingRow(earlier.id)).booking_status, "cancelled", "let go for the second");
  const orderId = (await order(paying)).json.orderId;
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(paying, orderId)).status, 502);
  await env.pool.query("UPDATE bookings SET hold_expires_at = NOW() + INTERVAL '5 minutes' WHERE id = $1", [paying.id]);
  await env.pool.query("UPDATE bookings SET hold_expires_at = NOW() + INTERVAL '20 minutes' WHERE id = $1", [earlier.id]);

  // Both stays' nights: refused until the wait after the later end (20 + 30).
  const both = await attempt(first, first + 4);
  assert.equal(both.json.code, "OTHER_PAYMENT_IN_PROGRESS", both.text);
  assert.ok(both.json.retryAfterSeconds > 49 * 60 && both.json.retryAfterSeconds <= 50 * 60, both.text);
  assert.match(both.json.error, /hold these nights again in 50 minutes/);
});

test("a capture PayPal answers DECLINED answers an earlier call with none, and is paid again under a new request id (#161)", async () => {
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  // A call with no answer, then one PayPal answers with a declined capture.
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(booking, orderId)).status, 502);
  paypal.nextCapture({ status: "DECLINED" });
  const declined = await capture(booking, orderId);
  assert.equal(declined.json.code, "PAYMENT_DECLINED", declined.text);
  const [payment] = await paymentsOf(booking.id);
  assert.equal(payment.status, "failed");
  assert.equal(payment.metadata.capture_unanswered_at, undefined, "the declined answer answers the earlier call");

  const [declinedCapture] = payment.metadata.declined_capture_ids;
  assert.ok(declinedCapture);

  // Paying again with the order asks PayPal under a new request id, so PayPal
  // does not hand back the declined answer it keeps for the old one. That
  // call gets no answer either.
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(booking, orderId)).status, 502);
  const waiting = (await paymentsOf(booking.id))[0];
  assert.equal(waiting.status, "pending");
  assert.ok(waiting.metadata.capture_unanswered_at);

  // The declined capture's webhook, late or sent again, says nothing of that
  // call: the call stays one PayPal has not answered, under its request id.
  const late = await webhook(paypal.captureEvent(orderId, { type: "PAYMENT.CAPTURE.DENIED", captureId: declinedCapture }));
  assert.equal(late.status, 200);
  const after = (await paymentsOf(booking.id))[0];
  assert.equal(after.status, "pending");
  assert.equal(after.metadata.capture_unanswered_at, waiting.metadata.capture_unanswered_at);
  assert.equal(after.metadata.capture_attempt, waiting.metadata.capture_attempt);

  // Checking asks again under that call's request id, and finds the payment.
  const paid = await capture(booking, orderId);
  assert.equal(paid.json.outcome, "confirmed", paid.text);
  const [, declinedCall, unansweredCall, paidCall] = callsOf("captureOrder").filter((call) => call.orderId === orderId);
  assert.notEqual(unansweredCall.requestId, declinedCall.requestId);
  assert.equal(paidCall.requestId, unansweredCall.requestId);
});

test("an order PayPal shows only a declined capture of, recorded already, is let go as not captured (#161)", async () => {
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  paypal.nextCapture({ status: "DECLINED" });
  assert.equal((await capture(booking, orderId)).json.code, "PAYMENT_DECLINED");
  // Another tab checks the order, and the call gets no answer.
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(booking, orderId)).status, 502);

  // PayPal shows only the declined capture: the recheck job counts it as no
  // capture of that call.
  const { recheckUnansweredCapture } = await import("../lib/payments/checkout.js");
  assert.equal((await recheckUnansweredCapture(paypal, booking.id, orderId)).outcome, "not_captured");
  assert.equal((await paymentsOf(booking.id))[0].status, "pending");

  // PayPal refuses the call: with only the declined capture to show, a definite no.
  paypal.nextCapture({ error: { issue: "UNPROCESSABLE_ENTITY", status: 422, kind: "rejected" } });
  const refused = await capture(booking, orderId);
  assert.equal(refused.json.code, "PAYMENT_NOT_COMPLETED", refused.text);
  let [payment] = await paymentsOf(booking.id);
  assert.equal(payment.status, "failed");
  assert.equal(payment.metadata.capture_unanswered_at, undefined);

  // PayPal says the order was captured already, and shows only the declined
  // capture: the order cannot be paid, a definite no.
  paypal.nextCapture({ error: { issue: "ORDER_ALREADY_CAPTURED", status: 422 } });
  const already = await capture(booking, orderId);
  assert.equal(already.json.code, "PAYMENT_DECLINED", already.text);
  [payment] = await paymentsOf(booking.id);
  assert.equal(payment.status, "failed");
  assert.equal(payment.metadata.capture_unanswered_at, undefined);
  // Nothing holds the guest back from paying with a new order (#162).
  assert.equal((await order(booking)).status, 201);
});

test("no other PayPal order of a booking starts or is captured while a capture call of it may still be finishing (#162)", async () => {
  // Two tabs on one booking, each with an order. A capture call of the first
  // gets no answer; the other tab knows nothing of it.
  const booking = await hold();
  const firstOrder = (await order(booking)).json.orderId;
  const secondOrder = (await order(booking)).json.orderId;
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(booking, firstOrder)).status, 502);

  // Paying again starts no order: the page is sent to check the first.
  const ordersBefore = callsOf("createOrder").length;
  const again = await order(booking);
  assert.equal(again.status, 409, again.text);
  assert.equal(again.json.code, "PAYMENT_BEING_CHECKED");
  assert.equal(again.json.orderId, firstOrder);
  assert.match(again.json.error, /answer/);
  assert.equal(callsOf("createOrder").length, ordersBefore, "PayPal was not asked for another order");
  assert.equal((await paymentsOf(booking.id)).length, 2, "no third payment row");

  // The order the other tab made before the call is not captured either.
  const capturesBefore = callsOf("captureOrder").length;
  const early = await capture(booking, secondOrder);
  assert.equal(early.status, 409, early.text);
  assert.equal(early.json.code, "PAYMENT_BEING_CHECKED");
  assert.equal(early.json.orderId, firstOrder);
  assert.equal(callsOf("captureOrder").length, capturesBefore, "PayPal was not asked to capture it");
  assert.equal((await bookingRow(booking.id)).booking_status, "pending");

  // Checking the first order asks PayPal about it again, and finds the payment.
  const checked = await capture(booking, firstOrder);
  assert.equal(checked.json.outcome, "confirmed", checked.text);
  assert.deepEqual((await paymentsOf(booking.id)).map((p) => p.status), ["succeeded", "pending"]);

  // Once PayPal has had its time to answer, the guest may pay.
  const waited = await hold();
  const waitedOrder = (await order(waited)).json.orderId;
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(waited, waitedOrder)).status, 502);
  assert.equal((await order(waited)).json.code, "PAYMENT_BEING_CHECKED");
  await pastAnswerWait(waited.id);
  assert.equal((await order(waited)).status, 201);

  // A definite no answers the call: the guest may pay again at once.
  const refused = await hold();
  const refusedOrder = (await order(refused)).json.orderId;
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(refused, refusedOrder)).status, 502);
  paypal.nextCapture({ error: { issue: "PAYMENT_DENIED", status: 422, kind: "declined" } });
  assert.equal((await capture(refused, refusedOrder)).json.code, "PAYMENT_DECLINED");
  assert.equal((await order(refused)).status, 201);

  // A payment PayPal refused once, captured again with no answer, waits on
  // PayPal again (#159): no other order meanwhile.
  const retried = await hold();
  const retriedOrder = (await order(retried)).json.orderId;
  paypal.nextCapture({ error: { status: 422, issue: "MAX_NUMBER_OF_PAYMENT_ATTEMPTS_EXCEEDED", kind: "rejected" } });
  assert.equal((await capture(retried, retriedOrder)).status, 422);
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(retried, retriedOrder)).status, 502);
  const blocked = await order(retried);
  assert.equal(blocked.json.code, "PAYMENT_BEING_CHECKED", blocked.text);
  assert.equal(blocked.json.orderId, retriedOrder);
});

test("after the hold ends, another tab's order is not told 'not charged' while a capture call of the booking may still be finishing (#165)", async () => {
  // Two tabs, each with an order; a capture call of the first gets no answer,
  // then the hold ends.
  const booking = await hold();
  const firstOrder = (await order(booking)).json.orderId;
  const secondOrder = (await order(booking)).json.orderId;
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(booking, firstOrder)).status, 502);
  await expireHold(booking.id);

  // The other tab's order: the page is sent to check the first, as when paying again.
  const other = await capture(booking, secondOrder);
  assert.equal(other.status, 409, other.text);
  assert.equal(other.json.code, "PAYMENT_BEING_CHECKED");
  assert.equal(other.json.orderId, firstOrder);
  assert.doesNotMatch(other.json.error, /not been charged/);
  // Checking the first: it may still land, and is refunded in full if it does.
  const checked = await capture(booking, firstOrder);
  assert.equal(checked.json.code, "CAPTURE_UNCONFIRMED", checked.text);

  // Once PayPal has had its time to answer, the other order's hold has ended.
  await pastAnswerWait(booking.id);
  const ended = await capture(booking, secondOrder);
  assert.equal(ended.json.code, "HOLD_EXPIRED", ended.text);
});

test("an order whose hold ended says, beside 'not charged', that an earlier payment of the booking is refunded in full (#167)", async () => {
  // Two tabs: PayPal took the first order's money after the hold ended, so it
  // is refunded in full; the other tab's order was never captured.
  const booking = await hold();
  const firstOrder = (await order(booking)).json.orderId;
  const secondOrder = (await order(booking)).json.orderId;
  paypal.captureBehindTheScenes(firstOrder);
  await expireHold(booking.id);
  assert.equal((await webhook(paypal.captureEvent(firstOrder))).json.outcome, "booking_not_live");
  // As while PayPal has not finished the refund.
  await env.pool.query("UPDATE refunds SET status = 'pending' WHERE booking_id = $1", [booking.id]);
  await env.pool.query("UPDATE payments SET status = 'succeeded' WHERE booking_id = $1 AND provider_capture_id IS NOT NULL", [booking.id]);

  const refunding = await capture(booking, secondOrder);
  assert.equal(refunding.status, 409, refunding.text);
  assert.equal(refunding.json.code, "HOLD_EXPIRED");
  assert.match(refunding.json.error, /You have not been charged for this payment\. An earlier payment for this booking is being refunded in full\./);
  // A refund that failed is still owed.
  await env.pool.query("UPDATE refunds SET status = 'failed' WHERE booking_id = $1", [booking.id]);
  assert.match((await capture(booking, secondOrder)).json.error, /An earlier payment for this booking is being refunded in full\./);
  // Refunded otherwise (the host, in PayPal's dashboard), or by PayPal.
  await env.pool.query("UPDATE payments SET status = 'refunded' WHERE booking_id = $1 AND provider_capture_id IS NOT NULL", [booking.id]);
  assert.match((await capture(booking, secondOrder)).json.error, /An earlier payment for this booking was refunded in full\./);
  await env.pool.query("UPDATE refunds SET status = 'succeeded' WHERE booking_id = $1", [booking.id]);
  const refunded = await capture(booking, secondOrder);
  assert.equal(refunded.json.code, "HOLD_EXPIRED", refunded.text);
  assert.match(refunded.json.error, /An earlier payment for this booking was refunded in full\./);
  // Two such payments.
  const third = await env.pool.query(
    `INSERT INTO payments (booking_id, provider, provider_reference, provider_capture_id, amount, amount_minor, currency, status, metadata)
     VALUES ($1, 'paypal', $2, $3, 274, 27400, 'USD', 'refunded', '{}'::jsonb) RETURNING id`,
    [booking.id, `ORDER-167-${booking.id}`, `CAPTURE-167-${booking.id}`],
  );
  await env.pool.query(
    `INSERT INTO refunds (booking_id, payment_id, provider, kind, amount_minor, currency, status)
     VALUES ($1, $2, 'paypal', 'unconfirmed_payment', 27400, 'USD', 'pending')`,
    [booking.id, third.rows[0].id],
  );
  assert.match((await capture(booking, secondOrder)).json.error, /Earlier payments for this booking were refunded in full\./);

  // A booking with no such payment: as before. A refund of a cancelled stay
  // (part of it, by the policy) is not one.
  const plain = await hold();
  const plainOrder = (await order(plain)).json.orderId;
  await expireHold(plain.id);
  const ended = await capture(plain, plainOrder);
  assert.equal(ended.json.code, "HOLD_EXPIRED");
  assert.equal(ended.json.error, "Your hold on these dates ended before the payment went through. You have not been charged.");
  const paid = await env.pool.query(
    `INSERT INTO payments (booking_id, provider, provider_reference, provider_capture_id, amount, amount_minor, currency, status, metadata)
     VALUES ($1, 'paypal', $2, $3, 274, 27400, 'USD', 'succeeded', '{}'::jsonb) RETURNING id`,
    [plain.id, `ORDER-167C-${plain.id}`, `CAPTURE-167C-${plain.id}`],
  );
  await env.pool.query(
    `INSERT INTO refunds (booking_id, payment_id, provider, kind, amount_minor, currency, status)
     VALUES ($1, $2, 'paypal', 'cancellation', 13700, 'USD', 'succeeded')`,
    [plain.id, paid.rows[0].id],
  );
  assert.equal((await capture(plain, plainOrder)).json.error, ended.json.error);
});

test("'not charged' for another tab's order: a decline says an earlier payment is refunded too, and a cancelled booking says it was cancelled (#171)", async () => {
  // (1) The other tab's capture call got no answer while the hold was live,
  // and PayPal declined it; PayPal took the first order's money after the
  // hold ended, so that is refunded in full.
  const booking = await hold();
  const firstOrder = (await order(booking)).json.orderId;
  const secondOrder = (await order(booking)).json.orderId;
  paypal.nextCapture({ status: "DECLINED", error: { kind: "unknown" }, afterEffect: true });
  assert.equal((await capture(booking, secondOrder)).status, 502);
  paypal.captureBehindTheScenes(firstOrder);
  await expireHold(booking.id);
  assert.equal((await webhook(paypal.captureEvent(firstOrder))).json.outcome, "booking_not_live");
  // As while PayPal has not finished the refund.
  await env.pool.query("UPDATE refunds SET status = 'pending' WHERE booking_id = $1", [booking.id]);
  await env.pool.query("UPDATE payments SET status = 'succeeded' WHERE booking_id = $1 AND provider_capture_id IS NOT NULL", [booking.id]);
  const declined = await capture(booking, secondOrder);
  assert.equal(declined.status, 422, declined.text);
  assert.equal(declined.json.code, "PAYMENT_DECLINED");
  assert.equal(
    declined.json.error,
    "PayPal declined this payment. You have not been charged for this payment. An earlier payment for this booking is being refunded in full.",
  );

  // (2) A booking paid and then cancelled: the other tab's order is told the
  // booking was cancelled, not that a hold ended.
  const stay = await hold();
  const paidOrder = (await order(stay)).json.orderId;
  const otherTab = (await order(stay)).json.orderId;
  assert.equal((await capture(stay, paidOrder)).json.outcome, "confirmed");
  const cancelled = await env.api(`/api/bookings/${stay.id}/cancel`, { token: guest.token, body: {} });
  assert.equal(cancelled.status, 200, cancelled.text);
  const told = await capture(stay, otherTab);
  assert.equal(told.status, 409, told.text);
  assert.equal(told.json.code, "BOOKING_CANCELLED");
  assert.equal(told.json.error, "This booking was cancelled before this payment went through. You have not been charged for this payment.");

  // A hold let go (released by the guest, or lapsed): a hold that ended, as before.
  const released = await hold();
  const releasedOrder = (await order(released)).json.orderId;
  assert.equal((await env.api(`/api/bookings/${released.id}/cancel`, { token: guest.token, body: {} })).status, 200);
  assert.equal((await capture(released, releasedOrder)).json.code, "HOLD_EXPIRED");
  const lapsed = await hold();
  const lapsedOrder = (await order(lapsed)).json.orderId;
  await expireHold(lapsed.id);
  assert.equal((await capture(lapsed, lapsedOrder)).json.code, "HOLD_EXPIRED");

  // A decline with no other payment refunded: as before.
  const plain = await hold();
  const plainOrder = (await order(plain)).json.orderId;
  paypal.nextCapture({ status: "DECLINED" });
  assert.equal((await capture(plain, plainOrder)).json.error, "PayPal declined this payment. You have not been charged.");

  // A booking another payment confirmed: a decline does not tell of a refund
  // of a second payment (taken as well, so refunded in full), which would read
  // as if the booking's payment were refunded.
  const paid = await hold();
  const [paying, twice, declining] = [(await order(paid)).json.orderId, (await order(paid)).json.orderId, (await order(paid)).json.orderId];
  paypal.nextCapture({ status: "DECLINED", error: { kind: "unknown" }, afterEffect: true });
  assert.equal((await capture(paid, declining)).status, 502);
  // That call is older than the wait for its answer, so the booking can be paid.
  await env.pool.query(
    `UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_at', NOW() - make_interval(mins => $2 + 1))
      WHERE provider_reference = $1`,
    [declining, CAPTURE_ANSWER_WAIT_MINUTES],
  );
  assert.equal((await capture(paid, paying)).json.outcome, "confirmed");
  paypal.captureBehindTheScenes(twice);
  assert.equal((await webhook(paypal.captureEvent(twice))).json.outcome, "booking_already_paid");
  assert.equal((await refundsOf(paid.id)).filter((refund) => refund.kind === "unconfirmed_payment").length, 1);
  const declinedPaid = await capture(paid, declining);
  assert.equal(declinedPaid.json.code, "PAYMENT_DECLINED", declinedPaid.text);
  assert.equal(declinedPaid.json.error, "PayPal declined this payment. You have not been charged.");
});

test("checks sent all at once about a capture PayPal is processing share one PayPal lookup (#150)", async () => {
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  paypal.nextCapture({ status: "PENDING" });
  assert.equal((await capture(booking, orderId)).status, 202);

  // PayPal takes a moment; five checks of the same order arrive meanwhile.
  paypal.nextGetOrderCapture({ delayMs: 4000 });
  const answers = await Promise.all(Array.from({ length: 5 }, () => capture(booking, orderId)));
  assert.deepEqual(
    answers.map((res) => res.status),
    [202, 202, 202, 202, 202],
    answers.map((res) => res.text).join("\n"),
  );
  assert.equal(callsOf("getOrderCapture").length, 1, "one lookup for all five");

  // Once it has answered, the next check asks PayPal again.
  paypal.orders.get(orderId).capture.status = "COMPLETED";
  const res = await capture(booking, orderId);
  assert.equal(res.json.outcome, "confirmed", res.text);
  assert.equal(callsOf("getOrderCapture").length, 2);
});

test("a guest may start only so many PayPal orders in a short time; other guests are not held back (#151)", async () => {
  const booking = await hold();
  const ordersBefore = callsOf("createOrder").length;
  for (let i = 0; i < PAYPAL_ORDERS_ACCOUNT.limit; i += 1) {
    const made = await order(booking);
    assert.equal(made.status, 201, made.text);
  }
  const refused = await order(booking);
  assert.equal(refused.status, 429, refused.text);
  assert.equal(refused.json.code, "TOO_MANY_ORDERS");
  assert.ok(refused.json.retryAfterSeconds > 0);
  assert.equal(callsOf("createOrder").length - ordersBefore, PAYPAL_ORDERS_ACCOUNT.limit, "PayPal was not asked for another order");
  assert.equal((await paymentsOf(booking.id)).length, PAYPAL_ORDERS_ACCOUNT.limit);

  const other = await env.createUser();
  const theirs = await hold(other);
  assert.equal((await order(theirs, other)).status, 201);
});

test("checks of a guest's orders wait their turn in the server, and past a few waiting are told to try again (#151)", async () => {
  const { CAPTURES_WAITING_PER_GUEST } = await import("../lib/payments/checkout.js");
  // Orders of an earlier hold of the guest's, which has ended: their checks
  // wait on the guest's locks as the current booking's do (#151 review).
  const earlier = await hold();
  const others = [];
  for (let i = 0; i <= CAPTURES_WAITING_PER_GUEST; i += 1) others.push((await order(earlier)).json.orderId);
  await expireHold(earlier.id);
  const booking = await hold();
  const first = (await order(booking)).json.orderId;

  // PayPal takes a while with the first; checks of every other order arrive meanwhile.
  let started;
  const captureStarted = new Promise((resolve) => (started = resolve));
  paypal.nextCapture({ delayMs: 3000, onStart: () => started() });
  const paying = capture(booking, first);
  await captureStarted;
  // An order that is none of the booking's is answered at once, without waiting.
  const unknownAt = Date.now();
  const unknown = await capture(booking, "NOT-AN-ORDER-OF-OURS");
  assert.equal(unknown.status, 404, unknown.text);
  assert.ok(Date.now() - unknownAt < 1500, "not held behind the capture under way");

  const timed = others.map(async (orderId) => {
    const sentAt = Date.now();
    const res = await capture(earlier, orderId);
    return { res, ms: Date.now() - sentAt };
  });
  const answers = await Promise.all(timed);
  assert.equal((await paying).json.outcome, "confirmed");

  const busy = answers.filter(({ res }) => res.status === 503);
  assert.equal(busy.length, 1, answers.map(({ res }) => `${res.status} ${res.text}`).join("\n"));
  assert.ok(busy[0].ms < 1500, "told at once to try again");
  assert.match(busy[0].res.json.error, /try again/i);
  const waited = answers.filter(({ res }) => res.status !== 503);
  assert.deepEqual(
    waited.map(({ res }) => res.json.code),
    waited.map(() => "HOLD_EXPIRED"),
    "each waited for its turn, then found its hold ended",
  );
  assert.equal(callsOf("captureOrder").length, 1, "only the first order was captured");
});

test("once the server is stopping, a capture whose turn comes is told to try again, not started (#151)", async () => {
  const stopping = await import("../services/stopping.js");
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  stopping.beginStopping();
  try {
    const res = await capture(booking, orderId);
    assert.equal(res.status, 503, res.text);
    assert.match(res.json.error, /try again/i);
    assert.equal(callsOf("captureOrder").length, 0, "PayPal was not asked to capture");
  } finally {
    stopping.resetStoppingForTests();
  }
  assert.equal((await capture(booking, orderId)).json.outcome, "confirmed");
});

test("checks sent all at once take one answer: PayPal not answering fails each, and the next check asks again (#150)", async () => {
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  paypal.nextCapture({ status: "PENDING" });
  assert.equal((await capture(booking, orderId)).status, 202);

  paypal.nextGetOrderCapture({ delayMs: 4000, error: { kind: "unknown" } });
  const answers = await Promise.all(Array.from({ length: 5 }, () => capture(booking, orderId)));
  assert.deepEqual(
    answers.map((res) => [res.status, res.json.code]),
    Array.from({ length: 5 }, () => [502, "PAYMENT_PROVIDER_ERROR"]),
    answers.map((res) => res.text).join("\n"),
  );
  assert.equal(callsOf("getOrderCapture").length, 1);

  const next = await capture(booking, orderId);
  assert.equal(next.status, 202, next.text);
  assert.equal(callsOf("getOrderCapture").length, 2);
});

test("checks sent all at once about an order whose hold ended ask PayPal twice in all, not twice each (#150)", async () => {
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  await expireHold(booking.id);

  // Before the locks, and again under them before "not charged" (#145).
  paypal.nextGetOrderCapture({ delayMs: 4000 });
  const answers = await Promise.all(Array.from({ length: 5 }, () => capture(booking, orderId)));
  assert.deepEqual(
    answers.map((res) => [res.status, res.json.code]),
    Array.from({ length: 5 }, () => [409, "HOLD_EXPIRED"]),
    answers.map((res) => res.text).join("\n"),
  );
  assert.equal(callsOf("getOrderCapture").length, 2);
});

test("\"not charged\" for a live hold on nights another channel took rests on PayPal's answer under the locks (#150)", async () => {
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(booking, orderId)).status, 502);
  // Past the wait for the unanswered call (#140).
  await env.pool.query(
    "UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_at', NOW() - INTERVAL '16 minutes') WHERE booking_id = $1",
    [booking.id],
  );
  await env.pool.query(
    "INSERT INTO availability_blocks (villa_id, start_date, end_date, source, external_uid) VALUES ($1, $2, $3, 'ical:999', 'raced-150-late')",
    [villaId, booking.check_in_date, booking.check_out_date],
  );
  // No capture before the locks; the late call lands just after, as the
  // answer under them shows. Taken while the hold is live, it confirms the
  // booking (#140), shown to the host as a clash.
  paypal.nextGetOrderCapture({});
  paypal.nextGetOrderCapture({ onStart: () => paypal.captureBehindTheScenes(orderId) });
  const res = await capture(booking, orderId);
  assert.equal(res.json.outcome, "confirmed", res.text);
  assert.equal(callsOf("getOrderCapture").length, 2);
  const row = await bookingRow(booking.id);
  assert.deepEqual([row.booking_status, row.payment_status], ["confirmed", "paid"]);
});

test("a live hold whose nights another channel took: a capture call with no answer is asked about before the locks (#150)", async () => {
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(booking, orderId)).status, 502);
  // Another channel's booking covers a night of the hold, which is still live.
  await env.pool.query(
    "INSERT INTO availability_blocks (villa_id, start_date, end_date, source, external_uid) VALUES ($1, $2, $3, 'ical:999', 'raced-150')",
    [villaId, booking.check_in_date, booking.check_out_date],
  );
  const other = await env.createUser();

  let reachedPayPal;
  const atPayPal = new Promise((resolve) => {
    reachedPayPal = resolve;
  });
  paypal.nextGetOrderCapture({ delayMs: 4000, onStart: () => reachedPayPal() });
  let asked = false;
  const asking = capture(booking, orderId).then((res) => {
    asked = true;
    return res;
  });
  await atPayPal;
  const started = Date.now();
  assert.ok((await hold(other)).id);
  assert.equal(asked, false, "held before PayPal answered");
  assert.ok(Date.now() - started < 3000, `waited ${Date.now() - started} ms`);

  // PayPal shows no capture yet: still being checked, and it would confirm
  // the live hold if it lands (#140).
  const res = await asking;
  assert.equal(res.status, 202, res.text);
  assert.equal(res.json.code, "CAPTURE_UNCONFIRMED");
  assert.match(res.json.message, /while your dates are held/);
  assert.equal(callsOf("getOrderCapture").length, 1, "asked once, before the locks");
});

test("a capture settled by its webhook while PayPal is asked before the locks is answered from the record (#145)", async () => {
  const booking = await hold();
  const orderId = (await order(booking)).json.orderId;
  paypal.nextCapture({ status: "PENDING" });
  assert.equal((await capture(booking, orderId)).status, 202);

  // The webhook says the capture completed, and is recorded, while the
  // page's check waits on PayPal, whose answer is from before (PENDING).
  let settledMeanwhile;
  paypal.nextGetOrderCapture({
    onStart: async () => {
      settledMeanwhile = await webhook(paypal.captureEvent(orderId));
    },
  });
  const res = await capture(booking, orderId);
  assert.equal(settledMeanwhile.json.outcome, "confirmed");
  assert.equal(res.json.outcome, "confirmed", res.text);
  assert.equal(callsOf("getOrderCapture").length, 1, "not asked again under the locks");
  const row2 = await bookingRow(booking.id);
  assert.deepEqual([row2.booking_status, row2.payment_status], ["confirmed", "paid"]);
  assert.equal((await refundsOf(booking.id)).length, 0);
});

test("a price with cents holds the same stay once, not again on every click", async () => {
  const centsVilla = await env.seedVilla({ price: 99.99 });
  const body = { villaId: centsVilla, checkInDate: daysFromNow(400), checkOutDate: daysFromNow(403), guests: 2 };
  const first = await env.api("/api/bookings", { token: guest.token, body });
  assert.equal(first.status, 201);
  assert.equal(Number(first.json.booking.total_amount), 385.97);
  assert.equal(first.json.priceBreakdown.totalAmount, 385.97);
  const second = await env.api("/api/bookings", { token: guest.token, body });
  assert.equal(second.status, 200);
  assert.equal(second.json.booking.id, first.json.booking.id);
  assert.equal(callsOf("createOrder").length, 0);
  const created = await order(first.json.booking);
  assert.equal(created.status, 201);
  assert.equal(callsOf("createOrder")[0].amountMinor, 38597);
});

test("a price change after the hold: PayPal charges the held total; asking for the stay again holds it at the new price (P2-1)", async () => {
  // The checkout orders for the hold it has while that hold has time left. It
  // asks for the stay again only when the hold is about to end, and stops
  // before PayPal opens if the total that comes back is not the one shown.
  const priceVilla = await env.seedVilla({ price: 100, capacity: 4 });
  const body = { villaId: priceVilla, checkInDate: daysFromNow(420), checkOutDate: daysFromNow(422), guests: 4 };
  const held = await env.api("/api/bookings", { token: guest.token, body });
  assert.equal(held.status, 201);
  assert.equal(Number(held.json.booking.total_amount), 274);

  const priced = await env.api(`/api/properties/${priceVilla}`, {
    method: "PUT",
    token: host.token,
    body: { pricePerNight: 300, capacity: 2 },
  });
  assert.equal(priced.status, 200);
  assert.equal((await bookingRow(held.json.booking.id)).total_amount, "274.00", "the hold keeps its total (invariant 5)");
  const created = await order(held.json.booking);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(callsOf("createOrder")[0].amountMinor, 27400);

  // Asking again is pricing the stay anew: under today's rules 4 guests no longer fit.
  const again = await env.api("/api/bookings", { token: guest.token, body });
  assert.equal(again.status, 400);
  assert.equal((await bookingRow(held.json.booking.id)).booking_status, "pending", "the refused request leaves the hold");
  const fewer = await env.api("/api/bookings", { token: guest.token, body: { ...body, guests: 2 } });
  assert.equal(Number(fewer.json.booking.total_amount), 722);
  assert.equal(fewer.json.priceBreakdown.totalAmount, 722);
});

test("a long-stay discount: PayPal charges the discounted total; a discount changed after the hold only changes a new hold (P2-3)", async () => {
  const discountVilla = await env.seedVilla({ price: 99.99 });
  const setDiscount = (weeklyDiscount) =>
    env.api(`/api/properties/${discountVilla}`, { method: "PUT", token: host.token, body: { weeklyDiscount } });
  assert.equal((await setDiscount(0.125)).status, 200);
  const body = { villaId: discountVilla, checkInDate: daysFromNow(440), checkOutDate: daysFromNow(447), guests: 2 };

  const quoted = (await env.api("/api/quotes", { body })).json.quote;
  const held = await env.api("/api/bookings", { token: guest.token, body });
  assert.equal(held.status, 201);
  // 7 × 99.99 = 699.93, less 12.5% (87.49) = 612.44, + 50 cleaning + 73 tax.
  assert.equal(Number(held.json.booking.total_amount), 735.44);
  assert.equal(quoted.totalAmount, 735.44);
  assert.deepEqual(held.json.priceBreakdown.discount, { minNights: 7, rate: 0.125, amount: 87.49 });

  assert.equal((await setDiscount(0.2)).status, 200);
  assert.equal((await bookingRow(held.json.booking.id)).total_amount, "735.44", "the hold keeps its total (invariant 5)");
  const created = await order(held.json.booking);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(callsOf("createOrder")[0].amountMinor, 73544);

  // Asking for the stay again prices it anew: a new hold at the new discount
  // (699.93 less 20% = 559.94, + 50 + 67 tax) replaces the old one.
  const again = await env.api("/api/bookings", { token: guest.token, body });
  assert.equal(again.status, 201);
  assert.notEqual(again.json.booking.id, held.json.booking.id);
  assert.equal(Number(again.json.booking.total_amount), 676.94);
  assert.equal(again.json.priceBreakdown.totalAmount, 676.94);
  assert.equal((await bookingRow(held.json.booking.id)).booking_status, "cancelled");
});
