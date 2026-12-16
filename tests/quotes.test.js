// PLAN P2-1: one source for a villa's prices. Quotes, the public calendar and
// booking totals read properties; the host edits it with
// PUT /api/properties/:villaId (and, during the transition, through the price
// and guest limit in villa_configs). PLAN P2-3: weekend nights and long-stay
// discounts, set in the same form.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { addDays, weekdayOf } from "../lib/dates.js";
import { DEFAULT_CANCELLATION_POLICY } from "../lib/cancellation.js";

let env;
let host;
before(async () => {
  env = await startTestEnv();
  host = await env.createUser({ role: "host" });
});
after(() => env?.stop());

const quote = (body, token) => env.api("/api/quotes", { body, token });
const book = (guest, body) => env.api("/api/bookings", { token: guest.token, body });
const setPricing = (villaId, body, token = host.token) =>
  env.api(`/api/properties/${villaId}`, { method: "PUT", token, body });
const saveConfigs = (configs) =>
  env.api("/api/villa-configs", { method: "PUT", token: host.token, body: { configs } });
const propertyOf = async (villaId) =>
  (await env.pool.query("SELECT * FROM properties WHERE villa_id = $1", [villaId])).rows[0];

test("the quoted total is the total a booking for the same stay is held and charged", async () => {
  const villaId = await env.seedVilla({ price: 180 });
  assert.equal((await setPricing(villaId, { cleaningFee: 42.5, taxRate: 0.105 })).status, 200);
  const rule = await env.api(`/api/properties/${villaId}/pricing`, {
    token: host.token,
    body: { startDate: daysFromNow(41), endDate: daysFromNow(41), pricePerNight: 260.25, label: "Peak" },
  });
  assert.equal(rule.status, 201);
  const stay = { villaId, checkInDate: daysFromNow(40), checkOutDate: daysFromNow(43), guests: 2 };

  const quoted = await quote(stay);
  assert.equal(quoted.status, 200);
  const q = quoted.json.quote;
  assert.deepEqual(q.nightly, [
    { date: daysFromNow(40), price: 180 },
    { date: daysFromNow(41), price: 260.25 },
    { date: daysFromNow(42), price: 180 },
  ]);
  assert.equal(q.nightlyTotal, 620.25);
  assert.equal(q.cleaningFee, 42.5);
  assert.equal(q.taxRate, 0.105);
  assert.equal(q.serviceTax, 65); // 620.25 × 10.5% = 65.13
  assert.equal(q.totalAmount, 727.75);
  assert.equal(q.currency, "USD");

  // The public calendar shows the same nightly prices.
  const calendar = await env.api(`/api/properties/${villaId}/calendar?from=${daysFromNow(40)}&to=${daysFromNow(43)}`);
  assert.deepEqual(calendar.json.days.map((day) => day.price), q.nightly.map((night) => night.price));

  const guest = await env.createUser();
  const booked = await book(guest, stay);
  assert.equal(booked.status, 201);
  assert.equal(Number(booked.json.booking.total_amount), q.totalAmount);
  const breakdown = booked.json.priceBreakdown;
  assert.deepEqual(Object.keys(breakdown).sort(), [
    "cleaningFee", "currency", "discount", "nightly", "nightlyTotal", "nights", "serviceTax", "taxRate", "totalAmount",
  ]);
  assert.deepEqual(breakdown, Object.fromEntries(Object.keys(breakdown).map((key) => [key, q[key]])));
});

test("a quote checks the stay rules a booking checks, with the same answer", async () => {
  const villaId = await env.seedVilla({ capacity: 4 });
  assert.equal((await setPricing(villaId, { minNights: 3 })).status, 200);
  const guest = await env.createUser();
  const cases = [
    [{ checkInDate: daysFromNow(50), checkOutDate: daysFromNow(53), guests: 5 }, /at most 4 guests/],
    [{ checkInDate: daysFromNow(50), checkOutDate: daysFromNow(52), guests: 2 }, /at least 3 nights/],
    [{ checkInDate: daysFromNow(-1), checkOutDate: daysFromNow(3), guests: 2 }, /past/],
  ];
  for (const [stay, message] of cases) {
    const quoted = await quote({ villaId, ...stay });
    const booked = await book(guest, { villaId, ...stay });
    assert.equal(quoted.status, 400);
    assert.match(quoted.json.error, message);
    assert.deepEqual([booked.status, booked.json.error], [quoted.status, quoted.json.error]);
  }
  assert.equal((await quote({ villaId: "no-such-villa", checkInDate: daysFromNow(50), checkOutDate: daysFromNow(53), guests: 2 })).status, 404);
  assert.equal((await quote({ villaId, checkInDate: daysFromNow(50), checkOutDate: daysFromNow(53) })).status, 400, "guests is required");
  assert.equal((await quote({ villaId, checkInDate: "soon", checkOutDate: daysFromNow(53), guests: 2 })).status, 400);
});

test("a quote needs no sign-in, holds nothing and shows the cancellation policy", async () => {
  const villaId = await env.seedVilla();
  const stay = { villaId, checkInDate: daysFromNow(30), checkOutDate: daysFromNow(32), guests: 2 };
  const quoted = await quote(stay);
  assert.equal(quoted.status, 200);
  // The villa's policy, D3 by default (owner, 2026-12-16): all back up to 14
  // days before, all but the first night up to 7 (P3-6). Two nights at one
  // price: the first night is half of what the nights and their tax cost.
  const { quote: q } = quoted.json;
  assert.deepEqual(q.cancellationPolicy, {
    tiers: [
      { cancelBy: daysFromNow(16), refundRate: 1 },
      { cancelBy: daysFromNow(23), refundRate: 1, keepFirstNight: true },
    ],
    afterLastTier: 0,
    firstNightAmount: (q.totalAmount - q.cleaningFee) / 2,
  });
  const soon = await quote({ ...stay, checkInDate: daysFromNow(10), checkOutDate: daysFromNow(12) });
  assert.deepEqual(soon.json.quote.cancellationPolicy.tiers, [{ cancelBy: daysFromNow(3), refundRate: 1, keepFirstNight: true }]);

  const held = await env.pool.query("SELECT count(*)::int AS n FROM bookings WHERE villa_id = $1", [villaId]);
  assert.equal(held.rows[0].n, 0);
  assert.equal((await book(await env.createUser(), stay)).status, 201);
});

test("the host sets a villa's prices, guest limit and stay rules; new quotes and bookings use them", async () => {
  const villaId = await env.seedVilla({ price: 100, capacity: 4 });
  const saved = await setPricing(villaId, {
    pricePerNight: 150,
    cleaningFee: 0,
    taxRate: 0.21,
    capacity: 6,
    minNights: 2,
    maxNights: 10,
    bookingWindowMonths: 12,
    currency: "EUR",
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json.property, {
    villa_id: villaId,
    currency: "USD",
    price_per_night: "150.00",
    cleaning_fee: "0.00",
    tax_rate: "0.2100",
    capacity: 6,
    min_nights: 2,
    max_nights: 10,
    booking_window_months: 12,
    weekend_price: null,
    weekly_discount: "0.0000",
    monthly_discount: "0.0000",
    cancellation_policy: DEFAULT_CANCELLATION_POLICY,
  });

  // The villa list the screens read carries the same values.
  const listed = (await env.api("/api/properties")).json[villaId];
  assert.equal(listed.price_per_night, "150.00");
  assert.equal(listed.capacity, 6);

  const stay = { villaId, checkInDate: daysFromNow(60), checkOutDate: daysFromNow(62), guests: 6 };
  const q = (await quote(stay)).json.quote;
  assert.deepEqual([q.nightlyTotal, q.cleaningFee, q.serviceTax, q.totalAmount], [300, 0, 63, 363]);
  const calendar = (await env.api(`/api/properties/${villaId}/calendar?from=${daysFromNow(60)}&to=${daysFromNow(61)}`)).json;
  assert.deepEqual(
    [calendar.stayRules.minNights, calendar.stayRules.maxNights, calendar.stayRules.maxGuests],
    [2, 10, 6],
  );
  assert.equal(calendar.stayRules.lastCheckOut > daysFromNow(330), true);
  assert.equal(calendar.stayRules.lastCheckOut < daysFromNow(370), true);

  // Only the fields sent change.
  assert.equal((await setPricing(villaId, { capacity: 3 })).status, 200);
  const property = await propertyOf(villaId);
  assert.deepEqual([property.price_per_night, property.capacity, property.max_nights], ["150.00", 3, 10]);
  assert.equal((await quote(stay)).status, 400, "6 guests no longer fit");
});

test("a booking already made keeps its amount when the price changes", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  const guest = await env.createUser();
  const stay = { villaId, checkInDate: daysFromNow(70), checkOutDate: daysFromNow(72), guests: 2 };
  const booked = await book(guest, stay);
  assert.equal(booked.status, 201);
  assert.equal((await setPricing(villaId, { pricePerNight: 400, cleaningFee: 80 })).status, 200);
  const stored = await env.api(`/api/bookings/${booked.json.booking.id}`, { token: guest.token });
  assert.equal(Number(stored.json.booking.total_amount), Number(booked.json.booking.total_amount));
  assert.equal((await quote(stay)).json.quote.totalAmount, 800 + 80 + 96);
});

// The first Thursday on or after `date`.
const thursdayFrom = (date) => addDays(date, (4 - weekdayOf(date) + 7) % 7);

test("the host's weekend price and long-stay discounts price quotes, the calendar and bookings alike", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  const saved = await setPricing(villaId, { weekendPrice: 150, weeklyDiscount: 0.1, monthlyDiscount: 0.2 });
  assert.equal(saved.status, 200);
  assert.deepEqual(
    [saved.json.property.weekend_price, saved.json.property.weekly_discount, saved.json.property.monthly_discount],
    ["150.00", "0.1000", "0.2000"],
  );
  const listed = (await env.api("/api/properties")).json[villaId];
  assert.deepEqual([listed.weekend_price, listed.weekly_discount, listed.monthly_discount], ["150.00", "0.1000", "0.2000"]);

  // Thursday to Thursday: Friday and Saturday nights at the weekend price, and
  // the weekly discount on the nights.
  const thursday = thursdayFrom(daysFromNow(40));
  const week = { villaId, checkInDate: thursday, checkOutDate: addDays(thursday, 7), guests: 2 };
  const q = (await quote(week)).json.quote;
  assert.deepEqual(q.nightly.map((night) => night.price), [100, 150, 150, 100, 100, 100, 100]);
  assert.equal(q.nightlyTotal, 800);
  assert.deepEqual(q.discount, { minNights: 7, rate: 0.1, amount: 80 });
  assert.equal(q.serviceTax, 86, "720 × 12% = 86.4");
  assert.equal(q.totalAmount, 800 - 80 + 50 + 86);

  const calendar = await env.api(`/api/properties/${villaId}/calendar?from=${week.checkInDate}&to=${week.checkOutDate}`);
  assert.deepEqual(calendar.json.days.map((day) => day.price), q.nightly.map((night) => night.price));

  const guest = await env.createUser();
  const booked = await book(guest, week);
  assert.equal(booked.status, 201);
  assert.equal(Number(booked.json.booking.total_amount), q.totalAmount);
  assert.deepEqual(booked.json.priceBreakdown.discount, q.discount);

  // Six nights: no discount.
  const nextThursday = addDays(thursday, 14);
  const six = (await quote({ villaId, checkInDate: nextThursday, checkOutDate: addDays(nextThursday, 6), guests: 2 })).json.quote;
  assert.equal(six.discount, null);
  assert.equal(six.totalAmount, 700 + 50 + 84);

  // A date rule on a Saturday beats the weekend price.
  const saturday = addDays(nextThursday, 2);
  const rule = await env.api(`/api/properties/${villaId}/pricing`, {
    token: host.token,
    body: { startDate: saturday, endDate: saturday, pricePerNight: 300, label: "Festival" },
  });
  assert.equal(rule.status, 201);
  const weekend = { villaId, checkInDate: addDays(saturday, -1), checkOutDate: addDays(saturday, 1), guests: 2 };
  assert.deepEqual((await quote(weekend)).json.quote.nightly.map((night) => night.price), [150, 300]);

  // Clearing the weekend price and changing the discounts change new quotes
  // only: the booking keeps its amount (invariant 5).
  assert.equal((await setPricing(villaId, { weekendPrice: null, weeklyDiscount: 0.15 })).status, 200);
  assert.equal((await propertyOf(villaId)).weekend_price, null);
  assert.deepEqual((await quote(weekend)).json.quote.nightly.map((night) => night.price), [100, 300]);
  const stored = await env.api(`/api/bookings/${booked.json.booking.id}`, { token: guest.token });
  assert.equal(Number(stored.json.booking.total_amount), q.totalAmount);
});

test("no night costs under 1 USD, so the cheapest stay is 1 USD", async () => {
  // Rules saved before P2-2 could price a night at 0.10 (#44). Since 012 the
  // database refuses them as the API does (P2-8). quoteStay still checks that
  // a stay's nights come to at least 1 USD: a season's percentage can take a
  // night below it (tests/seasonsApi.test.js).
  const villaId = await env.seedVilla({ price: 1 });
  assert.equal((await setPricing(villaId, { cleaningFee: 0, taxRate: 0, weeklyDiscount: 0.2 })).status, 200);
  await assert.rejects(
    env.pool.query(
      "INSERT INTO date_pricing (villa_id, start_date, end_date, price_per_night, label) VALUES ($1, $2, $3, 0.1, 'Test')",
      [villaId, daysFromNow(90), daysFromNow(99)],
    ),
    (error) => error.code === "23514",
  );
  const night = { villaId, checkInDate: daysFromNow(90), checkOutDate: daysFromNow(91), guests: 2 };
  assert.equal((await quote(night)).json.quote.totalAmount, 1);
  const guest = await env.createUser();
  assert.equal((await book(guest, night)).status, 201);
  // 7 nights at 1 USD, less 20%.
  assert.equal((await quote({ ...night, checkInDate: daysFromNow(92), checkOutDate: daysFromNow(99) })).json.quote.totalAmount, 5.6);
});

test("only the host edits prices, with valid values, for a villa that exists", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  const guest = await env.createUser();
  assert.equal((await env.api(`/api/properties/${villaId}`, { method: "PUT", body: { pricePerNight: 1 } })).status, 401);
  assert.equal((await setPricing(villaId, { pricePerNight: 1 }, guest.token)).status, 403);
  for (const body of [
    {},
    { pricePerNight: 0 },
    { pricePerNight: -10 },
    { pricePerNight: 99.999 },
    { cleaningFee: "50" },
    { taxRate: 1 },
    { taxRate: 12 },
    { capacity: 0 },
    { minNights: 4, maxNights: 3 },
    { maxNights: 400 },
    { bookingWindowMonths: 0 },
    { weekendPrice: 0 },
    { weekendPrice: 99.999 },
    { weeklyDiscount: 1 },
    { weeklyDiscount: 0.21 },
    { weeklyDiscount: -0.1 },
    { monthlyDiscount: 0.25 },
    { monthlyDiscount: 20 },
    { weeklyDiscount: "0.1" },
  ]) {
    const res = await setPricing(villaId, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.ok(res.json.error);
  }
  // Within limits but above the stored maximum (30): the database says no.
  const tooLong = await setPricing(villaId, { minNights: 31 });
  assert.equal(tooLong.status, 400);
  assert.match(tooLong.json.error, /minNights/);
  assert.equal((await setPricing("no-such-villa", { pricePerNight: 120 })).status, 404);
  assert.equal((await setPricing("bad%20id", { pricePerNight: 120 })).status, 400);
  assert.equal((await propertyOf(villaId)).price_per_night, "100.00", "nothing was changed");
});

test("a price or guest limit edited in the villa config reaches properties; the copy coming back does not", async () => {
  const villaId = await env.seedVilla({ price: 100, capacity: 4 });

  // An older host screen edits the price and limit in the config: properties follows.
  assert.equal((await saveConfigs({ [villaId]: { name: "Villa", price: 150, capacity: 5 } })).status, 200);
  assert.deepEqual(
    [(await propertyOf(villaId)).price_per_night, (await propertyOf(villaId)).capacity],
    ["150.00", 5],
  );

  // The pricing form changes properties; a screen opened before sends the old copy back.
  assert.equal((await setPricing(villaId, { pricePerNight: 175, capacity: 6 })).status, 200);
  assert.equal((await saveConfigs({ [villaId]: { name: "Renamed", price: 150, capacity: 5 } })).status, 200);
  let property = await propertyOf(villaId);
  assert.deepEqual([property.price_per_night, property.capacity], ["175.00", 6], "not undone");

  // The current screens leave price and capacity out: the stored copies stay.
  assert.equal((await saveConfigs({ [villaId]: { name: "Renamed again" } })).status, 200);
  const configs = (await env.api("/api/villa-configs")).json;
  assert.deepEqual(configs[villaId], { name: "Renamed again", price: 150, capacity: 5 });
  property = await propertyOf(villaId);
  assert.deepEqual([property.price_per_night, property.capacity], ["175.00", 6]);

  // An edited value that is not a valid price or limit is refused, and nothing is saved.
  for (const config of [{ price: 0 }, { price: "abc" }, { price: -5 }, { capacity: 0 }, { capacity: 2.5 }]) {
    const res = await saveConfigs({ [villaId]: { name: "Broken", ...config } });
    assert.equal(res.status, 400, JSON.stringify(config));
    assert.match(res.json.error, new RegExp(`^${villaId}\\.(price|capacity): `));
  }
  assert.equal((await env.api("/api/villa-configs")).json[villaId].name, "Renamed again");
  assert.equal((await saveConfigs({ [villaId]: "not a config" })).status, 400);
  assert.equal((await saveConfigs({ [villaId]: null })).status, 400);
});

test("the copy the server makes on boot still runs with old configs holding impossible values", async () => {
  // villa_configs rows saved by old host screens (parseInt(...) || 0). The
  // copy into properties on every boot must not stop the server over them
  // (P2-1 review), and leaves villas already in properties alone.
  const { migrateVillaConfigsToNewTables } = await import("../db.js");
  const existing = await env.seedVilla({ price: 100, capacity: 4 });
  await env.pool.query("UPDATE villa_configs SET config = $2 WHERE villa_id = $1", [
    existing,
    { name: "Old", price: -1, capacity: "0" },
  ]);
  const fresh = await env.seedVilla();
  await env.pool.query("DELETE FROM properties WHERE villa_id = $1", [fresh]);
  await env.pool.query("UPDATE villa_configs SET config = $2 WHERE villa_id = $1", [fresh, { name: "New", price: -5, capacity: 0 }]);

  await migrateVillaConfigsToNewTables();
  const property = await propertyOf(existing);
  assert.deepEqual([property.price_per_night, property.capacity], ["100.00", 4], "an existing villa is not touched");
  assert.ok(await propertyOf(fresh), "a villa new to properties is copied");

  // Its price (-5) is not one it can be sold at: no quote and no hold, not
  // even for the fees, until the host sets a price in the pricing form.
  const stay = { villaId: fresh, checkInDate: daysFromNow(90), checkOutDate: daysFromNow(92), guests: 1 };
  const guest = await env.createUser();
  for (const res of [await quote(stay), await book(guest, stay)]) {
    assert.equal(res.status, 409);
    assert.equal(res.json.error, "This villa is not open for booking yet");
  }
  assert.equal((await setPricing(fresh, { pricePerNight: 120, capacity: 2 })).status, 200);
  assert.equal((await quote(stay)).json.quote.totalAmount, 240 + 50 + 29);
});
