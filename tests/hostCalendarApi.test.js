// PLAN P2-4: the host's price calendar over the API, and #70: a villa's
// longest stay never drops below the minimum stay of a season still to come.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { WEEKEND_NIGHTS } from "../lib/pricing.js";
import { weekdayOf } from "../lib/dates.js";

let env;
let host;
let guest;
before(async () => {
  env = await startTestEnv();
  host = await env.createUser({ role: "host" });
  guest = await env.createUser();
});
after(() => env?.stop());

const hostCalendar = (villaId, from, to, token = host.token) =>
  env.api(`/api/properties/${villaId}/host-calendar?${new URLSearchParams({ from, to })}`, { token });
const setPricing = (villaId, body) => env.api(`/api/properties/${villaId}`, { method: "PUT", token: host.token, body });
const addSeason = (villaId, body) => env.api(`/api/properties/${villaId}/seasons`, { token: host.token, body });
const addPriceRule = (villaId, body) => env.api(`/api/properties/${villaId}/pricing`, { token: host.token, body });
const book = (villaId, checkInDate, checkOutDate) =>
  env.api("/api/bookings", { token: guest.token, body: { villaId, checkInDate, checkOutDate, guests: 2 } });
const quoteNightly = async (villaId, checkInDate, checkOutDate) => {
  const res = await env.api("/api/quotes", { body: { villaId, checkInDate, checkOutDate, guests: 2 } });
  assert.equal(res.status, 200, res.text);
  return res.json.quote.nightly.map((night) => night.price);
};
const dayOf = (calendar, date) => calendar.days.find((day) => day.date === date);
const BOOKING_KEYS = [
  "bookingNumber", "checkInDate", "checkOutDate", "guests", "holdExpiresAt", "id", "nights", "paymentStatus", "status", "totalAmount",
];

test("PLAN P2-4: the host calendar gives each night's price and where it comes from, its minimum stay, and what holds it", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  assert.equal((await setPricing(villaId, { weekendPrice: 150, minNights: 2 })).status, 200);
  const high = await addSeason(villaId, { name: "High", startDate: daysFromNow(30), endDate: daysFromNow(36), adjustRate: 0.2, minNights: 3 });
  assert.equal(high.status, 201, high.text);
  const rule = await addPriceRule(villaId, { startDate: daysFromNow(32), endDate: daysFromNow(32), pricePerNight: 333 });
  assert.equal(rule.status, 201, rule.text);
  await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(38), checkOut: daysFromNow(40), bookingStatus: "cancelled", paymentStatus: "refunded" });
  const stayId = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(40), checkOut: daysFromNow(42), total: 500 });
  const hold = await book(villaId, daysFromNow(43), daysFromNow(45));
  assert.equal(hold.status, 201, hold.text);
  const blocked = await env.api(`/api/properties/${villaId}/blocks`, { token: host.token, body: { startDate: daysFromNow(46), endDate: daysFromNow(48) } });
  assert.equal(blocked.status, 201, blocked.text);
  // A night booked on a channel the villa imports (named), and one whose
  // calendar row is gone (unnamed).
  const airbnb = await env.pool.query(
    "INSERT INTO external_calendars (villa_id, name, url) VALUES ($1, 'Airbnb', 'https://example.test/airbnb.ics') RETURNING id",
    [villaId],
  );
  await env.pool.query(
    "INSERT INTO availability_blocks (villa_id, start_date, end_date, source, external_uid) VALUES ($1, $2, $3, $4, 'there'), ($1, $5, $6, 'ical:999999', 'elsewhere')",
    [villaId, daysFromNow(49), daysFromNow(50), `ical:${airbnb.rows[0].id}`, daysFromNow(48), daysFromNow(49)],
  );

  const res = await hostCalendar(villaId, daysFromNow(29), daysFromNow(50));
  assert.equal(res.status, 200, res.text);
  const calendar = res.json;
  assert.equal(calendar.days.length, 21);
  assert.deepEqual(calendar.stayRules.minNights, 2);

  const usual = (date) => (WEEKEND_NIGHTS.includes(weekdayOf(date)) ? 150 : 100);
  for (let n = 29; n < 50; n += 1) {
    const date = daysFromNow(n);
    const day = dayOf(calendar, date);
    const expected =
      n === 32
        ? { price: 333, priceSource: "rule", ruleId: rule.json.id, seasonId: null, seasonName: null, minNights: 3 }
        : n >= 30 && n <= 36
          ? { price: Math.round(usual(date) * 120) / 100, priceSource: "season", ruleId: null, seasonId: high.json.id, seasonName: "High", minNights: 3 }
          : {
              price: usual(date),
              priceSource: usual(date) === 150 ? "weekend" : "base",
              ruleId: null,
              seasonId: null,
              seasonName: null,
              minNights: 2,
            };
    assert.deepEqual(
      { price: day.price, priceSource: day.priceSource, ruleId: day.ruleId, seasonId: day.seasonId, seasonName: day.seasonName, minNights: day.minNights },
      expected,
      `day ${n}`,
    );
  }
  // The calendar's prices are the quote's (invariant 4).
  assert.deepEqual(
    await quoteNightly(villaId, daysFromNow(31), daysFromNow(34)),
    [31, 32, 33].map((n) => dayOf(calendar, daysFromNow(n)).price),
  );

  const holds = (n) => {
    const day = dayOf(calendar, daysFromNow(n));
    return [day.bookingId, day.blocked, day.channel];
  };
  assert.deepEqual(holds(39), [null, false, null], "a cancelled booking holds nothing");
  assert.deepEqual([holds(40), holds(41), holds(42)], [[stayId, false, null], [stayId, false, null], [null, false, null]]);
  assert.deepEqual([holds(43), holds(44), holds(45)], [[hold.json.booking.id, false, null], [hold.json.booking.id, false, null], [null, false, null]]);
  assert.deepEqual(
    [holds(46), holds(47), holds(48), holds(49)],
    [[null, true, null], [null, true, null], [null, false, "another channel"], [null, false, "Airbnb"]],
  );

  assert.deepEqual(calendar.bookings.map((booking) => booking.id), [stayId, hold.json.booking.id]);
  const [stay, held] = calendar.bookings;
  for (const booking of calendar.bookings) assert.deepEqual(Object.keys(booking).sort(), BOOKING_KEYS, "nothing about the guest");
  assert.deepEqual(
    { ...stay, bookingNumber: typeof stay.bookingNumber },
    {
      id: stayId, bookingNumber: "string", checkInDate: daysFromNow(40), checkOutDate: daysFromNow(42),
      nights: 2, guests: 2, totalAmount: 500, status: "confirmed", paymentStatus: "paid", holdExpiresAt: null,
    },
  );
  assert.deepEqual(
    [held.status, held.totalAmount, held.bookingNumber, typeof held.holdExpiresAt],
    ["pending", Number(hold.json.booking.total_amount), hold.json.booking.booking_number, "string"],
  );
});

test("PLAN P2-4: a booking keeps its amount when its nights' price changes; the calendar shows the new price for new bookings", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  const hold = await book(villaId, daysFromNow(60), daysFromNow(63));
  assert.equal(hold.status, 201, hold.text);
  const bookedFor = Number(hold.json.booking.total_amount);

  const before = (await hostCalendar(villaId, daysFromNow(60), daysFromNow(63))).json;
  assert.deepEqual(before.days.map((day) => day.price), [100, 100, 100]);
  assert.equal(before.bookings[0].totalAmount, bookedFor);

  assert.equal((await addPriceRule(villaId, { startDate: daysFromNow(60), endDate: daysFromNow(61), pricePerNight: 400 })).status, 201);
  assert.equal((await addSeason(villaId, { name: "Peak", startDate: daysFromNow(62), endDate: daysFromNow(62), pricePerNight: 250 })).status, 201);
  assert.equal((await setPricing(villaId, { pricePerNight: 120 })).status, 200);

  const after = (await hostCalendar(villaId, daysFromNow(60), daysFromNow(63))).json;
  assert.deepEqual(after.days.map((day) => [day.price, day.priceSource]), [[400, "rule"], [400, "rule"], [250, "season"]]);
  assert.equal(after.bookings[0].totalAmount, bookedFor, "the booking's amount is as booked (invariant 5)");
  const row = await env.pool.query("SELECT total_amount FROM bookings WHERE id = $1", [hold.json.booking.id]);
  assert.equal(Number(row.rows[0].total_amount), bookedFor);
  assert.deepEqual(await quoteNightly(villaId, daysFromNow(60), daysFromNow(63)), [400, 400, 250], "a new booking pays the new prices");
});

test("PLAN P2-4: only hosts and admins read the host calendar, of a villa that exists, for a valid range", async () => {
  const villaId = await env.seedVilla();
  const from = daysFromNow(1);
  const to = daysFromNow(8);
  const anonymous = await env.api(`/api/properties/${villaId}/host-calendar?${new URLSearchParams({ from, to })}`);
  assert.equal(anonymous.status, 401);
  assert.equal((await hostCalendar(villaId, from, to, guest.token)).status, 403);
  const admin = await env.createUser({ role: "admin" });
  assert.equal((await hostCalendar(villaId, from, to, admin.token)).status, 200);
  assert.equal((await hostCalendar("no-such-villa", from, to)).status, 404);
  for (const [badFrom, badTo] of [[to, from], [from, from], ["2031-02-30", to], [from, daysFromNow(400)], ["today", to]]) {
    const res = await hostCalendar(villaId, badFrom, badTo);
    assert.equal(res.status, 400, `${badFrom} ~ ${badTo}: ${res.text}`);
  }
  // The public calendar still names no bookings (invariant 10).
  const open = await env.api(`/api/properties/${villaId}/calendar?${new URLSearchParams({ from, to })}`);
  assert.deepEqual(Object.keys(open.json.days[0]).sort(), ["available", "date", "minNights", "price"]);
  assert.equal(open.json.bookings, undefined);
});

test("#70: a villa's longest stay cannot drop below the minimum stay of a season still to come", async () => {
  const villaId = await env.seedVilla();
  const yearly = await addSeason(villaId, { name: "Holidays", startDate: "2030-12-20", endDate: "2031-01-05", yearly: true, pricePerNight: 300, minNights: 10 });
  assert.equal(yearly.status, 201, yearly.text);
  const soon = await addSeason(villaId, { name: "Soon", startDate: daysFromNow(30), endDate: daysFromNow(35), adjustRate: 0.1, minNights: 8 });
  assert.equal(soon.status, 201, soon.text);
  // A season that has ended no longer matters.
  await env.pool.query(
    "INSERT INTO price_seasons (villa_id, name, start_date, end_date, price_per_night, min_nights) VALUES ($1, 'Over', $2, $3, 200, 20)",
    [villaId, daysFromNow(-20), daysFromNow(-1)],
  );
  const maxNightsOf = async () => (await env.pool.query("SELECT max_nights FROM properties WHERE villa_id = $1", [villaId])).rows[0].max_nights;

  const refused = await setPricing(villaId, { maxNights: 9, pricePerNight: 150 });
  assert.equal(refused.status, 400, refused.text);
  assert.match(refused.json.error, /^maxNights: .*Holidays \(every year 12-20 ~ 01-05, at least 10 nights\)/);
  assert.doesNotMatch(refused.json.error, /Soon|Over/);
  assert.equal(await maxNightsOf(), 30, "nothing saved");
  const price = await env.pool.query("SELECT price_per_night FROM properties WHERE villa_id = $1", [villaId]);
  assert.equal(Number(price.rows[0].price_per_night), 100, "nor the other fields sent with it");

  assert.equal((await setPricing(villaId, { maxNights: 10 })).status, 200);
  assert.equal(await maxNightsOf(), 10);
  assert.equal((await env.api(`/api/properties/${villaId}/seasons/${yearly.json.id}`, { method: "DELETE", token: host.token })).status, 200);
  const tooShort = await setPricing(villaId, { maxNights: 7 });
  assert.equal(tooShort.status, 400, tooShort.text);
  assert.match(tooShort.json.error, new RegExp(`Soon \\(${daysFromNow(30)} ~ ${daysFromNow(35)}, at least 8 nights\\)`));
  assert.equal((await setPricing(villaId, { maxNights: 8 })).status, 200, "the ended season (20 nights) does not count");
  // Other fields change as before while seasons exist.
  assert.equal((await setPricing(villaId, { pricePerNight: 130 })).status, 200);
});

test("#70: a season and a shorter longest stay saved at the same time never both get through", async () => {
  for (let round = 0; round < 5; round += 1) {
    const villaId = await env.seedVilla();
    const [season, shorter] = await Promise.all([
      addSeason(villaId, { name: "Long", startDate: daysFromNow(30), endDate: daysFromNow(40), adjustRate: 0.1, minNights: 10 }),
      setPricing(villaId, { maxNights: 5 }),
    ]);
    const outcome = [season.status, shorter.status].sort();
    assert.ok(
      JSON.stringify(outcome) === JSON.stringify([200, 400]) || JSON.stringify(outcome) === JSON.stringify([201, 400]),
      `round ${round}: season ${season.status} ${season.text}, longest stay ${shorter.status} ${shorter.text}`,
    );
  }
});
