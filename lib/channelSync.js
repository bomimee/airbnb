// Imports other channels' calendars (PLAN P1-7): fetch the feed, read it, and
// make the calendar's imported blocks match it. A feed that cannot be fetched
// or read changes nothing: the last good import stays and the error is shown
// to the host. Runs every SYNC_INTERVAL_MINUTES (startCalendarSyncSchedule)
// and when the host asks.
import { fetchFeed, FeedError } from "./icalFetch.js";
import { IcalError, importedStays, parseCalendar } from "./ical.js";
import { todayInVillaTz } from "./dates.js";
import { applyCalendarImport, databaseNow, listAllExternalCalendars, recordCalendarSyncError } from "../db.js";

export const SYNC_INTERVAL_MINUTES = 15;

let fetchFeedText = fetchFeed;

// Tests swap in a fake; nothing else calls this.
export const setFeedFetcher = (fetcher) => {
  fetchFeedText = fetcher ?? fetchFeed;
};

// Shown (as last_error) while an empty feed is held back; HostDashboard offers
// to release the nights when it sees exactly this text.
export const EMPTY_FEED_HELD =
  "The channel's calendar came back empty, but the bookings imported from it before are still blocked here. " +
  "Check the channel: if it really has no bookings, release them.";

// { ok: true, result } or { ok: false, error } (a message for the host, also
// stored as the calendar's last_error), plus needsConfirmation: true when an
// empty feed was held back (applyCalendarImport; `releaseAll` applies it).
// result is null when the calendar was removed meanwhile or a later sync won.
// Calendar URLs are never logged: they carry the other channel's secret.
export const syncExternalCalendar = async (calendar, { releaseAll = false } = {}) => {
  const fetchedAt = await databaseNow();
  const today = todayInVillaTz();
  const fail = async (message, extra = {}) => {
    await recordCalendarSyncError(calendar.id, message, fetchedAt);
    return { ok: false, error: message, ...extra };
  };
  let stays;
  try {
    stays = importedStays(parseCalendar(await fetchFeedText(calendar.url)), today);
  } catch (error) {
    const known = error instanceof FeedError || error instanceof IcalError;
    if (!known) console.error(`[ical] calendar ${calendar.id} could not be read:`, error.message);
    return fail((known ? error.message : "The calendar could not be read").slice(0, 300));
  }
  let result;
  try {
    result = await applyCalendarImport({ villaId: calendar.villa_id, calendarId: calendar.id, stays, fetchedAt, today, releaseAll });
  } catch (error) {
    // Recorded, or the host would see no error while the channel's new
    // bookings never arrive.
    console.error(`[ical] calendar ${calendar.id} could not be saved:`, error.message);
    return fail(
      error.status === 503
        ? "The villa's calendar was busy. The next sync tries again"
        : "The bookings could not be saved. The next sync tries again",
    );
  }
  if (result?.held) return fail(EMPTY_FEED_HELD, { needsConfirmation: true });
  return { ok: true, result };
};

export const syncAllExternalCalendars = async () => {
  for (const calendar of await listAllExternalCalendars()) {
    try {
      const outcome = await syncExternalCalendar(calendar);
      if (outcome.ok && outcome.result?.holdsCancelled > 0) {
        console.log(`[ical] calendar ${calendar.id}: ${outcome.result.holdsCancelled} payment holds cancelled (nights sold on the channel)`);
      }
    } catch (error) {
      console.error(`[ical] calendar ${calendar.id} sync failed:`, error.message);
    }
  }
};

// Starts the periodic sync; returns a function that stops it. One run at a time.
// Returns a stop function: it stops the timers at once, and its promise
// settles when a sync in progress has finished (server shutdown waits for it,
// PLAN #122).
export const startCalendarSyncSchedule = ({
  intervalMinutes = SYNC_INTERVAL_MINUTES,
  firstRunDelayMs = 30_000,
  sync = syncAllExternalCalendars,
} = {}) => {
  let running = null;
  const run = () => {
    if (running) return;
    running = Promise.resolve()
      .then(() => sync())
      .catch((error) => console.error("[ical] sync run failed:", error.message))
      .finally(() => {
        running = null;
      });
  };
  const first = setTimeout(run, firstRunDelayMs);
  const timer = setInterval(run, intervalMinutes * 60_000);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
    return running ?? Promise.resolve();
  };
};
