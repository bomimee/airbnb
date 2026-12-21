// PLAN P2-5: a villa's seasons over the API, and what quotes, bookings, the
// public calendar and the availability check make of them.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { addDays, weekdayOf } from "../lib/dates.js";

let env;
let host;
let guest;
before(async () => {
  env = await startTestEnv();
  host = await env.createUser({ role: "host" });
  guest = await env.createUser();
});
after(() => env?.stop());

const seasonsPath = (villaId) => `/api/properties/${villaId}/seasons`;
const addSeason = (villaId, body, token = host.token) => env.api(seasonsPath(villaId), { token, body });
const editSeason = (villaId, id, body, token = host.token) =>
  env.api(`${seasonsPath(villaId)}/${id}`, { method: "PUT", token, body });
const removeSeason = (villaId, id, token = host.token) =>
  env.api(`${seasonsPath(villaId)}/${id}`, { method: "DELETE", token });
const seasonsOf = async (villaId) => (await env.api(seasonsPath(villaId))).json;
const quote = (villaId, checkInDate, checkOutDate) =>
  env.api("/api/quotes", { body: { villaId, checkInDate, checkOutDate, guests: 2 } });
const nightly = async (villaId, checkInDate, checkOutDate) => {
  const res = await quote(villaId, checkInDate, checkOutDate);
  assert.equal(res.status, 200, res.text);
  return res.json.quote.nightly.map((night) => night.price);
};
const setPricing = (villaId, body) => env.api(`/api/properties/${villaId}`, { method: "PUT", token: host.token, body });
// The first date on or after `date` that falls on `weekday` (5 is Friday).
const nextWeekday = (date, weekday) => {
  let day = date;
  while (weekdayOf(day) !== weekday) day = addDays(day, 1);
  return day;
};
const monthDayOf = (date) => date.slice(5);
// `date`, or the first date after it outside February and March, so the yearly
// seasons built from it stay clear of February 29 (which they may not use).
const awayFromFebruary = (date) => {
  let day = date;
  while (["02", "03"].includes(day.slice(5, 7))) day = addDays(day, 1);
  return day;
};

test("the host adds, lists, edits and removes a villa's seasons; anyone may read them", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  const added = await addSeason(villaId, { name: " High ", startDate: daysFromNow(30), endDate: daysFromNow(40), adjustRate: 0.25, minNights: 3 });
  assert.equal(added.status, 201, added.text);
  assert.deepEqual(
    [added.json.villa_id, added.json.name, added.json.start_date, added.json.end_date, added.json.yearly, added.json.price_per_night, added.json.adjust_rate, added.json.min_nights],
    [villaId, "High", daysFromNow(30), daysFromNow(40), false, null, "0.2500", 3],
  );
  const yearly = await addSeason(villaId, { name: "Holidays", startDate: "2026-12-20", endDate: "2027-01-05", yearly: true, pricePerNight: 400 });
  assert.equal(yearly.status, 201, yearly.text);

  const listed = await seasonsOf(villaId);
  assert.deepEqual(listed.map((s) => s.name).sort(), ["High", "Holidays"]);

  const edited = await editSeason(villaId, added.json.id, { name: "Peak", startDate: daysFromNow(31), endDate: daysFromNow(41), pricePerNight: 300 });
  assert.equal(edited.status, 200, edited.text);
  assert.deepEqual(
    [edited.json.name, edited.json.start_date, edited.json.price_per_night, edited.json.adjust_rate, edited.json.min_nights],
    ["Peak", daysFromNow(31), "300.00", null, null],
  );
  assert.equal((await removeSeason(villaId, added.json.id)).status, 200);
  assert.deepEqual((await seasonsOf(villaId)).map((s) => s.name), ["Holidays"]);
});

test("only a host or admin changes seasons, of a villa that exists, with valid fields", async () => {
  const villaId = await env.seedVilla();
  const body = { name: "High", startDate: daysFromNow(30), endDate: daysFromNow(40), pricePerNight: 200 };
  assert.equal((await env.api(seasonsPath(villaId), { body })).status, 401);
  assert.equal((await addSeason(villaId, body, guest.token)).status, 403);
  const admin = await env.createUser({ role: "admin" });
  const id = (await addSeason(villaId, body, admin.token)).json.id;
  assert.ok(id);
  assert.equal((await editSeason(villaId, id, body, guest.token)).status, 403);
  assert.equal((await removeSeason(villaId, id, guest.token)).status, 403);

  assert.equal((await addSeason("no-such-villa", body)).status, 404);
  assert.equal((await editSeason(villaId, "999999", body)).status, 404);
  assert.equal((await removeSeason(villaId, "999999")).status, 404);
  const other = await env.seedVilla();
  assert.equal((await editSeason(other, id, body)).status, 404, "another villa's season");
  assert.equal((await removeSeason(other, id)).status, 404);
  assert.equal((await env.api(seasonsPath("no-such-villa"))).status, 404);

  for (const [fields, error] of [
    [{ name: "" }, /^name: /],
    [{ adjustRate: 0.1 }, /either pricePerNight or adjustRate/],
    [{ pricePerNight: 0.5 }, /^pricePerNight: /],
    [{ startDate: daysFromNow(-1) }, /past/],
    [{ yearly: true, startDate: "2028-02-29", endDate: "2028-03-05" }, /February 29/],
  ]) {
    const res = await addSeason(villaId, { ...body, ...fields });
    assert.equal(res.status, 400, JSON.stringify(fields));
    assert.match(res.json.error, error);
  }
  // A minimum stay longer than the villa's longest (30 nights by default).
  const tooLong = await addSeason(villaId, { ...body, minNights: 31 });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.json.error, "minNights: must not be more than the villa's longest stay (30 nights)");
  assert.equal((await editSeason(villaId, id, { ...body, minNights: 31 })).status, 400);
  assert.equal((await addSeason(villaId, { ...body, startDate: daysFromNow(41), endDate: daysFromNow(45), minNights: 30 })).status, 201);
  assert.equal((await editSeason("no-such-villa", id, body)).status, 404);
  assert.equal((await editSeason(villaId, "abc", body)).status, 400);
  assert.equal((await removeSeason(villaId, "0")).status, 400);
  assert.equal((await seasonsOf(villaId)).length, 2, "nothing else saved");
});

test("seasons of one kind never share a night; one for a year may sit inside a yearly one", async () => {
  const villaId = await env.seedVilla();
  const first = await addSeason(villaId, { name: "A", startDate: daysFromNow(50), endDate: daysFromNow(60), pricePerNight: 200 });
  assert.equal(first.status, 201);
  const clash = await addSeason(villaId, { name: "B", startDate: daysFromNow(60), endDate: daysFromNow(70), pricePerNight: 250 });
  assert.equal(clash.status, 409);
  assert.equal(
    clash.json.error,
    `These dates already have a season: A (${daysFromNow(50)} ~ ${daysFromNow(60)}). Edit or remove that season first.`,
  );
  assert.deepEqual(clash.json.conflicts.map((s) => String(s.id)), [String(first.json.id)]);
  assert.equal((await addSeason(villaId, { name: "B", startDate: daysFromNow(61), endDate: daysFromNow(70), pricePerNight: 250 })).status, 201);

  const start = awayFromFebruary(daysFromNow(100));
  const yearly = await addSeason(villaId, { name: "Y", startDate: start, endDate: addDays(start, 20), yearly: true, adjustRate: 0.1 });
  assert.equal(yearly.status, 201, yearly.text);
  // The same days of another year are the same yearly nights.
  const sameDays = `2040-${monthDayOf(addDays(start, 20))}`;
  const yearlyClash = await addSeason(villaId, { name: "Z", startDate: sameDays, endDate: sameDays, yearly: true, adjustRate: 0.2 });
  assert.equal(yearlyClash.status, 409, yearlyClash.text);
  assert.match(yearlyClash.json.error, /^These dates already have a season: Y \(every year /);
  const inside = await addSeason(villaId, { name: "One week", startDate: addDays(start, 5), endDate: addDays(start, 8), pricePerNight: 500 });
  assert.equal(inside.status, 201, inside.text);

  // An edit is checked against the others, not against its own old dates.
  assert.equal((await editSeason(villaId, first.json.id, { name: "A", startDate: daysFromNow(55), endDate: daysFromNow(60), pricePerNight: 210 })).status, 200);
  const edited = await editSeason(villaId, first.json.id, { name: "A", startDate: daysFromNow(55), endDate: daysFromNow(61), pricePerNight: 210 });
  assert.equal(edited.status, 409);
  assert.deepEqual((await seasonsOf(villaId)).find((s) => s.name === "A").end_date, daysFromNow(60), "unchanged");
});

test("quotes, bookings and the calendar price nights by date rule, then season, then weekend price, then base price", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  assert.equal((await setPricing(villaId, { weekendPrice: 150, cleaningFee: 0, taxRate: 0 })).status, 200);
  const friday = nextWeekday(daysFromNow(60), 5);
  const thursday = addDays(friday, -1);
  const monday = addDays(friday, 3);
  // A +20% season Thursday to Monday, with a date rule on the Sunday.
  assert.equal((await addSeason(villaId, { name: "Up", startDate: thursday, endDate: monday, adjustRate: 0.2 })).status, 201);
  const rule = await env.api(`/api/properties/${villaId}/pricing`, {
    token: host.token,
    body: { startDate: addDays(friday, 2), endDate: addDays(friday, 2), pricePerNight: 90 },
  });
  assert.equal(rule.status, 201);

  // Wed (before), Thu, Fri, Sat (weekend price + 20%), Sun (date rule), Mon, Tue (after).
  const from = addDays(thursday, -1);
  const to = addDays(monday, 2);
  const prices = await nightly(villaId, from, to);
  assert.deepEqual(prices, [100, 120, 180, 180, 90, 120, 100]);
  const calendar = await env.api(`/api/properties/${villaId}/calendar?from=${from}&to=${to}`);
  assert.equal(calendar.status, 200);
  assert.deepEqual(calendar.json.days.map((day) => day.price), prices, "the calendar shows what is quoted");

  const booked = await env.api("/api/bookings", { token: guest.token, body: { villaId, checkInDate: from, checkOutDate: to, guests: 2 } });
  assert.equal(booked.status, 201, booked.text);
  assert.equal(Number(booked.json.booking.total_amount), 890);

  // Changing or removing the season later leaves the booking's amount (invariant 5).
  const id = (await seasonsOf(villaId))[0].id;
  assert.equal((await editSeason(villaId, id, { name: "Up", startDate: thursday, endDate: monday, adjustRate: 1 })).status, 200);
  assert.equal((await removeSeason(villaId, id)).status, 200);
  const stored = await env.api(`/api/bookings/${booked.json.booking.id}`, { token: guest.token });
  assert.equal(Number(stored.json.booking.total_amount), 890);
});

// PLAN P2-9: a fixed season's own weekend price, in every place a night is priced.
test("a fixed season's weekend price prices its Friday and Saturday nights in quotes, both calendars and holds; an edit may clear it", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  assert.equal((await setPricing(villaId, { cleaningFee: 0, taxRate: 0 })).status, 200, "the villa has no weekend price");
  const friday = nextWeekday(daysFromNow(70), 5);
  const thursday = addDays(friday, -1);
  const sunday = addDays(friday, 2);
  const monday = addDays(friday, 3);
  const added = await addSeason(villaId, { name: "Peak", startDate: thursday, endDate: sunday, pricePerNight: 150, weekendPricePerNight: 210 });
  assert.equal(added.status, 201, added.text);
  assert.equal(added.json.weekend_price, "210.00");
  assert.equal((await seasonsOf(villaId))[0].weekend_price, "210.00");

  // Wed (before), Thu, Fri, Sat (season weekend price), Sun, Mon (after).
  const from = addDays(thursday, -1);
  const to = addDays(monday, 1);
  const prices = await nightly(villaId, from, to);
  assert.deepEqual(prices, [100, 150, 210, 210, 150, 100]);
  const calendar = await env.api(`/api/properties/${villaId}/calendar?from=${from}&to=${to}`);
  assert.deepEqual(calendar.json.days.map((day) => day.price), prices, "the public calendar shows what is quoted");
  const hostCalendar = await env.api(`/api/properties/${villaId}/host-calendar?from=${from}&to=${to}`, { token: host.token });
  assert.equal(hostCalendar.status, 200, hostCalendar.text);
  assert.deepEqual(hostCalendar.json.days.map((day) => day.price), prices, "the host calendar too");
  assert.deepEqual(hostCalendar.json.days.map((day) => day.priceSource), ["base", "season", "season", "season", "season", "base"]);

  const booked = await env.api("/api/bookings", { token: guest.token, body: { villaId, checkInDate: thursday, checkOutDate: monday, guests: 2 } });
  assert.equal(booked.status, 201, booked.text);
  assert.equal(Number(booked.json.booking.total_amount), 720);

  // Only a fixed season has one.
  const id = added.json.id;
  const withRate = await editSeason(villaId, id, { name: "Peak", startDate: thursday, endDate: sunday, adjustRate: 0.5, weekendPricePerNight: 210 });
  assert.equal(withRate.status, 400);
  assert.match(withRate.json.error, /weekendPricePerNight/);
  const under = await addSeason(villaId, { name: "Low", startDate: addDays(monday, 10), endDate: addDays(monday, 12), pricePerNight: 80, weekendPricePerNight: 0.5 });
  assert.equal(under.status, 400);
  assert.equal((await seasonsOf(villaId))[0].weekend_price, "210.00", "nothing changed");

  // An edit that leaves it out keeps it: a screen from before P2-9 does not send it.
  const renamed = await editSeason(villaId, id, { name: "Peak days", startDate: thursday, endDate: sunday, pricePerNight: 150, minNights: 2 });
  assert.equal(renamed.status, 200, renamed.text);
  assert.equal(renamed.json.weekend_price, "210.00");
  assert.deepEqual(await nightly(villaId, from, to), [100, 150, 210, 210, 150, 100]);

  // Cleared (null), the season's price prices every night again; the hold keeps its amount (invariant 5).
  const cleared = await editSeason(villaId, id, { name: "Peak", startDate: thursday, endDate: sunday, pricePerNight: 150, weekendPricePerNight: null });
  assert.equal(cleared.status, 200, cleared.text);
  assert.equal(cleared.json.weekend_price, null);
  assert.deepEqual(await nightly(villaId, from, to), [100, 150, 150, 150, 150, 100]);

  // Turned into a percentage, the season loses its weekend price with its fixed price.
  const again = await editSeason(villaId, id, { name: "Peak", startDate: thursday, endDate: sunday, pricePerNight: 150, weekendPricePerNight: 199 });
  assert.equal(again.json.weekend_price, "199.00");
  const toRate = await editSeason(villaId, id, { name: "Peak", startDate: thursday, endDate: sunday, adjustRate: 0.5 });
  assert.equal(toRate.status, 200, toRate.text);
  assert.deepEqual([toRate.json.price_per_night, toRate.json.weekend_price, toRate.json.adjust_rate], [null, null, "0.5000"]);
  assert.deepEqual(await nightly(villaId, from, to), [100, 150, 150, 150, 150, 100]);
  const stored = await env.api(`/api/bookings/${booked.json.booking.id}`, { token: guest.token });
  assert.equal(Number(stored.json.booking.total_amount), 720);
});

test("a season's weekend price wins over the villa's on its Fridays and Saturdays, in yearly seasons too", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  assert.equal((await setPricing(villaId, { weekendPrice: 130, cleaningFee: 0, taxRate: 0 })).status, 200);
  const friday = nextWeekday(awayFromFebruary(daysFromNow(80)), 5);
  const thursday = addDays(friday, -1);
  const sunday = addDays(friday, 2);
  // Every year, Friday's and Saturday's month-days: in years to come they may
  // fall on other weekdays, so only this year's nights are checked.
  const yearly = await addSeason(villaId, {
    name: "Every year",
    yearly: true,
    startDate: friday,
    endDate: sunday,
    pricePerNight: 160,
    weekendPricePerNight: 240,
  });
  assert.equal(yearly.status, 201, yearly.text);
  assert.equal(yearly.json.weekend_price, "240.00");
  // Thu (villa base), Fri and Sat (season weekend), Sun (season weekday), Mon (villa base).
  const prices = await nightly(villaId, thursday, addDays(sunday, 2));
  assert.deepEqual(prices, [100, 240, 240, 160, 100]);
  // And a weekend outside it keeps the villa's weekend price.
  assert.deepEqual(await nightly(villaId, addDays(friday, 7), addDays(friday, 9)), [130, 130]);
});

test("a yearly season prices its days every year; one for that year wins inside it", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  const start = awayFromFebruary(daysFromNow(80));
  const end = addDays(start, 9);
  // Saved with last year's dates: only the month and day count.
  const lastYearStart = `${Number(start.slice(0, 4)) - 1}-${monthDayOf(start)}`;
  assert.equal(
    (await addSeason(villaId, { name: "Y", startDate: lastYearStart, endDate: addDays(lastYearStart, 9), yearly: true, pricePerNight: 200 })).status,
    201,
  );
  assert.equal((await addSeason(villaId, { name: "Once", startDate: addDays(start, 2), endDate: addDays(start, 3), adjustRate: -0.5 })).status, 201);
  assert.deepEqual(await nightly(villaId, addDays(start, -1), addDays(end, 2)), [100, 200, 200, 50, 50, 200, 200, 200, 200, 200, 200, 100]);
});

test("a season's minimum stay counts for stays checking in during it, in quotes, bookings, availability and the calendar", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  const start = daysFromNow(120);
  assert.equal((await addSeason(villaId, { name: "Long", startDate: start, endDate: addDays(start, 9), adjustRate: 0, minNights: 4 })).status, 201);

  const short = await quote(villaId, start, addDays(start, 3));
  assert.equal(short.status, 400);
  assert.equal(short.json.error, `Stays checking in on ${start} are at least 4 nights`);
  const booked = await env.api("/api/bookings", { token: guest.token, body: { villaId, checkInDate: start, checkOutDate: addDays(start, 3), guests: 2 } });
  assert.equal(booked.status, 400);
  const availability = await env.api(`/api/properties/${villaId}/availability?checkInDate=${start}&checkOutDate=${addDays(start, 3)}`);
  assert.deepEqual(availability.json, { available: false, reason: `Stays checking in on ${start} are at least 4 nights` });

  assert.equal((await quote(villaId, start, addDays(start, 4))).status, 200);
  assert.equal((await quote(villaId, addDays(start, -1), addDays(start, 1))).status, 200, "checking in the day before: the villa's minimum");

  const calendar = await env.api(`/api/properties/${villaId}/calendar?from=${addDays(start, -1)}&to=${addDays(start, 1)}`);
  assert.deepEqual(calendar.json.days.map((day) => day.minNights), [calendar.json.stayRules.minNights, 4]);
});

test("a season taking a night under 1 USD leaves the villa closed for such a stay", async () => {
  const villaId = await env.seedVilla({ price: 1 });
  assert.equal((await setPricing(villaId, { cleaningFee: 0, taxRate: 0 })).status, 200);
  const start = daysFromNow(90);
  assert.equal((await addSeason(villaId, { name: "Half", startDate: start, endDate: start, adjustRate: -0.5 })).status, 201);
  const res = await quote(villaId, start, addDays(start, 1));
  assert.equal(res.status, 409);
  assert.equal(res.json.error, "This villa is not open for booking yet");
  assert.equal((await quote(villaId, start, addDays(start, 2))).json.quote.totalAmount, 1.5, "0.50 and 1.00 come to more than 1 USD");
});

test("a season written without the lock still keeps its nights: the constraint's 23P01 is the same 409", async () => {
  // Another connection adds a season without the server's lock and keeps its
  // transaction open. The request's check does not see it, so its INSERT
  // waits on the constraint (013); commit only once it waits there.
  const villaId = await env.seedVilla();
  const client = await env.pool.connect();
  let request;
  let id;
  try {
    await client.query("BEGIN");
    id = String(
      (await client.query(
        "INSERT INTO price_seasons (villa_id, name, start_date, end_date, price_per_night) VALUES ($1, 'Meanwhile', $2, $3, 300) RETURNING id",
        [villaId, daysFromNow(150), daysFromNow(155)],
      )).rows[0].id,
    );
    request = addSeason(villaId, { name: "Mine", startDate: daysFromNow(155), endDate: daysFromNow(160), pricePerNight: 200 });
    let waiting = false;
    for (let i = 0; i < 200 && !waiting; i += 1) {
      const found = await env.pool.query(
        `SELECT 1 FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query LIKE '%price_seasons%' AND pid <> pg_backend_pid()`,
      );
      waiting = found.rows.length > 0;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(waiting, "the request's INSERT should be waiting on the uncommitted season");
    await client.query("COMMIT");
  } finally {
    await client.query("ROLLBACK").catch(() => {}); // no-op after COMMIT
    client.release();
  }
  const res = await request;
  assert.equal(res.status, 409, res.text);
  assert.deepEqual(res.json.conflicts.map((s) => String(s.id)), [id]);
  assert.deepEqual((await seasonsOf(villaId)).map((s) => s.name), ["Meanwhile"]);
});
