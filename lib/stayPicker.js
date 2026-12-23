// Which dates the guest booking calendar lets a guest pick (PLAN P1-6), from
// the public calendar API: one `available` flag per night and the villa's stay
// rules ({ minNights, maxNights, maxGuests, lastCheckOut }), with each night's
// minimum stay as `rules.minNightsOn` ({ date: nights }; a season may change
// it for stays checking in that night, PLAN P2-5). The server decides
// what can be booked (lib/availability.js, lib/stayRules.js); this only keeps
// the calendar from offering what the server would refuse. Its last word is
// still the booking request, which may answer 409.
//
// A night is named by the date it starts on, and a stay is [checkIn, checkOut):
// the check-out day may be another stay's first night (CLAUDE.md invariant 2).
// An available night is already on or after the villa's today and before the
// end of the booking window, so those rules come with the flags.
import { addDays, eachNight, nightsBetween } from "./dates.js";
import { MAX_CALENDAR_NIGHTS } from "./availability.js";

// { "YYYY-MM-DD": true|false } from the calendar API's `days`.
export const nightsFromCalendarDays = (days) =>
  Object.fromEntries((days || []).map((day) => [day.date, day.available === true]));

// { "YYYY-MM-DD": true|false } from the calendar API's `days`: whether the
// night is of the guest's own stay PayPal may still be taking payment for
// (#163). Every night answered has a flag, so a later answer replaces it.
export const yourPaymentNightsFromCalendarDays = (days) =>
  Object.fromEntries((days || []).map((day) => [day.date, day.yourPayment === true]));

// { "YYYY-MM-DD": minimum nights } from the calendar API's `days`, for the
// days that have one.
export const minNightsFromCalendarDays = (days) =>
  Object.fromEntries((days || []).filter((day) => Number.isInteger(day.minNights)).map((day) => [day.date, day.minNights]));

// The fewest nights of a stay checking in on `checkIn`: that night's minimum
// when the calendar gave one, else the villa's.
export const minNightsFor = (rules, checkIn) => rules.minNightsOn?.[checkIn] ?? rules.minNights;

const nightsText = (n) => `${n} ${n === 1 ? "night" : "nights"}`;

// checkOutProblem's answer when the length and dates fit but a night is taken
// (or past, or beyond the booking window).
export const NIGHTS_NOT_AVAILABLE = "Some nights in that stay are not available";

// Why [checkIn, checkOut) cannot be picked, or null. A night the calendar has
// not answered for counts as not available. Messages are shown to guests.
export const checkOutProblem = ({ nights, rules, checkIn, checkOut }) => {
  if (!rules) return "Availability is still loading";
  if (!(checkOut > checkIn)) return "Check-out must be after check-in";
  const count = nightsBetween(checkIn, checkOut);
  const minNights = minNightsFor(rules, checkIn);
  if (count < minNights) {
    // As the server words it (lib/stayRules.js).
    return minNights === rules.minNights
      ? `This villa takes stays of at least ${nightsText(minNights)}`
      : `Stays checking in on ${checkIn} are at least ${nightsText(minNights)}`;
  }
  if (count > rules.maxNights) return `This villa takes stays of at most ${nightsText(rules.maxNights)}`;
  if (rules.lastCheckOut && checkOut > rules.lastCheckOut) {
    return `Bookings are open for stays that check out by ${rules.lastCheckOut}`;
  }
  if (!eachNight(checkIn, checkOut).every((night) => nights[night] === true)) {
    return NIGHTS_NOT_AVAILABLE;
  }
  return null;
};

export const canCheckOut = (input) => checkOutProblem(input) === null;

// A check-in is a night that starts some stay the villa takes: its shortest one.
export const canCheckIn = ({ nights, rules, checkIn }) =>
  Boolean(rules) &&
  canCheckOut({ nights, rules, checkIn, checkOut: addDays(checkIn, Math.max(1, minNightsFor(rules, checkIn))) });

// Why dates picked earlier (here, on the home search, or before a refused
// booking) can no longer be booked, or null. A check-in alone is judged by its
// shortest stay. Nights not loaded yet say nothing, so a selection is not
// dropped while its months load.
export const selectionProblem = ({ nights, rules, checkIn, checkOut }) => {
  if (!checkIn || !rules) return null;
  const end = checkOut || addDays(checkIn, Math.max(1, minNightsFor(rules, checkIn)));
  if (!eachNight(checkIn, end).every((night) => night in nights)) return null;
  return checkOutProblem({ nights, rules, checkIn, checkOut: end });
};

export const selectionStillOpen = (input) => selectionProblem(input) === null;

// What a guest is told when dates they picked earlier are let go
// (selectionProblem's answer, `problem`). A night of their own stay PayPal may
// still be taking payment for (yourPaymentNights) is not someone else's
// booking: they are told to check that payment (#163), and, when other nights
// are taken too, that as well.
const NIGHTS_TAKEN_NOTICE = "Some of the nights you picked are no longer available. The calendar is up to date; please choose other dates.";
const YOUR_PAYMENT_NOTICE = "PayPal may still be taking your payment for a stay you are holding on some of these nights. Check it in My bookings.";
export const lostSelectionNotice = ({ problem, nights = {}, yourPaymentNights = {}, rules, checkIn, checkOut }) => {
  if (problem !== NIGHTS_NOT_AVAILABLE) return `${problem}. Please choose other dates.`;
  const end = checkOut || addDays(checkIn, Math.max(1, minNightsFor(rules, checkIn)));
  const closed = eachNight(checkIn, end).filter((night) => nights[night] !== true);
  const yours = closed.filter((night) => yourPaymentNights[night] === true);
  if (yours.length === 0) return NIGHTS_TAKEN_NOTICE;
  return yours.length === closed.length ? YOUR_PAYMENT_NOTICE : `${NIGHTS_TAKEN_NOTICE} ${YOUR_PAYMENT_NOTICE}`;
};

// The nights [from, to) to ask the calendar API for: the visible grid, enough
// nights after it to tell whether its last days can start a stay, and the
// picked stay when it reaches outside the grid. One request covers at most
// MAX_CALENDAR_NIGHTS; past that the picked stay is left out, then the
// look-ahead is cut.
// What the Home search says when no villa can be booked for the dates: the
// answers are checkStayAvailability's, each available: false. A reason they
// all share is said as it is. Nights of the guest's own stay PayPal may still
// be taking payment for (yourPayment, #170) are said, and other dates are not
// suggested then: no other stay is held for them while that payment may still
// be taken (#152).
export const noVillaAvailableNotice = (answers) => {
  const reasons = [...new Set(answers.map((answer) => answer.reason).filter(Boolean))];
  const yourPayment = answers.some((answer) => answer.yourPayment);
  if (reasons.length === 1) return yourPayment ? `${reasons[0]}.` : `${reasons[0]}. Try other dates.`;
  return yourPayment
    ? "None of our villas is available for those dates, and PayPal may still be taking your payment for a stay you are holding on some of these nights. Check it in My bookings."
    : "Sorry, none of our villas is available for those dates. Try other dates.";
};

export const calendarFetchRange = ({ gridFirst, gridLast, checkIn = "", checkOut = "", minNights = 1 }) => {
  const gridTo = addDays(gridLast, 1 + Math.max(1, minNights));
  let from = checkIn && checkIn < gridFirst ? checkIn : gridFirst;
  let to = checkOut && checkOut > gridTo ? checkOut : gridTo;
  if (nightsBetween(from, to) > MAX_CALENDAR_NIGHTS) {
    from = gridFirst;
    to = gridTo;
  }
  if (nightsBetween(from, to) > MAX_CALENDAR_NIGHTS) to = addDays(from, MAX_CALENDAR_NIGHTS);
  return { from, to };
};
