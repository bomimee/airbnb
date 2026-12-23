// PLAN P1-7: reading other channels' iCal feeds into nights, writing the
// villa's own feed, and refusing feed addresses that reach private networks.
// Pure functions and a local socket only: no database, no internet.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import {
  buildCalendar,
  eventNights,
  exportUid,
  icalTimestamp,
  IcalError,
  importedStays,
  MAX_IMPORTED_STAYS,
  parseCalendar,
} from "../lib/ical.js";
import {
  checkFeedUrl,
  fetchFeed,
  FeedError,
  isPublicAddress,
  makePublicOnlyLookup,
  publicOnlyLookup,
  redirectTarget,
} from "../lib/icalFetch.js";

const fixture = (name) => readFileSync(new URL(`./fixtures/ical/${name}`, import.meta.url), "utf8");
const nightsByUid = (text) => Object.fromEntries(parseCalendar(text).map((e) => [e.uid, eventNights(e)]));

// ───────────── Reading ─────────────

test("all-day events: DTEND is exclusive, a missing DTEND is one night, folded lines are joined", () => {
  const events = parseCalendar(fixture("channel-allday.ics"));
  assert.equal(events.length, 3);
  assert.deepEqual(nightsByUid(fixture("channel-allday.ics")), {
    "1418fb94e984-a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6@example-channel.test": { start: "2027-05-10", end: "2027-05-13" },
    // folded with a tab: "folded-uid-part-one-" + "part-two@..."
    "folded-uid-part-one-part-two@example-channel.test": { start: "2027-05-20", end: "2027-06-01" },
    "date-without-value-param@example-channel.test": { start: "2027-06-05", end: "2027-06-06" },
  });
});

test("CRLF, CR and LF line endings read the same", () => {
  const lf = fixture("channel-allday.ics").replace(/\r\n/g, "\n");
  const expected = nightsByUid(lf);
  assert.deepEqual(nightsByUid(lf.replace(/\n/g, "\r\n")), expected);
  assert.deepEqual(nightsByUid(lf.replace(/\n/g, "\r")), expected);
  assert.deepEqual(nightsByUid(`\uFEFF${lf}`), expected, "a byte order mark is ignored");
});

test("timed events become the villa dates they cover (Asia/Makassar), whatever zone they are written in", () => {
  const nights = nightsByUid(fixture("channel-timed.ics"));
  // 17:00 UTC is 01:00 on the 11th in Bali: before noon, so the night of the
  // 10th is taken too. 03:00 UTC on the 12th is 11:00 there.
  assert.deepEqual(nights["utc-evening"], { start: "2027-06-10", end: "2027-06-12" });
  // 15:00 Seoul is 14:00 Bali; 11:00 Seoul on the 18th is 10:00 Bali: like a stay.
  assert.deepEqual(nights["seoul-stay"], { start: "2027-06-15", end: "2027-06-18" });
  // Floating time is villa time; the event's DURATION counts, not its alarm's.
  // It ends at 15:00 on the 3rd, after noon: the 3rd is taken too.
  assert.deepEqual(nights["floating-with-alarm"], { start: "2027-07-01", end: "2027-07-04" });
  // 10:00 to 15:00 on the 5th: the night before (its guest leaves at 11:00) and the 5th.
  assert.deepEqual(nights["same-day"], { start: "2027-07-04", end: "2027-07-06" });
  // A zone name this runtime does not know (quoted, with a colon) is read as
  // villa time, one more night on each side: it could be a day off either way.
  assert.deepEqual(nights["unknown-zone"], { start: "2027-07-31", end: "2027-08-04" });
  assert.deepEqual(nights["escaped,uid;x"], { start: "2027-07-20", end: "2027-07-21" }, "UID text is unescaped");
});

test("timed events round toward blocking at noon: an early start takes the night before, a late end that night", () => {
  const timed = (uid, start, end, zone = "") => [
    `UID:${uid}`,
    `DTSTART${zone}:${start}`,
    `DTEND${zone}:${end}`,
  ];
  const nights = nightsByUid(
    calendarOf(
      timed("noon", "20270610T150000", "20270612T120000"),
      timed("early-start", "20270610T020000", "20270612T110000"),
      timed("noon-start", "20270610T120000", "20270612T110000"),
      timed("after-noon", "20270610T150000", "20270612T120001"),
      timed("late-evening", "20270610T150000", "20270612T230000"),
      // Midnight to midnight in Tokyo (UTC+9) is 23:00 to 23:00 the day before in Bali.
      timed("tokyo", "20270610T000000", "20270612T000000", ";TZID=Asia/Tokyo"),
    ),
  );
  assert.deepEqual(nights.noon, { start: "2027-06-10", end: "2027-06-12" });
  assert.deepEqual(nights["early-start"], { start: "2027-06-09", end: "2027-06-12" });
  assert.deepEqual(nights["noon-start"], { start: "2027-06-10", end: "2027-06-12" });
  assert.deepEqual(nights["after-noon"], { start: "2027-06-10", end: "2027-06-13" });
  assert.deepEqual(nights["late-evening"], { start: "2027-06-10", end: "2027-06-13" });
  assert.deepEqual(nights.tokyo, { start: "2027-06-09", end: "2027-06-12" }, "the nights of the 10th and 11th are covered");
});

test("cancelled and free events are not imported; a repeating event refuses the feed", () => {
  const events = parseCalendar(fixture("channel-timed.ics"));
  const byUid = Object.fromEntries(events.map((e) => [e.uid, e]));
  assert.equal(byUid.cancelled.cancelled, true);
  assert.equal(byUid["free-time"].free, true);
  assert.equal(byUid.weekly.repeats, true);
  assert.equal(events.filter((e) => e.uid === "utc-evening").length, 1, "VTIMEZONE's DTSTART is not an event");

  // Only the first occurrence could be read; the others would look open.
  assert.throws(() => importedStays(events, "2027-01-01"), IcalError);
  const stays = importedStays(events.filter((e) => e.uid !== "weekly"), "2027-01-01");
  const uids = stays.map((s) => s.uid);
  assert.ok(!uids.includes("cancelled"));
  assert.ok(!uids.includes("free-time"));
  assert.deepEqual(uids, [...uids].sort((a, b) => stays.find((s) => s.uid === a).start.localeCompare(stays.find((s) => s.uid === b).start)), "sorted by start");
  // A repeating event that is free or cancelled does not block anything.
  const freeWeekly = { ...byUid.weekly, free: true };
  assert.doesNotThrow(() => importedStays([freeWeekly], "2027-01-01"));
});

const calendarOf = (...events) =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", ...events.flatMap((e) => ["BEGIN:VEVENT", ...e, "END:VEVENT"]), "END:VCALENDAR"].join("\r\n");
const allDay = (uid, start, end) => [`UID:${uid}`, `DTSTART;VALUE=DATE:${start.replace(/-/g, "")}`, `DTEND;VALUE=DATE:${end.replace(/-/g, "")}`];

test("an import keeps the nights from yesterday to the horizon (36 months and a week), each stay once", () => {
  const events = parseCalendar(
    calendarOf(
      allDay("ended-yesterday", "2027-03-01", "2027-03-09"),
      allDay("ends-today", "2027-03-05", "2027-03-10"),
      allDay("in-progress", "2027-03-08", "2027-03-12"),
      allDay("future", "2027-04-01", "2027-04-03"),
      allDay("future", "2027-04-01", "2027-04-03"),
      allDay("future", "2027-05-01", "2027-05-02"),
      allDay("beyond-horizon", "2030-03-17", "2030-03-19"),
      allDay("across-horizon", "2030-03-16", "2030-03-19"),
      allDay("forever", "1990-01-01", "9999-12-31"),
    ),
  );
  // Today is 2027-03-10. Yesterday's night stays (a request made just before
  // midnight still books it), older nights cannot be booked, and "until 9999"
  // must not become millions of nights.
  assert.deepEqual(importedStays(events, "2027-03-10"), [
    { uid: "ends-today", start: "2027-03-09", end: "2027-03-10" },
    { uid: "in-progress", start: "2027-03-09", end: "2027-03-12" },
    { uid: "forever", start: "2027-03-09", end: "2030-03-17" },
    { uid: "future", start: "2027-04-01", end: "2027-04-03" },
    { uid: "future", start: "2027-05-01", end: "2027-05-02" },
    { uid: "across-horizon", start: "2030-03-16", end: "2030-03-17" },
  ]);
});

test("an end too far to write as a date is cut to the horizon", () => {
  // P9999999D ends in the year 29406, and 23:59:59 UTC on 9999-12-31 is the
  // year 10000 in Bali: no YYYY-MM-DD holds them, so they are cut first.
  const events = parseCalendar(
    calendarOf(
      ["UID:huge", "DTSTART;VALUE=DATE:20270101", "DURATION:P9999999D"],
      ["UID:huge-timed", "DTSTART:20270101T060000Z", "DURATION:P99999999999D"],
      ["UID:year-10000", "DTSTART:20270101T060000Z", "DTEND:99991231T235959Z"],
    ),
  );
  assert.deepEqual(importedStays(events, "2027-01-01"), [
    { uid: "huge", start: "2027-01-01", end: "2030-01-08" },
    { uid: "huge-timed", start: "2027-01-01", end: "2030-01-08" },
    { uid: "year-10000", start: "2027-01-01", end: "2030-01-08" },
  ]);
});

test("one-off events far outside the window are skipped, whatever their dates; such a repeating one refuses the feed", () => {
  const events = parseCalendar(
    calendarOf(
      ["UID:year-1", "DTSTART;VALUE=DATE:00010101", "DTEND;VALUE=DATE:00010103"],
      ["UID:year-50", "DTSTART:00500101T100000Z", "DTEND:00500102T100000Z"],
      ["UID:year-500", "DTSTART;TZID=Asia/Seoul:05000101T100000", "DURATION:P3D"],
      ["UID:year-500-days", "DTSTART;VALUE=DATE:05000101", "DURATION:P30D"],
      ["UID:last-day", "DTSTART;VALUE=DATE:99991231"],
      ["UID:last-hour", "DTSTART:99991231T230000Z", "DTEND:99991231T235959Z"],
      // An end before its start keeps the start's night, however far back the end is.
      ["UID:backwards", "DTSTART;VALUE=DATE:20270110", "DTEND;VALUE=DATE:00010101"],
      ["UID:stay", "DTSTART;VALUE=DATE:20270201", "DTEND;VALUE=DATE:20270203"],
    ),
  );
  assert.deepEqual(importedStays(events, "2027-01-01"), [
    { uid: "backwards", start: "2027-01-10", end: "2027-01-11" },
    { uid: "stay", start: "2027-02-01", end: "2027-02-03" },
  ]);
  const ancientRepeat = parseCalendar(calendarOf(["UID:birthday", "DTSTART;VALUE=DATE:05000101", "RRULE:FREQ=YEARLY"]));
  assert.throws(() => importedStays(ancientRepeat, "2027-01-01"), IcalError);
});

test("a repeat that ended before today is skipped; one that may still repeat refuses the feed", () => {
  const weekly = (uid, rule, start = "20190105", end = "20190107") => [
    `UID:${uid}`,
    `DTSTART;VALUE=DATE:${start}`,
    `DTEND;VALUE=DATE:${end}`,
    `RRULE:${rule}`,
  ];
  const today = "2027-03-10";
  const ended = parseCalendar(calendarOf(weekly("ended", "FREQ=WEEKLY;UNTIL=20200101T000000Z"), allDay("stay", "2027-04-01", "2027-04-03")));
  assert.deepEqual(importedStays(ended, today).map((s) => s.uid), ["stay"]);
  // Its last occurrence may start on UNTIL and run past it: still current.
  const endsInside = parseCalendar(calendarOf(weekly("recent", "FREQ=WEEKLY;UNTIL=20270309", "20270302", "20270305")));
  assert.throws(() => importedStays(endsInside, today), IcalError);
  for (const rule of ["FREQ=WEEKLY", "FREQ=WEEKLY;COUNT=500", "FREQ=WEEKLY;UNTIL=20300101"]) {
    assert.throws(() => importedStays(parseCalendar(calendarOf(weekly("open", rule))), today), IcalError, rule);
  }
  const withRdate = parseCalendar(calendarOf([...weekly("rdate", "FREQ=WEEKLY;UNTIL=20200101"), "RDATE;VALUE=DATE:20270320"]));
  assert.throws(() => importedStays(withRdate, today), IcalError, "RDATE adds dates UNTIL does not bound");
  const twoRules = parseCalendar(calendarOf([...weekly("two-rules", "FREQ=YEARLY;UNTIL=20200101"), "RRULE:FREQ=WEEKLY"]));
  assert.throws(() => importedStays(twoRules, today), IcalError, "a second RRULE may still repeat");
  // DTSTART is an occurrence even when UNTIL is earlier: a stay now or later is current.
  for (const [start, end] of [["20270309", "20270314"], ["20270401", "20270405"]]) {
    const early = parseCalendar(calendarOf(weekly("until-before-start", "FREQ=DAILY;UNTIL=20200101", start, end)));
    assert.throws(() => importedStays(early, today), IcalError, start);
  }
});

test("control characters are removed from UIDs (PostgreSQL refuses NUL)", () => {
  const stays = importedStays(parseCalendar(calendarOf(allDay("a\u0000b\u0007c", "2027-04-01", "2027-04-02"))), "2027-01-01");
  assert.equal(stays[0].uid, "abc");
});

test("a missing UID is made from the dates; a very long one is hashed to fit", () => {
  const long = "x".repeat(400);
  const stays = importedStays(
    parseCalendar(calendarOf(["DTSTART;VALUE=DATE:20270401", "DTEND;VALUE=DATE:20270403"], allDay(long, "2027-04-05", "2027-04-06"))),
    "2027-01-01",
  );
  assert.equal(stays[0].uid, "no-uid:2027-04-01/2027-04-03");
  assert.match(stays[1].uid, /^sha256:[0-9a-f]{64}$/);
  assert.ok(stays[1].uid.length <= 255);
});

test("an inverted or empty range still takes its first night", () => {
  const events = parseCalendar(calendarOf(allDay("inverted", "2027-04-05", "2027-04-03"), allDay("empty", "2027-04-07", "2027-04-07")));
  assert.deepEqual(events.map((e) => eventNights(e)), [
    { start: "2027-04-05", end: "2027-04-06" },
    { start: "2027-04-07", end: "2027-04-08" },
  ]);
});

test("anything but a complete calendar is an error, never an empty import", () => {
  const full = fixture("channel-allday.ics");
  const broken = {
    "cut off": full.slice(0, full.lastIndexOf("END:VEVENT")),
    "no END:VCALENDAR": full.replace("END:VCALENDAR", ""),
    "an HTML page": "<!doctype html>\n<html><head><title>Sign in</title></head><body><a href=\"https://x.test/\">x</a></body></html>",
    "empty": "",
    "JSON": '{"error": "not found"}',
    "mismatched END": calendarOf(allDay("a", "2027-04-01", "2027-04-02")).replace("END:VEVENT", "END:VTODO"),
    "no DTSTART": calendarOf(["UID:a", "DTEND;VALUE=DATE:20270402"]),
    "impossible date": calendarOf(allDay("a", "2027-02-30", "2027-03-02")),
    "garbled time": calendarOf(["UID:a", "DTSTART:20270401T256000Z"]),
    "garbled duration": calendarOf(["UID:a", "DTSTART;VALUE=DATE:20270401", "DURATION:P"]),
  };
  for (const [what, text] of Object.entries(broken)) {
    assert.throws(() => parseCalendar(text), IcalError, what);
  }
});

test(`a feed with more than ${MAX_IMPORTED_STAYS} current stays is refused`, () => {
  const events = Array.from({ length: MAX_IMPORTED_STAYS + 1 }, (_, i) => allDay(`e${i}`, "2027-04-01", "2027-04-02"));
  assert.throws(() => importedStays(parseCalendar(calendarOf(...events)), "2027-01-01"), IcalError);
});

// ───────────── Writing ─────────────

test("the villa's feed: all-day events with CRLF lines of at most 75 octets, read back to the same nights", () => {
  const text = buildCalendar({
    name: "Villa Sunset, Seminyak — ünïcode name that is long enough to need folding across lines",
    ranges: [
      { uid: exportUid("t".repeat(32), "booking", 7), start: "2027-05-10", end: "2027-05-13" },
      { uid: exportUid("t".repeat(32), "block", 3), start: "2027-05-20", end: "2027-05-21" },
    ],
    stamp: icalTimestamp(new Date(Date.UTC(2027, 0, 2, 3, 4, 5))),
  });
  assert.ok(text.endsWith("\r\n"));
  const lines = text.slice(0, -2).split("\r\n");
  for (const line of lines) assert.ok(Buffer.byteLength(line, "utf8") <= 75, line);
  assert.ok(lines.some((l) => l.startsWith(" ")), "the long name is folded");
  assert.ok(text.includes("X-WR-CALNAME:Villa Sunset\\, Seminyak"), "text is escaped");
  assert.ok(text.includes("DTSTAMP:20270102T030405Z"));
  assert.equal((text.match(/SUMMARY:Not available/g) || []).length, 2);
  assert.deepEqual(
    parseCalendar(text).map((e) => eventNights(e)),
    [
      { start: "2027-05-10", end: "2027-05-13" },
      { start: "2027-05-20", end: "2027-05-21" },
    ],
  );
});

test("export UIDs are stable for a token, differ between tokens and say nothing about the booking", () => {
  const a = exportUid("a".repeat(32), "booking", 42);
  assert.equal(a, exportUid("a".repeat(32), "booking", 42));
  assert.notEqual(a, exportUid("b".repeat(32), "booking", 42));
  assert.notEqual(a, exportUid("a".repeat(32), "block", 42));
  assert.match(a, /^[0-9a-f]{32}@sentilow$/);
});

// ───────────── Feed addresses (SSRF) ─────────────

test("only public internet addresses count as public", () => {
  const notPublic = [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1",
    "0.0.0.0", "224.0.0.1", "255.255.255.255", "192.0.2.1", "198.18.0.1",
    "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::7f00:1",
    "2002:7f00:1::1", "2001:db8::1", "ff02::1", "::ffff:8.8.8.8", "not-an-ip",
  ];
  for (const address of notPublic) assert.equal(isPublicAddress(address), false, address);
  for (const address of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "2606:4700:4700::1111"]) {
    assert.equal(isPublicAddress(address), true, address);
  }
});

test("a feed address must be http(s), on the standard port, without credentials, and not a private host", () => {
  for (const ok of ["https://www.example-channel.test/calendar/ical/123.ics?s=abc", "http://calendar.example.org/feed.ics"]) {
    assert.equal(checkFeedUrl(ok).href, ok);
  }
  const refused = [
    "ftp://calendar.example.org/feed.ics",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "calendar.example.org/feed.ics",
    "https://user:pass@calendar.example.org/feed.ics",
    "https://calendar.example.org:8443/feed.ics",
    "http://127.0.0.1/feed.ics",
    "http://2130706433/feed.ics", // 127.0.0.1 as a number
    "http://0x7f000001/feed.ics",
    "http://[::1]/feed.ics",
    "http://[::ffff:169.254.169.254]/latest",
    "http://169.254.169.254/latest/meta-data/",
    "http://localhost/feed.ics",
    "http://db.internal/feed.ics",
    "http://printer.local/feed.ics",
    "http://intranet/feed.ics",
  ];
  for (const url of refused) assert.throws(() => checkFeedUrl(url), FeedError, url);
});

test("a name that resolves to a private address is refused when the socket looks it up", async () => {
  const error = await new Promise((resolve) => publicOnlyLookup("localhost", {}, (err) => resolve(err)));
  assert.ok(error instanceof FeedError, String(error));

  // One private address among public ones refuses them all.
  const answering = (addresses) => (hostname, options, callback) => callback(null, addresses);
  const lookUp = (addresses, options = {}) =>
    new Promise((resolve) => makePublicOnlyLookup(answering(addresses))("feed.example.org", options, (...args) => resolve(args)));
  const mixed = await lookUp([{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }]);
  assert.ok(mixed[0] instanceof FeedError);
  const [noError, address, family] = await lookUp([{ address: "93.184.216.34", family: 4 }]);
  assert.deepEqual([noError, address, family], [null, "93.184.216.34", 4]);
  const [, all] = await lookUp([{ address: "2606:4700:4700::1111", family: 6 }], { all: true });
  assert.deepEqual(all, [{ address: "2606:4700:4700::1111", family: 6 }]);
});

test("a redirect is checked like the first address", () => {
  const from = new URL("https://calendar.example.org/a.ics");
  assert.equal(redirectTarget(from, "/b.ics").href, "https://calendar.example.org/b.ics");
  assert.equal(redirectTarget(from, "https://cdn.example.net/c.ics").href, "https://cdn.example.net/c.ics");
  for (const location of ["http://127.0.0.1/x", "http://169.254.169.254/latest", "http://localhost/x", "file:///etc/passwd", "https://calendar.example.org:8443/x"]) {
    assert.throws(() => redirectTarget(from, location), FeedError, location);
  }
});

test("fetching a private address never sends the request", async () => {
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
    res.end("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    await assert.rejects(fetchFeed(`http://127.0.0.1:${port}/feed.ics`), FeedError);
    await assert.rejects(fetchFeed(`http://localhost:${port}/feed.ics`), FeedError);
    assert.equal(requests, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a feed fetch told to stop fails at once, without connecting (#127)", async () => {
  await assert.rejects(
    fetchFeed("https://calendar.example.com/feed.ics", { signal: AbortSignal.abort() }),
    (error) => error instanceof FeedError && /stopped/.test(error.message),
  );
});
