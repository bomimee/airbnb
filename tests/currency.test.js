// PLAN P7-3: approximate prices in a guest's own currency, next to the USD
// price (lib/currency.js), and the exchange rate sources behind them
// (lib/exchangeRates/). Prices stay set, shown and charged in USD (CLAUDE.md
// invariant 8); these only word a rough conversion. No test reaches the
// network: the Frankfurter source is given a stand-in fetch.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DISPLAY_CURRENCIES,
  DISPLAY_CURRENCY_CODES,
  ExchangeRateError,
  PRICE_CURRENCY,
  RATE_MAX_AGE_DAYS,
  RATE_MAX_JUMP,
  approxAmount,
  approxText,
  formatApprox,
  isDisplayCurrency,
  parseRateAnswer,
  plausibleRates,
  publicRates,
  roundApprox,
} from "../lib/currency.js";
import { FRANKFURTER_URL, createFrankfurterRates, exchangeRatesFromEnv } from "../lib/exchangeRates/frankfurter.js";
import { FAKE_RATES, createFakeExchangeRates } from "../lib/exchangeRates/fake.js";

const TODAY = "2026-12-23";

test("the display currencies: USD is the price currency, never one of them; each has a code and a prefix", () => {
  assert.equal(PRICE_CURRENCY, "USD");
  assert.ok(!DISPLAY_CURRENCY_CODES.includes("USD"));
  assert.ok(DISPLAY_CURRENCY_CODES.includes("IDR"), "the villas' own currency");
  assert.equal(new Set(DISPLAY_CURRENCY_CODES).size, DISPLAY_CURRENCY_CODES.length);
  for (const currency of DISPLAY_CURRENCIES) {
    assert.match(currency.code, /^[A-Z]{3}$/);
    assert.ok(currency.prefix.length > 0 && currency.name.length > 0, currency.code);
    assert.doesNotMatch(currency.prefix, /^\$/, `${currency.code}: a bare $ would read as US dollars`);
  }
  assert.equal(isDisplayCurrency("IDR"), true);
  assert.equal(isDisplayCurrency("USD"), false);
  assert.equal(isDisplayCurrency("idr"), false);
  assert.equal(isDisplayCurrency("__proto__"), false);
});

test("a rate answer: the currencies asked for, as numbers per US dollar, with the day they are for", () => {
  const body = { amount: 1.0, base: "USD", date: "2026-12-22", rates: { AUD: 1.5396, IDR: 18430, KRW: 1338.88, CHF: 0.79 } };
  assert.deepEqual(parseRateAnswer(body, { today: TODAY }), {
    rateDate: "2026-12-22",
    rates: { AUD: 1.5396, IDR: 18430, KRW: 1338.88 },
  });
  // Today's own rates (the provider's day ends before Bali's) are fine.
  assert.equal(parseRateAnswer({ ...body, date: TODAY }, { today: TODAY }).rateDate, TODAY);
  // Without `amount` the rates are still per one dollar.
  const { amount, ...noAmount } = body;
  assert.equal(amount, 1);
  assert.deepEqual(parseRateAnswer(noAmount, { today: TODAY }).rates.IDR, 18430);
});

test("a rate answer that is wrong anywhere is refused whole, so no wrong price is shown", () => {
  const good = { amount: 1, base: "USD", date: "2026-12-22", rates: { IDR: 18430, AUD: 1.54 } };
  const refused = (body, why) => assert.throws(() => parseRateAnswer(body, { today: TODAY }), ExchangeRateError, why);
  refused(null, "no answer");
  refused("rates", "not an object");
  refused({ ...good, base: "EUR" }, "rates per another currency");
  refused({ ...good, amount: 100 }, "rates for 100 dollars");
  refused({ ...good, date: "2026-12-24" }, "a day after today in Bali");
  refused({ ...good, date: "22/12/2026" }, "not a date");
  refused({ ...good, date: "2026-02-30" }, "no such day");
  refused({ ...good, rates: null }, "no rates");
  refused({ ...good, rates: [] }, "a list");
  refused({ ...good, rates: { CHF: 0.79 } }, "none of the currencies shown");
  refused({ ...good, rates: { IDR: 18430, AUD: 0 } }, "a zero rate");
  refused({ ...good, rates: { IDR: -1 } }, "a negative rate");
  refused({ ...good, rates: { IDR: "18430" } }, "a string");
  refused({ ...good, rates: { IDR: Number.POSITIVE_INFINITY } }, "not finite");
});

test("rates for guests: only the display currencies, in their order, and only while fresh (a week at most)", () => {
  assert.equal(RATE_MAX_AGE_DAYS, 7);
  const rows = [
    { currency: "KRW", perUsd: 1338.88, rateDate: "2026-12-22" },
    { currency: "IDR", perUsd: 18430, rateDate: "2026-12-16" }, // 7 days old: still shown
    { currency: "AUD", perUsd: 1.54, rateDate: "2026-12-15" }, // 8 days old: not
    { currency: "CHF", perUsd: 0.79, rateDate: "2026-12-22" }, // not a display currency
  ];
  const answer = publicRates(rows, TODAY);
  assert.deepEqual(answer, {
    base: "USD",
    rates: {
      IDR: { perUsd: 18430, rateDate: "2026-12-16" },
      KRW: { perUsd: 1338.88, rateDate: "2026-12-22" },
    },
  });
  assert.deepEqual(Object.keys(answer.rates), DISPLAY_CURRENCY_CODES.filter((code) => code in answer.rates), "list order");
  assert.deepEqual(publicRates([], TODAY), { base: "USD", rates: {} });
});

test("a new rate more than twice or under half the fresh one kept is left out; with none kept, or an old one, any passes", () => {
  assert.equal(RATE_MAX_JUMP, 2);
  const rows = [
    { currency: "IDR", perUsd: 16000, rateDate: "2026-12-22" },
    { currency: "KRW", perUsd: 1400, rateDate: "2026-12-16" }, // 7 days old: still the yardstick
    { currency: "AUD", perUsd: 1.5, rateDate: "2026-12-15" }, // 8 days old: no longer shown, so not
  ];
  const answer = { rateDate: "2026-12-23", rates: { IDR: 1.6, KRW: 2800, AUD: 15, SGD: 1.35, EUR: 0.9 } };
  assert.deepEqual(plausibleRates(answer, rows, TODAY), {
    rateDate: "2026-12-23",
    rates: { KRW: 2800, AUD: 15, SGD: 1.35, EUR: 0.9 },
    doubtful: ["IDR"],
  });
  assert.deepEqual(plausibleRates({ rateDate: TODAY, rates: { IDR: 32001, KRW: 699 } }, rows, TODAY).doubtful, ["IDR", "KRW"]);
  assert.deepEqual(plausibleRates({ rateDate: TODAY, rates: { IDR: 32000, KRW: 700 } }, rows, TODAY).doubtful, []);
  assert.deepEqual(plausibleRates({ rateDate: TODAY, rates: { IDR: 18430 } }, [], TODAY), { rateDate: TODAY, rates: { IDR: 18430 }, doubtful: [] });
});

test("approximate amounts: three significant figures, in whole units, so they read as rough", () => {
  assert.equal(roundApprox(3_575_000), 3_580_000);
  assert.equal(roundApprox(319_000.4), 319_000);
  assert.equal(roundApprox(352.4), 352);
  assert.equal(roundApprox(45.3), 45);
  assert.equal(roundApprox(999.6), 1000);
  assert.equal(roundApprox(1000), 1000);
  assert.equal(roundApprox(99_999.99), 100_000);
  assert.equal(roundApprox(1234.5), 1230);
  assert.equal(roundApprox(1235), 1240);
});

test("an approximate price: the USD amount at the guest's rate, rounded; none without a rate or an amount", () => {
  const rates = { IDR: { perUsd: 16250, rateDate: "2026-12-22" }, KRW: { perUsd: 1450, rateDate: "2026-12-22" } };
  assert.equal(approxAmount(220, "IDR", rates), 3_580_000);
  assert.equal(approxAmount("1449.50", "KRW", rates), 2_100_000);
  assert.equal(approxAmount(220, "AUD", rates), null, "no rate for it");
  assert.equal(approxAmount(220, "USD", rates), null, "USD is shown as it is");
  assert.equal(approxAmount(220, "IDR", {}), null);
  assert.equal(approxAmount(220, "IDR", undefined), null);
  assert.equal(approxAmount(0, "IDR", rates), null);
  assert.equal(approxAmount(null, "IDR", rates), null);
  assert.equal(approxAmount("abc", "IDR", rates), null);
  assert.equal(approxAmount(220, "toString", rates), null, "only a display currency");
});

test("approximate prices are worded with the currency's prefix and US-style digit groups", () => {
  assert.equal(formatApprox(3_580_000, "IDR"), "Rp 3,580,000");
  assert.equal(formatApprox(352, "AUD"), "A$352");
  assert.equal(formatApprox(319_000, "KRW"), "₩319,000");
  assert.equal(formatApprox(202, "EUR"), "€202");
  const rates = { IDR: { perUsd: 16250, rateDate: "2026-12-22" } };
  assert.equal(approxText(220, "IDR", rates), "≈ Rp 3,580,000");
  assert.equal(approxText(220, "USD", rates), null);
  assert.equal(approxText(220, "AUD", rates), null);
});

test("the Frankfurter source asks for every rate per US dollar and keeps the display currencies", async () => {
  const asked = [];
  const fetchImpl = async (url, options) => {
    asked.push({ url, options });
    return new Response(JSON.stringify({ amount: 1.0, base: "USD", date: "2026-12-22", rates: { AUD: 1.5396, CHF: 0.79, IDR: 18430 } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const source = createFrankfurterRates({ fetchImpl });
  assert.equal(source.provider, "frankfurter");
  assert.deepEqual(await source.latest({ today: TODAY }), { rateDate: "2026-12-22", rates: { AUD: 1.5396, IDR: 18430 } });
  assert.equal(asked.length, 1);
  const url = new URL(asked[0].url);
  assert.equal(`${url.origin}${url.pathname}`, FRANKFURTER_URL);
  assert.equal(url.searchParams.get("base"), "USD");
  // Named currencies would make the whole call fail once one is no longer published.
  assert.equal(url.searchParams.get("symbols"), null);
  assert.ok(asked[0].options.signal instanceof AbortSignal, "the call has a time limit");
});

test("the Frankfurter source fails with ExchangeRateError when the call or its answer goes wrong", async () => {
  const answering = (body, status = 200) => async () => new Response(body, { status });
  const fails = async (fetchImpl, why) =>
    assert.rejects(createFrankfurterRates({ fetchImpl }).latest({ today: TODAY }), ExchangeRateError, why);
  await fails(async () => {
    throw new TypeError("fetch failed");
  }, "no connection");
  await fails(answering('{"message":"not found"}', 404), "an error status");
  await fails(answering("<html>"), "not JSON");
  await fails(answering(JSON.stringify({ base: "USD", date: "2026-12-22", rates: {} })), "no rates");
  await fails(answering(`{"base":"USD","date":"2026-12-22","rates":{"IDR":1},"pad":"${"x".repeat(70_000)}"}`), "too long");
});

test("the source is Frankfurter unless FX_RATES=off", () => {
  assert.equal(exchangeRatesFromEnv({}).provider, "frankfurter");
  assert.equal(exchangeRatesFromEnv({ FX_RATES: "" }).provider, "frankfurter");
  assert.equal(exchangeRatesFromEnv({ FX_RATES: "off" }), null);
  assert.equal(exchangeRatesFromEnv({ FX_RATES: " OFF " }), null);
});

test("the stand-in source answers fixed rates for today, or what a test asks for next", async () => {
  const fake = createFakeExchangeRates();
  assert.deepEqual(await fake.latest({ today: TODAY }), parseRateAnswer({ base: "USD", date: TODAY, rates: FAKE_RATES }, { today: TODAY }));
  fake.nextAnswer({ rateDate: "2026-12-20", rates: { IDR: 17000 } });
  assert.deepEqual(await fake.latest({ today: TODAY }), { rateDate: "2026-12-20", rates: { IDR: 17000 } });
  fake.nextAnswer({ error: "test: down" });
  await assert.rejects(fake.latest({ today: TODAY }), ExchangeRateError);
  assert.equal(fake.calls.length, 3);
  for (const code of DISPLAY_CURRENCY_CODES) assert.ok(FAKE_RATES[code] > 0, `${code} has a stand-in rate`);
});
