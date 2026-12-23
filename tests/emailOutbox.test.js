// PLAN P4-3 (#88): booking events write their emails to email_outbox in the
// event's own transaction; lib/emailOutbox.js sends them afterwards and tries
// again when the mail provider fails. With the fake PayPal and fake mailer: no
// test reaches PayPal or sends an email.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { createFakePayPal, fakeWebhookHeaders } from "../lib/payments/fake.js";
import { createFakeMailer } from "../lib/mailer/fake.js";
import { DEFAULT_INTROS, dayText } from "../lib/mailer/bookingEmails.js";
import { VILLA_ADDRESS } from "../lib/site.js";

let env;
let server;
let outbox;
let jobs;
let mailer;
let paypal;
let host;
let secondHost;
let admin;
let guest;
let villaId;

const FRONTEND = "http://localhost:5173";

before(async () => {
  env = await startTestEnv();
  server = await import("../server.js");
  outbox = await import("../lib/emailOutbox.js");
  jobs = await import("../lib/jobs.js");
  host = await env.createUser({ role: "host" });
  secondHost = await env.createUser({ role: "host" });
  admin = await env.createUser({ role: "admin" });
  mailer = createFakeMailer();
  server.setMailer(mailer);
});
after(async () => {
  server?.setMailer(null);
  await env?.stop();
});
beforeEach(async () => {
  server.setMailer(mailer);
  // Each test reads only its own emails (the hosts get every test's).
  mailer.sent.length = 0;
  guest = await env.createUser();
  villaId = await env.seedVilla({ price: 100 });
  paypal = createFakePayPal();
  server.setPaymentAdapter(paypal);
});

const rows = async (sql, params) => (await env.pool.query(sql, params)).rows;
const outboxOf = (bookingId) => rows("SELECT * FROM email_outbox WHERE booking_id = $1 ORDER BY id", [bookingId]);
const kindsOf = async (bookingId) => (await outboxOf(bookingId)).map((row) => `${row.kind} ${row.recipient}`);
const mailTo = (address, subject) => mailer.sent.filter((mail) => mail.to === address && subject.test(mail.subject));
const bookingRow = async (id) => (await rows("SELECT * FROM bookings WHERE id = $1", [id]))[0];
const deliver = (using = mailer) => outbox.deliverDueEmails({ mailer: using, frontendOrigin: FRONTEND });
// Due now: as if its wait had passed.
const makeDue = (bookingId) => env.pool.query("UPDATE email_outbox SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE booking_id = $1", [bookingId]);

// A mail provider that refuses everything.
const downMailer = () => ({
  provider: "down",
  tries: 0,
  send: async function () {
    this.tries += 1;
    throw new Error("the provider is down");
  },
});

// A 2-night stay paid with PayPal: 274.00 USD (2 × 100 + 50 cleaning + 24 tax).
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
  await server.mailSettled();
  return { ...(await bookingRow(id)), orderId: created.json.orderId };
};
const cancel = (who, id, body = {}) => env.api(`/api/bookings/${id}/cancel`, { token: who.token, body });
const webhook = async (event) => {
  const response = await fetch(`${env.baseUrl}/api/webhooks/paypal`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...fakeWebhookHeaders() },
    body: typeof event === "string" ? event : JSON.stringify(event),
  });
  return { status: response.status, json: await response.json() };
};

test("a payment emails the guest a confirmation (price, policy, address) and a receipt, and each host (not an admin) a notice without guest details", async () => {
  const booking = await paidStay(20);
  assert.deepEqual(await kindsOf(booking.id), [
    `booking_confirmed ${guest.email}`,
    `payment_receipt ${guest.email}`,
    `host_new_booking ${host.email}`,
    `host_new_booking ${secondHost.email}`,
  ]);
  const queued = await outboxOf(booking.id);
  for (const row of queued) {
    assert.equal(row.status, "sent", row.last_error);
    assert.equal(row.attempts, 1);
    assert.ok(row.sent_at);
  }

  const [confirmation] = mailTo(guest.email, /is confirmed/);
  assert.equal(confirmation.subject, `Your stay at Villa ${villaId} is confirmed (${booking.booking_number})`);
  assert.equal(confirmation.idempotencyKey, `sentilow-email-${queued[0].id}`);
  for (const line of [
    DEFAULT_INTROS.booking_confirmed,
    `Booking number: ${booking.booking_number}`,
    `Check-in: ${dayText(daysFromNow(20))}, from 3:00 PM`,
    `Check-out: ${dayText(daysFromNow(22))}, by 11:00 AM`,
    "$100.00 x 2 nights: $200.00",
    "Cleaning fee: $50.00",
    "Tax (12%): $24.00",
    "Total (USD): $274.00",
    `- Full refund if cancelled by ${dayText(daysFromNow(6))}`,
    `- Full refund except the first night ($112.00) if cancelled by ${dayText(daysFromNow(13))}`,
    "- No refund after that",
    VILLA_ADDRESS,
    `View your booking: ${FRONTEND}/bookings/${booking.booking_number}`,
  ]) {
    assert.ok(confirmation.text.includes(line), `confirmation: ${line}\n${confirmation.text}`);
  }
  assert.match(confirmation.html, /<td[^>]*>Total \(USD\)<\/td><td[^>]*>\$274\.00<\/td>/);

  const [receipt] = mailTo(guest.email, /^Receipt/);
  const payment = (await rows("SELECT * FROM payments WHERE booking_id = $1", [booking.id]))[0];
  for (const line of [`Receipt: ${booking.booking_number}-P${payment.id}`, `Date: ${dayText(daysFromNow(0))}`, "Paid: $274.00", "Paid with: PayPal"]) {
    assert.ok(receipt.text.includes(line), `receipt: ${line}\n${receipt.text}`);
  }

  const [notice] = mailTo(host.email, /^New booking/);
  assert.ok(notice.text.includes("A booking was paid and is confirmed."));
  assert.ok(notice.text.includes(`Open the host dashboard: ${FRONTEND}/host`));
  assert.ok(!notice.text.includes(guest.email) && !notice.text.includes("Test User"), "no guest details");
  assert.equal(mailTo(secondHost.email, /^New booking/).length, 1);
  assert.equal(mailer.sent.filter((mail) => mail.to === admin.email).length, 0, "the owner's call: host accounts only");
});

test("the capture's webhook arriving after the capture call queues no second set of emails", async () => {
  const booking = await paidStay(20);
  const before = mailer.sent.length;
  const answer = await webhook(paypal.captureEvent(booking.orderId));
  assert.equal(answer.status, 200);
  await server.mailSettled();
  assert.equal((await outboxOf(booking.id)).length, 4);
  assert.equal(mailer.sent.length, before);
});

test("a guest's cancel tells the guest where the refund stands and the hosts that it was cancelled; a refund it already called sent gets no second email", async () => {
  const booking = await paidStay(20);
  const res = await cancel(guest, booking.id, { expectedRefundAmount: 274 });
  assert.equal(res.status, 200, res.text);
  assert.match(res.json.refundMessage, /has been sent/);
  await server.mailSettled();
  const queued = (await outboxOf(booking.id)).slice(4);
  assert.deepEqual(
    queued.map((row) => [row.kind, row.recipient, row.status]),
    [
      ["booking_cancelled", guest.email, "sent"],
      ["host_booking_cancelled", host.email, "sent"],
      ["host_booking_cancelled", secondHost.email, "sent"],
      ["refund_sent", guest.email, "skipped"],
    ],
  );
  assert.equal(queued[3].last_error, "the cancellation email said the refund was sent");

  const [cancelled] = mailTo(guest.email, /is cancelled$/);
  assert.equal(cancelled.subject, `Your booking ${booking.booking_number} is cancelled`);
  assert.ok(cancelled.text.includes("You cancelled this booking."));
  assert.ok(cancelled.text.includes("Your refund of $274.00 has been sent to the account you paid with. It may take a few days to show."));
  assert.equal(mailTo(guest.email, /refund .* has been sent/).length, 0);
  const [notice] = mailTo(host.email, /cancelled by the guest/);
  assert.ok(notice.text.includes("Refund: $274.00, sent"));
});

test("the cancel email says a refund PayPal refused was not sent, as the cancel's answer does", async () => {
  const booking = await paidStay(20);
  paypal.nextRefund({ error: { status: 422, issue: "REFUND_TIME_LIMIT_EXCEEDED", kind: "rejected" } });
  const res = await cancel(guest, booking.id);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.refund.status, "failed");
  assert.match(res.json.refundMessage, /could not be sent automatically/);
  await server.mailSettled();
  assert.ok(mailTo(guest.email, /is cancelled$/)[0].text.includes("Your refund of $274.00 could not be sent automatically. The host will arrange it with you."));
  assert.ok(mailTo(host.email, /cancelled by the guest/)[0].text.includes("Refund: $274.00, NOT sent (PayPal refused it)."));
  assert.ok(!(await outboxOf(booking.id)).some((row) => row.kind === "refund_sent"));
});

test("a refund that cannot go online is the host's to arrange, and an unpaid booking's cancel owes nothing", async () => {
  // Marked paid with no payment row (#8): nothing to refund through.
  const legacy = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(20), checkOut: daysFromNow(22) });
  const unpaid = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(30), checkOut: daysFromNow(31), paymentStatus: "pending" });
  assert.equal((await cancel(guest, legacy)).status, 200);
  assert.equal((await cancel(guest, unpaid)).status, 200);
  await server.mailSettled();
  const textFor = async (id, who, kind) => {
    const row = (await outboxOf(id)).find((r) => r.kind === kind && r.recipient === who.email);
    assert.equal(row.status, "sent", row.last_error);
    return row.details.rendered.text;
  };
  assert.ok((await textFor(legacy, guest, "booking_cancelled")).includes("Your refund of $274.00 cannot be sent online. The host will arrange it with you."));
  assert.ok((await textFor(legacy, host, "host_booking_cancelled")).includes("Refund: $274.00, for you to arrange (it cannot be sent online)"));
  assert.ok((await textFor(unpaid, guest, "booking_cancelled")).includes("No refund is due for this cancellation."));
  assert.ok((await textFor(unpaid, host, "host_booking_cancelled")).includes("Refund: none"));
});

test("the host's cancel emails only the guest; releasing a payment hold emails no one", async () => {
  const booking = await paidStay(20);
  const res = await cancel(host, booking.id);
  assert.equal(res.status, 200, res.text);
  await server.mailSettled();
  assert.deepEqual((await kindsOf(booking.id)).slice(4), [`booking_cancelled ${guest.email}`, `refund_sent ${guest.email}`]);
  assert.ok(mailTo(guest.email, /is cancelled$/)[0].text.includes("The host cancelled this booking."));
  assert.equal(mailTo(host.email, /cancelled by the guest/).length, 0);

  const held = await env.api("/api/bookings", {
    token: guest.token,
    body: { villaId, checkInDate: daysFromNow(30), checkOutDate: daysFromNow(32), guests: 2 },
  });
  assert.equal(held.status, 201);
  assert.equal((await cancel(guest, held.json.booking.id)).status, 200);
  await server.mailSettled();
  assert.deepEqual(await outboxOf(held.json.booking.id), []);
});

test("a refund PayPal is still processing is emailed as sent only once PayPal says it completed (invariant 7)", async () => {
  const booking = await paidStay(20);
  paypal.nextRefund({ status: "PENDING" });
  assert.equal((await cancel(guest, booking.id)).status, 200);
  await server.mailSettled();
  assert.deepEqual((await outboxOf(booking.id)).map((row) => row.kind).slice(4), ["booking_cancelled", "host_booking_cancelled", "host_booking_cancelled"]);
  assert.ok(mailTo(guest.email, /is cancelled$/)[0].text.includes("Your refund of $274.00 is being processed by PayPal."));
  assert.ok(mailTo(host.email, /cancelled by the guest/)[0].text.includes("Refund: $274.00, being processed by PayPal"));

  const [refund] = await rows("SELECT * FROM refunds WHERE booking_id = $1", [booking.id]);
  const [payment] = await rows("SELECT * FROM payments WHERE booking_id = $1", [booking.id]);
  const completed = {
    id: `WH-OK-${refund.id}`,
    event_type: "PAYMENT.CAPTURE.REFUNDED",
    resource: {
      id: refund.provider_refund_id,
      status: "COMPLETED",
      amount: { currency_code: "USD", value: "274.00" },
      links: [{ rel: "up", href: `https://api-m.sandbox.paypal.com/v2/payments/captures/${payment.provider_capture_id}` }],
    },
  };
  assert.equal((await webhook(completed)).json.outcome, "refund_completed");
  await server.mailSettled();
  const last = (await outboxOf(booking.id)).at(-1);
  assert.deepEqual([last.kind, last.status, last.details.amountMinor], ["refund_sent", "sent", 27400]);
  assert.ok(mailTo(guest.email, /refund .* has been sent/)[0].text.includes(`$274.00 for booking ${booking.booking_number} has been refunded`));
});

test("a cancel email first drawn up while PayPal processed the refund says it was sent once it was, under a new key", async () => {
  const booking = await paidStay(20);
  paypal.nextRefund({ status: "PENDING" });
  server.setMailer(downMailer());
  assert.equal((await cancel(guest, booking.id)).status, 200);
  await server.mailSettled();
  const cancelRow = async () => (await outboxOf(booking.id)).find((row) => row.kind === "booking_cancelled");
  assert.deepEqual([(await cancelRow()).status, (await cancelRow()).details.refundState], ["pending", "processing"]);

  server.setMailer(mailer);
  const [refund] = await rows("SELECT * FROM refunds WHERE booking_id = $1", [booking.id]);
  const [payment] = await rows("SELECT * FROM payments WHERE booking_id = $1", [booking.id]);
  const completed = {
    id: `WH-DONE-${refund.id}`,
    event_type: "PAYMENT.CAPTURE.REFUNDED",
    resource: {
      id: refund.provider_refund_id,
      status: "COMPLETED",
      amount: { currency_code: "USD", value: "274.00" },
      links: [{ rel: "up", href: `https://api-m.sandbox.paypal.com/v2/payments/captures/${payment.provider_capture_id}` }],
    },
  };
  assert.equal((await webhook(completed)).json.outcome, "refund_completed");
  await server.mailSettled();
  assert.equal(mailTo(guest.email, /refund .* has been sent/).length, 1, "the refund email is not held back");

  await makeDue(booking.id);
  await deliver();
  const row = await cancelRow();
  assert.deepEqual([row.status, row.details.refundState], ["sent", "sent"]);
  const [mail] = mailTo(guest.email, /is cancelled$/);
  assert.ok(mail.text.includes("Your refund of $274.00 has been sent to the account you paid with."));
  assert.ok(!mail.text.includes("being processed"));
  assert.equal(mail.idempotencyKey, `sentilow-email-${row.id}-sent`);
  assert.ok(mailTo(host.email, /cancelled by the guest/)[0].text.includes("Refund: $274.00, sent"));
});

test("a second payment for a booking already paid is refunded with an email that says the booking stands", async () => {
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
  paypal.captureBehindTheScenes(second);
  assert.equal((await webhook(paypal.captureEvent(second))).json.outcome, "booking_already_paid");
  await server.mailSettled();
  const row = (await outboxOf(id)).find((r) => r.kind === "refund_sent");
  assert.deepEqual([row.status, row.details.kind], ["sent", "unconfirmed_payment"]);
  const { booking_number: number } = await bookingRow(id);
  const [mail] = mailTo(guest.email, /refund .* has been sent/);
  assert.ok(mail.text.includes(`We received a second payment of $274.00 for booking ${number}, which was already paid. Your booking is confirmed and not affected.`));
  assert.ok(!mail.text.includes("did not confirm"));
});

test("a payment that lands after its hold was released is refunded with an email that says it confirmed nothing", async () => {
  const held = await env.api("/api/bookings", {
    token: guest.token,
    body: { villaId, checkInDate: daysFromNow(40), checkOutDate: daysFromNow(42), guests: 2 },
  });
  const id = held.json.booking.id;
  const order = (await env.api(`/api/bookings/${id}/paypal-order`, { token: guest.token, body: {} })).json.orderId;
  assert.equal((await cancel(guest, id)).status, 200);
  paypal.captureBehindTheScenes(order);
  assert.equal((await webhook(paypal.captureEvent(order))).status, 200);
  await server.mailSettled();
  const kinds = (await outboxOf(id)).map((r) => `${r.kind} ${r.status}`);
  assert.deepEqual(kinds, ["refund_sent sent"], "no confirmation, no cancellation email for a released hold");
  const { booking_number: number } = await bookingRow(id);
  const [mail] = mailTo(guest.email, /refund .* has been sent/).filter((m) => m.text.includes(number));
  assert.ok(mail.text.includes(`Your payment of $274.00 did not confirm booking ${number}, so all of it has been refunded`));
});

test("a send that fails is tried again later, then failed for the host, who can send it again", async () => {
  const down = downMailer();
  server.setMailer(down);
  const booking = await paidStay(20);
  let queued = await outboxOf(booking.id);
  assert.equal(queued.length, 4);
  for (const row of queued) {
    assert.deepEqual([row.status, row.attempts, row.last_error], ["pending", 1, "the provider is down"]);
    const wait = (new Date(row.next_attempt_at) - Date.now()) / 60000;
    assert.ok(wait > 4 && wait < 5.1, `tried again in 5 minutes, not ${wait}`);
  }
  assert.deepEqual(await deliver(down), { sent: 0, retrying: 0, failed: 0, notNeeded: 0 }, "not due yet");

  for (const [index, minutes] of outbox.EMAIL_RETRY_MINUTES.slice(1).entries()) {
    await makeDue(booking.id);
    assert.equal((await deliver(down)).retrying >= 4, true);
    for (const row of await outboxOf(booking.id)) {
      assert.equal(row.attempts, index + 2);
      const wait = (new Date(row.next_attempt_at) - Date.now()) / 60000;
      assert.ok(wait > minutes - 1 && wait < minutes + 0.1, `try ${index + 2}: again in ${minutes} minutes, not ${wait}`);
    }
  }
  await makeDue(booking.id);
  assert.equal((await deliver(down)).failed >= 4, true);
  queued = await outboxOf(booking.id);
  assert.deepEqual(queued.map((row) => [row.status, row.attempts]), [["failed", 6], ["failed", 6], ["failed", 6], ["failed", 6]]);
  await makeDue(booking.id);
  await deliver(down);
  assert.equal((await outboxOf(booking.id))[0].attempts, 6, "a failed email is not taken again");

  // The host sees them (#88); others may not.
  const listed = await env.api("/api/email-outbox/attention", { token: host.token });
  assert.equal(listed.status, 200);
  assert.equal(listed.json.mailOn, true);
  const mine = listed.json.emails.filter((email) => email.bookingId === booking.id);
  assert.deepEqual(
    mine.map((email) => [email.kind, email.toHost, email.status, email.attempts, email.lastError, email.bookingStatus]).sort(),
    [
      ["booking_confirmed", false, "failed", 6, "the provider is down", "confirmed"],
      ["host_new_booking", true, "failed", 6, "the provider is down", "confirmed"],
      ["host_new_booking", true, "failed", 6, "the provider is down", "confirmed"],
      ["payment_receipt", false, "failed", 6, "the provider is down", "confirmed"],
    ],
  );
  assert.ok(mine.every((email) => email.bookingNumber === booking.booking_number));
  assert.equal((await env.api("/api/email-outbox/attention", { token: guest.token })).status, 403);
  assert.equal((await env.api("/api/email-outbox/attention")).status, 401);

  const confirmation = queued[0];
  const retry = (who, id) => env.api(`/api/email-outbox/${id}/retry`, { token: who.token, body: {} });
  server.setMailer(null);
  assert.equal((await retry(host, confirmation.id)).status, 503, "email off");
  server.setMailer(mailer);
  assert.equal((await retry(guest, confirmation.id)).status, 403);
  assert.equal((await retry(host, "abc")).status, 400);
  assert.equal((await retry(host, 99999999)).status, 404);
  const again = await retry(host, confirmation.id);
  assert.equal(again.status, 200, again.text);
  await server.mailSettled();
  const sent = (await outboxOf(booking.id))[0];
  assert.deepEqual([sent.status, sent.attempts, sent.last_error], ["sent", 1, null]);
  assert.equal(mailTo(guest.email, /is confirmed/).length, 1);
  assert.equal(mailTo(guest.email, /is confirmed/)[0].idempotencyKey, `sentilow-email-${confirmation.id}-r1`, "a new key for the host's retry");
  assert.equal((await retry(host, confirmation.id)).status, 404, "only a failed email is sent again");
  assert.ok(!(await env.api("/api/email-outbox/attention", { token: host.token })).json.emails.some((email) => email.id === confirmation.id));
});

test("a refusal that names an address is kept for the host, and logged, without the address (#169)", async () => {
  const { hideEmailAddresses } = await import("../lib/redact.js");
  assert.equal(hideEmailAddresses("to guest@example.com failed"), "to [address] failed");
  assert.equal(hideEmailAddresses('{"to":["Jane.O+stay@mail.example.co.uk"]}'), '{"to":["[address]"]}');
  assert.equal(hideEmailAddresses("Sentilow <bookings@sentilow.test>, a@b.co"), "Sentilow <[address]>, [address]");
  assert.equal(hideEmailAddresses("Resend refused the email (HTTP 503): try later"), "Resend refused the email (HTTP 503): try later");
  assert.equal(hideEmailAddresses(""), "");
  // What Resend answers is kept (up to 300 characters, lib/mailer/resend.js),
  // and it may name who the email was for.
  const refusing = {
    provider: "refusing",
    send: async (mail) => {
      throw new Error(`Resend refused the email (HTTP 422): {"message":"${mail.to} is on the suppression list (from Sentilow <bookings@sentilow.test>)"}`);
    },
  };
  server.setMailer(refusing);
  const logged = [];
  const consoleError = console.error;
  console.error = (...args) => logged.push(args.join(" "));
  let booking;
  try {
    booking = await paidStay(20);
  } finally {
    console.error = consoleError;
    server.setMailer(mailer);
  }
  const queued = await outboxOf(booking.id);
  assert.equal(queued.length, 4);
  for (const row of queued) {
    assert.deepEqual(
      [row.status, row.attempts, row.last_error],
      ["pending", 1, 'Resend refused the email (HTTP 422): {"message":"[address] is on the suppression list (from Sentilow <[address]>)"}'],
    );
  }
  const lines = logged.filter((line) => line.includes("was not sent") && queued.some((row) => line.includes(`email ${row.id} `)));
  assert.equal(lines.length, 4, logged.join("\n"));
  for (const line of lines) assert.ok(!line.includes("@") && line.includes("[address] is on the suppression list"), line);
});

test("two deliveries at once send each email once", async () => {
  server.setMailer(downMailer());
  const first = await paidStay(20);
  const second = await paidStay(30);
  server.setMailer(mailer);
  await makeDue(first.id);
  await makeDue(second.id);
  const before = mailer.sent.length;
  const [a, b] = await Promise.all([deliver(), deliver()]);
  assert.equal(a.sent + b.sent, 8);
  const keys = mailer.sent.slice(before).map((mail) => mail.idempotencyKey);
  assert.equal(new Set(keys).size, 8);
  for (const row of [...(await outboxOf(first.id)), ...(await outboxOf(second.id))]) assert.equal(row.status, "sent");
});

test("a confirmation still waiting when the booking is cancelled is not sent (the receipt is); the host's retry of it is skipped too", async () => {
  server.setMailer(downMailer());
  const booking = await paidStay(20);
  server.setMailer(mailer);
  assert.equal((await cancel(guest, booking.id)).status, 200);
  await server.mailSettled();
  await makeDue(booking.id);
  await deliver();
  const byKind = Object.fromEntries((await outboxOf(booking.id)).map((row) => [`${row.kind} ${row.recipient}`, [row.status, row.last_error]]));
  const gone = "the booking was cancelled before this was sent";
  assert.deepEqual(byKind[`booking_confirmed ${guest.email}`], ["skipped", gone]);
  assert.deepEqual(byKind[`host_new_booking ${host.email}`], ["skipped", gone]);
  assert.deepEqual(byKind[`payment_receipt ${guest.email}`], ["sent", null]);
  assert.deepEqual(byKind[`booking_cancelled ${guest.email}`], ["sent", null]);
  assert.equal(mailTo(guest.email, /is confirmed/).length, 0);

  // A failed one the host sends again after the cancel is skipped as well.
  await env.pool.query("UPDATE email_outbox SET status = 'failed', last_error = 'x' WHERE booking_id = $1 AND kind = 'booking_confirmed'", [booking.id]);
  const listed = (await env.api("/api/email-outbox/attention", { token: host.token })).json.emails.find((e) => e.bookingId === booking.id);
  assert.equal(listed.bookingStatus, "cancelled");
  assert.equal((await env.api(`/api/email-outbox/${listed.id}/retry`, { token: host.token, body: {} })).status, 200);
  await server.mailSettled();
  assert.equal((await outboxOf(booking.id)).find((row) => row.id === listed.id).status, "skipped");
  assert.equal(mailTo(guest.email, /is confirmed/).length, 0);
});

test("each try sends the email as first drawn up, under the same key; the host's retry draws it up afresh under a new one", async () => {
  const tries = [];
  const flaky = {
    provider: "flaky",
    send: async (mail) => {
      tries.push(mail);
      throw new Error("no answer");
    },
  };
  server.setMailer(flaky);
  const booking = await paidStay(20);
  const put = (intro) => env.api("/api/email-texts/booking_confirmed", { method: "PUT", token: host.token, body: { intro } });
  try {
    assert.equal((await put("Changed after the first try.")).status, 200);
    await makeDue(booking.id);
    await deliver(flaky);
    const confirmations = tries.filter((mail) => mail.to === guest.email && /is confirmed/.test(mail.subject));
    assert.equal(confirmations.length, 2);
    assert.equal(confirmations[1].html, confirmations[0].html);
    assert.equal(confirmations[1].idempotencyKey, confirmations[0].idempotencyKey);
    assert.ok(!confirmations[1].text.includes("Changed after the first try."));

    const [row] = await outboxOf(booking.id);
    await env.pool.query("UPDATE email_outbox SET status = 'failed' WHERE id = $1", [row.id]);
    server.setMailer(mailer);
    assert.equal((await env.api(`/api/email-outbox/${row.id}/retry`, { token: host.token, body: {} })).status, 200);
    await server.mailSettled();
    const [mail] = mailTo(guest.email, /is confirmed/);
    assert.ok(mail.text.includes("Changed after the first try."));
    assert.equal(mail.idempotencyKey, `sentilow-email-${row.id}-r1`);
  } finally {
    server.setMailer(mailer);
    await put(null);
  }
});

test("an email the provider took whose sending could not be recorded is not left failed: it is sent again under the same key and recorded (#121)", async () => {
  server.setMailer(downMailer());
  const booking = await paidStay(20);
  server.setMailer(mailer);
  const [row] = await outboxOf(booking.id);
  // Its last try: the ones before failed.
  await env.pool.query("UPDATE email_outbox SET attempts = $2, next_attempt_at = NOW() - INTERVAL '1 second' WHERE id = $1", [
    row.id,
    outbox.EMAIL_RETRY_MINUTES.length,
  ]);
  // The database is lost as the email is recorded as sent.
  await env.pool.query(
    "CREATE FUNCTION test_121_lost() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'connection lost (test)'; END $$",
  );
  await env.pool.query(
    `CREATE TRIGGER test_121_lost BEFORE UPDATE ON email_outbox FOR EACH ROW
       WHEN (NEW.status = 'sent' AND OLD.id = ${Number(row.id)}) EXECUTE FUNCTION test_121_lost()`,
  );
  const logged = [];
  const consoleError = console.error;
  console.error = (...args) => logged.push(args.join(" "));
  let counts;
  try {
    counts = await deliver();
  } finally {
    console.error = consoleError;
    await env.pool.query("DROP TRIGGER test_121_lost ON email_outbox");
    await env.pool.query("DROP FUNCTION test_121_lost()");
  }
  // (Other tests' emails may be due too.)
  assert.ok(counts.retrying >= 1 && counts.failed === 0, JSON.stringify(counts));
  const key = `sentilow-email-${row.id}`;
  assert.equal(mailer.sent.filter((mail) => mail.idempotencyKey === key).length, 1, "the provider took it");
  let kept = (await outboxOf(booking.id)).find((item) => item.id === row.id);
  assert.deepEqual([kept.status, kept.last_error], ["pending", "the provider is down"], "not failed: the email went");
  const wait = (new Date(kept.next_attempt_at) - Date.now()) / 60000;
  assert.ok(wait > outbox.EMAIL_LEASE_MINUTES - 1 && wait < outbox.EMAIL_LEASE_MINUTES + 0.1, `tried again once its lease ends, not in ${wait}`);
  assert.ok(
    logged.some((line) => line.includes(`email ${row.id} `) && line.includes("could not be recorded")),
    logged.join("\n"),
  );

  // Once the lease ended: sent again under the same key (the provider sends
  // one email for a key, for a day), and recorded this time.
  await env.pool.query("UPDATE email_outbox SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE id = $1", [row.id]);
  await deliver();
  assert.equal(mailer.sent.filter((mail) => mail.idempotencyKey === key).length, 2, "the same key");
  kept = (await outboxOf(booking.id)).find((item) => item.id === row.id);
  assert.deepEqual([kept.status, kept.last_error], ["sent", null]);

  // Lost only for the first try at recording it: the second, at once, records
  // it, and the email is not sent again.
  const other = (await outboxOf(booking.id)).find((item) => item.status === "pending");
  await env.pool.query("UPDATE email_outbox SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE id = $1", [other.id]);
  await env.pool.query("CREATE SEQUENCE test_121_once");
  await env.pool.query(
    `CREATE FUNCTION test_121_once() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN IF nextval('test_121_once') = 1 THEN RAISE EXCEPTION 'connection lost (test)'; END IF; RETURN NEW; END $$`,
  );
  await env.pool.query(
    `CREATE TRIGGER test_121_once BEFORE UPDATE ON email_outbox FOR EACH ROW
       WHEN (NEW.status = 'sent' AND OLD.id = ${Number(other.id)}) EXECUTE FUNCTION test_121_once()`,
  );
  try {
    await deliver();
  } finally {
    await env.pool.query("DROP TRIGGER test_121_once ON email_outbox");
    await env.pool.query("DROP FUNCTION test_121_once()");
    await env.pool.query("DROP SEQUENCE test_121_once");
  }
  assert.equal(mailer.sent.filter((mail) => mail.idempotencyKey === `sentilow-email-${other.id}`).length, 1);
  assert.equal((await outboxOf(booking.id)).find((item) => item.id === other.id).status, "sent");
});

test("check-in reminders: once per stay, the day before check-in, not right after the confirmation, and not if cancelled before sending", async () => {
  // Each in its own villa: active stays of one villa never share a night.
  const seed = async (inDays, bookingStatus = "confirmed") =>
    env.seedBooking({
      villaId: await env.seedVilla(),
      guestId: guest.id,
      checkIn: daysFromNow(inDays),
      checkOut: daysFromNow(inDays + 1),
      bookingStatus,
    });
  const soon = await seed(1);
  const today = await seed(0);
  const later = await seed(2);
  const cancelled = await seed(1, "cancelled");
  const hold = await seed(1, "pending");
  const justBooked = await paidStay(1);
  const willCancel = await seed(1);

  const first = await outbox.runPreArrivalEmails();
  assert.ok(first.queued >= 2);
  const reminders = async (id) => (await outboxOf(id)).filter((row) => row.kind === "pre_arrival");
  for (const id of [soon, willCancel]) assert.equal((await reminders(id)).length, 1, `booking ${id}`);
  for (const id of [today, later, cancelled, hold, justBooked.id]) assert.equal((await reminders(id)).length, 0, `booking ${id}`);
  await outbox.runPreArrivalEmails();
  assert.equal((await reminders(soon)).length, 1, "once");
  // Confirmed more than a day ago: its reminder is due.
  await env.pool.query("UPDATE email_outbox SET created_at = NOW() - INTERVAL '2 days' WHERE booking_id = $1", [justBooked.id]);
  await outbox.runPreArrivalEmails();
  assert.equal((await reminders(justBooked.id)).length, 1);

  await env.pool.query("UPDATE bookings SET booking_status = 'cancelled' WHERE id = $1", [willCancel]);
  await deliver();
  const [sent] = await reminders(soon);
  assert.equal(sent.status, "sent");
  const { booking_number: number, villa_id: soonVilla } = await bookingRow(soon);
  const [mail] = mailTo(guest.email, /starts/).filter((m) => m.text.includes(number));
  assert.equal(mail.subject, `Your stay at Villa ${soonVilla} starts ${dayText(daysFromNow(1))}`);
  assert.ok(mail.text.includes(DEFAULT_INTROS.pre_arrival) && mail.text.includes(VILLA_ADDRESS));
  const [skipped] = await reminders(willCancel);
  assert.deepEqual([skipped.status, skipped.last_error], ["skipped", "the booking is cancelled"]);

  assert.ok(jobs.JOB_SCHEDULE.some((job) => job.name === "pre-arrival-emails" && job.run === outbox.runPreArrivalEmails));
  assert.ok(jobs.JOB_SCHEDULE.some((job) => job.name === "email-delivery"));
});

test("the host rewrites a guest email's opening paragraph: escaped in HTML, null brings back the default, hosts only", async () => {
  const texts = await env.api("/api/email-texts", { token: host.token });
  assert.equal(texts.status, 200);
  assert.deepEqual(
    texts.json.texts.map((t) => [t.kind, t.intro === DEFAULT_INTROS[t.kind], t.custom]),
    [
      ["booking_confirmed", true, false],
      ["payment_receipt", true, false],
      ["booking_cancelled", true, false],
      ["refund_sent", true, false],
      ["pre_arrival", true, false],
    ],
  );
  assert.equal(texts.json.maxLength, 1000);
  const put = (who, kind, body) => env.api(`/api/email-texts/${kind}`, { method: "PUT", token: who?.token, body });

  const intro = "Welcome <b>friend</b> & family!\r\nSee you soon.";
  const saved = await put(host, "booking_confirmed", { intro: `  ${intro}  ` });
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual(saved.json.text, {
    kind: "booking_confirmed",
    intro: "Welcome <b>friend</b> & family!\nSee you soon.",
    defaultIntro: DEFAULT_INTROS.booking_confirmed,
    custom: true,
  });
  const booking = await paidStay(20);
  const [mail] = mailTo(guest.email, /is confirmed/);
  assert.ok(mail.text.includes("Welcome <b>friend</b> & family!\nSee you soon."));
  assert.ok(mail.html.includes("<p>Welcome &lt;b&gt;friend&lt;/b&gt; &amp; family!<br>See you soon.</p>"));
  assert.ok(!mail.html.includes("<b>friend"));
  assert.ok(mailTo(guest.email, /^Receipt/)[0].text.includes(DEFAULT_INTROS.payment_receipt), "other emails keep theirs");
  assert.ok(booking);

  assert.equal((await put(guest, "booking_confirmed", { intro: "Hi" })).status, 403);
  assert.equal((await put(null, "booking_confirmed", { intro: "Hi" })).status, 401);
  for (const [kind, body] of [
    ["host_new_booking", { intro: "Hi" }],
    ["nope", { intro: "Hi" }],
    ["booking_confirmed", { intro: "   " }],
    ["booking_confirmed", { intro: "x".repeat(1001) }],
    ["booking_confirmed", { intro: 5 }],
    ["booking_confirmed", {}],
  ]) {
    assert.equal((await put(host, kind, body)).status, 400, `${kind} ${JSON.stringify(body).slice(0, 40)}`);
  }
  assert.equal((await put(host, "booking_confirmed", { intro: "x".repeat(1000) })).status, 200);
  const reset = await put(host, "booking_confirmed", { intro: null });
  assert.equal(reset.status, 200);
  assert.deepEqual([reset.json.text.intro, reset.json.text.custom], [DEFAULT_INTROS.booking_confirmed, false]);
  assert.equal((await env.api("/api/email-texts", { token: guest.token })).status, 403);
});

test("with email off nothing is queued, and an email that cannot be queued never undoes the payment", async () => {
  server.setMailer(null);
  const quiet = await paidStay(20);
  assert.equal(quiet.booking_status, "confirmed");
  assert.deepEqual(await outboxOf(quiet.id), []);
  assert.deepEqual(await deliver(null), { skipped: "mail off" });

  server.setMailer(mailer);
  await env.pool.query("ALTER TABLE email_outbox ADD CONSTRAINT test_refuse_all CHECK (false) NOT VALID");
  try {
    const booking = await paidStay(30);
    assert.equal(booking.booking_status, "confirmed");
    assert.equal(booking.payment_status, "paid");
    assert.deepEqual(await outboxOf(booking.id), []);
    const res = await cancel(guest, booking.id);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.refundIssued, true, "the cancel and its refund went through");
  } finally {
    await env.pool.query("ALTER TABLE email_outbox DROP CONSTRAINT test_refuse_all");
  }
});

test("a guest email is not sent once the guest's account is closed, also one taken for sending before the close or queued as it closed; the old address is not kept (#158)", async () => {
  server.setMailer(downMailer());
  const booking = await paidStay(20);
  server.setMailer(mailer);
  const closedEmail = `closed-${guest.id}@closed.invalid`;
  // The account is closed during the delivery, after the first guest email
  // went: the rest were taken with the old address, and the close's own
  // update of waiting emails did not see them (as for one committed at the
  // same moment).
  let closed = false;
  const closing = {
    provider: "fake",
    send: async (mail) => {
      await mailer.send(mail);
      if (!closed && mail.to === guest.email) {
        closed = true;
        await env.pool.query("UPDATE users SET email = $2 WHERE id = $1", [guest.id, closedEmail]);
      }
    },
  };
  await makeDue(booking.id);
  await deliver(closing);
  assert.ok(closed);
  const guestRows = (await outboxOf(booking.id)).filter((row) => ["booking_confirmed", "payment_receipt"].includes(row.kind));
  assert.equal(guestRows.length, 2);
  const aboutIt = (address) => mailer.sent.filter((mail) => mail.to === address && mail.subject.includes(booking.booking_number));
  assert.equal(aboutIt(guest.email).length, 1, "only the one sent before the close");
  assert.equal(aboutIt(closedEmail).length, 0);
  const [sent, skipped] = [guestRows.find((row) => row.status === "sent"), guestRows.find((row) => row.status !== "sent")];
  assert.ok(sent);
  assert.deepEqual([skipped.status, skipped.last_error, skipped.recipient], ["skipped", "account closed", closedEmail]);
  // The hosts' emails are not the guest's: sent.
  const hostRows = (await outboxOf(booking.id)).filter((row) => row.kind === "host_new_booking");
  assert.ok(hostRows.length > 0);
  assert.deepEqual([...new Set(hostRows.map((row) => row.status))], ["sent"]);
});

test("a guest email that would be skipped for another reason after the account closed does not keep the old address either (#158)", async () => {
  server.setMailer(downMailer());
  const booking = await paidStay(20);
  assert.equal((await cancel(guest, booking.id)).status, 200);
  await server.mailSettled();
  server.setMailer(mailer);
  const closedEmail = `closed-${guest.id}@closed.invalid`;
  // Closed as these emails were queued: the close's own update did not see
  // them. The confirmation would be skipped anyway (the stay was cancelled).
  await env.pool.query("UPDATE users SET email = $2 WHERE id = $1", [guest.id, closedEmail]);
  await makeDue(booking.id);
  await deliver();
  const guestRows = (await outboxOf(booking.id)).filter((row) => !row.kind.startsWith("host_"));
  assert.ok(guestRows.some((row) => row.kind === "booking_confirmed"));
  assert.deepEqual(
    guestRows.map((row) => [row.kind, row.status, row.last_error, row.recipient]),
    guestRows.map((row) => [row.kind, "skipped", "account closed", closedEmail]),
  );
  assert.equal(mailer.sent.filter((mail) => mail.subject.includes(booking.booking_number) && !mail.to.startsWith("host-")).length, 0);
});

test("an account closed during a delivery (the real close) gets none of the guest emails taken before it, and no row keeps the old address (#158)", async () => {
  const close = await import("../lib/accountClose.js");
  server.setMailer(downMailer());
  const booking = await paidStay(20);
  assert.equal((await cancel(guest, booking.id)).status, 200);
  await server.mailSettled();
  server.setMailer(mailer);
  const oldEmail = guest.email;
  // The guest asks for the account to be closed (the stay is cancelled and
  // refunded, so nothing stops it) while the waiting emails go out: the owner
  // closes it after the first guest email went.
  let closedAs = null;
  const closing = {
    provider: "fake",
    send: async (mail) => {
      await mailer.send(mail);
      if (!closedAs && mail.to === oldEmail) closedAs = (await close.closeGuestAccount({ email: oldEmail, userId: guest.id })).closedEmail;
    },
  };
  await makeDue(booking.id);
  await deliver(closing);
  assert.ok(closedAs, "the close went through");
  const aboutIt = (address) => mailer.sent.filter((mail) => mail.to === address && mail.subject.includes(booking.booking_number));
  assert.equal(aboutIt(oldEmail).length, 1, "only the one sent before the close");
  const all = await outboxOf(booking.id);
  assert.deepEqual(all.filter((row) => row.recipient.toLowerCase() === oldEmail.toLowerCase()), [], "no row keeps the old address");
  const guestRows = all.filter((row) => row.recipient === closedAs);
  assert.ok(guestRows.filter((row) => row.status === "skipped").length >= 2, JSON.stringify(guestRows.map((row) => [row.kind, row.status])));
  assert.deepEqual(guestRows.filter((row) => row.status === "pending"), []);
});

test("email delivery told to stop sends no more, and hands back the emails it took for the next run (#127)", async () => {
  server.setMailer(downMailer());
  const booking = await paidStay(20);
  server.setMailer(mailer);
  await makeDue(booking.id);
  const before = await outboxOf(booking.id);
  assert.ok(before.length >= 2, `${before.length} emails`);
  assert.ok(before.every((row) => row.status === "pending"));

  const stopping = new AbortController();
  const stoppingMailer = {
    provider: "fake",
    send: async (mail) => {
      stopping.abort();
      return mailer.send(mail);
    },
  };
  const counts = await outbox.deliverDueEmails({ mailer: stoppingMailer, frontendOrigin: FRONTEND, signal: stopping.signal });
  assert.equal(counts.sent, 1, JSON.stringify(counts));
  assert.equal(counts.stopped, true, JSON.stringify(counts));
  const handedBack = (await outboxOf(booking.id)).filter((row) => row.status === "pending");
  assert.ok(handedBack.length >= 1, "some are left for the next run");
  for (const row of handedBack) {
    assert.equal(row.attempts, before.find((was) => was.id === row.id).attempts, "a try that never happened is not counted");
  }

  // Due again at once: the next run sends them.
  await deliver();
  assert.deepEqual(
    (await outboxOf(booking.id)).map((row) => row.status),
    before.map(() => "sent"),
  );
});

test("emails sent after an answer stop between emails once the server is stopping, and hand back the rest (#156)", async () => {
  server.setMailer(downMailer());
  const booking = await paidStay(24);
  await makeDue(booking.id);
  const before = await outboxOf(booking.id);
  assert.ok(before.length >= 2, `${before.length} emails`);

  const stopping = await import("../services/stopping.js");
  const { deliverEmailsSoon } = await import("../services/afterAnswering.js");
  server.setMailer({
    provider: "fake",
    send: async (mail) => {
      stopping.beginStopping();
      return mailer.send(mail);
    },
  });
  try {
    deliverEmailsSoon();
    await server.mailSettled();
    const after = await outboxOf(booking.id);
    assert.equal(after.filter((row) => row.status === "sent").length, 1, "no email after the stop signal");
    const handedBack = after.filter((row) => row.status === "pending");
    assert.equal(handedBack.length, before.length - 1);
    for (const row of handedBack) {
      assert.equal(row.attempts, before.find((was) => was.id === row.id).attempts, "a try that never happened is not counted");
    }
    // While stopping, a call starts no delivery at all.
    deliverEmailsSoon();
    await server.mailSettled();
    assert.equal((await outboxOf(booking.id)).filter((row) => row.status === "sent").length, 1);
  } finally {
    stopping.resetStoppingForTests();
    server.setMailer(mailer);
  }
  await deliver();
  assert.deepEqual(
    (await outboxOf(booking.id)).map((row) => row.status),
    before.map(() => "sent"),
  );
});
