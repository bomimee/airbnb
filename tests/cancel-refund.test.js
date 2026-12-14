import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";

let env;
let guest;
let host;
before(async () => {
  env = await startTestEnv();
  host = await env.createUser({ role: "host" });
});
// A new guest for each test: one account may start only MAX_HOLDS_PER_HOUR
// holds an hour (P1-8), and these tests hold many stays.
beforeEach(async () => {
  guest = await env.createUser();
});
after(() => env?.stop());

const cancel = (token, bookingId) =>
  env.api(`/api/bookings/${bookingId}/cancel`, { method: "POST", token });

test("guest can cancel their own pending booking; nothing is refunded", async () => {
  const villaId = await env.seedVilla();
  const created = await env.api("/api/bookings", {
    token: guest.token,
    body: { villaId, checkInDate: daysFromNow(20), checkOutDate: daysFromNow(22), guests: 2 },
  });
  const res = await cancel(guest.token, created.json.booking.id);
  assert.equal(res.status, 200);
  assert.equal(res.json.booking.booking_status, "cancelled");
  assert.equal(res.json.refundAmount, 0);
});

test("a guest cannot cancel someone else's booking; the host can", async () => {
  const villaId = await env.seedVilla();
  const stranger = await env.createUser();
  const bookingId = await env.seedBooking({
    villaId, guestId: guest.id, checkIn: daysFromNow(30), checkOut: daysFromNow(33),
  });
  assert.equal((await cancel(stranger.token, bookingId)).status, 403);
  assert.equal((await cancel(host.token, bookingId)).status, 200);
});

test("cancelled and completed bookings cannot be cancelled again", async () => {
  const villaId = await env.seedVilla();
  const cancelled = await env.seedBooking({
    villaId, guestId: guest.id, checkIn: daysFromNow(40), checkOut: daysFromNow(42), bookingStatus: "cancelled",
  });
  const completed = await env.seedBooking({
    villaId, guestId: guest.id, checkIn: daysFromNow(50), checkOut: daysFromNow(52), bookingStatus: "completed",
  });
  assert.equal((await cancel(guest.token, cancelled)).status, 400);
  assert.equal((await cancel(guest.token, completed)).status, 400);
});

// ───────────── Known gaps. Remove `todo` when the PLAN task is done. ─────────────

test("paid booking cancelled inside the free-cancellation window is refunded 100%", { todo: "PLAN P3-1" }, async () => {
  // Currently computeRefundPolicy builds a Date from a pg Date object and gets
  // NaN, so every cancellation is treated as "no refund".
  const villaId = await env.seedVilla();
  const bookingId = await env.seedBooking({
    villaId, guestId: guest.id, checkIn: daysFromNow(60), checkOut: daysFromNow(63), total: 386,
  });
  const res = await cancel(guest.token, bookingId);
  assert.equal(res.status, 200);
  assert.equal(res.json.refundRate, 1);
  assert.equal(res.json.refundAmount, 386);
});

test("a booking is only marked refunded when a refund was actually issued", { todo: "PLAN P3-2" }, async () => {
  // No payment provider + no payment row here, so no money can have moved. The booking
  // must not claim payment_status='refunded'.
  const villaId = await env.seedVilla();
  const bookingId = await env.seedBooking({
    villaId, guestId: guest.id, checkIn: daysFromNow(70), checkOut: daysFromNow(73),
  });
  await cancel(guest.token, bookingId);
  const row = await env.pool.query("SELECT payment_status FROM bookings WHERE id = $1", [bookingId]);
  assert.notEqual(row.rows[0].payment_status, "refunded");
});

test("when the host cancels a paid booking the guest gets 100% regardless of timing", { todo: "PLAN P3-1" }, async () => {
  const villaId = await env.seedVilla();
  const bookingId = await env.seedBooking({
    villaId, guestId: guest.id, checkIn: daysFromNow(1), checkOut: daysFromNow(3), total: 274,
  });
  const res = await cancel(host.token, bookingId);
  assert.equal(res.json.refundRate, 1);
  assert.equal(res.json.refundAmount, 274);
});

test("cancelling frees the dates for another guest", async () => {
  const villaId = await env.seedVilla();
  const bookingId = await env.seedBooking({
    villaId, guestId: guest.id, checkIn: daysFromNow(80), checkOut: daysFromNow(83),
  });
  await cancel(guest.token, bookingId);
  const other = await env.createUser();
  const res = await env.api("/api/bookings", {
    token: other.token,
    body: { villaId, checkInDate: daysFromNow(80), checkOutDate: daysFromNow(83), guests: 2 },
  });
  assert.equal(res.status, 201);
});
