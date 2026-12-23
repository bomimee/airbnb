// PLAN P1-7: other channels' calendars are imported as blocks, the villa's own
// calendar is exported for them, and neither side leaks guest details.
// Feeds come from a fake fetcher (no network).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { FeedError } from "../lib/icalFetch.js";
import { createFakePayPal, fakeWebhookHeaders } from "../lib/payments/fake.js";
import { parseCalendar, eventNights, importedStays } from "../lib/ical.js";

let env;
let host;
let guest;
let sync;
let server;
const feeds = new Map(); // url → text, or an Error to throw
const fetched = [];
const fakeFetch = async (url) => {
  fetched.push(url);
  const feed = feeds.get(url);
  if (feed instanceof Error) throw feed;
  if (feed === undefined) throw new FeedError("The calendar answered HTTP 404");
  return feed;
};

before(async () => {
  env = await startTestEnv();
  host = await env.createUser({ role: "host" });
  guest = await env.createUser({ name: "Private Guestname" });
  // After startTestEnv: the module imports db.js, which must see the test database.
  sync = await import("../lib/channelSync.js");
  server = await import("../server.js");
  sync.setFeedFetcher(fakeFetch);
});
after(async () => {
  sync?.setFeedFetcher(null);
  await env?.stop();
});
beforeEach(() => {
  fetched.length = 0;
});

let feedCounter = 0;
const feedUrl = () => `https://calendar.example-channel.test/ical/${++feedCounter}.ics`;

const vevent = (uid, start, end) =>
  ["BEGIN:VEVENT", `UID:${uid}`, `DTSTART;VALUE=DATE:${start.replace(/-/g, "")}`, `DTEND;VALUE=DATE:${end.replace(/-/g, "")}`, "SUMMARY:Reserved", "END:VEVENT"];
const ics = (...events) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", ...events.flat(), "END:VCALENDAR"].join("\r\n");

const addCalendar = (villaId, url, { name = "Airbnb", token = host.token } = {}) =>
  env.api(`/api/properties/${villaId}/ical/calendars`, { token, body: { name, url } });
const syncNow = (villaId, calendarId, { token = host.token, body } = {}) =>
  env.api(`/api/properties/${villaId}/ical/calendars/${calendarId}/sync`, { method: "POST", token, body });
const removeCalendar = (villaId, calendarId, { token = host.token } = {}) =>
  env.api(`/api/properties/${villaId}/ical/calendars/${calendarId}`, { method: "DELETE", token });
const settings = (villaId, { token = host.token } = {}) => env.api(`/api/properties/${villaId}/ical`, { token });

const book = (token, villaId, checkInDate, checkOutDate) =>
  env.api("/api/bookings", { token, body: { villaId, checkInDate, checkOutDate, guests: 2 } });
const block = (villaId, startDate, endDate) =>
  env.api(`/api/properties/${villaId}/blocks`, { token: host.token, body: { startDate, endDate } });
const unblock = (villaId, startDate, endDate) =>
  env.api(`/api/properties/${villaId}/blocks?startDate=${startDate}&endDate=${endDate}`, { method: "DELETE", token: host.token });
const available = async (villaId, from, to) =>
  (await env.api(`/api/properties/${villaId}/calendar?from=${from}&to=${to}`)).json.days.map((d) => d.available);

const blockRows = async (villaId) =>
  (
    await env.pool.query(
      "SELECT start_date, end_date, source, external_uid FROM availability_blocks WHERE villa_id = $1 ORDER BY start_date, source",
      [villaId],
    )
  ).rows;

// A villa with one channel calendar already imported from `text`.
const villaWithFeed = async (text) => {
  const villaId = await env.seedVilla();
  const url = feedUrl();
  feeds.set(url, text);
  const res = await addCalendar(villaId, url);
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.sync.ok, true, res.text);
  return { villaId, url, calendarId: res.json.calendar.id };
};

// ───────────── Import ─────────────

test("imported nights are taken: the calendar shows them unavailable and a booking on them is a 409", async () => {
  const { villaId, calendarId } = await villaWithFeed(ics(vevent("airbnb-1", daysFromNow(30), daysFromNow(33))));

  assert.deepEqual(await available(villaId, daysFromNow(29), daysFromNow(34)), [true, false, false, false, true]);
  assert.equal((await book(guest.token, villaId, daysFromNow(32), daysFromNow(35))).status, 409);
  assert.equal((await book(guest.token, villaId, daysFromNow(33), daysFromNow(35))).status, 201, "its check-out day is open");
  const availability = await env.api(
    `/api/properties/${villaId}/availability?checkInDate=${daysFromNow(28)}&checkOutDate=${daysFromNow(31)}`,
  );
  assert.equal(availability.json.available, false);

  assert.deepEqual(await blockRows(villaId), [
    { start_date: daysFromNow(30), end_date: daysFromNow(33), source: `ical:${calendarId}`, external_uid: "airbnb-1" },
  ]);
  const { json } = await settings(villaId);
  assert.equal(json.calendars.length, 1);
  assert.equal(json.calendars[0].importedStays, 1);
  assert.equal(json.calendars[0].lastError, null);
  assert.ok(json.calendars[0].lastSyncedAt);
});

test("an event the channel drops is released on the next sync; host blocks and other channels stay", async () => {
  const { villaId, url, calendarId } = await villaWithFeed(
    ics(vevent("keep", daysFromNow(40), daysFromNow(42)), vevent("drop", daysFromNow(45), daysFromNow(47))),
  );
  const other = feedUrl();
  feeds.set(other, ics(vevent("drop", daysFromNow(45), daysFromNow(46))));
  const otherCalendar = (await addCalendar(villaId, other, { name: "Booking.com" })).json.calendar.id;
  assert.equal((await block(villaId, daysFromNow(46), daysFromNow(48))).status, 201);

  feeds.set(url, ics(vevent("keep", daysFromNow(40), daysFromNow(42))));
  const res = await syncNow(villaId, calendarId);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json.result, { stays: 1, added: 0, removed: 1, holdsCancelled: 0 });

  assert.deepEqual(await blockRows(villaId), [
    { start_date: daysFromNow(40), end_date: daysFromNow(42), source: `ical:${calendarId}`, external_uid: "keep" },
    { start_date: daysFromNow(45), end_date: daysFromNow(46), source: `ical:${otherCalendar}`, external_uid: "drop" },
    { start_date: daysFromNow(46), end_date: daysFromNow(48), source: "manual", external_uid: null },
  ]);
  assert.deepEqual(await available(villaId, daysFromNow(44), daysFromNow(49)), [true, false, false, false, true]);
});

test("an event that moves is moved, and an unchanged feed changes nothing", async () => {
  const { villaId, url, calendarId } = await villaWithFeed(ics(vevent("stay", daysFromNow(50), daysFromNow(52))));
  const [before] = (await env.pool.query("SELECT id FROM availability_blocks WHERE villa_id = $1", [villaId])).rows;

  const same = await syncNow(villaId, calendarId);
  assert.deepEqual(same.json.result, { stays: 1, added: 0, removed: 0, holdsCancelled: 0 });
  assert.equal((await env.pool.query("SELECT id FROM availability_blocks WHERE villa_id = $1", [villaId])).rows[0].id, before.id);

  feeds.set(url, ics(vevent("stay", daysFromNow(51), daysFromNow(54))));
  assert.deepEqual((await syncNow(villaId, calendarId)).json.result, { stays: 1, added: 1, removed: 1, holdsCancelled: 0 });
  assert.deepEqual(await available(villaId, daysFromNow(50), daysFromNow(55)), [true, false, false, false, true]);
});

test("a feed that cannot be fetched or read changes nothing and shows the error (502)", async () => {
  const { villaId, url, calendarId } = await villaWithFeed(ics(vevent("stay", daysFromNow(60), daysFromNow(62))));
  const rows = await blockRows(villaId);

  for (const broken of [
    new FeedError("The calendar answered HTTP 500"),
    "<html><body>Please sign in</body></html>",
    ics(vevent("stay", daysFromNow(60), daysFromNow(62))).replace("END:VCALENDAR", ""), // cut off
  ]) {
    feeds.set(url, broken);
    const res = await syncNow(villaId, calendarId);
    assert.equal(res.status, 502, res.text);
    assert.equal(res.json.ok, false);
    assert.ok(res.json.error);
    assert.equal(res.json.calendar.lastError, res.json.error);
    assert.deepEqual(await blockRows(villaId), rows, "the last good import stays");
  }
  // The dashboard warns about it, wherever the host is looking.
  const failing = async () => (await env.api("/api/ical/conflicts", { token: host.token })).json.failingCalendars;
  const listed = (await failing()).find((c) => c.id === calendarId);
  assert.equal(listed.villaId, villaId);
  assert.ok(listed.lastError);

  feeds.set(url, ics(vevent("stay", daysFromNow(60), daysFromNow(62))));
  const good = await syncNow(villaId, calendarId);
  assert.equal(good.status, 200);
  assert.equal(good.json.calendar.lastError, null, "a good sync clears the error");
  assert.ok(!(await failing()).some((c) => c.id === calendarId));
});

test("a feed that suddenly has no bookings is held back until the host releases them", async () => {
  // A channel answering an empty calendar by mistake must not open every night it sold.
  const { villaId, url, calendarId } = await villaWithFeed(ics(vevent("a", daysFromNow(64), daysFromNow(66)), vevent("b", daysFromNow(67), daysFromNow(68))));
  const rows = await blockRows(villaId);
  feeds.set(url, ics());

  const held = await syncNow(villaId, calendarId);
  assert.equal(held.status, 409, held.text);
  assert.equal(held.json.needsConfirmation, true);
  assert.equal(held.json.calendar.needsConfirmation, true);
  assert.equal(held.json.calendar.lastError, sync.EMPTY_FEED_HELD);
  await sync.syncAllExternalCalendars();
  assert.deepEqual(await blockRows(villaId), rows, "neither sync now nor the schedule released them");
  assert.equal((await settings(villaId)).json.calendars[0].needsConfirmation, true);
  const warnings = (await env.api("/api/ical/conflicts", { token: host.token })).json.failingCalendars;
  assert.equal(warnings.find((c) => c.id === calendarId).needsConfirmation, true);

  assert.equal((await syncNow(villaId, calendarId, { body: { releaseAll: "yes" } })).status, 400);
  const released = await syncNow(villaId, calendarId, { body: { releaseAll: true } });
  assert.equal(released.status, 200, released.text);
  assert.deepEqual(released.json.result, { stays: 0, added: 0, removed: 2, holdsCancelled: 0 });
  assert.equal(released.json.calendar.lastError, null);
  assert.equal(released.json.calendar.needsConfirmation, false);
  assert.deepEqual(await blockRows(villaId), []);

  // With nothing imported, an empty feed is simply applied.
  const res = await syncNow(villaId, calendarId);
  assert.equal(res.status, 200);
});

test("a feed that cannot be saved is reported on the calendar and changes nothing", async () => {
  const { villaId, url, calendarId } = await villaWithFeed(ics(vevent("ok", daysFromNow(76), daysFromNow(78))));
  const rows = await blockRows(villaId);
  // A database failure while saving, made on purpose for one UID.
  await env.pool.query(`
    CREATE OR REPLACE FUNCTION p17_refuse_boom() RETURNS trigger AS $$
    BEGIN
      IF NEW.external_uid = 'boom' THEN RAISE EXCEPTION 'refused for the test'; END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql`);
  await env.pool.query("CREATE TRIGGER p17_refuse_boom BEFORE INSERT ON availability_blocks FOR EACH ROW EXECUTE FUNCTION p17_refuse_boom()");
  try {
    feeds.set(url, ics(vevent("boom", daysFromNow(79), daysFromNow(80))));
    const res = await syncNow(villaId, calendarId);
    assert.equal(res.status, 502, res.text);
    assert.match(res.json.calendar.lastError, /could not be saved/);
    assert.deepEqual(await blockRows(villaId), rows, "the transaction rolled back");

    // A new calendar whose first import fails to save is still created (201), with the error.
    const other = feedUrl();
    feeds.set(other, ics(vevent("boom", daysFromNow(81), daysFromNow(82))));
    const created = await addCalendar(villaId, other, { name: "Other" });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.json.sync.ok, false);
    assert.match(created.json.calendar.lastError, /could not be saved/);
  } finally {
    await env.pool.query("DROP TRIGGER p17_refuse_boom ON availability_blocks");
  }
});

test("a UID with a NUL byte is stored without it", async () => {
  const { villaId } = await villaWithFeed(ics(vevent("nul\u0000uid", daysFromNow(84), daysFromNow(85))));
  assert.deepEqual((await blockRows(villaId)).map((r) => r.external_uid), ["nuluid"]);
});

test("past events are not imported; yesterday's night is kept", async () => {
  const { villaId } = await villaWithFeed(
    ics(
      vevent("past", daysFromNow(-10), daysFromNow(-3)),
      vevent("ended-yesterday", daysFromNow(-3), daysFromNow(-1)),
      vevent("ends-today", daysFromNow(-2), daysFromNow(0)),
      vevent("soon", daysFromNow(2), daysFromNow(4)),
    ),
  );
  assert.deepEqual(
    (await blockRows(villaId)).map((r) => [r.external_uid, r.start_date, r.end_date]),
    [
      ["ends-today", daysFromNow(-1), daysFromNow(0)],
      ["soon", daysFromNow(2), daysFromNow(4)],
    ],
  );
});

const channelNights = async (villaId) =>
  (await env.pool.query("SELECT night, source, external_uid FROM channel_nights WHERE villa_id = $1 ORDER BY night, source", [villaId])).rows;
const nightsRecordedFrom = async (calendarId) =>
  (await env.pool.query("SELECT nights_recorded_from FROM external_calendars WHERE id = $1", [calendarId])).rows[0].nights_recorded_from;
const DAY_MS = 24 * 60 * 60_000;
// The sync of `text` as it runs `days` from now: that day at the villa, and
// fetched then (syncExternalCalendar takes both from the clock).
const syncOn = async ({ villaId, calendarId }, text, days, { releaseAll = false } = {}) => {
  const db = await import("../db.js");
  const today = daysFromNow(days);
  const stays = importedStays(parseCalendar(text), today);
  return db.applyCalendarImport({ villaId, calendarId, stays, fetchedAt: new Date(Date.now() + days * DAY_MS), today, releaseAll });
};

test("each sync records the passed nights its calendar blocked; they stay after the sync lets them go (#138)", async () => {
  const stay = vevent("stay", daysFromNow(-3), daysFromNow(1));
  const later = vevent("later", daysFromNow(2), daysFromNow(4));
  const unseen = vevent("unseen", daysFromNow(10), daysFromNow(12));
  const soon = vevent("soon", daysFromNow(30), daysFromNow(32));
  const calendar = await villaWithFeed(ics(stay, later, soon));
  const { villaId, calendarId } = calendar;
  const source = `ical:${calendarId}`;
  const night = (days, uid) => ({ night: daysFromNow(days), source, external_uid: uid });

  // The first sync records yesterday's night, the first it keeps; nights
  // before it never had. From then on every night is recorded.
  assert.deepEqual(await channelNights(villaId), [night(-1, "stay")]);
  assert.equal(await nightsRecordedFrom(calendarId), daysFromNow(-1));

  // Tomorrow's sync no longer keeps the night before: it stays recorded, and
  // tonight's, now passed, is added.
  assert.deepEqual(await syncOn(calendar, ics(stay, later, soon), 1), { stays: 3, added: 1, removed: 1, holdsCancelled: 0 });
  assert.deepEqual((await blockRows(villaId)).map((r) => [r.external_uid, r.start_date]), [
    ["stay", daysFromNow(0)],
    ["later", daysFromNow(2)],
    ["soon", daysFromNow(30)],
  ]);
  assert.deepEqual(await channelNights(villaId), [night(-1, "stay"), night(0, "stay")]);

  await syncOn(calendar, ics(stay, later, soon), 3);
  assert.deepEqual(await channelNights(villaId), [night(-1, "stay"), night(0, "stay"), night(2, "later")]);
  // The day after "later" checks out the channel no longer lists it: its
  // last night, which the sync before showed, is recorded before it goes.
  await syncOn(calendar, ics(unseen, soon), 4);
  assert.deepEqual((await blockRows(villaId)).map((r) => r.external_uid), ["unseen", "soon"]);
  assert.deepEqual(await channelNights(villaId), [night(-1, "stay"), night(0, "stay"), night(2, "later"), night(3, "later")]);

  // After days without a sync, a stay last seen still to come and gone from
  // the feed is not recorded: the channel may have let it go before its nights.
  await syncOn(calendar, ics(soon), 15);
  assert.deepEqual((await blockRows(villaId)).map((r) => r.external_uid), ["soon"]);
  assert.equal((await channelNights(villaId)).length, 4);
  assert.equal(await nightsRecordedFrom(calendarId), daysFromNow(-1), "kept from the first sync");
});

test("a sync held back for an empty feed records nothing; released, it records the nights the last sync showed (#138)", async () => {
  // Two events of one calendar on the same nights: one row a night, and the
  // sync does not fail.
  const calendar = await villaWithFeed(ics(vevent("a", daysFromNow(-3), daysFromNow(2)), vevent("b", daysFromNow(-2), daysFromNow(1))));
  const { villaId, calendarId } = calendar;
  const source = `ical:${calendarId}`;
  // Which event's UID a shared night keeps is not fixed.
  assert.deepEqual((await channelNights(villaId)).map((r) => [r.night, r.source]), [[daysFromNow(-1), source]]);

  assert.deepEqual(await syncOn(calendar, ics(), 1), { held: 1 });
  assert.equal((await channelNights(villaId)).length, 1);
  assert.equal((await blockRows(villaId)).length, 2, "held: nothing changed");

  // Released two days on: tonight's night, which today's sync showed sold,
  // is recorded; tomorrow's, last seen still to come, is not.
  const released = await syncOn(calendar, ics(), 2, { releaseAll: true });
  assert.equal(released.removed, 2);
  assert.deepEqual((await channelNights(villaId)).map((r) => r.night), [daysFromNow(-1), daysFromNow(0)]);
});

test("removing a channel calendar keeps the nights it recorded, and records those its blocks showed sold (#138)", async () => {
  const calendar = await villaWithFeed(ics(vevent("stay", daysFromNow(-3), daysFromNow(3))));
  const { villaId, calendarId } = calendar;
  const { deleteExternalCalendar } = await import("../db.js");
  // Removed tomorrow, before its first sync of the day: tonight's night,
  // which today's sync showed, is recorded too.
  assert.deepEqual(await deleteExternalCalendar(villaId, calendarId, daysFromNow(1)), { removedStays: 1 });
  assert.deepEqual(await blockRows(villaId), []);
  assert.deepEqual((await channelNights(villaId)).map((r) => [r.night, r.source]), [
    [daysFromNow(-1), `ical:${calendarId}`],
    [daysFromNow(0), `ical:${calendarId}`],
  ]);
});

const channelGaps = async (villaId) =>
  (await env.pool.query("SELECT source, from_night, to_night FROM channel_night_gaps WHERE villa_id = $1 ORDER BY from_night", [villaId])).rows.map(
    (row) => [row.source, row.from_night, row.to_night],
  );
const channelRecordings = async (villaId) =>
  (await env.pool.query("SELECT source, recorded_from FROM channel_recordings WHERE villa_id = $1 ORDER BY source", [villaId])).rows.map((row) => [
    row.source,
    row.recorded_from,
  ]);

test("a sync after days without one keeps the nights it may have missed as a gap; removing the calendar keeps its recorded start and adds the nights since its last sync (#142)", async () => {
  const feed = ics(vevent("stay", daysFromNow(-3), daysFromNow(1)), vevent("soon", daysFromNow(30), daysFromNow(32)));
  const calendar = await villaWithFeed(feed);
  const { villaId, calendarId } = calendar;
  const source = `ical:${calendarId}`;
  assert.deepEqual(await channelRecordings(villaId), [[source, daysFromNow(-1)]]);

  // A sync a day: nothing missed. A day without one: the next feed still
  // shows yesterday, and the last sync's day was recorded from its blocks.
  await syncOn(calendar, feed, 1);
  await syncOn(calendar, feed, 3);
  assert.deepEqual(await channelGaps(villaId), []);
  // Days without one: the nights after the last sync's day (3) and before
  // yesterday (9) may be missing.
  await syncOn(calendar, feed, 10);
  assert.deepEqual(await channelGaps(villaId), [[source, daysFromNow(4), daysFromNow(9)]]);
  // A sync held back for an empty feed is not a sync: the gap is counted
  // from the last one applied when one is.
  assert.deepEqual(await syncOn(calendar, ics(), 12), { held: 1 });
  assert.deepEqual(await channelGaps(villaId), [[source, daysFromNow(4), daysFromNow(9)]]);
  assert.equal((await channelRecordings(villaId)).length, 1, "recorded once");

  // Removed three days after its last sync: no feed tells of the nights
  // after that day, nor of its stay still to come (30 to 32), and nothing of
  // the nights between.
  const { deleteExternalCalendar } = await import("../db.js");
  assert.ok(await deleteExternalCalendar(villaId, calendarId, daysFromNow(13)));
  assert.deepEqual(await channelGaps(villaId), [
    [source, daysFromNow(4), daysFromNow(9)],
    [source, daysFromNow(11), daysFromNow(13)],
    [source, daysFromNow(30), daysFromNow(32)],
  ]);
  assert.deepEqual(await channelRecordings(villaId), [[source, daysFromNow(-1)]], "kept after the calendar is gone");

  // Removed the day after its last sync, with no stay to come: no gap.
  const other = await villaWithFeed(ics(vevent("stay", daysFromNow(-3), daysFromNow(1))));
  assert.ok(await deleteExternalCalendar(other.villaId, other.calendarId, daysFromNow(1)));
  assert.deepEqual(await channelGaps(other.villaId), []);
  // One that synced only before 034 (nothing recorded) counts from the day it
  // is removed. Of the nights since its last sync, ten days ago, the report
  // knows yesterday's on that day, so that night is a gap.
  const old = await env.seedVilla();
  const oldCalendar = await env.pool.query(
    `INSERT INTO external_calendars (villa_id, name, url, last_synced_at)
     VALUES ($1, 'Airbnb', 'https://example.test/o.ics', NOW() - INTERVAL '10 days') RETURNING id`,
    [old],
  );
  const oldSource = `ical:${oldCalendar.rows[0].id}`;
  assert.ok(await deleteExternalCalendar(old, oldCalendar.rows[0].id, daysFromNow(0)));
  assert.deepEqual(
    [await channelGaps(old), await channelRecordings(old)],
    [[[oldSource, daysFromNow(-1), daysFromNow(0)]], [[oldSource, daysFromNow(0)]]],
  );
  // One removed before it ever synced leaves nothing.
  const never = await env.seedVilla();
  const added = await env.pool.query("INSERT INTO external_calendars (villa_id, name, url) VALUES ($1, 'Airbnb', 'https://example.test/n.ics') RETURNING id", [never]);
  assert.ok(await deleteExternalCalendar(never, added.rows[0].id, daysFromNow(5)));
  assert.deepEqual([await channelGaps(never), await channelRecordings(never)], [[], []]);
});

test("a sync that fetched earlier than one already applied changes nothing, its error included", async () => {
  const { villaId, url, calendarId } = await villaWithFeed(ics(vevent("new", daysFromNow(70), daysFromNow(72))));
  const { applyCalendarImport, recordCalendarSyncError } = await import("../db.js");
  const earlier = new Date(Date.now() - 60 * 60_000);
  const stale = await applyCalendarImport({
    villaId,
    calendarId,
    stays: [{ uid: "old", start: daysFromNow(80), end: daysFromNow(81) }],
    fetchedAt: earlier,
  });
  assert.equal(stale, null);
  assert.deepEqual((await blockRows(villaId)).map((r) => r.external_uid), ["new"]);
  assert.deepEqual(await channelNights(villaId), [], "records nothing");
  assert.ok(feeds.has(url));

  // A failure fetched before the success does not mark the calendar failing.
  await recordCalendarSyncError(calendarId, "The calendar answered HTTP 500", earlier);
  const calendar = (await settings(villaId)).json.calendars[0];
  assert.equal(calendar.lastError, null);
  assert.ok(calendar.lastSyncedAt);
  const warnings = await env.api("/api/ical/conflicts", { token: host.token });
  assert.ok(!warnings.json.failingCalendars.some((c) => c.id === calendarId));
});

// ───────────── Holds and direct bookings ─────────────

test("an imported booking cancels a payment hold on those nights, but never a confirmed booking or a payment in progress", async () => {
  const villaId = await env.seedVilla();
  const url = feedUrl();
  feeds.set(url, ics());
  const calendarId = (await addCalendar(villaId, url)).json.calendar.id;

  const holder = await env.createUser();
  const payer = await env.createUser();
  const hold = await book(holder.token, villaId, daysFromNow(90), daysFromNow(92));
  assert.equal(hold.status, 201);
  const paying = await book(payer.token, villaId, daysFromNow(94), daysFromNow(96));
  assert.equal(paying.status, 201);
  await env.pool.query(
    `INSERT INTO payments (booking_id, provider, provider_reference, amount, amount_minor, currency, status, provider_capture_id, metadata)
     VALUES ($1, 'paypal', $2, 100, 10000, 'USD', 'pending', $3, '{}'::jsonb)`,
    [paying.json.booking.id, `ORDER-P17-${paying.json.booking.id}`, `CAPTURE-P17-${paying.json.booking.id}`],
  );
  const confirmed = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(98), checkOut: daysFromNow(101) });
  const elsewhere = await book(guest.token, villaId, daysFromNow(110), daysFromNow(112));
  assert.equal(elsewhere.status, 201);

  feeds.set(
    url,
    ics(vevent("a", daysFromNow(91), daysFromNow(93)), vevent("b", daysFromNow(95), daysFromNow(97)), vevent("c", daysFromNow(100), daysFromNow(103))),
  );
  const res = await syncNow(villaId, calendarId);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.result.holdsCancelled, 1);

  const status = async (id) => (await env.pool.query("SELECT booking_status FROM bookings WHERE id = $1", [id])).rows[0].booking_status;
  assert.equal(await status(hold.json.booking.id), "cancelled", "the hold whose payment had not started");
  assert.equal(await status(paying.json.booking.id), "pending", "a capture in progress is left to finish");
  assert.equal(await status(confirmed), "confirmed", "confirmed bookings are never cancelled automatically");
  assert.equal(await status(elsewhere.json.booking.id), "pending", "holds on other nights stay");

  // Both clashes are on the host's dashboard; the guest's name is not.
  const conflicts = (await settings(villaId)).json.conflicts;
  assert.deepEqual(
    conflicts.map((c) => [c.bookingId, c.channel, c.overlapStart, c.overlapEnd]),
    [
      [paying.json.booking.id, "Airbnb", daysFromNow(95), daysFromNow(96)],
      [confirmed, "Airbnb", daysFromNow(100), daysFromNow(101)],
    ],
  );
  const all = await env.api("/api/ical/conflicts", { token: host.token });
  assert.equal(all.status, 200);
  assert.ok(all.json.conflicts.some((c) => c.bookingId === confirmed && c.villaId === villaId));
  assert.ok(!JSON.stringify(all.json).includes("Private Guestname"));
});

test("a hold the sync cancelled cannot be paid; a live hold on nights another channel took is refused before PayPal", async () => {
  const paypal = createFakePayPal();
  server.setPaymentAdapter(paypal);
  try {
    const villaId = await env.seedVilla();
    const url = feedUrl();
    feeds.set(url, ics());
    const calendarId = (await addCalendar(villaId, url)).json.calendar.id;
    const payer = await env.createUser();

    // 1. The sync cancels the hold between the order and the capture.
    const first = (await book(payer.token, villaId, daysFromNow(200), daysFromNow(202))).json.booking;
    const order = await env.api(`/api/bookings/${first.id}/paypal-order`, { token: payer.token, body: {} });
    assert.equal(order.status, 201, order.text);
    feeds.set(url, ics(vevent("sold", daysFromNow(201), daysFromNow(203))));
    assert.equal((await syncNow(villaId, calendarId)).json.result.holdsCancelled, 1);
    const late = await env.api(`/api/bookings/${first.id}/paypal-capture`, { token: payer.token, body: { orderId: order.json.orderId } });
    assert.equal(late.status, 409, late.text);
    assert.equal(late.json.code, "HOLD_EXPIRED");

    // 2. A live hold whose nights an import covers (as when the sync skipped it
    //    because a capture was then in progress): no capture is attempted.
    const second = (await book(payer.token, villaId, daysFromNow(210), daysFromNow(212))).json.booking;
    const order2 = await env.api(`/api/bookings/${second.id}/paypal-order`, { token: payer.token, body: {} });
    await env.pool.query(
      `INSERT INTO availability_blocks (villa_id, start_date, end_date, source, external_uid) VALUES ($1, $2, $3, $4, 'raced')`,
      [villaId, daysFromNow(211), daysFromNow(212), `ical:${calendarId}`],
    );
    const refused = await env.api(`/api/bookings/${second.id}/paypal-capture`, { token: payer.token, body: { orderId: order2.json.orderId } });
    assert.equal(refused.status, 409, refused.text);
    assert.equal(refused.json.code, "DATES_TAKEN");
    assert.equal(paypal.calls.filter((c) => c.method === "captureOrder").length, 0, "no money moved");
  } finally {
    server.setPaymentAdapter(null);
  }
});

test("a live hold on nights another channel took gets no PayPal order (#147)", async () => {
  const paypal = createFakePayPal();
  server.setPaymentAdapter(paypal);
  try {
    const villaId = await env.seedVilla();
    const url = feedUrl();
    feeds.set(url, ics());
    const calendarId = (await addCalendar(villaId, url)).json.calendar.id;
    const payer = await env.createUser();
    const hold = (await book(payer.token, villaId, daysFromNow(220), daysFromNow(222))).json.booking;
    // As when the sync left the hold because a capture was then in progress.
    await env.pool.query(
      `INSERT INTO availability_blocks (villa_id, start_date, end_date, source, external_uid) VALUES ($1, $2, $3, $4, 'raced')`,
      [villaId, daysFromNow(221), daysFromNow(222), `ical:${calendarId}`],
    );

    const refused = await env.api(`/api/bookings/${hold.id}/paypal-order`, { token: payer.token, body: {} });
    assert.equal(refused.status, 409, refused.text);
    assert.equal(refused.json.code, "DATES_TAKEN");
    assert.match(refused.json.error, /not been charged/);
    assert.equal(paypal.calls.filter((c) => c.method === "createOrder").length, 0, "PayPal is not asked for an order");
    const payments = await env.pool.query("SELECT id FROM payments WHERE booking_id = $1", [hold.id]);
    assert.equal(payments.rowCount, 0, "no payment is recorded");

    // A hold on free nights of the same villa still gets its order.
    const other = (await book(payer.token, villaId, daysFromNow(230), daysFromNow(232))).json.booking;
    const order = await env.api(`/api/bookings/${other.id}/paypal-order`, { token: payer.token, body: {} });
    assert.equal(order.status, 201, order.text);

    // Nights another channel takes right up to the check-in, or from the
    // checkout on, leave the stay free ([check-in, checkout), invariant 2).
    const neighbour = await env.createUser();
    const between = (await book(neighbour.token, villaId, daysFromNow(240), daysFromNow(242))).json.booking;
    await env.pool.query(
      `INSERT INTO availability_blocks (villa_id, start_date, end_date, source, external_uid)
       VALUES ($1, $2, $3, $6, 'before'), ($1, $4, $5, $6, 'after')`,
      [villaId, daysFromNow(238), daysFromNow(240), daysFromNow(242), daysFromNow(244), `ical:${calendarId}`],
    );
    const betweenOrder = await env.api(`/api/bookings/${between.id}/paypal-order`, { token: neighbour.token, body: {} });
    assert.equal(betweenOrder.status, 201, betweenOrder.text);

    // An earlier payment's capture still with PayPal is answered first: it may
    // yet confirm the hold, so the guest is not told "not charged".
    const waiting = await env.createUser();
    const pending = (await book(waiting.token, villaId, daysFromNow(250), daysFromNow(252))).json.booking;
    const firstOrder = await env.api(`/api/bookings/${pending.id}/paypal-order`, { token: waiting.token, body: {} });
    assert.equal(firstOrder.status, 201, firstOrder.text);
    await env.pool.query("UPDATE payments SET provider_capture_id = 'CAPTURE-147' WHERE booking_id = $1", [pending.id]);
    await env.pool.query(
      `INSERT INTO availability_blocks (villa_id, start_date, end_date, source, external_uid) VALUES ($1, $2, $3, $4, 'during')`,
      [villaId, daysFromNow(250), daysFromNow(251), `ical:${calendarId}`],
    );
    const again = await env.api(`/api/bookings/${pending.id}/paypal-order`, { token: waiting.token, body: {} });
    assert.equal(again.status, 409, again.text);
    assert.equal(again.json.code, "PAYMENT_IN_PROGRESS");
  } finally {
    server.setPaymentAdapter(null);
  }
});

test("the sync lets go of a hold even right after its capture call got no answer: no double booking (#148)", async () => {
  const paypal = createFakePayPal();
  server.setPaymentAdapter(paypal);
  try {
    const villaId = await env.seedVilla();
    const url = feedUrl();
    feeds.set(url, ics());
    const calendarId = (await addCalendar(villaId, url)).json.calendar.id;
    const payer = await env.createUser();
    const held = (await book(payer.token, villaId, daysFromNow(260), daysFromNow(262))).json.booking;
    const order = await env.api(`/api/bookings/${held.id}/paypal-order`, { token: payer.token, body: {} });
    assert.equal(order.status, 201, order.text);
    paypal.nextCapture({ error: { kind: "unknown" } });
    const lost = await env.api(`/api/bookings/${held.id}/paypal-capture`, { token: payer.token, body: { orderId: order.json.orderId } });
    assert.equal(lost.status, 502, lost.text);

    // Another channel takes a night while PayPal may still be taking the
    // money. Keeping the hold would let that money confirm a stay the other
    // channel has sold too, so the hold goes now: money PayPal took is then
    // refunded in full (decided for zero double bookings; owner to confirm,
    // PLAN #148(3)).
    feeds.set(url, ics(vevent("sold-148", daysFromNow(261), daysFromNow(263))));
    assert.equal((await syncNow(villaId, calendarId)).json.result.holdsCancelled, 1);
    const row = (await env.pool.query("SELECT booking_status FROM bookings WHERE id = $1", [held.id])).rows[0];
    assert.equal(row.booking_status, "cancelled");
  } finally {
    server.setPaymentAdapter(null);
  }
});

test("money PayPal already took for a live hold is never refused for an imported night: confirmed, and shown as a clash", async () => {
  const paypal = createFakePayPal();
  server.setPaymentAdapter(paypal);
  try {
    const villaId = await env.seedVilla();
    const url = feedUrl();
    feeds.set(url, ics());
    const calendarId = (await addCalendar(villaId, url)).json.calendar.id;
    const payer = await env.createUser();
    const importOver = (booking, uid) =>
      env.pool.query(
        `INSERT INTO availability_blocks (villa_id, start_date, end_date, source, external_uid) VALUES ($1, $2, $3, $4, $5)`,
        [villaId, booking.check_in_date, booking.check_out_date, `ical:${calendarId}`, uid],
      );

    // 1. PayPal captured, the answer was lost, and the import came in between:
    //    the retried capture call records the payment instead of refusing it.
    const first = (await book(payer.token, villaId, daysFromNow(220), daysFromNow(222))).json.booking;
    const order1 = (await env.api(`/api/bookings/${first.id}/paypal-order`, { token: payer.token, body: {} })).json.orderId;
    paypal.captureBehindTheScenes(order1);
    await importOver(first, "after-capture");
    const paid = await env.api(`/api/bookings/${first.id}/paypal-capture`, { token: payer.token, body: { orderId: order1 } });
    assert.equal(paid.status, 200, paid.text);
    assert.equal(paid.json.outcome, "confirmed");
    assert.equal(paypal.calls.filter((c) => c.method === "captureOrder").length, 0, "not captured twice");

    // 2. The same through the webhook.
    const second = (await book(payer.token, villaId, daysFromNow(224), daysFromNow(226))).json.booking;
    const order2 = (await env.api(`/api/bookings/${second.id}/paypal-order`, { token: payer.token, body: {} })).json.orderId;
    paypal.captureBehindTheScenes(order2);
    await importOver(second, "before-webhook");
    const hook = await fetch(`${env.baseUrl}/api/webhooks/paypal`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...fakeWebhookHeaders() },
      body: paypal.captureEvent(order2),
    });
    assert.deepEqual(await hook.json(), { received: true, outcome: "confirmed" });

    const conflicts = (await settings(villaId)).json.conflicts;
    assert.deepEqual(
      conflicts.map((c) => [c.bookingId, c.bookingStatus]),
      [
        [first.id, "confirmed"],
        [second.id, "confirmed"],
      ],
    );
    assert.equal(paypal.calls.filter((c) => c.method === "refundCapture").length, 0);
  } finally {
    server.setPaymentAdapter(null);
  }
});

// ───────────── Host unblock (#40) ─────────────

test("the host's unblock frees only the host's own blocks; imported nights stay and are reported", async () => {
  const { villaId, calendarId } = await villaWithFeed(ics(vevent("ext", daysFromNow(120), daysFromNow(123))));
  assert.equal((await block(villaId, daysFromNow(118), daysFromNow(126))).status, 201);

  const res = await unblock(villaId, daysFromNow(121), daysFromNow(122));
  assert.equal(res.status, 200);
  assert.equal(res.json.importedKept, true);
  assert.deepEqual(await blockRows(villaId), [
    { start_date: daysFromNow(118), end_date: daysFromNow(121), source: "manual", external_uid: null },
    { start_date: daysFromNow(120), end_date: daysFromNow(123), source: `ical:${calendarId}`, external_uid: "ext" },
    { start_date: daysFromNow(122), end_date: daysFromNow(126), source: "manual", external_uid: null },
  ]);
  assert.equal((await unblock(villaId, daysFromNow(124), daysFromNow(125))).json.importedKept, false);

  const dates = await env.api("/api/blocked-dates", { token: host.token });
  assert.deepEqual(dates.json.blockedDates[villaId], [daysFromNow(118), daysFromNow(119), daysFromNow(120), daysFromNow(122), daysFromNow(123), daysFromNow(125)]);
  assert.deepEqual(dates.json.importedDates[villaId], {
    [daysFromNow(120)]: "Airbnb",
    [daysFromNow(121)]: "Airbnb",
    [daysFromNow(122)]: "Airbnb",
  });
});

test("overlapping imported stays show each night once, with every channel that has it", async () => {
  const { villaId } = await villaWithFeed(
    ics(vevent("x", daysFromNow(150), daysFromNow(153)), vevent("inside-x", daysFromNow(151), daysFromNow(152)), vevent("y", daysFromNow(152), daysFromNow(155))),
  );
  const url = feedUrl();
  feeds.set(url, ics(vevent("z", daysFromNow(154), daysFromNow(156))));
  assert.equal((await addCalendar(villaId, url, { name: "Booking" })).status, 201);
  const dates = await env.api("/api/blocked-dates", { token: host.token });
  assert.deepEqual(dates.json.importedDates[villaId], {
    [daysFromNow(150)]: "Airbnb",
    [daysFromNow(151)]: "Airbnb",
    [daysFromNow(152)]: "Airbnb",
    [daysFromNow(153)]: "Airbnb",
    [daysFromNow(154)]: "Airbnb, Booking",
    [daysFromNow(155)]: "Booking",
  });
});

test("removing a channel calendar releases the nights it imported", async () => {
  const { villaId, calendarId } = await villaWithFeed(ics(vevent("ext", daysFromNow(130), daysFromNow(132))));
  const res = await removeCalendar(villaId, calendarId);
  assert.equal(res.status, 200);
  assert.equal(res.json.removedStays, 1);
  assert.deepEqual(await blockRows(villaId), []);
  assert.deepEqual(await available(villaId, daysFromNow(130), daysFromNow(132)), [true, true]);
  assert.equal((await removeCalendar(villaId, calendarId)).status, 404);
});

// ───────────── Export ─────────────

test("the export has confirmed stays and host blocks, nothing else, and nothing about the guests", async () => {
  const { villaId } = await villaWithFeed(ics(vevent("imported", daysFromNow(150), daysFromNow(152))));
  const confirmed = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(140), checkOut: daysFromNow(143) });
  await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(144), checkOut: daysFromNow(145), bookingStatus: "cancelled" });
  await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(-5), checkOut: daysFromNow(-2) });
  assert.equal((await book(guest.token, villaId, daysFromNow(146), daysFromNow(148))).status, 201); // a payment hold
  assert.equal((await block(villaId, daysFromNow(155), daysFromNow(157))).status, 201);

  const { exportPath } = (await settings(villaId)).json;
  assert.match(exportPath, new RegExp(`^/ical/${villaId}/[A-Za-z0-9_-]{32}\\.ics$`));
  const res = await env.api(exportPath);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^text\/calendar/);
  assert.match(res.headers.get("cache-control"), /no-store/);

  assert.deepEqual(
    parseCalendar(res.text).map((e) => eventNights(e)),
    [
      { start: daysFromNow(140), end: daysFromNow(143) },
      { start: daysFromNow(155), end: daysFromNow(157) },
    ],
  );
  const { rows } = await env.pool.query("SELECT booking_number FROM bookings WHERE id = $1", [confirmed]);
  // UIDs are keyed hashes (tests/ical.test.js), so booking ids do not show either.
  for (const secret of ["Private Guestname", guest.email, rows[0].booking_number, "imported", "BK-"]) {
    assert.ok(!res.text.includes(secret), `the export must not contain ${secret}`);
  }
});

test("the export link needs its token; a new token retires the old link; the token is not public", async () => {
  const villaId = await env.seedVilla();
  const first = (await settings(villaId)).json.exportPath;
  assert.equal((await settings(villaId)).json.exportPath, first, "the same link until replaced");
  assert.equal((await env.api(first)).status, 200);

  const token = first.split("/").pop().replace(".ics", "");
  const wrong = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
  assert.equal((await env.api(`/ical/${villaId}/${wrong}.ics`)).status, 404);
  assert.equal((await env.api(`/ical/${villaId}/short.ics`)).status, 404);
  assert.equal((await env.api(`/ical/villa-unknown/${token}.ics`)).status, 404);
  const otherVilla = await env.seedVilla();
  assert.equal((await env.api(`/ical/${otherVilla}/${token}.ics`)).status, 404, "a token opens only its own villa");

  const rotated = await env.api(`/api/properties/${villaId}/ical/export-token`, { method: "POST", token: host.token });
  assert.equal(rotated.status, 200);
  assert.notEqual(rotated.json.exportPath, first);
  assert.equal((await env.api(first)).status, 404);
  assert.equal((await env.api(rotated.json.exportPath)).status, 200);

  const newToken = rotated.json.exportPath.split("/").pop().replace(".ics", "");
  const publicProperties = await env.api("/api/properties");
  assert.ok(!publicProperties.text.includes(newToken));
  assert.ok(!(await env.api(`/api/properties/${villaId}/calendar?from=${daysFromNow(1)}&to=${daysFromNow(2)}`)).text.includes(newToken));
});

// ───────────── Access and input ─────────────

test("channel endpoints are for hosts: 401 without login, 403 for a guest", async () => {
  const { villaId, calendarId } = await villaWithFeed(ics());
  const calls = [
    (opts) => settings(villaId, opts),
    (opts) => env.api("/api/ical/conflicts", opts),
    (opts) => env.api(`/api/properties/${villaId}/ical/export-token`, { method: "POST", ...opts }),
    (opts) => addCalendar(villaId, feedUrl(), opts),
    (opts) => syncNow(villaId, calendarId, opts),
    (opts) => removeCalendar(villaId, calendarId, opts),
  ];
  for (const call of calls) {
    assert.equal((await call({ token: null })).status, 401); // null: undefined would pick the host default
    assert.equal((await call({ token: guest.token })).status, 403);
  }
  assert.equal((await settings(villaId)).json.calendars.length, 1, "nothing was removed");
});

test("channel calendars: bad input is a 400, unknown villas and calendars a 404, duplicates a 409", async () => {
  const villaId = await env.seedVilla();
  const bad = [
    { name: "", url: feedUrl() },
    { name: "x".repeat(61), url: feedUrl() },
    { name: "Airbnb" },
    { name: "Airbnb", url: "ftp://calendar.example.org/x.ics" },
    { name: "Airbnb", url: "http://127.0.0.1/x.ics" },
    { name: "Airbnb", url: "http://169.254.169.254/latest/meta-data" },
    { name: "Airbnb", url: "http://localhost/x.ics" },
    { name: "Airbnb", url: "https://calendar.example.org:8080/x.ics" },
    { name: "Airbnb", url: `https://calendar.example.org/${"x".repeat(2000)}` },
  ];
  for (const body of bad) {
    const res = await env.api(`/api/properties/${villaId}/ical/calendars`, { token: host.token, body });
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
  }
  assert.equal(fetched.length, 0, "a refused address is never fetched");

  assert.equal((await addCalendar("villa-unknown", feedUrl())).status, 404);
  assert.equal((await settings("villa-unknown")).status, 404);

  const url = feedUrl();
  feeds.set(url, ics());
  const created = await addCalendar(villaId, url);
  assert.equal(created.status, 201);
  assert.equal((await addCalendar(villaId, url)).status, 409);

  const otherVilla = await env.seedVilla();
  assert.equal((await syncNow(otherVilla, created.json.calendar.id)).status, 404, "a calendar belongs to its villa");
  assert.equal((await removeCalendar(otherVilla, created.json.calendar.id)).status, 404);
  assert.equal((await syncNow(villaId, "abc")).status, 400);
  assert.equal((await syncNow(villaId, 999999)).status, 404);
});

test("a calendar whose first import fails is kept, with the error", async () => {
  const villaId = await env.seedVilla();
  const res = await addCalendar(villaId, feedUrl()); // the fake answers 404
  assert.equal(res.status, 201);
  assert.equal(res.json.sync.ok, false);
  assert.match(res.json.calendar.lastError, /404/);
  assert.equal(res.json.calendar.lastSyncedAt, null);
});

test("an imported stay is cut to yesterday: an old event does not expand into years of nights", async () => {
  const { villaId } = await villaWithFeed(ics(vevent("forever", "2000-01-01", "9999-12-31")));
  const [row] = await blockRows(villaId);
  assert.equal(row.start_date, daysFromNow(-1));
  assert.ok(row.end_date < "2031-01-01", row.end_date);
  const dates = await env.api("/api/blocked-dates", { token: host.token });
  assert.equal(dates.status, 200);
  assert.ok(Object.keys(dates.json.importedDates[villaId]).length < 1200);
});

test("the scheduled sync imports every calendar and survives one failing", async () => {
  const good = await villaWithFeed(ics());
  const failing = await env.seedVilla();
  await addCalendar(failing, feedUrl()); // answers 404
  const url = good.url;
  feeds.set(url, ics(vevent("scheduled", daysFromNow(160), daysFromNow(161))));
  await sync.syncAllExternalCalendars();
  assert.deepEqual((await blockRows(good.villaId)).map((r) => r.external_uid), ["scheduled"]);
});

test("a sync told to stop fetches no more calendars, and a fetch it cut off is not shown to the host as an error (#127)", async () => {
  await villaWithFeed(ics());
  await villaWithFeed(ics());
  const stopping = new AbortController();
  const signals = [];
  sync.setFeedFetcher(async (url, { signal } = {}) => {
    signals.push(signal);
    stopping.abort();
    throw new FeedError("The sync was stopped");
  });
  try {
    await sync.syncAllExternalCalendars({ signal: stopping.signal });
    assert.equal(signals.length, 1, "no calendar after the stop");
    assert.equal(signals[0], stopping.signal, "the fetch is told too");
    await sync.syncAllExternalCalendars({ signal: AbortSignal.abort() });
    assert.equal(signals.length, 1, "a stopped sync fetches nothing");
  } finally {
    sync.setFeedFetcher(fakeFetch);
  }
  const shown = await env.pool.query("SELECT COUNT(*)::int AS n FROM external_calendars WHERE last_error = 'The sync was stopped'");
  assert.equal(shown.rows[0].n, 0);
});

test("stopping the sync schedule tells the sync in progress to stop (#127)", async () => {
  let seen = null;
  const stop = sync.startCalendarSyncSchedule({
    intervalMinutes: 60,
    firstRunDelayMs: 0,
    sync: ({ signal }) => {
      seen = signal;
      return new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    },
  });
  const until = Date.now() + 5_000;
  while (!seen && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(seen?.aborted, false, "running");
  await stop();
  assert.equal(seen.aborted, true);
});

test("stopping the sync schedule waits for the sync in progress (#122)", async () => {
  let started = 0;
  let finish;
  // Every 12 ms: a timer left running would start a second sync once the first ends.
  const stop = sync.startCalendarSyncSchedule({
    intervalMinutes: 0.0002,
    firstRunDelayMs: 0,
    sync: () => {
      started += 1;
      return new Promise((resolve) => (finish = resolve));
    },
  });
  const until = Date.now() + 5_000;
  while (started === 0 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(started, 1);
  let stopped = false;
  const stopping = stop().then(() => (stopped = true));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(stopped, false, "waits for the sync in progress");
  finish();
  await stopping;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(started, 1, "no new sync after stop");
});
