// PLAN P2-4: the host's price calendar as pure functions (lib/hostCalendar.js),
// where each night's price comes from (lib/pricing.js), and which seasons a
// shorter longest stay would shut out (#70, lib/seasons.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { nightlyRate, nightlyRateDetail } from "../lib/pricing.js";
import { seasonsLongerThan } from "../lib/seasons.js";
import { daysFromTo, hostCalendarDays, planForPicked } from "../lib/hostCalendar.js";

const season = (fields) => ({ yearly: false, price_per_night: null, adjust_rate: null, min_nights: null, ...fields });

test("PLAN P2-4: a night's price says where it comes from, and is the price quotes charge", () => {
  // 2031-07-11 is a Friday, 2031-07-14 a Monday.
  const rules = [{ id: 7, start_date: "2031-07-14", end_date: "2031-07-14", price_per_night: "333.00" }];
  const high = season({ id: 3, name: "High", start_date: "2031-07-10", end_date: "2031-07-20", adjust_rate: "0.2000" });
  const cases = [
    ["2031-07-14", [high], { price: 333, source: "rule", rule: 7, season: null }],
    ["2031-07-11", [high], { price: 240, source: "season", rule: null, season: 3 }],
    ["2031-07-15", [high], { price: 120, source: "season", rule: null, season: 3 }],
    ["2031-07-11", [], { price: 200, source: "weekend", rule: null, season: null }],
    ["2031-07-15", [], { price: 100, source: "base", rule: null, season: null }],
  ];
  for (const [night, seasons, expected] of cases) {
    const detail = nightlyRateDetail(night, 100, rules, 200, seasons);
    assert.deepEqual(
      { price: detail.price, source: detail.source, rule: detail.rule?.id ?? null, season: detail.season?.id ?? null },
      expected,
      night,
    );
    assert.equal(nightlyRate(night, 100, rules, 200, seasons), detail.price, `${night}: the same price as quotes`);
  }
  assert.equal(nightlyRateDetail("2031-07-11", 100, [], null, []).source, "base", "no weekend price: the base price");
});

test("PLAN P2-4: each calendar night shows its price, minimum stay, and what holds it", () => {
  const blocks = [
    { start_date: "2031-07-02", end_date: "2031-07-04", source: "manual", channel: null },
    { start_date: "2031-07-03", end_date: "2031-07-05", source: "ical:1", channel: "Airbnb" },
    { start_date: "2031-07-04", end_date: "2031-07-05", source: "ical:2", channel: null },
  ];
  const bookings = [{ id: 41, check_in_date: "2031-07-05", check_out_date: "2031-07-07" }];
  const days = hostCalendarDays({
    from: "2031-07-01",
    to: "2031-07-08",
    rateDetailFor: (date) =>
      date === "2031-07-01"
        ? { price: 300, source: "rule", rule: { id: 9 }, season: null }
        : { price: 120, source: "season", rule: null, season: { id: 3, name: "High" } },
    minNightsOn: (date) => (date < "2031-07-04" ? 2 : 4),
    blocks,
    bookings,
  });
  assert.deepEqual(days.map((day) => day.date), [
    "2031-07-01", "2031-07-02", "2031-07-03", "2031-07-04", "2031-07-05", "2031-07-06", "2031-07-07",
  ]);
  assert.deepEqual(days[0], {
    date: "2031-07-01", price: 300, priceSource: "rule", ruleId: 9, seasonId: null, seasonName: null,
    minNights: 2, blocked: false, channel: null, bookingId: null,
  });
  assert.deepEqual(
    days.map((day) => [day.blocked, day.channel, day.bookingId]),
    [
      [false, null, null],
      [true, null, null],
      [true, "Airbnb", null],
      [false, "Airbnb, another channel", null], // the host's block ends on the 4th: that night is free of it
      [false, null, 41],
      [false, null, 41],
      [false, null, null], // the check-out day is free (invariant 2)
    ],
  );
  assert.deepEqual([days[4].seasonId, days[4].seasonName, days[4].minNights], [3, "High", 4]);
});

test("PLAN P2-4: the days between two picked days, in either order", () => {
  assert.deepEqual(daysFromTo("2031-02-27", "2031-03-02"), ["2031-02-27", "2031-02-28", "2031-03-01", "2031-03-02"]);
  assert.deepEqual(daysFromTo("2031-03-02", "2031-02-27"), daysFromTo("2031-02-27", "2031-03-02"));
  assert.deepEqual(daysFromTo("2031-03-02", "2031-03-02"), ["2031-03-02"]);
});

test("PLAN P2-4: what picked days can be priced, blocked and unblocked", () => {
  const free = { ruleId: null, bookingId: null, blocked: false, channel: null };
  const loaded = {
    "2031-07-01": free,
    "2031-07-02": free,
    "2031-07-03": { ...free, ruleId: 5 }, // a date price: edited in the list, still blockable
    "2031-07-04": { ...free, bookingId: 41 },
    "2031-07-05": { ...free, blocked: true },
    "2031-07-06": { ...free, blocked: true, ruleId: 5 },
    "2031-07-07": { ...free, channel: "Airbnb" },
    "2031-07-08": free,
  };
  const plan = planForPicked(
    ["2031-07-08", "2031-07-01", "2031-07-02", "2031-07-03", "2031-07-04", "2031-07-05", "2031-07-06", "2031-07-07", "2031-07-01", "2031-08-01"],
    (date) => loaded[date],
  );
  assert.deepEqual(plan.priceable, ["2031-07-01", "2031-07-02", "2031-07-04", "2031-07-05", "2031-07-07", "2031-07-08"]);
  assert.equal(plan.withPrice, 2);
  assert.equal(plan.booked, 1, "the booked night keeps its booking's amount");
  assert.deepEqual(plan.blockRanges, [
    { startDate: "2031-07-01", endDate: "2031-07-04" },
    { startDate: "2031-07-08", endDate: "2031-07-09" },
  ]);
  assert.deepEqual(plan.unblockRanges, [{ startDate: "2031-07-05", endDate: "2031-07-07" }]);
  assert.deepEqual(plan.skipped, { booked: 1, blocked: 2, channel: 1, unknown: 1 });

  const none = planForPicked([], () => free);
  assert.deepEqual([none.priceable, none.blockRanges, none.unblockRanges], [[], [], []]);
});

test("#70: the seasons a shorter longest stay would shut out are the ones still to come", () => {
  const today = "2031-07-10";
  const seasons = [
    season({ id: 1, name: "Old", start_date: "2031-06-01", end_date: "2031-07-09", min_nights: 10 }),
    season({ id: 2, name: "Now", start_date: "2031-07-05", end_date: "2031-07-10", min_nights: 8 }),
    season({ id: 3, name: "Holidays", start_date: "2030-12-20", end_date: "2031-01-05", yearly: true, min_nights: 9 }),
    season({ id: 4, name: "Exact", start_date: "2031-08-01", end_date: "2031-08-10", min_nights: 7 }),
    season({ id: 5, name: "Inherits", start_date: "2031-09-01", end_date: "2031-09-10" }),
  ];
  assert.deepEqual(seasonsLongerThan(seasons, 7, today).map((s) => s.name), ["Now", "Holidays"]);
  assert.deepEqual(seasonsLongerThan(seasons, 30, today), []);
});
