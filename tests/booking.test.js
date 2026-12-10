import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";

let env;
let guest;
let host;
before(async () => {
  env = await startTestEnv();
  guest = await env.createUser();
  host = await env.createUser({ role: "host" });
});
after(() => env.stop());

const book = (token, villaId, checkInDate, checkOutDate, guests = 2) =>
  env.api("/api/bookings", { token, body: { villaId, checkInDate, checkOutDate, guests } });

test("booking total is computed by the server, not the client", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  const res = await env.api("/api/bookings", {
    token: guest.token,
    body: {
      villaId,
      checkInDate: daysFromNow(30),
      checkOutDate: daysFromNow(32),
      guests: 2,
      totalAmount: 1, // a tampering client must be ignored
    },
  });
  assert.equal(res.status, 201);
  // 2 nights × 100 + cleaning 50 + 12% tax on accommodation (24)
  assert.equal(Number(res.json.booking.total_amount), 274);
  assert.equal(res.json.booking.booking_status, "pending");
});

test("past check-in and inverted ranges are rejected", async () => {
  const villaId = await env.seedVilla();
  assert.equal((await book(guest.token, villaId, daysFromNow(-3), daysFromNow(2))).status, 400);
  assert.equal((await book(guest.token, villaId, daysFromNow(10), daysFromNow(10))).status, 400);
  assert.equal((await book(guest.token, villaId, daysFromNow(10), daysFromNow(8))).status, 400);
});

test("a confirmed booking blocks overlapping stays but allows back-to-back", async () => {
  const villaId = await env.seedVilla();
  await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(40), checkOut: daysFromNow(44) });

  assert.equal((await book(guest.token, villaId, daysFromNow(42), daysFromNow(46))).status, 409);
  assert.equal((await book(guest.token, villaId, daysFromNow(38), daysFromNow(41))).status, 409);
  // checkout day == next check-in day is fine
  assert.equal((await book(guest.token, villaId, daysFromNow(44), daysFromNow(46))).status, 201);
  assert.equal((await book(guest.token, villaId, daysFromNow(38), daysFromNow(40))).status, 201);
});

test("availability endpoint reports a confirmed booking as unavailable", async () => {
  const villaId = await env.seedVilla();
  await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(50), checkOut: daysFromNow(53) });
  const res = await env.api(
    `/api/properties/${villaId}/availability?checkInDate=${daysFromNow(51)}&checkOutDate=${daysFromNow(52)}`,
  );
  assert.equal(res.json.available, false);
});

test("conflict check can exclude one booking by id (number or pg BIGINT string)", async () => {
  // No route passes excludeBookingId yet, so exercise the non-null branch directly.
  const { isBookingConflict } = await import("../db.js");
  const villaId = await env.seedVilla();
  const checkIn = daysFromNow(54);
  const checkOut = daysFromNow(57);
  const bookingId = await env.seedBooking({ villaId, guestId: guest.id, checkIn, checkOut });

  assert.equal(await isBookingConflict(villaId, checkIn, checkOut), true);
  assert.equal(await isBookingConflict(villaId, checkIn, checkOut, bookingId), false);
  assert.equal(await isBookingConflict(villaId, checkIn, checkOut, String(bookingId)), false);
  assert.equal(await isBookingConflict(villaId, checkIn, checkOut, bookingId + 1000), true);
});

test("ids come back from the API as numbers, so ownership checks compare like with like", async () => {
  // pg returns BIGINT as a string by default; `"5" === 5` is what made every
  // guest cancellation a 403.
  const villaId = await env.seedVilla();
  const me = await env.api("/api/auth/me", { token: guest.token });
  assert.equal(me.json.user.id, guest.id);

  const created = await book(guest.token, villaId, daysFromNow(90), daysFromNow(92));
  assert.equal(created.status, 201);
  assert.equal(typeof created.json.booking.id, "number");
  assert.equal(created.json.booking.guest_id, guest.id);

  const mine = await env.api("/api/bookings/me", { token: guest.token });
  const listed = mine.json.bookings.find((b) => b.id === created.json.booking.id);
  assert.ok(listed, "the new booking is listed under the guest's own bookings by numeric id");
});

test("a BIGINT too large for a Number rejects the query and leaves the pool usable", async () => {
  // The parser is registered globally in db.js, so this pool uses it too.
  await assert.rejects(env.pool.query("SELECT 9007199254740993::bigint AS id"), RangeError);
  const next = await env.pool.query("SELECT 42::bigint AS id");
  assert.equal(next.rows[0].id, 42);
});

test("the removed Stripe endpoints are gone and a forged payment event confirms nothing", async () => {
  // Bookings may only be confirmed by a signed provider webhook (CLAUDE.md
  // invariant 6). Until PayPal arrives (P3-3) nothing may confirm one.
  const villaId = await env.seedVilla();
  const bookingId = await env.seedBooking({
    villaId,
    guestId: guest.id,
    checkIn: daysFromNow(100),
    checkOut: daysFromNow(103),
    bookingStatus: "pending",
    paymentStatus: "pending",
  });
  const forged = {
    type: "payment_intent.succeeded",
    data: { object: { id: "pi_forged", amount: 100, metadata: { booking_id: String(bookingId) } } },
  };
  for (const urlPath of [
    "/webhook",
    "/webhook/",
    "/api/payments/create-payment-intent",
    "/api/payments/create-checkout-session",
  ]) {
    const res = await env.api(urlPath, { token: guest.token, body: forged });
    assert.equal(res.status, 404, urlPath);
  }

  const row = await env.pool.query(
    "SELECT booking_status, payment_status FROM bookings WHERE id = $1",
    [bookingId],
  );
  assert.deepEqual(row.rows[0], { booking_status: "pending", payment_status: "pending" });
  const payments = await env.pool.query("SELECT id FROM payments WHERE booking_id = $1", [bookingId]);
  assert.equal(payments.rows.length, 0);
});

// ───────────── Known gaps. Remove `todo` when the PLAN task is done. ─────────────

test("host-blocked dates reject a booking", { todo: "PLAN P1-3" }, async () => {
  const villaId = await env.seedVilla();
  const blocked = daysFromNow(61);
  const block = await env.api("/api/blocked-dates", { token: host.token, body: { villaId, date: blocked } });
  assert.equal(block.status, 200);
  const res = await book(guest.token, villaId, daysFromNow(60), daysFromNow(63));
  assert.equal(res.status, 409);
});

test("availability endpoint reports host-blocked dates as unavailable", { todo: "PLAN P1-3" }, async () => {
  const villaId = await env.seedVilla();
  const blocked = daysFromNow(71);
  await env.api("/api/blocked-dates", { token: host.token, body: { villaId, date: blocked } });
  const res = await env.api(
    `/api/properties/${villaId}/availability?checkInDate=${daysFromNow(70)}&checkOutDate=${daysFromNow(73)}`,
  );
  assert.equal(res.json.available, false);
});

test("two simultaneous requests for the same dates: exactly one wins", { todo: "PLAN P1-4" }, async () => {
  const villaId = await env.seedVilla();
  const other = await env.createUser();
  const [a, b] = await Promise.all([
    book(guest.token, villaId, daysFromNow(80), daysFromNow(83)),
    book(other.token, villaId, daysFromNow(81), daysFromNow(84)),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [201, 409]);
});

test("the database itself refuses two active bookings for overlapping dates", { todo: "PLAN P1-4" }, async () => {
  const villaId = await env.seedVilla();
  await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(90), checkOut: daysFromNow(93) });
  await assert.rejects(
    env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(92), checkOut: daysFromNow(95) }),
  );
});

test("guest count above villa capacity is rejected", { todo: "PLAN P1-5" }, async () => {
  const villaId = await env.seedVilla({ capacity: 4 });
  const res = await book(guest.token, villaId, daysFromNow(100), daysFromNow(102), 9);
  assert.equal(res.status, 400);
});

test("booking dates come back as plain YYYY-MM-DD strings", { todo: "PLAN P1-1" }, async () => {
  const villaId = await env.seedVilla();
  const checkIn = daysFromNow(110);
  const res = await book(guest.token, villaId, checkIn, daysFromNow(112));
  assert.equal(res.json.booking.check_in_date, checkIn);
});
