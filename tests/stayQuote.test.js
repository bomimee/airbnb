// PLAN P2-1: the price of a stay, as pure functions. PLAN P2-3: weekend
// nights and long-stay discounts. The cancellation policy a quote shows is in
// cancellation.test.js (P3-1). PLAN P3-6: the first night's charge.
import { test } from "node:test";
import assert from "node:assert/strict";
import { firstNightCharge, nightlyRate, stayQuote, villaFees } from "../lib/pricing.js";
import { addDays, nightsBetween, weekdayOf } from "../lib/dates.js";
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
    discount: null,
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
  assert.deepEqual(
    villaFees({ cleaning_fee: "42.50", tax_rate: "0.1100", currency: "USD", weekly_discount: "0.1000", monthly_discount: "0.2500" }),
    { currency: "USD", cleaningFee: 42.5, taxRate: 0.11, weeklyDiscount: 0.1, monthlyDiscount: 0.25 },
  );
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

// ── PLAN P2-3: weekend nights and long-stay discounts ──

test("weekdayOf reads the day of the week from the date string alone", () => {
  assert.deepEqual(
    ["2031-07-10", "2031-07-11", "2031-07-12", "2031-07-13", "2031-07-14"].map(weekdayOf),
    [4, 5, 6, 0, 1],
  );
  assert.throws(() => weekdayOf("2031-02-30"), TypeError);
});

test("a night's rate: a date rule, else the weekend price on Friday and Saturday nights, else the base price", () => {
  // 2031-07-10 is a Thursday.
  const nights = ["2031-07-10", "2031-07-11", "2031-07-12", "2031-07-13"];
  assert.deepEqual(nights.map((night) => nightlyRate(night, 100, [], 150)), [100, 150, 150, 100]);
  assert.deepEqual(nights.map((night) => nightlyRate(night, 100, [], null)), [100, 100, 100, 100], "no weekend price");
  assert.deepEqual(nights.map((night) => nightlyRate(night, 100, [])), [100, 100, 100, 100]);
  const rules = [{ start_date: "2031-07-12", end_date: "2031-07-13", price_per_night: "300.00" }];
  assert.deepEqual(nights.map((night) => nightlyRate(night, 100, rules, 150)), [100, 150, 300, 300], "a date rule beats the weekend price");
});

const discounted = { ...fees, weeklyDiscount: 0.1, monthlyDiscount: 0.2 };
const stayOf = (nights, price = 100, villaFeesAndDiscounts = discounted) =>
  stayQuote(flat(price), "2031-07-08", addDays("2031-07-08", nights), villaFeesAndDiscounts);

test("long stays get the villa's discount on the nights; tax is on the discounted nights; cleaning is not discounted", () => {
  const six = stayOf(6);
  assert.equal(six.discount, null, "6 nights: no discount");
  assert.deepEqual([six.nightlyTotal, six.serviceTax, six.totalAmount], [600, 72, 722]);

  const week = stayOf(7);
  assert.deepEqual(week.discount, { minNights: 7, rate: 0.1, amount: 70 });
  assert.equal(week.nightlyTotal, 700, "the nights before the discount");
  assert.equal(week.serviceTax, 76, "630 × 12% = 75.6");
  assert.equal(week.totalAmount, 700 - 70 + 50 + 76);

  const month = stayOf(28);
  assert.deepEqual(month.discount, { minNights: 28, rate: 0.2, amount: 560 });
  assert.equal(month.serviceTax, 269, "2240 × 12% = 268.8");
  assert.equal(month.totalAmount, 2800 - 560 + 50 + 269);
});

test("a long stay gets the larger discount it qualifies for, never both", () => {
  const weeklyBetter = stayOf(28, 100, { ...fees, weeklyDiscount: 0.15, monthlyDiscount: 0.1 });
  assert.deepEqual(weeklyBetter.discount, { minNights: 7, rate: 0.15, amount: 420 });
  assert.equal(weeklyBetter.totalAmount, 2800 - 420 + 50 + 286);
  const monthlyOnly = stayOf(10, 100, { ...fees, weeklyDiscount: 0, monthlyDiscount: 0.2 });
  assert.equal(monthlyOnly.discount, null, "10 nights do not reach the monthly discount");
  assert.equal(stayOf(30, 100, fees).discount, null, "a villa without discounts");
});

test("27 nights get the weekly discount, 28 the monthly; equal rates read as the monthly one", () => {
  assert.equal(stayOf(27).discount.minNights, 7);
  assert.equal(stayOf(28).discount.minNights, 28);
  const equal = stayOf(28, 100, { ...fees, weeklyDiscount: 0.1, monthlyDiscount: 0.1 });
  assert.deepEqual(equal.discount, { minNights: 28, rate: 0.1, amount: 280 });
});

test("tax is on the nights' price in cents: a half dollar of tax rounds up", () => {
  // 16 nights at 928.06 and 4 at 949.01 are 18,645.00, which floating point
  // adds up to 18,644.999…; 10% of it is 1,864.50, rounded up to 1,865.
  const start = "2031-07-08";
  const rateFor = (night) => (nightsBetween(start, night) < 4 ? 949.01 : 928.06);
  const quote = stayQuote(rateFor, start, addDays(start, 20), { currency: "USD", cleaningFee: 0, taxRate: 0.1 });
  assert.equal(quote.nightlyTotal, 18645);
  assert.equal(quote.serviceTax, 1865);
  assert.equal(quote.totalAmount, 20510);
});

test("discounts are rounded to cents", () => {
  const quote = stayOf(7, 99.99, { ...fees, weeklyDiscount: 0.125, monthlyDiscount: 0 });
  assert.equal(quote.nightlyTotal, 699.93);
  assert.deepEqual(quote.discount, { minNights: 7, rate: 0.125, amount: 87.49 }, "699.93 × 12.5% = 87.49125");
  assert.equal(quote.serviceTax, 73, "612.44 × 12% = 73.49");
  assert.equal(quote.totalAmount, 735.44);
});

test("the pricing form's weekend price and discounts", () => {
  const ok = (input) => checkInput(propertyPricingSchema, input);
  assert.deepEqual(ok({ weekendPrice: 220.5, weeklyDiscount: 0.1, monthlyDiscount: 0.125 }).data, {
    weekendPrice: 220.5,
    weeklyDiscount: 0.1,
    monthlyDiscount: 0.125,
  });
  assert.deepEqual(ok({ weekendPrice: null }).data, { weekendPrice: null }, "null: weekends at the base price");
  assert.deepEqual(ok({ weeklyDiscount: 0 }).data, { weeklyDiscount: 0 });
  assert.deepEqual(ok({ weeklyDiscount: 0.2, monthlyDiscount: 0.2 }).data, { weeklyDiscount: 0.2, monthlyDiscount: 0.2 }, "at most 20% (D12)");
  const refused = {
    weekendPrice: [0, -5, 100.001, 100001, "150"],
    weeklyDiscount: [-0.01, 0.2001, 0.21, 0.5, 1, 10, 0.12345, "0.1", null],
    monthlyDiscount: [-0.01, 0.25, 1, 20, null],
  };
  for (const [field, values] of Object.entries(refused)) {
    for (const value of values) {
      assert.match(ok({ [field]: value }).error ?? "", new RegExp(`^${field}: `), `${field} = ${value}`);
    }
  }
});

test("the first night's charge: its price with the stay's discount and tax shared by night price, in cents; the cleaning fee is not a night's (P3-6)", () => {
  // One night: all the nights and tax. 300 + 12% = 336; the 50 cleaning fee is not in it.
  assert.equal(firstNightCharge(stayQuote(flat(300), "2031-07-08", "2031-07-09", fees)), 336);
  // 3 × 180 + 65 tax (64.80 rounded) = 605 for the nights; a third is 201.666… → 201.67.
  assert.equal(firstNightCharge(stayQuote(flat(180), "2031-07-08", "2031-07-11", fees)), 201.67);
  // By price: the first night is half of 400 of nights, so half of 448.
  const rateFor = (night) => (night === "2031-07-08" ? 200 : 100);
  assert.equal(firstNightCharge(stayQuote(rateFor, "2031-07-08", "2031-07-11", fees)), 224);
  // A weekly discount of 10%: 700 − 70 = 630, + 76 tax = 706 for 7 nights; 100.857… → 100.86.
  const weekly = stayQuote(flat(100), "2031-07-08", "2031-07-15", { ...fees, weeklyDiscount: 0.1 });
  assert.equal(weekly.totalAmount, 756);
  assert.equal(firstNightCharge(weekly), 100.86);
  // Half a cent goes to the guest (#35): 8 × 100 − 5% = 760, + 91 tax = 851 for
  // 8 nights; an eighth is 106.375 → 106.37 kept, so the refund is a cent more.
  const tie = stayQuote(flat(100), "2031-07-08", "2031-07-16", { ...fees, weeklyDiscount: 0.05 });
  assert.equal(tie.totalAmount - tie.cleaningFee, 851);
  assert.equal(firstNightCharge(tie), 106.37);
  // Never more than the nights and tax paid, whatever the prices.
  for (const [price, nights] of [[99.99, 1], [1, 3], [12345.67, 30], [100000, 365]]) {
    const quote = stayQuote(flat(price), "2031-07-08", addDays("2031-07-08", nights), { ...fees, monthlyDiscount: 0.2 });
    const charge = firstNightCharge(quote);
    assert.ok(Number.isInteger(Math.round(charge * 100)) && Math.abs(charge * 100 - Math.round(charge * 100)) < 1e-6, `${charge} is whole cents`);
    assert.ok(charge > 0 && charge <= quote.totalAmount - quote.cleaningFee, `${price} × ${nights}: ${charge}`);
  }
});
