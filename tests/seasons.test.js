// PLAN P2-5: seasons as pure functions. A season prices the nights from its
// start to its end day, both included, for one year or every year, at a fixed
// price or the night's usual rate adjusted by a percentage. Order of a night's
// rate: date rule > season > weekend price > base price.
import { test } from "node:test";
import assert from "node:assert/strict";
import { minNightsOn, seasonCovers, seasonNightCents, seasonOn, seasonsShareANight } from "../lib/seasons.js";
import { nightlyRate, stayQuote } from "../lib/pricing.js";
import { stayRuleError, stayRulesOn } from "../lib/stayRules.js";
import { checkInput, seasonEditSchema, seasonSchema } from "../lib/validation.js";
import { addDays, todayInVillaTz } from "../lib/dates.js";

// Rows as db.js returns them: dates as text, NUMERIC as strings.
const season = ({ start, end, yearly = false, price = null, weekendPrice = null, rate = null, minNights = null, id = "1" }) => ({
  id,
  name: "Season",
  start_date: start,
  end_date: end,
  yearly,
  price_per_night: price === null ? null : price.toFixed(2),
  weekend_price: weekendPrice === null ? null : weekendPrice.toFixed(2),
  adjust_rate: rate === null ? null : rate.toFixed(4),
  min_nights: minNights,
});

test("a season covers its start and end day; a yearly one the same days every year, also past New Year", () => {
  const once = season({ start: "2031-07-10", end: "2031-07-12", price: 300 });
  assert.deepEqual(
    ["2031-07-09", "2031-07-10", "2031-07-12", "2031-07-13", "2032-07-10"].map((night) => seasonCovers(once, night)),
    [false, true, true, false, false],
  );
  const summer = season({ start: "2026-07-01", end: "2026-08-31", yearly: true, rate: 0.2 });
  assert.deepEqual(
    ["2031-06-30", "2031-07-01", "2031-08-31", "2031-09-01", "2040-07-15"].map((night) => seasonCovers(summer, night)),
    [false, true, true, false, true],
  );
  const holidays = season({ start: "2026-12-20", end: "2027-01-05", yearly: true, price: 500 });
  assert.deepEqual(
    ["2031-12-19", "2031-12-20", "2031-12-31", "2032-01-01", "2032-01-05", "2032-01-06", "2032-06-01"].map((night) =>
      seasonCovers(holidays, night),
    ),
    [false, true, true, true, true, false, false],
  );
  // February 29 falls inside a yearly season that spans it.
  const february = season({ start: "2026-02-20", end: "2026-03-05", yearly: true, rate: 0 });
  assert.equal(seasonCovers(february, "2028-02-29"), true);
  assert.equal(seasonCovers(february, "2027-02-28"), true);
});

test("February 29 counts as February 28 for a yearly season", () => {
  const winter = season({ id: "1", start: "2026-12-15", end: "2027-02-28", yearly: true, rate: 0.3 });
  const spring = season({ id: "2", start: "2027-03-01", end: "2027-03-31", yearly: true, rate: 0.1 });
  assert.equal(seasonCovers(winter, "2028-02-29"), true, "a season ending with February covers it");
  assert.equal(seasonCovers(spring, "2028-02-29"), false);
  assert.equal(seasonOn([spring, winter], "2028-02-29").id, "1");
  assert.equal(nightlyRate("2028-02-29", 100, [], null, [winter, spring]), 130);
  const early = season({ start: "2026-01-01", end: "2026-02-28", yearly: true, rate: 0 });
  const rest = season({ start: "2026-03-01", end: "2026-12-31", yearly: true, rate: 0 });
  assert.equal(seasonsShareANight(early, rest), false, "a year split at March 1 leaves no night to both");
  assert.equal(seasonCovers(season({ start: "2026-01-01", end: "2026-02-27", yearly: true, rate: 0 }), "2028-02-29"), false);
  // A one-year season covers February 29 only by its dates.
  assert.equal(seasonCovers(season({ start: "2028-02-01", end: "2028-02-28", price: 100 }), "2028-02-29"), false);
});

test("a season for one year wins over a yearly one on the nights they share", () => {
  const high = season({ id: "1", start: "2026-12-01", end: "2027-01-31", yearly: true, rate: 0.3 });
  const christmas = season({ id: "2", start: "2031-12-24", end: "2031-12-26", price: 900 });
  const seasons = [high, christmas];
  assert.equal(seasonOn(seasons, "2031-12-23").id, "1");
  assert.equal(seasonOn(seasons, "2031-12-24").id, "2");
  assert.equal(seasonOn(seasons, "2032-12-24").id, "1", "the one-year season is over");
  assert.equal(seasonOn(seasons, "2031-11-30"), null);
  assert.equal(seasonOn([], "2031-12-24"), null);
});

test("seasons share a night: one-year ones by their dates, yearly ones by month and day, and the two kinds", () => {
  const once = (start, end) => season({ start, end, price: 100 });
  const yearly = (start, end) => season({ start, end, yearly: true, rate: 0.1 });
  assert.equal(seasonsShareANight(once("2031-07-01", "2031-07-10"), once("2031-07-10", "2031-07-20")), true, "an end day is a night");
  assert.equal(seasonsShareANight(once("2031-07-01", "2031-07-10"), once("2031-07-11", "2031-07-20")), false, "days in a row");
  assert.equal(seasonsShareANight(yearly("2026-07-01", "2026-07-31"), yearly("2029-07-31", "2029-08-15")), true, "the year does not count");
  assert.equal(seasonsShareANight(yearly("2026-12-20", "2027-01-05"), yearly("2026-01-05", "2026-01-10")), true, "past New Year");
  assert.equal(seasonsShareANight(yearly("2026-12-20", "2027-01-05"), yearly("2026-01-06", "2026-12-19")), false);
  assert.equal(seasonsShareANight(yearly("2026-07-01", "2026-07-31"), once("2035-07-31", "2035-08-02")), true);
  assert.equal(seasonsShareANight(once("2035-08-01", "2035-08-02"), yearly("2026-07-01", "2026-07-31")), false);
});

test("a season's night: its fixed price, or the usual rate adjusted, in cents rounded half up", () => {
  assert.equal(seasonNightCents(season({ start: "2031-01-01", end: "2031-01-02", price: 345.67 }), 20000), 34567);
  const rate = (r) => season({ start: "2031-01-01", end: "2031-01-02", rate: r });
  assert.equal(seasonNightCents(rate(0.1), 20000), 22000);
  assert.equal(seasonNightCents(rate(-0.15), 19999), 16999, "169.9915 → 169.99");
  assert.equal(seasonNightCents(rate(0.125), 999), 1124, "11.23875 → 11.24");
  assert.equal(seasonNightCents(rate(0.5), 1001), 1502, "15.015 → 15.02: half a cent rounds up");
  assert.equal(seasonNightCents(rate(-0.5), 101), 51, "0.505 → 0.51");
  assert.equal(seasonNightCents(rate(3), 10000000), 40000000, "the largest price and rate stay exact");
  assert.equal(seasonNightCents(rate(0), 12345), 12345);
});

test("a night's rate: date rule, then season, then weekend price, then base price", () => {
  // 2031-07-11 is a Friday, 2031-07-14 a Monday.
  const rules = [{ start_date: "2031-07-14", end_date: "2031-07-14", price_per_night: "333.00" }];
  const fixed = [season({ start: "2031-07-10", end: "2031-07-20", price: 150 })];
  const up = [season({ start: "2031-07-10", end: "2031-07-20", rate: 0.1 })];
  assert.equal(nightlyRate("2031-07-14", 100, rules, 200, fixed), 333, "a date rule wins over a season");
  assert.equal(nightlyRate("2031-07-11", 100, [], 200, fixed), 150, "a fixed season price wins over the weekend price");
  assert.equal(nightlyRate("2031-07-15", 100, [], 200, fixed), 150);
  // A percentage adjusts the night's usual rate: the weekend price on a
  // weekend night, so a weekend in a +10% season is never cheaper than a usual one.
  assert.equal(nightlyRate("2031-07-11", 100, [], 200, up), 220);
  assert.equal(nightlyRate("2031-07-15", 100, [], 200, up), 110);
  assert.equal(nightlyRate("2031-07-15", 99.99, [], null, up), 109.99, "109.989 → 109.99");
  assert.equal(nightlyRate("2031-07-21", 100, [], 200, up), 100, "after the season");
  assert.equal(nightlyRate("2031-07-21", 100, []), 100, "seasons are optional");
});

// PLAN P2-9: a fixed season may price its Friday and Saturday nights apart.
test("a fixed season's weekend price prices its Friday and Saturday nights; without one, its price prices every night", () => {
  const days = { start: "2031-07-10", end: "2031-07-20" };
  const both = season({ ...days, price: 150, weekendPrice: 210.55 });
  assert.equal(seasonNightCents(both, 20000, true), 21055);
  assert.equal(seasonNightCents(both, 20000, false), 15000);
  assert.equal(seasonNightCents(both, 20000), 15000, "a weekday unless told otherwise");
  assert.equal(seasonNightCents(season({ ...days, price: 150 }), 20000, true), 15000, "no weekend price: the same every night");
  const up = season({ ...days, rate: 0.1 });
  assert.equal(seasonNightCents(up, 20000, true), 22000, "a percentage still adjusts the night's usual rate");

  // 2031-07-10 is a Thursday: Thu, Fri, Sat, Sun nights. The villa's own
  // weekend price does not matter inside the season, nor whether it has one.
  const fixed = [both];
  const week = ["2031-07-10", "2031-07-11", "2031-07-12", "2031-07-13"];
  assert.deepEqual(week.map((night) => nightlyRate(night, 100, [], null, fixed)), [150, 210.55, 210.55, 150]);
  assert.deepEqual(week.map((night) => nightlyRate(night, 100, [], 300, fixed)), [150, 210.55, 210.55, 150]);
  const rules = [{ start_date: "2031-07-11", end_date: "2031-07-11", price_per_night: "90.00" }];
  assert.equal(nightlyRate("2031-07-11", 100, rules, null, fixed), 90, "a date rule still wins");
  assert.equal(nightlyRate("2031-07-11", 100, [], null, [up]), 110, "no villa weekend price: +10% of the base price");
  assert.equal(nightlyRate("2031-07-18", 100, [], 300, [season({ start: "2031-07-18", end: "2031-07-18", yearly: false, price: 150, weekendPrice: 210 })]), 210);
});

test("a stay through a season is quoted night by night; discounts and tax apply as before", () => {
  const seasons = [season({ start: "2031-07-10", end: "2031-07-11", rate: -0.2 })];
  const rateFor = (night) => nightlyRate(night, 125, [], null, seasons);
  const quote = stayQuote(rateFor, "2031-07-09", "2031-07-12", { currency: "USD", cleaningFee: 50, taxRate: 0.1 });
  assert.deepEqual(quote.nightly.map((night) => night.price), [125, 100, 100]);
  assert.equal(quote.nightlyTotal, 325);
  assert.equal(quote.serviceTax, 33, "32.5 rounds to whole dollars as before");
  assert.equal(quote.totalAmount, 408);
});

test("a stay's minimum nights: the season pricing its check-in night, else the villa's", () => {
  const seasons = [
    season({ id: "1", start: "2026-12-01", end: "2027-01-31", yearly: true, rate: 0.3, minNights: 5 }),
    season({ id: "2", start: "2031-12-24", end: "2031-12-26", price: 900, minNights: null }),
    season({ id: "3", start: "2031-06-01", end: "2031-06-30", rate: -0.2, minNights: 1 }),
  ];
  assert.equal(minNightsOn(seasons, "2031-12-10", 2), 5);
  assert.equal(minNightsOn(seasons, "2031-12-24", 2), 5, "the one-year season wins the price but has no minimum: the yearly one's");
  assert.equal(minNightsOn(seasons, "2031-06-15", 2), 1, "a season may ask fewer than the villa");
  assert.equal(minNightsOn(seasons, "2031-11-30", 2), 2);

  const villa = { maxGuests: 4, minNights: 2, maxNights: 30, bookingWindowMonths: 36 };
  const check = (checkIn, checkOut) =>
    stayRuleError({ checkIn, checkOut, today: "2031-06-01", rules: stayRulesOn(villa, seasons, checkIn) });
  assert.equal(check("2031-12-10", "2031-12-14"), "Stays checking in on 2031-12-10 are at least 5 nights");
  assert.equal(check("2031-12-10", "2031-12-15"), null);
  assert.equal(check("2031-11-27", "2031-12-01"), null, "checking in before the season: the villa's minimum");
  assert.equal(check("2031-06-15", "2031-06-16"), null);
  assert.equal(check("2031-11-20", "2031-11-21"), "This villa takes stays of at least 2 nights");
  assert.equal(stayRulesOn(villa, [], "2031-12-10"), villa, "no seasons: the villa's rules as they are");
});

test("a season's fields: a name, dates for one year (from today) or every year, a fixed price or a percentage", () => {
  const today = todayInVillaTz();
  const valid = { name: "High", startDate: addDays(today, 10), endDate: addDays(today, 20), pricePerNight: 250 };
  assert.deepEqual(checkInput(seasonSchema, valid), {
    data: {
      name: "High",
      startDate: addDays(today, 10),
      endDate: addDays(today, 20),
      yearly: false,
      pricePerNight: 250,
      weekendPricePerNight: undefined,
      adjustRate: null,
      minNights: null,
    },
  });
  assert.equal(checkInput(seasonSchema, { ...valid, weekendPricePerNight: 320.5 }).data.weekendPricePerNight, 320.5);
  assert.equal(checkInput(seasonSchema, { ...valid, weekendPricePerNight: null }).data.weekendPricePerNight, null, "cleared");
  assert.deepEqual(
    checkInput(seasonSchema, { name: "  Low ", startDate: "2020-01-10", endDate: "2020-03-31", yearly: true, adjustRate: -0.15, minNights: 1 }).data,
    { name: "Low", startDate: "2020-01-10", endDate: "2020-03-31", yearly: true, pricePerNight: null, weekendPricePerNight: undefined, adjustRate: -0.15, minNights: 1 },
    "a yearly season may have dates in a past year",
  );
  assert.equal(checkInput(seasonSchema, { ...valid, pricePerNight: undefined, adjustRate: 0, minNights: 7 }).error, undefined, "only a minimum stay");
  assert.equal(
    checkInput(seasonSchema, { ...valid, yearly: true, startDate: "2026-12-20", endDate: "2027-01-05" }).error,
    undefined,
    "a yearly season past New Year",
  );

  const refused = (fields, schema = seasonSchema) => {
    const result = checkInput(schema, { ...valid, ...fields });
    assert.ok(result.error, JSON.stringify(fields));
    return result.error;
  };
  assert.match(refused({ name: " " }), /^name: /);
  assert.match(refused({ name: "x".repeat(41) }), /^name: /);
  assert.match(refused({ adjustRate: 0.1 }), /either pricePerNight or adjustRate/);
  assert.match(refused({ pricePerNight: undefined }), /either pricePerNight or adjustRate/);
  assert.match(refused({ pricePerNight: 0.99 }), /^pricePerNight: /);
  assert.match(refused({ weekendPricePerNight: 0.99 }), /^weekendPricePerNight: /);
  assert.match(refused({ weekendPricePerNight: "300" }), /^weekendPricePerNight: /);
  assert.match(
    refused({ pricePerNight: undefined, adjustRate: 0.1, weekendPricePerNight: 300 }),
    /weekendPricePerNight: only a fixed price/,
    "a percentage season has no weekend price of its own",
  );
  assert.match(refused({ pricePerNight: undefined, adjustRate: -0.51 }), /^adjustRate: /);
  assert.match(refused({ pricePerNight: undefined, adjustRate: 3.01 }), /^adjustRate: /);
  assert.match(refused({ pricePerNight: undefined, adjustRate: 0.12345 }), /^adjustRate: /);
  assert.match(refused({ pricePerNight: undefined, adjustRate: "0.1" }), /^adjustRate: /);
  assert.match(refused({ minNights: 0 }), /^minNights: /);
  assert.match(refused({ minNights: 1.5 }), /^minNights: /);
  assert.match(refused({ yearly: "yes" }), /^yearly: /);
  assert.match(refused({ startDate: "2031-02-30" }), /YYYY-MM-DD/);
  assert.match(refused({ endDate: addDays(today, 9) }), /before the start date/);
  assert.match(refused({ startDate: addDays(today, -1) }), /start date must not be in the past/);
  assert.match(refused({ startDate: today, endDate: addDays(today, 731) }), /at most 731 days/);
  assert.match(refused({ yearly: true, startDate: "2026-03-01", endDate: "2027-03-01" }), /at most 365 days/);
  assert.match(refused({ yearly: true, startDate: "2028-02-29", endDate: "2028-03-10" }), /February 29/);
  assert.match(refused({ yearly: true, startDate: "2028-02-10", endDate: "2028-02-29" }), /February 29/);

  // An edit may keep a start that has passed, not an end.
  assert.equal(checkInput(seasonEditSchema, { ...valid, startDate: addDays(today, -5) }).error, undefined);
  assert.match(refused({ startDate: addDays(today, -5), endDate: addDays(today, -1) }, seasonEditSchema), /end date must not be in the past/);
});
