// Which nights of a villa can be booked (PLAN P1-3), as pure functions over
// YYYY-MM-DD strings. The query that finds the taken ranges (active bookings
// and host blocks) is getTakenRanges in db.js; the booking check, the
// availability endpoint and the public calendar all read it.
//
// A night is named by the date it starts on. Every range here is half-open,
// [start, end): a stay or block ending on a date leaves that date's night free
// (CLAUDE.md invariant 2).
import { eachNight, isDateString, nightsBetween } from "./dates.js";

// Longest range one calendar request may ask for.
export const MAX_CALENDAR_NIGHTS = 366;
// Longest range one host block may cover (about two years). The host's block
// list expands blocks night by night, so a typo like 2207 must not be stored.
export const MAX_BLOCK_NIGHTS = 731;

// Why [from, to) is not a usable range of nights, or null when it is.
export const nightRangeError = (from, to, maxNights = Infinity) => {
  if (!isDateString(from) || !isDateString(to)) return "dates must be YYYY-MM-DD calendar dates";
  if (to <= from) return "the end date must be after the start date";
  if (nightsBetween(from, to) > maxNights) return `a range may cover at most ${maxNights} nights`;
  return null;
};

export const isNightTaken = (night, takenRanges) =>
  takenRanges.some((range) => range.start_date <= night && night < range.end_date);

// One entry per night of [from, to). Nights before `today` (the villa's date)
// cannot be booked, nor nights from `windowEnd` on (the end of the villa's
// booking window, lib/stayRules.js; none when left out). Nothing about who or
// what holds a taken night is included, except to the guest asking: a night of
// their own stay PayPal may still be taking payment for (a range marked
// `your_payment`, getTakenRanges) has yourPayment: true, so their calendar can
// say why it is taken (#163).
export const calendarDays = ({ from, to, today, windowEnd = null, takenRanges, rateFor }) =>
  eachNight(from, to).map((date) => ({
    date,
    available: date >= today && (windowEnd === null || date < windowEnd) && !isNightTaken(date, takenRanges),
    price: rateFor(date),
    ...(isNightTaken(date, takenRanges.filter((range) => range.your_payment === true)) ? { yourPayment: true } : {}),
  }));
