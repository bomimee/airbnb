import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  isDateString,
  addDays,
  consecutiveRuns,
  addMonths,
  nightsBetween,
  eachNight,
  todayInVillaTz,
  monthParts,
  dayOfMonth,
  firstOfMonth,
  monthGrid,
} from "../lib/dates.js";

test("isDateString accepts only real calendar dates written as YYYY-MM-DD", () => {
  for (const ok of ["2031-07-08", "2032-02-29", "2000-02-29", "2031-12-31", "2031-01-01"]) {
    assert.equal(isDateString(ok), true, ok);
  }
  for (const bad of [
    "2031-02-29", // not a leap year
    "2100-02-29", // century, not a leap year
    "2031-04-31",
    "2031-13-01",
    "2031-00-10",
    "2031-07-00",
    "2031-7-8",
    "20310708",
    "today",
    "2031-07-08T00:00:00Z",
    " 2031-07-08",
    "0099-01-01", // Date.UTC would read this as 1999
    "",
    null,
    undefined,
    20310708,
    new Date("2031-07-08T00:00:00Z"),
  ]) {
    assert.equal(isDateString(bad), false, String(bad));
  }
});

test("addDays crosses month ends, year ends and leap days", () => {
  assert.equal(addDays("2031-01-31", 1), "2031-02-01");
  assert.equal(addDays("2031-02-28", 1), "2031-03-01");
  assert.equal(addDays("2032-02-28", 1), "2032-02-29");
  assert.equal(addDays("2032-02-29", 1), "2032-03-01");
  assert.equal(addDays("2031-12-31", 1), "2032-01-01");
  assert.equal(addDays("2032-01-01", -1), "2031-12-31");
  assert.equal(addDays("2031-03-01", -1), "2031-02-28");
  assert.equal(addDays("2031-07-08", 0), "2031-07-08");
  assert.equal(addDays("2031-07-08", 366), "2032-07-08");
});

test("addMonths keeps the day of the month, or ends on the last day of a shorter month", () => {
  assert.equal(addMonths("2026-12-11", 18), "2028-06-11");
  assert.equal(addMonths("2026-08-31", 18), "2028-02-29", "leap year");
  assert.equal(addMonths("2027-08-31", 18), "2029-02-28");
  assert.equal(addMonths("2031-01-31", 1), "2031-02-28");
  assert.equal(addMonths("2031-01-30", 3), "2031-04-30");
  assert.equal(addMonths("2031-03-31", -1), "2031-02-28");
  assert.equal(addMonths("2031-11-15", 2), "2032-01-15");
  assert.equal(addMonths("2031-07-08", 0), "2031-07-08");
  assert.throws(() => addMonths("2031-07-08", 1.5), TypeError);
  assert.throws(() => addMonths("2031-02-30", 1), TypeError);
});

test("nightsBetween counts whole days, negative when reversed", () => {
  assert.equal(nightsBetween("2031-07-08", "2031-07-11"), 3);
  assert.equal(nightsBetween("2031-12-30", "2032-01-02"), 3);
  assert.equal(nightsBetween("2032-02-28", "2032-03-01"), 2);
  assert.equal(nightsBetween("2031-02-28", "2031-03-01"), 1);
  assert.equal(nightsBetween("2031-07-08", "2031-07-08"), 0);
  assert.equal(nightsBetween("2031-07-11", "2031-07-08"), -3);
});

test("eachNight lists the nights of [checkIn, checkOut), checkout day excluded", () => {
  assert.deepEqual(eachNight("2032-02-27", "2032-03-02"), ["2032-02-27", "2032-02-28", "2032-02-29", "2032-03-01"]);
  assert.deepEqual(eachNight("2031-12-31", "2032-01-02"), ["2031-12-31", "2032-01-01"]);
  assert.deepEqual(eachNight("2031-07-08", "2031-07-09"), ["2031-07-08"]);
  assert.deepEqual(eachNight("2031-07-08", "2031-07-08"), []);
  assert.deepEqual(eachNight("2031-07-09", "2031-07-08"), []);
});

test("todayInVillaTz turns over at midnight Bali time (UTC+8)", () => {
  assert.equal(todayInVillaTz(new Date("2026-12-09T15:59:59.999Z")), "2026-12-09");
  assert.equal(todayInVillaTz(new Date("2026-12-09T16:00:00.000Z")), "2026-12-10");
  assert.equal(todayInVillaTz(new Date("2031-12-31T16:00:00.000Z")), "2032-01-01");
  assert.match(todayInVillaTz(), /^\d{4}-\d{2}-\d{2}$/);
});

test("month helpers", () => {
  assert.deepEqual(monthParts("2031-07-08"), { year: 2031, month: 7 });
  assert.equal(dayOfMonth("2031-07-08"), 8);
  assert.equal(firstOfMonth("2031-07-08"), "2031-07-01");
  assert.equal(firstOfMonth("2031-12-15", 1), "2032-01-01");
  assert.equal(firstOfMonth("2032-01-31", -1), "2031-12-01");
  assert.equal(firstOfMonth("2032-01-31", -13), "2030-12-01");
  assert.equal(firstOfMonth("2031-01-31", 1), "2031-02-01");
});

test("monthGrid is six Sunday-first weeks around the month", () => {
  // February 2031 starts on a Saturday.
  const feb = monthGrid("2031-02-14");
  assert.equal(feb.length, 42);
  assert.deepEqual(feb[0], { date: "2031-01-26", isCurrentMonth: false });
  assert.equal(new Date(`${feb[0].date}T00:00:00Z`).getUTCDay(), 0);
  assert.deepEqual(feb[6], { date: "2031-02-01", isCurrentMonth: true });
  assert.deepEqual(feb[33], { date: "2031-02-28", isCurrentMonth: true });
  assert.deepEqual(feb[34], { date: "2031-03-01", isCurrentMonth: false });
  assert.deepEqual(feb[41], { date: "2031-03-08", isCurrentMonth: false });
  assert.equal(feb.filter((d) => d.isCurrentMonth).length, 28);
  // June 2031 starts on a Sunday: no leading days from May.
  assert.deepEqual(monthGrid("2031-06-20")[0], { date: "2031-06-01", isCurrentMonth: true });
  // Leap February.
  assert.equal(monthGrid("2032-02-01").filter((d) => d.isCurrentMonth).length, 29);
});

test("invalid input throws instead of producing a wrong date", () => {
  assert.throws(() => addDays("2031-02-30", 1), TypeError);
  assert.throws(() => addDays("2031-07-08", 1.5), TypeError);
  assert.throws(() => nightsBetween("today", "2031-07-08"), TypeError);
  assert.throws(() => eachNight("2031-07-08", undefined), TypeError);
  assert.throws(() => firstOfMonth("2031-07", 1), TypeError);
  assert.throws(() => dayOfMonth("2031-07-32"), TypeError);
});

test("results do not depend on the machine's time zone", () => {
  // Defect #12: local-midnight Date + toISOString() shifts a day east of UTC.
  const script = `
    import("./lib/dates.js").then((d) => {
      console.log(JSON.stringify([
        d.addDays("2031-07-08", 1),
        d.eachNight("2031-12-30", "2032-01-02"),
        d.nightsBetween("2031-03-29", "2031-04-02"),
        d.monthGrid("2031-02-14")[0].date,
        d.todayInVillaTz(new Date("2026-12-09T16:00:00Z")),
      ]));
    });
  `;
  const outputs = ["UTC", "Asia/Makassar", "Asia/Seoul", "America/Los_Angeles", "Pacific/Kiritimati", "Europe/London"].map(
    (TZ) => {
      const run = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", env: { ...process.env, TZ } });
      assert.equal(run.status, 0, run.stderr);
      return run.stdout.trim();
    },
  );
  const expected = JSON.stringify([
    "2031-07-09",
    ["2031-12-30", "2031-12-31", "2032-01-01"],
    4,
    "2031-01-26",
    "2026-12-10",
  ]);
  for (const output of outputs) assert.equal(output, expected);
});

test("dates picked one by one group into runs of days in a row (PLAN P2-2)", () => {
  assert.deepEqual(consecutiveRuns([]), []);
  assert.deepEqual(consecutiveRuns(["2031-01-31", "2031-01-29", "2031-02-01", "2031-01-29", "2031-02-03"]), [
    { startDate: "2031-01-29", endDate: "2031-01-29" },
    { startDate: "2031-01-31", endDate: "2031-02-01" },
    { startDate: "2031-02-03", endDate: "2031-02-03" },
  ]);
  // Across a leap day and a year end.
  assert.deepEqual(consecutiveRuns(["2032-02-28", "2032-02-29", "2032-03-01", "2031-12-31", "2032-01-01"]), [
    { startDate: "2031-12-31", endDate: "2032-01-01" },
    { startDate: "2032-02-28", endDate: "2032-03-01" },
  ]);
});
