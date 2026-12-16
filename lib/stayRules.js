// Which stays a villa takes (PLAN P1-5): how many guests, how many nights, and
// how far ahead. Booking creation, the availability endpoint and the public
// calendar all read these, so what the calendar offers is what a booking
// accepts. The values are per villa (properties columns, migration 004).
import { addMonths, nightsBetween } from "./dates.js";
import { seasonMinNights } from "./seasons.js";

export const stayRulesOf = (property) => ({
  maxGuests: Number(property.capacity),
  minNights: Number(property.min_nights),
  maxNights: Number(property.max_nights),
  bookingWindowMonths: Number(property.booking_window_months),
});

// The rules for a stay checking in on `checkIn`: the villa's, with the
// seasons' minimum nights for that night when they set one (PLAN P2-5,
// lib/seasons.js seasonMinNights). The villa's rules object itself when no
// season changes them.
export const stayRulesOn = (rules, seasons, checkIn) => {
  const minNights = seasonMinNights(seasons, checkIn);
  if (minNights === null) return rules;
  return { ...rules, minNights, minNightsCheckIn: checkIn };
};

// The first night that cannot be booked yet. A stay checks out on or before it.
export const bookingWindowEnd = (today, rules) => addMonths(today, rules.bookingWindowMonths);

const nightsText = (n) => `${n} ${n === 1 ? "night" : "nights"}`;

// Why the stay [checkIn, checkOut) does not fit the villa's rules, or null.
// The dates must already be valid with checkOut after checkIn (lib/validation.js).
// `guests` may be left out: the availability endpoint is asked without it.
// Messages are shown to guests.
export const stayRuleError = ({ checkIn, checkOut, guests, today, rules }) => {
  if (checkIn < today) return "Check-in date cannot be in the past";
  const nights = nightsBetween(checkIn, checkOut);
  if (nights < rules.minNights) {
    return rules.minNightsCheckIn
      ? `Stays checking in on ${rules.minNightsCheckIn} are at least ${nightsText(rules.minNights)}`
      : `This villa takes stays of at least ${nightsText(rules.minNights)}`;
  }
  if (nights > rules.maxNights) return `This villa takes stays of at most ${nightsText(rules.maxNights)}`;
  const windowEnd = bookingWindowEnd(today, rules);
  if (checkOut > windowEnd) return `Bookings are open for stays that check out by ${windowEnd}`;
  if (guests !== undefined && guests > rules.maxGuests) return `This villa sleeps at most ${rules.maxGuests} guests`;
  return null;
};
