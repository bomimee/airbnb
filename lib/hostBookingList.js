// The host's booking list (PLAN #183) as pure functions: this site's bookings
// and the stays read from other channels' calendars (iCal, P1-7) in one list,
// by date, narrowed to a booking site and to dates. Dates are YYYY-MM-DD
// strings and a stay covers the nights [checkIn, checkOut) (invariants 2, 9).
import { addDays, eachNight } from "./dates.js";

// Where a stay was booked. "other": a channel calendar that is neither.
export const BOOKING_SITES = ["direct", "booking", "airbnb", "other"];

const AIRBNB_HOST = /(^|\.)airbnb\.[a-z]{2,3}(\.[a-z]{2})?$/;
const BOOKING_HOST = /(^|\.)booking\.com$/;

// The booking site of a channel calendar: by the address its feed comes from,
// or else (a channel manager's feed) by the name the host gave it.
export const channelSiteOf = ({ name = "", url = "" }) => {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    /* no address to tell from */
  }
  if (AIRBNB_HOST.test(host)) return "airbnb";
  if (BOOKING_HOST.test(host)) return "booking";
  if (/air\s?bnb|에어\s?비앤비/i.test(name)) return "airbnb";
  if (/\bbooking(\.com)?\b|부킹/i.test(name)) return "booking";
  return "other";
};

// The stays other channels' calendars gave, one per event and run of nights:
//   blocks:    availability_blocks rows of channel calendars
//              { villa_id, source, external_uid, start_date, end_date }
//   nights:    channel_nights rows { villa_id, source, external_uid, night }
//   calendars: external_calendars rows { id, name, url }
// A sync keeps only the nights from yesterday on as blocks and records those
// that passed in channel_nights (#138), so a stay's nights come from both: a
// stay in progress is one stay from its check-in. (One already in progress
// when its calendar was added starts the day before that.) A calendar the
// host removed leaves its passed nights, without its name (channel: null).
export const channelStays = ({ blocks, nights, calendars }) => {
  const calendarOf = new Map(calendars.map((calendar) => [`ical:${calendar.id}`, calendar]));
  const events = new Map();
  const add = (row, dates) => {
    const key = JSON.stringify([row.villa_id, row.source, row.external_uid]);
    if (!events.has(key)) events.set(key, { row, dates: new Set() });
    for (const date of dates) events.get(key).dates.add(date);
  };
  for (const block of blocks) add(block, eachNight(block.start_date, block.end_date));
  for (const row of nights) add(row, [row.night]);

  const stays = [];
  for (const { row, dates } of events.values()) {
    const calendar = calendarOf.get(row.source);
    let stay = null;
    for (const night of [...dates].sort()) {
      if (stay?.checkOut === night) {
        stay.checkOut = addDays(night, 1);
        continue;
      }
      stay = {
        villaId: row.villa_id,
        site: calendar ? channelSiteOf(calendar) : "other",
        channel: calendar?.name ?? null,
        checkIn: night,
        checkOut: addDays(night, 1),
      };
      stays.push(stay);
    }
  }
  return stays;
};

// The list as the host asked for it: `site` one of BOOKING_SITES or "all";
// `from` and `to` ("" for open) keep the stays with a night on or between
// those dates; by check-in, the earliest first unless `latestFirst`.
// Entries: { site, villaId, checkIn, checkOut, ... }.
export const hostBookingList = (entries, { site = "all", from = "", to = "", latestFirst = false } = {}) => {
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return entries
    .filter((entry) => (site === "all" || entry.site === site) && (!from || entry.checkOut > from) && (!to || entry.checkIn <= to))
    .sort(
      (a, b) =>
        (latestFirst ? -1 : 1) * order(a.checkIn, b.checkIn) || order(a.villaId, b.villaId) || order(a.checkOut, b.checkOut),
    );
};
