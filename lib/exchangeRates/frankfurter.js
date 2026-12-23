// Where the rates for approximate prices come from (PLAN P7-3): Frankfurter
// (frankfurter.dev), a free service with no key that gives the European
// Central Bank's reference rates, published on working days around 16:00 CET.
// Its v1 API keeps to that one source. Only the rates job calls it, at most
// every RATE_REFRESH_HOURS; nothing about guests or bookings is sent. Tests
// use ./fake.js.
import { ExchangeRateError, PRICE_CURRENCY, parseRateAnswer } from "../currency.js";

export const FRANKFURTER_URL = "https://api.frankfurter.dev/v1/latest";
const TIMEOUT_MS = 15_000;
// The answer is about a kilobyte; anything this long is not it.
const MAX_ANSWER_CHARS = 64 * 1024;

export const createFrankfurterRates = ({ fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) => ({
  provider: "frankfurter",
  // { rateDate, rates: { CODE: per dollar } } for the display currencies
  // (lib/currency.js parseRateAnswer); throws ExchangeRateError. Every rate
  // is asked for (about 30): naming currencies makes the whole call fail
  // (404) once one of them is no longer published.
  latest: async ({ today }) => {
    const url = `${FRANKFURTER_URL}?base=${PRICE_CURRENCY}`;
    let response;
    let text;
    try {
      response = await fetchImpl(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
      text = await response.text();
    } catch (error) {
      throw new ExchangeRateError(`could not reach Frankfurter: ${error.message}`);
    }
    if (!response.ok) throw new ExchangeRateError(`Frankfurter answered ${response.status}`);
    if (text.length > MAX_ANSWER_CHARS) throw new ExchangeRateError("Frankfurter's answer is too long");
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new ExchangeRateError("Frankfurter's answer is not JSON");
    }
    return parseRateAnswer(body, { today });
  },
});

// The server's source: Frankfurter, unless FX_RATES=off (then no rates are
// fetched, and the site shows USD prices only). Tests set it off.
export const exchangeRatesFromEnv = (env) =>
  String(env.FX_RATES ?? "").trim().toLowerCase() === "off" ? null : createFrankfurterRates();
