// PLAN P1-5: the stay rules of a villa as pure functions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bookingWindowEnd, stayRuleError, stayRulesOf } from "../lib/stayRules.js";

const rules = { maxGuests: 4, minNights: 3, maxNights: 7, bookingWindowMonths: 18 };
const today = "2031-07-08";
const check = (checkIn, checkOut, guests) => stayRuleError({ checkIn, checkOut, guests, today, rules });

test("a stay fits when it starts today or later, has min..max nights and at most capacity guests", () => {
  assert.equal(check("2031-07-08", "2031-07-11", 4), null, "today, minimum nights, full capacity");
  assert.equal(check("2031-07-10", "2031-07-17", 1), null, "maximum nights");
  assert.match(check("2031-07-07", "2031-07-10", 2), /past/);
  assert.match(check("2031-07-10", "2031-07-12", 2), /at least 3 nights/);
  assert.match(check("2031-07-10", "2031-07-18", 2), /at most 7 nights/);
  assert.match(check("2031-07-10", "2031-07-13", 5), /at most 4 guests/);
  assert.equal(check("2031-07-10", "2031-07-13"), null, "without guests (availability) capacity is not checked");
  assert.match(
    stayRuleError({ checkIn: "2031-07-10", checkOut: "2031-07-10", today, rules: { ...rules, minNights: 1 } }),
    /at least 1 night$/,
  );
});

test("the booking window ends N months after today: the last stay checks out on that date", () => {
  assert.equal(bookingWindowEnd(today, rules), "2033-01-08");
  assert.equal(check("2033-01-05", "2033-01-08", 2), null);
  assert.match(check("2033-01-06", "2033-01-09", 2), /check out by 2033-01-08/);
  assert.equal(bookingWindowEnd("2031-08-31", { ...rules, bookingWindowMonths: 6 }), "2032-02-29");
});

test("stayRulesOf reads a properties row", () => {
  assert.deepEqual(stayRulesOf({ capacity: 6, min_nights: 2, max_nights: 30, booking_window_months: 18 }), {
    maxGuests: 6,
    minNights: 2,
    maxNights: 30,
    bookingWindowMonths: 18,
  });
});
