// PLAN P1-8: one account cannot keep nights held by asking again, nor start
// holds or accounts without limit (#41, owner default 🔶 D9).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import {
  HOLD_EXTENSION_MINUTES,
  HOLD_MINUTES,
  MAX_HOLDS_PER_HOUR,
  MAX_SIGNUPS_PER_IP_PER_HOUR,
  MIN_MINUTES_LEFT_TO_PAY,
  nextHoldTerms,
  REHOLD_WINDOW_MINUTES,
} from "../lib/holds.js";
import { limitSubjectOf, trustProxySetting } from "../lib/clientAddress.js";
import { addDays } from "../lib/dates.js";

let env;
let app;
let villaId;
before(async () => {
  env = await startTestEnv();
  ({ app } = await import("../server.js"));
  villaId = await env.seedVilla();
});
after(() => env?.stop());

const book = (who, checkInDate, checkOutDate, guests = 2) =>
  env.api("/api/bookings", { token: who.token, body: { villaId, checkInDate, checkOutDate, guests } });
const row = async (id) => (await env.pool.query("SELECT * FROM bookings WHERE id = $1", [id])).rows[0];
const endsAt = async (id) => (await row(id)).hold_expires_at.getTime();
const minutesLeft = (res) => res.json.booking.hold_seconds_left / 60;
// As if `minutes` passed for this guest: every time on their bookings moves back.
const elapse = (who, minutes) =>
  env.pool.query(
    `UPDATE bookings SET hold_expires_at = hold_expires_at - make_interval(secs => $2),
                         created_at = created_at - make_interval(secs => $2)
      WHERE guest_id = $1`,
    [who.id, minutes * 60],
  );

// ───────────── Rules (pure) ─────────────

test("the next hold's terms: fresh, inherited, the one extension, or refused for the rest of the window", () => {
  assert.deepEqual(nextHoldTerms(null), { minutes: HOLD_MINUTES, extended: false });
  assert.deepEqual(nextHoldTerms({ secondsLeft: 600, latestEndSecondsLeft: 600, extended: false }), { inherit: true, extended: false });
  const short = MIN_MINUTES_LEFT_TO_PAY * 60 - 1;
  assert.deepEqual(nextHoldTerms({ secondsLeft: short, latestEndSecondsLeft: short, extended: false }), {
    minutes: HOLD_EXTENSION_MINUTES,
    extended: true,
  });
  assert.deepEqual(nextHoldTerms({ secondsLeft: short, latestEndSecondsLeft: short, extended: true }), { inherit: true, extended: true });
  // Ended 60 s ago: refused until the window after it is over.
  assert.deepEqual(nextHoldTerms({ secondsLeft: -60, latestEndSecondsLeft: -60, extended: false }), {
    ended: true,
    retryAfterSeconds: REHOLD_WINDOW_MINUTES * 60 - 60,
  });
  // Some nights ended, others are still held: the latest end decides when every night is free again.
  assert.equal(nextHoldTerms({ secondsLeft: -900, latestEndSecondsLeft: 600, extended: false }).retryAfterSeconds, REHOLD_WINDOW_MINUTES * 60 + 600);
  assert.equal(nextHoldTerms({ secondsLeft: 0, latestEndSecondsLeft: 0, extended: false }).ended, true);
});

test("TRUST_PROXY: off by default, a few hops or addresses; never 'trust everyone'", () => {
  assert.equal(trustProxySetting(undefined), false);
  assert.equal(trustProxySetting(""), false);
  assert.equal(trustProxySetting(" 1 "), 1);
  assert.equal(trustProxySetting("3"), 3);
  assert.deepEqual(trustProxySetting("loopback"), ["loopback"]);
  assert.deepEqual(trustProxySetting("10.0.0.0/8, 172.16.0.0/12"), ["10.0.0.0/8", "172.16.0.0/12"]);
  for (const value of ["true", "TRUE", "false", "yes", "4", "99", "0.0.0.0/0", "loopback, ::/0", "::/00"]) {
    assert.throws(() => trustProxySetting(value), /TRUST_PROXY/, value);
  }
});

test("addresses are counted per IPv4 address and per IPv6 /64 network", () => {
  assert.equal(limitSubjectOf("203.0.113.9"), "203.0.113.9");
  assert.equal(limitSubjectOf("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(limitSubjectOf("2001:db8:1:2::1"), "2001:db8:1:2::/64");
  assert.equal(limitSubjectOf("2001:0DB8:0001:0002:ffff:ffff:ffff:ffff"), "2001:db8:1:2::/64");
  assert.equal(limitSubjectOf("2001:db8::7"), "2001:db8:0:0::/64");
  assert.equal(limitSubjectOf("fe80::1%eth0"), "fe80:0:0:0::/64");
  assert.equal(limitSubjectOf("::1"), "0:0:0:0::/64");
  assert.equal(limitSubjectOf("64:ff9b::192.0.2.33"), "64:ff9b:0:0::/64");
  // Some proxies add the port.
  assert.equal(limitSubjectOf("203.0.113.5:4444"), "203.0.113.5");
  assert.equal(limitSubjectOf("[2001:db8:1:2::5]:4444"), "2001:db8:1:2::/64");
  assert.equal(limitSubjectOf("[2001:db8:1:2::5]"), "2001:db8:1:2::/64");
  for (const value of [undefined, "", "not an address", "1.2.3"]) assert.equal(limitSubjectOf(value), "unknown");
});

// ───────────── Asking again does not extend a hold ─────────────

test("changing only the guest count keeps the hold's end time", async () => {
  const guest = await env.createUser();
  const first = await book(guest, daysFromNow(30), daysFromNow(33), 2);
  assert.equal(first.status, 201, first.text);
  await elapse(guest, 9);

  const again = await book(guest, daysFromNow(30), daysFromNow(33), 3);
  assert.equal(again.status, 201, again.text);
  assert.notEqual(again.json.booking.id, first.json.booking.id);
  assert.ok((await endsAt(again.json.booking.id)) <= (await endsAt(first.json.booking.id)));
  assert.ok(Math.abs((await endsAt(again.json.booking.id)) - (await endsAt(first.json.booking.id))) < 5);
  assert.ok(minutesLeft(again) <= 6, again.text);
  assert.equal((await row(first.json.booking.id)).booking_status, "cancelled");
});

test("overlapping or released holds pass their end on; other nights get a fresh hold", async () => {
  const guest = await env.createUser();
  const a = await book(guest, daysFromNow(40), daysFromNow(43));
  await elapse(guest, 7);
  const aEnds = await endsAt(a.json.booking.id);

  // Other nights: a fresh hold; the first one is released (one hold per guest).
  const b = await book(guest, daysFromNow(50), daysFromNow(52));
  assert.equal(b.status, 201, b.text);
  assert.ok(minutesLeft(b) > HOLD_MINUTES - 1, b.text);
  assert.equal((await row(a.json.booking.id)).booking_status, "cancelled");

  // Back to nights of the released hold, shifted by a day: still its end.
  const c = await book(guest, daysFromNow(41), daysFromNow(44));
  assert.equal(c.status, 201, c.text);
  assert.ok(Math.abs((await endsAt(c.json.booking.id)) - aEnds) < 5);
});

test("cancelling a hold (by the guest, the host or a channel sync) and asking again does not restart the clock", async () => {
  const guest = await env.createUser();
  const first = await book(guest, daysFromNow(90), daysFromNow(92));
  await elapse(guest, 5);
  const cancel = await env.api(`/api/bookings/${first.json.booking.id}/cancel`, { method: "POST", token: guest.token, body: {} });
  assert.equal(cancel.status, 200, cancel.text);
  const again = await book(guest, daysFromNow(90), daysFromNow(92));
  assert.equal(again.status, 201, again.text);
  assert.ok(minutesLeft(again) <= 10, again.text);

  // The host's cancel and the channel sync's set booking_status only, the same way.
  await env.pool.query("UPDATE bookings SET booking_status = 'cancelled' WHERE id = $1", [again.json.booking.id]);
  await elapse(guest, 4);
  const third = await book(guest, daysFromNow(90), daysFromNow(92));
  assert.equal(third.status, 201, third.text);
  assert.ok(minutesLeft(third) <= 6, third.text);
});

test("right after a hold ends the guest cannot take those nights again until the window is over; others can", async () => {
  const guest = await env.createUser();
  await book(guest, daysFromNow(60), daysFromNow(63));
  await elapse(guest, HOLD_MINUTES + 1);

  const refused = await book(guest, daysFromNow(61), daysFromNow(62));
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.json.code, "HOLD_ENDED");
  const expected = (REHOLD_WINDOW_MINUTES - 1) * 60;
  assert.ok(Math.abs(refused.json.retryAfterSeconds - expected) <= 5, refused.text);
  assert.equal(refused.headers.get("retry-after"), String(refused.json.retryAfterSeconds));
  assert.match(refused.json.error, /hold them again in 29 minutes/);

  // Nights the hold did not have are fine, and another guest may take these.
  assert.equal((await book(guest, daysFromNow(63), daysFromNow(65))).status, 201);
  const other = await env.createUser();
  const theirs = await book(other, daysFromNow(60), daysFromNow(63));
  assert.equal(theirs.status, 201, theirs.text);
  await env.pool.query("UPDATE bookings SET booking_status = 'cancelled' WHERE id = $1", [theirs.json.booking.id]);

  // After the window, a fresh hold.
  await elapse(guest, REHOLD_WINDOW_MINUTES);
  const later = await book(guest, daysFromNow(60), daysFromNow(63));
  assert.equal(later.status, 201, later.text);
  assert.ok(minutesLeft(later) > HOLD_MINUTES - 1, later.text);
});

test("a hold PayPal took money for (refunded since, or the refund still pending) does not shorten the next one", async () => {
  const guest = await env.createUser();
  const first = await book(guest, daysFromNow(70), daysFromNow(72));
  // PayPal took the money after the hold lapsed; it was refunded (P3-3 booking_not_live).
  await env.pool.query("UPDATE bookings SET booking_status = 'cancelled', payment_status = 'refunded' WHERE id = $1", [first.json.booking.id]);
  await elapse(guest, HOLD_MINUTES + 1);
  const again = await book(guest, daysFromNow(70), daysFromNow(72));
  assert.equal(again.status, 201, again.text);
  assert.ok(minutesLeft(again) > HOLD_MINUTES - 1, again.text);

  // The same while PayPal has not finished the refund: the booking still says pending.
  await env.pool.query(
    `INSERT INTO payments (booking_id, provider, provider_reference, amount, amount_minor, currency, status, provider_capture_id, metadata)
     VALUES ($1, 'paypal', $2, 100, 10000, 'USD', 'succeeded', $3, '{}'::jsonb)`,
    [again.json.booking.id, `ORDER-P18-${again.json.booking.id}`, `CAPTURE-P18-${again.json.booking.id}`],
  );
  await env.pool.query("UPDATE bookings SET booking_status = 'cancelled' WHERE id = $1", [again.json.booking.id]);
  await elapse(guest, HOLD_MINUTES + 1);
  const third = await book(guest, daysFromNow(70), daysFromNow(72));
  assert.equal(third.status, 201, third.text);
  assert.ok(minutesLeft(third) > HOLD_MINUTES - 1, third.text);
});

test("asking again cannot keep nights held: one extension, then the end stays, then a refusal", async () => {
  const guest = await env.createUser();
  assert.equal((await book(guest, daysFromNow(80), daysFromNow(83))).status, 201);
  await elapse(guest, HOLD_MINUTES - 2);

  // Two minutes left: the one extension.
  const extended = await book(guest, daysFromNow(80), daysFromNow(83));
  assert.equal(extended.status, 201, extended.text);
  assert.equal(extended.json.booking.hold_extended, true);
  assert.equal(Math.round(minutesLeft(extended)), HOLD_EXTENSION_MINUTES);

  // While it lives, another guest count (or overlapping dates) keeps its end,
  // although the hold it replaced has ended.
  await elapse(guest, HOLD_EXTENSION_MINUTES - 2);
  const fewer = await book(guest, daysFromNow(80), daysFromNow(83), 3);
  assert.equal(fewer.status, 201, fewer.text);
  assert.equal(Math.round(minutesLeft(fewer)), 2);
  await elapse(guest, 1);
  const shifted = await book(guest, daysFromNow(81), daysFromNow(83));
  assert.equal(shifted.status, 201, shifted.text);
  assert.equal(Math.round(minutesLeft(shifted)), 1);

  await elapse(guest, 1.5);
  const refused = await book(guest, daysFromNow(80), daysFromNow(83));
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.json.code, "HOLD_ENDED");
  assert.ok(Math.abs(refused.json.retryAfterSeconds - (REHOLD_WINDOW_MINUTES * 60 - 30)) <= 5, refused.text);
});

test("staggered holds on neighbouring nights: each night keeps its own end, only fresh nights get a fresh hold", async () => {
  const guest = await env.createUser();
  const n = (i) => daysFromNow(200 + i);
  assert.equal((await book(guest, n(1), n(3))).status, 201); // A: nights 1-2
  await elapse(guest, 5);
  const b = await book(guest, n(3), n(5)); // B: nights 3-4, fresh (A released)
  assert.equal(b.status, 201, b.text);
  assert.ok(minutesLeft(b) > HOLD_MINUTES - 1, b.text);

  await elapse(guest, 11); // A's nights ended a minute ago; B has 4 minutes left
  // Asking for nights of both: A's nights have ended, so no.
  const both = await book(guest, n(1), n(5));
  assert.equal(both.status, 409, both.text);
  assert.equal(both.json.code, "HOLD_ENDED");
  // Until every night of the request is free again: B's end (4 min) + the window.
  assert.ok(Math.abs(both.json.retryAfterSeconds - (4 + REHOLD_WINDOW_MINUTES) * 60) <= 5, both.text);
  // Night 4 with a fresh night 5: night 4 keeps B's end.
  const across = await book(guest, n(4), n(6));
  assert.equal(across.status, 201, across.text);
  assert.equal(Math.round(minutesLeft(across)), 4);
  await elapse(guest, 5);
  assert.equal((await book(guest, n(4), n(6))).json.code, "HOLD_ENDED");
  // Nights never held are fresh.
  const fresh = await book(guest, n(6), n(8));
  assert.equal(fresh.status, 201, fresh.text);
  assert.ok(minutesLeft(fresh) > HOLD_MINUTES - 1, fresh.text);
});

// ───────────── Hourly limits ─────────────

test(`an account starts at most ${MAX_HOLDS_PER_HOUR} holds an hour (429); asking again for a live hold does not count`, async () => {
  const guest = await env.createUser();
  for (let i = 0; i < MAX_HOLDS_PER_HOUR; i += 1) {
    const res = await book(guest, daysFromNow(100 + i * 3), daysFromNow(102 + i * 3));
    assert.equal(res.status, 201, `hold ${i + 1}: ${res.text}`);
  }
  const last = daysFromNow(100 + (MAX_HOLDS_PER_HOUR - 1) * 3);
  const same = await book(guest, last, addDays(last, 2));
  assert.equal(same.status, 200, "the live hold comes back");

  const refused = await book(guest, daysFromNow(160), daysFromNow(162));
  assert.equal(refused.status, 429, refused.text);
  assert.equal(refused.json.code, "TOO_MANY_HOLDS");
  assert.ok(refused.json.retryAfterSeconds > 55 * 60 && refused.json.retryAfterSeconds <= 3600, refused.text);
  assert.equal(refused.headers.get("retry-after"), String(refused.json.retryAfterSeconds));
  // The refused request changed nothing: the live hold is still there.
  assert.equal((await book(guest, last, addDays(last, 2))).status, 200);

  // Another account is not affected; an hour later this one may go on.
  assert.equal((await book(await env.createUser(), daysFromNow(160), daysFromNow(162))).status, 201);
  await env.pool.query("UPDATE bookings SET created_at = created_at - INTERVAL '61 minutes' WHERE guest_id = $1", [guest.id]);
  assert.equal((await book(guest, daysFromNow(170), daysFromNow(172))).status, 201);
});

const register = (email, from) =>
  env.api("/api/auth/register", {
    body: { name: "Signup Test", email, password: "correct-horse-battery" },
    headers: from ? { "X-Forwarded-For": from } : {},
  });
let emailCounter = 0;
const newEmail = () => `signup-${++emailCounter}-${Date.now()}@example.test`;
const signupsCountedFor = async (subject) =>
  (await env.pool.query("SELECT COUNT(*)::int AS n FROM rate_limit_events WHERE bucket = 'signup-ip' AND subject = $1", [subject])).rows[0].n;

test(`at most ${MAX_SIGNUPS_PER_IP_PER_HOUR} accounts an hour from one address (429), counted in the database`, async () => {
  const address = env.newClientAddress();
  const emails = Array.from({ length: MAX_SIGNUPS_PER_IP_PER_HOUR + 1 }, newEmail);
  for (const email of emails.slice(0, -1)) {
    assert.equal((await register(email, address)).status, 200);
  }
  // An email already taken is answered before the limit and uses no slot.
  assert.equal((await register(emails[0], address)).status, 409);

  const refused = await register(emails.at(-1), address);
  assert.equal(refused.status, 429, refused.text);
  assert.equal(refused.json.code, "TOO_MANY_SIGNUPS");
  assert.ok(refused.headers.get("retry-after"));
  assert.equal((await env.pool.query("SELECT 1 FROM users WHERE email = $1", [emails.at(-1)])).rowCount, 0);

  // Another address may sign up; the count lives in the database, so a
  // restarted server (or another instance) sees it too.
  assert.equal((await register(emails.at(-1), env.newClientAddress())).status, 200);
  assert.equal(await signupsCountedFor(address), MAX_SIGNUPS_PER_IP_PER_HOUR);
});

test("IPv6 addresses of one /64 network share the sign-up limit", async () => {
  for (let i = 1; i <= MAX_SIGNUPS_PER_IP_PER_HOUR; i += 1) {
    assert.equal((await register(newEmail(), `2001:db8:a:b::${i.toString(16)}`)).status, 200);
  }
  assert.equal((await register(newEmail(), "2001:db8:a:b:ffff:ffff:ffff:fffe")).status, 429);
  assert.equal((await register(newEmail(), "2001:db8:a:c::1")).status, 200);
  assert.equal(await signupsCountedFor("2001:db8:a:b::/64"), MAX_SIGNUPS_PER_IP_PER_HOUR);
});

test("without TRUST_PROXY a forwarded address is not believed", async () => {
  const setting = app.get("trust proxy");
  app.set("trust proxy", false);
  try {
    assert.equal((await register(newEmail(), "203.0.113.77")).status, 200);
  } finally {
    app.set("trust proxy", setting);
  }
  assert.equal(await signupsCountedFor("203.0.113.77"), 0);
  assert.equal(await signupsCountedFor("127.0.0.1"), 1, "counted under the connection's own address");
});
