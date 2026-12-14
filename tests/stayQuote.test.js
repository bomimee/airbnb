// PLAN P2-1: the price of a stay and the cancellation policy a quote shows,
// as pure functions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { stayQuote, villaFees } from "../lib/pricing.js";
import { CANCELLATION_TIERS, cancellationPolicyFor, refundRateFor } from "../lib/cancellation.js";
import { addDays, nightsBetween } from "../lib/dates.js";
import { checkInput, propertyPricingSchema } from "../lib/validation.js";

const flat = (price) => () => price;
const fees = { currency: "USD", cleaningFee: 50, taxRate: 0.12 };

test("a quote lists each night, then the fees and the total", () => {
  const rateFor = (night) => (night === "2031-07-09" ? 300 : 100);
  const quote = stayQuote(rateFor, "2031-07-08", "2031-07-11", fees);
  assert.deepEqual(quote, {
    currency: "USD",
    nights: 3,
    nightly: [
      { date: "2031-07-08", price: 100 },
      { date: "2031-07-09", price: 300 },
      { date: "2031-07-10", price: 100 },
    ],
    nightlyTotal: 500,
    cleaningFee: 50,
    taxRate: 0.12,
    serviceTax: 60,
    totalAmount: 610,
  });
});

test("the villa's own fees are used; tax is on the nights, in whole dollars", () => {
  const quote = stayQuote(flat(99.99), "2031-07-08", "2031-07-11", { currency: "USD", cleaningFee: 35.5, taxRate: 0.105 });
  assert.equal(quote.nightlyTotal, 299.97, "cents survive floating point");
  assert.equal(quote.cleaningFee, 35.5);
  assert.equal(quote.serviceTax, 31, "299.97 × 10.5% = 31.49685, rounded to whole dollars");
  assert.equal(quote.totalAmount, 366.47);
  const untaxed = stayQuote(flat(100), "2031-07-08", "2031-07-09", { currency: "USD", cleaningFee: 0, taxRate: 0 });
  assert.equal(untaxed.serviceTax, 0);
  assert.equal(untaxed.totalAmount, 100);
});

test("a quote refuses an empty or over-long stay", () => {
  assert.throws(() => stayQuote(flat(100), "2031-07-08", "2031-07-08", fees), (error) => error.status === 400);
  assert.throws(() => stayQuote(flat(100), "2031-07-09", "2031-07-08", fees), (error) => error.status === 400);
  assert.throws(() => stayQuote(flat(100), "2031-07-08", addDays("2031-07-08", 366), fees), /at most 365 nights/);
  assert.equal(stayQuote(flat(1), "2031-07-08", addDays("2031-07-08", 365), fees).nights, 365);
});

test("villaFees reads the NUMERIC strings of a properties row", () => {
  assert.deepEqual(villaFees({ cleaning_fee: "42.50", tax_rate: "0.1100", currency: "USD" }), {
    currency: "USD",
    cleaningFee: 42.5,
    taxRate: 0.11,
  });
});

test("refunds by days before check-in: more than 7 all, 2 to 7 half, later nothing", () => {
  assert.deepEqual(
    [30, 8, 7, 2, 1, 0, -1].map(refundRateFor),
    [1, 1, 0.5, 0.5, 0, 0, 0],
  );
});

test("the policy a quote shows gives the refund a cancellation on each day gets", () => {
  const checkIn = "2031-07-08";
  for (let daysAhead = -2; daysAhead <= 20; daysAhead++) {
    const today = addDays(checkIn, -daysAhead);
    const policy = cancellationPolicyFor(checkIn, today);
    for (const tier of policy.tiers) assert.ok(tier.cancelBy >= today, "no tier whose day has passed");
    const shown = policy.tiers.find((tier) => today <= tier.cancelBy)?.refundRate ?? policy.afterLastTier;
    assert.equal(shown, refundRateFor(nightsBetween(today, checkIn)), `cancelling ${daysAhead} days ahead`);
  }
  assert.deepEqual(cancellationPolicyFor(checkIn, "2031-06-01"), {
    tiers: [
      { cancelBy: "2031-06-30", refundRate: 1 },
      { cancelBy: "2031-07-06", refundRate: 0.5 },
    ],
    afterLastTier: 0,
  });
  assert.equal(CANCELLATION_TIERS.length, 2);
});

test("the pricing form's fields: amounts in cents, a tax fraction, whole-number rules", () => {
  const ok = (input) => checkInput(propertyPricingSchema, input);
  assert.deepEqual(ok({ pricePerNight: 180.5, cleaningFee: 0, taxRate: 0.105 }).data, {
    pricePerNight: 180.5,
    cleaningFee: 0,
    taxRate: 0.105,
  });
  assert.deepEqual(ok({ capacity: 6, minNights: 2, maxNights: 14, bookingWindowMonths: 12 }).data, {
    capacity: 6,
    minNights: 2,
    maxNights: 14,
    bookingWindowMonths: 12,
  });
  assert.deepEqual(ok({ pricePerNight: 19.99 }).data, { pricePerNight: 19.99 }, "19.99 × 100 is not exact in floating point");
  const refused = {
    pricePerNight: [0, -5, 100.001, 100001, "150", null],
    cleaningFee: [-1, 0.005, "50"],
    taxRate: [-0.01, 1, 12, 0.12345],
    capacity: [0, 2.5, 101],
    minNights: [0, 366, 1.5],
    maxNights: [0, 366],
    bookingWindowMonths: [0, 37],
  };
  for (const [field, values] of Object.entries(refused)) {
    for (const value of values) {
      assert.match(ok({ [field]: value }).error ?? "", new RegExp(`^${field}: `), `${field} = ${value}`);
    }
  }
  assert.equal(ok({}).error, "nothing to change");
  assert.equal(ok({ currency: "EUR" }).error, "nothing to change", "the currency is not the host's to change");
  assert.equal(ok({ minNights: 5, maxNights: 4 }).error, "minNights: must not be more than maxNights");
});
