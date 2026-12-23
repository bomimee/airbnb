// GET /api/host/revenue-report (PLAN P7-2): the rows db.js reads for
// lib/revenueReport.js, and who may see the report.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { daysFromNow, startTestEnv } from "./helpers/testEnv.js";
import { randomUUID } from "node:crypto";
import { addDays, todayInVillaTz } from "../lib/dates.js";

let env;
let host;
let guest;

before(async () => {
  env = await startTestEnv();
  host = await env.createUser({ role: "host" });
  guest = await env.createUser();
});

after(async () => {
  await env?.stop();
});

const report = (query = "", token = host.token) => env.api(`/api/host/revenue-report${query}`, { token });

// A payment that took `minor` cents for the booking, and its refunds. `old`:
// one from before PayPal (Stripe, amount_minor NULL).
const pay = async (bookingId, minor, refunds = [], { status = "succeeded", old = false } = {}) => {
  const payment = await env.pool.query(
    `INSERT INTO payments (booking_id, provider, provider_reference, amount, amount_minor, currency, status, provider_capture_id)
     VALUES ($1, $2, $3, $4, $5, 'USD', $6, $7) RETURNING id`,
    old
      ? [bookingId, "stripe", `pi_${randomUUID()}`, minor / 100, null, status, null]
      : [bookingId, "paypal", `ORDER-${randomUUID()}`, minor / 100, minor, status, `CAPTURE-${randomUUID()}`],
  );
  for (const { kind, minor: refundMinor, status = "succeeded" } of refunds) {
    await env.pool.query(
      `INSERT INTO refunds (booking_id, payment_id, provider, kind, amount_minor, currency, status)
       VALUES ($1, $2, 'paypal', $3, $4, 'USD', $5)`,
      [bookingId, payment.rows[0].id, kind, refundMinor, status],
    );
  }
};

const block = (villaId, startDate, endDate, source = "manual") =>
  env.pool.query(
    `INSERT INTO availability_blocks (villa_id, start_date, end_date, source, external_uid) VALUES ($1, $2, $3, $4, $5)`,
    [villaId, startDate, endDate, source, source === "manual" ? null : `uid-${startDate}`],
  );

test("the host sees each month's nights, occupancy, average price and money from the bookings, payments and blocks", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  const book = (checkIn, checkOut, options = {}) => env.seedBooking({ villaId, guestId: guest.id, checkIn, checkOut, total: 300, ...options });

  // March: 3 nights paid 300 through PayPal, 50 of it refunded in PayPal, and
  // a refund that failed (not taken off, invariant 7, but counted as
  // unfinished).
  const march = await book("2025-03-10", "2025-03-13", { paymentStatus: "partially_refunded" });
  await pay(march, 30_000, [
    { kind: "external", minor: 5_000 },
    { kind: "cancellation", minor: 2_000, status: "failed" },
  ]);
  // A second payment for it that PayPal refunded for not confirming it: neither
  // that payment nor its refund is the booking's.
  await pay(march, 30_000, [{ kind: "unconfirmed_payment", minor: 30_000 }]);
  // March: paid before online payment (#8), no payment here: counts in full.
  await book("2025-03-20", "2025-03-22", { total: 200 });
  // A stay over March and April.
  await book("2025-03-31", "2025-04-02", { total: 200 });

  // Cancelled in April: paid 300, 200 back, 100 kept.
  const cancelled = await book("2025-04-10", "2025-04-13", { bookingStatus: "cancelled", paymentStatus: "partially_refunded" });
  await pay(cancelled, 30_000, [{ kind: "cancellation", minor: 20_000 }]);
  // Cancelled: the only payment was refunded for not confirming it. Nothing kept.
  const lateHold = await book("2025-04-20", "2025-04-23", { bookingStatus: "cancelled", paymentStatus: "refunded" });
  await pay(lateHold, 30_000, [{ kind: "unconfirmed_payment", minor: 30_000 }]);
  // Cancelled and marked paid with no payment here: kept money unknown. The
  // same for one paid before PayPal (amount_minor NULL).
  await book("2025-04-25", "2025-04-27", { bookingStatus: "cancelled", paymentStatus: "paid" });
  const stripe = await book("2025-04-27", "2025-04-28", { bookingStatus: "cancelled", paymentStatus: "paid" });
  await pay(stripe, 30_000, [], { old: true });
  // A hold: not sold.
  await book("2025-04-28", "2025-04-30", { bookingStatus: "pending", paymentStatus: "pending" });

  // May: 1 night the host closed.
  await block(villaId, "2025-05-10", "2025-05-11");
  // June: confirmed, and refunded in full in PayPal (the payment is
  // 'refunded'): the nights were sold, the money went back.
  const june = await book("2025-06-01", "2025-06-03", { total: 200, paymentStatus: "refunded" });
  await pay(june, 20_000, [{ kind: "external", minor: 20_000 }], { status: "refunded" });
  // July: cancelled, its full refund still being sent: still kept here.
  const july = await book("2025-07-10", "2025-07-12", { bookingStatus: "cancelled" });
  await pay(july, 30_000, [{ kind: "cancellation", minor: 30_000, status: "pending" }]);

  const res = await report("?year=2025");
  assert.equal(res.status, 200, res.text);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.json.year, 2025);
  assert.equal(res.json.currency, "USD");
  assert.equal(res.json.unknownCancellations, 2);
  assert.deepEqual(res.json.refundsInProgress, { count: 2, amount: 320 });
  const villa = res.json.villas.find((v) => v.villaId === villaId);
  assert.equal(villa.name, `Villa ${villaId}`);
  const [, , mar, apr, may, jun, jul] = villa.months;

  assert.equal(mar.month, "2025-03");
  assert.equal(mar.bookedNights, 3 + 2 + 1);
  // seedBooking stores price_per_night 100 and no stored price: room revenue
  // is 100 a night.
  assert.equal(mar.roomRevenue, 600);
  assert.equal(mar.adr, 100);
  assert.equal(mar.stayRevenue, 250 + 200 + 100);
  assert.equal(mar.cancellationRevenue, 0);
  assert.equal(mar.occupancy, Math.round((6 / 31) * 10000) / 10000);

  assert.equal(apr.bookedNights, 1);
  assert.equal(apr.stayRevenue, 100);
  assert.equal(apr.cancellationRevenue, 100);
  assert.equal(apr.revenue, 200);

  assert.equal(may.bookedNights, 0);
  assert.equal(may.blockedNights, 1);
  assert.equal(may.availableNights, 30);
  assert.equal(may.occupancy, 0);
  assert.equal(may.revenue, 0);
  // No channel calendar: nothing of other channels is missing.
  assert.equal(may.channelComplete, true);

  assert.equal(jun.bookedNights, 2);
  assert.equal(jun.roomRevenue, 200);
  assert.equal(jun.stayRevenue, 0);

  assert.equal(jul.bookedNights, 0);
  assert.equal(jul.cancellationRevenue, 300);

  assert.equal(villa.total.bookedNights, 9);
  assert.equal(villa.total.revenue, 1050);
  assert.ok(res.json.all.total.revenue >= 1050);

  // Another year has none of it.
  const other = await report("?year=2024");
  assert.equal(other.status, 200);
  const empty = other.json.villas.find((v) => v.villaId === villaId);
  assert.equal(empty.total.bookedNights, 0);
  assert.equal(empty.total.revenue, 0);
});

test("other channels' nights count from yesterday on; months before say theirs are missing", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  await env.pool.query("INSERT INTO external_calendars (villa_id, name, url) VALUES ($1, 'Airbnb', 'https://example.test/a.ics')", [villaId]);
  const start = daysFromNow(40);
  await block(villaId, start, addDays(start, 3), "ical:1");
  await block(villaId, daysFromNow(-1), daysFromNow(0), "ical:1");

  const ahead = await report(`?year=${start.slice(0, 4)}`);
  assert.equal(ahead.status, 200, ahead.text);
  assert.equal(ahead.json.channelKnownFrom, daysFromNow(-1));
  const villa = ahead.json.villas.find((v) => v.villaId === villaId);
  const row = villa.months[Number(start.slice(5, 7)) - 1];
  // A stay over a month end still adds its nights in this year.
  assert.ok(row.channelNights >= 1);
  assert.equal(row.channelComplete, true);

  const past = daysFromNow(-40);
  const behind = await report(`?year=${past.slice(0, 4)}`);
  const pastVilla = behind.json.villas.find((v) => v.villaId === villaId);
  assert.equal(pastVilla.months[Number(past.slice(5, 7)) - 1].channelComplete, false);
  assert.equal(pastVilla.total.channelComplete, false);
  // Yesterday's night, which a sync keeps, counts.
  const yesterday = daysFromNow(-1);
  const yesterdayReport = yesterday.slice(0, 4) === past.slice(0, 4) ? behind : await report(`?year=${yesterday.slice(0, 4)}`);
  const yesterdayVilla = yesterdayReport.json.villas.find((v) => v.villaId === villaId);
  assert.ok(yesterdayVilla.months[Number(yesterday.slice(5, 7)) - 1].channelNights >= 1);
});

test("other channels' recorded nights count after the sync lets them go; a villa is whole from the night its calendars were first recorded (#138)", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  const recordedFrom = daysFromNow(-60);
  const calendar = await env.pool.query(
    "INSERT INTO external_calendars (villa_id, name, url, nights_recorded_from) VALUES ($1, 'Airbnb', 'https://example.test/r.ics', $2) RETURNING id",
    [villaId, recordedFrom],
  );
  const night = daysFromNow(-30);
  // The same night from two calendars, one of them removed since: once.
  await env.pool.query(
    `INSERT INTO channel_nights (villa_id, night, source, external_uid) VALUES ($1, $2, $3, 'a'), ($1, $2, 'ical:999999', 'b')`,
    [villaId, night, `ical:${calendar.rows[0].id}`],
  );
  const villaIn = async (date) => {
    const res = await report(`?year=${date.slice(0, 4)}`);
    assert.equal(res.status, 200, res.text);
    const villa = res.json.villas.find((v) => v.villaId === villaId);
    return { villa, row: villa.months[Number(date.slice(5, 7)) - 1] };
  };

  const { villa, row } = await villaIn(night);
  assert.equal(villa.channelKnownFrom, recordedFrom);
  assert.equal(row.channelNights, 1);
  assert.equal(row.channelComplete, true);
  assert.equal((await villaIn(addDays(recordedFrom, -31))).row.channelComplete, false);

  // A calendar not recorded yet: the villa is whole only from yesterday.
  await env.pool.query("INSERT INTO external_calendars (villa_id, name, url) VALUES ($1, 'Booking.com', 'https://example.test/s.ics')", [villaId]);
  const unrecorded = await villaIn(night);
  assert.equal(unrecorded.villa.channelKnownFrom, daysFromNow(-1));
  assert.equal(unrecorded.row.channelNights, 1);
  assert.equal(unrecorded.row.channelComplete, false);
});

test("a villa whose channel calendar was removed is whole only from that calendar's recorded start, and nights a sync may have missed are marked (#142)", async () => {
  const villaId = await env.seedVilla({ price: 100 });
  const recordedFrom = daysFromNow(-60);
  // Its only calendar is gone; what it recorded, when, and a gap remain.
  await env.pool.query("INSERT INTO channel_recordings (villa_id, source, recorded_from) VALUES ($1, 'ical:999998', $2)", [villaId, recordedFrom]);
  const gapFrom = daysFromNow(-20);
  await env.pool.query("INSERT INTO channel_night_gaps (villa_id, source, from_night, to_night) VALUES ($1, 'ical:999998', $2, $3)", [
    villaId,
    gapFrom,
    addDays(gapFrom, 2),
  ]);
  const villaIn = async (date) => {
    const res = await report(`?year=${date.slice(0, 4)}`);
    assert.equal(res.status, 200, res.text);
    const villa = res.json.villas.find((v) => v.villaId === villaId);
    return { res, villa, row: villa.months[Number(date.slice(5, 7)) - 1] };
  };
  const { res, villa, row } = await villaIn(gapFrom);
  assert.equal(villa.channelKnownFrom, recordedFrom, "not whole before it, as while the calendar was there");
  assert.equal(row.channelComplete, false, "the gap's month");
  assert.deepEqual(villa.channelGaps, [{ from: gapFrom, to: addDays(gapFrom, 2) }]);
  assert.ok(res.json.channelGaps.some((gap) => gap.villaId === villaId && gap.from === gapFrom));
  assert.equal((await villaIn(addDays(recordedFrom, -31))).row.channelComplete, false);

  // A calendar of another villa whose feed has failed for ten days: the
  // nights since may be missing, shown while it still fails.
  const failing = await env.seedVilla({ price: 100 });
  await env.pool.query(
    `INSERT INTO external_calendars (villa_id, name, url, nights_recorded_from, last_synced_at)
     VALUES ($1, 'Airbnb', 'https://example.test/f.ics', $2, NOW() - INTERVAL '10 days')`,
    [failing, recordedFrom],
  );
  const night = daysFromNow(-5);
  const res2 = await report(`?year=${night.slice(0, 4)}`);
  const failingVilla = res2.json.villas.find((v) => v.villaId === failing);
  assert.equal(failingVilla.months[Number(night.slice(5, 7)) - 1].channelComplete, false);
  assert.deepEqual(failingVilla.channelGaps.filter((gap) => gap.ongoing).map((gap) => gap.to), [daysFromNow(-1)]);
});

test("without a year it is this year at the villa", async () => {
  const res = await report();
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.year, Number(todayInVillaTz().slice(0, 4)));
  assert.equal(res.json.all.months.length, 12);
});

test("only hosts see the report", async () => {
  assert.equal((await report("?year=2025", guest.token)).status, 403);
  assert.equal((await env.api("/api/host/revenue-report?year=2025")).status, 401);
  const admin = await env.createUser({ role: "admin" });
  assert.equal((await report("?year=2025", admin.token)).status, 200);
});

test("a year that is not a year from 2000 to 2100 is refused", async () => {
  for (const query of ["?year=abc", "?year=1999", "?year=2101", "?year=20250", "?year=2025.0", "?year=", "?year=+2025", "?year=2025&year=2026", "?year[a]=2025"]) {
    const res = await report(query);
    assert.equal(res.status, 400, query);
    assert.match(res.json.error, /year/, query);
  }
});
