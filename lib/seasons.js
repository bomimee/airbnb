// A villa's seasons (PLAN P2-5) as pure functions over YYYY-MM-DD strings.
// Rows are price_seasons (migration 013) as db.js returns them: dates as text,
// NUMERIC as strings.
//
// A season covers the nights from its start to its end day, both included,
// like a date rule. A yearly one covers the same days every year: only the
// month and day of its dates count, and it may run past New Year (12-20 ~
// 01-05); February 29 counts as February 28 for it, so a yearly season that
// ends with February covers it in a leap year. Its nights cost either its
// fixed price or the night's usual rate (the weekend price on a weekend
// night, else the base price) adjusted by its rate. A season for one year
// wins over a yearly one on the nights they share; seasons of one kind never
// share a night (the server refuses it).
import { eachNight } from "./dates.js";

// The longest seasons: a one-year season is limited like a date rule; a yearly
// one must be shorter than a year so it never meets itself.
export const MAX_SEASON_DAYS = 731;
export const MAX_YEARLY_SEASON_DAYS = 365;
// How far a season's rate may move the usual rate: -50% to +300%.
export const MIN_SEASON_RATE = -0.5;
export const MAX_SEASON_RATE = 3;

const monthDay = (date) => date.slice(5);

// Whether `season` covers `night`.
export const seasonCovers = (season, night) => {
  if (!season.yearly) return season.start_date <= night && night <= season.end_date;
  const from = monthDay(season.start_date);
  const to = monthDay(season.end_date);
  // A yearly season never starts or ends on February 29 (lib/validation.js).
  const day = monthDay(night) === "02-29" ? "02-28" : monthDay(night);
  // Shorter than a year, so it runs past New Year exactly when its end's
  // month and day come before its start's.
  return from <= to ? from <= day && day <= to : day >= from || day <= to;
};

// The season pricing `night`, or null: one for that year before a yearly one.
export const seasonOn = (seasons, night) =>
  seasons.find((season) => !season.yearly && seasonCovers(season, night)) ??
  seasons.find((season) => season.yearly && seasonCovers(season, night)) ??
  null;

// Every month and day of a year, February 29 included.
const DAYS_OF_A_LEAP_YEAR = eachNight("2024-01-01", "2025-01-01");

// Whether seasons `a` and `b` share a night, in any year.
export const seasonsShareANight = (a, b) => {
  if (!a.yearly && !b.yearly) return a.start_date <= b.end_date && b.start_date <= a.end_date;
  if (a.yearly && b.yearly) return DAYS_OF_A_LEAP_YEAR.some((day) => seasonCovers(a, day) && seasonCovers(b, day));
  const [once, yearly] = a.yearly ? [b, a] : [a, b];
  return [...eachNight(once.start_date, once.end_date), once.end_date].some((day) => seasonCovers(yearly, day));
};

// A night's price in `season`, in cents: its fixed price (its weekend price on
// a `weekendNight` when it has one, PLAN P2-9), or `usualCents` (the night's
// weekend or base price) adjusted by its rate, half a cent up. The rate has at
// most four decimals, so this is whole numbers throughout.
const hasValue = (value) => value !== null && value !== undefined;
export const seasonNightCents = (season, usualCents, weekendNight = false) => {
  if (hasValue(season.price_per_night)) {
    const price = weekendNight && hasValue(season.weekend_price) ? season.weekend_price : season.price_per_night;
    return Math.round(Number(price) * 100);
  }
  const basisPoints = Math.round(Number(season.adjust_rate) * 10000);
  return Math.floor((usualCents * (10000 + basisPoints) + 5000) / 10000);
};

// The minimum stay the seasons set for a stay checking in on `checkIn`, or
// null: a one-year season's covering that night, else a yearly one's. A
// one-year season without one keeps the yearly season's it sits in.
export const seasonMinNights = (seasons, checkIn) => {
  const covering = seasons.filter((season) => seasonCovers(season, checkIn));
  const ofKind = (yearly) =>
    covering.find((season) => season.yearly === yearly && season.min_nights !== null && season.min_nights !== undefined)
      ?.min_nights;
  return ofKind(false) ?? ofKind(true) ?? null;
};

// The fewest nights a stay checking in on `checkIn` may have: the seasons'
// minimum for that night, else the villa's.
export const minNightsOn = (seasons, checkIn, villaMinNights) => seasonMinNights(seasons, checkIn) ?? villaMinNights;

// The seasons still to come (yearly ones, and one-year ones not ended before
// `today`) whose minimum stay is longer than `maxNights`: with the villa's
// longest stay at `maxNights`, no stay could check in during them (#70).
export const seasonsLongerThan = (seasons, maxNights, today) =>
  seasons.filter(
    (season) =>
      season.min_nights !== null &&
      season.min_nights !== undefined &&
      Number(season.min_nights) > maxNights &&
      (season.yearly || season.end_date >= today),
  );

// A season's dates for a message: "every year 12-20 ~ 01-05" or
// "2031-07-01 ~ 2031-07-31".
export const seasonDatesText = (season) =>
  season.yearly
    ? `every year ${monthDay(season.start_date)} ~ ${monthDay(season.end_date)}`
    : `${season.start_date} ~ ${season.end_date}`;
