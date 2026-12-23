// PLAN P1-3: host blocks are ranges of nights, bookings and blocks decide
// availability in one place, and a public calendar shows which nights are free
// without saying anything about who booked them (CLAUDE.md invariants 2, 3, 10).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { todayInVillaTz, addDays, addMonths } from "../lib/dates.js";
import { CAPTURE_ANSWER_WAIT_MINUTES } from "../lib/payments/timing.js";

let env;
let guest;
let host;
before(async () => {
  env = await startTestEnv();
  host = await env.createUser({ role: "host" });
});
// A new guest for each test: one account may start only MAX_HOLDS_PER_HOUR
// holds an hour (P1-8), and these tests hold many stays.
beforeEach(async () => {
  guest = await env.createUser({ name: "Private Guestname" });
});
after(() => env?.stop());

const book = (token, villaId, checkInDate, checkOutDate) =>
  env.api("/api/bookings", { token, body: { villaId, checkInDate, checkOutDate, guests: 2 } });

const block = (villaId, startDate, endDate, { token = host.token, reason } = {}) =>
  env.api(`/api/properties/${villaId}/blocks`, { token, body: { startDate, endDate, reason } });

const unblock = (villaId, startDate, endDate, { token = host.token } = {}) =>
  env.api(`/api/properties/${villaId}/blocks?startDate=${startDate}&endDate=${endDate}`, { method: "DELETE", token });

const calendar = (villaId, from, to) => env.api(`/api/properties/${villaId}/calendar?from=${from}&to=${to}`);

const blockedNights = async (villaId) => {
  const res = await env.api("/api/blocked-dates", { token: host.token });
  assert.equal(res.status, 200);
  return res.json.blockedDates[villaId] ?? [];
};

const availableByDate = (res) => Object.fromEntries(res.json.days.map((d) => [d.date, d.available]));

// ───────────── Public calendar ─────────────

test("calendar: booked and blocked nights are unavailable, checkout and block-end days are free", async () => {
  const villaId = await env.seedVilla();
  await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(20), checkOut: daysFromNow(23) });
  assert.equal((await block(villaId, daysFromNow(25), daysFromNow(27))).status, 201);

  const res = await calendar(villaId, daysFromNow(19), daysFromNow(28));
  assert.equal(res.status, 200);
  assert.equal(res.json.from, daysFromNow(19));
  assert.equal(res.json.to, daysFromNow(28));
  assert.deepEqual(res.json.days.map((d) => d.date), Array.from({ length: 9 }, (_, i) => daysFromNow(19 + i)));
  const available = availableByDate(res);
  assert.equal(available[daysFromNow(19)], true);
  assert.equal(available[daysFromNow(20)], false);
  assert.equal(available[daysFromNow(22)], false);
  assert.equal(available[daysFromNow(23)], true, "checkout day is a possible check-in");
  assert.equal(available[daysFromNow(24)], true);
  assert.equal(available[daysFromNow(25)], false);
  assert.equal(available[daysFromNow(26)], false);
  assert.equal(available[daysFromNow(27)], true, "a block's end date is not blocked");
});

test("calendar reveals nothing about bookings or blocks beyond available/price (and each day's minimum stay, a villa rule)", async () => {
  const villaId = await env.seedVilla();
  const bookingId = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(30), checkOut: daysFromNow(32) });
  const { rows } = await env.pool.query("SELECT booking_number FROM bookings WHERE id = $1", [bookingId]);
  await block(villaId, daysFromNow(33), daysFromNow(34), { reason: "Owner family visit" });

  const res = await calendar(villaId, daysFromNow(29), daysFromNow(35));
  assert.deepEqual(Object.keys(res.json).sort(), ["days", "from", "stayRules", "to", "villaId"]);
  assert.deepEqual(Object.keys(res.json.stayRules).sort(), ["lastCheckOut", "maxGuests", "maxNights", "minNights"]);
  for (const day of res.json.days) assert.deepEqual(Object.keys(day).sort(), ["available", "date", "minNights", "price"]);
  for (const secret of [guest.email, "Private Guestname", rows[0].booking_number, "Owner family visit", "confirmed", "guest_id"]) {
    assert.ok(!res.text.includes(secret), `calendar response leaks ${secret}`);
  }
});

test("calendar needs no login, and cancelled bookings free their nights", async () => {
  const villaId = await env.seedVilla();
  await env.seedBooking({
    villaId,
    guestId: guest.id,
    checkIn: daysFromNow(40),
    checkOut: daysFromNow(42),
    bookingStatus: "cancelled",
  });
  const res = await calendar(villaId, daysFromNow(40), daysFromNow(42));
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.days.map((d) => d.available), [true, true]);
});

test("calendar: nights before the villa's today are unavailable, today is available", async () => {
  const villaId = await env.seedVilla();
  const today = todayInVillaTz();
  const res = await calendar(villaId, addDays(today, -2), addDays(today, 2));
  assert.deepEqual(res.json.days.map((d) => d.available), [false, false, true, true]);
});

test("calendar prices are what a booking of those nights is charged", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  const peak = await env.api(`/api/properties/${villaId}/pricing`, {
    token: host.token,
    body: { startDate: daysFromNow(51), endDate: daysFromNow(52), pricePerNight: 250, label: "Peak" },
  });
  assert.equal(peak.status, 201);

  const res = await calendar(villaId, daysFromNow(50), daysFromNow(54));
  assert.deepEqual(res.json.days.map((d) => d.price), [100, 250, 250, 100]);

  const created = await book(guest.token, villaId, daysFromNow(50), daysFromNow(54));
  assert.equal(created.status, 201);
  const nightsTotal = res.json.days.reduce((sum, d) => sum + d.price, 0);
  assert.equal(created.json.priceBreakdown.nightlyTotal, nightsTotal);
});

test("calendar and availability: unknown villa is 404", async () => {
  assert.equal((await calendar("no-such-villa", daysFromNow(1), daysFromNow(3))).status, 404);
  const res = await env.api(
    `/api/properties/no-such-villa/availability?checkInDate=${daysFromNow(1)}&checkOutDate=${daysFromNow(3)}`,
  );
  assert.equal(res.status, 404);
});

test("calendar rejects missing, malformed, inverted and over-long ranges with 400", async () => {
  const villaId = await env.seedVilla();
  for (const query of [
    "",
    `from=${daysFromNow(1)}`,
    `to=${daysFromNow(1)}`,
    `from=today&to=${daysFromNow(3)}`,
    `from=20310708&to=20310710`,
    `from=2031-02-29&to=2031-03-02`,
    `from=${daysFromNow(5)}&to=${daysFromNow(5)}`,
    `from=${daysFromNow(5)}&to=${daysFromNow(3)}`,
    `from=${daysFromNow(1)}&to=${daysFromNow(1 + 367)}`,
    `from=${daysFromNow(1)}&from=${daysFromNow(2)}&to=${daysFromNow(3)}`,
  ]) {
    const res = await env.api(`/api/properties/${villaId}/calendar?${query}`);
    assert.equal(res.status, 400, query);
  }
  assert.equal((await calendar(villaId, daysFromNow(1), daysFromNow(1 + 366))).status, 200);
});

test("availability: a check-in before the villa's today is not available, today is", async () => {
  const villaId = await env.seedVilla();
  const today = todayInVillaTz();
  const availability = (checkIn, checkOut) =>
    env.api(`/api/properties/${villaId}/availability?checkInDate=${checkIn}&checkOutDate=${checkOut}`);
  assert.equal((await availability(addDays(today, -1), addDays(today, 2))).json.available, false);
  assert.equal((await availability(today, addDays(today, 2))).json.available, true);
});

test("availability rejects malformed and inverted ranges with 400 instead of answering", async () => {
  // An inverted range used to come back available:true even over a booking (#24).
  const villaId = await env.seedVilla();
  await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(60), checkOut: daysFromNow(63) });
  for (const [checkIn, checkOut] of [
    [daysFromNow(62), daysFromNow(61)],
    [daysFromNow(61), daysFromNow(61)],
    ["today", daysFromNow(61)],
    ["2031-02-30", "2031-03-02"],
  ]) {
    const res = await env.api(`/api/properties/${villaId}/availability?checkInDate=${checkIn}&checkOutDate=${checkOut}`);
    assert.equal(res.status, 400, `${checkIn}..${checkOut}`);
  }
});

// ───────────── Stay rules and villa ids (PLAN P1-5) ─────────────

const setStayRules = (villaId, { minNights = 1, maxNights = 30, windowMonths = 18 }) =>
  env.pool.query(
    "UPDATE properties SET min_nights = $2, max_nights = $3, booking_window_months = $4 WHERE villa_id = $1",
    [villaId, minNights, maxNights, windowMonths],
  );

test("calendar: nights past the booking window are unavailable, and the villa's stay rules come with it", async () => {
  const villaId = await env.seedVilla({ capacity: 6 });
  await setStayRules(villaId, { minNights: 2, maxNights: 14, windowMonths: 2 });
  const windowEnd = addMonths(todayInVillaTz(), 2);
  const res = await calendar(villaId, addDays(windowEnd, -2), addDays(windowEnd, 2));
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.days.map((d) => d.available), [true, true, false, false]);
  assert.deepEqual(res.json.stayRules, { minNights: 2, maxNights: 14, maxGuests: 6, lastCheckOut: windowEnd });
});

test("availability: a stay the villa does not take is not available, with the reason", async () => {
  const villaId = await env.seedVilla();
  await setStayRules(villaId, { minNights: 3, maxNights: 7, windowMonths: 2 });
  const availability = async (checkIn, checkOut) => {
    const res = await env.api(`/api/properties/${villaId}/availability?checkInDate=${checkIn}&checkOutDate=${checkOut}`);
    assert.equal(res.status, 200, `${checkIn}..${checkOut}`);
    return res.json;
  };
  assert.deepEqual(await availability(daysFromNow(10), daysFromNow(13)), { available: true });
  assert.match((await availability(daysFromNow(10), daysFromNow(12))).reason, /at least 3 nights/);
  assert.match((await availability(daysFromNow(10), daysFromNow(18))).reason, /at most 7 nights/);
  const windowEnd = addMonths(todayInVillaTz(), 2);
  assert.equal((await availability(addDays(windowEnd, -3), windowEnd)).available, true);
  const beyond = await availability(addDays(windowEnd, -2), addDays(windowEnd, 1));
  assert.equal(beyond.available, false);
  assert.match(beyond.reason, /check out by/);
  await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(20), checkOut: daysFromNow(23) });
  const taken = await availability(daysFromNow(21), daysFromNow(24));
  assert.equal(taken.available, false);
  assert.ok(!JSON.stringify(taken).includes(guest.email));
});

test("a malformed villa id in a path is a 400 before any query, on public and host routes (#38)", async () => {
  // A NUL byte used to reach PostgreSQL and come back as a 500.
  const range = `from=${daysFromNow(1)}&to=${daysFromNow(3)}`;
  for (const bad of ["sun\u0000rise", "sun rise", "a".repeat(51), "villa.1"]) {
    const id = encodeURIComponent(bad);
    for (const path of [
      `/api/properties/${id}/calendar?${range}`,
      `/api/properties/${id}/availability?checkInDate=${daysFromNow(1)}&checkOutDate=${daysFromNow(3)}`,
      `/api/properties/${id}/reviews`,
      `/api/properties/${id}/pricing`,
      `/api/properties/${id}/photos`,
      `/api/properties/${id}/sections`,
    ]) {
      const res = await env.api(path);
      assert.equal(res.status, 400, path);
      assert.match(res.json.error, /^villaId: /);
    }
    assert.equal((await block(id, daysFromNow(1), daysFromNow(2))).status, 400);
    assert.equal((await unblock(id, daysFromNow(1), daysFromNow(2))).status, 400);
  }
  // A well-formed id of no villa is still a 404.
  assert.equal((await calendar("no-such-villa", daysFromNow(1), daysFromNow(3))).status, 404);
  // Percent-encoding Express cannot decode: its own 400, no longer turned into a 500.
  assert.equal((await env.api(`/api/properties/%E0%A4%A/calendar?${range}`)).status, 400);
});

test("a request body that is not JSON is a 400, not a 500", async () => {
  for (const body of ["{bad", "not json"]) {
    const res = await fetch(`${env.baseUrl}/api/bookings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${guest.token}` },
      body,
    });
    assert.equal(res.status, 400, body);
  }
});

test("the host cannot create a villa whose id the villa routes would refuse", async () => {
  const save = (configs) => env.api("/api/villa-configs", { method: "PUT", token: host.token, body: { configs } });
  const goodId = `villa-${Date.now().toString(36)}`;
  for (const bad of ["villa 3", "빌라3", "a".repeat(51)]) {
    const res = await save({ [goodId]: { name: "Good" }, [bad]: { name: "Bad" } });
    assert.equal(res.status, 400, bad);
    assert.match(res.json.error, /^villaId: /);
  }
  const { rows } = await env.pool.query("SELECT villa_id FROM villa_configs WHERE villa_id = $1", [goodId]);
  assert.equal(rows.length, 0, "nothing is saved when one id is refused");
  assert.equal((await save({ [goodId]: { name: "Good" } })).status, 200);
});

// ───────────── Host blocks ─────────────

test("a block covers [startDate, endDate): bookings may end on its first night and start on its end date", async () => {
  const villaId = await env.seedVilla();
  const created = await block(villaId, daysFromNow(70), daysFromNow(73), { reason: "maintenance" });
  assert.equal(created.status, 201);
  assert.equal(created.json.block.start_date, daysFromNow(70));
  assert.equal(created.json.block.end_date, daysFromNow(73));
  assert.deepEqual(await blockedNights(villaId), [daysFromNow(70), daysFromNow(71), daysFromNow(72)]);

  assert.equal((await book(guest.token, villaId, daysFromNow(72), daysFromNow(74))).status, 409);
  assert.equal((await book(guest.token, villaId, daysFromNow(68), daysFromNow(71))).status, 409);
  assert.equal((await book(guest.token, villaId, daysFromNow(68), daysFromNow(75))).status, 409, "a stay spanning the block");
  assert.equal((await book(guest.token, villaId, daysFromNow(68), daysFromNow(70))).status, 201);
  assert.equal((await book(guest.token, villaId, daysFromNow(73), daysFromNow(75))).status, 201);
});

test("blocking nights that hold a confirmed booking is refused with 409 and stores nothing", async () => {
  const villaId = await env.seedVilla();
  await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(80), checkOut: daysFromNow(83) });

  assert.equal((await block(villaId, daysFromNow(82), daysFromNow(84))).status, 409);
  assert.equal((await block(villaId, daysFromNow(79), daysFromNow(81))).status, 409);
  assert.equal((await block(villaId, daysFromNow(75), daysFromNow(90))).status, 409);
  assert.deepEqual(await blockedNights(villaId), []);

  // The checkout day and the night before check-in are not booked.
  assert.equal((await block(villaId, daysFromNow(83), daysFromNow(84))).status, 201);
  assert.equal((await block(villaId, daysFromNow(79), daysFromNow(80))).status, 201);
  assert.deepEqual(await blockedNights(villaId), [daysFromNow(79), daysFromNow(83)]);
});

test("unblocking a range frees exactly those nights and keeps the rest of a longer block", async () => {
  const villaId = await env.seedVilla();
  assert.equal((await block(villaId, daysFromNow(90), daysFromNow(95), { reason: "renovation" })).status, 201);

  const res = await unblock(villaId, daysFromNow(92), daysFromNow(93));
  assert.equal(res.status, 200);
  assert.deepEqual(await blockedNights(villaId), [daysFromNow(90), daysFromNow(91), daysFromNow(93), daysFromNow(94)]);
  const { rows } = await env.pool.query(
    "SELECT start_date, end_date, reason FROM availability_blocks WHERE villa_id = $1 ORDER BY start_date",
    [villaId],
  );
  assert.deepEqual(rows, [
    { start_date: daysFromNow(90), end_date: daysFromNow(92), reason: "renovation" },
    { start_date: daysFromNow(93), end_date: daysFromNow(95), reason: "renovation" },
  ]);

  assert.equal((await book(guest.token, villaId, daysFromNow(92), daysFromNow(93))).status, 201);

  // Unblocking across both pieces and beyond them, then again: nothing left, still 200.
  assert.equal((await unblock(villaId, daysFromNow(85), daysFromNow(100))).status, 200);
  assert.deepEqual(await blockedNights(villaId), []);
  assert.equal((await unblock(villaId, daysFromNow(85), daysFromNow(100))).status, 200);
});

test("two unblocks cutting the same block at once both take effect", async () => {
  // Without a per-villa lock the second DELETE skips the row the first one
  // replaced and never sees the new pieces, so one unblock was silently lost.
  for (let round = 0; round < 5; round++) {
    const villaId = await env.seedVilla();
    assert.equal((await block(villaId, daysFromNow(140), daysFromNow(150))).status, 201);
    const results = await Promise.all([
      unblock(villaId, daysFromNow(142), daysFromNow(143)),
      unblock(villaId, daysFromNow(146), daysFromNow(147)),
    ]);
    assert.deepEqual(results.map((r) => r.status), [200, 200]);
    assert.deepEqual(
      await blockedNights(villaId),
      [140, 141, 143, 144, 145, 147, 148, 149].map(daysFromNow),
      `round ${round}`,
    );
  }
});

test("overlapping blocks count once, and unblocking clears every block on those nights", async () => {
  const villaId = await env.seedVilla();
  await block(villaId, daysFromNow(110), daysFromNow(113));
  await block(villaId, daysFromNow(112), daysFromNow(115));
  assert.deepEqual(await blockedNights(villaId), [110, 111, 112, 113, 114].map(daysFromNow));
  await unblock(villaId, daysFromNow(112), daysFromNow(113));
  assert.deepEqual(await blockedNights(villaId), [110, 111, 113, 114].map(daysFromNow));
});

test("blocks are per villa", async () => {
  const blocked = await env.seedVilla();
  const other = await env.seedVilla();
  await block(blocked, daysFromNow(120), daysFromNow(122));
  assert.equal((await book(guest.token, other, daysFromNow(120), daysFromNow(122))).status, 201);
  await unblock(other, daysFromNow(120), daysFromNow(122));
  assert.deepEqual(await blockedNights(blocked), [daysFromNow(120), daysFromNow(121)]);
});

test("block endpoints: host only (401 without login, 403 for a guest)", async () => {
  const villaId = await env.seedVilla();
  assert.equal((await block(villaId, daysFromNow(130), daysFromNow(131), { token: null })).status, 401);
  assert.equal((await block(villaId, daysFromNow(130), daysFromNow(131), { token: guest.token })).status, 403);
  await block(villaId, daysFromNow(130), daysFromNow(131));
  assert.equal((await unblock(villaId, daysFromNow(130), daysFromNow(131), { token: null })).status, 401);
  assert.equal((await unblock(villaId, daysFromNow(130), daysFromNow(131), { token: guest.token })).status, 403);
  assert.deepEqual(await blockedNights(villaId), [daysFromNow(130)]);
});

test("block endpoints: unknown villa 404, bad input 400", async () => {
  const villaId = await env.seedVilla();
  assert.equal((await block("no-such-villa", daysFromNow(1), daysFromNow(2))).status, 404);
  assert.equal((await unblock("no-such-villa", daysFromNow(1), daysFromNow(2))).status, 404);

  for (const [startDate, endDate] of [
    [undefined, daysFromNow(2)],
    [daysFromNow(1), undefined],
    ["0050-01-01", "0050-01-02"],
    ["2031-07-08 BC", "2031-07-09"],
    ["2031-02-30", "2031-03-02"],
    ["today", daysFromNow(2)],
    ["20310708", "20310709"],
    [daysFromNow(5), daysFromNow(5)],
    [daysFromNow(5), daysFromNow(4)],
    [daysFromNow(1), daysFromNow(1 + 732)], // longer than two years
  ]) {
    assert.equal((await block(villaId, startDate, endDate)).status, 400, `block ${startDate}..${endDate}`);
  }
  for (const [startDate, endDate] of [
    ["today", daysFromNow(2)],
    [daysFromNow(5), daysFromNow(4)],
  ]) {
    assert.equal((await unblock(villaId, startDate, endDate)).status, 400, `unblock ${startDate}..${endDate}`);
  }
  for (const reason of [42, { text: "x" }, "x".repeat(501)]) {
    assert.equal((await block(villaId, daysFromNow(1), daysFromNow(2), { reason })).status, 400, `reason ${reason}`);
  }
  assert.equal((await block(villaId, daysFromNow(1), daysFromNow(1 + 731))).status, 201);
  assert.equal((await unblock(villaId, daysFromNow(1), daysFromNow(1 + 731))).status, 200);
  assert.deepEqual(await blockedNights(villaId), []);
});

test("the database refuses a block without a range of at least one night", async () => {
  const villaId = await env.seedVilla();
  const insert = (columns, values) =>
    env.pool.query(`INSERT INTO availability_blocks (villa_id, ${columns}) VALUES ($1, ${values})`, [villaId]);
  await assert.rejects(insert("start_date, end_date", "'2031-07-08', '2031-07-08'"), /check constraint/);
  await assert.rejects(insert("start_date, end_date", "'2031-07-09', '2031-07-08'"), /check constraint/);
  // What the pre-P1-3 toggle wrote: one date, no range. It must fail loudly
  // rather than store a block nothing reads.
  await assert.rejects(insert("block_date", "'2031-07-08'"), /null value in column "start_date"/);
});

test("the old one-date toggle endpoint is gone", async () => {
  const villaId = await env.seedVilla();
  const res = await env.api("/api/blocked-dates", { token: host.token, body: { villaId, date: daysFromNow(1) } });
  assert.equal(res.status, 404);
});

test("a guest's unexpired hold takes its nights in the calendar, availability and host blocks", async () => {
  const villaId = await env.seedVilla();
  const held = await book(guest.token, villaId, daysFromNow(160), daysFromNow(162));
  assert.equal(held.status, 201);
  assert.equal(held.json.booking.booking_status, "pending");

  assert.deepEqual((await calendar(villaId, daysFromNow(160), daysFromNow(162))).json.days.map((d) => d.available), [false, false]);
  const availability = await env.api(
    `/api/properties/${villaId}/availability?checkInDate=${daysFromNow(161)}&checkOutDate=${daysFromNow(163)}`,
  );
  assert.equal(availability.json.available, false);
  assert.equal((await block(villaId, daysFromNow(161), daysFromNow(162))).status, 409);
});

// PLAN P1-6: a guest who goes back from checkout to the calendar must not see
// their own hold as someone else's booking. A new request of theirs releases
// or reuses that hold (createBookingHold), so for them those nights are open.
test("a signed-in guest's own hold is open to them in the calendar and availability, taken for everyone else", async () => {
  const villaId = await env.seedVilla();
  const me = await env.createUser();
  const other = await env.createUser();
  const from = daysFromNow(180);
  const to = daysFromNow(183);
  assert.equal((await book(me.token, villaId, from, to)).status, 201);

  const nights = async (token) => {
    const res = await env.api(`/api/properties/${villaId}/calendar?from=${from}&to=${to}`, { token });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("vary") ?? "", /authorization/i, "answers differ per signed-in guest");
    return res.json.days.map((d) => d.available);
  };
  assert.deepEqual(await nights(me.token), [true, true, true], "own hold");
  assert.deepEqual(await nights(other.token), [false, false, false], "another guest");
  assert.deepEqual(await nights(undefined), [false, false, false], "anonymous");
  assert.deepEqual(await nights("not-a-token"), [false, false, false], "a bad token is anonymous, not an error");

  const availability = async (token, checkIn, checkOut) =>
    (await env.api(`/api/properties/${villaId}/availability?checkInDate=${checkIn}&checkOutDate=${checkOut}`, { token }))
      .json.available;
  assert.equal(await availability(me.token, daysFromNow(181), daysFromNow(184)), true);
  assert.equal(await availability(other.token, daysFromNow(181), daysFromNow(184)), false);

  // What the calendar offered is what the server takes: an overlapping stay
  // replaces the hold.
  const again = await book(me.token, villaId, daysFromNow(181), daysFromNow(184));
  assert.equal(again.status, 201);
  assert.deepEqual(await nights(other.token), [true, false, false]);
});

test("a guest's own hold whose PayPal payment is being processed stays taken, even for them", async () => {
  // Releasing it would cancel a booking that is being paid for (#50).
  const villaId = await env.seedVilla();
  const me = await env.createUser();
  const from = daysFromNow(190);
  const to = daysFromNow(192);
  const held = await book(me.token, villaId, from, to);
  assert.equal(held.status, 201);
  await env.pool.query(
    `INSERT INTO payments (booking_id, provider, provider_reference, amount, amount_minor, currency, status, provider_capture_id, metadata)
     VALUES ($1, 'paypal', $2, 100, 10000, 'USD', 'pending', $3, '{}'::jsonb)`,
    [held.json.booking.id, `ORDER-P16-${held.json.booking.id}`, `CAPTURE-P16-${held.json.booking.id}`],
  );
  const res = await env.api(`/api/properties/${villaId}/calendar?from=${from}&to=${to}`, { token: me.token });
  assert.deepEqual(res.json.days.map((d) => d.available), [false, false]);
});

test("a guest's own hold whose capture call just got no answer stays taken for them while PayPal may finish it (#154)", async () => {
  const villaId = await env.seedVilla();
  const me = await env.createUser();
  const other = await env.createUser();
  const from = daysFromNow(195);
  const to = daysFromNow(197);
  const held = await book(me.token, villaId, from, to);
  assert.equal(held.status, 201);
  const id = held.json.booking.id;
  await env.pool.query(
    `INSERT INTO payments (booking_id, provider, provider_reference, amount, amount_minor, currency, status, metadata)
     VALUES ($1, 'paypal', $2, 100, 10000, 'USD', 'pending', jsonb_build_object('capture_unanswered_at', clock_timestamp()))`,
    [id, `ORDER-154-${id}`],
  );
  const nights = async (token) =>
    (await env.api(`/api/properties/${villaId}/calendar?from=${from}&to=${to}`, { token })).json.days.map((d) => d.available);
  const availability = async (token) =>
    (await env.api(`/api/properties/${villaId}/availability?checkInDate=${daysFromNow(196)}&checkOutDate=${daysFromNow(198)}`, { token }))
      .json.available;
  assert.deepEqual(await nights(me.token), [false, false]);
  assert.equal(await availability(me.token), false);
  assert.deepEqual(await nights(other.token), [false, false]);
  assert.deepEqual(await nights(undefined), [false, false]);
  // A new stay over them is refused for that payment, as the calendar shows (#152).
  const overlapping = await book(me.token, villaId, daysFromNow(196), daysFromNow(198));
  assert.equal(overlapping.status, 409, overlapping.text);
  assert.equal(overlapping.json.code, "OTHER_PAYMENT_IN_PROGRESS");

  // A definite no from PayPal (the payment failed) ends the wait at once.
  await env.pool.query("UPDATE payments SET status = 'failed' WHERE booking_id = $1", [id]);
  assert.deepEqual(await nights(me.token), [true, true]);
  await env.pool.query("UPDATE payments SET status = 'pending' WHERE booking_id = $1", [id]);
  assert.deepEqual(await nights(me.token), [false, false]);

  // Once PayPal has had its time to answer, the hold is open to them again,
  // like any hold of theirs, and still taken for everyone else.
  await env.pool.query(
    "UPDATE payments SET metadata = jsonb_build_object('capture_unanswered_at', NOW() - make_interval(mins => $2 + 1)) WHERE booking_id = $1",
    [id, CAPTURE_ANSWER_WAIT_MINUTES],
  );
  assert.deepEqual(await nights(me.token), [true, true]);
  assert.equal(await availability(me.token), true);
  assert.deepEqual(await nights(other.token), [false, false]);
});

test("the calendar tells a guest which nights are of their own stay PayPal may still be taking payment for, and tells nobody else (#163)", async () => {
  const villaId = await env.seedVilla();
  const me = await env.createUser();
  const other = await env.createUser();
  const from = daysFromNow(205);
  const to = daysFromNow(208);
  const held = await book(me.token, villaId, from, daysFromNow(207));
  assert.equal(held.status, 201);
  const id = held.json.booking.id;
  const flags = async (token) =>
    (await env.api(`/api/properties/${villaId}/calendar?from=${from}&to=${to}`, { token })).json.days.map((d) => d.yourPayment ?? null);
  // A hold of theirs nobody is paying for is open to them: nothing to say.
  assert.deepEqual(await flags(me.token), [null, null, null]);

  // A capture call PayPal did not answer.
  await env.pool.query(
    `INSERT INTO payments (booking_id, provider, provider_reference, amount, amount_minor, currency, status, metadata)
     VALUES ($1, 'paypal', $2, 100, 10000, 'USD', 'pending', jsonb_build_object('capture_unanswered_at', clock_timestamp()))`,
    [id, `ORDER-163-${id}`],
  );
  assert.deepEqual(await flags(me.token), [true, true, null]);
  assert.deepEqual(await flags(other.token), [null, null, null]);
  assert.deepEqual(await flags(undefined), [null, null, null]);
  // A capture PayPal is processing.
  await env.pool.query("UPDATE payments SET provider_capture_id = $2, metadata = '{}'::jsonb WHERE booking_id = $1", [id, `CAPTURE-163-${id}`]);
  assert.deepEqual(await flags(me.token), [true, true, null]);
  assert.deepEqual(await flags(other.token), [null, null, null]);
  assert.deepEqual(await flags(undefined), [null, null, null]);
  // A definite no: open to them again, nothing to say.
  await env.pool.query("UPDATE payments SET status = 'failed' WHERE booking_id = $1", [id]);
  assert.deepEqual(await flags(me.token), [null, null, null]);
  // Their confirmed stay is taken, with nothing to say either.
  await env.pool.query("UPDATE bookings SET booking_status = 'confirmed', payment_status = 'paid' WHERE id = $1", [id]);
  const days = (await env.api(`/api/properties/${villaId}/calendar?from=${from}&to=${to}`, { token: me.token })).json.days;
  assert.deepEqual(
    days.map((d) => [d.available, d.yourPayment ?? null]),
    [
      [false, null],
      [false, null],
      [true, null],
    ],
  );
});

test("the availability check tells a guest that nights are of their own stay PayPal may still be taking payment for, and tells nobody else (#170)", async () => {
  const villaId = await env.seedVilla();
  const me = await env.createUser();
  const other = await env.createUser();
  const held = await book(me.token, villaId, daysFromNow(210), daysFromNow(212));
  assert.equal(held.status, 201);
  const id = held.json.booking.id;
  await env.pool.query(
    `INSERT INTO payments (booking_id, provider, provider_reference, amount, amount_minor, currency, status, metadata)
     VALUES ($1, 'paypal', $2, 100, 10000, 'USD', 'pending', jsonb_build_object('capture_unanswered_at', clock_timestamp()))`,
    [id, `ORDER-170-${id}`],
  );
  const check = async (token, checkIn, checkOut) =>
    (await env.api(`/api/properties/${villaId}/availability?checkInDate=${daysFromNow(checkIn)}&checkOutDate=${daysFromNow(checkOut)}`, { token }))
      .json;
  const yours = "PayPal may still be taking your payment for a stay you are holding on some of these nights; check it in My bookings";
  // yourPayment: the search then does not ask them to try other dates
  // (noVillaAvailableNotice).
  assert.deepEqual(await check(me.token, 211, 213), { available: false, reason: yours, yourPayment: true });
  assert.deepEqual(await check(other.token, 211, 213), { available: false, reason: "Some of these nights are not available" });
  assert.deepEqual(await check(undefined, 211, 213), { available: false, reason: "Some of these nights are not available" });
  // Someone else's night too: both are said.
  assert.equal((await block(villaId, daysFromNow(212), daysFromNow(213))).status, 201);
  assert.deepEqual(await check(me.token, 211, 214), { available: false, reason: "Some of these nights are not available, and PayPal may still be taking your payment for a stay you are holding on some of them; check it in My bookings", yourPayment: true });
  assert.deepEqual(await check(other.token, 211, 214), { available: false, reason: "Some of these nights are not available" });
  assert.deepEqual(await check(undefined, 211, 214), { available: false, reason: "Some of these nights are not available" });
  // Their own confirmed stay is not a payment PayPal may still be taking.
  await env.seedBooking({ villaId, guestId: me.id, checkIn: daysFromNow(220), checkOut: daysFromNow(222) });
  assert.deepEqual(await check(me.token, 221, 223), { available: false, reason: "Some of these nights are not available" });
});

test("a booking request and a host block for the same night at once: exactly one succeeds", async () => {
  // Both take the villa lock; without it each could check before the other
  // wrote, leaving a booking on a blocked night (invariant 3). The exclusion
  // constraint only covers bookings against bookings.
  for (let round = 0; round < 5; round++) {
    const villaId = await env.seedVilla();
    const me = await env.createUser();
    const [booked, blocked] = await Promise.all([
      book(me.token, villaId, daysFromNow(170), daysFromNow(172)),
      block(villaId, daysFromNow(171), daysFromNow(172)),
    ]);
    assert.deepEqual([booked.status, blocked.status].sort(), [201, 409], `round ${round}`);
  }
});

test("a host may block nights whose hold has expired; the expired hold is cancelled", async () => {
  const villaId = await env.seedVilla();
  const held = await book(guest.token, villaId, daysFromNow(175), daysFromNow(177));
  await env.pool.query("UPDATE bookings SET hold_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1", [held.json.booking.id]);
  assert.equal((await block(villaId, daysFromNow(175), daysFromNow(177))).status, 201);
  const { rows } = await env.pool.query("SELECT booking_status FROM bookings WHERE id = $1", [held.json.booking.id]);
  assert.equal(rows[0].booking_status, "cancelled");
});
