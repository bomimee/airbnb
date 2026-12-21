// PLAN P3-2: cancelling a paid booking refunds it through the payment
// provider, once, with the fake PayPal (lib/payments/fake.js). No test reaches
// PayPal.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { createFakePayPal, fakeWebhookHeaders } from "../lib/payments/fake.js";

let env;
let server;
let paypal;
let guest;
let host;
let villaId;

before(async () => {
  env = await startTestEnv();
  server = await import("../server.js");
  host = await env.createUser({ role: "host" });
});
after(() => env?.stop());
// A new guest, villa and PayPal for each test, so stays never share nights.
beforeEach(async () => {
  guest = await env.createUser();
  villaId = await env.seedVilla({ price: 100 });
  paypal = createFakePayPal();
  server.setPaymentAdapter(paypal);
});

const row = async (sql, params) => (await env.pool.query(sql, params)).rows;
const bookingRow = async (id) => (await row("SELECT * FROM bookings WHERE id = $1", [id]))[0];
const paymentOf = async (id) => (await row("SELECT * FROM payments WHERE booking_id = $1 ORDER BY id", [id]))[0];
const refundsOf = (id) => row("SELECT * FROM refunds WHERE booking_id = $1 ORDER BY id", [id]);
const refundCalls = () => paypal.calls.filter((call) => call.method === "refundCapture");
// What PayPal actually gave back for a capture, whatever was asked.
const refundedAtPayPal = (captureId) =>
  [...paypal.refunds.values()]
    .filter((refund) => refund.captureId === captureId && !["FAILED", "CANCELLED"].includes(refund.status))
    .reduce((sum, refund) => sum + refund.amountMinor, 0);

// A 2-night stay paid with PayPal, checking in `inDays` days from now:
// 274.00 USD (2 × 100 + 50 cleaning + 24 tax), of which 112.00 the first night
// (its 100 and 12 of tax: the cleaning is not a night's).
const paidStay = async (inDays, who = guest) => {
  const held = await env.api("/api/bookings", {
    token: who.token,
    body: { villaId, checkInDate: daysFromNow(inDays), checkOutDate: daysFromNow(inDays + 2), guests: 2 },
  });
  assert.equal(held.status, 201, held.text);
  const id = held.json.booking.id;
  const created = await env.api(`/api/bookings/${id}/paypal-order`, { token: who.token, body: {} });
  assert.equal(created.status, 201, created.text);
  const paid = await env.api(`/api/bookings/${id}/paypal-capture`, { token: who.token, body: { orderId: created.json.orderId } });
  assert.equal(paid.json.outcome, "confirmed", paid.text);
  const booking = await bookingRow(id);
  assert.equal(Number(booking.total_amount), 274);
  assert.equal(Number(booking.first_night_amount), 112);
  return booking;
};
const cancel = (who, id, body = {}) => env.api(`/api/bookings/${id}/cancel`, { token: who?.token, body });
const preview = (who, id) => env.api(`/api/bookings/${id}/cancellation-preview`, { token: who.token });
const retry = (who, refundId, body = {}) => env.api(`/api/refunds/${refundId}/retry`, { token: who?.token, body });
const attention = (who) => env.api("/api/payments/attention", { token: who?.token });
const webhook = async (event) => {
  const response = await fetch(`${env.baseUrl}/api/webhooks/paypal`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...fakeWebhookHeaders() },
    body: typeof event === "string" ? event : JSON.stringify(event),
  });
  return { status: response.status, json: await response.json() };
};
// A PayPal refund event for a capture, as one made in PayPal's dashboard sends.
const refundEvent = ({ eventId, refundId, captureId, value, status = "COMPLETED", type = "PAYMENT.CAPTURE.REFUNDED" }) => ({
  id: eventId,
  event_type: type,
  resource: {
    id: refundId,
    status,
    amount: { currency_code: "USD", value },
    links: [{ rel: "up", href: `https://api-m.sandbox.paypal.com/v2/payments/captures/${captureId}` }],
  },
});

test("a guest cancels a PayPal-paid booking online 14 or more days ahead: everything back, PayPal asked once", async () => {
  const booking = await paidStay(20);
  const payment = await paymentOf(booking.id);
  assert.deepEqual((await preview(guest, booking.id)).json, {
    canCancel: true,
    refundRate: 1,
    refundAmount: 274,
    currency: "USD",
    reason: "Cancelled 20 days before check-in: full refund.",
    refundIssued: false,
  });

  const res = await cancel(guest, booking.id, { expectedRefundAmount: 274 });
  assert.equal(res.status, 200, res.text);
  const [refund] = await refundsOf(booking.id);
  assert.equal(res.json.booking.booking_status, "cancelled");
  assert.equal(res.json.refundAmount, 274);
  assert.equal(res.json.currency, "USD");
  assert.equal(res.json.refundIssued, true);
  assert.deepEqual(res.json.refund, { id: refund.id, status: "succeeded", amount: 274, currency: "USD" });
  assert.match(res.json.refundMessage, /\$274\.00 has been sent/);

  assert.equal(refund.kind, "cancellation");
  assert.equal(refund.provider, "paypal");
  assert.equal(refund.payment_id, payment.id);
  assert.equal(Number(refund.amount_minor), 27400);
  assert.equal(refund.currency, "USD");
  assert.equal(refund.status, "succeeded");
  assert.ok(refund.provider_refund_id);
  assert.equal(refund.attempt, 0);
  assert.deepEqual(refundCalls(), [
    { method: "refundCapture", captureId: payment.provider_capture_id, amountMinor: 27400, currency: "USD", requestId: `refund-${refund.id}` },
  ]);
  assert.equal(refundedAtPayPal(payment.provider_capture_id), 27400);
  const after = await bookingRow(booking.id);
  assert.deepEqual([after.booking_status, after.payment_status], ["cancelled", "refunded"]);
  assert.equal((await paymentOf(booking.id)).status, "refunded");

  // Cancelling again refunds nothing more.
  const again = await cancel(guest, booking.id);
  assert.equal(again.status, 400);
  assert.equal(again.json.code, "ALREADY_CANCELLED");
  assert.equal(refundCalls().length, 1);
});

test("7 to 13 days ahead the guest gets all but the first night back; within 7 days nothing, and nothing is sent", async () => {
  const booking = await paidStay(10);
  const res = await cancel(guest, booking.id, { expectedRefundAmount: 162 });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.refundAmount, 162);
  assert.equal(res.json.reason, "Cancelled 10 days before check-in: full refund except the first night ($112.00).");
  assert.equal(res.json.refund.status, "succeeded");
  assert.equal(res.json.refund.amount, 162);
  const [refund] = await refundsOf(booking.id);
  assert.equal(Number(refund.amount_minor), 16200);
  // Part of the money came back: the payment still stands, the booking says so.
  assert.equal((await bookingRow(booking.id)).payment_status, "partially_refunded");
  assert.equal((await paymentOf(booking.id)).status, "succeeded");

  const late = await paidStay(4);
  const kept = await cancel(guest, late.id, { expectedRefundAmount: 0 });
  assert.equal(kept.status, 200, kept.text);
  assert.equal(kept.json.refundAmount, 0);
  assert.equal(kept.json.refundIssued, false);
  assert.equal(kept.json.refund, null);
  assert.equal(kept.json.refundMessage, null);
  const keptRow = await bookingRow(late.id);
  assert.deepEqual([keptRow.booking_status, keptRow.payment_status], ["cancelled", "paid"]);
  assert.equal((await refundsOf(late.id)).length, 0);
  assert.equal(refundCalls().length, 1, "only the first booking's refund");
});

test("the host refunds everything, or the policy's amount when the guest asked; only the host chooses", async () => {
  const asked = await paidStay(10);
  // The guest gets the policy and cannot ask for more.
  for (const refund of ["full", "policy"]) {
    const res = await cancel(guest, asked.id, { refund });
    assert.equal(res.status, 400, `guest refund ${refund}`);
  }
  assert.equal((await cancel(host, asked.id, { refund: "half" })).status, 400);
  assert.equal((await bookingRow(asked.id)).booking_status, "confirmed");

  const shown = (await preview(host, asked.id)).json;
  assert.equal(shown.refundAmount, 274);
  assert.equal(shown.policyRefund.refundAmount, 162);
  // The amount checked is the one chosen.
  const stale = await cancel(host, asked.id, { refund: "policy", expectedRefundAmount: 274 });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, "REFUND_CHANGED");
  const byPolicy = await cancel(host, asked.id, { refund: "policy", expectedRefundAmount: 162 });
  assert.equal(byPolicy.status, 200, byPolicy.text);
  assert.equal(byPolicy.json.refundAmount, 162);
  assert.equal(Number((await refundsOf(asked.id))[0].amount_minor), 16200);

  const hostsOwn = await paidStay(12);
  const full = await cancel(host, hostsOwn.id, { expectedRefundAmount: 274 });
  assert.equal(full.status, 200, full.text);
  assert.equal(full.json.refund.amount, 274);
  assert.equal((await bookingRow(hostsOwn.id)).payment_status, "refunded");
});

test("a refund PayPal refuses is failed, listed for the host, and sent again with a new request id when the host retries", async () => {
  const booking = await paidStay(20);
  paypal.nextRefund({ error: { status: 422, issue: "INSUFFICIENT_FUNDS", kind: "rejected" } });
  const res = await cancel(guest, booking.id);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.refundIssued, false);
  assert.equal(res.json.refund.status, "failed");
  assert.match(res.json.refundMessage, /could not be sent automatically/);
  let [refund] = await refundsOf(booking.id);
  assert.equal(refund.status, "failed");
  assert.match(refund.last_error, /INSUFFICIENT_FUNDS/);
  const after = await bookingRow(booking.id);
  assert.deepEqual([after.booking_status, after.payment_status], ["cancelled", "paid"], "never marked refunded without the money moving");

  // Only the host sees what needs attention and retries.
  assert.equal((await attention(null)).status, 401);
  assert.equal((await attention(guest)).status, 403);
  assert.equal((await retry(null, refund.id)).status, 401);
  assert.equal((await retry(guest, refund.id)).status, 403);
  const listed = await attention(host);
  assert.equal(listed.status, 200);
  const item = listed.json.refunds.find((entry) => entry.id === refund.id);
  assert.deepEqual(
    { ...item, updatedAt: undefined, createdAt: undefined, lastError: undefined },
    {
      id: refund.id,
      bookingId: booking.id,
      bookingNumber: booking.booking_number,
      villaId,
      kind: "cancellation",
      provider: "paypal",
      amount: 274,
      currency: "USD",
      status: "failed",
      attempt: 0,
      providerRefundId: null,
      externalPending: false,
      canRetry: true,
      updatedAt: undefined,
      createdAt: undefined,
      lastError: undefined,
    },
  );
  assert.match(item.lastError, /INSUFFICIENT_FUNDS/);
  assert.equal(JSON.stringify(listed.json).includes(guest.email), false, "no guest details");

  const retried = await retry(host, refund.id);
  assert.equal(retried.status, 200, retried.text);
  assert.equal(retried.json.refund.status, "succeeded");
  [refund] = await refundsOf(booking.id);
  assert.equal(refund.status, "succeeded");
  assert.equal(refund.attempt, 1);
  assert.deepEqual(refundCalls().map((call) => call.requestId), [`refund-${refund.id}`, `refund-${refund.id}-r1`]);
  assert.equal((await bookingRow(booking.id)).payment_status, "refunded");

  const twice = await retry(host, refund.id);
  assert.equal(twice.status, 409);
  assert.equal(refundCalls().length, 2);
  assert.equal((await attention(host)).json.refunds.some((entry) => entry.id === refund.id), false);
  assert.equal((await retry(host, 999999999)).status, 404);
  assert.equal((await retry(host, "abc")).status, 400);
});

test("a refund that got no answer stays pending; the retry uses the same request id and PayPal refunds once", async () => {
  const booking = await paidStay(20);
  const { provider_capture_id: captureId } = await paymentOf(booking.id);
  // PayPal refunded, but its answer was lost.
  paypal.nextRefund({ error: { kind: "unknown" }, afterEffect: true });
  const res = await cancel(guest, booking.id);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.refund.status, "pending");
  assert.match(res.json.refundMessage, /not confirmed yet/);
  assert.equal((await bookingRow(booking.id)).payment_status, "paid");
  assert.equal(refundedAtPayPal(captureId), 27400);

  const [refund] = await refundsOf(booking.id);
  const listed = (await attention(host)).json.refunds.find((entry) => entry.id === refund.id);
  assert.equal(listed.status, "pending");
  assert.equal(listed.canRetry, true);
  const retried = await retry(host, refund.id);
  assert.equal(retried.status, 200, retried.text);
  assert.equal(retried.json.refund.status, "succeeded");
  assert.deepEqual(refundCalls().map((call) => call.requestId), [`refund-${refund.id}`, `refund-${refund.id}`]);
  assert.equal(refundedAtPayPal(captureId), 27400, "refunded once");
  assert.equal((await bookingRow(booking.id)).payment_status, "refunded");
});

test("PayPal refunded but recording it failed: the retry records it without refunding again", async () => {
  // The first write of a succeeded refund fails, as a database outage would.
  await env.pool.query(`
    CREATE SEQUENCE test_refund_record_failures;
    CREATE FUNCTION test_fail_refund_record() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.status = 'succeeded' AND OLD.status <> 'succeeded' AND nextval('test_refund_record_failures') = 1 THEN
        RAISE EXCEPTION 'test: recording the refund failed';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER test_fail_refund_record BEFORE UPDATE ON refunds FOR EACH ROW EXECUTE FUNCTION test_fail_refund_record();
  `);
  try {
    const booking = await paidStay(20);
    const { provider_capture_id: captureId } = await paymentOf(booking.id);
    const res = await cancel(guest, booking.id);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.booking.booking_status, "cancelled");
    assert.equal(res.json.refund.status, "pending", "PayPal's answer was not recorded");
    let [refund] = await refundsOf(booking.id);
    assert.equal(refund.provider_refund_id, null);
    assert.equal(refundedAtPayPal(captureId), 27400);

    const retried = await retry(host, refund.id);
    assert.equal(retried.status, 200, retried.text);
    assert.equal(retried.json.refund.status, "succeeded");
    [refund] = await refundsOf(booking.id);
    assert.ok(refund.provider_refund_id);
    assert.deepEqual(refundCalls().map((call) => call.requestId), [`refund-${refund.id}`, `refund-${refund.id}`]);
    assert.equal(refundedAtPayPal(captureId), 27400, "refunded once");
  } finally {
    await env.pool.query("DROP TRIGGER test_fail_refund_record ON refunds; DROP FUNCTION test_fail_refund_record(); DROP SEQUENCE test_refund_record_failures;");
  }
});

test("one paid booking cancelled many times at once, in the guest's tabs and by the host: one refund row, one PayPal refund (#27)", async () => {
  for (let round = 0; round < 3; round++) {
    const booking = await paidStay(20 + round * 3);
    const { provider_capture_id: captureId } = await paymentOf(booking.id);
    const results = await Promise.all([...Array.from({ length: 5 }, () => cancel(guest, booking.id)), cancel(host, booking.id)]);
    const statuses = results.map((res) => res.status);
    assert.equal(statuses.filter((status) => status === 200).length, 1, statuses.join(","));
    assert.ok(statuses.every((status) => [200, 400, 409].includes(status)), statuses.join(","));
    const refunds = await refundsOf(booking.id);
    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].status, "succeeded");
    assert.equal(refundCalls().filter((call) => call.captureId === captureId).length, 1);
    assert.equal(refundedAtPayPal(captureId), 27400);
    const after = await bookingRow(booking.id);
    assert.deepEqual([after.booking_status, after.payment_status], ["cancelled", "refunded"]);
  }
});

test("a payment taken through a provider the server cannot refund (Stripe, before P0-5) is not sent to PayPal nor marked refunded", async () => {
  const bookingId = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(30), checkOut: daysFromNow(32), total: 274 });
  await env.pool.query(
    `INSERT INTO payments (booking_id, provider, provider_reference, amount, currency, status)
     VALUES ($1, 'stripe', 'pi_old', 274.00, 'usd', 'succeeded')`,
    [bookingId],
  );
  const res = await cancel(guest, bookingId);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.refundIssued, false);
  assert.equal(res.json.refund.status, "failed");
  assert.equal(res.json.refund.amount, 274);
  assert.match(res.json.refundMessage, /listed for the host/);
  const [refund] = await refundsOf(bookingId);
  assert.deepEqual(
    [refund.provider, refund.kind, Number(refund.amount_minor), refund.currency, refund.status],
    ["stripe", "cancellation", 27400, "USD", "failed"],
  );
  assert.match(refund.last_error, /stripe/);
  assert.equal(refundCalls().length, 0);
  assert.equal((await bookingRow(bookingId)).payment_status, "paid");

  const listed = (await attention(host)).json.refunds.find((entry) => entry.id === refund.id);
  assert.equal(listed.canRetry, false);
  assert.equal((await retry(host, refund.id)).status, 409);
  assert.equal(refundCalls().length, 0);
});

test("a booking paid with no payment row (seeded or old) is cancelled without claiming a refund (#8)", async () => {
  const bookingId = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(30), checkOut: daysFromNow(32), total: 274 });
  const res = await cancel(guest, bookingId);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.refundAmount, 274);
  assert.equal(res.json.refundIssued, false);
  assert.equal(res.json.refund, null);
  assert.match(res.json.refundMessage, /contact the host/);
  const after = await bookingRow(bookingId);
  assert.deepEqual([after.booking_status, after.payment_status], ["cancelled", "paid"]);
  assert.equal((await refundsOf(bookingId)).length, 0);
  assert.equal(refundCalls().length, 0);
});

test("with payments off the refund waits, and is sent when the server starts with PayPal", async () => {
  const { retryUnsentRefunds } = await import("../lib/payments/checkout.js");
  const booking = await paidStay(20);
  server.setPaymentAdapter(null);
  try {
    const res = await cancel(guest, booking.id);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.refund.status, "pending");
    const [refund] = await refundsOf(booking.id);
    assert.equal(refundCalls().length, 0);
    assert.equal((await attention(host)).json.refunds.find((entry) => entry.id === refund.id).canRetry, false);
    assert.equal((await retry(host, refund.id)).status, 409);
  } finally {
    server.setPaymentAdapter(paypal);
  }
  await retryUnsentRefunds(paypal);
  assert.equal((await refundsOf(booking.id))[0].status, "succeeded");
  assert.equal((await bookingRow(booking.id)).payment_status, "refunded");
  assert.equal(refundCalls().length, 1);
});

test("a refund made in PayPal's dashboard is recorded against the payment, and a later cancel refunds only the rest", async () => {
  const booking = await paidStay(20);
  const { provider_capture_id: captureId, id: paymentId } = await paymentOf(booking.id);
  const event = refundEvent({ eventId: `WH-DASH-${booking.id}`, refundId: `DASH-${booking.id}`, captureId, value: "50.00" });
  assert.deepEqual((await webhook(event)).json, { received: true, outcome: "refund_not_ours" });
  assert.deepEqual((await webhook(event)).json, { received: true, outcome: "duplicate" });
  let refunds = await refundsOf(booking.id);
  assert.equal(refunds.length, 1);
  assert.deepEqual(
    [refunds[0].kind, refunds[0].payment_id, Number(refunds[0].amount_minor), refunds[0].status, refunds[0].provider_refund_id],
    ["external", paymentId, 5000, "succeeded", `DASH-${booking.id}`],
  );
  assert.equal((await bookingRow(booking.id)).payment_status, "partially_refunded");
  assert.equal((await paymentOf(booking.id)).status, "succeeded");
  // The host sees it, and nothing to retry.
  const listed = (await attention(host)).json;
  assert.ok(listed.events.some((entry) => entry.outcome === "refund_not_ours" && entry.bookingNumber === booking.booking_number));
  assert.equal(listed.refunds.some((entry) => entry.bookingId === booking.id), false);
  assert.equal((await retry(host, refunds[0].id)).status, 409);

  const shown = (await preview(guest, booking.id)).json;
  assert.equal(shown.refundAmount, 224);
  assert.equal(shown.alreadyRefunded, 50);
  const res = await cancel(guest, booking.id, { expectedRefundAmount: 224 });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.refund.amount, 224);
  assert.equal(refundCalls()[0].amountMinor, 22400);
  refunds = await refundsOf(booking.id);
  assert.deepEqual(refunds.map((refund) => [refund.kind, Number(refund.amount_minor), refund.status]), [
    ["external", 5000, "succeeded"],
    ["cancellation", 22400, "succeeded"],
  ]);
  assert.equal((await bookingRow(booking.id)).payment_status, "refunded");
  assert.equal((await paymentOf(booking.id)).status, "refunded");

  // A refund event for a capture that is not ours records nothing.
  const stranger = refundEvent({ eventId: "WH-STRANGER", refundId: "STRANGER-1", captureId: "NOT-OURS", value: "5.00" });
  assert.equal((await webhook(stranger)).json.outcome, "refund_not_ours");
  assert.equal((await row("SELECT 1 FROM refunds WHERE provider_refund_id = 'STRANGER-1'")).length, 0);
});

test("while a refund made in PayPal's dashboard is pending the booking is not cancelled; it completes, or fails for the host to see", async () => {
  const booking = await paidStay(20);
  const { provider_capture_id: captureId } = await paymentOf(booking.id);
  const pending = refundEvent({ eventId: `WH-P-${booking.id}`, refundId: `DASHP-${booking.id}`, captureId, value: "274.00", status: "PENDING", type: "PAYMENT.REFUND.PENDING" });
  assert.equal((await webhook(pending)).json.outcome, "refund_not_ours");
  assert.equal((await refundsOf(booking.id))[0].status, "pending");
  assert.equal((await bookingRow(booking.id)).payment_status, "paid");
  // What is owed depends on whether it goes through: no cancel meanwhile.
  assert.deepEqual((await preview(guest, booking.id)).json, {
    canCancel: false,
    code: "REFUND_IN_PROGRESS",
    reason: "PayPal is still processing a refund for this booking. Please try again once it has finished, or contact the host.",
  });
  for (const who of [guest, host]) {
    const res = await cancel(who, booking.id);
    assert.equal(res.status, 409);
    assert.equal(res.json.code, "REFUND_IN_PROGRESS");
  }
  assert.equal((await bookingRow(booking.id)).booking_status, "confirmed");

  // It fails: the host sees it, and the cancel then refunds everything.
  const failed = refundEvent({ eventId: `WH-F-${booking.id}`, refundId: `DASHP-${booking.id}`, captureId, value: "274.00", status: "FAILED", type: "PAYMENT.REFUND.FAILED" });
  assert.equal((await webhook(failed)).json.outcome, "refund_failed");
  assert.equal((await refundsOf(booking.id))[0].status, "failed");
  assert.ok((await attention(host)).json.events.some((entry) => entry.outcome === "refund_failed" && entry.bookingNumber === booking.booking_number));
  const res = await cancel(guest, booking.id, { expectedRefundAmount: 274 });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.refund.status, "succeeded");

  // Another completes: everything came back, nothing is left to refund.
  const other = await paidStay(25);
  const otherCapture = (await paymentOf(other.id)).provider_capture_id;
  const event = (id, extra) => refundEvent({ eventId: `WH-${id}-${other.id}`, refundId: `DASHQ-${other.id}`, captureId: otherCapture, value: "274.00", ...extra });
  await webhook(event("P", { status: "PENDING", type: "PAYMENT.REFUND.PENDING" }));
  assert.equal((await webhook(event("C"))).json.outcome, "refund_completed");
  assert.equal((await refundsOf(other.id))[0].status, "succeeded");
  assert.equal((await bookingRow(other.id)).payment_status, "refunded");
  assert.equal((await paymentOf(other.id)).status, "refunded");
  const shown = (await preview(guest, other.id)).json;
  assert.equal(shown.refundAmount, 0);
  assert.equal(shown.reason, "The payment for this booking was refunded already.");
});

// ───────────── P3-2 review ─────────────

const setVillaPolicy = (policy) =>
  env.pool.query("UPDATE properties SET cancellation_policy = $2::jsonb WHERE villa_id = $1", [villaId, JSON.stringify(policy)]);
// A refund the host makes in PayPal's dashboard, and the webhook PayPal sends for it.
const refundInDashboard = async (captureId, amountMinor) => {
  const made = await paypal.refundCapture({ captureId, amountMinor, currency: "USD", requestId: `dash-${captureId}-${amountMinor}` });
  const value = (amountMinor / 100).toFixed(2);
  const res = await webhook(refundEvent({ eventId: `WH-${made.id}`, refundId: made.id, captureId, value }));
  assert.equal(res.json.outcome, "refund_not_ours");
};
const serverRefundCalls = () => refundCalls().filter((call) => call.requestId.startsWith("refund-"));

test("a failed refund the host then makes in PayPal is not sent again; made in part, only the rest is", async () => {
  // Half back 14 days ahead: PayPal's own limit would not stop a second half.
  await setVillaPolicy({ tiers: [{ daysBefore: 14, refundRate: 0.5 }] });
  const booking = await paidStay(20);
  const { provider_capture_id: captureId } = await paymentOf(booking.id);
  paypal.nextRefund({ error: { status: 422, issue: "INSUFFICIENT_FUNDS", kind: "rejected" } });
  assert.equal((await cancel(guest, booking.id, { expectedRefundAmount: 137 })).json.refund.status, "failed");
  const [refund] = await refundsOf(booking.id);
  // As the host is told: refunded in PayPal instead.
  await refundInDashboard(captureId, 13700);
  assert.equal((await bookingRow(booking.id)).payment_status, "partially_refunded");
  assert.equal((await attention(host)).json.refunds.some((entry) => entry.id === refund.id), false, "nothing left to do");
  const again = await retry(host, refund.id);
  assert.equal(again.status, 409);
  assert.equal(again.json.code, "REFUNDED_ELSEWHERE");
  assert.equal(serverRefundCalls().length, 1, "only the refused try");
  assert.equal(refundedAtPayPal(captureId), 13700);

  // Refunded in part in PayPal: a retry sends the rest, for the amount shown.
  const partly = await paidStay(25);
  const partlyCapture = (await paymentOf(partly.id)).provider_capture_id;
  paypal.nextRefund({ error: { status: 422, issue: "INSUFFICIENT_FUNDS", kind: "rejected" } });
  await cancel(guest, partly.id, { expectedRefundAmount: 137 });
  const [owed] = await refundsOf(partly.id);
  await refundInDashboard(partlyCapture, 3700);
  const listed = (await attention(host)).json.refunds.find((entry) => entry.id === owed.id);
  assert.equal(listed.amount, 100);
  const stale = await retry(host, owed.id, { expectedAmount: 137 });
  assert.equal(stale.status, 409);
  assert.deepEqual([stale.json.code, stale.json.amount], ["AMOUNT_CHANGED", 100]);
  assert.equal((await retry(host, owed.id, { expectedAmount: -1 })).status, 400);
  const sent = await retry(host, owed.id, { expectedAmount: 100 });
  assert.equal(sent.status, 200, sent.text);
  assert.deepEqual(sent.json.refund, { id: owed.id, status: "succeeded", amount: 100, currency: "USD" });
  assert.deepEqual(
    serverRefundCalls().filter((call) => call.captureId === partlyCapture).map((call) => [call.requestId, call.amountMinor]),
    [[`refund-${owed.id}`, 13700], [`refund-${owed.id}-r1`, 10000]],
  );
  assert.equal(refundedAtPayPal(partlyCapture), 13700, "the policy's half, no more");
  assert.equal((await bookingRow(partly.id)).payment_status, "partially_refunded");
});

const refuseNextRefund = () => paypal.nextRefund({ error: { status: 422, issue: "INSUFFICIENT_FUNDS", kind: "rejected" } });
const listedRefund = async (id) => (await attention(host)).json.refunds.find((entry) => entry.id === id);

test("a refund refused again after a part was refunded in PayPal takes that part off once, not at every retry", async () => {
  await setVillaPolicy({ tiers: [{ daysBefore: 14, refundRate: 0.5 }] });
  const booking = await paidStay(20);
  const { provider_capture_id: captureId } = await paymentOf(booking.id);
  refuseNextRefund();
  await cancel(guest, booking.id, { expectedRefundAmount: 137 });
  const [owed] = await refundsOf(booking.id);
  await refundInDashboard(captureId, 10000);
  assert.equal((await listedRefund(owed.id)).amount, 37);
  refuseNextRefund();
  const refusedAgain = await retry(host, owed.id, { expectedAmount: 37 });
  assert.equal(refusedAgain.json.refund.status, "failed", refusedAgain.text);
  // Still 37 owed: the 100 is not taken off a second time.
  assert.equal((await listedRefund(owed.id)).amount, 37);
  // Another 20 refunded in PayPal: 17 left.
  await refundInDashboard(captureId, 2000);
  assert.equal((await listedRefund(owed.id)).amount, 17);
  const sent = await retry(host, owed.id, { expectedAmount: 17 });
  assert.deepEqual(sent.json.refund, { id: owed.id, status: "succeeded", amount: 17, currency: "USD" });
  assert.deepEqual(
    serverRefundCalls().filter((call) => call.captureId === captureId).map((call) => [call.requestId, call.amountMinor]),
    [[`refund-${owed.id}`, 13700], [`refund-${owed.id}-r1`, 3700], [`refund-${owed.id}-r2`, 1700]],
  );
  assert.equal(refundedAtPayPal(captureId), 13700, "the policy's half, no more and no less");
  assert.equal((await bookingRow(booking.id)).payment_status, "partially_refunded");
  assert.equal(await listedRefund(owed.id), undefined, "nothing left to do");
});

test("a retry waits while PayPal processes a refund made in its dashboard; then it sends the rest, or everything if that one failed", async () => {
  await setVillaPolicy({ tiers: [{ daysBefore: 14, refundRate: 0.5 }] });
  for (const [inDays, ending, left] of [[20, "COMPLETED", 37], [25, "FAILED", 137]]) {
    const booking = await paidStay(inDays);
    const { provider_capture_id: captureId } = await paymentOf(booking.id);
    refuseNextRefund();
    await cancel(guest, booking.id, { expectedRefundAmount: 137 });
    const [owed] = await refundsOf(booking.id);
    // 100 refunded in PayPal's dashboard, which PayPal is still processing.
    paypal.nextRefund({ status: "PENDING" });
    const made = await paypal.refundCapture({ captureId, amountMinor: 10000, currency: "USD", requestId: `dash-${captureId}` });
    const event = (status, type) => refundEvent({ eventId: `WH-${status}-${made.id}`, refundId: made.id, captureId, value: "100.00", status, type });
    assert.equal((await webhook(event("PENDING", "PAYMENT.REFUND.PENDING"))).json.outcome, "refund_not_ours");
    const waiting = await listedRefund(owed.id);
    assert.deepEqual([waiting.amount, waiting.canRetry, waiting.externalPending], [137, false, true]);
    const held = await retry(host, owed.id);
    assert.deepEqual([held.status, held.json.code], [409, "EXTERNAL_PENDING"]);
    assert.equal(serverRefundCalls().filter((call) => call.captureId === captureId).length, 1, "only the refused try");

    paypal.refunds.get(`dash-${captureId}`).status = ending;
    await webhook(event(ending, ending === "COMPLETED" ? "PAYMENT.CAPTURE.REFUNDED" : "PAYMENT.REFUND.FAILED"));
    const ready = await listedRefund(owed.id);
    assert.deepEqual([ready.amount, ready.canRetry, ready.externalPending], [left, true, false]);
    const sent = await retry(host, owed.id, { expectedAmount: left });
    assert.equal(sent.json.refund.status, "succeeded", sent.text);
    assert.equal(refundedAtPayPal(captureId), 13700, "the policy's half");
  }
});

test("the refund of a second payment does not mark a partly refunded booking refunded", async () => {
  const held = await env.api("/api/bookings", {
    token: guest.token,
    body: { villaId, checkInDate: daysFromNow(20), checkOutDate: daysFromNow(22), guests: 2 },
  });
  const id = held.json.booking.id;
  const newOrder = async () => (await env.api(`/api/bookings/${id}/paypal-order`, { token: guest.token, body: {} })).json.orderId;
  const first = await newOrder();
  const second = await newOrder();
  const paid = await env.api(`/api/bookings/${id}/paypal-capture`, { token: guest.token, body: { orderId: first } });
  assert.equal(paid.json.outcome, "confirmed");
  // The second order was paid too (another tab): refunded in full, PayPal still processing it.
  paypal.captureBehindTheScenes(second);
  paypal.nextRefund({ status: "PENDING" });
  assert.equal((await webhook(paypal.captureEvent(second))).json.outcome, "booking_already_paid");
  const [paying, extra] = await row("SELECT * FROM payments WHERE booking_id = $1 ORDER BY id", [id]);
  await refundInDashboard(paying.provider_capture_id, 5000);
  assert.equal((await bookingRow(id)).payment_status, "partially_refunded");

  const unconfirmed = (await refundsOf(id)).find((refund) => refund.kind === "unconfirmed_payment");
  const done = refundEvent({ eventId: `WH-2ND-${id}`, refundId: unconfirmed.provider_refund_id, captureId: extra.provider_capture_id, value: "274.00" });
  assert.equal((await webhook(done)).json.outcome, "refund_completed");
  assert.equal((await bookingRow(id)).payment_status, "partially_refunded");
  const res = await cancel(guest, id, { expectedRefundAmount: 224 });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.refund.amount, 224);
  assert.equal((await bookingRow(id)).payment_status, "refunded");
});

test("a cancellation refund PayPal is still processing is finished by its webhook: completed, or failed and sent again", async () => {
  const booking = await paidStay(20);
  paypal.nextRefund({ status: "PENDING" });
  const res = await cancel(guest, booking.id);
  assert.equal(res.json.refund.status, "pending");
  assert.match(res.json.refundMessage, /being processed by PayPal/);
  let [refund] = await refundsOf(booking.id);
  assert.ok(refund.provider_refund_id);
  assert.equal((await attention(host)).json.refunds.find((entry) => entry.id === refund.id).canRetry, false);
  const busy = await retry(host, refund.id);
  assert.deepEqual([busy.status, busy.json.code], [409, "PROCESSING"]);
  const { provider_capture_id: captureId } = await paymentOf(booking.id);
  const completed = refundEvent({ eventId: `WH-OK-${refund.id}`, refundId: refund.provider_refund_id, captureId, value: "274.00" });
  assert.equal((await webhook(completed)).json.outcome, "refund_completed");
  assert.equal((await refundsOf(booking.id))[0].status, "succeeded");
  assert.equal((await bookingRow(booking.id)).payment_status, "refunded");

  const other = await paidStay(25);
  const otherCapture = (await paymentOf(other.id)).provider_capture_id;
  paypal.nextRefund({ status: "PENDING" });
  await cancel(guest, other.id);
  [refund] = await refundsOf(other.id);
  // PayPal gives up on it: nothing came back.
  paypal.refunds.get(`refund-${refund.id}`).status = "FAILED";
  const failed = refundEvent({ eventId: `WH-NO-${refund.id}`, refundId: refund.provider_refund_id, captureId: otherCapture, value: "274.00", status: "FAILED", type: "PAYMENT.REFUND.FAILED" });
  assert.equal((await webhook(failed)).json.outcome, "refund_failed");
  assert.equal((await refundsOf(other.id))[0].status, "failed");
  assert.equal((await bookingRow(other.id)).payment_status, "paid");
  const listed = (await attention(host)).json;
  assert.equal(listed.refunds.find((entry) => entry.id === refund.id).canRetry, true);
  const sent = await retry(host, refund.id, { expectedAmount: 274 });
  assert.equal(sent.status, 200, sent.text);
  assert.equal(sent.json.refund.status, "succeeded");
  assert.deepEqual(serverRefundCalls().filter((call) => call.captureId === otherCapture).map((call) => call.requestId), [`refund-${refund.id}`, `refund-${refund.id}-r1`]);
  assert.equal(refundedAtPayPal(otherCapture), 27400);
  assert.equal((await bookingRow(other.id)).payment_status, "refunded");
});

test("a refusal that may only mean the same request is still being worked on keeps the refund pending and its request id", async () => {
  const booking = await paidStay(20);
  const { provider_capture_id: captureId } = await paymentOf(booking.id);
  // The first call is still running at PayPal and goes through.
  paypal.nextRefund({ error: { status: 422, issue: "PREVIOUS_REQUEST_IN_PROGRESS", kind: "rejected" }, afterEffect: true });
  const res = await cancel(guest, booking.id);
  assert.equal(res.json.refund.status, "pending");
  assert.match(res.json.refundMessage, /not confirmed yet/);
  const [refund] = await refundsOf(booking.id);
  const sent = await retry(host, refund.id);
  assert.equal(sent.json.refund.status, "succeeded");
  assert.deepEqual(serverRefundCalls().map((call) => call.requestId), [`refund-${refund.id}`, `refund-${refund.id}`]);
  assert.equal(refundedAtPayPal(captureId), 27400, "refunded once");
});
