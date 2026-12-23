// PLAN P1-6: which dates the guest booking calendar lets a guest pick, from
// the public calendar API (nights + stay rules). Pure functions, no DOM.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { addDays, eachNight } from "../lib/dates.js";
import { MAX_CALENDAR_NIGHTS } from "../lib/availability.js";
import {
  calendarFetchRange,
  canCheckIn,
  canCheckOut,
  checkOutProblem,
  minNightsFor,
  minNightsFromCalendarDays,
  lostSelectionNotice,
  NIGHTS_NOT_AVAILABLE,
  noVillaAvailableNotice,
  nightsFromCalendarDays,
  selectionProblem,
  selectionStillOpen,
  yourPaymentNightsFromCalendarDays,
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

test("dates picked earlier in the guest's own stay PayPal may still be taking payment for are explained, not called taken (#163)", () => {
  const paying = yourPaymentNightsFromCalendarDays([
    { date: "2031-07-13", available: false, yourPayment: true },
    { date: "2031-07-14", available: true },
  ]);
  assert.deepEqual(paying, { "2031-07-13": true, "2031-07-14": false });
  assert.deepEqual(yourPaymentNightsFromCalendarDays(undefined), {});

  let nights = nightsWithout("2031-07-13");
  const notice = (yourPaymentNights, checkIn, checkOut) =>
    lostSelectionNotice({ problem: selectionProblem({ nights, rules, checkIn, checkOut }), nights, yourPaymentNights, rules, checkIn, checkOut });
  assert.match(notice(paying, "2031-07-12", "2031-07-14"), /PayPal may still be taking your payment for a stay you are holding/);
  assert.match(notice(paying, "2031-07-12", "2031-07-14"), /My bookings/);
  assert.match(notice(paying, "2031-07-13", ""), /PayPal may still be taking/, "a check-in alone, by its shortest stay");
  assert.equal(
    notice({}, "2031-07-12", "2031-07-14"),
    "Some of the nights you picked are no longer available. The calendar is up to date; please choose other dates.",
  );
  assert.equal(
    lostSelectionNotice({ problem: "This villa takes stays of at least 3 nights", yourPaymentNights: paying, rules, checkIn: "2031-07-12", checkOut: "2031-07-14" }),
    "This villa takes stays of at least 3 nights. Please choose other dates.",
  );
  // Another night taken by someone else too: both are said.
  nights = nightsWithout("2031-07-13", "2031-07-14");
  assert.equal(
    notice(paying, "2031-07-12", "2031-07-15"),
    "Some of the nights you picked are no longer available. The calendar is up to date; please choose other dates. " +
      "PayPal may still be taking your payment for a stay you are holding on some of these nights. Check it in My bookings.",
  );
});

test("the Home search's notice when no villa is free: a shared reason as it is, and the guest's own payment without other dates (#170)", () => {
  const taken = { available: false, reason: "Some of these nights are not available" };
  const rule = { available: false, reason: "This villa takes stays of at least 3 nights" };
  const yours = {
    available: false,
    reason: "PayPal may still be taking your payment for a stay you are holding on some of these nights; check it in My bookings",
    yourPayment: true,
  };
  const mixed = {
    available: false,
    reason: "Some of these nights are not available, and PayPal may still be taking your payment for a stay you are holding on some of them; check it in My bookings",
    yourPayment: true,
  };
  assert.equal(noVillaAvailableNotice([taken, taken]), "Some of these nights are not available. Try other dates.");
  assert.equal(noVillaAvailableNotice([taken, rule]), "Sorry, none of our villas is available for those dates. Try other dates.");
  assert.equal(noVillaAvailableNotice([yours]), `${yours.reason}.`);
  assert.equal(noVillaAvailableNotice([mixed]), `${mixed.reason}.`);
  const named = "None of our villas is available for those dates, and PayPal may still be taking your payment for a stay you are holding on some of these nights. Check it in My bookings.";
  assert.equal(noVillaAvailableNotice([yours, taken]), named);
  assert.equal(noVillaAvailableNotice([taken, mixed]), named);
  assert.equal(noVillaAvailableNotice([{ available: false, reason: null }]), "Sorry, none of our villas is available for those dates. Try other dates.");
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

test("PLAN P2-5: a stay is judged by its check-in day's minimum stay, as the server judges it", () => {
  assert.deepEqual(
    minNightsFromCalendarDays([
      { date: "2031-07-01", available: true, price: 100, minNights: 2 },
      { date: "2031-07-02", available: false, price: 100, minNights: 4 },
      { date: "2031-07-03", available: true, price: 100 },
    ]),
    { "2031-07-01": 2, "2031-07-02": 4 },
  );
  assert.deepEqual(minNightsFromCalendarDays(undefined), {});

  // A season asks 4 nights from 07-10 to 07-14 and 1 night on 07-20.
  const minNightsOn = Object.fromEntries(eachNight("2031-07-01", "2031-08-01").map((d) => [d, 2]));
  for (const d of eachNight("2031-07-10", "2031-07-15")) minNightsOn[d] = 4;
  minNightsOn["2031-07-20"] = 1;
  const seasonal = { ...rules, minNights: 2, maxNights: 10, minNightsOn };
  const nights = nightsWithout();
  assert.equal(minNightsFor(seasonal, "2031-07-10"), 4);
  assert.equal(minNightsFor(seasonal, "2031-08-15"), 2, "a day not loaded: the villa's");
  assert.equal(minNightsFor(rules, "2031-07-10"), 2, "no minNightsOn at all");

  assert.equal(canCheckOut({ nights, rules: seasonal, checkIn: "2031-07-10", checkOut: "2031-07-13" }), false);
  assert.equal(
    checkOutProblem({ nights, rules: seasonal, checkIn: "2031-07-10", checkOut: "2031-07-13" }),
    "Stays checking in on 2031-07-10 are at least 4 nights",
  );
  assert.equal(canCheckOut({ nights, rules: seasonal, checkIn: "2031-07-10", checkOut: "2031-07-14" }), true);
  assert.equal(canCheckOut({ nights, rules: seasonal, checkIn: "2031-07-09", checkOut: "2031-07-11" }), true, "the day before: 2");
  assert.equal(canCheckOut({ nights, rules: seasonal, checkIn: "2031-07-20", checkOut: "2031-07-21" }), true, "a season may ask fewer");
  assert.equal(
    checkOutProblem({ nights, rules: seasonal, checkIn: "2031-07-21", checkOut: "2031-07-22" }),
    "This villa takes stays of at least 2 nights",
  );
  // A check-in needs room for its own day's shortest stay.
  const takenAfter = nightsWithout("2031-07-13");
  assert.equal(canCheckIn({ nights: takenAfter, rules: seasonal, checkIn: "2031-07-10" }), false, "4 nights do not fit");
  assert.equal(canCheckIn({ nights: takenAfter, rules: { ...seasonal, minNightsOn: {} }, checkIn: "2031-07-10" }), true);
  assert.equal(selectionProblem({ nights, rules: seasonal, checkIn: "2031-07-11", checkOut: "2031-07-13" }), "Stays checking in on 2031-07-11 are at least 4 nights");
  assert.equal(selectionStillOpen({ nights: takenAfter, rules: seasonal, checkIn: "2031-07-10", checkOut: "" }), false);
});

test("the frontend keeps no availability cache and no made-up blocked dates", () => {
  // The app's shared state (PLAN P4-1: the auth, villas and bookings providers).
  const contextDir = new URL("../src/context/", import.meta.url);
  const files = readdirSync(contextDir).filter((name) => /\.jsx?$/.test(name));
  assert.ok(files.includes("BookingsProvider.jsx"), "the bookings state is checked");
  for (const name of files) {
    const context = readFileSync(new URL(name, contextDir), "utf8");
    assert.doesNotMatch(context, /setItem\("sentilow_(bookings|blocked_dates)"/, name);
    assert.doesNotMatch(context, /getItem\("sentilow_(bookings|blocked_dates)"/, name);
    assert.doesNotMatch(context, /"2026-07-\d\d"/, name);
    assert.doesNotMatch(context, /isDateRangeAvailable/, name);
  }
  for (const view of ["BookingEngine.jsx", "Home.jsx"]) {
    const source = readFileSync(new URL(`../src/views/${view}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /isDateRangeAvailable|blockedDates/, `${view} asks the server`);
  }
});
