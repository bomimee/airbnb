// PLAN P2-10, D13: POST /api/properties/:villaId/competitors/extract. The host
// pastes the text of a listing page; Claude (a fake here) reads it into the
// add form's fields. Nothing is saved and no page is opened by the server.
// Host and admin only, one at a time per villa, a few an hour.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv } from "./helpers/testEnv.js";
import { LISTING_EXTRACTS_PER_HOUR, LISTING_TEXT_MAX } from "../lib/listingExtract.js";
import { createFakePriceAdvisor } from "../lib/priceAdvisor/fake.js";

let env;
let host;
let admin;
let guest;
let setPriceAdvisor;
before(async () => {
  env = await startTestEnv();
  ({ setPriceAdvisor } = await import("../server.js"));
  host = await env.createUser({ role: "host" });
  admin = await env.createUser({ role: "admin" });
  guest = await env.createUser();
});
after(() => env?.stop());

const PAGE = `Villa Kayu · 3BR Private Pool
Canggu, Bali
6 guests · 3 bedrooms · 3 baths
$320 night · Jan 11 – 14
Cleaning fee $60 · Weekly discount -10%`;
const ANSWER = {
  name: "Villa Kayu · 3BR Private Pool",
  bedrooms: 3,
  baths: 3,
  maxGuests: 6,
  privatePool: true,
  area: "Canggu",
  currency: "USD",
  weekdayPrice: 320,
  weekendPrice: null,
  cleaningFee: 60,
  weeklyDiscountPercent: 10,
  monthlyDiscountPercent: null,
  priceNote: "1월 11~14일 기준입니다.",
};

const extract = (villaId, body = { text: PAGE }, token = host.token) =>
  env.api(`/api/properties/${villaId}/competitors/extract`, { token, body });
const withAdvisor = async (advisor, fn) => {
  setPriceAdvisor(advisor);
  try {
    return await fn();
  } finally {
    setPriceAdvisor(null);
  }
};
const listingCount = async (villaId) =>
  Number((await env.pool.query("SELECT COUNT(*) FROM competitor_listings WHERE villa_id = $1", [villaId])).rows[0].count);

test("without ANTHROPIC_API_KEY it is off: the report says so and asking is a 503", async () => {
  const villaId = await env.seedVilla({ price: 180 });
  const report = await env.api(`/api/properties/${villaId}/competitors`, { token: host.token });
  assert.deepEqual(report.json.listingExtract, { available: false, perHour: LISTING_EXTRACTS_PER_HOUR, maxLength: LISTING_TEXT_MAX });
  const res = await extract(villaId);
  assert.equal(res.status, 503);
  assert.match(res.json.error, /ANTHROPIC_API_KEY/);
});

test("the host gets the form's fields from the pasted text; only that text is sent and nothing is saved", async () => {
  const villaId = await env.seedVilla({ price: 180 });
  const fake = createFakePriceAdvisor();
  fake.nextAnswer({ output: ANSWER });
  fake.nextAnswer({ output: { ...ANSWER, currency: "IDR", weekdayPrice: 5200000, cleaningFee: 950000 } });
  await withAdvisor(fake, async () => {
    assert.equal((await env.api(`/api/properties/${villaId}/competitors`, { token: host.token })).json.listingExtract.available, true);
    const res = await extract(villaId, { text: `  ${PAGE}  ` });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.json.fields, {
      name: "Villa Kayu · 3BR Private Pool",
      area: "Canggu",
      bedrooms: 3,
      baths: 3,
      maxGuests: 6,
      privatePool: true,
      weekdayPrice: 320,
      weekendPrice: null,
      cleaningFee: 60,
      weeklyPercent: 10,
      monthlyPercent: null,
    });
    assert.equal(res.json.currency, "USD");
    assert.equal(res.json.priceNote, "1월 11~14일 기준입니다.");
    assert.equal(res.json.model, "fake-price-advisor");

    const sent = fake.calls[0];
    assert.match(sent.prompt, /<listing_page>\nVilla Kayu/, "the text, trimmed");
    assert.doesNotMatch(sent.prompt, new RegExp(villaId), "nothing about our villa");
    assert.doesNotMatch(sent.prompt, /180/);
    assert.equal(await listingCount(villaId), 0, "the host saves with the add form");

    const idr = await extract(villaId);
    assert.equal(idr.status, 200);
    assert.equal(idr.json.currency, "IDR");
    assert.equal(idr.json.fields.weekdayPrice, null);
    assert.deepEqual(idr.json.otherCurrencyPrices, { weekdayPrice: 5200000, weekendPrice: null, cleaningFee: 950000 });

    // An admin may too.
    fake.nextAnswer({ output: ANSWER });
    assert.equal((await extract(villaId, { text: PAGE }, admin.token)).status, 200);
  });
});

test("only hosts and admins, for a villa that exists, with text of the right length; Claude is not asked otherwise", async () => {
  const villaId = await env.seedVilla({ price: 180 });
  const fake = createFakePriceAdvisor();
  await withAdvisor(fake, async () => {
    assert.equal((await extract(villaId, { text: PAGE }, null)).status, 401);
    assert.equal((await extract(villaId, { text: PAGE }, guest.token)).status, 403);
    assert.equal((await extract("no-such-villa")).status, 404);
    for (const body of [{}, { text: 42 }, { text: "   short   " }, { text: "x".repeat(LISTING_TEXT_MAX + 1) }, { text: ["a"] }]) {
      const res = await extract(villaId, body);
      assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
      assert.match(res.json.error, /text/);
    }
    assert.equal((await extract(villaId, { text: "x".repeat(LISTING_TEXT_MAX) })).status, 200, "the longest text is taken");
  });
  assert.equal(fake.calls.length, 1);
});

test("a failed, refused or unreadable answer is a 502", async () => {
  const villaId = await env.seedVilla({ price: 180 });
  const fake = createFakePriceAdvisor();
  fake.nextAnswer({ error: { kind: "unavailable" } });
  fake.nextAnswer({ error: { kind: "rejected", status: 401 } });
  fake.nextAnswer({ error: { kind: "refused" } });
  fake.nextAnswer({ error: { kind: "incomplete" } });
  fake.nextAnswer({ output: "not an object" });
  await withAdvisor(fake, async () => {
    const messages = [];
    for (let i = 0; i < 5; i++) {
      const res = await extract(villaId);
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

test(`one at a time per villa, and at most ${LISTING_EXTRACTS_PER_HOUR} an hour`, async () => {
  const villaId = await env.seedVilla({ price: 180 });
  const otherVilla = await env.seedVilla({ price: 180 });
  const fake = createFakePriceAdvisor();
  let release;
  fake.nextAnswer({ until: new Promise((resolve) => (release = resolve)), output: ANSWER });
  await withAdvisor(fake, async () => {
    const first = extract(villaId);
    for (let i = 0; i < 1000 && fake.calls.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(fake.calls.length, 1, "the first is with Claude");
    const second = await extract(villaId);
    assert.equal(second.status, 409);
    assert.match(second.json.error, /already/);
    release();
    assert.equal((await first).status, 200);

    for (let i = 1; i < LISTING_EXTRACTS_PER_HOUR; i++) {
      assert.equal((await extract(villaId)).status, 200, `extract ${i + 1}`);
    }
    const over = await extract(villaId);
    assert.equal(over.status, 429);
    assert.ok(Number(over.headers.get("retry-after")) > 0);
    assert.equal((await extract(otherVilla)).status, 200, "another villa has its own limit");
  });
  assert.equal(fake.calls.length, LISTING_EXTRACTS_PER_HOUR + 1);
});
