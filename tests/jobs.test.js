// PLAN P3-4: the server's periodic jobs (lib/jobs.js), called directly. Each
// changes only what is left to change, so two runs at once (two servers, or a
// run overlapping the next) do the work once. No test reaches PayPal: the fake
// adapter answers.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { createFakePayPal, fakeWebhookHeaders } from "../lib/payments/fake.js";
import { CAPTURE_ANSWER_WAIT_MINUTES } from "../lib/payments/timing.js";

let env;
let server;
let jobs;
let host;
let guest;
let villaId;
let paypal;

before(async () => {
  env = await startTestEnv();
  // Modules that use db.js only after startTestEnv points DATABASE_URL at the test database.
  jobs = await import("../lib/jobs.js");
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
const eventsOf = async (id) =>
  (await row("SELECT from_status, to_status, actor, reason FROM booking_events WHERE booking_id = $1 ORDER BY id", [id])).map(
    (event) => [event.from_status, event.to_status, event.actor, event.reason],
  );
const callsOf = (method) => paypal.calls.filter((call) => call.method === method);
// As if the row last changed `minutes` ago: the jobs leave fresh rows to the
// request or webhook still on its way.
const age = (table, id, minutes) =>
  env.pool.query(`UPDATE ${table} SET updated_at = NOW() - make_interval(mins => $2) WHERE id = $1`, [id, minutes]);
const lapse = (bookingId) => env.pool.query("UPDATE bookings SET hold_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1", [bookingId]);

const hold = async (who, inDays, nights = 2) => {
  const res = await env.api("/api/bookings", {
    token: who.token,
    body: { villaId, checkInDate: daysFromNow(inDays), checkOutDate: daysFromNow(inDays + nights), guests: 2 },
  });
  assert.equal(res.status, 201, res.text);
  return res.json.booking.id;
};
const order = async (who, id) => {
  const res = await env.api(`/api/bookings/${id}/paypal-order`, { token: who.token, body: {} });
  assert.equal(res.status, 201, res.text);
  return res.json.orderId;
};
const capture = (who, id, orderId) => env.api(`/api/bookings/${id}/paypal-capture`, { token: who.token, body: { orderId } });
// A 2-night stay paid with PayPal: 274.00 USD (2 × 100 + 50 cleaning + 24 tax).
const paidStay = async (inDays) => {
  const id = await hold(guest, inDays);
  const paid = await capture(guest, id, await order(guest, id));
  assert.equal(paid.json.outcome, "confirmed", paid.text);
  return id;
};
const cancel = (who, id, body = {}) => env.api(`/api/bookings/${id}/cancel`, { token: who.token, body });
const webhook = async (event) => {
  const response = await fetch(`${env.baseUrl}/api/webhooks/paypal`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...fakeWebhookHeaders() },
    body: JSON.stringify(event),
  });
  return { status: response.status, json: await response.json() };
};
// What PayPal actually gave back for a capture.
const refundedAtPayPal = (captureId) =>
  [...paypal.refunds.values()]
    .filter((refund) => refund.captureId === captureId && !["FAILED", "CANCELLED"].includes(refund.status))
    .reduce((sum, refund) => sum + refund.amountMinor, 0);

test("hold expiry: lapsed holds become cancelled once, even with two runs at once; lists show them expired until then (#43)", async () => {
  const other = await env.createUser();
  const lapsedA = await hold(guest, 20);
  const lapsedB = await hold(other, 30);
  const live = await hold(await env.createUser(), 40);
  await lapse(lapsedA);
  await lapse(lapsedB);

  // Before the job: still pending, but listed as lapsed, not as in progress.
  const mine = (await env.api("/api/bookings/me", { token: guest.token })).json.bookings;
  assert.deepEqual(mine.map((b) => [b.id, b.booking_status, b.hold_lapsed]), [[lapsedA, "pending", true]]);
  assert.ok(mine[0].hold_expires_at);
  const all = (await env.api("/api/bookings", { token: host.token })).json.bookings;
  const listed = (id) => all.find((b) => b.id === id);
  assert.equal(listed(lapsedB).hold_lapsed, true);
  assert.equal(listed(live).hold_lapsed, false);

  const runs = await Promise.all([jobs.runHoldExpiry(), jobs.runHoldExpiry()]);
  assert.equal(runs[0].cancelled + runs[1].cancelled, 2, JSON.stringify(runs));
  for (const id of [lapsedA, lapsedB]) {
    assert.equal((await bookingRow(id)).booking_status, "cancelled");
    assert.deepEqual((await eventsOf(id)).at(-1), ["pending", "cancelled", "system", "hold_lapsed"]);
    assert.equal((await eventsOf(id)).filter(([, to]) => to === "cancelled").length, 1);
  }
  assert.equal((await bookingRow(live)).booking_status, "pending");
  assert.deepEqual(await jobs.runHoldExpiry(), { cancelled: 0, guestDetailsDeleted: 0 });
  const after = (await env.api("/api/bookings/me", { token: guest.token })).json.bookings;
  assert.deepEqual(after.map((b) => [b.booking_status, b.hold_lapsed]), [["cancelled", false]]);
});

test("stay completion: a confirmed stay is completed on its checkout day in Bali (the date passed in), once", async () => {
  const otherVilla = await env.seedVilla({ price: 100 });
  const endsToday = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(-3), checkOut: daysFromNow(0) });
  const endedBefore = await env.seedBooking({ villaId: otherVilla, guestId: guest.id, checkIn: daysFromNow(-5), checkOut: daysFromNow(-2) });
  const endsTomorrow = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(0), checkOut: daysFromNow(1) });
  const cancelledPast = await env.seedBooking({
    villaId: otherVilla, guestId: guest.id, checkIn: daysFromNow(-9), checkOut: daysFromNow(-7), bookingStatus: "cancelled",
  });

  // "Today" is the parameter, not the database's date.
  assert.deepEqual(await jobs.runStayCompletion({ today: daysFromNow(-3) }), { completed: 0 });
  assert.equal((await bookingRow(endedBefore)).booking_status, "confirmed");

  const runs = await Promise.all([jobs.runStayCompletion({ today: daysFromNow(0) }), jobs.runStayCompletion({ today: daysFromNow(0) })]);
  assert.equal(runs[0].completed + runs[1].completed, 2, JSON.stringify(runs));
  for (const id of [endsToday, endedBefore]) {
    assert.equal((await bookingRow(id)).booking_status, "completed");
    assert.deepEqual((await eventsOf(id)).at(-1), ["confirmed", "completed", "system", "stay_ended"]);
  }
  assert.equal((await bookingRow(endsTomorrow)).booking_status, "confirmed");
  assert.equal((await bookingRow(cancelledPast)).booking_status, "cancelled");
  // The default is Bali's today.
  assert.deepEqual(await jobs.runStayCompletion(), { completed: 0 });
});

test("refund resend: a refund PayPal never answered is sent again after 5 minutes, with its request id, and refunded once", async () => {
  assert.deepEqual(await jobs.runRefundResend({ adapter: null }), { skipped: "payments off" });

  // No answer, and PayPal did nothing.
  const quiet = await paidStay(20);
  paypal.nextRefund({ error: { kind: "unknown" } });
  assert.equal((await cancel(guest, quiet)).json.refund.status, "pending");
  // No answer, though PayPal refunded.
  const lost = await paidStay(30);
  paypal.nextRefund({ error: { kind: "unknown" }, afterEffect: true });
  assert.equal((await cancel(guest, lost)).json.refund.status, "pending");
  const [quietRefund] = await refundsOf(quiet);
  const [lostRefund] = await refundsOf(lost);
  assert.equal(quietRefund.provider_refund_id, null);

  // Fresh: the request may still be on its way.
  assert.deepEqual(await jobs.runRefundResend({ adapter: paypal }), { sent: 0 });
  assert.equal(callsOf("refundCapture").length, 2);

  await age("refunds", quietRefund.id, 6);
  await age("refunds", lostRefund.id, 6);
  await Promise.all([jobs.runRefundResend({ adapter: paypal }), jobs.runRefundResend({ adapter: paypal })]);
  for (const [bookingId, refund] of [[quiet, quietRefund], [lost, lostRefund]]) {
    const [after] = await refundsOf(bookingId);
    assert.equal(after.status, "succeeded");
    assert.equal((await bookingRow(bookingId)).payment_status, "refunded");
    const sent = callsOf("refundCapture").filter((call) => call.requestId === `refund-${refund.id}`);
    assert.equal(sent.length, 2, "the unanswered call and one resend; the other run found it done");
    assert.equal(refundedAtPayPal((await paymentOf(bookingId)).provider_capture_id), 27400, "refunded once");
  }
  assert.deepEqual(await jobs.runRefundResend({ adapter: paypal }), { sent: 0 });
});

test("PayPal recheck: a capture PayPal left PENDING confirms the booking once PayPal says it completed", async () => {
  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: null }), { skipped: "payments off" });
  const id = await hold(guest, 20);
  const orderId = await order(guest, id);
  paypal.nextCapture({ status: "PENDING" });
  assert.equal((await capture(guest, id, orderId)).status, 202);
  const payment = await paymentOf(id);
  assert.equal(payment.status, "pending");

  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 0, refunds: 0 });
  await age("payments", payment.id, 11);
  // Still pending at PayPal: asked, nothing changes.
  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 1, refunds: 0 });
  assert.equal(callsOf("getOrderCapture").length, 1);
  assert.equal((await bookingRow(id)).booking_status, "pending");

  paypal.orders.get(orderId).capture.status = "COMPLETED";
  await Promise.all([jobs.runPayPalRecheck({ adapter: paypal }), jobs.runPayPalRecheck({ adapter: paypal })]);
  const booking = await bookingRow(id);
  assert.deepEqual([booking.booking_status, booking.payment_status], ["confirmed", "paid"]);
  assert.equal((await paymentOf(id)).status, "succeeded");
  assert.deepEqual((await eventsOf(id)).at(-1), ["pending", "confirmed", "paypal", "payment_captured"]);
  assert.equal(callsOf("captureOrder").length, 1, "never captured again");
  assert.equal((await refundsOf(id)).length, 0);
  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 0, refunds: 0 });
});

test("PayPal recheck: a capture that completes after its hold ran out is refunded in full; the booking stays cancelled", async () => {
  // The usual order: the recheck waits 10 minutes, so the 15-minute hold has
  // often run out and the hold-expiry job has cancelled the booking.
  const id = await hold(guest, 20);
  const orderId = await order(guest, id);
  paypal.nextCapture({ status: "PENDING" });
  assert.equal((await capture(guest, id, orderId)).status, 202);
  const payment = await paymentOf(id);
  await lapse(id);
  await jobs.runHoldExpiry();
  assert.equal((await bookingRow(id)).booking_status, "cancelled");

  await age("payments", payment.id, 11);
  paypal.orders.get(orderId).capture.status = "COMPLETED";
  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 1, refunds: 0 });
  const booking = await bookingRow(id);
  assert.deepEqual([booking.booking_status, booking.payment_status], ["cancelled", "refunded"]);
  const [refund] = await refundsOf(id);
  assert.deepEqual([refund.kind, refund.status, Number(refund.amount_minor)], ["unconfirmed_payment", "succeeded", 27400]);
  assert.equal(refundedAtPayPal(payment.provider_capture_id), 27400);
  assert.ok(!(await eventsOf(id)).some(([, to]) => to === "confirmed"));
  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 0, refunds: 0 });
});

test("PayPal recheck: a capture recorded for the host to check is not asked about again", async () => {
  const id = await hold(guest, 20);
  const orderId = await order(guest, id);
  // A status the server cannot act on: the host checks it in PayPal.
  paypal.nextCapture({ status: "PARTIALLY_REFUNDED" });
  await capture(guest, id, orderId);
  const payment = await paymentOf(id);
  assert.deepEqual([payment.status, payment.metadata.capture_status], ["pending", "PARTIALLY_REFUNDED"]);
  await age("payments", payment.id, 11);
  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 0, refunds: 0 });
  assert.equal(callsOf("getOrderCapture").length, 0);
});

// A capture call PayPal did not answer (#144): `took` says whether PayPal
// captured the order all the same. The capture route answers 502.
const unansweredCapture = async (took) => {
  const id = await hold(guest, 20);
  const orderId = await order(guest, id);
  paypal.nextCapture({ error: { kind: "unknown" }, afterEffect: took });
  assert.equal((await capture(guest, id, orderId)).status, 502);
  const payment = await paymentOf(id);
  assert.ok(payment.metadata.capture_unanswered_at, "the unanswered call is kept");
  assert.equal(payment.provider_capture_id, null);
  return { id, orderId, payment };
};

test("PayPal recheck: a capture call PayPal took without answering confirms the live hold; PayPal is only asked (#144)", async () => {
  const { id, payment } = await unansweredCapture(true);
  // Left alone at first: the guest's own check or the webhook may still come.
  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 0, refunds: 0 });
  assert.equal(callsOf("getOrderCapture").length, 0);

  await age("payments", payment.id, 11);
  await Promise.all([jobs.runPayPalRecheck({ adapter: paypal }), jobs.runPayPalRecheck({ adapter: paypal })]);
  const booking = await bookingRow(id);
  assert.deepEqual([booking.booking_status, booking.payment_status], ["confirmed", "paid"]);
  const settled = await paymentOf(id);
  assert.equal(settled.status, "succeeded");
  assert.ok(settled.provider_capture_id);
  assert.deepEqual((await eventsOf(id)).at(-1), ["pending", "confirmed", "paypal", "payment_captured"]);
  assert.equal(callsOf("captureOrder").length, 1, "never captured by the job");
  assert.equal((await refundsOf(id)).length, 0);
  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 0, refunds: 0 });
});

test("PayPal recheck: a payment PayPal refused once and captured again without an answer is asked about too (#159)", async () => {
  const refuse = { error: { issue: "UNPROCESSABLE_ENTITY", status: 422, kind: "rejected" } };
  const id = await hold(guest, 20);
  const orderId = await order(guest, id);
  paypal.nextCapture(refuse);
  assert.equal((await capture(guest, id, orderId)).status, 422);
  assert.equal((await paymentOf(id)).status, "failed");
  // The guest tries again; PayPal takes the money, and its answer is lost.
  paypal.nextCapture({ error: { kind: "unknown" }, afterEffect: true });
  assert.equal((await capture(guest, id, orderId)).status, 502);
  const payment = await paymentOf(id);
  assert.equal(payment.status, "pending", "waiting on PayPal again");
  assert.ok(payment.metadata.capture_unanswered_at);
  // The booking's page says it is being checked.
  const page = await env.api(`/api/bookings/by-number/${(await bookingRow(id)).booking_number}`, { token: guest.token });
  assert.equal(page.json.booking.paymentBeingChecked, true, page.text);

  await age("payments", payment.id, 11);
  await jobs.runPayPalRecheck({ adapter: paypal });
  const booking = await bookingRow(id);
  assert.deepEqual([booking.booking_status, booking.payment_status], ["confirmed", "paid"]);
  assert.equal((await paymentOf(id)).status, "succeeded");
  assert.equal((await refundsOf(id)).length, 0);
  assert.equal(callsOf("captureOrder").length, 2, "never captured by the job");

  // Refused, then declined on the next try: failed again, for the decline.
  const again = await hold(guest, 25);
  const againOrder = await order(guest, again);
  paypal.nextCapture(refuse);
  assert.equal((await capture(guest, again, againOrder)).status, 422);
  paypal.nextCapture({ error: { issue: "PAYMENT_DENIED", status: 422, kind: "declined" } });
  assert.equal((await capture(guest, again, againOrder)).json.code, "PAYMENT_DECLINED");
  const declined = await paymentOf(again);
  assert.equal(declined.status, "failed");
  assert.equal(declined.metadata.failure, "PAYMENT_DENIED");
});

test("a payment PayPal refused once is followed up whenever PayPal takes its money after all (#159)", async () => {
  const refuse = () => paypal.nextCapture({ error: { issue: "UNPROCESSABLE_ENTITY", status: 422, kind: "rejected" } });
  const refusedOnce = async (inDays) => {
    const id = await hold(guest, inDays);
    const orderId = await order(guest, id);
    refuse();
    assert.equal((await capture(guest, id, orderId)).status, 422);
    assert.equal((await paymentOf(id)).status, "failed");
    return { id, orderId };
  };
  const settledByRecheck = async (id) => {
    await age("payments", (await paymentOf(id)).id, 11);
    await jobs.runPayPalRecheck({ adapter: paypal });
    const booking = await bookingRow(id);
    assert.deepEqual([booking.booking_status, booking.payment_status], ["confirmed", "paid"]);
    assert.equal((await paymentOf(id)).status, "succeeded");
    assert.equal((await refundsOf(id)).length, 0);
  };

  // PayPal took it anyway, and its webhook says the capture is pending.
  const late = await refusedOnce(20);
  paypal.captureBehindTheScenes(late.orderId);
  paypal.orders.get(late.orderId).capture.status = "PENDING";
  const pendingEvent = JSON.parse(paypal.captureEvent(late.orderId, { type: "PAYMENT.CAPTURE.PENDING" }));
  assert.equal((await webhook(pendingEvent)).status, 200);
  const recorded = await paymentOf(late.id);
  assert.deepEqual([recorded.status, recorded.metadata.capture_status], ["pending", "PENDING"]);
  assert.ok(recorded.provider_capture_id);
  paypal.orders.get(late.orderId).capture.status = "COMPLETED";
  await settledByRecheck(late.id);

  // Captured again, PayPal says it was captured already and then cannot be
  // asked what: a call with no answer.
  const claimed = await refusedOnce(24);
  paypal.nextCapture({ error: { status: 422, issue: "ORDER_ALREADY_CAPTURED", kind: "rejected" } });
  paypal.nextGetOrderCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(guest, claimed.id, claimed.orderId)).status, 502);
  const unanswered = await paymentOf(claimed.id);
  assert.equal(unanswered.status, "pending");
  assert.ok(unanswered.metadata.capture_unanswered_at);
  paypal.captureBehindTheScenes(claimed.orderId);
  await settledByRecheck(claimed.id);

  // Refused again, and PayPal cannot be asked whether it took it: nothing
  // changes, not even the reopening.
  const refusedTwice = await refusedOnce(28);
  const attempt = (await paymentOf(refusedTwice.id)).metadata.capture_attempt;
  refuse();
  paypal.nextGetOrderCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(guest, refusedTwice.id, refusedTwice.orderId)).status, 502);
  const unchanged = await paymentOf(refusedTwice.id);
  assert.equal(unchanged.status, "failed");
  assert.equal(unchanged.metadata.capture_attempt, attempt);
  assert.equal(unchanged.metadata.capture_unanswered_at, undefined);

  // Captured again, and PayPal is processing it: in progress, as a first
  // capture would be. No second payment starts.
  const processing = await refusedOnce(32);
  paypal.nextCapture({ status: "PENDING" });
  assert.equal((await capture(guest, processing.id, processing.orderId)).status, 202);
  const inProgress = await paymentOf(processing.id);
  assert.equal(inProgress.status, "pending");
  assert.ok(inProgress.provider_capture_id);
  const another = await env.api(`/api/bookings/${processing.id}/paypal-order`, { token: guest.token, body: {} });
  assert.equal(another.json.code, "PAYMENT_IN_PROGRESS", another.text);
});

test("PayPal recheck: a capture call PayPal took without answering, found after the hold ran out, is refunded in full once (#144)", async () => {
  const { id, payment } = await unansweredCapture(true);
  await lapse(id);
  await jobs.runHoldExpiry();
  assert.equal((await bookingRow(id)).booking_status, "cancelled");

  await age("payments", payment.id, 20);
  await Promise.all([jobs.runPayPalRecheck({ adapter: paypal }), jobs.runPayPalRecheck({ adapter: paypal })]);
  const booking = await bookingRow(id);
  assert.deepEqual([booking.booking_status, booking.payment_status], ["cancelled", "refunded"]);
  const refunds = await refundsOf(id);
  assert.deepEqual(
    refunds.map((refund) => [refund.kind, refund.status, Number(refund.amount_minor)]),
    [["unconfirmed_payment", "succeeded", 27400]],
  );
  assert.equal(refundedAtPayPal((await paymentOf(id)).provider_capture_id), 27400, "refunded once");
  assert.ok(!(await eventsOf(id)).some(([, to]) => to === "confirmed"));
  assert.equal(callsOf("captureOrder").length, 1, "never captured by the job");
  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 0, refunds: 0 });
});

test("PayPal recheck: a capture call PayPal took without answering, found once the hold ran out but before it was cancelled, is refunded (#144)", async () => {
  const { id, payment } = await unansweredCapture(true);
  await lapse(id);
  await age("payments", payment.id, 20);
  await jobs.runPayPalRecheck({ adapter: paypal });
  const booking = await bookingRow(id);
  assert.notEqual(booking.booking_status, "confirmed");
  const refunds = await refundsOf(id);
  assert.deepEqual(
    refunds.map((refund) => [refund.kind, refund.status, Number(refund.amount_minor)]),
    [["unconfirmed_payment", "succeeded", 27400]],
  );
  assert.ok(!(await eventsOf(id)).some(([, to]) => to === "confirmed"));
});

test("PayPal recheck: a capture call PayPal took without answering, after another payment confirmed the booking, is the one refunded (#144)", async () => {
  // Two tabs, each with an order made before either was paid. PayPal takes
  // the first without answering; the second, captured once PayPal has had its
  // time to answer about the first (#162), confirms the booking.
  const id = await hold(guest, 20);
  const orderId = await order(guest, id);
  const second = await order(guest, id);
  assert.notEqual(second, orderId);
  paypal.nextCapture({ error: { kind: "unknown" }, afterEffect: true });
  assert.equal((await capture(guest, id, orderId)).status, 502);
  const payment = await paymentOf(id);
  assert.ok(payment.metadata.capture_unanswered_at);
  const early = await capture(guest, id, second);
  assert.deepEqual([early.status, early.json.code, early.json.orderId], [409, "PAYMENT_BEING_CHECKED", orderId], early.text);
  await env.pool.query(
    "UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_at', NOW() - make_interval(mins => $2 + 1)) WHERE id = $1",
    [payment.id, CAPTURE_ANSWER_WAIT_MINUTES],
  );
  const paid = await capture(guest, id, second);
  assert.equal(paid.json.outcome, "confirmed", paid.text);

  await age("payments", payment.id, 11);
  await jobs.runPayPalRecheck({ adapter: paypal });
  const booking = await bookingRow(id);
  assert.deepEqual([booking.booking_status, booking.payment_status], ["confirmed", "paid"]);
  const payments = await row("SELECT * FROM payments WHERE booking_id = $1 ORDER BY id", [id]);
  assert.deepEqual(payments.map((p) => p.status), ["refunded", "succeeded"], "the late capture is refunded in full");
  const [refund, ...others] = await refundsOf(id);
  assert.deepEqual(others, []);
  assert.deepEqual(
    [refund.kind, refund.status, Number(refund.payment_id), Number(refund.amount_minor)],
    ["unconfirmed_payment", "succeeded", Number(payment.id), 27400],
  );
  assert.equal(refundedAtPayPal(payments[0].provider_capture_id), 27400, "the late capture goes back");
  assert.equal(refundedAtPayPal(payments[1].provider_capture_id), 0, "the payment that confirmed the booking stays");
});

test("PayPal recheck: a capture call PayPal did not take is asked about for a day, changing nothing (#144)", async () => {
  const { id, payment } = await unansweredCapture(false);
  await age("payments", payment.id, 11);
  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 1, refunds: 0 });
  assert.equal(callsOf("getOrderCapture").length, 1);
  assert.equal(callsOf("captureOrder").length, 1, "never captured by the job");
  const booking = await bookingRow(id);
  assert.deepEqual([booking.booking_status, booking.payment_status], ["pending", "pending"]);
  const after = await paymentOf(id);
  assert.deepEqual([after.status, after.provider_capture_id], ["pending", null]);
  assert.equal((await refundsOf(id)).length, 0);

  // PayPal cannot be asked: the job notes it and goes on.
  paypal.nextGetOrderCapture({ error: { kind: "unknown" } });
  const errors = console.error;
  console.error = () => {};
  try {
    assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 0, refunds: 0 });
  } finally {
    console.error = errors;
  }

  // A day after the call, it is no longer asked about.
  await env.pool.query(
    `UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_at', NOW() - make_interval(hours => $2))
      WHERE id = $1`,
    [payment.id, jobs.UNANSWERED_CAPTURE_RECHECK_HOURS],
  );
  await age("payments", payment.id, 11);
  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 0, refunds: 0 });
  assert.equal(callsOf("getOrderCapture").length, 2);
});

test("PayPal recheck: a capture call PayPal never answered about in a day is said once and listed for the host (#148)", async () => {
  const { id, payment } = await unansweredCapture(false);
  const { booking_number: bookingNumber } = await bookingRow(id);
  const errors = console.error;
  const said = [];
  const listen = () => {
    said.length = 0;
    console.error = (...args) => said.push(args.join(" "));
  };
  const reportsOf = (paymentId) => said.filter((line) => line.includes(`payment ${paymentId} `) && line.includes("never answered"));

  // Within the day, PayPal cannot be asked: nothing is said yet.
  await age("payments", payment.id, 11);
  paypal.nextGetOrderCapture({ error: { kind: "unknown" } });
  listen();
  try {
    assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 0, refunds: 0 });
  } finally {
    console.error = errors;
  }
  assert.equal(callsOf("getOrderCapture").length, 1);
  assert.equal(reportsOf(payment.id).length, 0, said.join("\n"));

  // A day has gone by without PayPal answering once (it could not be asked).
  await env.pool.query(
    `UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_at', NOW() - make_interval(hours => $2))
      WHERE id = $1`,
    [payment.id, jobs.UNANSWERED_CAPTURE_RECHECK_HOURS],
  );
  await age("payments", payment.id, 11);
  listen();
  try {
    assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 0, refunds: 0 });
    assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 0, refunds: 0 });
  } finally {
    console.error = errors;
  }
  const reports = reportsOf(payment.id);
  assert.equal(reports.length, 1, said.join("\n"));
  assert.ok(reports[0].includes(bookingNumber) && reports[0].includes(payment.provider_reference), reports[0]);
  const listed = async () => (await env.api("/api/payments/attention", { token: host.token })).json.unansweredCaptures;
  assert.deepEqual(
    (await listed()).filter((item) => item.paymentId === payment.id).map((item) => [item.bookingNumber, item.orderId, item.amount, item.currency]),
    [[bookingNumber, payment.provider_reference, 274, "USD"]],
  );
  assert.equal((await env.api("/api/payments/attention", { token: guest.token })).status, 403);

  // One PayPal answered about during the day (no capture) is neither.
  const someone = await env.createUser();
  const otherId = await hold(someone, 40);
  const otherOrder = await order(someone, otherId);
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(someone, otherId, otherOrder)).status, 502);
  const other = await paymentOf(otherId);
  await age("payments", other.id, 11);
  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 1, refunds: 0 });
  await env.pool.query(
    `UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_at', NOW() - make_interval(hours => $2))
      WHERE id = $1`,
    [other.id, jobs.UNANSWERED_CAPTURE_RECHECK_HOURS],
  );
  await age("payments", other.id, 11);
  listen();
  try {
    assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 0, refunds: 0 });
  } finally {
    console.error = errors;
  }
  assert.equal(reportsOf(other.id).length, 0, said.join("\n"));
  assert.equal((await listed()).filter((item) => item.paymentId === other.id).length, 0);

  // PayPal's answer is about the call the job asked after: a newer capture
  // call that got no answer while PayPal was being asked is not answered by it.
  const third = await env.createUser();
  const thirdId = await hold(third, 60);
  const thirdOrder = await order(third, thirdId);
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(third, thirdId, thirdOrder)).status, 502);
  const late = await paymentOf(thirdId);
  await age("payments", late.id, 11);
  paypal.nextGetOrderCapture({
    onStart: () =>
      env.pool.query(
        `UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_at', clock_timestamp())
          WHERE id = $1`,
        [late.id],
      ),
  });
  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 1, refunds: 0 });
  assert.equal((await paymentOf(thirdId)).metadata.capture_unanswered_checked_at, undefined, "not the answer to the newer call");
  await env.pool.query(
    `UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_at', NOW() - make_interval(hours => $2))
      WHERE id = $1`,
    [late.id, jobs.UNANSWERED_CAPTURE_RECHECK_HOURS],
  );
  listen();
  try {
    assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 0, refunds: 0 });
  } finally {
    console.error = errors;
  }
  assert.equal(reportsOf(late.id).length, 1, said.join("\n"));
});

// A capture call PayPal never answered about in a day (#148), as the host's
// list shows it: the guest's capture got no answer, a day ago.
const neverAnswered = async (who, inDays) => {
  const id = await hold(who, inDays);
  const orderId = await order(who, id);
  paypal.nextCapture({ error: { kind: "unknown" } });
  assert.equal((await capture(who, id, orderId)).status, 502);
  const payment = await paymentOf(id);
  await env.pool.query(
    `UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_at', NOW() - make_interval(hours => $2, mins => $3))
      WHERE id = $1`,
    [payment.id, jobs.UNANSWERED_CAPTURE_RECHECK_HOURS, inDays],
  );
  return { id, orderId, payment };
};

test("the host takes a capture PayPal never answered about off the list once checked in PayPal; a newer call is listed again (#153)", async () => {
  const { orderId, payment } = await neverAnswered(guest, 20);
  const listed = async () =>
    (await env.api("/api/payments/attention", { token: host.token })).json.unansweredCaptures.filter((item) => item.paymentId === payment.id);
  const checked = (body, { token = host.token, id = payment.id } = {}) =>
    env.api(`/api/payments/${id}/unanswered-checked`, { token, body });
  const [shown] = await listed();
  assert.equal(shown.orderId, orderId);
  assert.equal((await env.api("/api/payments/attention", { token: host.token })).json.unansweredCapturesTruncated, false);
  assert.ok(shown.unansweredAt, "the call the host checks");

  // Only the host, for a payment that exists, with the call it was shown.
  assert.equal((await checked({ unansweredAt: shown.unansweredAt }, { token: guest.token })).status, 403);
  assert.equal((await checked({ unansweredAt: shown.unansweredAt }, { token: null })).status, 401);
  assert.equal((await checked({ unansweredAt: shown.unansweredAt }, { id: "abc" })).status, 400);
  assert.equal((await checked({})).status, 400);
  assert.equal((await checked({ unansweredAt: 5 })).status, 400);
  assert.equal((await checked({ unansweredAt: shown.unansweredAt }, { id: payment.id + 100000 })).status, 404);
  // A call other than the one shown (a newer one came since) is not taken off.
  const stale = await checked({ unansweredAt: "2026-01-01T00:00:00+08:00" });
  assert.equal(stale.status, 409, stale.text);
  assert.equal(stale.json.code, "CAPTURE_CHANGED");
  assert.equal((await listed()).length, 1);

  const done = await checked({ unansweredAt: shown.unansweredAt });
  assert.equal(done.status, 200, done.text);
  assert.deepEqual(await listed(), []);
  const kept = (await paymentOf(payment.booking_id)).metadata;
  assert.equal(kept.capture_unanswered_dismissed_for, kept.capture_unanswered_at);
  assert.equal(kept.capture_unanswered_dismissed_by, host.id);
  assert.ok(kept.capture_unanswered_dismissed_at);
  assert.equal((await paymentOf(payment.booking_id)).status, "pending", "the payment itself is left as it was");
  // Pressed twice (two tabs): the same answer.
  assert.equal((await checked({ unansweredAt: shown.unansweredAt })).status, 200);
  assert.equal((await paymentOf(payment.booking_id)).metadata.capture_unanswered_dismissed_at, kept.capture_unanswered_dismissed_at);

  // A newer capture call on the same payment that PayPal never answered
  // about either is not covered by the earlier check.
  await env.pool.query(
    `UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_at', NOW() - make_interval(hours => $2))
      WHERE id = $1`,
    [payment.id, jobs.UNANSWERED_CAPTURE_RECHECK_HOURS],
  );
  const [again] = await listed();
  assert.ok(again && again.unansweredAt !== shown.unansweredAt, "listed again for the newer call");

  // A payment that is not on the list (paid and confirmed) cannot be checked off.
  const paidId = await paidStay(40);
  const paid = await paymentOf(paidId);
  const notListed = await checked({ unansweredAt: shown.unansweredAt }, { id: paid.id });
  assert.equal(notListed.status, 409, notListed.text);
  assert.equal((await paymentOf(paidId)).metadata.capture_unanswered_dismissed_at, undefined);
});

test("a newer capture call PayPal never answered about, on a payment already told of, is told of too (#168)", async () => {
  const { payment } = await neverAnswered(guest, 24);
  const errors = console.error;
  const said = [];
  const toldOf = async () => {
    said.length = 0;
    console.error = (...args) => said.push(args.join(" "));
    try {
      await jobs.runPayPalRecheck({ adapter: paypal });
    } finally {
      console.error = errors;
    }
    return said.filter((line) => line.includes(`payment ${payment.id} `) && line.includes("never answered")).length;
  };
  assert.equal(await toldOf(), 1);
  assert.equal(await toldOf(), 0, "once for a call");
  // A newer capture call on the same payment that PayPal never answered
  // about in a day either (the host's list shows it again, #153).
  await env.pool.query(
    `UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_at', NOW() - make_interval(hours => $2))
      WHERE id = $1`,
    [payment.id, jobs.UNANSWERED_CAPTURE_RECHECK_HOURS],
  );
  assert.equal(await toldOf(), 1, "the newer call is told of");
  assert.equal(await toldOf(), 0, "once for it too");
  const kept = (await paymentOf(payment.booking_id)).metadata;
  assert.equal(kept.capture_unanswered_reported_for, kept.capture_unanswered_at);
  assert.ok(kept.capture_unanswered_reported_at);

  // A newer call that comes between the job reading the payment and noting
  // it as told of: the note is for the call the job read, so the newer one is
  // told of too.
  const db = await import("../db.js");
  const newCall = (minutes) =>
    env.pool.query(
      `UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_at', NOW() - make_interval(hours => $2, mins => $3))
        WHERE id = $1`,
      [payment.id, jobs.UNANSWERED_CAPTURE_RECHECK_HOURS, minutes],
    );
  await newCall(30);
  const [read] = (await db.unansweredCapturesNeverAnswered(jobs.UNANSWERED_CAPTURE_RECHECK_HOURS)).filter((item) => item.id === payment.id);
  assert.ok(read?.unanswered_at, "read with its call");
  await newCall(10);
  await db.noteUnansweredCaptureReported(read.id, read.unanswered_at);
  assert.equal(await toldOf(), 1, "the call that came between is told of");
  assert.equal(await toldOf(), 0);
});

test("the host's list of captures PayPal never answered about is capped, newest first (#153)", async () => {
  const db = await import("../db.js");
  const first = await neverAnswered(guest, 20);
  const second = await neverAnswered(await env.createUser(), 30);
  const ids = (captures) => captures.map((item) => item.id).filter((id) => id === first.payment.id || id === second.payment.id);
  const all = await db.getPaymentAttention();
  assert.deepEqual(ids(all.captures), [first.payment.id, second.payment.id]);
  assert.equal(all.capturesTruncated, false);
  const { captures, capturesTruncated } = await db.getPaymentAttention({ limit: 1 });
  assert.equal(captures.length, 1);
  assert.equal(capturesTruncated, true, "the host is told there are more");
  assert.equal(db.PAYMENT_ATTENTION_LIMIT, 100);
});

test("PayPal recheck: when PayPal cannot be asked, the refund stays pending and the job goes on to the next", async () => {
  const first = await paidStay(20);
  paypal.nextRefund({ status: "PENDING" });
  await cancel(guest, first);
  const second = await paidStay(30);
  paypal.nextRefund({ status: "PENDING" });
  await cancel(guest, second);
  const [firstRefund] = await refundsOf(first);
  const [secondRefund] = await refundsOf(second);
  await age("refunds", firstRefund.id, 11);
  await age("refunds", secondRefund.id, 11);
  paypal.refunds.get(`refund-${secondRefund.id}`).status = "COMPLETED";
  // The first lookup (the older refund) gets no answer.
  paypal.nextGetRefund({ error: { kind: "unknown" } });
  const errors = console.error;
  console.error = () => {};
  try {
    assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 0, refunds: 1 });
  } finally {
    console.error = errors;
  }
  assert.equal((await refundsOf(first))[0].status, "pending");
  assert.equal((await bookingRow(first)).payment_status, "paid");
  assert.equal((await refundsOf(second))[0].status, "succeeded");
});

test("PayPal recheck: a refund PayPal left PENDING is recorded as PayPal settles it: completed, or failed for the host", async () => {
  const done = await paidStay(20);
  paypal.nextRefund({ status: "PENDING" });
  await cancel(guest, done);
  const [doneRefund] = await refundsOf(done);
  assert.equal(doneRefund.status, "pending");
  assert.ok(doneRefund.provider_refund_id);

  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 0, refunds: 0 });
  await age("refunds", doneRefund.id, 11);
  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 0, refunds: 1 });
  assert.equal((await refundsOf(done))[0].status, "pending", "never succeeded while PayPal says PENDING");
  assert.equal((await bookingRow(done)).payment_status, "paid");

  paypal.refunds.get(`refund-${doneRefund.id}`).status = "COMPLETED";
  await jobs.runPayPalRecheck({ adapter: paypal });
  assert.equal((await refundsOf(done))[0].status, "succeeded");
  assert.equal((await bookingRow(done)).payment_status, "refunded");

  const given = await paidStay(30);
  paypal.nextRefund({ status: "PENDING" });
  await cancel(guest, given);
  const [givenRefund] = await refundsOf(given);
  await age("refunds", givenRefund.id, 11);
  paypal.refunds.get(`refund-${givenRefund.id}`).status = "FAILED";
  await jobs.runPayPalRecheck({ adapter: paypal });
  const [failed] = await refundsOf(given);
  assert.equal(failed.status, "failed");
  assert.match(failed.last_error, /FAILED/);
  assert.equal((await bookingRow(given)).payment_status, "paid");
  const listed = (await env.api("/api/payments/attention", { token: host.token })).json.refunds.find((entry) => entry.id === failed.id);
  assert.equal(listed.canRetry, true);
  assert.equal(callsOf("refundCapture").length, 2, "the job only asks; it never refunds again");
});

test("PayPal recheck: a dashboard refund PayPal left PENDING is settled, and the booking can then be cancelled (#77)", async () => {
  const id = await paidStay(20);
  const { provider_capture_id: captureId } = await paymentOf(id);
  paypal.nextRefund({ status: "PENDING" });
  const requestId = `dash-${captureId}`;
  const made = await paypal.refundCapture({ captureId, amountMinor: 5000, currency: "USD", requestId });
  const event = {
    id: `WH-P-${made.id}`,
    event_type: "PAYMENT.REFUND.PENDING",
    resource: {
      id: made.id,
      status: "PENDING",
      amount: { currency_code: "USD", value: "50.00" },
      links: [{ rel: "up", href: `https://api-m.sandbox.paypal.com/v2/payments/captures/${captureId}` }],
    },
  };
  assert.equal((await webhook(event)).json.outcome, "refund_not_ours");
  assert.equal((await cancel(guest, id)).json.code, "REFUND_IN_PROGRESS");

  const [external] = await refundsOf(id);
  assert.equal(external.kind, "external");
  await age("refunds", external.id, 11);
  paypal.refunds.get(requestId).status = "COMPLETED";
  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 0, refunds: 1 });
  assert.equal((await refundsOf(id))[0].status, "succeeded");
  assert.equal((await bookingRow(id)).payment_status, "partially_refunded");

  const res = await cancel(guest, id, { expectedRefundAmount: 224 });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.refund.amount, 224);
  assert.equal(refundedAtPayPal(captureId), 27400);
});

test("the schedule runs one of each job at a time, keeps going after a failure, and stops", async () => {
  let running = 0;
  let most = 0;
  let runs = 0;
  const slow = async () => {
    running += 1;
    most = Math.max(most, running);
    runs += 1;
    await new Promise((resolve) => setTimeout(resolve, 60));
    running -= 1;
    if (runs === 1) throw new Error("test: the first run fails");
    return { done: 1 };
  };
  const errors = console.error;
  console.error = () => {};
  const log = console.log;
  console.log = () => {};
  try {
    const stop = jobs.startJobSchedule({ schedule: [{ name: "test", everyMinutes: 0.0002, run: slow }], firstRunDelayMs: 0 });
    await new Promise((resolve) => setTimeout(resolve, 400));
    stop();
    const stoppedAt = runs;
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(most, 1, "never two at once");
    assert.ok(stoppedAt >= 3, `kept running after the failure (${stoppedAt} runs)`);
    assert.ok(runs <= stoppedAt + 1, "nothing new starts after stop");
  } finally {
    console.error = errors;
    console.log = log;
  }
});

test("stopping the schedule waits for the run in progress, and a run that throws at once does not stop later ones (#122)", async () => {
  const errors = console.error;
  console.error = () => {};
  const waitFor = async (check) => {
    const until = Date.now() + 5_000;
    while (!check() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));
  };
  try {
    let started = 0;
    let finish;
    const slow = () => {
      started += 1;
      return new Promise((resolve) => (finish = () => resolve({ done: 0 })));
    };
    // Every 12 ms: a timer left running would start a second run once the first ends.
    const stop = jobs.startJobSchedule({ schedule: [{ name: "slow", everyMinutes: 0.0002, run: slow }], firstRunDelayMs: 0 });
    await waitFor(() => started === 1);
    let stopped = false;
    const stopping = stop().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(stopped, false, "waits for the run in progress");
    finish();
    await stopping;
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(started, 1, "no run after stop");

    let calls = 0;
    const throwsFirst = () => {
      calls += 1;
      if (calls === 1) throw new Error("test: thrown before returning a promise");
      return { done: 0 };
    };
    const stopThrowing = jobs.startJobSchedule({ schedule: [{ name: "throws", everyMinutes: 0.0002, run: throwsFirst }], firstRunDelayMs: 0 });
    await waitFor(() => calls >= 3);
    await stopThrowing();
    assert.ok(calls >= 3, `kept running (${calls} calls)`);
  } finally {
    console.error = errors;
  }
});

test("spent link cleanup: sign-in codes and emailed links are deleted a week after they stop working, once (#96, #105)", async () => {
  const user = await env.createUser();
  let next = 0;
  const hex = () => (next += 1).toString(16).padStart(64, "0");
  // A row that was made `madeDaysAgo` and stops working `endsDaysAgo` (negative: still works).
  const add = async (table, madeDaysAgo, endsDaysAgo, used = false) => {
    const created = `NOW() - make_interval(days => ${madeDaysAgo})`;
    const expires = `NOW() - make_interval(days => ${endsDaysAgo})`;
    const usedAt = used ? created : "NULL";
    const sql =
      table === "google_sign_in_codes"
        ? `INSERT INTO google_sign_in_codes (user_id, code_hash, challenge, created_at, expires_at, used_at)
           VALUES ($1, $2, $3, ${created}, ${expires}, ${usedAt}) RETURNING id`
        : `INSERT INTO ${table} (user_id, email, token_hash, created_at, expires_at, used_at)
           VALUES ($1, $3, $2, ${created}, ${expires}, ${usedAt}) RETURNING id`;
    const params = table === "google_sign_in_codes" ? [user.id, hex(), hex()] : [user.id, hex(), user.email];
    return (await row(sql, params))[0].id;
  };
  const tables = ["google_sign_in_codes", "email_verifications", "password_resets"];
  const kept = [];
  const gone = [];
  for (const table of tables) {
    gone.push([table, await add(table, 9, 8)]);
    gone.push([table, await add(table, 30, 29, true)]);
    kept.push([table, await add(table, 7, 6)]);
    kept.push([table, await add(table, 1, -1)]);
    kept.push([table, await add(table, 1, -1, true)]);
  }

  const [first, second] = await Promise.all([jobs.runSpentLinkCleanup(), jobs.runSpentLinkCleanup()]);
  const total = (counts) => counts.googleCodes + counts.emailLinks + counts.passwordLinks;
  assert.equal(total(first) + total(second), 6, "each spent row deleted once");
  const third = await jobs.runSpentLinkCleanup();
  assert.deepEqual(third, { googleCodes: 0, emailLinks: 0, passwordLinks: 0 });
  for (const [table, id] of gone) assert.equal((await row(`SELECT id FROM ${table} WHERE id = $1`, [id])).length, 0, `${table} ${id} deleted`);
  for (const [table, id] of kept) assert.equal((await row(`SELECT id FROM ${table} WHERE id = $1`, [id])).length, 1, `${table} ${id} kept`);

  const entry = jobs.JOB_SCHEDULE.find((job) => job.name === "spent-link-cleanup");
  assert.equal(entry?.everyMinutes, 24 * 60, "runs once a day");
});

test("rate limit cleanup: security records are deleted a day after they were made, even with no new requests (#132)", async () => {
  // A record made `hoursAgo` hours ago, for a bucket no other test uses.
  const add = async (hoursAgo) =>
    (
      await row(
        `INSERT INTO rate_limit_events (bucket, subject, created_at)
         VALUES ('cleanup-132', 'someone', NOW() - make_interval(hours => $1)) RETURNING id`,
        [hoursAgo],
      )
    )[0].id;
  const gone = [await add(25), await add(24 * 30)];
  const kept = [await add(23), await add(0)];

  const [first, second] = await Promise.all([jobs.runRateLimitCleanup(), jobs.runRateLimitCleanup()]);
  assert.equal(first.deleted + second.deleted, gone.length, "each old record deleted once");
  const left = async (ids) => (await row("SELECT id FROM rate_limit_events WHERE id = ANY($1::bigint[])", [ids])).map((r) => Number(r.id));
  assert.deepEqual(await left(gone), []);
  assert.deepEqual((await left(kept)).sort((a, b) => a - b), kept.map(Number).sort((a, b) => a - b));
  assert.deepEqual(await jobs.runRateLimitCleanup(), { deleted: 0 });

  // Hourly, so a record is gone within about a day of being made (the privacy
  // policy's "normally about a day").
  const entry = jobs.JOB_SCHEDULE.find((job) => job.name === "rate-limit-cleanup");
  assert.equal(entry?.run, jobs.runRateLimitCleanup);
  assert.equal(entry?.everyMinutes, 60);
});

test("stopping the schedule tells the run in progress to stop (#127)", async () => {
  let seen = null;
  const run = ({ signal }) => {
    seen = signal;
    return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ done: 0 }), { once: true }));
  };
  const stop = jobs.startJobSchedule({ schedule: [{ name: "stoppable", everyMinutes: 60, run }], firstRunDelayMs: 0 });
  const until = Date.now() + 5_000;
  while (!seen && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(seen?.aborted, false, "running");
  await stop();
  assert.equal(seen.aborted, true);
});

test("PayPal recheck and refund resend stop between items once told to stop, and the next run goes on (#127)", async () => {
  // Two capture calls PayPal did not answer, due to be asked about.
  const unanswered = async (who, inDays) => {
    const id = await hold(who, inDays);
    const orderId = await order(who, id);
    paypal.nextCapture({ error: { kind: "unknown" } });
    assert.equal((await capture(who, id, orderId)).status, 502);
    await age("payments", (await paymentOf(id)).id, 11);
  };
  await unanswered(await env.createUser(), 20);
  await unanswered(await env.createUser(), 40);
  const stopping = new AbortController();
  paypal.nextGetOrderCapture({ onStart: () => stopping.abort() });
  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal, signal: stopping.signal }), { captures: 1, refunds: 0, stopped: true });
  assert.equal(callsOf("getOrderCapture").length, 1, "the second is left for the next run");
  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal }), { captures: 2, refunds: 0 });
  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal, signal: AbortSignal.abort() }), { captures: 0, refunds: 0, stopped: true });
  assert.equal(callsOf("getOrderCapture").length, 3);

  // Two refunds PayPal never answered, due to be sent again.
  const stays = [];
  for (const inDays of [60, 80]) {
    const who = await env.createUser();
    const id = await hold(who, inDays);
    const paid = await capture(who, id, await order(who, id));
    assert.equal(paid.json.outcome, "confirmed", paid.text);
    paypal.nextRefund({ error: { kind: "unknown" } });
    assert.equal((await cancel(who, id)).json.refund.status, "pending");
    await age("refunds", (await refundsOf(id))[0].id, 6);
    stays.push(id);
  }
  const refundCalls = () => callsOf("refundCapture").length;
  assert.equal(refundCalls(), 2);
  assert.deepEqual(await jobs.runRefundResend({ adapter: paypal, signal: AbortSignal.abort() }), { sent: 0, stopped: true });
  assert.equal(refundCalls(), 2, "nothing sent once stopped");
  const stopRefunds = new AbortController();
  const stoppingAdapter = {
    ...paypal,
    refundCapture: async (input) => {
      stopRefunds.abort();
      return paypal.refundCapture(input);
    },
  };
  assert.deepEqual(await jobs.runRefundResend({ adapter: stoppingAdapter, signal: stopRefunds.signal }), { sent: 1, stopped: true });
  const statuses = async () => Promise.all(stays.map(async (id) => (await refundsOf(id))[0].status));
  assert.deepEqual((await statuses()).sort(), ["pending", "succeeded"]);
  assert.deepEqual(await jobs.runRefundResend({ adapter: paypal }), { sent: 1 });
  assert.deepEqual(await statuses(), ["succeeded", "succeeded"]);
  assert.equal(refundCalls(), 4, "each refund sent once more");
});

test("PayPal recheck stops in its first and last lists too, and email delivery gets the stop (#127)", async () => {
  // Captures PayPal called PENDING (the first list).
  for (const inDays of [20, 40]) {
    const who = await env.createUser();
    const id = await hold(who, inDays);
    const orderId = await order(who, id);
    paypal.nextCapture({ status: "PENDING" });
    assert.equal((await capture(who, id, orderId)).status, 202);
    await age("payments", (await paymentOf(id)).id, 11);
  }
  const stopCaptures = new AbortController();
  paypal.nextGetOrderCapture({ onStart: () => stopCaptures.abort() });
  assert.deepEqual(await jobs.runPayPalRecheck({ adapter: paypal, signal: stopCaptures.signal }), { captures: 1, refunds: 0, stopped: true });
  assert.equal(callsOf("getOrderCapture").length, 1);

  // Refunds PayPal called PENDING (the last list).
  for (const inDays of [60, 80]) {
    const who = await env.createUser();
    const id = await hold(who, inDays);
    const paid = await capture(who, id, await order(who, id));
    assert.equal(paid.json.outcome, "confirmed", paid.text);
    paypal.nextRefund({ status: "PENDING" });
    assert.equal((await cancel(who, id)).json.refund.status, "pending");
    await age("refunds", (await refundsOf(id))[0].id, 11);
  }
  const stopRefunds = new AbortController();
  const stoppingAdapter = {
    ...paypal,
    getRefund: async (id) => {
      stopRefunds.abort();
      return paypal.getRefund(id);
    },
  };
  // Refunds left PENDING by earlier tests may come first: only the number of
  // lookups is certain.
  const result = await jobs.runPayPalRecheck({ adapter: stoppingAdapter, signal: stopRefunds.signal });
  assert.equal(result.stopped, true, JSON.stringify(result));
  assert.equal(callsOf("getRefund").length, 1, "one lookup, then stopped");

  // The email job passes the stop on: nothing is taken from the outbox.
  const mailer = {
    provider: "fake",
    send: async () => {
      throw new Error("test: nothing is sent once stopped");
    },
  };
  assert.deepEqual(await jobs.runEmailDelivery({ mailer, frontendOrigin: "http://localhost:5173", signal: AbortSignal.abort() }), {
    sent: 0,
    retrying: 0,
    failed: 0,
    notNeeded: 0,
    stopped: true,
  });
});
