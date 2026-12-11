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
after(() => env?.stop());

const addRule = (villaId, startDate, endDate, pricePerNight, label = "Peak") =>
  env.api(`/api/properties/${villaId}/pricing`, {
    token: host.token,
    body: { startDate, endDate, pricePerNight, label },
  });

test("host can add a seasonal price rule and guests can read it", async () => {
  const villaId = await env.seedVilla();
  const created = await addRule(villaId, "2031-12-20", "2032-01-05", 350, "Christmas / NYE");
  assert.equal(created.status, 201);
  const list = await env.api(`/api/properties/${villaId}/pricing`);
  assert.equal(list.json.length, 1);
  assert.equal(list.json[0].start_date, "2031-12-20");
  assert.equal(Number(list.json[0].price_per_night), 350);
});

test("overlapping seasonal rules are rejected", async () => {
  const villaId = await env.seedVilla();
  assert.equal((await addRule(villaId, "2031-08-01", "2031-08-31", 300)).status, 201);
  assert.equal((await addRule(villaId, "2031-08-15", "2031-09-10", 280)).status, 409);
});

test("seasonal price applies to exactly the nights inside the rule", async () => {
  // Rule covers the 2nd night only: 100 + 300 = 400 accommodation. Nights used
  // to be keyed by the UTC date of local midnight, a day early east of UTC.
  const villaId = await env.seedVilla({ price: 100 });
  const checkIn = daysFromNow(200);
  const secondNight = daysFromNow(201);
  const checkOut = daysFromNow(202);
  await addRule(villaId, secondNight, daysFromNow(205), 300);
  const res = await env.api("/api/bookings", {
    token: guest.token,
    body: { villaId, checkInDate: checkIn, checkOutDate: checkOut, guests: 2 },
  });
  assert.equal(res.status, 201);
  assert.equal(res.json.priceBreakdown.nightlyTotal, 400);
});

test("a rule prices both of its end dates and no night after them", async () => {
  // The rule covers d211..d212, both ends inclusive.
  const villaId = await env.seedVilla({ price: 100 });
  await addRule(villaId, daysFromNow(211), daysFromNow(212), 300);

  // Nights d210, d211, d212 (checkout d213).
  const inside = await env.api("/api/bookings", {
    token: guest.token,
    body: { villaId, checkInDate: daysFromNow(210), checkOutDate: daysFromNow(213), guests: 2 },
  });
  assert.equal(inside.status, 201);
  assert.equal(inside.json.priceBreakdown.nights, 3);
  assert.equal(inside.json.priceBreakdown.nightlyTotal, 100 + 300 + 300);

  // Nights d213, d214: the rule ended on d212.
  const after = await env.api("/api/bookings", {
    token: guest.token,
    body: { villaId, checkInDate: daysFromNow(213), checkOutDate: daysFromNow(215), guests: 2 },
  });
  assert.equal(after.status, 201);
  assert.equal(after.json.priceBreakdown.nightlyTotal, 100 + 100);
});

// ───────────── Known gaps. Remove `todo` when the PLAN task is done. ─────────────

test("a rule ending the day after another one ends is not an overlap, same-day is", { todo: "PLAN P2-2" }, async () => {
  // Rules are inclusive on both ends: 08-01..08-10 and 08-10..08-20 share the 10th.
  const villaId = await env.seedVilla();
  assert.equal((await addRule(villaId, "2032-08-01", "2032-08-10", 300)).status, 201);
  assert.equal((await addRule(villaId, "2032-08-10", "2032-08-20", 280)).status, 409);
  assert.equal((await addRule(villaId, "2032-08-11", "2032-08-20", 280)).status, 201);
});

test("base price edited by the host is the price guests are charged", { todo: "PLAN P2-1" }, async () => {
  // Today the UI reads villa_configs.price while the server charges
  // properties.price_per_night, which is copied once and never updated.
  const villaId = await env.seedVilla({ price: 100 });
  const save = await env.api("/api/villa-configs", {
    method: "PUT",
    token: host.token,
    body: { configs: { [villaId]: { name: "Villa", price: 150, capacity: 4 } } },
  });
  assert.equal(save.status, 200);
  const res = await env.api("/api/bookings", {
    token: guest.token,
    body: { villaId, checkInDate: daysFromNow(300), checkOutDate: daysFromNow(302), guests: 2 },
  });
  assert.equal(res.json.priceBreakdown.nightlyTotal, 300);
});

test("invalid price rules are rejected", { todo: "PLAN P2-2" }, async () => {
  const villaId = await env.seedVilla();
  assert.equal((await addRule(villaId, "2033-01-10", "2033-01-05", 300)).status, 400); // end < start
  assert.equal((await addRule(villaId, "2033-02-01", "2033-02-05", -50)).status, 400); // negative
});
