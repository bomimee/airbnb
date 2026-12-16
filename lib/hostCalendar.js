// The host's price calendar (PLAN P2-4) as pure functions over YYYY-MM-DD
// strings: what each day of the month on screen shows (the server builds it),
// and what the days the host picked can be given (the screen plans it).
//
// A night's price comes from nightlyRateDetail (lib/pricing.js), the function
// quotes and bookings are priced with, so the calendar shows what a new
// booking of that night would pay (invariant 4). A booking keeps the amount it
// was made for (invariant 5); the calendar shows it next to the new price.
import { addDays, consecutiveRuns, eachNight } from "./dates.js";

// Stays and blocks cover the nights [start, end) (invariant 2).
const covers = (start, end, night) => start <= night && night < end;

// One entry per night of [from, to): its price and where the price comes from
// (a date price, a season, the weekend price or the base price), the fewest
// nights of a stay checking in that day, and what holds the night: the host's
// own block, a booking on another channel (by channel name), or an active
// booking or payment hold here (by id, one of `bookings`). For hosts only:
// bookings are guests' (invariant 10).
//   blocks:   availability_blocks rows { start_date, end_date, source, channel }
//   bookings: active bookings { id, check_in_date, check_out_date }
export const hostCalendarDays = ({ from, to, rateDetailFor, minNightsOn, blocks, bookings }) =>
  eachNight(from, to).map((date) => {
    const rate = rateDetailFor(date);
    const holding = blocks.filter((block) => covers(block.start_date, block.end_date, date));
    const channels = [
      ...new Set(holding.filter((block) => block.source !== "manual").map((block) => block.channel ?? "another channel")),
    ].sort();
    const booking = bookings.find((row) => covers(row.check_in_date, row.check_out_date, date));
    return {
      date,
      price: rate.price,
      priceSource: rate.source,
      ruleId: rate.rule?.id ?? null,
      seasonId: rate.season?.id ?? null,
      seasonName: rate.season?.name ?? null,
      minNights: minNightsOn(date),
      blocked: holding.some((block) => block.source === "manual"),
      channel: channels.length > 0 ? channels.join(", ") : null,
      bookingId: booking?.id ?? null,
    };
  });

// Every day from `a` to `b`, both included, whichever comes first.
export const daysFromTo = (a, b) => {
  const [from, to] = a <= b ? [a, b] : [b, a];
  return [...eachNight(from, to), to];
};

// The runs of `dates` in a row as ranges of nights [startDate, endDate), as
// the block endpoints take them.
const nightRanges = (dates) =>
  consecutiveRuns(dates).map((run) => ({ startDate: run.startDate, endDate: addDays(run.endDate, 1) }));

// What the picked days allow, by the calendar's entries (`dayOf(date)`, the
// entries above; a day not loaded counts as unknown and is left out):
//   priceable:   days without a date price, which "가격 설정" saves; a night
//                has at most one date price (P2-2), so the others are edited
//                in the price list
//   withPrice:   how many picked days have a date price
//   booked:      how many priceable days hold a booking or payment hold; their
//                amounts stay as booked (invariant 5)
//   blockRanges: the free days (no booking, hold, block or other channel's
//                booking) as night ranges to block (invariant 3)
//   unblockRanges: the days the host blocked, as night ranges to unblock
//   skipped:     how many days blocking leaves out, by why
export const planForPicked = (picked, dayOf) => {
  const days = [...new Set(picked)].sort().map((date) => ({ date, day: dayOf(date) ?? null }));
  const known = days.filter(({ day }) => day !== null);
  const priceable = known.filter(({ day }) => day.ruleId === null);
  const free = known.filter(({ day }) => day.bookingId === null && !day.blocked && day.channel === null);
  return {
    priceable: priceable.map(({ date }) => date),
    withPrice: known.length - priceable.length,
    booked: priceable.filter(({ day }) => day.bookingId !== null).length,
    blockRanges: nightRanges(free.map(({ date }) => date)),
    unblockRanges: nightRanges(known.filter(({ day }) => day.blocked).map(({ date }) => date)),
    skipped: {
      booked: known.filter(({ day }) => day.bookingId !== null).length,
      blocked: known.filter(({ day }) => day.bookingId === null && day.blocked).length,
      channel: known.filter(({ day }) => day.bookingId === null && !day.blocked && day.channel !== null).length,
      unknown: days.length - known.length,
    },
  };
};
