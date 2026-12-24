// PLAN #91: the host accounts are emailed when a payment needs them, not only
// shown it on the dashboard: a refund PayPal refused, a PayPal event the site
// could not settle (a dispute, a reversal, a refund made in PayPal, a capture
// it cannot match or read) and a capture call PayPal never answered in a day.
// One email per such thing and host account; a dispute names no booking, so
// its email has none. Its own database: other files' refunds and events stay
// out. With the fake mailer: no email is sent.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { createFakeMailer } from "../lib/mailer/fake.js";

let env;
let server;
let outbox;
let jobs;
let mailer;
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
  guest = await env.createUser();
  villaId = await env.seedVilla({ price: 100 });
  mailer = createFakeMailer();
  server.setMailer(mailer);
});
after(async () => {
  server?.setMailer(null);
  await env?.stop();
});
beforeEach(async () => {
  server.setMailer(mailer);
  mailer.sent.length = 0;
  // Each test starts with nothing needing the host.
  await env.pool.query("UPDATE refunds SET status = 'succeeded' WHERE status = 'failed'");
  await env.pool.query("UPDATE webhook_events SET outcome = 'processed'");
  await env.pool.query("UPDATE payments SET status = 'failed' WHERE status = 'pending'");
  await env.pool.query("UPDATE email_outbox SET status = 'skipped' WHERE status IN ('pending', 'failed')");
});

const rows = async (sql, params) => (await env.pool.query(sql, params)).rows;
const attentionRows = () => rows("SELECT * FROM email_outbox WHERE kind = 'host_payment_attention' ORDER BY id");
const deliver = (using = mailer) => outbox.deliverDueEmails({ mailer: using, frontendOrigin: FRONTEND });
const numberOf = async (bookingId) => (await rows("SELECT booking_number FROM bookings WHERE id = $1", [bookingId]))[0].booking_number;

let nextDay = 10;
const booking = () => {
  nextDay += 3;
  return env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(nextDay), checkOut: daysFromNow(nextDay + 2) });
};
const payment = async (bookingId, { status = "succeeded", metadata = {} } = {}) =>
  (
    await rows(
      `INSERT INTO payments (booking_id, provider, provider_reference, amount, currency, status, amount_minor, provider_capture_id, metadata)
       VALUES ($1, 'paypal', $2, 274, 'USD', $3, 27400, $4, $5::jsonb) RETURNING id`,
      [bookingId, `ORDER-${randomUUID().slice(0, 8)}`, status, status === "succeeded" ? `CAP-${randomUUID().slice(0, 8)}` : null, JSON.stringify(metadata)],
    )
  )[0].id;
const refund = async (bookingId, paymentId, { status = "failed", kind = "cancellation", amountMinor = 13700 } = {}) =>
  (
    await rows(
      `INSERT INTO refunds (booking_id, payment_id, provider, kind, amount_minor, currency, status, last_error)
       VALUES ($1, $2, 'paypal', $3, $4, 'USD', $5, $6) RETURNING id`,
      [bookingId, paymentId, kind, amountMinor, status, status === "failed" ? "PayPal: FAILED" : null],
    )
  )[0].id;
const webhookEvent = async ({ type, outcome, bookingId = null, ago = "1 minute" }) =>
  (
    await rows(
      `INSERT INTO webhook_events (provider, event_id, event_type, outcome, booking_id, payload, received_at)
       VALUES ('paypal', $1, $2, $3, $4, '{}', NOW() - $5::interval) RETURNING id`,
      [`WH-${randomUUID()}`, type, outcome, bookingId, ago],
    )
  )[0].id;
// A capture call PayPal has not answered for `ago`.
const unansweredCapture = (bookingId, ago, extra = {}) =>
  env.pool
    .query("SELECT to_char((NOW() - $1::interval) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS at", [ago])
    .then(({ rows: [{ at }] }) => payment(bookingId, { status: "pending", metadata: { capture_unanswered_at: at, ...extra } }));

test("each payment that needs the host emails every host account once; what does not need them, or is old, emails no one (#91)", async () => {
  const refunded = await booking();
  const failed = await refund(refunded, await payment(refunded));
  await refund(refunded, await payment(refunded), { status: "pending", kind: "unconfirmed_payment" });
  await refund(refunded, await payment(refunded), { kind: "external" });
  const longAgo = await booking();
  await refund(longAgo, await payment(longAgo)).then((id) => env.pool.query("UPDATE refunds SET updated_at = NOW() - interval '8 days' WHERE id = $1", [id]));
  const disputed = await webhookEvent({ type: "CUSTOMER.DISPUTE.CREATED", outcome: "needs_host_attention" });
  const reversedBooking = await booking();
  await webhookEvent({ type: "PAYMENT.CAPTURE.REVERSED", outcome: "needs_host_attention", bookingId: reversedBooking });
  const strayCapture = await webhookEvent({ type: "PAYMENT.CAPTURE.COMPLETED", outcome: "payment_not_found" });
  // Told by the refund's own email, and not one to tell.
  await webhookEvent({ type: "PAYMENT.CAPTURE.REFUNDED", outcome: "refund_failed", bookingId: refunded });
  await webhookEvent({ type: "PAYMENT.CAPTURE.COMPLETED", outcome: "confirmed", bookingId: reversedBooking });
  await webhookEvent({ type: "CUSTOMER.DISPUTE.CREATED", outcome: "needs_host_attention", ago: "8 days" });
  const silent = await booking();
  await unansweredCapture(silent, "25 hours");
  await unansweredCapture(await booking(), "2 hours");
  await unansweredCapture(await booking(), "8 days");
  await unansweredCapture(await booking(), "25 hours", { capture_unanswered_dismissed_for: "x" }).then((id) =>
    env.pool.query("UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_dismissed_for', metadata->>'capture_unanswered_at') WHERE id = $1", [id]),
  );

  assert.deepEqual(await outbox.runPaymentAttentionEmails(), { queued: 10 }, "5 things × 2 host accounts");
  const queued = await attentionRows();
  assert.deepEqual([...new Set(queued.map((row) => row.recipient))].sort(), [host.email, secondHost.email].sort(), "hosts only");
  assert.ok(!queued.some((row) => [admin.email, guest.email].includes(row.recipient)));
  const byItem = Object.groupBy(queued, (row) => row.details.item);
  assert.deepEqual(Object.keys(byItem).sort(), ["event", "refund_failed", "unanswered_capture"]);
  assert.equal(byItem.event.length, 6);
  assert.deepEqual(
    queued.filter((row) => row.booking_id === null).map((row) => row.details.eventType).sort(),
    ["CUSTOMER.DISPUTE.CREATED", "CUSTOMER.DISPUTE.CREATED", "PAYMENT.CAPTURE.COMPLETED", "PAYMENT.CAPTURE.COMPLETED"],
    "a dispute and a capture that match no booking",
  );
  assert.deepEqual(await outbox.runPaymentAttentionEmails(), { queued: 0 }, "once");
  const first = await deliver();
  assert.equal(first.sent, 10, JSON.stringify(first));

  // The host sent the refund again, and PayPal refused it again: a new email.
  await env.pool.query("UPDATE refunds SET attempt = attempt + 1, updated_at = NOW() WHERE id = $1", [failed]);
  assert.deepEqual(await outbox.runPaymentAttentionEmails(), { queued: 2 });
  const second = await deliver();
  assert.equal(second.sent, 2, JSON.stringify(second));
  const toHost = mailer.sent.filter((mail) => mail.to === host.email);
  assert.equal(toHost.length, 6);
  const refundNumber = await numberOf(refunded);
  const refundMails = toHost.filter((mail) => mail.subject === `A refund for booking ${refundNumber} failed`);
  assert.equal(refundMails.length, 2);
  assert.ok(refundMails[0].text.includes("PayPal did not complete the refund of $137.00 for booking " + refundNumber));
  assert.ok(refundMails[0].text.includes(`${FRONTEND}/host`));
  const dispute = toHost.find((mail) => mail.subject === "Check PayPal: a dispute");
  assert.ok(dispute, toHost.map((mail) => mail.subject).join("\n"));
  assert.ok(dispute.text.includes("CUSTOMER.DISPUTE.CREATED") && !/booking/i.test(dispute.text.replace(/host dashboard/g, "")), dispute.text);
  const reversedNumber = await numberOf(reversedBooking);
  assert.ok(toHost.some((mail) => mail.subject === `Check PayPal: a payment for booking ${reversedNumber} was reversed`));
  assert.ok(toHost.some((mail) => mail.subject === "Check PayPal: a payment that matches no booking"));
  const silentNumber = await numberOf(silent);
  const capture = toHost.find((mail) => mail.subject === `Check PayPal: no answer about a payment for booking ${silentNumber}`);
  assert.ok(capture && capture.text.includes("$274.00") && capture.text.includes("The money may have been taken."), capture?.text);
  for (const mail of toHost) assert.ok(!mail.text.includes(guest.email) && !mail.html.includes(guest.email), "nothing about the guest");
  assert.ok(disputed && strayCapture);
});

test("with email off nothing is queued; an email that failed, with or without a booking, is listed for the host and sent again (#91)", async () => {
  await webhookEvent({ type: "CUSTOMER.DISPUTE.CREATED", outcome: "needs_host_attention" });
  server.setMailer(null);
  assert.deepEqual(await outbox.runPaymentAttentionEmails(), { queued: 0 });
  assert.equal((await rows("SELECT 1 FROM email_outbox WHERE kind = 'host_payment_attention' AND status = 'pending'")).length, 0);
  server.setMailer(mailer);
  assert.deepEqual(await outbox.runPaymentAttentionEmails(), { queued: 2 });
  const [dispute] = (await attentionRows()).filter((row) => row.status === "pending" && row.recipient === host.email);
  await env.pool.query("UPDATE email_outbox SET status = 'failed', attempts = 6, last_error = 'the provider is down' WHERE id = $1", [dispute.id]);

  const listed = await env.api("/api/email-outbox/attention", { token: host.token });
  assert.equal(listed.status, 200, listed.text);
  const item = listed.json.emails.find((email) => email.id === Number(dispute.id) || email.id === dispute.id);
  assert.ok(item, listed.text);
  assert.deepEqual([item.kind, item.toHost, item.bookingId, item.bookingNumber], ["host_payment_attention", true, null, null]);
  const retried = await env.api(`/api/email-outbox/${dispute.id}/retry`, { method: "POST", token: host.token });
  assert.equal(retried.status, 200, retried.text);
  await server.mailSettled();
  await deliver();
  assert.equal((await rows("SELECT status FROM email_outbox WHERE id = $1", [dispute.id]))[0].status, "sent");
  assert.ok(mailer.sent.some((mail) => mail.to === host.email && mail.subject === "Check PayPal: a dispute"));
});

test("what the host no longer needs to act on emails no one: a refund since made in PayPal, another provider's; one queued is skipped once retried or checked, and tells what is owed when sent (#91)", async () => {
  const madeInPayPal = await booking();
  const madePayment = await payment(madeInPayPal);
  await refund(madeInPayPal, madePayment);
  await refund(madeInPayPal, madePayment, { status: "succeeded", kind: "external", amountMinor: 13700 });
  const otherProvider = await booking();
  await rows(
    `INSERT INTO refunds (booking_id, payment_id, provider, kind, amount_minor, currency, status, last_error)
     VALUES ($1, $2, 'xendit', 'cancellation', 13700, 'USD', 'failed', 'no adapter')`,
    [otherProvider, await payment(otherProvider)],
  );
  const partly = await booking();
  const partlyPayment = await payment(partly);
  await refund(partly, partlyPayment);
  await refund(partly, partlyPayment, { status: "succeeded", kind: "external", amountMinor: 5000 });
  const retried = await booking();
  const retriedRefund = await refund(retried, await payment(retried));
  const checked = await unansweredCapture(await booking(), "25 hours");
  const again = await booking();
  const againRefund = await refund(again, await payment(again));
  const covered = await booking();
  const coveredPayment = await payment(covered);
  await refund(covered, coveredPayment);
  const answered = await unansweredCapture(await booking(), "25 hours");
  const recalled = await unansweredCapture(await booking(), "25 hours");
  // The host refunded it in PayPal and PayPal is still at it: the dashboard
  // says to wait, and so does the email.
  const processing = await booking();
  const processingPayment = await payment(processing);
  await refund(processing, processingPayment);
  await refund(processing, processingPayment, { status: "pending", kind: "external", amountMinor: 13700 });
  const processingLater = await booking();
  const processingLaterPayment = await payment(processingLater);
  await refund(processingLater, processingLaterPayment);
  const kept = await booking();
  await refund(kept, await payment(kept));

  assert.deepEqual(await outbox.runPaymentAttentionEmails(), { queued: 18 }, "9 things × 2 host accounts");
  const queued = (await attentionRows()).filter((row) => row.status === "pending");
  assert.deepEqual(
    queued.filter((row) => row.details.item === "refund_failed").map((row) => [row.booking_id, row.details.amountMinor]).sort(),
    [
      [partly, 8700],
      [partly, 8700],
      [retried, 13700],
      [retried, 13700],
      [again, 13700],
      [again, 13700],
      [covered, 13700],
      [covered, 13700],
      [processingLater, 13700],
      [processingLater, 13700],
      [kept, 13700],
      [kept, 13700],
    ].sort(),
    "what is still owed",
  );

  // Drawn up once already (a send that failed): one at the amount still owed
  // when it goes out, sent as drawn up; one at $87, before $20 more was
  // refunded in PayPal, drawn up again.
  const drawnUp = (bookingId, subject, owed) =>
    env.pool.query(
      `UPDATE email_outbox SET details = details || jsonb_build_object('rendered', jsonb_build_object('subject', $2::text, 'text', 'x', 'html', 'x'), 'refundState', $3::text)
        WHERE kind = 'host_payment_attention' AND booking_id = $1 AND status = 'pending'`,
      [bookingId, subject, owed],
    );
  await drawnUp(kept, "kept as drawn up", "owed-13700");
  await drawnUp(partly, "drawn up at $87", "owed-8700");

  // Before they go out: another host retried one refund (PayPal is working on
  // it), checked the capture, and refunded more of the other in PayPal. The
  // retried refund's emails were drawn up once already (a send that failed).
  await env.pool.query("UPDATE refunds SET status = 'pending', attempt = attempt + 1 WHERE id = $1", [retriedRefund]);
  await env.pool.query(
    "UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_dismissed_for', metadata->>'capture_unanswered_at') WHERE id = $1",
    [checked],
  );
  await refund(partly, partlyPayment, { status: "succeeded", kind: "external", amountMinor: 2000 });
  // The host retried another and PayPal refused it again (its new attempt is
  // told by its own email), and made a third in PayPal. PayPal answered about
  // one capture call, and the site called again for the other.
  await env.pool.query("UPDATE refunds SET attempt = attempt + 1 WHERE id = $1", [againRefund]);
  await refund(covered, coveredPayment, { status: "succeeded", kind: "external", amountMinor: 13700 });
  await env.pool.query("UPDATE payments SET status = 'succeeded', provider_capture_id = 'CAP-LATE' WHERE id = $1", [answered]);
  await refund(processingLater, processingLaterPayment, { status: "pending", kind: "external", amountMinor: 5000 });
  await env.pool.query(
    "UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_at', to_char((NOW() - interval '24 hours 30 minutes') AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')) WHERE id = $1",
    [recalled],
  );
  await env.pool.query(
    `UPDATE email_outbox SET details = details || '{"rendered": {"subject": "drawn up before", "text": "x", "html": "x"}}'::jsonb
      WHERE kind = 'host_payment_attention' AND booking_id = $1`,
    [retried],
  );

  const result = await deliver();
  assert.equal(result.sent, 4, JSON.stringify(result));
  const queuedIds = queued.map((row) => row.id);
  const after = (await attentionRows()).filter((row) => queuedIds.includes(row.id));
  assert.deepEqual(
    after.filter((row) => row.status === "skipped").map((row) => row.booking_id).sort(),
    queued.filter((row) => ![partly, kept].includes(row.booking_id)).map((row) => row.booking_id).sort(),
    "the rest no longer need the host",
  );
  assert.ok(!mailer.sent.some((mail) => ["drawn up before", "drawn up at $87"].includes(mail.subject)));
  assert.equal(mailer.sent.filter((mail) => mail.subject === "kept as drawn up").length, 2);
  const partlyNumber = await numberOf(partly);
  const told = mailer.sent.filter((mail) => mail.subject === `A refund for booking ${partlyNumber} failed`);
  assert.equal(told.length, 2);
  assert.ok(told[0].text.includes(`PayPal did not complete the refund of $67.00 for booking ${partlyNumber}.`), told[0].text);
  assert.ok(told[0].text.includes("Every host account gets this email."));
  assert.ok(told.every((mail) => mail.idempotencyKey.endsWith("-owed-6700")), told.map((mail) => mail.idempotencyKey).join());
});

test("the job runs with the others (#91)", () => {
  assert.ok(jobs.JOB_SCHEDULE.some((job) => job.name === "payment-attention-emails" && job.run === outbox.runPaymentAttentionEmails));
});
