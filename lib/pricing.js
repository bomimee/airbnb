// Nightly rates and stay quotes. The public calendar, the host calendar
// (PLAN P2-4), the quote API, and the booking total all come from here, so
// what a guest sees is what they are charged (CLAUDE.md invariant 4). A night's rate, first match: a date rule
// (the host calendar's "가격 설정"), a season (PLAN P2-5, lib/seasons.js), the
// weekend price on a Friday or Saturday night, the base price. Long stays get
// the villa's discount on the nights (PLAN P2-3).
import { addDays, nightsBetween, weekdayOf } from "./dates.js";
import { seasonNightCents, seasonOn } from "./seasons.js";
import { MAX_STAY_NIGHTS } from "./validation.js";

// The nights a villa's weekend price applies to: the nights of Friday and
// Saturday (checking out Saturday or Sunday).
export const WEEKEND_NIGHTS = [5, 6];

// The date rule covering `night` (start_date .. end_date, both included), else
// the season pricing it, else `weekendPrice` on a weekend night when the villa
// has one, else the base price. A season's percentage adjusts that usual rate,
// so a weekend night in a +10% season is 10% above a usual weekend night. A
// fixed season prices a weekend night at its own weekend price when it has one
// (PLAN P2-9), whether or not the villa has a weekend price.
// pg returns NUMERIC as a string, hence Number().
// The price and where it comes from: { price, source: "rule" | "season" |
// "weekend" | "base", rule, season } (the host calendar shows it, PLAN P2-4).
export const nightlyRateDetail = (night, basePrice, rules, weekendPrice = null, seasons = []) => {
  const rule = rules.find((r) => r.start_date <= night && night <= r.end_date);
  if (rule) return { price: Number(rule.price_per_night), source: "rule", rule, season: null };
  const weekendNight = WEEKEND_NIGHTS.includes(weekdayOf(night));
  const weekend = weekendPrice !== null && weekendNight;
  const usual = weekend ? weekendPrice : basePrice;
  const season = seasonOn(seasons, night);
  if (season) {
    return { price: seasonNightCents(season, Math.round(usual * 100), weekendNight) / 100, source: "season", rule: null, season };
  }
  return { price: usual, source: weekend ? "weekend" : "base", rule: null, season: null };
};

// The price alone: what quotes and bookings charge for the night.
export const nightlyRate = (night, basePrice, rules, weekendPrice = null, seasons = []) =>
  nightlyRateDetail(night, basePrice, rules, weekendPrice, seasons).price;

// A villa's weekend price from its properties row: null (weekends at the base
// price) when it has none.
export const weekendPriceOf = (property) =>
  property.weekend_price === null || property.weekend_price === undefined ? null : Number(property.weekend_price);

// A villa's fees and long-stay discounts, read from its properties row (PLAN
// P2-1, P2-3). NUMERIC columns arrive as strings.
export const villaFees = (property) => ({
  currency: property.currency || "USD",
  cleaningFee: Number(property.cleaning_fee),
  taxRate: Number(property.tax_rate),
  weeklyDiscount: Number(property.weekly_discount ?? 0),
  monthlyDiscount: Number(property.monthly_discount ?? 0),
});

// Stays of at least this many nights get the villa's weekly or monthly
// discount (a fraction of the nights' price).
export const WEEKLY_DISCOUNT_NIGHTS = 7;
export const MONTHLY_DISCOUNT_NIGHTS = 28;

// The discount a stay of `nights` gets: the larger of the ones it qualifies
// for, never both. Null when none applies.
const longStayDiscount = (nights, weeklyDiscount, monthlyDiscount) => {
  const tiers = [
    { minNights: MONTHLY_DISCOUNT_NIGHTS, rate: monthlyDiscount },
    { minNights: WEEKLY_DISCOUNT_NIGHTS, rate: weeklyDiscount },
  ].filter((tier) => nights >= tier.minNights && tier.rate > 0);
  if (tiers.length === 0) return null;
  return tiers.reduce((best, tier) => (tier.rate > best.rate ? tier : best));
};

// Rounded to cents: a sum of prices with cents is not exact in floating point
// (99.99 × 3 = 299.96999999999997), and the total is compared with the stored
// NUMERIC when a hold is reused. Payments use integer cents
// (lib/payments/money.js); the booking total is still dollars (invariant 8).
const cents = (amount) => Math.round(amount * 100) / 100;

const badStay = (message) => Object.assign(new Error(message), { status: 400 });

// The price of the stay [checkInDate, checkOutDate), night by night, with the
// villa's fees. Callers check the villa's stay rules first (max_nights <= 365);
// the limit here keeps a caller that forgets from walking millions of nights.
// Tax is on the nights only (after a long-stay discount), in whole dollars (as
// since the first version). The discount is on the nights only, in cents; the
// cleaning fee is not discounted.
export const stayQuote = (
  rateFor,
  checkInDate,
  checkOutDate,
  { currency = "USD", cleaningFee, taxRate, weeklyDiscount = 0, monthlyDiscount = 0 },
) => {
  const nights = nightsBetween(checkInDate, checkOutDate);
  if (nights < 1) throw badStay("Check-out date must be after check-in date");
  if (nights > MAX_STAY_NIGHTS) throw badStay(`A stay may be at most ${MAX_STAY_NIGHTS} nights`);

  const nightly = [];
  let nightlyTotal = 0;
  for (let night = checkInDate; night < checkOutDate; night = addDays(night, 1)) {
    const price = rateFor(night);
    nightly.push({ date: night, price: cents(price) });
    nightlyTotal += price;
  }
  const tier = longStayDiscount(nights, weeklyDiscount, monthlyDiscount);
  // In integer cents: 699.93 × 12.5% = 87.49125 → 87.49.
  const discountAmount = tier ? Math.round(Math.round(nightlyTotal * 100) * tier.rate) / 100 : 0;
  const discountedNights = cents(nightlyTotal - discountAmount);
  const serviceTax = Math.round(discountedNights * taxRate);
  return {
    currency,
    nights,
    nightly,
    nightlyTotal: cents(nightlyTotal),
    cleaningFee: cents(cleaningFee),
    taxRate,
    discount: tier ? { minNights: tier.minNights, rate: tier.rate, amount: discountAmount } : null,
    serviceTax,
    totalAmount: cents(discountedNights + cleaningFee + serviceTax),
  };
};

// What the guest pays for the first night of `quote` (stayQuote), in its
// currency: the nights and their tax as paid (after any long-stay discount),
// shared out by night price; the cleaning fee is not a night's. A cancellation
// tier that keeps the first night keeps this (PLAN P3-6, D3). The quote shows
// it and the booking stores it, so both come from here. Whole cents, half a
// cent down; never more than the nights and tax paid.
export const firstNightCharge = (quote) => {
  const nightsCents = Math.round(quote.nightlyTotal * 100);
  const firstCents = Math.round(quote.nightly[0].price * 100);
  const paidForNights = Math.round(quote.totalAmount * 100) - Math.round(quote.cleaningFee * 100);
  if (!(nightsCents > 0) || !(paidForNights > 0)) return 0;
  // The nearest cent, half a cent down: the first night is kept from the
  // refund, so the half cent goes to the guest (as in #35). BigInt: 365 nights
  // of 100,000 USD times one night's cents is past 2^53.
  const share = (BigInt(paidForNights) * BigInt(firstCents) * 2n + BigInt(nightsCents) - 1n) / (2n * BigInt(nightsCents));
  return Number(share) / 100;
};
