// PLAN P3-4: one table of the changes a booking's status may make
// (lib/bookingStatus.js), enforced by the database, and every change recorded
// in booking_events with who made it and why.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { createFakePayPal } from "../lib/payments/fake.js";
import { BOOKING_STATUSES, BOOKING_TRANSITIONS, canChangeStatus } from "../lib/bookingStatus.js";

let env;
let server;
let host;
let paypal;
let runHoldExpiry;
let runStayCompletion;

before(async () => {
  env = await startTestEnv();
  // Modules that use db.js only after startTestEnv points DATABASE_URL at the test database.
  ({ runHoldExpiry, runStayCompletion } = await import("../lib/jobs.js"));
  server = await import("../server.js");
  host = await env.createUser({ role: "host" });
  paypal = createFakePayPal();
  server.setPaymentAdapter(paypal);
});
after(() => env?.stop());

const bookingRow = async (id) => (await env.pool.query("SELECT * FROM bookings WHERE id = $1", [id])).rows[0];
const eventsOf = async (id) =>
  (await env.pool.query("SELECT from_status, to_status, actor, reason FROM booking_events WHERE booking_id = $1 ORDER BY id", [id])).rows.map(
    (row) => [row.from_status, row.to_status, row.actor, row.reason],
  );
const hold = async (who, villaId, inDays, nights = 2) => {
  const res = await env.api("/api/bookings", {
    token: who.token,
    body: { villaId, checkInDate: daysFromNow(inDays), checkOutDate: daysFromNow(inDays + nights), guests: 2 },
  });
  assert.equal(res.status, 201, res.text);
  return res.json.booking.id;
};
const pay = async (who, id) => {
  const created = await env.api(`/api/bookings/${id}/paypal-order`, { token: who.token, body: {} });
  assert.equal(created.status, 201, created.text);
  const paid = await env.api(`/api/bookings/${id}/paypal-capture`, { token: who.token, body: { orderId: created.json.orderId } });
  assert.equal(paid.json.outcome, "confirmed", paid.text);
};

test("the transition table: pending to confirmed or cancelled, confirmed to completed or cancelled, nothing after", () => {
  assert.deepEqual(Object.keys(BOOKING_TRANSITIONS), BOOKING_STATUSES);
  const allowed = BOOKING_STATUSES.flatMap((from) => BOOKING_STATUSES.filter((to) => canChangeStatus(from, to)).map((to) => `${from}>${to}`));
  assert.deepEqual(allowed, ["pending>confirmed", "pending>cancelled", "confirmed>completed", "confirmed>cancelled"]);
  assert.equal(canChangeStatus("refunded", "cancelled"), false, "an unknown status changes to nothing");
});

test("the database makes exactly the changes in the table and refuses the rest without changing anything", async () => {
  const guest = await env.createUser();
  const villaId = await env.seedVilla();
  let day = 400;
  for (const from of BOOKING_STATUSES) {
    for (const to of BOOKING_STATUSES.filter((status) => status !== from)) {
      day += 3;
      const id = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(day), checkOut: daysFromNow(day + 2), bookingStatus: from });
      const change = env.pool.query("UPDATE bookings SET booking_status = $2 WHERE id = $1", [id, to]);
      if (canChangeStatus(from, to)) {
        await change;
      } else {
        await assert.rejects(change, (error) => error.code === "23514" && error.constraint === "booking_status_transition", `${from} > ${to}`);
      }
      assert.equal((await bookingRow(id)).booking_status, canChangeStatus(from, to) ? to : from);
      const events = await eventsOf(id);
      assert.deepEqual(events.slice(1), canChangeStatus(from, to) ? [[from, to, "unknown", null]] : [], `${from} > ${to}`);
    }
  }
  // Writing the same status again is no change.
  const same = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(day + 5), checkOut: daysFromNow(day + 7) });
  await env.pool.query("UPDATE bookings SET booking_status = booking_status, updated_at = NOW() WHERE id = $1", [same]);
  assert.deepEqual(await eventsOf(same), [[null, "confirmed", "unknown", null]]);
});

test("every change the site makes is recorded with who made it and why", async () => {
  const villaId = await env.seedVilla();
  const guest = await env.createUser();

  // Held, paid, then cancelled by the guest.
  const paid = await hold(guest, villaId, 30);
  await pay(guest, paid);
  const cancelled = await env.api(`/api/bookings/${paid}/cancel`, { token: guest.token, body: {} });
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.deepEqual(await eventsOf(paid), [
    [null, "pending", `guest:${guest.id}`, "hold_created"],
    ["pending", "confirmed", "paypal", "payment_captured"],
    ["confirmed", "cancelled", `guest:${guest.id}`, "cancelled"],
  ]);

  // A hold the guest gives up by holding other nights (one hold per guest),
  // and one the host releases.
  const first = await hold(guest, villaId, 40);
  const second = await hold(guest, villaId, 50);
  assert.deepEqual((await eventsOf(first)).at(-1), ["pending", "cancelled", `guest:${guest.id}`, "hold_limit"]);
  const released = await env.api(`/api/bookings/${second}/cancel`, { token: host.token, body: {} });
  assert.equal(released.status, 200, released.text);
  assert.deepEqual((await eventsOf(second)).at(-1), ["pending", "cancelled", `host:${host.id}`, "released"]);
  // A host's own hold is the host's, as the host's cancel is.
  const hosts = await hold(host, villaId, 80);
  assert.deepEqual(await eventsOf(hosts), [[null, "pending", `host:${host.id}`, "hold_created"]]);

  // A hold whose time ran out, and a stay that ended: the server's jobs.
  const lapsed = await hold(guest, villaId, 60);
  await env.pool.query("UPDATE bookings SET hold_expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1", [lapsed]);
  await runHoldExpiry();
  assert.deepEqual((await eventsOf(lapsed)).at(-1), ["pending", "cancelled", "system", "hold_lapsed"]);
  const stay = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(-2), checkOut: daysFromNow(0) });
  await runStayCompletion();
  assert.deepEqual((await eventsOf(stay)).at(-1), ["confirmed", "completed", "system", "stay_ended"]);

  // No change the site made went unnamed.
  const unnamed = await env.pool.query("SELECT booking_id FROM booking_events WHERE actor = 'unknown' AND booking_id = ANY($1::bigint[])", [
    [paid, first, second, hosts, lapsed],
  ]);
  assert.equal(unnamed.rowCount, 0);
});

test("a hold cancelled because another channel's booking now covers its nights is recorded as the server's", async () => {
  const villaId = await env.seedVilla();
  const guest = await env.createUser();
  const held = await hold(guest, villaId, 70);
  const db = await import("../db.js");
  const calendarId = await db.createExternalCalendar({ villaId, name: "Airbnb", url: `https://example.test/${villaId}.ics` });
  const applied = await db.applyCalendarImport({
    villaId,
    calendarId,
    stays: [{ uid: "airbnb-1", start: daysFromNow(70), end: daysFromNow(72) }],
    fetchedAt: new Date(),
    today: daysFromNow(0),
  });
  assert.equal(applied.holdsCancelled, 1);
  assert.equal((await bookingRow(held)).booking_status, "cancelled");
  assert.deepEqual((await eventsOf(held)).at(-1), ["pending", "cancelled", "system", "channel_block"]);
});
