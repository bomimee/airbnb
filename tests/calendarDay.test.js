// What a screen reader says for the days of the booking calendar (PLAN #196).
import assert from "node:assert/strict";
import { test } from "node:test";
import { calendarDayName, MONTH_NAMES } from "../src/utils/calendarDay.js";
import { addDays } from "../lib/dates.js";

test("#196 a day is named by its whole date", () => {
  assert.equal(calendarDayName("2027-01-08"), "Friday, January 8, 2027");
  assert.equal(calendarDayName("2028-02-29"), "Tuesday, February 29, 2028");
  assert.equal(calendarDayName("2027-12-31", { checkIn: "", checkOut: "" }), "Friday, December 31, 2027");
  // Every weekday and month, against the platform's own wording.
  const format = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric", year: "numeric" });
  for (let i = 0; i < 366; i += 1) {
    const date = addDays("2027-06-01", i);
    assert.equal(calendarDayName(date), format.format(new Date(`${date}T00:00:00Z`)));
  }
  assert.equal(MONTH_NAMES.length, 12);
});

test("#196 a picked day says what it was picked for", () => {
  const stay = { checkIn: "2027-01-30", checkOut: "2027-02-02" };
  assert.equal(calendarDayName("2027-01-29", stay), "Friday, January 29, 2027");
  assert.equal(calendarDayName("2027-01-30", stay), "Saturday, January 30, 2027, your check-in");
  assert.equal(calendarDayName("2027-01-31", stay), "Sunday, January 31, 2027, during your stay");
  assert.equal(calendarDayName("2027-02-01", stay), "Monday, February 1, 2027, during your stay");
  assert.equal(calendarDayName("2027-02-02", stay), "Tuesday, February 2, 2027, your check-out");
  assert.equal(calendarDayName("2027-02-03", stay), "Wednesday, February 3, 2027");
});

test("#196 with only a check-in picked, no other day is in the stay", () => {
  const stay = { checkIn: "2027-01-30", checkOut: "" };
  assert.equal(calendarDayName("2027-01-30", stay), "Saturday, January 30, 2027, your check-in");
  assert.equal(calendarDayName("2027-01-31", stay), "Sunday, January 31, 2027");
});
