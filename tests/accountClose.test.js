// PLAN #131: closing a guest account on request. lib/accountClose.js runs on
// this test's throwaway database; scripts/close-account.mjs runs it against
// .env's database, and is run here on the throwaway one. The account is made
// anonymous, never deleted: its bookings and payments stay (001's ON DELETE
// CASCADE would take them with it).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";

let env;
let close;
let server;
let villaId;

before(async () => {
  env = await startTestEnv();
  // After startTestEnv: these load db.js, which must see the test database.
  close = await import("../lib/accountClose.js");
  server = await import("../server.js");
  villaId = await env.seedVilla();
});
after(() => env?.stop());

const row = async (sql, params) => (await env.pool.query(sql, params)).rows[0];
const count = async (sql, params) => Number((await row(sql, params)).n);
const userRow = (id) => row("SELECT * FROM users WHERE id = $1", [id]);

test("the options: --email is needed, --apply closes, nothing else is taken", () => {
  assert.deepEqual(close.parseCloseAccountArgs(["--email", "guest@example.com"]), { email: "guest@example.com", apply: false });
  assert.deepEqual(close.parseCloseAccountArgs(["--email=guest@example.com", "--apply"]), { email: "guest@example.com", apply: true });
  assert.throws(() => close.parseCloseAccountArgs([]), /--email <address> is required/);
  assert.throws(() => close.parseCloseAccountArgs(["--email"]), /--email needs a value/);
  assert.throws(() => close.parseCloseAccountArgs(["--email", "a@b.co", "--yes"]), /Unknown option --yes/);
});

test("closing a guest account clears who they are and how they sign in, and keeps their bookings and payments", async () => {
  const guest = await env.createUser({ name: "Jane Closing" });
  const past = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(-30), checkOut: daysFromNow(-28), bookingStatus: "completed" });
  await env.pool.query(
    `INSERT INTO payments (booking_id, provider, provider_reference, amount_minor, currency, status, provider_capture_id)
     VALUES ($1, 'paypal', 'ORDER-131', 27400, 'USD', 'succeeded', 'CAPTURE-131')`,
    [past],
  );
  // A Google link, open sign-in links of each kind, a review, and an email
  // still waiting to go to them.
  await env.pool.query("UPDATE users SET google_id = 'google-131' WHERE id = $1", [guest.id]);
  await env.pool.query(
    `INSERT INTO password_resets (user_id, email, token_hash, expires_at) VALUES ($1, $2, $3, NOW() + INTERVAL '1 hour')`,
    [guest.id, guest.email, "a".repeat(64)],
  );
  await env.pool.query(
    `INSERT INTO email_verifications (user_id, email, token_hash, expires_at) VALUES ($1, $2, $3, NOW() + INTERVAL '1 hour')`,
    [guest.id, guest.email, "b".repeat(64)],
  );
  await env.pool.query(
    `INSERT INTO google_sign_in_codes (user_id, code_hash, challenge, expires_at) VALUES ($1, $2, $3, NOW() + INTERVAL '1 minute')`,
    [guest.id, "c".repeat(64), "d".repeat(64)],
  );
  await env.pool.query(
    "INSERT INTO villa_reviews (villa_id, guest_id, guest_name, rating, comment) VALUES ($1, $2, 'Jane Closing', 5, 'Lovely stay')",
    [villaId, guest.id],
  );
  await env.pool.query(
    `INSERT INTO email_outbox (kind, booking_id, recipient, dedupe_key, next_attempt_at)
     VALUES ('booking_confirmed', $1, $2, $3, NOW() + INTERVAL '1 hour')`,
    [past, guest.email, `test-131:${past}`],
  );

  // The preview changes nothing.
  const report = await close.accountCloseReport({ email: guest.email.toUpperCase() });
  assert.equal(report.user.id, guest.id);
  assert.equal(report.user.name, "Jane Closing");
  assert.equal(report.bookings, 1);
  assert.equal(report.problem, null);
  assert.equal((await userRow(guest.id)).email, guest.email);

  const closed = await close.closeGuestAccount({ email: guest.email, userId: guest.id });
  assert.deepEqual(closed, {
    userId: guest.id,
    closedEmail: `closed-${guest.id}@closed.invalid`,
    bookingsKept: 1,
    linksDeleted: 3,
    emailsSkipped: 1,
    reviewsRenamed: 1,
  });
  const user = await userRow(guest.id);
  assert.equal(user.name, "Former guest");
  assert.equal(user.email, `closed-${guest.id}@closed.invalid`);
  assert.equal(user.password_hash, null);
  assert.equal(user.google_id, null);
  assert.equal(user.email_verified_at, null);
  assert.equal(user.role, "guest");
  for (const table of ["password_resets", "email_verifications", "google_sign_in_codes"]) {
    assert.equal(await count(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = $1`, [guest.id]), 0, table);
  }
  // The review stays, under the anonymous name, on the villa's public page.
  const reviews = await env.api(`/api/properties/${villaId}/reviews`);
  const review = reviews.json.reviews.find((item) => Number(item.guest_id) === guest.id);
  assert.equal(review?.guest_name, "Former guest", reviews.text);
  assert.ok(!reviews.text.includes("Jane Closing"));
  // The waiting email is not sent, and no email row keeps the address.
  const outbox = await row("SELECT status, last_error, recipient FROM email_outbox WHERE dedupe_key = $1", [`test-131:${past}`]);
  assert.deepEqual(outbox, { status: "skipped", last_error: "account closed", recipient: `closed-${guest.id}@closed.invalid` });
  assert.equal(await count("SELECT COUNT(*) AS n FROM email_outbox WHERE lower(recipient) = lower($1)", [guest.email]), 0);

  // Kept: the booking and its payment, still theirs.
  assert.equal(Number((await row("SELECT guest_id FROM bookings WHERE id = $1", [past])).guest_id), guest.id);
  assert.equal(await count("SELECT COUNT(*) AS n FROM payments WHERE booking_id = $1", [past]), 1);

  // Signed out everywhere, and no way back in.
  assert.equal((await env.api("/api/auth/me", { token: guest.token })).status, 401);
  const signIn = await env.api("/api/auth/login", { body: { email: guest.email, password: guest.password } });
  assert.equal(signIn.status, 401, signIn.text);
  // The address is free: they may make a new account with it.
  const again = await env.api("/api/auth/register", { body: { name: "Jane Again", email: guest.email, password: guest.password } });
  assert.equal(again.status, 200, again.text);
  assert.notEqual(Number(again.json.user.id), guest.id);

  // No one can make an account with a closed account's address.
  const squatter = await env.api("/api/auth/register", {
    body: { name: "Squatter", email: `closed-${guest.id + 1}@closed.invalid`, password: guest.password },
  });
  assert.equal(squatter.status, 400, squatter.text);

  // Closed once: the closed address is not an account to close again.
  await assert.rejects(close.closeGuestAccount({ email: `closed-${guest.id}@closed.invalid`, userId: guest.id }), { code: "ALREADY_CLOSED" });
});

test("an email that would go to a closed account is never sent", async () => {
  const sent = [];
  const mailer = { provider: "fake", send: async (mail) => sent.push(mail) };
  const guest = await env.createUser();
  const booking = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(-60), checkOut: daysFromNow(-58), bookingStatus: "completed" });
  await close.closeGuestAccount({ email: guest.email, userId: guest.id });
  // Queued later, from the booking that stays (its guest is the closed account).
  await env.pool.query(
    `INSERT INTO email_outbox (kind, booking_id, recipient, dedupe_key) VALUES ('booking_cancelled', $1, $2, $3)`,
    [booking, `closed-${guest.id}@closed.invalid`, `test-131-late:${booking}`],
  );
  const outbox = await import("../lib/emailOutbox.js");
  await outbox.deliverDueEmails({ mailer, frontendOrigin: "http://localhost:5173" });
  assert.equal(sent.filter((mail) => mail.to.endsWith("@closed.invalid")).length, 0);
  const late = await row("SELECT status, last_error FROM email_outbox WHERE dedupe_key = $1", [`test-131-late:${booking}`]);
  assert.deepEqual(late, { status: "skipped", last_error: "account closed" });
});

test("an email row's kept error does not keep the closed account's address (#169)", async () => {
  const guest = await env.createUser();
  const other = await env.createUser();
  const booking = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(-60), checkOut: daysFromNow(-58), bookingStatus: "completed" });
  // Kept from a refusal before addresses were taken out of it (#169).
  const refusal = (address) => `Resend refused the email (HTTP 422): {"message":"${address} is on the suppression list"}`;
  await env.pool.query(
    `INSERT INTO email_outbox (kind, booking_id, recipient, status, attempts, last_error, dedupe_key)
     VALUES ('booking_confirmed', $1, $2, 'failed', 4, $3, $4), ('booking_confirmed', $1, $5, 'failed', 4, $6, $7)`,
    [booking, guest.email.toUpperCase(), refusal(guest.email), `test-169-guest:${booking}`, other.email, refusal(other.email), `test-169-other:${booking}`],
  );
  const { closedEmail } = await close.closeGuestAccount({ email: guest.email, userId: guest.id });
  const kept = await row("SELECT recipient, status, last_error FROM email_outbox WHERE dedupe_key = $1", [`test-169-guest:${booking}`]);
  assert.deepEqual(kept, { recipient: closedEmail, status: "failed", last_error: refusal("[address]") });
  const untouched = await row("SELECT recipient, last_error FROM email_outbox WHERE dedupe_key = $1", [`test-169-other:${booking}`]);
  assert.deepEqual(untouched, { recipient: other.email, last_error: refusal(other.email) }, "another account's rows are not changed");
});

test("an account is not closed while it has a stay to come, money on its way, or is not a guest's", async () => {
  const problemOf = async (email) => (await close.accountCloseReport({ email })).problem?.code ?? null;
  const refused = (email, userId, code) => assert.rejects(close.closeGuestAccount({ email, userId }), { code });

  // A confirmed stay not over yet (in Bali), and one going on now.
  const coming = await env.createUser();
  await env.seedBooking({ villaId, guestId: coming.id, checkIn: daysFromNow(40), checkOut: daysFromNow(42) });
  assert.equal(await problemOf(coming.email), "UPCOMING_STAY");
  await refused(coming.email, coming.id, "UPCOMING_STAY");
  const staying = await env.createUser();
  await env.seedBooking({ villaId, guestId: staying.id, checkIn: daysFromNow(-1), checkOut: daysFromNow(1) });
  await refused(staying.email, staying.id, "UPCOMING_STAY");
  // Checking out today counts as over (another villa: the nights above are taken).
  const leaving = await env.createUser();
  await env.seedBooking({ villaId: await env.seedVilla(), guestId: leaving.id, checkIn: daysFromNow(-2), checkOut: daysFromNow(0) });
  assert.equal(await problemOf(leaving.email), null);

  // A live payment hold.
  const holding = await env.createUser();
  const hold = await env.api("/api/bookings", {
    token: holding.token,
    body: { villaId, checkInDate: daysFromNow(70), checkOutDate: daysFromNow(72), guests: 2 },
  });
  assert.equal(hold.status, 201, hold.text);
  await refused(holding.email, holding.id, "UPCOMING_STAY");
  // Once it has lapsed it is no stay to come.
  await env.pool.query("UPDATE bookings SET hold_expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1", [hold.json.booking.id]);
  assert.equal(await problemOf(holding.email), null);

  // A capture PayPal has not finished, and a refund not settled.
  const paying = await env.createUser();
  const lapsed = await env.seedBooking({ villaId, guestId: paying.id, checkIn: daysFromNow(-90), checkOut: daysFromNow(-88), bookingStatus: "cancelled", paymentStatus: "pending" });
  await env.pool.query(
    `INSERT INTO payments (booking_id, provider, provider_reference, amount_minor, currency, status, provider_capture_id)
     VALUES ($1, 'paypal', 'ORDER-131P', 27400, 'USD', 'pending', 'CAPTURE-131P')`,
    [lapsed],
  );
  await refused(paying.email, paying.id, "PAYMENT_IN_PROGRESS");
  const refunding = await env.createUser();
  const refunded = await env.seedBooking({ villaId, guestId: refunding.id, checkIn: daysFromNow(-120), checkOut: daysFromNow(-118), bookingStatus: "cancelled" });
  const payment = await row(
    `INSERT INTO payments (booking_id, provider, provider_reference, amount_minor, currency, status, provider_capture_id)
     VALUES ($1, 'paypal', 'ORDER-131R', 27400, 'USD', 'succeeded', 'CAPTURE-131R') RETURNING id`,
    [refunded],
  );
  await env.pool.query(
    `INSERT INTO refunds (booking_id, payment_id, kind, provider, amount_minor, currency, status)
     VALUES ($1, $2, 'cancellation', 'paypal', 27400, 'USD', 'pending')`,
    [refunded, payment.id],
  );
  await refused(refunding.email, refunding.id, "REFUND_OPEN");
  // A refund PayPal refused, with the money still owed (the host's list shows it).
  await env.pool.query("UPDATE refunds SET status = 'failed' WHERE booking_id = $1", [refunded]);
  await refused(refunding.email, refunding.id, "REFUND_OPEN");

  // Hosts and admins are not closed this way, and unknown addresses are said so.
  const host = await env.createUser({ role: "host" });
  await refused(host.email, host.id, "NOT_GUEST");
  assert.equal(await close.accountCloseReport({ email: "nobody-131@example.com" }), null);
  await refused("nobody-131@example.com", 1, "NOT_FOUND");
  // The account the owner confirmed must be the one with the address.
  const other = await env.createUser();
  await refused(other.email, coming.id, "NOT_FOUND");

  // Nothing was changed for any of them.
  for (const user of [coming, staying, holding, paying, refunding, host, other]) {
    assert.equal((await userRow(user.id)).email, user.email);
  }
});

test("a capture call PayPal did not answer stops the closing only while PayPal may still take the money", async () => {
  const problemOf = async (email) => (await close.accountCloseReport({ email })).problem?.code ?? null;
  const guest = await env.createUser();
  const lapsed = await env.seedBooking({
    villaId,
    guestId: guest.id,
    checkIn: daysFromNow(-150),
    checkOut: daysFromNow(-148),
    bookingStatus: "cancelled",
    paymentStatus: "pending",
  });
  const payment = await row(
    `INSERT INTO payments (booking_id, provider, provider_reference, amount_minor, currency, status, metadata)
     VALUES ($1, 'paypal', 'ORDER-131U', 27400, 'USD', 'pending', '{}'::jsonb) RETURNING id`,
    [lapsed],
  );
  const calledAgo = (minutes, answeredMinutesAgo = null) =>
    env.pool.query(
      `UPDATE payments SET metadata = jsonb_build_object('capture_unanswered_at', NOW() - make_interval(mins => $2))
         || CASE WHEN $3::int IS NULL THEN '{}'::jsonb
                 ELSE jsonb_build_object('capture_unanswered_checked_at', NOW() - make_interval(mins => $3::int)) END
        WHERE id = $1`,
      [payment.id, minutes, answeredMinutesAgo],
    );
  // Just called: PayPal may still finish it, answered or not.
  await calledAgo(1);
  assert.equal(await problemOf(guest.email), "PAYMENT_IN_PROGRESS");
  await calledAgo(5, 1);
  assert.equal(await problemOf(guest.email), "PAYMENT_IN_PROGRESS");
  // Later: PayPal said it took nothing, so the money is not coming.
  await calledAgo(120, 100);
  assert.equal(await problemOf(guest.email), null);
  // Still being asked about, with no answer yet.
  await calledAgo(120);
  assert.equal(await problemOf(guest.email), "PAYMENT_IN_PROGRESS");
  // Never answered in the day of asking: on the host's list, and no longer a stop.
  await calledAgo(25 * 60);
  assert.equal(await problemOf(guest.email), null);
});

test("a booking request signed in before the close makes no hold after it, and a closed account is signed out", async () => {
  const guest = await env.createUser();
  // Hold the guest's lock, as a booking or the close would, so both queue on it.
  const locker = await env.pool.connect();
  let booking;
  let closing;
  try {
    await locker.query("BEGIN");
    await locker.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`guest-holds:${guest.id}`]);
    closing = close.closeGuestAccount({ email: guest.email, userId: guest.id });
    await new Promise((resolve) => setTimeout(resolve, 500));
    booking = env.api("/api/bookings", {
      token: guest.token,
      body: { villaId, checkInDate: daysFromNow(210), checkOutDate: daysFromNow(212), guests: 2 },
    });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await locker.query("COMMIT");
  } finally {
    locker.release();
  }
  await closing;
  const res = await booking;
  assert.equal(res.status, 401, res.text);
  assert.equal(await count("SELECT COUNT(*) AS n FROM bookings WHERE guest_id = $1", [guest.id]), 0);

  // A token that still matches the account is refused once it is closed.
  const other = await env.createUser();
  await env.pool.query("UPDATE users SET email = $2 WHERE id = $1", [other.id, `closed-${other.id}@closed.invalid`]);
  assert.equal((await env.api("/api/auth/me", { token: other.token })).status, 401);
});

// The script, on this test's throwaway database: DATABASE_URL is given to it
// (it wins over .env), and db.js accepts only a local database under
// node --test, which the child inherits.
const runScript = (...args) =>
  spawnSync(process.execPath, ["scripts/close-account.mjs", ...args], {
    env: { ...process.env, DATABASE_URL: env.databaseUrl },
    input: "",
    encoding: "utf8",
    timeout: 60_000,
  });

test("a cancelled booking marked paid with no payment record (from before online payment) is told of, not a reason to refuse (#158)", async () => {
  const guest = await env.createUser({ name: "Old Paid Guest" });
  await env.seedBooking({
    villaId,
    guestId: guest.id,
    checkIn: daysFromNow(-300),
    checkOut: daysFromNow(-298),
    bookingStatus: "cancelled",
    paymentStatus: "paid",
  });
  const report = await close.accountCloseReport({ email: guest.email });
  assert.equal(report.paidWithoutRecord, 1);
  assert.equal(report.problem, null);
  const preview = runScript("--email", guest.email);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /1 cancelled booking\(s\) marked paid have no payment record/);

  // One paid online (with its payment) is not such a booking.
  const other = await env.createUser();
  const id = await env.seedBooking({ villaId, guestId: other.id, checkIn: daysFromNow(-280), checkOut: daysFromNow(-278), bookingStatus: "cancelled" });
  await env.pool.query("INSERT INTO payments (booking_id, provider, amount, amount_minor, currency, status) VALUES ($1, 'paypal', 274, 27400, 'USD', 'refunded')", [id]);
  assert.equal((await close.accountCloseReport({ email: other.email })).paidWithoutRecord, 0);
  assert.doesNotMatch(runScript("--email", other.email).stdout, /no payment record/);
});

test("the script: shows the account and changes nothing; --apply wants a person at a terminal; bad options are refused", async () => {
  const guest = await env.createUser({ name: "Script Guest" });
  await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(-200), checkOut: daysFromNow(-198), bookingStatus: "completed" });

  const preview = runScript("--email", guest.email);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /database \S+ on 127\.0\.0\.1 \(DATABASE_URL from your shell\)/);
  assert.match(preview.stdout, new RegExp(`account ${guest.id}: Script Guest <${guest.email.replace(/[.+]/g, "\\$&")}>, guest`));
  assert.match(preview.stdout, /bookings kept: 1/);
  assert.match(preview.stdout, /Nothing was changed/);

  const unattended = runScript("--email", guest.email, "--apply");
  assert.equal(unattended.status, 1);
  assert.match(unattended.stderr, /run it in PowerShell or Windows Terminal/);

  const missing = runScript("--email", "nobody-131-script@example.com");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /No account has the address nobody-131-script@example\.com/);

  const unknown = runScript("--email", guest.email, "--yes");
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown option --yes/);

  assert.equal((await userRow(guest.id)).email, guest.email);
  assert.ok(server, "the app module loaded");
});
