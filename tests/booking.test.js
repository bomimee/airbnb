import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { addDays, addMonths, todayInVillaTz } from "../lib/dates.js";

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

test("booking dates come back as plain YYYY-MM-DD strings", async () => {
  // pg used to hand DATE columns over as local-midnight Dates, which JSON turned
  // into "...T16:00:00.000Z" of the previous day in Bali (defect #12).
  const villaId = await env.seedVilla();
  const checkIn = daysFromNow(110);
  const checkOut = daysFromNow(112);
  const res = await book(guest.token, villaId, checkIn, checkOut);
  assert.equal(res.json.booking.check_in_date, checkIn);
  assert.equal(res.json.booking.check_out_date, checkOut);

  const mine = await env.api("/api/bookings/me", { token: guest.token });
  const listed = mine.json.bookings.find((b) => b.id === res.json.booking.id);
  assert.equal(listed.check_in_date, checkIn);
  assert.equal(listed.check_out_date, checkOut);

  const all = await env.api("/api/bookings", { token: host.token });
  const hostView = all.json.bookings.find((b) => b.id === res.json.booking.id);
  assert.equal(hostView.check_in_date, checkIn);
});

const blockNights = (villaId, startDate, endDate) =>
  env.api(`/api/properties/${villaId}/blocks`, { token: host.token, body: { startDate, endDate } });

test("a date the host blocks comes back as the same date", async () => {
  // Blocks were read back with toISOString(), one day early east of UTC.
  const villaId = await env.seedVilla();
  const day = daysFromNow(115);
  const res = await blockNights(villaId, day, addDays(day, 1));
  assert.equal(res.status, 201);
  assert.equal(res.json.block.start_date, day);
  const list = await env.api("/api/blocked-dates", { token: host.token });
  assert.deepEqual(list.json.blockedDates[villaId], [day]);
});

test("a blocked date that is not a plain YYYY-MM-DD is refused and cannot break the block list", async () => {
  // DATE values are read back strictly, so one stored "0050-01-01" would make
  // every later read of the blocks fail with a 500.
  const villaId = await env.seedVilla();
  for (const date of ["0050-01-01", "10000-01-01", "2031-07-08 BC", "2031-02-30", "today", "20310708"]) {
    assert.equal((await blockNights(villaId, date, "2031-07-10")).status, 400, `start ${date}`);
    assert.equal((await blockNights(villaId, "2000-01-01", date)).status, 400, `end ${date}`);
  }
  const list = await env.api("/api/blocked-dates", { token: host.token });
  assert.equal(list.status, 200);
  assert.equal(list.json.blockedDates[villaId], undefined);
});

test("'today' for check-in is the villa's date, and dates must be real YYYY-MM-DD", async () => {
  const villaId = await env.seedVilla();
  const today = todayInVillaTz();
  assert.equal((await book(guest.token, villaId, today, addDays(today, 1))).status, 201);
  assert.equal((await book(guest.token, villaId, addDays(today, -1), addDays(today, 3))).status, 400);
  // JS Date rolls 02-30 over to March; PostgreSQL rejects it (used to be a 500).
  assert.equal((await book(guest.token, villaId, "2031-02-30", "2031-03-03")).status, 400);
  assert.equal((await book(guest.token, villaId, "2031-7-8", "2031-07-10")).status, 400);
});

test("host-blocked dates reject a booking", async () => {
  const villaId = await env.seedVilla();
  const blocked = daysFromNow(61);
  const block = await blockNights(villaId, blocked, addDays(blocked, 1));
  assert.equal(block.status, 201);
  const res = await book(guest.token, villaId, daysFromNow(60), daysFromNow(63));
  assert.equal(res.status, 409);
  // The blocked night is 61 only: leaving on 61 or arriving on 62 is fine.
  assert.equal((await book(guest.token, villaId, daysFromNow(59), daysFromNow(61))).status, 201);
  assert.equal((await book(guest.token, villaId, daysFromNow(62), daysFromNow(64))).status, 201);
});

test("availability endpoint reports host-blocked dates as unavailable", async () => {
  const villaId = await env.seedVilla();
  const blocked = daysFromNow(71);
  await blockNights(villaId, blocked, addDays(blocked, 1));
  const availability = (checkIn, checkOut) =>
    env.api(`/api/properties/${villaId}/availability?checkInDate=${checkIn}&checkOutDate=${checkOut}`);
  const res = await availability(daysFromNow(70), daysFromNow(73));
  assert.equal(res.status, 200);
  assert.equal(res.json.available, false);
  assert.equal((await availability(daysFromNow(72), daysFromNow(74))).json.available, true);
  assert.equal((await availability(daysFromNow(69), daysFromNow(71))).json.available, true);
});

// ───────────── Payment holds (PLAN P1-4) ─────────────

const bookingRow = async (id) =>
  (await env.pool.query("SELECT booking_status, hold_expires_at, created_at FROM bookings WHERE id = $1", [id])).rows[0];

const expireHold = (id) =>
  env.pool.query("UPDATE bookings SET hold_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1", [id]);

test("two simultaneous requests for the same dates: exactly one wins", async () => {
  for (let round = 0; round < 5; round++) {
    const villaId = await env.seedVilla();
    const other = await env.createUser();
    const [a, b] = await Promise.all([
      book(guest.token, villaId, daysFromNow(80), daysFromNow(83)),
      book(other.token, villaId, daysFromNow(81), daysFromNow(84)),
    ]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [201, 409], `round ${round}`);
  }
});

test("the database itself refuses two active bookings for overlapping dates", async () => {
  const villaId = await env.seedVilla();
  await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(90), checkOut: daysFromNow(93) });
  await assert.rejects(
    env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(92), checkOut: daysFromNow(95) }),
    (error) => error.code === "23P01",
  );
  // A pending row counts too, whatever its hold says: the app cancels expired
  // holds before it inserts, the constraint cannot read the clock.
  await assert.rejects(
    env.seedBooking({
      villaId, guestId: guest.id, checkIn: daysFromNow(91), checkOut: daysFromNow(92), bookingStatus: "pending", paymentStatus: "pending",
    }),
    (error) => error.code === "23P01",
  );
  // Back-to-back and inactive rows are fine.
  await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(93), checkOut: daysFromNow(95) });
  await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(90), checkOut: daysFromNow(93), bookingStatus: "cancelled" });
  await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(90), checkOut: daysFromNow(93), bookingStatus: "completed" });
});

test("a new booking is a hold that expires 15 minutes after it is made", async () => {
  const villaId = await env.seedVilla();
  const res = await book(guest.token, villaId, daysFromNow(200), daysFromNow(202));
  assert.equal(res.status, 201);
  assert.equal(res.json.booking.booking_status, "pending");
  const row = await bookingRow(res.json.booking.id);
  assert.equal(row.hold_expires_at.getTime() - row.created_at.getTime(), 15 * 60 * 1000);
  assert.equal(new Date(res.json.booking.hold_expires_at).getTime(), row.hold_expires_at.getTime());
});

test("a guest's hold keeps the dates from other guests until it expires, then they can book", async () => {
  const villaId = await env.seedVilla();
  const other = await env.createUser();
  const held = await book(guest.token, villaId, daysFromNow(210), daysFromNow(213));
  assert.equal(held.status, 201);
  assert.equal((await book(other.token, villaId, daysFromNow(212), daysFromNow(214))).status, 409);

  await expireHold(held.json.booking.id);
  const after = await book(other.token, villaId, daysFromNow(212), daysFromNow(214));
  assert.equal(after.status, 201);
  // The expired hold was cancelled, not deleted.
  assert.equal((await bookingRow(held.json.booking.id)).booking_status, "cancelled");
});

test("an expired hold is free in the calendar and availability even before anything cancels it", async () => {
  const villaId = await env.seedVilla();
  const held = await book(guest.token, villaId, daysFromNow(215), daysFromNow(217));
  await expireHold(held.json.booking.id);
  const calendar = await env.api(`/api/properties/${villaId}/calendar?from=${daysFromNow(215)}&to=${daysFromNow(217)}`);
  assert.deepEqual(calendar.json.days.map((d) => d.available), [true, true]);
  const availability = await env.api(
    `/api/properties/${villaId}/availability?checkInDate=${daysFromNow(215)}&checkOutDate=${daysFromNow(217)}`,
  );
  assert.equal(availability.json.available, true);
});

test("the same guest asking again for the same stay gets the same hold back", async () => {
  const villaId = await env.seedVilla();
  const first = await book(guest.token, villaId, daysFromNow(220), daysFromNow(222));
  assert.equal(first.status, 201);
  const again = await book(guest.token, villaId, daysFromNow(220), daysFromNow(222));
  assert.equal(again.status, 200);
  assert.equal(again.json.booking.id, first.json.booking.id);
  assert.equal(again.json.booking.hold_expires_at, first.json.booking.hold_expires_at, "a retry does not extend the hold");
  assert.equal(again.json.priceBreakdown.totalAmount, Number(first.json.booking.total_amount));
  const { rows } = await env.pool.query(
    "SELECT count(*)::int AS n FROM bookings WHERE villa_id = $1 AND booking_status = 'pending'",
    [villaId],
  );
  assert.equal(rows[0].n, 1);
});

test("a retry after the host changed the price makes a new hold at the new price", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  const first = await book(guest.token, villaId, daysFromNow(225), daysFromNow(227));
  await env.pool.query("UPDATE properties SET price_per_night = 150 WHERE villa_id = $1", [villaId]);
  const again = await book(guest.token, villaId, daysFromNow(225), daysFromNow(227));
  assert.equal(again.status, 201);
  assert.notEqual(again.json.booking.id, first.json.booking.id);
  assert.equal(Number(again.json.booking.total_amount), again.json.priceBreakdown.totalAmount);
  assert.equal((await bookingRow(first.json.booking.id)).booking_status, "cancelled");
});

test("a guest holds one stay at a time: a new request releases their previous hold", async () => {
  const villaA = await env.seedVilla();
  const villaB = await env.seedVilla();
  const me = await env.createUser();
  const other = await env.createUser();
  const first = await book(me.token, villaA, daysFromNow(230), daysFromNow(233));
  assert.equal(first.status, 201);
  const second = await book(me.token, villaB, daysFromNow(230), daysFromNow(233));
  assert.equal(second.status, 201);

  assert.equal((await bookingRow(first.json.booking.id)).booking_status, "cancelled");
  assert.equal((await book(other.token, villaA, daysFromNow(230), daysFromNow(233))).status, 201);
  // Changing dates in the same villa also works: the old hold no longer blocks them.
  const moved = await book(me.token, villaB, daysFromNow(231), daysFromNow(234));
  assert.equal(moved.status, 201);
  assert.equal((await bookingRow(second.json.booking.id)).booking_status, "cancelled");
});

test("a request that fails keeps the guest's existing hold", async () => {
  const villaId = await env.seedVilla();
  const me = await env.createUser();
  const other = await env.createUser();
  const taken = await book(other.token, villaId, daysFromNow(240), daysFromNow(242));
  assert.equal(taken.status, 201);
  const mine = await book(me.token, villaId, daysFromNow(243), daysFromNow(245));
  assert.equal(mine.status, 201);
  assert.equal((await book(me.token, villaId, daysFromNow(241), daysFromNow(243))).status, 409);
  assert.equal((await bookingRow(mine.json.booking.id)).booking_status, "pending");
});

test("one guest booking two villas at once ends up holding exactly one", async () => {
  for (let round = 0; round < 5; round++) {
    const villaA = await env.seedVilla();
    const villaB = await env.seedVilla();
    const me = await env.createUser();
    const results = await Promise.all([
      book(me.token, villaA, daysFromNow(250), daysFromNow(252)),
      book(me.token, villaB, daysFromNow(250), daysFromNow(252)),
    ]);
    assert.deepEqual(results.map((r) => r.status), [201, 201]);
    const { rows } = await env.pool.query(
      "SELECT count(*)::int AS n FROM bookings WHERE guest_id = $1 AND booking_status = 'pending' AND hold_expires_at > NOW()",
      [me.id],
    );
    assert.equal(rows[0].n, 1, `round ${round}`);
  }
});

test("only a live hold can be confirmed: not an expired, cancelled or confirmed one", async () => {
  // No route confirms a booking until P3-3; this is the guard it will call.
  const { markBookingPaid } = await import("../db.js");
  const villaId = await env.seedVilla();
  const me = await env.createUser();

  const live = await book(me.token, villaId, daysFromNow(260), daysFromNow(262));
  const confirmed = await markBookingPaid(live.json.booking.id);
  assert.equal(confirmed.outcome, "confirmed");
  assert.equal(confirmed.booking.booking_status, "confirmed");
  assert.equal(confirmed.booking.payment_status, "paid");
  // Capture and webhook both report the payment: the second is not a refund case.
  const again = await markBookingPaid(live.json.booking.id);
  assert.equal(again.outcome, "already_confirmed");
  assert.equal(again.booking.booking_status, "confirmed");

  const expired = await book(me.token, villaId, daysFromNow(270), daysFromNow(272));
  await expireHold(expired.json.booking.id);
  assert.equal((await markBookingPaid(expired.json.booking.id)).outcome, "not_live");
  assert.equal((await bookingRow(expired.json.booking.id)).booking_status, "pending");

  const cancelled = await book(me.token, villaId, daysFromNow(280), daysFromNow(282));
  await env.api(`/api/bookings/${cancelled.json.booking.id}/cancel`, { method: "POST", token: me.token });
  assert.equal((await markBookingPaid(cancelled.json.booking.id)).outcome, "not_live");
  assert.equal((await bookingRow(cancelled.json.booking.id)).booking_status, "cancelled");

  assert.deepEqual(await markBookingPaid(999999999), { outcome: "not_found", booking: null });
});

test("a write that skips the villa lock still cannot double book: the constraint's 23P01 is a 409", async () => {
  // Another connection inserts a confirmed stay without the lock and holds its
  // transaction open. The request does not see the uncommitted row, so its own
  // check passes and its INSERT waits on the constraint. Commit only once it is
  // waiting there, so this exercises the 23P01 path and not the app check.
  const villaId = await env.seedVilla();
  const owner = await env.createUser();
  const me = await env.createUser();
  const client = await env.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO bookings (booking_number, villa_id, guest_id, check_in_date, check_out_date, booking_status, payment_status)
       VALUES ('BK-NOLOCK', $1, $2, $3, $4, 'confirmed', 'paid')`,
      [villaId, owner.id, daysFromNow(300), daysFromNow(302)],
    );
    const request = book(me.token, villaId, daysFromNow(301), daysFromNow(303));
    let waiting = false;
    for (let i = 0; i < 200 && !waiting; i += 1) {
      const { rows } = await env.pool.query(
        `SELECT 1 FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query LIKE '%INSERT INTO bookings%' AND pid <> pg_backend_pid()`,
      );
      waiting = rows.length > 0;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(waiting, "the request's INSERT should be waiting on the uncommitted row");
    await client.query("COMMIT");
    const res = await request;
    assert.equal(res.status, 409);
    assert.equal(res.json.error, "Selected dates are no longer available");
  } finally {
    await client.query("ROLLBACK").catch(() => {}); // no-op after COMMIT
    client.release();
  }
  const { rows } = await env.pool.query("SELECT count(*)::int AS n FROM bookings WHERE guest_id = $1", [me.id]);
  assert.equal(rows[0].n, 0);
});

// ───────────── Input validation and stay rules (PLAN P1-5) ─────────────

test("guest count above villa capacity is rejected", async () => {
  const villaId = await env.seedVilla({ capacity: 4 });
  const me = await env.createUser();
  for (const guests of [9, 5]) {
    const res = await book(me.token, villaId, daysFromNow(100), daysFromNow(102), guests);
    assert.equal(res.status, 400, `${guests} guests`);
    assert.match(res.json.error, /at most 4 guests/);
  }
  assert.equal((await book(me.token, villaId, daysFromNow(100), daysFromNow(102), 4)).status, 201);
});

test("guests must be a whole number from 1", async () => {
  const villaId = await env.seedVilla();
  const me = await env.createUser();
  for (const guests of [0, -1, 2.5, "2", null, undefined, [2]]) {
    const res = await env.api("/api/bookings", {
      token: me.token,
      body: { villaId, checkInDate: daysFromNow(100), checkOutDate: daysFromNow(102), guests },
    });
    assert.equal(res.status, 400, JSON.stringify(guests));
    assert.match(res.json.error, /^guests: /);
  }
});

test("a stay must fit the villa's minimum and maximum nights", async () => {
  const villaId = await env.seedVilla();
  await env.pool.query("UPDATE properties SET min_nights = 3, max_nights = 7 WHERE villa_id = $1", [villaId]);
  const me = await env.createUser();
  const short = await book(me.token, villaId, daysFromNow(110), daysFromNow(112));
  assert.equal(short.status, 400);
  assert.match(short.json.error, /at least 3 nights/);
  const long = await book(me.token, villaId, daysFromNow(110), daysFromNow(118));
  assert.equal(long.status, 400);
  assert.match(long.json.error, /at most 7 nights/);
  assert.equal((await book(me.token, villaId, daysFromNow(110), daysFromNow(113))).status, 201);
  assert.equal((await book(me.token, villaId, daysFromNow(120), daysFromNow(127))).status, 201);
});

test("by default a villa takes 1 to 30 nights that check out at most 18 months from today", async () => {
  const villaId = await env.seedVilla();
  const me = await env.createUser();
  assert.equal((await book(me.token, villaId, daysFromNow(130), daysFromNow(131))).status, 201);
  assert.equal((await book(me.token, villaId, daysFromNow(130), daysFromNow(160))).status, 201);
  assert.equal((await book(me.token, villaId, daysFromNow(130), daysFromNow(161))).status, 400);

  const windowEnd = addMonths(todayInVillaTz(), 18);
  assert.equal((await book(me.token, villaId, addDays(windowEnd, -2), windowEnd)).status, 201);
  const beyond = await book(me.token, villaId, addDays(windowEnd, -1), addDays(windowEnd, 1));
  assert.equal(beyond.status, 400);
  assert.match(beyond.json.error, new RegExp(`check out by ${windowEnd}`));
  // Before P1-5 this priced ~2.9 million nights one by one.
  assert.equal((await book(me.token, villaId, daysFromNow(1), "9999-12-31")).status, 400);
});

test("a booking request is checked field by field before anything is booked", async () => {
  const villaId = await env.seedVilla();
  const me = await env.createUser();
  const good = { villaId, checkInDate: daysFromNow(140), checkOutDate: daysFromNow(142), guests: 2 };
  for (const [body, field] of [
    [{ ...good, villaId: undefined }, "villaId"],
    [{ ...good, villaId: 7 }, "villaId"],
    [{ ...good, villaId: "sun\u0000rise" }, "villaId"],
    [{ ...good, villaId: "../sunrise" }, "villaId"],
    [{ ...good, checkInDate: 20310708 }, "checkInDate/checkOutDate"],
    [{ ...good, checkInDate: [daysFromNow(140)] }, "checkInDate/checkOutDate"],
    [{ ...good, checkOutDate: "2031-02-29" }, "checkInDate/checkOutDate"],
    [{ ...good, checkOutDate: daysFromNow(140) }, "checkInDate/checkOutDate"],
    [[good], null],
  ]) {
    const res = await env.api("/api/bookings", { token: me.token, body });
    assert.equal(res.status, 400, JSON.stringify(body));
    if (field) assert.ok(res.json.error.startsWith(`${field}: `), `${res.json.error} for ${JSON.stringify(body)}`);
  }
  assert.equal((await env.api("/api/bookings", { token: me.token, body: { ...good, villaId: "no-such-villa" } })).status, 404);
  const { rows } = await env.pool.query("SELECT count(*)::int AS n FROM bookings WHERE guest_id = $1", [me.id]);
  assert.equal(rows[0].n, 0);
});

// ───────────── Known gaps. Remove `todo` when the PLAN task is done. ─────────────

test("a payment that arrives for an expired hold is queued for a full refund", { todo: "PLAN P3-3" }, async () => {
  // P1-4 only refuses to confirm it (above). P3-3 decides what happens to the
  // money: a full refund through the refunds table of P3-2.
  const { markBookingPaid } = await import("../db.js");
  const villaId = await env.seedVilla();
  const me = await env.createUser();
  const held = await book(me.token, villaId, daysFromNow(290), daysFromNow(292));
  await expireHold(held.json.booking.id);
  await markBookingPaid(held.json.booking.id);
  const { rows } = await env.pool.query("SELECT amount FROM refunds WHERE booking_id = $1", [held.json.booking.id]);
  assert.equal(rows.length, 1);
});
