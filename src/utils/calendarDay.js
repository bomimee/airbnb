// What a screen reader says for a day of the booking calendar (#196): the
// whole date, as the days of the months around it are on screen too, and what
// the guest has picked it for.
import { dayOfMonth, monthParts, weekdayOf } from "../../lib/dates.js";

export const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// "Friday, January 8, 2027, your check-in". `checkIn` and `checkOut` are ""
// until picked.
export const calendarDayName = (date, { checkIn = "", checkOut = "" } = {}) => {
  const { year, month } = monthParts(date);
  const day = `${WEEKDAY_NAMES[weekdayOf(date)]}, ${MONTH_NAMES[month - 1]} ${dayOfMonth(date)}, ${year}`;
  if (date === checkIn) return `${day}, your check-in`;
  if (date === checkOut) return `${day}, your check-out`;
  if (checkIn && checkOut && date > checkIn && date < checkOut) return `${day}, during your stay`;
  return day;
};
