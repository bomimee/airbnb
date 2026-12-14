// PLAN P1-6: which dates the guest booking calendar lets a guest pick, from
// the public calendar API (nights + stay rules). Pure functions, no DOM.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { addDays, eachNight } from "../lib/dates.js";
import { MAX_CALENDAR_NIGHTS } from "../lib/availability.js";
import {
  calendarFetchRange,
  canCheckIn,
  canCheckOut,
  checkOutProblem,
  NIGHTS_NOT_AVAILABLE,
  nightsFromCalendarDays,
  selectionProblem,
  selectionStillOpen,
} from "../lib/stayPicker.js";

const rules = { minNights: 2, maxNights: 5, maxGuests: 4, lastCheckOut: "2031-08-01" };

// Nights 2031-07-01 .. 2031-07-31 bookable except the ones listed.
const nightsWithout = (...taken) =>
  Object.fromEntries(eachNight("2031-07-01", "2031-08-01").map((d) => [d, !taken.includes(d)]));

test("nightsFromCalendarDays keeps only the available flag of each night", () => {
  assert.deepEqual(
    nightsFromCalendarDays([
      { date: "2031-07-01", available: true, price: 100 },
      { date: "2031-07-02", available: false, price: 100 },
    ]),
    { "2031-07-01": true, "2031-07-02": false },
  );
  assert.deepEqual(nightsFromCalendarDays(undefined), {});
});

test("a check-out may fall on a taken night: stays are [check-in, check-out) (#34)", () => {
  const nights = nightsWithout("2031-07-13");
  assert.equal(canCheckOut({ nights, rules, checkIn: "2031-07-10", checkOut: "2031-07-13" }), true);
  assert.equal(canCheckOut({ nights, rules, checkIn: "2031-07-10", checkOut: "2031-07-14" }), false, "covers the taken night");
  assert.equal(canCheckIn({ nights, rules, checkIn: "2031-07-13" }), false, "a taken night is no check-in");
  assert.equal(canCheckIn({ nights, rules, checkIn: "2031-07-14" }), true, "the night after it is");
});

test("a stay is minNights..maxNights long, so a check-in needs minNights open nights", () => {
  const nights = nightsWithout("2031-07-12");
  assert.equal(canCheckIn({ nights, rules, checkIn: "2031-07-11" }), false, "only one night before a taken one");
  assert.equal(canCheckIn({ nights, rules, checkIn: "2031-07-10" }), true, "two nights fit");
  assert.equal(canCheckOut({ nights, rules, checkIn: "2031-07-01", checkOut: "2031-07-02" }), false, "1 < minNights");
  assert.equal(canCheckOut({ nights, rules, checkIn: "2031-07-01", checkOut: "2031-07-06" }), true, "maxNights");
  assert.equal(canCheckOut({ nights, rules, checkIn: "2031-07-01", checkOut: "2031-07-07" }), false, "6 > maxNights");
  assert.equal(canCheckOut({ nights, rules, checkIn: "2031-07-05", checkOut: "2031-07-05" }), false, "zero nights");
  assert.equal(canCheckOut({ nights, rules, checkIn: "2031-07-05", checkOut: "2031-07-04" }), false, "inverted");
});

test("a night the calendar has not answered for is not bookable", () => {
  const nights = nightsWithout();
  assert.equal(canCheckIn({ nights, rules, checkIn: "2031-07-31" }), false, "needs 2031-08-01, unknown");
  assert.equal(canCheckIn({ nights, rules: null, checkIn: "2031-07-10" }), false, "no rules yet");
  assert.equal(canCheckOut({ nights: {}, rules, checkIn: "2031-07-10", checkOut: "2031-07-12" }), false);
});

test("the last check-out of the booking window is respected", () => {
  const nights = { ...nightsWithout(), "2031-08-01": true, "2031-08-02": true };
  const tight = { ...rules, lastCheckOut: "2031-08-02" };
  assert.equal(canCheckOut({ nights, rules: tight, checkIn: "2031-07-31", checkOut: "2031-08-02" }), true);
  assert.equal(canCheckOut({ nights, rules: tight, checkIn: "2031-07-31", checkOut: "2031-08-03" }), false);
});

test("checkOutProblem says why a check-out cannot be picked, in guest words", () => {
  const nights = nightsWithout("2031-07-13");
  const problem = (checkIn, checkOut, r = rules) => checkOutProblem({ nights, rules: r, checkIn, checkOut });
  assert.equal(problem("2031-07-10", "2031-07-12"), null);
  assert.match(problem("2031-07-10", "2031-07-11"), /at least 2 nights/);
  assert.match(problem("2031-07-01", "2031-07-07"), /at most 5 nights/);
  assert.match(problem("2031-07-11", "2031-07-15"), /not available/);
  assert.equal(problem("2031-07-10", "2031-07-11", { ...rules, minNights: 1, maxNights: 1 }), null, "one night");
  assert.match(problem("2031-07-10", "2031-07-10"), /after check-in/);
  assert.match(problem("2031-07-10", "2031-07-12", { ...rules, maxNights: 1 }), /at most 1 night\b/);
});

test("selectionStillOpen: unknown nights say nothing, a night taken since says no", () => {
  const nights = nightsWithout("2031-07-13");
  assert.equal(selectionStillOpen({ nights, rules, checkIn: "", checkOut: "" }), true, "nothing picked");
  assert.equal(selectionStillOpen({ nights, rules, checkIn: "2031-07-10", checkOut: "2031-07-12" }), true);
  assert.equal(selectionStillOpen({ nights, rules, checkIn: "2031-07-12", checkOut: "2031-07-14" }), false);
  assert.equal(selectionStillOpen({ nights, rules, checkIn: "2031-07-13", checkOut: "" }), false, "check-in alone");
  assert.equal(selectionStillOpen({ nights, rules, checkIn: "2031-07-10", checkOut: "" }), true);
  assert.equal(selectionStillOpen({ nights: {}, rules, checkIn: "2031-07-12", checkOut: "2031-07-14" }), true, "not loaded");
  assert.equal(selectionStillOpen({ nights, rules: null, checkIn: "2031-07-12", checkOut: "2031-07-14" }), true, "no rules yet");
});

test("selectionProblem tells a taken night from a stay the villa's rules no longer take", () => {
  const nights = nightsWithout("2031-07-13");
  assert.equal(selectionProblem({ nights, rules, checkIn: "2031-07-12", checkOut: "2031-07-14" }), NIGHTS_NOT_AVAILABLE);
  assert.equal(selectionProblem({ nights, rules, checkIn: "2031-07-13", checkOut: "" }), NIGHTS_NOT_AVAILABLE);
  assert.match(
    selectionProblem({ nights, rules: { ...rules, minNights: 3 }, checkIn: "2031-07-01", checkOut: "2031-07-03" }),
    /at least 3 nights/,
    "searched for 2 nights, this villa takes 3",
  );
  assert.equal(selectionProblem({ nights, rules, checkIn: "2031-07-01", checkOut: "2031-07-03" }), null);
});

test("calendarFetchRange covers the grid, a look-ahead for check-ins, and the picked stay", () => {
  const grid = { gridFirst: "2031-06-29", gridLast: "2031-08-09" };
  assert.deepEqual(calendarFetchRange({ ...grid, minNights: 3 }), { from: "2031-06-29", to: "2031-08-13" });
  assert.deepEqual(calendarFetchRange({ ...grid }), { from: "2031-06-29", to: "2031-08-11" }, "look-ahead of at least 1");
  assert.deepEqual(
    calendarFetchRange({ ...grid, minNights: 1, checkIn: "2031-05-20", checkOut: "2031-09-01" }),
    { from: "2031-05-20", to: "2031-09-01" },
    "a stay picked in other months is loaded too",
  );
  const far = calendarFetchRange({ ...grid, minNights: 1, checkIn: "2030-01-01" });
  assert.equal(far.from, grid.gridFirst, "a stay too far away is dropped, the grid is kept");
  const long = calendarFetchRange({ ...grid, minNights: 365 });
  assert.equal(long.from, grid.gridFirst);
  assert.equal(long.to, addDays(grid.gridFirst, MAX_CALENDAR_NIGHTS), "never more than the API allows");
});

test("the frontend keeps no availability cache and no made-up blocked dates", () => {
  const context = readFileSync(new URL("../src/context/AppContext.jsx", import.meta.url), "utf8");
  assert.doesNotMatch(context, /setItem\("sentilow_(bookings|blocked_dates)"/);
  assert.doesNotMatch(context, /getItem\("sentilow_(bookings|blocked_dates)"/);
  assert.doesNotMatch(context, /"2026-07-\d\d"/);
  assert.doesNotMatch(context, /isDateRangeAvailable/);
  for (const view of ["BookingEngine.jsx", "Home.jsx"]) {
    const source = readFileSync(new URL(`../src/views/${view}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /isDateRangeAvailable|blockedDates/, `${view} asks the server`);
  }
});
