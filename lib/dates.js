// Calendar dates for stays, shared by the server and the browser.
//
// A date is a "YYYY-MM-DD" string (CLAUDE.md invariant 9). Strings compare in
// date order, so `a < b` works directly. Arithmetic goes through a day number
// built with Date.UTC and read back with getUTC*, so the machine's time zone
// never enters. Never build a local `Date` and take toISOString() from it: east
// of UTC that lands on the previous day (defect #12).
//
// A stay is [checkIn, checkOut): the nights are checkIn .. checkOut - 1.

export const VILLA_TIME_ZONE = "Asia/Makassar";

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;

const pad = (value, width) => String(value).padStart(width, "0");

// Days since 1970-01-01, or null when `value` is not a real YYYY-MM-DD date.
const dayNumberOrNull = (value) => {
  const match = typeof value === "string" ? DATE_PATTERN.exec(value) : null;
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const back = new Date(ms);
  // Date.UTC rolls 2031-02-30 over to March and maps years 0-99 to 19xx.
  if (back.getUTCFullYear() !== year || back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day) {
    return null;
  }
  return ms / MS_PER_DAY;
};

const toDayNumber = (value) => {
  const dayNumber = dayNumberOrNull(value);
  if (dayNumber === null) {
    throw new TypeError(`Expected a YYYY-MM-DD calendar date, got ${JSON.stringify(value)}`);
  }
  return dayNumber;
};

const fromDayNumber = (dayNumber) => {
  const d = new Date(dayNumber * MS_PER_DAY);
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1, 2)}-${pad(d.getUTCDate(), 2)}`;
};

const requireInteger = (n, name) => {
  if (!Number.isInteger(n)) throw new TypeError(`${name} must be an integer, got ${n}`);
};

// True only for an existing calendar date written exactly as YYYY-MM-DD.
export const isDateString = (value) => dayNumberOrNull(value) !== null;

export const addDays = (date, days) => {
  requireInteger(days, "days");
  return fromDayNumber(toDayNumber(date) + days);
};

// Whole days from `from` to `to`; negative when `to` is earlier.
export const nightsBetween = (from, to) => toDayNumber(to) - toDayNumber(from);

// The day of the week of a calendar date, 0 = Sunday … 6 = Saturday. Read from
// the date alone, so no time zone can move it to the day before.
export const weekdayOf = (date) => new Date(toDayNumber(date) * MS_PER_DAY).getUTCDay();

// The nights of the stay [checkIn, checkOut). Empty when checkOut <= checkIn.
export const eachNight = (checkIn, checkOut) => {
  const start = toDayNumber(checkIn);
  const end = toDayNumber(checkOut);
  const nights = [];
  for (let n = start; n < end; n += 1) nights.push(fromDayNumber(n));
  return nights;
};

// Dates grouped into runs of days in a row, in date order: [{ startDate,
// endDate }], both ends included. A repeated date counts once.
export const consecutiveRuns = (dates) => {
  const runs = [];
  for (const date of [...new Set(dates)].sort()) {
    const last = runs[runs.length - 1];
    if (last && addDays(last.endDate, 1) === date) last.endDate = date;
    else runs.push({ startDate: date, endDate: date });
  }
  return runs;
};

const villaDateFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: VILLA_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

// "Today" at the villa, whatever time zone this code runs in.
export const todayInVillaTz = (now = new Date()) => {
  const parts = {};
  for (const { type, value } of villaDateFormat.formatToParts(now)) parts[type] = value;
  return `${parts.year}-${parts.month}-${parts.day}`;
};

// { year, month } with month 1-12.
export const monthParts = (date) => {
  toDayNumber(date);
  return { year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)) };
};

export const dayOfMonth = (date) => {
  toDayNumber(date);
  return Number(date.slice(8, 10));
};

// The first day of the month `monthOffset` months after the month of `date`.
export const firstOfMonth = (date, monthOffset = 0) => {
  requireInteger(monthOffset, "monthOffset");
  const { year, month } = monthParts(date);
  const index = year * 12 + (month - 1) + monthOffset;
  const newYear = Math.floor(index / 12);
  return `${pad(newYear, 4)}-${pad(index - newYear * 12 + 1, 2)}-01`;
};

// The same day `months` months later, or that month's last day when it is
// shorter: 2026-08-31 + 18 months is 2028-02-29.
export const addMonths = (date, months) => {
  const first = firstOfMonth(date, months);
  const lastDay = dayOfMonth(addDays(firstOfMonth(date, months + 1), -1));
  return addDays(first, Math.min(dayOfMonth(date), lastDay) - 1);
};

// Six Sunday-first weeks covering the month of `date`, for a calendar grid.
export const monthGrid = (date) => {
  const first = firstOfMonth(date);
  const weekday = new Date(toDayNumber(first) * MS_PER_DAY).getUTCDay(); // 0 = Sunday
  const gridStart = addDays(first, -weekday);
  const month = first.slice(0, 7);
  return Array.from({ length: 42 }, (_, i) => {
    const day = addDays(gridStart, i);
    return { date: day, isCurrentMonth: day.slice(0, 7) === month };
  });
};
