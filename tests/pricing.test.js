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

// PLAN P2-2: rules include both end dates, so a rule sharing a day with another
// overlaps it.

test("a rule ending the day after another one ends is not an overlap, same-day is", async () => {
  // Rules are inclusive on both ends: 08-01..08-10 and 08-10..08-20 share the 10th.
  const villaId = await env.seedVilla();
  assert.equal((await addRule(villaId, "2032-08-01", "2032-08-10", 300)).status, 201);
  assert.equal((await addRule(villaId, "2032-08-10", "2032-08-20", 280)).status, 409);
  assert.equal((await addRule(villaId, "2032-08-11", "2032-08-20", 280)).status, 201);
});

test("base price edited by the host is the price guests are charged", async () => {
  // The server charges properties.price_per_night. Before P2-1 a price edited
  // in villa_configs was copied there once and never again (#11).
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

test("room counts and pool type saved in the content reach the properties row; values that do not fit leave it (#63)", async () => {
  const villaId = await env.seedVilla();
  const save = (config) => env.api("/api/villa-configs", { method: "PUT", token: host.token, body: { configs: { [villaId]: config } } });
  const rooms = async () =>
    (await env.pool.query("SELECT bedrooms, baths::text AS baths, pool_type FROM properties WHERE villa_id = $1", [villaId])).rows[0];
  assert.equal((await save({ name: "Villa", bedrooms: "4", baths: 3.5, poolType: "Private infinity pool" })).status, 200);
  assert.deepEqual(await rooms(), { bedrooms: 4, baths: "3.5", pool_type: "Private infinity pool" });
  assert.equal((await save({ name: "Villa", bedrooms: "4 + den", baths: "2", poolType: "Private infinity pool" })).status, 200);
  assert.deepEqual(await rooms(), { bedrooms: 4, baths: "2.0", pool_type: "Private infinity pool" }, "the bedrooms copy keeps 4");
  const config = (await env.pool.query("SELECT config FROM villa_configs WHERE villa_id = $1", [villaId])).rows[0].config;
  assert.equal(config.bedrooms, "4 + den", "the content keeps what the host wrote");
});

test("invalid price rules are rejected", async () => {
  const villaId = await env.seedVilla();
  assert.equal((await addRule(villaId, "2033-01-10", "2033-01-05", 300)).status, 400); // end < start
  assert.equal((await addRule(villaId, "2033-02-01", "2033-02-05", -50)).status, 400); // negative
});

// ───────────── PLAN P2-2: checks, edits, and a price for chosen dates ─────────────

const rulesOf = async (villaId) => (await env.api(`/api/properties/${villaId}/pricing`)).json;
const editRule = (villaId, id, body, token = host.token) =>
  env.api(`/api/properties/${villaId}/pricing/${id}`, { method: "PUT", token, body });
const removeRule = (villaId, id, token = host.token) =>
  env.api(`/api/properties/${villaId}/pricing/${id}`, { method: "DELETE", token });
const priceDates = (villaId, dates, pricePerNight, label, token = host.token) =>
  env.api(`/api/properties/${villaId}/pricing`, { token, body: { dates, pricePerNight, label } });
const nightlyPrices = async (villaId, checkInDate, checkOutDate) => {
  const res = await env.api("/api/quotes", { body: { villaId, checkInDate, checkOutDate, guests: 2 } });
  assert.equal(res.status, 200, res.text);
  return Object.fromEntries(res.json.quote.nightly.map((night) => [night.date, night.price]));
};

test("a rule's dates must be real calendar dates from today on, and its price whole cents of at least $1", async () => {
  const villaId = await env.seedVilla();
  const start = daysFromNow(30);
  const end = daysFromNow(32);
  const cases = [
    [{ startDate: "today", endDate: end, pricePerNight: 300 }, /^startDate\/endDate: /],
    [{ startDate: "2031-07-08 BC", endDate: "2031-07-10", pricePerNight: 300 }, /^startDate\/endDate: /],
    [{ startDate: "2031-02-29", endDate: "2031-03-02", pricePerNight: 300 }, /^startDate\/endDate: /],
    [{ startDate: end, endDate: start, pricePerNight: 300 }, /^startDate\/endDate: /],
    [{ startDate: daysFromNow(-1), endDate: end, pricePerNight: 300 }, /^startDate\/endDate: .*past/],
    [{ startDate: daysFromNow(1), endDate: daysFromNow(1 + 731), pricePerNight: 300 }, /^startDate\/endDate: .*731/],
    [{ startDate: start, endDate: end, pricePerNight: 0 }, /^pricePerNight: /],
    [{ startDate: start, endDate: end, pricePerNight: 0.5 }, /^pricePerNight: /],
    [{ startDate: start, endDate: end, pricePerNight: 250.125 }, /^pricePerNight: /],
    [{ startDate: start, endDate: end, pricePerNight: "300" }, /^pricePerNight: /],
    [{ startDate: start, endDate: end }, /^pricePerNight: /],
    [{ startDate: start, endDate: end, pricePerNight: 300, label: "x".repeat(81) }, /^label: /],
  ];
  for (const [body, message] of cases) {
    const res = await env.api(`/api/properties/${villaId}/pricing`, { token: host.token, body });
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
    assert.match(res.json.error, message, JSON.stringify(body).slice(0, 80));
  }
  assert.deepEqual(await rulesOf(villaId), []);

  // A one-day rule, today, is fine; so is a price in cents.
  const ok = await env.api(`/api/properties/${villaId}/pricing`, {
    token: host.token,
    body: { startDate: daysFromNow(0), endDate: daysFromNow(0), pricePerNight: 249.99, label: "  Today  " },
  });
  assert.equal(ok.status, 201);
  assert.equal(Number(ok.json.price_per_night), 249.99);
  assert.equal(ok.json.label, "Today");
});

test("only hosts and admins change rules, and only for a villa that exists", async () => {
  const villaId = await env.seedVilla();
  const created = await addRule(villaId, daysFromNow(40), daysFromNow(41), 300);
  const id = created.json.id;
  const body = { startDate: daysFromNow(40), endDate: daysFromNow(41), pricePerNight: 310 };
  for (const token of [null, guest.token]) {
    const expected = token ? 403 : 401;
    assert.equal((await env.api(`/api/properties/${villaId}/pricing`, { token, body })).status, expected);
    assert.equal((await priceDates(villaId, [daysFromNow(50)], 300, null, token)).status, expected);
    assert.equal((await editRule(villaId, id, body, token)).status, expected);
    assert.equal((await removeRule(villaId, id, token)).status, expected);
  }
  assert.equal(Number((await rulesOf(villaId))[0].price_per_night), 300, "nothing changed");
  assert.equal((await addRule("no-such-villa", daysFromNow(40), daysFromNow(41), 300)).status, 404);
  assert.equal((await priceDates("no-such-villa", [daysFromNow(40)], 300)).status, 404);
  const admin = await env.createUser({ role: "admin" });
  assert.equal((await editRule(villaId, id, body, admin.token)).status, 200);
});

test("the host edits a rule; the quote follows, and an edit may not overlap another rule", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  const first = (await addRule(villaId, daysFromNow(60), daysFromNow(62), 300, "Peak")).json;
  await addRule(villaId, daysFromNow(70), daysFromNow(72), 280);

  const edited = await editRule(villaId, first.id, {
    startDate: daysFromNow(61),
    endDate: daysFromNow(64),
    pricePerNight: 320,
    label: "Peak 2",
  });
  assert.equal(edited.status, 200);
  assert.deepEqual(
    [edited.json.id, edited.json.start_date, edited.json.end_date, Number(edited.json.price_per_night), edited.json.label],
    [first.id, daysFromNow(61), daysFromNow(64), 320, "Peak 2"],
  );
  const prices = await nightlyPrices(villaId, daysFromNow(60), daysFromNow(66));
  assert.deepEqual(Object.values(prices), [100, 320, 320, 320, 320, 100]);

  // Its own dates are no overlap; another rule's are, both ends included.
  assert.equal((await editRule(villaId, first.id, { startDate: daysFromNow(61), endDate: daysFromNow(64), pricePerNight: 330 })).status, 200);
  const clash = await editRule(villaId, first.id, { startDate: daysFromNow(61), endDate: daysFromNow(70), pricePerNight: 330 });
  assert.equal(clash.status, 409);
  assert.match(clash.json.error, new RegExp(daysFromNow(70)));
  assert.equal((await rulesOf(villaId)).find((rule) => rule.id === first.id).end_date, daysFromNow(64), "unchanged");
  assert.equal((await editRule(villaId, first.id, { startDate: daysFromNow(61), endDate: daysFromNow(60), pricePerNight: 330 })).status, 400);
});

test("a rule is edited and removed only through its own villa", async () => {
  const villaId = await env.seedVilla();
  const otherVilla = await env.seedVilla();
  const id = (await addRule(villaId, daysFromNow(80), daysFromNow(81), 300)).json.id;
  const body = { startDate: daysFromNow(80), endDate: daysFromNow(81), pricePerNight: 1 };

  assert.equal((await editRule(otherVilla, id, body)).status, 404);
  assert.equal((await removeRule(otherVilla, id)).status, 404);
  assert.equal((await rulesOf(villaId)).length, 1, "still there");
  assert.equal(Number((await rulesOf(villaId))[0].price_per_night), 300);
  assert.equal((await editRule(villaId, 999999999, body)).status, 404);
  assert.equal((await editRule(villaId, "abc", body)).status, 400);
  assert.equal((await removeRule(villaId, "0")).status, 400);

  assert.equal((await removeRule(villaId, id)).status, 200);
  assert.deepEqual(await rulesOf(villaId), []);
  assert.equal((await removeRule(villaId, id)).status, 404);
});

test("two hosts adding overlapping rules at once: one is saved", async () => {
  const villaId = await env.seedVilla();
  const results = await Promise.all([
    addRule(villaId, daysFromNow(90), daysFromNow(95), 300),
    addRule(villaId, daysFromNow(95), daysFromNow(99), 280),
    priceDates(villaId, [daysFromNow(93), daysFromNow(97)], 260),
  ]);
  assert.deepEqual(results.map((res) => res.status).sort(), [201, 409, 409]);
  // Only the saved request's rules: one range, or the two picked days.
  const winner = results.findIndex((res) => res.status === 201);
  const rules = await rulesOf(villaId);
  assert.deepEqual([...new Set(rules.map((rule) => Number(rule.price_per_night)))], [[300, 280, 260][winner]]);
  assert.equal(rules.length, winner === 2 ? 2 : 1);
});

test("a price for dates picked one by one: each run of days in a row is one rule, and the quote uses it on those nights only", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  // Given out of order, across a month's end: d100, d102..d104, d108.
  const dates = [daysFromNow(104), daysFromNow(100), daysFromNow(108), daysFromNow(102), daysFromNow(103)];
  const res = await priceDates(villaId, dates, 250, "Picked");
  assert.equal(res.status, 201, res.text);
  const ranges = res.json.rules.map((rule) => [rule.start_date, rule.end_date, Number(rule.price_per_night), rule.label]);
  const expected = [
    [daysFromNow(100), daysFromNow(100), 250, "Picked"],
    [daysFromNow(102), daysFromNow(104), 250, "Picked"],
    [daysFromNow(108), daysFromNow(108), 250, "Picked"],
  ];
  assert.deepEqual(ranges, expected);
  assert.deepEqual((await rulesOf(villaId)).map((rule) => [rule.start_date, rule.end_date, Number(rule.price_per_night), rule.label]), expected);

  const prices = await nightlyPrices(villaId, daysFromNow(99), daysFromNow(110));
  assert.deepEqual(Object.values(prices), [100, 250, 100, 250, 250, 250, 100, 100, 100, 250, 100]);
});

test("picked dates that already have a price are a 409 naming them, and nothing is saved", async () => {
  const villaId = await env.seedVilla();
  await addRule(villaId, daysFromNow(120), daysFromNow(122), 300);
  const res = await priceDates(villaId, [daysFromNow(118), daysFromNow(122), daysFromNow(123), daysFromNow(130)], 250);
  assert.equal(res.status, 409);
  assert.match(res.json.error, new RegExp(daysFromNow(122)));
  assert.deepEqual(res.json.conflicts, [
    { id: res.json.conflicts[0].id, startDate: daysFromNow(120), endDate: daysFromNow(122), pricePerNight: 300, dates: [daysFromNow(122)] },
  ]);
  assert.equal((await rulesOf(villaId)).length, 1, "none of the other dates were saved");
});

test("picked dates: each once, at most 366, real dates from today on, and a valid price", async () => {
  const villaId = await env.seedVilla();
  const many = Array.from({ length: 367 }, (_, i) => daysFromNow(i));
  const cases = [
    [[], /^dates: /],
    ["2031-01-01", /^dates: /],
    [[daysFromNow(10), daysFromNow(10)], /^dates: .*once/],
    [[daysFromNow(10), "2031-02-29"], /^dates: /],
    [[daysFromNow(10), "tomorrow"], /^dates: /],
    [[daysFromNow(-1), daysFromNow(10)], /^dates: .*past/],
    [many, /^dates: .*366/],
  ];
  for (const [dates, message] of cases) {
    const res = await priceDates(villaId, dates, 250);
    assert.equal(res.status, 400, JSON.stringify(dates).slice(0, 60));
    assert.match(res.json.error, message, JSON.stringify(dates).slice(0, 60));
  }
  assert.equal((await priceDates(villaId, [daysFromNow(10)], 0)).status, 400);
  assert.equal((await priceDates(villaId, [daysFromNow(10)], 250, "x".repeat(81))).status, 400);
  assert.deepEqual(await rulesOf(villaId), []);
  // 366 dates in a row are one rule.
  const year = await priceDates(villaId, many.slice(0, 366), 250);
  assert.equal(year.status, 201);
  assert.equal(year.json.rules.length, 1);
});

test("a rule ending on 9999-12-31 is checked like any other: an overlap is a 409, not a 500", async () => {
  const villaId = await env.seedVilla();
  assert.equal((await addRule(villaId, "9999-12-30", "9999-12-31", 300)).status, 201);
  const again = await addRule(villaId, "9999-12-31", "9999-12-31", 310);
  assert.equal(again.status, 409, again.text);
  assert.match(again.json.error, /9999-12-31/);
  assert.equal((await priceDates(villaId, ["9999-12-31"], 310)).status, 409);
});

test("an edit may keep a start that has passed, but not an end that has", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  // Saved before today: the API takes new rules from today on.
  const { rows } = await env.pool.query(
    "INSERT INTO date_pricing (villa_id, start_date, end_date, price_per_night, label) VALUES ($1, $2, $3, 300, 'Now') RETURNING id",
    [villaId, daysFromNow(-3), daysFromNow(2)],
  );
  const id = rows[0].id;
  const repriced = await editRule(villaId, id, { startDate: daysFromNow(-3), endDate: daysFromNow(2), pricePerNight: 280 });
  assert.equal(repriced.status, 200, repriced.text);
  assert.equal(Number(repriced.json.price_per_night), 280);
  const ended = await editRule(villaId, id, { startDate: daysFromNow(-3), endDate: daysFromNow(-1), pricePerNight: 280 });
  assert.equal(ended.status, 400);
  assert.match(ended.json.error, /^startDate\/endDate: .*past/);
  assert.equal((await rulesOf(villaId))[0].end_date, daysFromNow(2), "unchanged");
});

test("editing or removing a rule leaves bookings already made at their amount", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  const id = (await addRule(villaId, daysFromNow(140), daysFromNow(142), 300)).json.id;
  const booker = await env.createUser();
  const booked = await env.api("/api/bookings", {
    token: booker.token,
    body: { villaId, checkInDate: daysFromNow(140), checkOutDate: daysFromNow(143), guests: 2 },
  });
  assert.equal(booked.status, 201, booked.text);
  const amount = Number(booked.json.booking.total_amount);
  const stored = async () =>
    Number((await env.api(`/api/bookings/${booked.json.booking.id}`, { token: booker.token })).json.booking.total_amount);

  assert.equal((await editRule(villaId, id, { startDate: daysFromNow(140), endDate: daysFromNow(142), pricePerNight: 500 })).status, 200);
  assert.equal(await stored(), amount);
  assert.deepEqual(Object.values(await nightlyPrices(villaId, daysFromNow(140), daysFromNow(143))), [500, 500, 500]);
  assert.equal((await removeRule(villaId, id)).status, 200);
  assert.equal(await stored(), amount);
});

// ───────────── PLAN P2-8: the database keeps a villa's day to one rule ─────────────

// Another connection writes a rule at $500 without the server's lock and
// keeps its transaction open while `request` runs. The request does not see
// that row, so its own check passes and its write waits on the constraint
// (012). Commit only once it waits there, so this goes through the 23P01
// path and not the check.
const withRuleWrittenMeanwhile = async (villaId, startDate, endDate, request) => {
  const client = await env.pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      "INSERT INTO date_pricing (villa_id, start_date, end_date, price_per_night) VALUES ($1, $2, $3, 500) RETURNING id",
      [villaId, startDate, endDate],
    );
    const pending = request();
    let waiting = false;
    for (let i = 0; i < 200 && !waiting; i += 1) {
      const found = await env.pool.query(
        `SELECT 1 FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query LIKE '%date_pricing%' AND pid <> pg_backend_pid()`,
      );
      waiting = found.rows.length > 0;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(waiting, "the request's write should be waiting on the uncommitted rule");
    await client.query("COMMIT");
    return { id: String(rows[0].id), res: await pending };
  } finally {
    await client.query("ROLLBACK").catch(() => {}); // no-op after COMMIT
    client.release();
  }
};

test("a rule written without the lock still keeps its days: the constraint's 23P01 is the same 409", async () => {
  const villaId = await env.seedVilla({ price: 100 });

  const added = await withRuleWrittenMeanwhile(villaId, daysFromNow(160), daysFromNow(162), () =>
    addRule(villaId, daysFromNow(162), daysFromNow(165), 300),
  );
  assert.equal(added.res.status, 409, added.res.text);
  assert.equal(
    added.res.json.error,
    `These dates already have a price: ${daysFromNow(162)} (set ${daysFromNow(160)} ~ ${daysFromNow(162)} at $500). Edit or remove that price first.`,
  );
  assert.deepEqual(added.res.json.conflicts.map((rule) => String(rule.id)), [added.id]);

  const picked = await withRuleWrittenMeanwhile(villaId, daysFromNow(170), daysFromNow(171), () =>
    priceDates(villaId, [daysFromNow(167), daysFromNow(169), daysFromNow(170)], 300),
  );
  assert.equal(picked.res.status, 409, picked.res.text);
  assert.match(picked.res.json.error, new RegExp(`^These dates already have a price: ${daysFromNow(170)} \\(`));
  assert.deepEqual(picked.res.json.conflicts.map((rule) => String(rule.id)), [picked.id]);

  const mine = String((await addRule(villaId, daysFromNow(180), daysFromNow(182), 300)).json.id);
  const edited = await withRuleWrittenMeanwhile(villaId, daysFromNow(184), daysFromNow(185), () =>
    editRule(villaId, mine, { startDate: daysFromNow(180), endDate: daysFromNow(184), pricePerNight: 300 }),
  );
  assert.equal(edited.res.status, 409, edited.res.text);
  assert.deepEqual(edited.res.json.conflicts.map((rule) => String(rule.id)), [edited.id]);

  // All or nothing, and the rule edited keeps its days.
  assert.deepEqual(
    (await rulesOf(villaId)).map((rule) => [String(rule.id), rule.start_date, rule.end_date, Number(rule.price_per_night)]),
    [
      [added.id, daysFromNow(160), daysFromNow(162), 500],
      [picked.id, daysFromNow(170), daysFromNow(171), 500],
      [mine, daysFromNow(180), daysFromNow(182), 300],
      [edited.id, daysFromNow(184), daysFromNow(185), 500],
    ],
  );
});
