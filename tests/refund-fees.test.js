// PLAN P3-7 (code part): PayPal's fee on each payment and the part of it PayPal
// gives back with a refund are kept as PayPal reports them, and the host's
// refund history shows what the guest got back and what the host lost (the fee
// PayPal kept). No test reaches PayPal: the fake adapter reports fees.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { createFakePayPal, fakeWebhookHeaders } from "../lib/payments/fake.js";
import { captureFromResource, refundFromResource } from "../lib/payments/paypal.js";
import { refundCosts } from "../lib/payments/fees.js";

test("the fee is read from PayPal's breakdowns, in the payment's currency, or left unknown", () => {
  const capture = (breakdown) =>
    captureFromResource({ id: "CAP1", status: "COMPLETED", amount: { currency_code: "USD", value: "274.00" }, seller_receivable_breakdown: breakdown });
  const usd = (value) => ({ currency_code: "USD", value });
  assert.equal(capture({ gross_amount: usd("274.00"), paypal_fee: usd("12.36"), net_amount: usd("261.64") }).feeMinor, 1236);
  // Without paypal_fee, what PayPal kept is gross less net.
  assert.equal(capture({ gross_amount: usd("274.00"), net_amount: usd("261.64") }).feeMinor, 1236);
  assert.equal(capture(undefined).feeMinor, null, "PayPal did not say");
  assert.equal(capture({ paypal_fee: { currency_code: "EUR", value: "11.00" } }).feeMinor, null, "another currency");
  assert.equal(capture({ paypal_fee: usd("twelve") }).feeMinor, null, "unreadable");
  assert.equal(capture({ gross_amount: usd("274.00"), net_amount: usd("280.00") }).feeMinor, null, "net above gross");

  const refund = (breakdown) =>
    refundFromResource({ id: "REF1", status: "COMPLETED", amount: { currency_code: "USD", value: "274.00" }, seller_payable_breakdown: breakdown });
  assert.equal(refund({ gross_amount: usd("274.00"), paypal_fee: usd("5.00"), net_amount: usd("269.00") }).feeReturnedMinor, 500);
  assert.equal(refund({ gross_amount: usd("274.00"), paypal_fee: usd("0.00"), net_amount: usd("274.00") }).feeReturnedMinor, 0);
  assert.equal(refund({ gross_amount: usd("274.00"), net_amount: usd("274.00") }).feeReturnedMinor, 0, "nothing given back");
  assert.equal(refund(undefined).feeReturnedMinor, null);
});

test("what a payment's refunds cost the host: the fee PayPal kept, unknown while any part is", () => {
  assert.deepEqual(refundCosts({ feeMinor: 1236, refunds: [{ amountMinor: 27400, feeReturnedMinor: 0 }] }), {
    refundedMinor: 27400,
    feeMinor: 1236,
    feeReturnedMinor: 0,
    feeKeptMinor: 1236,
  });
  assert.deepEqual(
    refundCosts({ feeMinor: 1236, refunds: [{ amountMinor: 5000, feeReturnedMinor: 200 }, { amountMinor: 22400, feeReturnedMinor: 300 }] }),
    { refundedMinor: 27400, feeMinor: 1236, feeReturnedMinor: 500, feeKeptMinor: 736 },
  );
  assert.deepEqual(refundCosts({ feeMinor: null, refunds: [{ amountMinor: 27400, feeReturnedMinor: 0 }] }), {
    refundedMinor: 27400,
    feeMinor: null,
    feeReturnedMinor: 0,
    feeKeptMinor: null,
  });
  assert.deepEqual(refundCosts({ feeMinor: 1236, refunds: [{ amountMinor: 100, feeReturnedMinor: 0 }, { amountMinor: 100, feeReturnedMinor: null }] }), {
    refundedMinor: 200,
    feeMinor: 1236,
    feeReturnedMinor: null,
    feeKeptMinor: null,
  });
  // PayPal never gives back more than it took; if it says so, nothing was lost.
  assert.equal(refundCosts({ feeMinor: 100, refunds: [{ amountMinor: 1000, feeReturnedMinor: 150 }] }).feeKeptMinor, 0);
});

let env;
let server;
let paypal;
let guest;
let host;
let villaId;

before(async () => {
  env = await startTestEnv();
  // Modules that use db.js only after startTestEnv points DATABASE_URL at the test database.
  server = await import("../server.js");
  host = await env.createUser({ role: "host" });
});
after(() => env?.stop());
beforeEach(async () => {
  guest = await env.createUser();
  villaId = await env.seedVilla({ price: 100 });
  paypal = createFakePayPal();
  server.setPaymentAdapter(paypal);
});

const row = async (sql, params) => (await env.pool.query(sql, params)).rows;
const paymentOf = async (id) => (await row("SELECT * FROM payments WHERE booking_id = $1 ORDER BY id", [id]))[0];
const refundsOf = (id) => row("SELECT * FROM refunds WHERE booking_id = $1 ORDER BY id", [id]);
const bookingNumberOf = async (id) => (await row("SELECT booking_number FROM bookings WHERE id = $1", [id]))[0].booking_number;
const history = (who, query = "") => env.api(`/api/payments/refunds${query}`, { token: who?.token });
const entryFor = async (bookingId) => {
  const res = await history(host);
  assert.equal(res.status, 200, res.text);
  return res.json.payments.find((entry) => entry.bookingId === bookingId);
};
// A 2-night hold (274.00 USD), its PayPal order, and the capture call.
const holdStay = async (inDays) => {
  const held = await env.api("/api/bookings", {
    token: guest.token,
    body: { villaId, checkInDate: daysFromNow(inDays), checkOutDate: daysFromNow(inDays + 2), guests: 2 },
  });
  assert.equal(held.status, 201, held.text);
  return held.json.booking.id;
};
const orderFor = async (id) => (await env.api(`/api/bookings/${id}/paypal-order`, { token: guest.token, body: {} })).json.orderId;
const captureFor = (id, orderId) => env.api(`/api/bookings/${id}/paypal-capture`, { token: guest.token, body: { orderId } });
// A 2-night stay paid with PayPal: 274.00 USD. `feeMinor` is what PayPal
// reports it kept (undefined: the fake's own rule).
const paidStay = async (inDays, { feeMinor } = {}) => {
  const id = await holdStay(inDays);
  const orderId = await orderFor(id);
  if (feeMinor !== undefined) paypal.nextCapture({ feeMinor });
  const paid = await captureFor(id, orderId);
  assert.equal(paid.json.outcome, "confirmed", paid.text);
  return id;
};
const cancel = (who, id, body = {}) => env.api(`/api/bookings/${id}/cancel`, { token: who.token, body });
// A signed PayPal webhook: an event object, or the fake's event text.
const webhook = async (event) => {
  const response = await fetch(`${env.baseUrl}/api/webhooks/paypal`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...fakeWebhookHeaders() },
    body: typeof event === "string" ? event : JSON.stringify(event),
  });
  return { status: response.status, json: await response.json() };
};
const usd = (value) => ({ currency_code: "USD", value });

test("a cancelled PayPal booking: the fee PayPal took and gave back are kept, and the host sees the guest's refund and the fee kept", async () => {
  const id = await paidStay(20, { feeMinor: 1236 });
  assert.equal(Number((await paymentOf(id)).provider_fee_minor), 1236);
  paypal.nextRefund({ feeReturnedMinor: 0 });
  assert.equal((await cancel(guest, id)).status, 200);
  const [refund] = await refundsOf(id);
  assert.deepEqual([refund.status, Number(refund.provider_fee_returned_minor)], ["succeeded", 0]);

  const entry = await entryFor(id);
  assert.deepEqual(
    { ...entry, refunds: entry.refunds.map(({ refundedAt, ...rest }) => (assert.ok(refundedAt), rest)) },
    {
      paymentId: (await paymentOf(id)).id,
      bookingId: id,
      bookingNumber: await bookingNumberOf(id),
      currency: "USD",
      charged: 274,
      fee: 12.36,
      refunded: 274,
      feeReturned: 0,
      feeKept: 12.36,
      refunds: [{ id: refund.id, kind: "cancellation", amount: 274, feeReturned: 0 }],
    },
  );
  assert.ok(!JSON.stringify(entry).includes(guest.email), "booking numbers only");
});

test("refunds in parts, one made in PayPal's dashboard: each fee given back counts; one PayPal had not finished is filled in by its webhook", async () => {
  const id = await paidStay(20, { feeMinor: 1236 });
  const { provider_capture_id: captureId } = await paymentOf(id);
  // The host refunds 50.00 in PayPal; PayPal gives back 2.00 of its fee.
  paypal.nextRefund({ feeReturnedMinor: 200 });
  const made = await paypal.refundCapture({ captureId, amountMinor: 5000, currency: "USD", requestId: `dash-${captureId}` });
  const dashboard = {
    id: `WH-${made.id}`,
    event_type: "PAYMENT.CAPTURE.REFUNDED",
    resource: {
      id: made.id,
      status: "COMPLETED",
      amount: usd("50.00"),
      seller_payable_breakdown: { gross_amount: usd("50.00"), paypal_fee: usd("2.00"), net_amount: usd("48.00") },
      links: [{ rel: "up", href: `https://api-m.sandbox.paypal.com/v2/payments/captures/${captureId}` }],
    },
  };
  assert.equal((await webhook(dashboard)).json.outcome, "refund_not_ours");
  assert.equal(Number((await refundsOf(id))[0].provider_fee_returned_minor), 200);

  // The cancel's refund: PayPal is still processing it; what it says of fees then is not kept.
  paypal.nextRefund({ status: "PENDING", feeReturnedMinor: 999 });
  assert.equal((await cancel(guest, id, { expectedRefundAmount: 224 })).status, 200);
  let cancelRefund = (await refundsOf(id)).find((refund) => refund.kind === "cancellation");
  assert.equal(cancelRefund.provider_fee_returned_minor, null);
  let entry = await entryFor(id);
  assert.deepEqual([entry.refunded, entry.feeReturned, entry.feeKept], [50, 2, 10.36], "only finished refunds count");

  const done = {
    id: `WH-DONE-${cancelRefund.id}`,
    event_type: "PAYMENT.CAPTURE.REFUNDED",
    resource: {
      id: cancelRefund.provider_refund_id,
      status: "COMPLETED",
      amount: usd("224.00"),
      seller_payable_breakdown: { gross_amount: usd("224.00"), paypal_fee: usd("3.00"), net_amount: usd("221.00") },
      links: [{ rel: "up", href: `https://api-m.sandbox.paypal.com/v2/payments/captures/${captureId}` }],
    },
  };
  assert.equal((await webhook(done)).json.outcome, "refund_completed");
  cancelRefund = (await refundsOf(id)).find((refund) => refund.kind === "cancellation");
  assert.deepEqual([cancelRefund.status, Number(cancelRefund.provider_fee_returned_minor)], ["succeeded", 300]);
  entry = await entryFor(id);
  assert.deepEqual([entry.refunded, entry.fee, entry.feeReturned, entry.feeKept], [274, 12.36, 5, 7.36]);
  assert.deepEqual(entry.refunds.map((refund) => [refund.kind, refund.amount, refund.feeReturned]), [
    ["external", 50, 2],
    ["cancellation", 224, 3],
  ]);
});

test("a webhook after the refund was recorded fills in a fee PayPal's first answer left out, and never changes a known one", async () => {
  const id = await paidStay(20, { feeMinor: 1236 });
  const { provider_capture_id: captureId } = await paymentOf(id);
  paypal.nextRefund({ feeReturnedMinor: null });
  await cancel(guest, id);
  const [refund] = await refundsOf(id);
  assert.deepEqual([refund.status, refund.provider_fee_returned_minor], ["succeeded", null]);
  assert.equal((await entryFor(id)).feeKept, null, "unknown while a fee is");

  const event = (eventId, fee) => ({
    id: eventId,
    event_type: "PAYMENT.CAPTURE.REFUNDED",
    resource: {
      id: refund.provider_refund_id,
      status: "COMPLETED",
      amount: usd("274.00"),
      seller_payable_breakdown: { gross_amount: usd("274.00"), paypal_fee: usd(fee), net_amount: usd("274.00") },
      links: [{ rel: "up", href: `https://api-m.sandbox.paypal.com/v2/payments/captures/${captureId}` }],
    },
  });
  await webhook(event(`WH-A-${refund.id}`, "0.00"));
  assert.equal(Number((await refundsOf(id))[0].provider_fee_returned_minor), 0);
  await webhook(event(`WH-B-${refund.id}`, "9.99"));
  assert.equal(Number((await refundsOf(id))[0].provider_fee_returned_minor), 0, "the first known value stays");
  assert.equal((await entryFor(id)).feeKept, 12.36);
});

test("a payment whose fee PayPal did not report shows the loss as unknown, never as zero", async () => {
  const id = await paidStay(20, { feeMinor: null });
  assert.equal((await paymentOf(id)).provider_fee_minor, null);
  await cancel(guest, id);
  const entry = await entryFor(id);
  assert.deepEqual([entry.refunded, entry.fee, entry.feeKept], [274, null, null]);
});

test("a fee PayPal reports with a failed refund is not kept, and the retry's is kept only as PayPal reports it", async () => {
  const id = await paidStay(20, { feeMinor: 1236 });
  paypal.nextRefund({ status: "FAILED", feeReturnedMinor: 500 });
  assert.equal((await cancel(guest, id)).status, 200);
  let [refund] = await refundsOf(id);
  assert.deepEqual([refund.status, refund.provider_fee_returned_minor], ["failed", null]);

  // Whatever a failed attempt has on record goes when the host sends it again.
  await env.pool.query("UPDATE refunds SET provider_fee_returned_minor = 500 WHERE id = $1", [refund.id]);
  paypal.nextRefund({ feeReturnedMinor: null });
  const retried = await env.api(`/api/refunds/${refund.id}/retry`, { token: host.token, body: {} });
  assert.equal(retried.status, 200, retried.text);
  [refund] = await refundsOf(id);
  assert.deepEqual([refund.status, refund.provider_fee_returned_minor], ["succeeded", null]);
  assert.equal((await entryFor(id)).feeKept, null, "unknown, not the failed attempt's 5.00");
});

test("a refund the recheck finds finished keeps the fee PayPal gave back", async () => {
  const { recheckRefund } = await import("../lib/payments/checkout.js");
  const id = await paidStay(20, { feeMinor: 1236 });
  paypal.nextRefund({ status: "PENDING", feeReturnedMinor: null });
  await cancel(guest, id);
  let [refund] = await refundsOf(id);
  assert.equal(refund.status, "pending");
  Object.assign(paypal.refunds.get(`refund-${refund.id}`), { status: "COMPLETED", feeReturnedMinor: 400 });
  await recheckRefund(paypal, refund.id);
  [refund] = await refundsOf(id);
  assert.deepEqual([refund.status, Number(refund.provider_fee_returned_minor)], ["succeeded", 400]);
  assert.equal((await entryFor(id)).feeKept, 8.36);
});

test("PayPal's fee on a capture: not from a PENDING answer, from the COMPLETED one; a later webhook fills in an unknown fee, never a known one", async () => {
  const pending = await holdStay(20);
  const pendingOrder = await orderFor(pending);
  paypal.nextCapture({ status: "PENDING", feeMinor: 999 });
  assert.equal((await captureFor(pending, pendingOrder)).status, 202);
  assert.equal((await paymentOf(pending)).provider_fee_minor, null, "not final while PayPal processes it");
  assert.equal((await webhook(paypal.captureEvent(pendingOrder, { feeMinor: 1236 }))).json.outcome, "confirmed");
  assert.equal(Number((await paymentOf(pending)).provider_fee_minor), 1236);

  const unknown = await paidStay(30, { feeMinor: null });
  const { provider_reference: unknownOrder } = await paymentOf(unknown);
  assert.equal((await webhook(paypal.captureEvent(unknownOrder, { feeMinor: 1236 }))).status, 200);
  assert.equal(Number((await paymentOf(unknown)).provider_fee_minor), 1236);
  assert.equal((await webhook(paypal.captureEvent(unknownOrder, { feeMinor: 999 }))).status, 200);
  assert.equal(Number((await paymentOf(unknown)).provider_fee_minor), 1236, "the first known value stays");
  assert.equal((await paymentOf(unknown)).status, "succeeded");
});

test("a capture PayPal took in another currency: its fee is not kept, and its refund is left out of the history", async () => {
  const id = await holdStay(20);
  const orderId = await orderFor(id);
  paypal.nextCapture({ currency: "IDR", feeMinor: 500 });
  const res = await captureFor(id, orderId);
  assert.equal(res.json.code, "NOT_CONFIRMED", res.text);
  assert.equal((await paymentOf(id)).provider_fee_minor, null);
  const [refund] = await refundsOf(id);
  assert.deepEqual([refund.kind, refund.status, refund.currency], ["unconfirmed_payment", "succeeded", "IDR"]);
  assert.equal(await entryFor(id), undefined, "IDR cannot be added to a USD payment's amounts");
});

test("refund history: host only, a whole number of days from 1 to 365, finished refunds in that time only", async () => {
  const id = await paidStay(20, { feeMinor: 1236 });
  await cancel(guest, id);
  const unknown = await paidStay(40, { feeMinor: null });
  await cancel(guest, unknown);
  assert.equal((await history(guest)).status, 403);
  assert.equal((await history(null)).status, 401);
  for (const bad of ["?days=0", "?days=366", "?days=abc", "?days=1.5", "?days=", "?days=1&days=2"]) {
    const res = await history(host, bad);
    assert.equal(res.status, 400, `${bad}: ${res.text}`);
  }
  const week = await history(host, "?days=7");
  assert.equal(week.status, 200, week.text);
  assert.equal(week.json.days, 7);
  assert.ok(week.json.payments.some((entry) => entry.bookingId === id));
  const all = (await history(host)).json;
  assert.equal(all.days, 90);
  assert.equal(all.truncated, false);
  // Totals per currency, summed in cents by the server; unknown while any payment's loss is.
  const cents = (amount) => Math.round(amount * 100);
  const usdTotal = all.totals.find((total) => total.currency === "USD");
  assert.equal(cents(usdTotal.refunded), all.payments.reduce((sum, entry) => sum + cents(entry.refunded), 0));
  assert.equal(usdTotal.feeKept, null, "this test's second payment has no known fee");

  // A refund finished long ago is out of a short window.
  await env.pool.query("UPDATE refunds SET updated_at = NOW() - INTERVAL '10 days' WHERE booking_id = $1", [id]);
  assert.ok(!(await history(host, "?days=7")).json.payments.some((entry) => entry.bookingId === id));
  assert.ok((await history(host, "?days=30")).json.payments.some((entry) => entry.bookingId === id));

  // Not finished: not in the history (the attention list has it).
  const failing = await paidStay(30, { feeMinor: 1236 });
  paypal.nextRefund({ error: { status: 422, issue: "INSUFFICIENT_FUNDS", kind: "rejected" } });
  await cancel(guest, failing);
  assert.ok(!(await history(host)).json.payments.some((entry) => entry.bookingId === failing));
});
