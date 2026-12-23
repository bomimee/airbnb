// PLAN P7-3: the exchange rates behind approximate prices. A job fetches
// them (lib/jobs.js runExchangeRateUpdate) and keeps the latest per currency
// (exchange_rates, migration 033); GET /api/exchange-rates gives guests the
// fresh ones. Nothing here touches a booking, a quote or a payment: prices are
// charged in USD (CLAUDE.md invariant 8). The stand-in source answers; no
// test reaches the network.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { DISPLAY_CURRENCY_CODES, RATE_REFRESH_HOURS } from "../lib/currency.js";
import { FAKE_RATES, createFakeExchangeRates } from "../lib/exchangeRates/fake.js";

let env;
let jobs;
let db;

before(async () => {
  env = await startTestEnv();
  // Modules that use db.js only after startTestEnv points DATABASE_URL at the test database.
  jobs = await import("../lib/jobs.js");
  db = await import("../db.js");
});
after(() => env?.stop());
beforeEach(async () => {
  await env.pool.query("DELETE FROM exchange_rates");
});

const stored = async () =>
  (await env.pool.query("SELECT currency, per_usd::float8 AS per_usd, rate_date FROM exchange_rates ORDER BY currency")).rows;
const ratesAnswer = async () => {
  const res = await fetch(`${env.baseUrl}/api/exchange-rates`);
  assert.equal(res.status, 200);
  return { body: await res.json(), cacheControl: res.headers.get("cache-control") };
};

test("the job fetches today's rates and keeps one row per currency; guests then read them", async () => {
  const today = daysFromNow(0);
  const source = createFakeExchangeRates();
  const result = await jobs.runExchangeRateUpdate({ exchangeRates: source });
  assert.deepEqual(result, { saved: DISPLAY_CURRENCY_CODES.length, doubtful: 0 });
  assert.deepEqual(source.calls, [{ today }], "asked with today in Bali");
  assert.deepEqual(
    await stored(),
    [...DISPLAY_CURRENCY_CODES].sort().map((code) => ({ currency: code, per_usd: FAKE_RATES[code], rate_date: today })),
  );

  const { body, cacheControl } = await ratesAnswer();
  assert.equal(body.base, "USD");
  assert.deepEqual(Object.keys(body.rates), DISPLAY_CURRENCY_CODES);
  assert.deepEqual(body.rates.IDR, { perUsd: FAKE_RATES.IDR, rateDate: today });
  assert.match(cacheControl, /public/);
  assert.match(cacheControl, /max-age=\d+/);
});

test(`the job asks again only about ${RATE_REFRESH_HOURS} hours after the last answer it kept`, async () => {
  assert.equal(RATE_REFRESH_HOURS, 6);
  const source = createFakeExchangeRates();
  await jobs.runExchangeRateUpdate({ exchangeRates: source });
  assert.deepEqual(await jobs.runExchangeRateUpdate({ exchangeRates: source }), { skipped: "fetched recently" });
  assert.equal(source.calls.length, 1);

  const keptAgo = (minutes) => env.pool.query("UPDATE exchange_rates SET fetched_at = NOW() - make_interval(mins => $1)", [minutes]);
  await keptAgo(RATE_REFRESH_HOURS * 60 - 15);
  await jobs.runExchangeRateUpdate({ exchangeRates: source });
  assert.equal(source.calls.length, 1, "not yet");

  // The hourly run that lands on the sixth hour asks, even a little early.
  await keptAgo(RATE_REFRESH_HOURS * 60 - 5);
  source.nextAnswer({ rates: { ...FAKE_RATES, IDR: 16500 } });
  assert.deepEqual(await jobs.runExchangeRateUpdate({ exchangeRates: source }), { saved: DISPLAY_CURRENCY_CODES.length, doubtful: 0 });
  assert.equal(source.calls.length, 2);
  assert.equal((await stored()).find((row) => row.currency === "IDR").per_usd, 16500);
});

test("an older answer never replaces a newer rate (two servers, or a late answer)", async () => {
  const source = createFakeExchangeRates();
  source.nextAnswer({ rateDate: daysFromNow(-1), rates: { IDR: 16300, KRW: 1440 } });
  await jobs.runExchangeRateUpdate({ exchangeRates: source });
  source.nextAnswer({ rateDate: daysFromNow(-3), rates: { IDR: 15000, AUD: 1.6 } });
  assert.deepEqual(await db.saveExchangeRates(await source.latest({ today: daysFromNow(0) })), 1, "only AUD, which had no rate");
  assert.deepEqual(await stored(), [
    { currency: "AUD", per_usd: 1.6, rate_date: daysFromNow(-3) },
    { currency: "IDR", per_usd: 16300, rate_date: daysFromNow(-1) },
    { currency: "KRW", per_usd: 1440, rate_date: daysFromNow(-1) },
  ]);
  // The same day again (the provider has nothing newer yet) is kept, and counts as a fetch.
  await env.pool.query("UPDATE exchange_rates SET fetched_at = NOW() - INTERVAL '1 day'");
  assert.equal(await db.saveExchangeRates({ rateDate: daysFromNow(-1), rates: { IDR: 16310 } }), 1);
  assert.equal((await stored()).find((row) => row.currency === "IDR").per_usd, 16310);
  const last = await db.lastExchangeRateFetch();
  assert.ok(Date.now() - last.getTime() < 60_000, "fetched just now");
});

test("through the job, an older answer keeps nothing, so the next hourly run asks again", async () => {
  const source = createFakeExchangeRates();
  source.nextAnswer({ rateDate: daysFromNow(-1), rates: { IDR: 16300 } });
  await jobs.runExchangeRateUpdate({ exchangeRates: source });
  await env.pool.query("UPDATE exchange_rates SET fetched_at = NOW() - INTERVAL '7 hours'");
  const before = await db.lastExchangeRateFetch();

  source.nextAnswer({ rateDate: daysFromNow(-2), rates: { IDR: 15900 } });
  assert.deepEqual(await jobs.runExchangeRateUpdate({ exchangeRates: source }), { saved: 0, doubtful: 0 });
  assert.deepEqual(await db.lastExchangeRateFetch(), before, "no answer kept");
  assert.deepEqual(await stored(), [{ currency: "IDR", per_usd: 16300, rate_date: daysFromNow(-1) }]);

  await jobs.runExchangeRateUpdate({ exchangeRates: source });
  assert.equal(source.calls.length, 3, "asked again");
  assert.equal((await stored())[0].rate_date, daysFromNow(0));
});

test("a rate far off the fresh one kept (a slipped decimal point) is left out and logged; the others are kept", async () => {
  const source = createFakeExchangeRates();
  await jobs.runExchangeRateUpdate({ exchangeRates: source });
  await env.pool.query("UPDATE exchange_rates SET fetched_at = NOW() - INTERVAL '7 hours', rate_date = $1", [daysFromNow(-1)]);
  source.nextAnswer({ rates: { ...FAKE_RATES, IDR: FAKE_RATES.IDR / 10000, KRW: 1420 } });
  const logged = [];
  const errors = console.error;
  console.error = (line) => logged.push(line);
  let result;
  try {
    result = await jobs.runExchangeRateUpdate({ exchangeRates: source });
  } finally {
    console.error = errors;
  }
  assert.deepEqual(result, { saved: DISPLAY_CURRENCY_CODES.length - 1, doubtful: 1 });
  assert.match(logged.join("\n"), /left out IDR/);
  const rows = await stored();
  assert.deepEqual(rows.find((row) => row.currency === "IDR"), { currency: "IDR", per_usd: FAKE_RATES.IDR, rate_date: daysFromNow(-1) });
  assert.deepEqual(rows.find((row) => row.currency === "KRW"), { currency: "KRW", per_usd: 1420, rate_date: daysFromNow(0) });
});

test("when the source fails, the rates already kept stay; with no source the job does nothing", async () => {
  const source = createFakeExchangeRates();
  await jobs.runExchangeRateUpdate({ exchangeRates: source });
  const before = await stored();
  await env.pool.query("UPDATE exchange_rates SET fetched_at = NOW() - INTERVAL '7 hours'");
  source.nextAnswer({ error: "test: the provider is down" });
  await assert.rejects(jobs.runExchangeRateUpdate({ exchangeRates: source }), /provider is down/);
  assert.deepEqual(await stored(), before);
  // The next hourly run tries again, since nothing new was kept.
  await jobs.runExchangeRateUpdate({ exchangeRates: source });
  assert.equal(source.calls.length, 3);

  assert.deepEqual(await jobs.runExchangeRateUpdate({ exchangeRates: null }), { skipped: "exchange rates off" });
  assert.deepEqual(await jobs.runExchangeRateUpdate({}), { skipped: "exchange rates off" });
});

test("guests get no rate more than a week old, and none at all before the first fetch", async () => {
  assert.deepEqual((await ratesAnswer()).body, { base: "USD", rates: {} });
  await db.saveExchangeRates({ rateDate: daysFromNow(-7), rates: { IDR: 16200 } });
  await db.saveExchangeRates({ rateDate: daysFromNow(-8), rates: { AUD: 1.52 } });
  await env.pool.query("INSERT INTO exchange_rates (currency, per_usd, rate_date) VALUES ('CHF', 0.79, $1)", [daysFromNow(0)]);
  assert.deepEqual((await ratesAnswer()).body, { base: "USD", rates: { IDR: { perUsd: 16200, rateDate: daysFromNow(-7) } } });
});

test("the schedule fetches rates every hour (asking only when due), with the source it is given", async () => {
  const entry = jobs.JOB_SCHEDULE.find((job) => job.name === "exchange-rates");
  assert.ok(entry, "scheduled");
  assert.equal(entry.everyMinutes, 60);
  assert.equal(entry.run, jobs.runExchangeRateUpdate);

  const source = createFakeExchangeRates();
  const log = console.log;
  console.log = () => {};
  try {
    const stop = jobs.startJobSchedule({
      schedule: [entry],
      getExchangeRates: () => source,
      firstRunDelayMs: 0,
    });
    for (let i = 0; i < 50 && source.calls.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    await stop();
  } finally {
    console.log = log;
  }
  assert.equal(source.calls.length, 1);
  assert.equal((await stored()).length, DISPLAY_CURRENCY_CODES.length);
});

test("the table keeps only currency codes other than USD, with positive rates", async () => {
  const refused = (error) => error.code === "23514";
  const insert = (currency, perUsd) =>
    env.pool.query("INSERT INTO exchange_rates (currency, per_usd, rate_date) VALUES ($1, $2, $3)", [currency, perUsd, daysFromNow(0)]);
  await assert.rejects(insert("USD", 1), refused, "USD");
  await assert.rejects(insert("idr", 16000), refused, "lower case");
  await assert.rejects(insert("RUPIAH", 16000), refused, "not a code");
  await assert.rejects(insert("IDR", 0), refused, "zero");
  await assert.rejects(insert("IDR", -5), refused, "negative");
  await insert("IDR", 16000);
  await assert.rejects(insert("IDR", 16100), (error) => error.code === "23505", "one row per currency");
});
