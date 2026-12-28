// Nights: host blocks (P1-2), other channels' calendars (iCal, P1-7), the
// public calendar and the host's (P1-5, P2-4), and whether a stay is free.
import express from "express";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createBlockUnlessBooked,
  createExternalCalendar,
  deleteExternalCalendar,
  ensureIcalExportToken,
  getAllBlockedDates,
  getChannelStayRows,
  getExportRanges,
  getExternalCalendar,
  getHostCalendarHolds,
  getIcalExportToken,
  getImportConflicts,
  getPropertyByVillaId,
  getSeasonsByVillaId,
  getTakenRanges,
  listAllExternalCalendars,
  listExternalCalendars,
  replaceIcalExportToken,
  unblockNights,
} from "../db.js";
import { calendarDays } from "../lib/availability.js";
import { EMPTY_FEED_HELD, SYNC_INTERVAL_MINUTES, syncExternalCalendar } from "../lib/channelSync.js";
import { todayInVillaTz } from "../lib/dates.js";
import { channelStays } from "../lib/hostBookingList.js";
import { hostCalendarDays } from "../lib/hostCalendar.js";
import { isAnswerError } from "../lib/httpErrors.js";
import { buildCalendar, exportUid, icalTimestamp } from "../lib/ical.js";
import { checkFeedUrl, FeedError } from "../lib/icalFetch.js";
import { LIMITS, TOO_MANY_REQUESTS } from "../lib/rateLimits.js";
import { errorForLog } from "../lib/redact.js";
import { bookingWindowEnd, stayRuleError, stayRulesOf, stayRulesOn } from "../lib/stayRules.js";
import {
  availabilityQuerySchema,
  blockRequestSchema,
  calendarParamSchema,
  calendarQuerySchema,
  calendarSyncSchema,
  externalCalendarSchema,
  unblockQuerySchema,
} from "../lib/validation.js";
import { authenticate, optionalViewerId, requireRole } from "../services/auth.js";
import { limitRequests, validInput, villaIdParam } from "../services/requests.js";
import { loadVilla } from "../services/villas.js";

const router = express.Router();
router.param("villaId", villaIdParam);

router.get("/api/blocked-dates", authenticate, async (req, res) => {
  if (!["host", "admin"].includes(req.user.role)) {
    return res.status(403).json({ error: "Host access required" });
  }

  try {
    const { blockedDates, importedDates } = await getAllBlockedDates();
    res.json({ blockedDates, importedDates });
  } catch (error) {
    console.error("Failed to fetch blocked dates:", errorForLog(error));
    res.status(500).json({ error: "Failed to fetch blocked dates" });
  }
});

// Host blocks cover the nights [startDate, endDate), like stays (PLAN P1-3).
// Dates are checked strictly: DATE columns are read back as YYYY-MM-DD only
// (lib/pgTypes.js), so one stored "0050-01-01" or "2031-07-08 BC" would make
// every later read of the blocks fail.
router.post("/api/properties/:villaId/blocks", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  const input = validInput(res, blockRequestSchema, req.body);
  if (!input) return;
  const { startDate, endDate, reason } = input;

  try {
    const property = await getPropertyByVillaId(villaId);
    if (!property) {
      return res.status(404).json({ error: "Property not found" });
    }
    // Checked and inserted under the villa lock that booking creation also
    // takes, so a booking and a block never land on the same night.
    const block = await createBlockUnlessBooked({ villaId, startDate, endDate, reason: reason?.trim() || null });
    if (!block) {
      return res.status(409).json({
        error: "These dates include a booking or a guest's payment hold and cannot be blocked",
      });
    }
    res.status(201).json({ block });
  } catch (error) {
    console.error("Failed to block dates:", errorForLog(error));
    res.status(500).json({ error: "Failed to block dates" });
  }
});

// Unblocks the nights [startDate, endDate) given in the query string. Parts of
// a longer block outside that range stay blocked, and so do nights imported
// from another channel (importedKept: true when one of them is in the range).
router.delete("/api/properties/:villaId/blocks", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  const input = validInput(res, unblockQuerySchema, req.query);
  if (!input) return;
  const { startDate, endDate } = input;

  try {
    const property = await getPropertyByVillaId(villaId);
    if (!property) {
      return res.status(404).json({ error: "Property not found" });
    }
    const { importedKept } = await unblockNights(villaId, startDate, endDate);
    res.json({ success: true, importedKept });
  } catch (error) {
    console.error("Failed to unblock dates:", errorForLog(error));
    res.status(500).json({ error: "Failed to unblock dates" });
  }
});

// ───────────── Channel calendars, iCal (PLAN P1-7) ─────────────

const EXPORT_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/;
const newExportToken = () => randomBytes(24).toString("base64url");
const exportPathOf = (villaId, token) => `/ical/${encodeURIComponent(villaId)}/${token}.ics`;
const sameToken = (expected, given) =>
  typeof expected === "string" &&
  expected.length === given.length &&
  timingSafeEqual(Buffer.from(expected), Buffer.from(given));

const notFoundText = (res) => res.status(404).type("text/plain").send("Not found");

// Public, for other channels to import: the villa's confirmed stays and the
// host's own blocks as all-day "Not available" events. Nothing about guests or
// bookings (invariant 10). The token is the only key; a wrong one is the same
// 404 as an unknown villa.
router.get(
  "/ical/:villaId/:token.ics",
  // No cap on requests waiting for the count (#98): a channel may read every
  // villa's calendar at once from one address, and a refused read leaves our
  // bookings unblocked there until its next read.
  limitRequests(LIMITS.calendarExport, (req, res) => res.status(429).type("text/plain").send(TOO_MANY_REQUESTS), { waitCap: false }),
  async (req, res) => {
  const { villaId, token } = req.params;
  res.set("Cache-Control", "no-store");
  res.set("X-Robots-Tag", "noindex");
  if (!EXPORT_TOKEN_PATTERN.test(token)) return notFoundText(res);
  try {
    const stored = await getIcalExportToken(villaId);
    if (!sameToken(stored, token)) return notFoundText(res);
    const property = await getPropertyByVillaId(villaId);
    if (!property) return notFoundText(res);
    const ranges = (await getExportRanges(villaId, todayInVillaTz())).map((range) => ({
      uid: exportUid(token, range.kind, range.id),
      start: range.start_date,
      end: range.end_date,
    }));
    res
      .type("text/calendar; charset=utf-8")
      .send(buildCalendar({ name: `${property.title || villaId} - Sentilow`, ranges, stamp: icalTimestamp() }));
  } catch (error) {
    console.error("iCal export failed:", error.message);
    res.status(500).type("text/plain").send("Calendar unavailable");
  }
});

const calendarView = (calendar) => ({
  id: calendar.id,
  name: calendar.name,
  url: calendar.url,
  lastSyncedAt: calendar.last_synced_at,
  lastError: calendar.last_error,
  importedStays: calendar.imported_stays,
  // The last feed was empty and is held back until the host releases it.
  needsConfirmation: calendar.last_error === EMPTY_FEED_HELD,
});

const conflictView = (conflict) => ({
  bookingId: conflict.booking_id,
  bookingNumber: conflict.booking_number,
  villaId: conflict.villa_id,
  bookingStatus: conflict.booking_status,
  checkIn: conflict.check_in_date,
  checkOut: conflict.check_out_date,
  calendarId: conflict.calendar_id,
  channel: conflict.channel,
  overlapStart: conflict.start_date,
  overlapEnd: conflict.end_date,
});

// The villa's export path, its channel calendars and the direct bookings that
// clash with an imported one.
router.get("/api/properties/:villaId/ical", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  try {
    if (!(await getPropertyByVillaId(villaId))) return res.status(404).json({ error: "Property not found" });
    const token = await ensureIcalExportToken(villaId, newExportToken());
    const calendars = await listExternalCalendars(villaId);
    const conflicts = (await getImportConflicts(todayInVillaTz())).filter((c) => c.villa_id === villaId);
    res.json({
      exportPath: exportPathOf(villaId, token),
      syncIntervalMinutes: SYNC_INTERVAL_MINUTES,
      calendars: calendars.map(calendarView),
      conflicts: conflicts.map(conflictView),
    });
  } catch (error) {
    console.error("Failed to load channel calendars:", error.message);
    res.status(500).json({ error: "Failed to load channel calendars" });
  }
});

// Every villa's clashes and the channel calendars whose last sync failed (or
// is held back), for the dashboard's warning: a calendar that stopped syncing
// leaves its nights as they were, which the host must know about.
router.get("/api/ical/conflicts", authenticate, requireRole("host", "admin"), async (req, res) => {
  try {
    const conflicts = await getImportConflicts(todayInVillaTz());
    const failing = (await listAllExternalCalendars()).filter((c) => c.last_error);
    res.json({
      conflicts: conflicts.map(conflictView),
      failingCalendars: failing.map((c) => ({ villaId: c.villa_id, ...calendarView(c) })),
    });
  } catch (error) {
    console.error("Failed to load channel conflicts:", error.message);
    res.status(500).json({ error: "Failed to load channel conflicts" });
  }
});

// A new export URL; the old one stops working.
router.post("/api/properties/:villaId/ical/export-token", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  try {
    if (!(await getPropertyByVillaId(villaId))) return res.status(404).json({ error: "Property not found" });
    const token = await replaceIcalExportToken(villaId, newExportToken());
    res.json({ exportPath: exportPathOf(villaId, token) });
  } catch (error) {
    console.error("Failed to replace the export link:", error.message);
    res.status(500).json({ error: "Failed to replace the export link" });
  }
});

const syncOutcomeView = (outcome) =>
  outcome.ok
    ? { ok: true, result: outcome.result }
    : { ok: false, error: outcome.error, needsConfirmation: Boolean(outcome.needsConfirmation) };

// Adds a channel calendar and imports it once right away. The calendar is kept
// even if that first import fails (the error shows on it).
router.post("/api/properties/:villaId/ical/calendars", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  const input = validInput(res, externalCalendarSchema, req.body);
  if (!input) return;
  let url;
  try {
    url = checkFeedUrl(input.url).href;
  } catch (error) {
    return res.status(400).json({ error: `url: ${error instanceof FeedError ? error.message : "not a calendar address"}` });
  }
  try {
    if (!(await getPropertyByVillaId(villaId))) return res.status(404).json({ error: "Property not found" });
    const calendarId = await createExternalCalendar({ villaId, name: input.name, url });
    const sync = syncOutcomeView(await syncExternalCalendar(await getExternalCalendar(villaId, calendarId)));
    res.status(201).json({ calendar: calendarView(await getExternalCalendar(villaId, calendarId)), sync });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to add a channel calendar:", error.message);
    res.status(500).json({ error: "Failed to add the channel calendar" });
  }
});

router.delete("/api/properties/:villaId/ical/calendars/:calendarId", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  const input = validInput(res, calendarParamSchema, { calendarId: req.params.calendarId });
  if (!input) return;
  try {
    const removed = await deleteExternalCalendar(villaId, input.calendarId, todayInVillaTz());
    if (!removed) return res.status(404).json({ error: "Channel calendar not found" });
    res.json({ success: true, removedStays: removed.removedStays });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to remove a channel calendar:", error.message);
    res.status(500).json({ error: "Failed to remove the channel calendar" });
  }
});

// "Sync now". A feed that cannot be fetched, read or saved is a 502 and
// changes nothing. An empty feed while the calendar still blocks nights is a
// 409 (needsConfirmation) and changes nothing, unless { releaseAll: true }.
router.post("/api/properties/:villaId/ical/calendars/:calendarId/sync", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  const input = validInput(res, calendarParamSchema, { calendarId: req.params.calendarId });
  if (!input) return;
  const options = validInput(res, calendarSyncSchema, req.body ?? {});
  if (!options) return;
  try {
    const calendar = await getExternalCalendar(villaId, input.calendarId);
    if (!calendar) return res.status(404).json({ error: "Channel calendar not found" });
    const outcome = syncOutcomeView(await syncExternalCalendar(calendar, { releaseAll: options.releaseAll === true }));
    const after = await getExternalCalendar(villaId, input.calendarId);
    const status = outcome.ok ? 200 : outcome.needsConfirmation ? 409 : 502;
    res.status(status).json({ ...outcome, calendar: after && calendarView(after) });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Channel calendar sync failed:", error.message);
    res.status(500).json({ error: "Failed to sync the channel calendar" });
  }
});

// Public: which nights of [from, to) can be booked, their price, and the
// villa's stay rules (P1-5). Says nothing about who booked or why a night is
// blocked (invariant 10). A signed-in guest's own holds count as open for
// them (P1-6), except one whose payment PayPal may still be taking (#50, #154:
// getTakenRanges), whose nights then say yourPayment: true to them alone
// (#163); the answer differs per user, hence Vary.
router.get("/api/properties/:villaId/calendar", async (req, res) => {
  const { villaId } = req.params;
  const input = validInput(res, calendarQuerySchema, req.query);
  if (!input) return;
  const { from, to } = input;
  res.vary("Authorization");

  try {
    const { stayRules, rateFor, minNightsOn: minNightsFrom } = await loadVilla(villaId);
    const takenRanges = await getTakenRanges(villaId, from, to, undefined, {
      openHoldsOf: await optionalViewerId(req),
    });
    const today = todayInVillaTz();
    const windowEnd = bookingWindowEnd(today, stayRules);
    res.json({
      villaId,
      from,
      to,
      stayRules: {
        minNights: stayRules.minNights,
        maxNights: stayRules.maxNights,
        maxGuests: stayRules.maxGuests,
        lastCheckOut: windowEnd,
      },
      // Each day's minNights: the fewest nights of a stay checking in that
      // day (a season's, else stayRules.minNights; P2-5).
      days: calendarDays({ from, to, today, windowEnd, takenRanges, rateFor }).map((day) => ({
        ...day,
        minNights: minNightsFrom(day.date),
      })),
    });
  } catch (error) {
    if (isAnswerError(error)) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error("Calendar failed:", errorForLog(error));
    res.status(500).json({ error: "Failed to load calendar" });
  }
});

// The stays read from other channels' calendars, for the host's booking list
// next to this site's bookings (PLAN #183): the villa, the booking site, the
// calendar's name and the dates, all a calendar tells. Hosts and admins only.
router.get("/api/host/channel-stays", authenticate, requireRole("host", "admin"), async (req, res) => {
  try {
    res.json({ stays: channelStays(await getChannelStayRows()) });
  } catch (error) {
    console.error("Failed to load channel stays:", errorForLog(error));
    res.status(500).json({ error: "Failed to load other channels' stays" });
  }
});

// The host's price calendar (PLAN P2-4): for each night of [from, to) its price
// and where the price comes from (lib/pricing.js, as quotes charge it), the
// fewest nights of a stay checking in that day, and what holds the night; and
// the bookings holding nights with the amount each was booked for. A booking
// keeps that amount when prices change later (invariant 5): the calendar's
// prices are what a new booking would pay. Hosts and admins only, as it names
// bookings (invariant 10); it says nothing about who the guests are.
router.get("/api/properties/:villaId/host-calendar", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  const input = validInput(res, calendarQuerySchema, req.query);
  if (!input) return;
  const { from, to } = input;

  try {
    const { stayRules, rateDetailFor, minNightsOn: minNightsFrom } = await loadVilla(villaId);
    const { bookings, blocks } = await getHostCalendarHolds(villaId, from, to);
    const today = todayInVillaTz();
    res.json({
      villaId,
      from,
      to,
      today,
      stayRules: {
        minNights: stayRules.minNights,
        maxNights: stayRules.maxNights,
        maxGuests: stayRules.maxGuests,
        lastCheckOut: bookingWindowEnd(today, stayRules),
      },
      days: hostCalendarDays({ from, to, rateDetailFor, minNightsOn: minNightsFrom, blocks, bookings }),
      bookings: bookings.map((row) => ({
        id: row.id,
        bookingNumber: row.booking_number,
        checkInDate: row.check_in_date,
        checkOutDate: row.check_out_date,
        nights: row.nights,
        guests: row.guests,
        totalAmount: Number(row.total_amount),
        status: row.booking_status,
        paymentStatus: row.payment_status,
        holdExpiresAt: row.booking_status === "pending" ? row.hold_expires_at : null,
      })),
    });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Host calendar failed:", error.message);
    res.status(500).json({ error: "Failed to load the calendar" });
  }
});

// Whether the stay [checkInDate, checkOutDate) can be booked: the same stay
// rules and taken nights as booking creation (guests are not asked for). A stay
// that cannot be booked comes with a reason for the guest. Nights of their own
// stay PayPal may still be taking payment for are said to be that, to them
// alone, with yourPayment: true (#170, as the calendar's yourPayment, #163).
// An inverted or malformed range is a 400, not an answer (#24).
router.get("/api/properties/:villaId/availability", async (req, res) => {
  const { villaId } = req.params;
  const input = validInput(res, availabilityQuerySchema, req.query);
  if (!input) return;
  const { checkInDate, checkOutDate } = input;
  // A signed-in guest's own holds count as open for them, as in the calendar.
  res.vary("Authorization");

  try {
    const property = await getPropertyByVillaId(villaId);
    if (!property) {
      return res.status(404).json({ error: "Property not found" });
    }
    const reason = stayRuleError({
      checkIn: checkInDate,
      checkOut: checkOutDate,
      today: todayInVillaTz(),
      rules: stayRulesOn(stayRulesOf(property), await getSeasonsByVillaId(villaId), checkInDate),
    });
    if (reason) {
      return res.json({ available: false, reason });
    }
    const taken = await getTakenRanges(villaId, checkInDate, checkOutDate, undefined, {
      openHoldsOf: await optionalViewerId(req),
    });
    const yours = taken.filter((range) => range.your_payment === true).length;
    if (taken.length > 0 && yours === taken.length) {
      return res.json({
        available: false,
        reason: "PayPal may still be taking your payment for a stay you are holding on some of these nights; check it in My bookings",
        yourPayment: true,
      });
    }
    if (yours > 0) {
      return res.json({
        available: false,
        reason: "Some of these nights are not available, and PayPal may still be taking your payment for a stay you are holding on some of them; check it in My bookings",
        yourPayment: true,
      });
    }
    if (taken.length > 0) {
      return res.json({ available: false, reason: "Some of these nights are not available" });
    }
    res.json({ available: true });
  } catch (error) {
    console.error("Availability check failed:", errorForLog(error));
    res.status(500).json({ error: "Failed to check availability" });
  }
});

export default router;
