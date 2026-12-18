// PLAN P2-6, D13: the host keeps listings like each villa on other channels,
// with the prices they read there, and compares them with the villa's own.
// The server never opens the links. Host and admin only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { MAX_COMPETITORS_PER_VILLA } from "../lib/marketComparison.js";
import { PRICE_ADVICE_PER_HOUR } from "../lib/priceAdvice.js";
import { createFakePriceAdvisor } from "../lib/priceAdvisor/fake.js";

let env;
let host;
let guest;
let setPriceAdvisor;
before(async () => {
  env = await startTestEnv();
  ({ setPriceAdvisor } = await import("../server.js"));
  host = await env.createUser({ role: "host" });
  guest = await env.createUser();
});
after(() => env?.stop());

const pathOf = (villaId, listingId) =>
  `/api/properties/${villaId}/competitors${listingId === undefined ? "" : `/${listingId}`}`;
const list = (villaId, token = host.token) => env.api(pathOf(villaId), { token });
const add = (villaId, body, token = host.token) => env.api(pathOf(villaId), { token, body });
const edit = (villaId, listingId, body, token = host.token) =>
  env.api(pathOf(villaId, listingId), { method: "PUT", token, body });
const remove = (villaId, listingId, token = host.token) =>
  env.api(pathOf(villaId, listingId), { method: "DELETE", token });

let linkCounter = 0;
const listingInput = (overrides = {}) => ({
  url: `https://www.airbnb.com/rooms/${++linkCounter}`,
  name: `Villa ${linkCounter}`,
  bedrooms: 3,
  weekdayPrice: 200,
  ...overrides,
});

// A villa with 3 bedrooms (as the host's content form saves them) and the
// prices of PLAN P2-3's form.
const pricedVilla = async () => {
  const villaId = await env.seedVilla({ price: 180 });
  await env.pool.query(`UPDATE villa_configs SET config = config || '{"bedrooms": 3}' WHERE villa_id = $1`, [villaId]);
  const priced = await env.api(`/api/properties/${villaId}`, {
    method: "PUT",
    token: host.token,
    body: { weekendPrice: 220, weeklyDiscount: 0.1, monthlyDiscount: 0.2, cleaningFee: 50 },
  });
  assert.equal(priced.status, 200);
  return villaId;
};

const rowOf = (json, key) => json.comparison.rows.find((row) => row.key === key);

test("the host adds listings and sees the villa's prices against the ones with the same bedroom count", async () => {
  const villaId = await pricedVilla();
  const empty = await list(villaId);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json.listings, []);
  assert.equal(empty.json.comparison.similarCount, 0);
  assert.equal(empty.json.maxListings, MAX_COMPETITORS_PER_VILLA);

  const first = await add(villaId, listingInput({
    url: "https://www.airbnb.com/rooms/111?check_in=2027-01-08",
    name: "Villa Kayu",
    weekdayPrice: 200,
    weekendPrice: 250,
    weeklyDiscount: 0.1,
    monthlyDiscount: 0.25,
    cleaningFee: 60,
    baths: 3,
    maxGuests: 6,
    privatePool: true,
    area: "Canggu",
    note: "2 adults",
  }));
  assert.equal(first.status, 201);
  assert.equal(first.json.listing.name, "Villa Kayu");
  assert.equal(first.json.listing.platform, "Airbnb");
  assert.equal(first.json.listing.checkedOn, daysFromNow(0), "today when not given");
  assert.equal(first.json.listing.similar, true);
  assert.equal(first.json.listing.stale, false);
  assert.equal(first.json.listings.length, 1, "the answer carries the whole report");

  assert.equal((await add(villaId, listingInput({ url: "https://www.booking.com/hotel/id/b.html", weekdayPrice: 160 }))).status, 201);
  assert.equal((await add(villaId, listingInput({ weekdayPrice: 240, weekendPrice: 300, weeklyDiscount: 0.15, monthlyDiscount: 0.3, cleaningFee: 40 }))).status, 201);
  assert.equal((await add(villaId, listingInput({ bedrooms: 2, weekdayPrice: 120 }))).status, 201);

  const report = await list(villaId);
  assert.equal(report.status, 200);
  const { json } = report;
  assert.deepEqual(json.ours, { bedrooms: 3, weekdayPrice: 180, weekendPrice: 220, weeklyDiscount: 0.1, monthlyDiscount: 0.2, cleaningFee: 50 });
  assert.equal(json.listings.length, 4);
  assert.deepEqual(json.listings.map((l) => l.platform), ["Airbnb", "Booking.com", "Airbnb", "Airbnb"]);
  assert.deepEqual(json.listings.map((l) => l.similar), [true, true, true, false]);
  const kayu = json.listings[0];
  assert.deepEqual(
    [kayu.url, kayu.baths, kayu.maxGuests, kayu.privatePool, kayu.area, kayu.weekendPrice, kayu.weeklyDiscount, kayu.monthlyDiscount, kayu.cleaningFee, kayu.note],
    ["https://www.airbnb.com/rooms/111?check_in=2027-01-08", 3, 6, true, "Canggu", 250, 0.1, 0.25, 60, "2 adults"],
  );
  assert.equal(json.comparison.similarCount, 3);
  assert.equal(json.comparison.otherCount, 1);
  assert.deepEqual(
    Object.fromEntries(json.comparison.rows.map((row) => [row.key, [row.ours, row.median, row.count, row.difference]])),
    {
      weekdayPrice: [180, 200, 3, -10],
      weekendPrice: [220, 250, 3, -12],
      weekStayAverage: [172.29, 192.86, 3, -10.7],
      monthStayAverage: [153.14, 160.71, 3, -4.7],
      weeklyDiscount: [0.1, 0.1, 3, 0],
      monthlyDiscount: [0.2, 0.25, 3, -5],
      cleaningFee: [50, 50, 2, 0],
    },
  );

  // The comparison reads the villa's current prices.
  await env.api(`/api/properties/${villaId}`, { method: "PUT", token: host.token, body: { pricePerNight: 200 } });
  assert.deepEqual(rowOf((await list(villaId)).json, "weekdayPrice").difference, 0);
});

test("the host edits and removes a listing; another villa's listing is not found through this villa", async () => {
  const villaId = await pricedVilla();
  const otherVilla = await pricedVilla();
  const added = await add(villaId, listingInput({ weekdayPrice: 200, cleaningFee: 30, checkedOn: daysFromNow(-90) }));
  const id = added.json.listing.id;
  assert.equal(added.json.listing.stale, true);
  assert.equal(added.json.comparison.staleCount, 1);

  // An edit replaces every field; what is left out goes back to its default.
  const edited = await edit(villaId, id, listingInput({ url: added.json.listing.url, name: "Renamed", weekdayPrice: 210 }));
  assert.equal(edited.status, 200);
  assert.equal(edited.json.listing.name, "Renamed");
  assert.equal(edited.json.listing.weekdayPrice, 210);
  assert.equal(edited.json.listing.cleaningFee, null);
  assert.equal(edited.json.listing.checkedOn, daysFromNow(0));
  assert.equal(edited.json.listing.stale, false);
  assert.equal(edited.json.listings.length, 1);

  assert.equal((await edit(otherVilla, id, listingInput())).status, 404);
  assert.equal((await remove(otherVilla, id)).status, 404);
  assert.equal((await list(otherVilla)).json.listings.length, 0);
  assert.equal((await edit(villaId, 999999, listingInput())).status, 404);

  const removed = await remove(villaId, id);
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.json.listings, []);
  assert.equal((await remove(villaId, id)).status, 404);
});

test("only hosts and admins see or change the list; it is not on public routes", async () => {
  const villaId = await pricedVilla();
  const added = await add(villaId, listingInput({ name: "Secret comparable" }));
  const id = added.json.listing.id;
  const admin = await env.createUser({ role: "admin" });
  assert.equal((await list(villaId, admin.token)).status, 200);

  assert.equal((await list(villaId, null)).status, 401);
  assert.equal((await add(villaId, listingInput(), null)).status, 401);
  assert.equal((await edit(villaId, id, listingInput(), null)).status, 401);
  assert.equal((await remove(villaId, id, null)).status, 401);
  assert.equal((await list(villaId, guest.token)).status, 403);
  assert.equal((await add(villaId, listingInput(), guest.token)).status, 403);
  assert.equal((await edit(villaId, id, listingInput(), guest.token)).status, 403);
  assert.equal((await remove(villaId, id, guest.token)).status, 403);
  assert.equal((await list(villaId)).json.listings.length, 1, "nothing changed");

  for (const route of ["/api/properties", `/api/properties/${villaId}/calendar?from=${daysFromNow(10)}&to=${daysFromNow(12)}`, "/api/villa-configs"]) {
    const res = await env.api(route);
    assert.equal(res.status, 200, route);
    assert.doesNotMatch(res.text, /Secret comparable|competitor/i, route);
  }
});

test("bad input is a 400 and an unknown villa a 404; nothing is saved", async () => {
  const villaId = await pricedVilla();
  const cases = [
    [{ url: "javascript:alert(1)" }, /^url: /],
    [{ url: "not a link" }, /^url: /],
    [{ bedrooms: 0 }, /^bedrooms: /],
    [{ weekdayPrice: 0 }, /^weekdayPrice: /],
    [{ weeklyDiscount: 1 }, /^weeklyDiscount: /],
    [{ checkedOn: daysFromNow(1) }, /^checkedOn: /],
    [{ note: "x".repeat(501) }, /^note: /],
  ];
  for (const [change, message] of cases) {
    const res = await add(villaId, listingInput(change));
    assert.equal(res.status, 400, JSON.stringify(change).slice(0, 60));
    assert.match(res.json.error, message);
  }
  assert.equal((await add(villaId, {})).status, 400);
  assert.equal((await edit(villaId, "abc", listingInput())).status, 400);
  assert.equal((await remove(villaId, "0")).status, 400);
  assert.equal((await list(villaId)).json.listings.length, 0);

  assert.equal((await list("no-such-villa")).status, 404);
  assert.equal((await add("no-such-villa", listingInput())).status, 404);
  assert.equal((await list("bad villa")).status, 400);
});

test(`a link is listed once per villa, and a villa keeps at most ${MAX_COMPETITORS_PER_VILLA} listings`, async () => {
  const villaId = await pricedVilla();
  const otherVilla = await pricedVilla();
  const input = listingInput({ url: "https://www.airbnb.com/rooms/42" });
  assert.equal((await add(villaId, input)).status, 201);
  const again = await add(villaId, { ...input, url: "  https://www.airbnb.com/rooms/42 " });
  assert.equal(again.status, 409);
  assert.match(again.json.error, /already/);
  assert.equal((await add(otherVilla, input)).status, 201, "another villa can list it");

  // An edit cannot take a link another listing of the villa has.
  const second = await add(villaId, listingInput());
  assert.equal((await edit(villaId, second.json.listing.id, input)).status, 409);

  for (let i = 2; i < MAX_COMPETITORS_PER_VILLA; i++) {
    await env.pool.query(
      `INSERT INTO competitor_listings (villa_id, url, name, bedrooms, weekday_price, checked_on)
       VALUES ($1, $2, 'Seeded', 3, 150, $3)`,
      [villaId, `https://example.com/seeded/${i}`, daysFromNow(0)],
    );
  }
  assert.equal((await list(villaId)).json.listings.length, MAX_COMPETITORS_PER_VILLA);
  const over = await add(villaId, listingInput());
  assert.equal(over.status, 409);
  assert.match(over.json.error, new RegExp(`at most ${MAX_COMPETITORS_PER_VILLA}`));
  // Editing one is still allowed when the list is full.
  assert.equal((await edit(villaId, second.json.listing.id, listingInput({ weekdayPrice: 175 }))).status, 200);
});

// PLAN P2-7: a summary in Korean and suggestions from Claude, on the host's
// click. Tests use lib/priceAdvisor/fake.js; ANTHROPIC_API_KEY is blank here.
const advise = (villaId, token = host.token) => env.api(`${pathOf(villaId)}/advice`, { method: "POST", token });
const withAdvisor = async (advisor, fn) => {
  setPriceAdvisor(advisor);
  try {
    return await fn();
  } finally {
    setPriceAdvisor(null);
  }
};

test("without ANTHROPIC_API_KEY the summary is off: the report says so and asking is a 503", async () => {
  const villaId = await pricedVilla();
  await add(villaId, listingInput());
  const report = await list(villaId);
  assert.deepEqual(report.json.priceAdvice, { available: false, perHour: PRICE_ADVICE_PER_HOUR });
  const res = await advise(villaId);
  assert.equal(res.status, 503);
  assert.match(res.json.error, /ANTHROPIC_API_KEY/);

  const fake = createFakePriceAdvisor();
  await withAdvisor(fake, async () => {
    assert.deepEqual((await list(villaId)).json.priceAdvice, { available: true, perHour: PRICE_ADVICE_PER_HOUR });
  });
  assert.equal(fake.calls.length, 0, "showing the report never asks Claude");
});

test("the host gets a summary and checked suggestions; only the comparison is sent and no price changes", async () => {
  const villaId = await pricedVilla();
  // A booking with a guest on the villa: none of it may reach Claude.
  await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(10), checkOut: daysFromNow(13) });
  await add(villaId, listingInput({
    url: "https://www.airbnb.com/rooms/kayu-777",
    name: "Villa Kayu",
    note: "host's own note",
    weekdayPrice: 200,
    weekendPrice: 250,
  }));
  await add(villaId, listingInput({ bedrooms: 5, name: "Five Bedroom Estate" }));
  const before = (await env.pool.query("SELECT * FROM properties WHERE villa_id = $1", [villaId])).rows[0];

  const fake = createFakePriceAdvisor();
  fake.nextAnswer({
    output: {
      summary: "평일 요금이 비슷한 숙소보다 10% 낮습니다.",
      suggestions: [
        { field: "weekdayPrice", value: 195, reason: "중앙값에 가깝게" },
        { field: "monthlyDiscountPercent", value: 30, reason: "상한을 넘는 제안" },
      ],
    },
  });
  const res = await withAdvisor(fake, () => advise(villaId));
  assert.equal(res.status, 200);
  assert.equal(res.json.summary, "평일 요금이 비슷한 숙소보다 10% 낮습니다.");
  assert.deepEqual(res.json.suggestions, [{ field: "pricePerNight", current: 180, suggested: 195, reason: "중앙값에 가깝게" }]);
  assert.equal(res.json.model, fake.model);
  assert.deepEqual(res.json.basedOn, { similarCount: 1, staleCount: 0 });

  assert.equal(fake.calls.length, 1);
  const [request] = fake.calls;
  const data = JSON.parse(request.prompt);
  assert.equal(data.ourVilla.weekdayPrice, 180);
  assert.equal(data.ourVilla.maxGuests, 4, "the villa's guest limit");
  assert.equal(data.listings.length, 1);
  const sent = JSON.stringify(request);
  for (const secret of [guest.email, host.email, "Test User", "Villa Kayu", "kayu-777", "host's own note", "Five Bedroom Estate"]) {
    assert.ok(!sent.includes(secret), secret);
  }

  const after = (await env.pool.query("SELECT * FROM properties WHERE villa_id = $1", [villaId])).rows[0];
  assert.deepEqual(after, before, "a suggestion changes nothing");
});

test("only hosts and admins can ask for a summary", async () => {
  const villaId = await pricedVilla();
  await add(villaId, listingInput());
  const admin = await env.createUser({ role: "admin" });
  const fake = createFakePriceAdvisor();
  await withAdvisor(fake, async () => {
    assert.equal((await advise(villaId, null)).status, 401);
    assert.equal((await advise(villaId, guest.token)).status, 403);
    assert.equal(fake.calls.length, 0);
    assert.equal((await advise(villaId, admin.token)).status, 200);
  });
});

test("an unknown villa is a 404 and a villa without a comparable listing a 409; Claude is not asked", async () => {
  const villaId = await pricedVilla();
  await add(villaId, listingInput({ bedrooms: 2 }));
  const fake = createFakePriceAdvisor();
  await withAdvisor(fake, async () => {
    assert.equal((await advise("no-such-villa")).status, 404);
    const none = await advise(villaId);
    assert.equal(none.status, 409);
    assert.match(none.json.error, /same number of bedrooms/);
  });
  assert.equal(fake.calls.length, 0);
});

test("a failed, refused or unreadable answer is a 502", async () => {
  const villaId = await pricedVilla();
  await add(villaId, listingInput());
  const fake = createFakePriceAdvisor();
  fake.nextAnswer({ error: { kind: "unavailable" } });
  fake.nextAnswer({ error: { kind: "rejected", status: 401 } });
  fake.nextAnswer({ error: { kind: "refused" } });
  fake.nextAnswer({ error: { kind: "incomplete" } });
  fake.nextAnswer({ output: { summary: "", suggestions: [] } });
  await withAdvisor(fake, async () => {
    const messages = [];
    for (let i = 0; i < 5; i++) {
      const res = await advise(villaId);
      assert.equal(res.status, 502, `answer ${i}`);
      messages.push(res.json.error);
    }
    assert.match(messages[0], /could not be reached/);
    assert.match(messages[1], /ANTHROPIC_API_KEY/);
    assert.match(messages[2], /declined/);
    assert.match(messages[3], /incomplete/);
    assert.match(messages[4], /could not be read/);
  });
});

test(`one summary at a time per villa, and at most ${PRICE_ADVICE_PER_HOUR} an hour`, async () => {
  const villaId = await pricedVilla();
  const otherVilla = await pricedVilla();
  await add(villaId, listingInput());
  await add(otherVilla, listingInput());
  const fake = createFakePriceAdvisor();
  let release;
  fake.nextAnswer({ until: new Promise((resolve) => (release = resolve)) });
  await withAdvisor(fake, async () => {
    // The second asks while the first is being written (waiting in the
    // advisor until released), not within some time of it (PLAN #80).
    const first = advise(villaId);
    for (let i = 0; i < 1000 && fake.calls.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(fake.calls.length, 1, "the first is with the advisor");
    const second = await advise(villaId);
    assert.equal(second.status, 409);
    assert.match(second.json.error, /already/);
    release();
    assert.equal((await first).status, 200);

    for (let i = 1; i < PRICE_ADVICE_PER_HOUR; i++) {
      assert.equal((await advise(villaId)).status, 200, `summary ${i + 1}`);
    }
    const over = await advise(villaId);
    assert.equal(over.status, 429);
    assert.ok(Number(over.headers.get("retry-after")) > 0);
    assert.equal((await advise(otherVilla)).status, 200, "another villa has its own limit");
  });
  assert.equal(fake.calls.length, PRICE_ADVICE_PER_HOUR + 1);
});
