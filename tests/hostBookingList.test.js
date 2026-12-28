// PLAN #183: the host's booking list, with other channels' stays, by date and
// narrowed to a booking site and dates (lib/hostBookingList.js, and
// GET /api/host/channel-stays, routes/calendar.js).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv } from "./helpers/testEnv.js";
import { channelSiteOf, channelStays, hostBookingList } from "../lib/hostBookingList.js";
import { addDays, todayInVillaTz } from "../lib/dates.js";

test("a channel calendar's booking site is read from its address, then from its name", () => {
  for (const [name, url, site] of [
    ["Airbnb", "https://www.airbnb.com/calendar/ical/1.ics?s=abc", "airbnb"],
    ["My calendar", "https://www.airbnb.co.kr/calendar/ical/1.ics", "airbnb"],
    ["My calendar", "https://ical.booking.com/v1/export?t=abc", "booking"],
    // The address says more than the name.
    ["Airbnb", "https://ical.booking.com/v1/export?t=abc", "booking"],
    // A channel manager's address: only the name tells.
    ["Booking.com Sunset", "https://manager.example.test/a.ics", "booking"],
    ["부킹닷컴", "https://manager.example.test/a.ics", "booking"],
    ["에어비앤비", "https://manager.example.test/a.ics", "airbnb"],
    ["Agoda", "https://www.agoda.com/a.ics", "other"],
    // Not those sites' own addresses.
    ["Mine", "https://airbnb.com.example.test/a.ics", "other"],
    ["Mine", "https://notbooking.com/a.ics", "other"],
    ["Bookings", "not an address", "other"],
  ]) {
    assert.equal(channelSiteOf({ name, url }), site, `${name} ${url}`);
  }
});

const AIRBNB = { id: 7, name: "Airbnb", url: "https://www.airbnb.com/calendar/ical/1.ics" };
const block = (uid, start_date, end_date, source = "ical:7") => ({ villa_id: "sunset", source, external_uid: uid, start_date, end_date });
const night = (uid, date, source = "ical:7") => ({ villa_id: "sunset", source, external_uid: uid, night: date });

test("a stay in progress is one stay from its check-in, though its passed nights are kept apart", () => {
  const stays = channelStays({
    calendars: [AIRBNB],
    // Today is the 5th: the sync cut the block to the 4th on, and the 4th is
    // recorded as passed too.
    nights: [night("a", "2027-01-02"), night("a", "2027-01-03"), night("a", "2027-01-04"), night("old", "2026-12-31")],
    blocks: [block("a", "2027-01-04", "2027-01-08"), block("b", "2027-01-08", "2027-01-10")],
  });
  assert.deepEqual(
    stays.map((s) => [s.checkIn, s.checkOut]).sort(),
    [
      ["2026-12-31", "2027-01-01"],
      ["2027-01-02", "2027-01-08"],
      ["2027-01-08", "2027-01-10"],
    ],
  );
  assert.deepEqual(stays.find((s) => s.checkIn === "2027-01-02"), {
    villaId: "sunset",
    site: "airbnb",
    channel: "Airbnb",
    checkIn: "2027-01-02",
    checkOut: "2027-01-08",
  });
});

test("the same event id on another calendar or with a gap is another stay; a removed calendar has no name", () => {
  const stays = channelStays({
    calendars: [AIRBNB],
    nights: [night("a", "2027-01-01"), night("a", "2027-01-03"), night("a", "2027-01-02", "ical:99")],
    blocks: [],
  });
  assert.deepEqual(
    stays.map((s) => [s.site, s.channel, s.checkIn, s.checkOut]),
    [
      ["airbnb", "Airbnb", "2027-01-01", "2027-01-02"],
      ["airbnb", "Airbnb", "2027-01-03", "2027-01-04"],
      ["other", null, "2027-01-02", "2027-01-03"],
    ],
  );
});

const entry = (key, site, checkIn, checkOut, villaId = "sunrise") => ({ key, site, checkIn, checkOut, villaId });
const LIST = [
  entry("late", "direct", "2027-03-01", "2027-03-04"),
  entry("early", "airbnb", "2026-12-30", "2027-01-01"),
  entry("middle", "booking", "2027-01-31", "2027-02-02"),
  entry("sameDay", "direct", "2027-01-31", "2027-02-01", "sunset"),
];
const keys = (options) => hostBookingList(LIST, options).map((e) => e.key);

test("the list is by check-in, the earliest first, or the latest first when asked", () => {
  assert.deepEqual(keys(), ["early", "middle", "sameDay", "late"]);
  assert.deepEqual(keys({ latestFirst: true }), ["late", "middle", "sameDay", "early"]);
  // The list given is left as it was.
  assert.deepEqual(LIST.map((e) => e.key), ["late", "early", "middle", "sameDay"]);
});

test("the list is narrowed to a booking site and to the stays with a night in the dates", () => {
  assert.deepEqual(keys({ site: "direct" }), ["sameDay", "late"]);
  assert.deepEqual(keys({ site: "other" }), []);
  // Checked out on the 1st: no night in January.
  assert.deepEqual(keys({ from: "2027-01-01", to: "2027-01-31" }), ["middle", "sameDay"]);
  assert.deepEqual(keys({ from: "2027-02-01" }), ["middle", "late"]);
  assert.deepEqual(keys({ to: "2026-12-30" }), ["early"]);
  assert.deepEqual(keys({ from: "2027-01-31", to: "2027-01-31", site: "booking" }), ["middle"]);
});

let env;
before(async () => {
  env = await startTestEnv();
});
after(() => env?.stop());

test("hosts read other channels' stays; guests and visitors cannot, and no calendar address is sent", async () => {
  const host = await env.createUser({ role: "host" });
  const guest = await env.createUser();
  const villaId = await env.seedVilla();
  const today = todayInVillaTz();
  const url = "https://www.airbnb.com/calendar/ical/1.ics?s=secret-token";
  const calendar = await env.pool.query(
    "INSERT INTO external_calendars (villa_id, name, url) VALUES ($1, 'Airbnb', $2) RETURNING id",
    [villaId, url],
  );
  const source = `ical:${calendar.rows[0].id}`;
  await env.pool.query("INSERT INTO channel_nights (villa_id, night, source, external_uid) VALUES ($1, $2, $3, 'stay-1')", [
    villaId,
    addDays(today, -2),
    source,
  ]);
  await env.pool.query(
    `INSERT INTO availability_blocks (villa_id, start_date, end_date, source, external_uid) VALUES
       ($1, $2, $3, $4, 'stay-1'), ($1, $5, $6, 'manual', NULL)`,
    [villaId, addDays(today, -1), addDays(today, 2), source, addDays(today, 10), addDays(today, 12)],
  );

  assert.equal((await env.api("/api/host/channel-stays")).status, 401);
  assert.equal((await env.api("/api/host/channel-stays", { token: guest.token })).status, 403);
  const res = await env.api("/api/host/channel-stays", { token: host.token });
  assert.equal(res.status, 200, res.text);
  // The host's own block is not a stay.
  assert.deepEqual(
    res.json.stays.filter((stay) => stay.villaId === villaId),
    [{ villaId, site: "airbnb", channel: "Airbnb", checkIn: addDays(today, -2), checkOut: addDays(today, 2) }],
  );
  assert.ok(!res.text.includes("secret-token"), "the calendar's address stays on the server");
});
