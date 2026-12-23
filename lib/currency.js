// Approximate prices in a guest's own currency (PLAN P7-3). Prices are set,
// shown and charged in US dollars (CLAUDE.md invariant 8); next to a USD price
// the site may add "≈ Rp 3,580,000" at a recent reference rate, so a guest
// has an idea of the cost. Only words: no quote, booking or payment reads
// these, and the guest pays the USD amount (their card issuer picks the rate).
// Shared by the server (the rates job and GET /api/exchange-rates) and the
// browser, so nothing here touches Node or the DOM.
import { addDays, isDateString } from "./dates.js";

export const PRICE_CURRENCY = "USD";

// 🔶 The currencies a guest may pick (PLAN P7-3 default: Bali's own and its
// main visitors'), in the order the picker lists them. The prefix is written
// before the amount; none is a bare "$", which reads as US dollars.
export const DISPLAY_CURRENCIES = [
  { code: "IDR", prefix: "Rp ", name: "Indonesian rupiah" },
  { code: "AUD", prefix: "A$", name: "Australian dollar" },
  { code: "NZD", prefix: "NZ$", name: "New Zealand dollar" },
  { code: "SGD", prefix: "S$", name: "Singapore dollar" },
  { code: "EUR", prefix: "€", name: "Euro" },
  { code: "GBP", prefix: "£", name: "British pound" },
  { code: "KRW", prefix: "₩", name: "South Korean won" },
  { code: "JPY", prefix: "JP¥", name: "Japanese yen" },
  { code: "CNY", prefix: "CN¥", name: "Chinese yuan" },
  { code: "INR", prefix: "₹", name: "Indian rupee" },
];
export const DISPLAY_CURRENCY_CODES = DISPLAY_CURRENCIES.map((currency) => currency.code);
export const isDisplayCurrency = (code) => DISPLAY_CURRENCY_CODES.includes(code);

// 🔶 A rate older than this is not shown. The reference rates are published
// on working days only, so over a long holiday the newest is a few days old.
export const RATE_MAX_AGE_DAYS = 7;
// The rates job asks the provider again this long after the last answer it
// kept (it runs every hour, so a failed ask is tried again within the hour).
export const RATE_REFRESH_HOURS = 6;
// A new rate more than this many times off the one kept (either way) is taken
// for the provider's mistake (a slipped decimal point) and not kept.
export const RATE_MAX_JUMP = 2;

export class ExchangeRateError extends Error {}

// A provider's answer for the latest rates, { amount: 1, base: "USD", date,
// rates: { CODE: per dollar } } (Frankfurter's form), as { rateDate, rates }
// with the display currencies it has. Anything wrong refuses the whole
// answer: a wrong rate shown to guests is worse than none. `today` is Bali's;
// the provider's day never runs ahead of it.
export const parseRateAnswer = (body, { today }) => {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ExchangeRateError("the answer is not an object");
  if (body.base !== PRICE_CURRENCY) throw new ExchangeRateError(`the rates are per ${body.base}, not per ${PRICE_CURRENCY}`);
  if (body.amount !== undefined && body.amount !== 1) throw new ExchangeRateError(`the rates are for ${body.amount} dollars`);
  if (!isDateString(body.date)) throw new ExchangeRateError(`the rates' day ${body.date} is not a date`);
  if (body.date > today) throw new ExchangeRateError(`the rates are for ${body.date}, after today (${today})`);
  if (!body.rates || typeof body.rates !== "object" || Array.isArray(body.rates)) throw new ExchangeRateError("the answer has no rates");
  const rates = {};
  for (const code of DISPLAY_CURRENCY_CODES) {
    if (!Object.hasOwn(body.rates, code)) continue;
    const rate = body.rates[code];
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) {
      throw new ExchangeRateError(`the ${code} rate ${rate} is not a positive number`);
    }
    rates[code] = rate;
  }
  if (Object.keys(rates).length === 0) throw new ExchangeRateError("the answer has none of the currencies asked for");
  return { rateDate: body.date, rates };
};

// The answer's rates that are believable next to the kept rows ({ currency,
// perUsd, rateDate }): a kept rate at most RATE_MAX_AGE_DAYS old on Bali's
// `today` is the yardstick, and a new one more than RATE_MAX_JUMP times off
// it is left out (`doubtful`). With no kept rate, or only an older one (no
// longer shown), any rate passes, so a real large move shows within a week.
export const plausibleRates = ({ rateDate, rates }, rows, today) => {
  const oldest = addDays(today, -RATE_MAX_AGE_DAYS);
  const kept = {};
  const doubtful = [];
  for (const [code, rate] of Object.entries(rates)) {
    const row = rows.find((candidate) => candidate.currency === code);
    const ratio = row && row.perUsd > 0 && row.rateDate >= oldest ? rate / row.perUsd : 1;
    if (ratio > RATE_MAX_JUMP || ratio < 1 / RATE_MAX_JUMP) doubtful.push(code);
    else kept[code] = rate;
  }
  return { rateDate, rates: kept, doubtful };
};

// What GET /api/exchange-rates gives guests from the kept rows
// ({ currency, perUsd, rateDate }): the display currencies whose rate is at
// most RATE_MAX_AGE_DAYS old on Bali's `today`, in the picker's order.
export const publicRates = (rows, today) => {
  const oldest = addDays(today, -RATE_MAX_AGE_DAYS);
  const rates = {};
  for (const code of DISPLAY_CURRENCY_CODES) {
    const row = rows.find((candidate) => candidate.currency === code);
    if (!row || !(row.perUsd > 0) || row.rateDate < oldest) continue;
    rates[code] = { perUsd: row.perUsd, rateDate: row.rateDate };
  }
  return { base: PRICE_CURRENCY, rates };
};

// Three significant figures in whole units (3,575,000 → 3,580,000; 352.4 →
// 352): the amount reads as the rough figure it is.
export const roundApprox = (value) => {
  if (!(value > 0)) return 0;
  const digits = Math.floor(Math.log10(value)) + 1;
  const step = 10 ** Math.max(0, digits - 3);
  return Math.round(value / step) * step;
};

// A USD amount in `currency` at the rate in `rates` (publicRates' form),
// rounded; null when there is nothing to show (USD itself, no rate, no amount).
export const approxAmount = (usdAmount, currency, rates) => {
  if (!isDisplayCurrency(currency)) return null;
  const rate = rates && Object.hasOwn(rates, currency) ? rates[currency]?.perUsd : undefined;
  const usd = Number(usdAmount);
  if (!(rate > 0) || !Number.isFinite(usd) || usd <= 0) return null;
  return roundApprox(usd * rate);
};

// "Rp 3,580,000", "A$352": the prefix and US-style digit groups (the site is
// in English).
export const formatApprox = (amount, currency) => {
  const { prefix } = DISPLAY_CURRENCIES.find((candidate) => candidate.code === currency);
  return `${prefix}${amount.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
};

// "≈ Rp 3,580,000", or null (see approxAmount).
export const approxText = (usdAmount, currency, rates) => {
  const amount = approxAmount(usdAmount, currency, rates);
  return amount === null ? null : `≈ ${formatApprox(amount, currency)}`;
};
