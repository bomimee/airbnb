// PLAN P1-3: which nights can be booked, and what each one costs, as pure
// functions. The public calendar and the booking check read the same taken
// ranges, and the calendar price and the booking total use the same rate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { calendarDays, isNightTaken, nightRangeError } from "../lib/availability.js";
import { nightlyRate } from "../lib/pricing.js";

const taken = [
  { start_date: "2031-07-08", end_date: "2031-07-10" }, // a stay: nights 07-08, 07-09
  { start_date: "2031-07-12", end_date: "2031-07-13" }, // a one-night block
];

test("a taken range holds the nights [start, end): its end date is free", () => {
  assert.equal(isNightTaken("2031-07-07", taken), false);
  assert.equal(isNightTaken("2031-07-08", taken), true);
  assert.equal(isNightTaken("2031-07-09", taken), true);
  assert.equal(isNightTaken("2031-07-10", taken), false, "checkout day is free for the next check-in");
  assert.equal(isNightTaken("2031-07-12", taken), true);
  assert.equal(isNightTaken("2031-07-13", taken), false);
  assert.equal(isNightTaken("2031-07-08", []), false);
});

test("calendar days: one per night of [from, to), taken and past nights unavailable, nothing else", () => {
  const days = calendarDays({
    from: "2031-07-06",
    to: "2031-07-14",
    today: "2031-07-07",
    takenRanges: taken,
    rateFor: (night) => (night === "2031-07-11" ? 250 : 100),
  });
  assert.deepEqual(
    days.map((d) => [d.date, d.available, d.price]),
    [
      ["2031-07-06", false, 100], // before today
      ["2031-07-07", true, 100], // today can be a check-in
      ["2031-07-08", false, 100],
      ["2031-07-09", false, 100],
      ["2031-07-10", true, 100],
      ["2031-07-11", true, 250],
      ["2031-07-12", false, 100],
      ["2031-07-13", true, 100],
    ],
  );
  for (const day of days) assert.deepEqual(Object.keys(day).sort(), ["available", "date", "price"]);
});

test("calendar days: the nights of the viewer's own stay PayPal may still be taking payment for say so, and only those (#163)", () => {
  const days = calendarDays({
    from: "2031-07-06",
    to: "2031-07-13",
    today: "2031-07-01",
    takenRanges: [...taken, { start_date: "2031-07-10", end_date: "2031-07-12", your_payment: true }],
    rateFor: () => 1,
  });
  assert.deepEqual(
    days.filter((d) => "yourPayment" in d).map((d) => [d.date, d.available, d.yourPayment]),
    [
      ["2031-07-10", false, true],
      ["2031-07-11", false, true],
    ],
  );
});

test("calendar days: nights from the end of the booking window on are unavailable", () => {
  const days = calendarDays({
    from: "2031-07-06",
    to: "2031-07-10",
    today: "2031-07-01",
    windowEnd: "2031-07-08",
    takenRanges: [],
    rateFor: () => 1,
  });
  assert.deepEqual(
    days.map((d) => [d.date, d.available]),
    [["2031-07-06", true], ["2031-07-07", true], ["2031-07-08", false], ["2031-07-09", false]],
  );
});

test("calendar days cross month and year ends", () => {
  const days = calendarDays({ from: "2031-12-30", to: "2032-01-02", today: "2031-01-01", takenRanges: [], rateFor: () => 1 });
  assert.deepEqual(days.map((d) => d.date), ["2031-12-30", "2031-12-31", "2032-01-01"]);
});

test("a range of nights must be real YYYY-MM-DD dates, end after start, and within the limit", () => {
  assert.equal(nightRangeError("2031-07-08", "2031-07-09", 10), null);
  assert.equal(nightRangeError("2031-07-08", "2031-07-18", 10), null);
  assert.match(nightRangeError("2031-07-08", "2031-07-19", 10), /at most 10 nights/);
  assert.equal(nightRangeError("2031-07-08", "2099-07-19"), null, "no limit unless one is given");
  for (const [from, to] of [
    ["2031-07-08", "2031-07-08"],
    ["2031-07-09", "2031-07-08"],
  ]) {
    assert.match(nightRangeError(from, to, 10), /after the start/, `${from}..${to}`);
  }
  for (const [from, to] of [
    [undefined, "2031-07-09"],
    ["2031-07-08", undefined],
    ["today", "2031-07-09"],
    ["20310708", "2031-07-09"],
    ["2031-02-29", "2031-03-02"], // not a leap year
    ["2031-7-8", "2031-07-09"],
    [["2031-07-08"], "2031-07-09"], // ?from=a&from=b arrives as an array
  ]) {
    assert.match(nightRangeError(from, to, 10), /YYYY-MM-DD/, `${from}..${to}`);
  }
});

test("a night's rate is the date rule covering it (both ends included), else the base price", () => {
  const rules = [{ start_date: "2031-12-20", end_date: "2032-01-05", price_per_night: "350.00" }];
  assert.equal(nightlyRate("2031-12-19", 100, rules), 100);
  assert.equal(nightlyRate("2031-12-20", 100, rules), 350, "pg NUMERIC arrives as a string");
  assert.equal(nightlyRate("2032-01-05", 100, rules), 350);
  assert.equal(nightlyRate("2032-01-06", 100, rules), 100);
  assert.equal(nightlyRate("2031-12-25", 100, []), 100);
});
