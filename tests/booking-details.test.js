// PLAN P4-2: a booking's own page, and finding it without signing in.
//   - booking numbers cannot be guessed (crypto random, not the clock);
//   - the hold keeps the price breakdown it was sold with (#62);
//   - GET /api/bookings/by-number/:n shows a booking to its guest or the host
//     (anyone else: 404, as for no booking);
//   - POST /api/booking-lookup (booking number + email) emails a link and
//     answers the same whether or not they match; rate limited;
//   - POST /api/booking-access opens the link once, before it expires, and
//     gives a view token for GET /api/booking-view (an hour, that booking only).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import jwt from "jsonwebtoken";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { newBookingNumber, BOOKING_NUMBER_PATTERN } from "../lib/bookingNumber.js";
import { devLocalMailEnv, MAIL_KEY_NAMES, mailSettings } from "../lib/mailer/config.js";
import { createResendMailer } from "../lib/mailer/resend.js";
import { bookingAccessEmail } from "../lib/mailer/templates.js";

let env;
let server;
let fakeMailer;
let villaId;

before(async () => {
  env = await startTestEnv();
  server = await import("../server.js");
  const { createFakeMailer } = await import("../lib/mailer/fake.js");
  fakeMailer = createFakeMailer();
  server.setMailer(fakeMailer);
  villaId = await env.seedVilla({ price: 100, capacity: 4 });
});
after(() => env?.stop());

// The email goes out after the answer; mailSettled waits for it.
const lookup = async (body, address = env.newClientAddress()) => {
  const res = await env.api("/api/booking-lookup", { body, headers: { "X-Forwarded-For": address } });
  await server.mailSettled();
  return res;
};

// The token in the link of the last email (after "#", so it never reaches a
// server log or a Referer header).
const lastLinkToken = () => {
  const mail = fakeMailer.sent.at(-1);
  const match = mail.text.match(/\/bookings\/access#([A-Za-z0-9_-]+)/);
  assert.ok(match, "the email has the link");
  return match[1];
};

test("booking numbers are random and cannot be read off the clock", () => {
  const numbers = new Set(Array.from({ length: 2000 }, () => newBookingNumber()));
  assert.equal(numbers.size, 2000);
  for (const number of numbers) assert.match(number, BOOKING_NUMBER_PATTERN);
  // Two made in the same millisecond share nothing that tells one from the other.
  const fixed = () => Buffer.alloc(8, 0xab);
  assert.equal(newBookingNumber(fixed), newBookingNumber(fixed), "comes only from the random bytes");
});

test("a hold gets a random number and keeps the breakdown it was priced with (#62)", async () => {
  const guest = await env.createUser();
  const res = await env.api("/api/bookings", {
    token: guest.token,
    body: { villaId, checkInDate: daysFromNow(40), checkOutDate: daysFromNow(43), guests: 2 },
  });
  assert.equal(res.status, 201, res.text);
  assert.match(res.json.booking.booking_number, BOOKING_NUMBER_PATTERN);
  const { rows } = await env.pool.query("SELECT price_breakdown, total_amount FROM bookings WHERE id = $1", [res.json.booking.id]);
  assert.deepEqual(rows[0].price_breakdown, res.json.priceBreakdown);
  assert.equal(rows[0].price_breakdown.totalAmount, Number(rows[0].total_amount));
  assert.equal(rows[0].price_breakdown.nightly.length, 3);
  assert.equal(res.json.booking.price_breakdown, undefined, "the hold itself is as before");
  assert.equal(res.json.booking.cancellation_policy, undefined);

  // The payment page reads the hold's own quote and policy (#71), as the
  // quote showed them.
  const quote = await env.api("/api/quotes", {
    body: { villaId, checkInDate: daysFromNow(40), checkOutDate: daysFromNow(43), guests: 2 },
  });
  assert.deepEqual(res.json.cancellationPolicy, quote.json.quote.cancellationPolicy);
  const read = await env.api(`/api/bookings/${res.json.booking.id}`, { token: guest.token });
  assert.deepEqual(read.json.booking.price_breakdown, res.json.priceBreakdown);
  assert.deepEqual(read.json.booking.cancellation_policy, quote.json.quote.cancellationPolicy);
  // What the payment page compares when it holds the stay again: the terms as
  // stored, the same from either answer.
  assert.deepEqual(read.json.booking.cancellation_terms, res.json.cancellationTerms);
  assert.ok(res.json.cancellationTerms.policy.tiers.length > 0);

  // Asked for again, the same hold comes back with the quote it kept, even
  // after the host changes the policy.
  await env.pool.query(
    `UPDATE properties SET cancellation_policy = '{"tiers":[{"daysBefore":3,"refundRate":0.5}]}'::jsonb WHERE villa_id = $1`,
    [villaId],
  );
  const again = await env.api("/api/bookings", {
    token: guest.token,
    body: { villaId, checkInDate: daysFromNow(40), checkOutDate: daysFromNow(43), guests: 2 },
  });
  assert.equal(again.status, 201, "a different policy is a new hold");
  assert.notEqual(again.json.booking.id, res.json.booking.id);
  assert.deepEqual(again.json.cancellationPolicy.tiers.map((tier) => tier.refundRate), [0.5]);
  const reused = await env.api("/api/bookings", {
    token: guest.token,
    body: { villaId, checkInDate: daysFromNow(40), checkOutDate: daysFromNow(43), guests: 2 },
  });
  assert.equal(reused.status, 200);
  assert.equal(reused.json.booking.id, again.json.booking.id);
  assert.deepEqual(reused.json.cancellationPolicy, again.json.cancellationPolicy);
  assert.notDeepEqual(again.json.cancellationTerms, res.json.cancellationTerms, "the payment page sees the change");
  assert.deepEqual(reused.json.cancellationTerms, again.json.cancellationTerms);
  const kept = await env.pool.query("SELECT price_breakdown FROM bookings WHERE id = $1", [again.json.booking.id]);
  assert.deepEqual(reused.json.priceBreakdown, kept.rows[0].price_breakdown);
  await env.pool.query("UPDATE properties SET cancellation_policy = DEFAULT WHERE villa_id = $1", [villaId]);
});

test("the booking page: its guest and the host see it, nobody else does", async () => {
  const guest = await env.createUser();
  const other = await env.createUser();
  const host = await env.createUser({ role: "host" });
  const made = await env.api("/api/bookings", {
    token: guest.token,
    body: { villaId, checkInDate: daysFromNow(50), checkOutDate: daysFromNow(52), guests: 3 },
  });
  const number = made.json.booking.booking_number;
  const path = `/api/bookings/by-number/${number}`;

  const own = await env.api(path, { token: guest.token });
  assert.equal(own.status, 200, own.text);
  const { booking } = own.json;
  assert.equal(booking.bookingNumber, number);
  assert.equal(booking.villaId, villaId);
  assert.equal(booking.villaName, `Villa ${villaId}`);
  assert.equal(booking.checkInDate, daysFromNow(50));
  assert.equal(booking.guests, 3);
  assert.equal(booking.bookingStatus, "pending");
  assert.ok(booking.holdSecondsLeft > 0);
  assert.equal(booking.totalAmount, made.json.priceBreakdown.totalAmount);
  assert.deepEqual(booking.priceBreakdown, made.json.priceBreakdown);
  assert.ok(Array.isArray(booking.cancellationPolicy.tiers), "the policy it keeps");
  assert.deepEqual(booking.payments, []);
  assert.deepEqual(booking.refunds, []);
  assert.equal(booking.stay.checkInFrom, "3:00 PM");
  assert.equal(booking.guestEmail, undefined, "no contact details on the page");
  assert.equal(own.json.yours, true);

  const asHost = await env.api(path, { token: host.token });
  assert.equal(asHost.status, 200);
  assert.equal(asHost.json.yours, false, "the host does not pay a guest's booking");
  const stranger = await env.api(path, { token: other.token });
  assert.equal(stranger.status, 404, "the same answer as for no booking");
  assert.equal(stranger.json.booking, undefined);
  assert.equal((await env.api(path)).status, 401);
  assert.equal((await env.api("/api/bookings/by-number/BK-NOSUCHBOOKING", { token: guest.token })).status, 404);
  assert.equal((await env.api("/api/bookings/by-number/not%20a%20number", { token: guest.token })).status, 400);
});

test("the booking page shows the payments, refunds and what cancelling would refund", async () => {
  const guest = await env.createUser();
  const bookingId = await env.seedBooking({
    villaId,
    guestId: guest.id,
    checkIn: daysFromNow(30),
    checkOut: daysFromNow(32),
    total: 274,
    cancellationPolicy: { tiers: [{ daysBefore: 14, refundRate: 1 }] },
  });
  const payment = await env.pool.query(
    `INSERT INTO payments (booking_id, provider, amount, currency, status, amount_minor, provider_capture_id)
     VALUES ($1, 'paypal', 274, 'USD', 'succeeded', 27400, 'CAPTURE-1') RETURNING id`,
    [bookingId],
  );
  await env.pool.query(
    `INSERT INTO refunds (booking_id, payment_id, provider, kind, amount_minor, currency, status)
     VALUES ($1, $2, 'paypal', 'external', 1000, 'USD', 'succeeded')`,
    [bookingId, payment.rows[0].id],
  );
  await env.pool.query("UPDATE bookings SET payment_status = 'partially_refunded' WHERE id = $1", [bookingId]);
  const { rows } = await env.pool.query("SELECT booking_number FROM bookings WHERE id = $1", [bookingId]);

  const res = await env.api(`/api/bookings/by-number/${rows[0].booking_number}`, { token: guest.token });
  assert.equal(res.status, 200, res.text);
  const { booking } = res.json;
  assert.equal(booking.priceBreakdown, null, "a booking from before #62 has none");
  assert.deepEqual(
    booking.payments.map(({ provider, status, amount, currency }) => ({ provider, status, amount, currency })),
    [{ provider: "paypal", status: "succeeded", amount: 274, currency: "USD" }],
  );
  assert.deepEqual(
    booking.refunds.map(({ kind, status, amount, currency }) => ({ kind, status, amount, currency })),
    [{ kind: "external", status: "succeeded", amount: 10, currency: "USD" }],
  );
  assert.equal(booking.cancellation.canCancel, true);
  assert.equal(booking.cancellation.refundAmount, 264, "the policy's refund less what was refunded already");
  assert.equal(booking.cancellation.refundOnline, true);
  const preview = await env.api(`/api/bookings/${bookingId}/cancellation-preview`, { token: guest.token });
  assert.equal(booking.cancellation.refundAmount, preview.json.refundAmount, "what the guest's cancel would refund");
  assert.equal(JSON.stringify(res.json).includes("CAPTURE-1"), false, "no payment provider ids");
});

test("a payment PayPal has not answered about shows as being checked for as long as the payment page says so (#143)", async () => {
  const { CAPTURE_ANSWER_WAIT_MINUTES } = await import("../lib/payments/checkout.js");
  const guest = await env.createUser();
  // The hold ended after the capture call (the payment page then says "we are
  // still waiting for PayPal's answer", #140).
  const bookingId = await env.seedBooking({
    villaId,
    guestId: guest.id,
    checkIn: daysFromNow(50),
    checkOut: daysFromNow(52),
    bookingStatus: "cancelled",
    paymentStatus: "pending",
  });
  const { rows } = await env.pool.query("SELECT booking_number FROM bookings WHERE id = $1", [bookingId]);
  const page = async () => {
    const res = await env.api(`/api/bookings/by-number/${rows[0].booking_number}`, { token: guest.token });
    assert.equal(res.status, 200, res.text);
    return res.json.booking;
  };
  const payment = await env.pool.query(
    `INSERT INTO payments (booking_id, provider, amount, currency, status, amount_minor, provider_reference, metadata)
     VALUES ($1, 'paypal', 274, 'USD', 'pending', 27400, 'ORDER-143', '{}'::jsonb) RETURNING id`,
    [bookingId],
  );
  const paymentId = payment.rows[0].id;
  // A capture call PayPal did not answer `minutes` ago.
  const unanswered = (minutes) =>
    env.pool.query(
      "UPDATE payments SET metadata = jsonb_build_object('capture_unanswered_at', NOW() - make_interval(mins => $2)) WHERE id = $1",
      [paymentId, minutes],
    );

  // An order never captured: nothing to check, no payment.
  let shown = await page();
  assert.equal(shown.paymentBeingChecked, false);
  assert.deepEqual(shown.payments, []);

  await unanswered(1);
  shown = await page();
  assert.equal(shown.paymentBeingChecked, true);
  assert.deepEqual(shown.payments, [], "not listed as a payment: PayPal has not said it took the money");
  assert.equal(JSON.stringify(shown).includes("ORDER-143"), false, "no payment provider ids");

  // The payment page stops saying so then, and so does this page.
  await unanswered(CAPTURE_ANSWER_WAIT_MINUTES + 1);
  assert.equal((await page()).paymentBeingChecked, false);

  // Once its capture is recorded, it is a payment, not something being checked.
  await unanswered(1);
  await env.pool.query("UPDATE payments SET provider_capture_id = 'CAPTURE-143' WHERE id = $1", [paymentId]);
  shown = await page();
  assert.equal(shown.paymentBeingChecked, false);
  assert.equal(shown.payments.length, 1);
});

test("a booking paid before online payment says its refund goes through the host", async () => {
  const guest = await env.createUser();
  // Marked paid, with no payment on record (#8).
  const bookingId = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(45), checkOut: daysFromNow(47) });
  const { rows } = await env.pool.query("SELECT booking_number FROM bookings WHERE id = $1", [bookingId]);
  const res = await env.api(`/api/bookings/by-number/${rows[0].booking_number}`, { token: guest.token });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.booking.paymentStatus, "paid");
  assert.deepEqual(res.json.booking.payments, []);
  assert.equal(res.json.booking.cancellation.refundOnline, false);
  assert.ok(res.json.booking.cancellation.refundAmount > 0);
});

test("lookup by booking number and email: a link by email, the same answer either way", async () => {
  const guest = await env.createUser();
  const bookingId = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(60), checkOut: daysFromNow(62) });
  const { rows } = await env.pool.query("SELECT booking_number FROM bookings WHERE id = $1", [bookingId]);
  const bookingNumber = rows[0].booking_number;
  const before = fakeMailer.sent.length;

  const wrongEmail = await lookup({ bookingNumber, email: "someone-else@example.test" });
  const noBooking = await lookup({ bookingNumber: "BK-NOSUCHBOOKING", email: guest.email });
  const match = await lookup({ bookingNumber: bookingNumber.toLowerCase(), email: guest.email.toUpperCase() });
  for (const res of [wrongEmail, noBooking, match]) {
    assert.equal(res.status, 202, res.text);
    assert.deepEqual(res.json, match.json, "nothing tells a match from no match");
  }
  assert.equal(fakeMailer.sent.length, before + 1, "one email, for the match only");
  const mail = fakeMailer.sent.at(-1);
  assert.equal(mail.to, guest.email);
  assert.match(mail.subject, new RegExp(bookingNumber));
  const token = lastLinkToken();
  const stored = await env.pool.query("SELECT token_hash, expires_at - created_at AS lifetime FROM booking_access_links WHERE booking_id = $1", [bookingId]);
  assert.equal(stored.rows.length, 1);
  assert.equal(stored.rows[0].token_hash, createHash("sha256").update(token).digest("hex"), "only the token's hash is kept");
  assert.equal(stored.rows[0].lifetime.minutes, 30);

  // Another guest's real address with this number sends nothing either.
  const other = await env.createUser();
  const sentBefore = fakeMailer.sent.length;
  assert.equal((await lookup({ bookingNumber, email: other.email })).status, 202);
  assert.equal(fakeMailer.sent.length, sentBefore);

  assert.equal((await lookup({ bookingNumber, email: "not an email" })).status, 400);
  assert.equal((await lookup({ email: guest.email })).status, 400);
  assert.equal((await lookup({ bookingNumber: "x".repeat(200), email: guest.email })).status, 400);
});

test("a link opens the booking once, and gives a view token for that booking only", async () => {
  const guest = await env.createUser();
  const bookingId = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(70), checkOut: daysFromNow(73) });
  const { rows } = await env.pool.query("SELECT booking_number FROM bookings WHERE id = $1", [bookingId]);
  await lookup({ bookingNumber: rows[0].booking_number, email: guest.email });
  const token = lastLinkToken();

  const opened = await env.api("/api/booking-access", { body: { token } });
  assert.equal(opened.status, 200, opened.text);
  assert.equal(opened.json.booking.bookingNumber, rows[0].booking_number);
  assert.equal(opened.json.booking.checkOutDate, daysFromNow(73));
  const { viewToken } = opened.json;
  assert.ok(viewToken);

  const again = await env.api("/api/booking-access", { body: { token } });
  assert.equal(again.status, 410, "a link works once");
  assert.equal(again.json.booking, undefined);

  const view = await env.api("/api/booking-view", { token: viewToken });
  assert.equal(view.status, 200, view.text);
  assert.equal(view.json.booking.bookingNumber, rows[0].booking_number);
  // The view token is not a sign-in, and a sign-in is not a view token.
  assert.equal((await env.api("/api/bookings/me", { token: viewToken })).status, 401);
  assert.equal((await env.api(`/api/bookings/${bookingId}`, { token: viewToken })).status, 401);
  assert.equal((await env.api("/api/booking-view", { token: guest.token })).status, 401);
  assert.equal((await env.api("/api/booking-view")).status, 401);

  assert.equal((await env.api("/api/booking-access", { body: { token: "made-up-token-made-up-token-made-up-token" } })).status, 410);
  assert.equal((await env.api("/api/booking-access", { body: {} })).status, 400);
});

test("two requests with one link at once: one opens the booking", async () => {
  const guest = await env.createUser();
  const bookingId = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(74), checkOut: daysFromNow(76) });
  const { rows } = await env.pool.query("SELECT booking_number FROM bookings WHERE id = $1", [bookingId]);
  await lookup({ bookingNumber: rows[0].booking_number, email: guest.email });
  const token = lastLinkToken();
  const answers = await Promise.all([1, 2, 3].map(() => env.api("/api/booking-access", { body: { token } })));
  assert.deepEqual(answers.map((res) => res.status).sort(), [200, 410, 410]);
});

test("a view token lasts an hour", async () => {
  const guest = await env.createUser();
  const bookingId = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(77), checkOut: daysFromNow(79) });
  // Made as the server makes them (its key comes from JWT_SECRET).
  const key = createHmac("sha256", process.env.JWT_SECRET).update("sentilow booking-view token").digest();
  const sign = (expiresIn) => jwt.sign({ scope: "booking-view", bookingId }, key, { algorithm: "HS256", expiresIn });
  assert.equal((await env.api("/api/booking-view", { token: sign("1h") })).status, 200);
  assert.equal((await env.api("/api/booking-view", { token: sign(-1) })).status, 401, "expired");
  const otherScope = jwt.sign({ scope: "something-else", bookingId }, key, { algorithm: "HS256", expiresIn: "1h" });
  assert.equal((await env.api("/api/booking-view", { token: otherScope })).status, 401);
});

test("a link that has expired does not open", async () => {
  const guest = await env.createUser();
  const bookingId = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(80), checkOut: daysFromNow(82) });
  const { rows } = await env.pool.query("SELECT booking_number FROM bookings WHERE id = $1", [bookingId]);
  await lookup({ bookingNumber: rows[0].booking_number, email: guest.email });
  const token = lastLinkToken();
  await env.pool.query(
    `UPDATE booking_access_links
        SET created_at = created_at - INTERVAL '31 minutes', expires_at = expires_at - INTERVAL '31 minutes'
      WHERE booking_id = $1`,
    [bookingId],
  );
  const res = await env.api("/api/booking-access", { body: { token } });
  assert.equal(res.status, 410);
  assert.match(res.json.error, /expired or has been used/);
});

test("lookups are rate limited by booking number and email, and by address", async () => {
  const guest = await env.createUser();
  const bookingId = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(90), checkOut: daysFromNow(92) });
  const { rows } = await env.pool.query("SELECT booking_number FROM bookings WHERE id = $1", [bookingId]);
  const body = { bookingNumber: rows[0].booking_number, email: guest.email };
  // Someone who knows the number and tries other addresses does not use up
  // the guest's lookups.
  for (let i = 0; i < 4; i += 1) {
    assert.equal((await lookup({ ...body, email: `someone-${i}@example.test` })).status, 202);
  }
  for (let i = 0; i < 3; i += 1) assert.equal((await lookup({ ...body, email: body.email.toUpperCase() })).status, 202);
  const limited = await lookup(body);
  assert.equal(limited.status, 429, "a booking number with one email is asked about 3 times an hour at most");
  assert.ok(Number(limited.headers.get("retry-after")) > 0);

  const address = env.newClientAddress();
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await lookup({ bookingNumber: `BK-ADDR${i}TEST`, email: guest.email }, address)).status, 202);
  }
  assert.equal((await lookup({ bookingNumber: "BK-ADDR9TEST", email: guest.email }, address)).status, 429, "5 lookups an hour from one address");
});

test("without a mail provider the lookup says so, for every booking alike", async () => {
  server.setMailer(null);
  try {
    const guest = await env.createUser();
    const res = await lookup({ bookingNumber: "BK-NOSUCHBOOKING", email: guest.email });
    assert.equal(res.status, 503);
    assert.match(res.json.error, /not available/);
  } finally {
    server.setMailer(fakeMailer);
  }
});

test("a mail provider that fails does not change the answer", async () => {
  const guest = await env.createUser();
  const bookingId = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(100), checkOut: daysFromNow(102) });
  const { rows } = await env.pool.query("SELECT booking_number FROM bookings WHERE id = $1", [bookingId]);
  fakeMailer.failNext = true;
  const res = await lookup({ bookingNumber: rows[0].booking_number, email: guest.email });
  assert.equal(res.status, 202);
});

test("mail settings: Resend with a key and a sender, a console log only outside production", () => {
  assert.deepEqual(mailSettings({}), { enabled: false, problem: "no mail provider is set (MAIL_PROVIDER, RESEND_API_KEY)" });
  assert.deepEqual(mailSettings({ RESEND_API_KEY: "re_x", MAIL_FROM: "Sentilow <stay@example.test>" }), {
    enabled: true,
    provider: "resend",
    apiKey: "re_x",
    from: "Sentilow <stay@example.test>",
  });
  assert.equal(mailSettings({ RESEND_API_KEY: "re_x" }).enabled, false, "a sender is needed");
  assert.deepEqual(mailSettings({ RESEND_API_KEY: "re_x", MAIL_FROM: "Sentilow <bookings@your-domain.example>" }), {
    enabled: false,
    problem: "MAIL_FROM is still the example address",
  });
  assert.equal(mailSettings({ MAIL_PROVIDER: "log" }).provider, "log");
  assert.equal(mailSettings({ MAIL_PROVIDER: "log", NODE_ENV: "production" }).enabled, false, "links are never printed in production");
  assert.equal(mailSettings({ MAIL_PROVIDER: "carrier-pigeon" }).enabled, false);
});

test("dev:local prints emails and never sends them, whatever .env holds", () => {
  const { overrides } = devLocalMailEnv();
  assert.deepEqual(Object.keys(overrides).sort(), [...MAIL_KEY_NAMES].sort());
  assert.equal(mailSettings({ RESEND_API_KEY: "re_x", MAIL_FROM: "a@b.test", ...overrides }).provider, "log");
});

test("Resend gets the email with the key and sender, and a refusal throws", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ id: "email-1" }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const resend = createResendMailer({ apiKey: "re_test", from: "Sentilow <stay@example.test>", fetchImpl });
  assert.deepEqual(await resend.send({ to: "guest@example.test", subject: "S", text: "T", html: "<p>T</p>" }), { id: "email-1" });
  assert.equal(calls[0].url, "https://api.resend.com/emails");
  assert.equal(calls[0].init.headers.Authorization, "Bearer re_test");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    from: "Sentilow <stay@example.test>",
    to: ["guest@example.test"],
    subject: "S",
    text: "T",
    html: "<p>T</p>",
  });
  const refusing = createResendMailer({
    apiKey: "re_test",
    from: "a@b.test",
    fetchImpl: async () => new Response("domain not verified", { status: 403 }),
  });
  await assert.rejects(refusing.send({ to: "g@example.test", subject: "S", text: "T", html: "" }), /HTTP 403/);
});

test("the email escapes what it shows and says how long the link lasts", () => {
  const mail = bookingAccessEmail({ bookingNumber: "BK-<B>", link: "https://example.test/bookings/access#abc", minutes: 30 });
  assert.match(mail.text, /30 minutes/);
  assert.match(mail.text, /https:\/\/example\.test\/bookings\/access#abc/);
  assert.equal(mail.html.includes("<B>"), false);
  assert.match(mail.html, /BK-&lt;B&gt;/);
});
