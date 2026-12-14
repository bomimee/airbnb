// Nightly rates and stay quotes. The public calendar, the quote API, and the
// booking total all come from here, so what a guest sees is what they are
// charged (CLAUDE.md invariant 4). P2-3 adds seasons, weekend rates and their
// order.
import { addDays, nightsBetween } from "./dates.js";
import { MAX_STAY_NIGHTS } from "./validation.js";

// The date rule covering `night` (start_date .. end_date, both included), else
// the base price. pg returns NUMERIC as a string, hence Number().
export const nightlyRate = (night, basePrice, rules) => {
  const rule = rules.find((r) => r.start_date <= night && night <= r.end_date);
  return rule ? Number(rule.price_per_night) : basePrice;
};

// A villa's fees, read from its properties row (PLAN P2-1). NUMERIC columns
// arrive as strings.
export const villaFees = (property) => ({
  currency: property.currency || "USD",
  cleaningFee: Number(property.cleaning_fee),
  taxRate: Number(property.tax_rate),
});

// Rounded to cents: a sum of prices with cents is not exact in floating point
// (99.99 × 3 = 299.96999999999997), and the total is compared with the stored
// NUMERIC when a hold is reused. Payments use integer cents
// (lib/payments/money.js); the booking total is still dollars (invariant 8).
const cents = (amount) => Math.round(amount * 100) / 100;

const badStay = (message) => Object.assign(new Error(message), { status: 400 });

// The price of the stay [checkInDate, checkOutDate), night by night, with the
// villa's fees. Callers check the villa's stay rules first (max_nights <= 365);
// the limit here keeps a caller that forgets from walking millions of nights.
// Tax is on the nights only, in whole dollars (as since the first version).
export const stayQuote = (rateFor, checkInDate, checkOutDate, { currency = "USD", cleaningFee, taxRate }) => {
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
  const serviceTax = Math.round(nightlyTotal * taxRate);
  return {
    currency,
    nights,
    nightly,
    nightlyTotal: cents(nightlyTotal),
    cleaningFee: cents(cleaningFee),
    taxRate,
    serviceTax,
    totalAmount: cents(nightlyTotal + cleaningFee + serviceTax),
  };
};
