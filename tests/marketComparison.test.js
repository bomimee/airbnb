// PLAN P2-6: comparing a villa's standing prices with listings like it that
// the host typed in (D13). Pure functions, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isStale,
  marketReport,
  ourMarketValues,
  platformOf,
  stayAverage,
  STALE_AFTER_DAYS,
} from "../lib/marketComparison.js";
import { checkInput, competitorListingSchema } from "../lib/validation.js";
import { addDays, todayInVillaTz } from "../lib/dates.js";

const TODAY = "2026-12-14";

const listing = (overrides = {}) => ({
  id: 1,
  url: "https://www.airbnb.com/rooms/1",
  name: "Villa",
  bedrooms: 3,
  baths: null,
  maxGuests: null,
  privatePool: null,
  area: "",
  weekdayPrice: 200,
  weekendPrice: null,
  weeklyDiscount: 0,
  monthlyDiscount: 0,
  cleaningFee: null,
  checkedOn: TODAY,
  note: "",
  ...overrides,
});

const OURS = {
  bedrooms: 3,
  weekdayPrice: 180,
  weekendPrice: 220,
  weeklyDiscount: 0.1,
  monthlyDiscount: 0.2,
  cleaningFee: 50,
};

const rowOf = (report, key) => report.comparison.rows.find((row) => row.key === key);

test("a 7-night stay has 2 weekend nights and a 28-night stay 8; the average is after the discount, in cents", () => {
  const prices = { weekdayPrice: 180, weekendPrice: 220, weeklyDiscount: 0.1, monthlyDiscount: 0.2 };
  // (5 × 180 + 2 × 220) × 0.9 / 7 = 172.2857…
  assert.equal(stayAverage(prices, 7), 172.29);
  // (20 × 180 + 8 × 220) × 0.8 / 28 = 153.1428…
  assert.equal(stayAverage(prices, 28), 153.14);
  // No weekend price: every night at the weekday price.
  assert.equal(stayAverage({ ...prices, weekendPrice: null, weeklyDiscount: 0 }, 7), 180);
  // 28 nights take the larger of the two discounts, as a booking does.
  assert.equal(stayAverage({ ...prices, weeklyDiscount: 0.25, monthlyDiscount: 0.1 }, 28), stayAverage({ ...prices, monthlyDiscount: 0.25 }, 28));
  // Cents: (5 × 99.99 + 2 × 100.01) / 7 = 99.9957…
  assert.equal(stayAverage({ weekdayPrice: 99.99, weekendPrice: 100.01, weeklyDiscount: 0, monthlyDiscount: 0 }, 7), 100);
  assert.throws(() => stayAverage(prices, 10), /whole weeks/);
});

test("only listings with the villa's bedroom count are compared; medians, ranges and differences", () => {
  const report = marketReport({
    ours: OURS,
    today: TODAY,
    listings: [
      listing({ id: 1, weekdayPrice: 200, weekendPrice: 250, weeklyDiscount: 0.1, monthlyDiscount: 0.25, cleaningFee: 60 }),
      listing({ id: 2, weekdayPrice: 160 }),
      listing({ id: 3, weekdayPrice: 240, weekendPrice: 300, weeklyDiscount: 0.15, monthlyDiscount: 0.3, cleaningFee: 40 }),
      listing({ id: 4, bedrooms: 2, weekdayPrice: 120, cleaningFee: 10 }),
    ],
  });
  const { comparison } = report;
  assert.equal(comparison.bedrooms, 3);
  assert.equal(comparison.similarCount, 3);
  assert.equal(comparison.otherCount, 1);
  assert.deepEqual(report.listings.map((l) => l.similar), [true, true, true, false]);

  assert.deepEqual(
    comparison.rows.map((row) => row.key),
    ["weekdayPrice", "weekendPrice", "weekStayAverage", "monthStayAverage", "weeklyDiscount", "monthlyDiscount", "cleaningFee"],
  );
  assert.deepEqual(rowOf(report, "weekdayPrice"), {
    key: "weekdayPrice", unit: "usd", ours: 180, median: 200, min: 160, max: 240, count: 3, difference: -10,
  });
  // A listing with no weekend price charges its weekday price on weekends.
  assert.deepEqual(rowOf(report, "weekendPrice"), {
    key: "weekendPrice", unit: "usd", ours: 220, median: 250, min: 160, max: 300, count: 3, difference: -12,
  });
  // 192.86, 160, 218.57; ours 172.29 is 10.7% under the median.
  assert.deepEqual(rowOf(report, "weekStayAverage"), {
    key: "weekStayAverage", unit: "usd", ours: 172.29, median: 192.86, min: 160, max: 218.57, count: 3, difference: -10.7,
  });
  // 160.71, 160, 180; ours 153.14.
  assert.deepEqual(rowOf(report, "monthStayAverage"), {
    key: "monthStayAverage", unit: "usd", ours: 153.14, median: 160.71, min: 160, max: 180, count: 3, difference: -4.7,
  });
  // Discounts differ in percentage points.
  assert.deepEqual(rowOf(report, "weeklyDiscount"), {
    key: "weeklyDiscount", unit: "fraction", ours: 0.1, median: 0.1, min: 0, max: 0.15, count: 3, difference: 0,
  });
  assert.deepEqual(rowOf(report, "monthlyDiscount"), {
    key: "monthlyDiscount", unit: "fraction", ours: 0.2, median: 0.25, min: 0, max: 0.3, count: 3, difference: -5,
  });
  // Cleaning fees only where recorded; the 2-bedroom's is not counted.
  assert.deepEqual(rowOf(report, "cleaningFee"), {
    key: "cleaningFee", unit: "usd", ours: 50, median: 50, min: 40, max: 60, count: 2, difference: 0,
  });
});

test("an even count takes the middle two, rounded to cents; no listings or a zero median give no difference", () => {
  const two = marketReport({
    ours: OURS,
    today: TODAY,
    listings: [listing({ id: 1, weekdayPrice: 100.01, cleaningFee: 0 }), listing({ id: 2, weekdayPrice: 100.02, cleaningFee: 0 })],
  });
  assert.equal(rowOf(two, "weekdayPrice").median, 100.02); // 100.015 rounds up
  assert.equal(rowOf(two, "weekdayPrice").difference, 80);
  assert.equal(rowOf(two, "cleaningFee").median, 0);
  assert.equal(rowOf(two, "cleaningFee").difference, null);

  const none = marketReport({ ours: OURS, today: TODAY, listings: [listing({ bedrooms: 4 })] });
  assert.equal(none.comparison.similarCount, 0);
  for (const row of none.comparison.rows) {
    assert.deepEqual([row.median, row.min, row.max, row.count, row.difference], [null, null, null, 0, null], row.key);
  }
  // Our weekend price is the base price when the villa has none.
  assert.equal(rowOf(marketReport({ ours: { ...OURS, weekendPrice: null }, today: TODAY, listings: [] }), "weekendPrice").ours, 180);
});

test(`a listing checked more than ${STALE_AFTER_DAYS} days ago is stale; it still counts, and the report says how many`, () => {
  assert.equal(isStale(addDays(TODAY, -STALE_AFTER_DAYS), TODAY), false);
  assert.equal(isStale(addDays(TODAY, -STALE_AFTER_DAYS - 1), TODAY), true);
  const report = marketReport({
    ours: OURS,
    today: TODAY,
    listings: [
      listing({ id: 1, checkedOn: addDays(TODAY, -61) }),
      listing({ id: 2 }),
      listing({ id: 3, bedrooms: 2, checkedOn: addDays(TODAY, -200) }),
    ],
  });
  assert.deepEqual(report.listings.map((l) => l.stale), [true, false, true]);
  assert.equal(report.comparison.staleCount, 1, "only compared listings count");
  assert.equal(rowOf(report, "weekdayPrice").count, 2);
});

test("the channel is read from the link's host", () => {
  assert.equal(platformOf("https://www.airbnb.com/rooms/123?check_in=2027-01-02"), "Airbnb");
  assert.equal(platformOf("https://www.airbnb.co.kr/rooms/123"), "Airbnb");
  assert.equal(platformOf("https://airbnb.co.id/rooms/123"), "Airbnb");
  assert.equal(platformOf("https://www.booking.com/hotel/id/villa.html"), "Booking.com");
  assert.equal(platformOf("https://m.agoda.com/villa/hotel/bali-id.html"), "Agoda");
  assert.equal(platformOf("https://www.vrbo.com/123"), "Vrbo");
  assert.equal(platformOf("https://www.traveloka.com/en-id/hotel/x"), "Traveloka");
  assert.equal(platformOf("https://www.expedia.com/x"), "Expedia");
  assert.equal(platformOf("https://www.villa-example.com/rooms"), "villa-example.com");
  assert.equal(platformOf("https://notairbnb.com/x"), "notairbnb.com");
});

test("our values come from the properties row; the bedroom count the host edits (villa_configs) comes first", () => {
  const property = {
    bedrooms: 1,
    price_per_night: "180.00",
    weekend_price: null,
    weekly_discount: "0.1000",
    monthly_discount: "0.0000",
    cleaning_fee: "50.00",
    tax_rate: "0.1200",
  };
  assert.deepEqual(ourMarketValues(property, { bedrooms: 3 }), {
    bedrooms: 3,
    weekdayPrice: 180,
    weekendPrice: null,
    weeklyDiscount: 0.1,
    monthlyDiscount: 0,
    cleaningFee: 50,
  });
  assert.equal(ourMarketValues(property, { bedrooms: "4" }).bedrooms, 4);
  assert.equal(ourMarketValues({ ...property, weekend_price: "220.00" }, null).weekendPrice, 220);
  for (const config of [null, {}, { bedrooms: 0 }, { bedrooms: "two" }, { bedrooms: 2.5 }]) {
    assert.equal(ourMarketValues(property, config).bedrooms, 1, JSON.stringify(config));
  }
});

test("the listing form: required fields, defaults for the optional ones, and what is refused", () => {
  const valid = {
    url: "  https://www.airbnb.com/rooms/123  ",
    name: " Villa Kayu ",
    bedrooms: 3,
    weekdayPrice: 210.5,
  };
  const { data } = checkInput(competitorListingSchema, valid);
  assert.deepEqual(data, {
    url: "https://www.airbnb.com/rooms/123",
    name: "Villa Kayu",
    bedrooms: 3,
    baths: null,
    maxGuests: null,
    privatePool: null,
    area: "",
    weekdayPrice: 210.5,
    weekendPrice: null,
    weeklyDiscount: 0,
    monthlyDiscount: 0,
    cleaningFee: null,
    checkedOn: todayInVillaTz(),
    note: "",
  });
  const full = {
    ...valid,
    baths: 2.5,
    maxGuests: 6,
    privatePool: true,
    area: "Canggu",
    weekendPrice: 250,
    weeklyDiscount: 0.3,
    monthlyDiscount: 0.45,
    cleaningFee: 0,
    checkedOn: addDays(todayInVillaTz(), -3),
    note: "Seen with 2 adults",
  };
  assert.equal(checkInput(competitorListingSchema, full).error, undefined);

  const refused = [
    [{ url: "javascript:alert(1)" }, /^url: /],
    [{ url: "ftp://example.com/x" }, /^url: /],
    [{ url: "www.airbnb.com/rooms/1" }, /^url: /],
    [{ url: "https://user:secret@example.com/x" }, /^url: /],
    [{ url: `https://example.com/${"x".repeat(2000)}` }, /^url: /],
    [{ name: "  " }, /^name: /],
    [{ name: "x".repeat(81) }, /^name: /],
    [{ bedrooms: 0 }, /^bedrooms: /],
    [{ bedrooms: 2.5 }, /^bedrooms: /],
    [{ bedrooms: 21 }, /^bedrooms: /],
    [{ baths: 0 }, /^baths: /],
    [{ baths: 2.25 }, /^baths: /],
    [{ maxGuests: 0 }, /^maxGuests: /],
    [{ privatePool: "yes" }, /^privatePool: /],
    [{ area: "x".repeat(61) }, /^area: /],
    [{ weekdayPrice: 0.99 }, /^weekdayPrice: /],
    [{ weekdayPrice: 12.345 }, /^weekdayPrice: /],
    [{ weekdayPrice: "200" }, /^weekdayPrice: /],
    [{ weekendPrice: 0 }, /^weekendPrice: /],
    [{ weeklyDiscount: 1 }, /^weeklyDiscount: /],
    [{ monthlyDiscount: -0.1 }, /^monthlyDiscount: /],
    [{ cleaningFee: -1 }, /^cleaningFee: /],
    [{ checkedOn: addDays(todayInVillaTz(), 1) }, /^checkedOn: .*future/],
    [{ checkedOn: "2031-02-30" }, /^checkedOn: /],
    [{ checkedOn: "today" }, /^checkedOn: /],
    [{ note: "x".repeat(501) }, /^note: /],
  ];
  for (const [change, message] of refused) {
    const { error } = checkInput(competitorListingSchema, { ...valid, ...change });
    assert.match(error ?? "", message, JSON.stringify(change).slice(0, 80));
  }
  for (const missing of ["url", "name", "bedrooms", "weekdayPrice"]) {
    const input = { ...valid };
    delete input[missing];
    assert.match(checkInput(competitorListingSchema, input).error ?? "", new RegExp(`^${missing}: `), missing);
  }
});
