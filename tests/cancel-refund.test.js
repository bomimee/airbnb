import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { DEFAULT_CANCELLATION_POLICY as D3 } from "../lib/cancellation.js";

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

const cancel = (token, bookingId, body) =>
  env.api(`/api/bookings/${bookingId}/cancel`, { method: "POST", token, ...(body ? { body } : {}) });
const preview = (token, bookingId) =>
  env.api(`/api/bookings/${bookingId}/cancellation-preview`, { token });
const bookingRow = async (bookingId) =>
  (await env.pool.query("SELECT * FROM bookings WHERE id = $1", [bookingId])).rows[0];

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

// ───────────── Paid bookings without a payment row (#7, #8) ─────────────

test("paid booking cancelled inside the free-cancellation window is refunded 100%", async () => {
  // Before P1-1 computeRefundPolicy built a Date from a pg Date object, got NaN
  // and treated every cancellation as "no refund" (#7). No policy kept: a
  // booking from before P3-1, refunded fully more than 7 days ahead.
  const villaId = await env.seedVilla();
  const bookingId = await env.seedBooking({
    villaId, guestId: guest.id, checkIn: daysFromNow(60), checkOut: daysFromNow(63), total: 386,
  });
  const res = await cancel(guest.token, bookingId);
  assert.equal(res.status, 200);
  assert.equal(res.json.refundRate, 1);
  assert.equal(res.json.refundAmount, 386);
});

test("a booking is only marked refunded when a refund was actually issued", async () => {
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

test("when the host cancels a paid booking the guest gets 100% regardless of timing", async () => {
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

// ───────────── PLAN P3-1: cancellation policies ─────────────

const confirmPaid = (bookingId) =>
  env.pool.query("UPDATE bookings SET booking_status = 'confirmed', payment_status = 'paid' WHERE id = $1", [bookingId]);
const setVillaPolicy = (villaId, policy) =>
  env.pool.query("UPDATE properties SET cancellation_policy = $2::jsonb WHERE villa_id = $1", [villaId, JSON.stringify(policy)]);
// The P3-1 default (half from 7 days), for tests about halves (#35).
const HALF = { tiers: [{ daysBefore: 14, refundRate: 1 }, { daysBefore: 7, refundRate: 0.5 }] };
const cents = (amount) => Math.round(Number(amount) * 100);

test("a booking keeps the policy and first night it was made under; the preview and the cancel follow them, not the villa's newer policy", async () => {
  const villaId = await env.seedVilla();
  const stay = { villaId, checkInDate: daysFromNow(10), checkOutDate: daysFromNow(13), guests: 2 };
  const quoted = (await env.api("/api/quotes", { body: stay })).json.quote;
  const firstNight = quoted.cancellationPolicy.firstNightAmount;
  assert.ok(firstNight > 0 && firstNight < quoted.totalAmount, `first night ${firstNight}`);
  const made = await env.api("/api/bookings", { token: guest.token, body: stay });
  assert.equal(made.status, 201);
  const bookingId = made.json.booking.id;
  const row = await bookingRow(bookingId);
  assert.deepEqual(row.cancellation_policy, D3, "the villa's policy (D3 by default) is kept");
  assert.equal(Number(row.first_night_amount), firstNight, "the first night the quote showed is kept");
  assert.equal(Number(made.json.booking.first_night_amount), firstNight);
  await confirmPaid(bookingId);

  // The host changes the villa's policy: new quotes show it, the booking keeps its own.
  await setVillaPolicy(villaId, { tiers: [{ daysBefore: 30, refundRate: 1 }] });
  const later = await env.api("/api/quotes", {
    body: { villaId, checkInDate: daysFromNow(40), checkOutDate: daysFromNow(42), guests: 2 },
  });
  assert.deepEqual(later.json.quote.cancellationPolicy, { tiers: [{ cancelBy: daysFromNow(10), refundRate: 1 }], afterLastTier: 0 });

  // 10 days before check-in: everything but the first night.
  const refund = (cents(row.total_amount) - cents(firstNight)) / 100;
  const shown = await preview(guest.token, bookingId);
  assert.equal(shown.status, 200);
  assert.deepEqual(shown.json, {
    canCancel: true,
    refundRate: 1,
    refundAmount: refund,
    firstNightKept: firstNight,
    currency: "USD",
    reason: `Cancelled 10 days before check-in: full refund except the first night ($${firstNight.toFixed(2)}).`,
    refundIssued: false,
  });
  const done = await cancel(guest.token, bookingId, { expectedRefundAmount: refund });
  assert.equal(done.status, 200);
  assert.equal(done.json.booking.booking_status, "cancelled");
  assert.deepEqual(
    { refundRate: done.json.refundRate, refundAmount: done.json.refundAmount, reason: done.json.reason, refundIssued: done.json.refundIssued },
    { refundRate: 1, refundAmount: refund, reason: shown.json.reason, refundIssued: false },
    "the cancel does what the preview said",
  );
});

test("#35: half of 273 USD is 136.50 USD, not 137", async () => {
  const villaId = await env.seedVilla();
  const bookingId = await env.seedBooking({
    villaId, guestId: guest.id, checkIn: daysFromNow(10), checkOut: daysFromNow(12), total: 273, cancellationPolicy: HALF,
  });
  assert.equal((await preview(guest.token, bookingId)).json.refundAmount, 136.5);
  const done = await cancel(guest.token, bookingId);
  assert.equal(done.json.refundAmount, 136.5);
  assert.equal(done.json.refundRate, 0.5);
});

test("#28: the guest cannot cancel from the check-in day; the host can, and the guest gets everything back", async () => {
  const villaId = await env.seedVilla();
  const bookingId = await env.seedBooking({
    villaId, guestId: guest.id, checkIn: daysFromNow(0), checkOut: daysFromNow(3), total: 274, cancellationPolicy: D3, firstNightAmount: 100,
  });
  assert.deepEqual((await preview(guest.token, bookingId)).json, {
    canCancel: false,
    code: "STAY_STARTED",
    reason: "Bookings cannot be cancelled online from the check-in day. Please contact the host.",
  });
  const byGuest = await cancel(guest.token, bookingId);
  assert.equal(byGuest.status, 409);
  assert.equal(byGuest.json.code, "STAY_STARTED");
  assert.equal((await bookingRow(bookingId)).booking_status, "confirmed", "the stay keeps its nights");

  assert.deepEqual((await preview(host.token, bookingId)).json, {
    canCancel: true,
    refundRate: 1,
    refundAmount: 274,
    currency: "USD",
    reason: "Cancelled by the host: full refund.",
    refundIssued: false,
    // Had the guest asked the host to cancel, the policy would give nothing.
    policyRefund: { refundRate: 0, refundAmount: 0, reason: "Cancelled on the check-in day: no refund." },
  });
  const byHost = await cancel(host.token, bookingId);
  assert.equal(byHost.status, 200);
  assert.equal(byHost.json.refundAmount, 274);
  assert.equal(byHost.json.refundRate, 1);
});

test("#28: a guest in the middle of a stay cannot cancel it either", async () => {
  const villaId = await env.seedVilla();
  const bookingId = await env.seedBooking({
    villaId, guestId: guest.id, checkIn: daysFromNow(-1), checkOut: daysFromNow(2), cancellationPolicy: D3, firstNightAmount: 100,
  });
  const byGuest = await cancel(guest.token, bookingId);
  assert.equal(byGuest.status, 409);
  assert.equal(byGuest.json.code, "STAY_STARTED");
  assert.equal((await bookingRow(bookingId)).booking_status, "confirmed");
});

test("#28: a stay that has ended is not cancelled, by the guest or the host", async () => {
  const villaId = await env.seedVilla();
  // Still confirmed: past stays are marked completed only when the server starts.
  const bookingId = await env.seedBooking({
    villaId, guestId: guest.id, checkIn: daysFromNow(-5), checkOut: daysFromNow(-2),
  });
  for (const who of [guest, host]) {
    assert.deepEqual((await preview(who.token, bookingId)).json, {
      canCancel: false,
      code: "STAY_ENDED",
      reason: "This stay has ended, so it cannot be cancelled.",
    });
    const res = await cancel(who.token, bookingId);
    assert.equal(res.status, 409);
    assert.equal(res.json.code, "STAY_ENDED");
  }
  const row = await bookingRow(bookingId);
  assert.deepEqual([row.booking_status, row.payment_status], ["confirmed", "paid"]);
});

test("the cancellation preview: the guest's own booking or the host, of a booking that exists", async () => {
  const villaId = await env.seedVilla();
  const bookingId = await env.seedBooking({
    villaId, guestId: guest.id, checkIn: daysFromNow(30), checkOut: daysFromNow(33), cancellationPolicy: D3, firstNightAmount: 100,
  });
  const stranger = await env.createUser();
  assert.equal((await env.api(`/api/bookings/${bookingId}/cancellation-preview`)).status, 401);
  assert.equal((await preview(stranger.token, bookingId)).status, 403);
  assert.equal((await preview(guest.token, 99_999_999)).status, 404);
  assert.equal((await preview(guest.token, "abc")).status, 400);
  assert.equal((await preview(host.token, bookingId)).json.canCancel, true);
  assert.equal((await bookingRow(bookingId)).booking_status, "confirmed", "a preview changes nothing");

  // A payment hold: nothing was paid, so nothing comes back.
  const held = await env.api("/api/bookings", {
    token: guest.token,
    body: { villaId, checkInDate: daysFromNow(50), checkOutDate: daysFromNow(52), guests: 2 },
  });
  assert.deepEqual((await preview(guest.token, held.json.booking.id)).json, {
    canCancel: true,
    refundRate: 0,
    refundAmount: 0,
    currency: "USD",
    reason: "No payment has been completed for this booking.",
    refundIssued: false,
  });

  const cancelled = await env.seedBooking({
    villaId, guestId: guest.id, checkIn: daysFromNow(60), checkOut: daysFromNow(62), bookingStatus: "cancelled",
  });
  const completed = await env.seedBooking({
    villaId, guestId: guest.id, checkIn: daysFromNow(70), checkOut: daysFromNow(72), bookingStatus: "completed",
  });
  assert.deepEqual((await preview(guest.token, cancelled)).json, {
    canCancel: false, code: "ALREADY_CANCELLED", reason: "Booking is already cancelled",
  });
  assert.deepEqual((await preview(guest.token, completed)).json, {
    canCancel: false, code: "COMPLETED", reason: "Completed bookings cannot be cancelled",
  });
});

test("a hold is not reused once the villa's policy changed: the guest gets the policy the quote showed", async () => {
  const villaId = await env.seedVilla();
  const stay = { villaId, checkInDate: daysFromNow(20), checkOutDate: daysFromNow(22), guests: 2 };
  const first = await env.api("/api/bookings", { token: guest.token, body: stay });
  assert.equal(first.status, 201);
  const again = await env.api("/api/bookings", { token: guest.token, body: stay });
  assert.equal(again.status, 200);
  assert.equal(again.json.booking.id, first.json.booking.id);

  const stricter = { tiers: [{ daysBefore: 30, refundRate: 1 }] };
  await setVillaPolicy(villaId, stricter);
  const after = await env.api("/api/bookings", { token: guest.token, body: stay });
  assert.equal(after.status, 201);
  assert.notEqual(after.json.booking.id, first.json.booking.id);
  assert.deepEqual((await bookingRow(after.json.booking.id)).cancellation_policy, stricter);
  assert.equal((await bookingRow(first.json.booking.id)).booking_status, "cancelled");
});

// ───────────── P3-1 review ─────────────

test("the cancel goes ahead only for the refund that was shown: otherwise a 409 with the new one, and nothing changes", async () => {
  const villaId = await env.seedVilla();
  const bookingId = await env.seedBooking({
    villaId, guestId: guest.id, checkIn: daysFromNow(10), checkOut: daysFromNow(12), total: 273, cancellationPolicy: HALF,
  });
  for (const bad of [-1, 1.234, "136.5", null]) {
    const res = await cancel(guest.token, bookingId, { expectedRefundAmount: bad });
    assert.equal(res.status, 400, `expectedRefundAmount ${JSON.stringify(bad)}`);
  }

  // Shown 273 (say, more than 14 days ahead), but it is 10 days now: half.
  const stale = await cancel(guest.token, bookingId, { expectedRefundAmount: 273 });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, "REFUND_CHANGED");
  assert.deepEqual(stale.json.preview, (await preview(guest.token, bookingId)).json);
  assert.equal(stale.json.preview.refundAmount, 136.5);
  assert.equal((await bookingRow(bookingId)).booking_status, "confirmed", "nothing was cancelled");

  const done = await cancel(guest.token, bookingId, { expectedRefundAmount: 136.5 });
  assert.equal(done.status, 200);
  assert.equal(done.json.refundAmount, 136.5);
  assert.equal((await bookingRow(bookingId)).booking_status, "cancelled");
});

test("the host of a paid booking sees both refunds: everything if the host cancels, the policy's if the guest asked", async () => {
  const villaId = await env.seedVilla();
  const bookingId = await env.seedBooking({
    villaId, guestId: guest.id, checkIn: daysFromNow(10), checkOut: daysFromNow(12), total: 273, cancellationPolicy: D3, firstNightAmount: 100,
  });
  assert.deepEqual((await preview(host.token, bookingId)).json, {
    canCancel: true,
    refundRate: 1,
    refundAmount: 273,
    currency: "USD",
    reason: "Cancelled by the host: full refund.",
    refundIssued: false,
    policyRefund: {
      refundRate: 1,
      refundAmount: 173,
      firstNightKept: 100,
      reason: "Cancelled 10 days before check-in: full refund except the first night ($100.00).",
    },
  });
  // The guest cancelling themselves is shown only their own refund.
  assert.equal((await preview(guest.token, bookingId)).json.policyRefund, undefined);
  // An unpaid booking has nothing to refund either way.
  const unpaid = await env.seedBooking({
    villaId, guestId: guest.id, checkIn: daysFromNow(20), checkOut: daysFromNow(22), paymentStatus: "pending", cancellationPolicy: D3, firstNightAmount: 100,
  });
  assert.equal((await preview(host.token, unpaid)).json.policyRefund, undefined);

  const byHost = await cancel(host.token, bookingId, { expectedRefundAmount: 273 });
  assert.equal(byHost.status, 200);
  assert.equal(byHost.json.refundAmount, 273);
});

test("concurrent cancels of one booking by the guest and the host: exactly one goes through", async () => {
  const villaId = await env.seedVilla();
  for (let round = 0; round < 5; round++) {
    const bookingId = await env.seedBooking({
      villaId, guestId: guest.id, checkIn: daysFromNow(10 + round * 5), checkOut: daysFromNow(12 + round * 5), total: 273,
      cancellationPolicy: D3, firstNightAmount: 100,
    });
    const results = await Promise.all([
      ...Array.from({ length: 5 }, () => cancel(guest.token, bookingId)),
      cancel(host.token, bookingId),
    ]);
    const statuses = results.map((res) => res.status);
    assert.equal(statuses.filter((status) => status === 200).length, 1, statuses.join(","));
    assert.ok(statuses.every((status) => [200, 400, 409].includes(status)), statuses.join(","));
    // No payment row: nothing was refunded, so it stays paid (#8, P3-2).
    const row = await bookingRow(bookingId);
    assert.deepEqual([row.booking_status, row.payment_status], ["cancelled", "paid"]);
  }
});

test("a hold PayPal is capturing comes back after the villa's policy changed, under the policy it was made with", async () => {
  const villaId = await env.seedVilla();
  const stay = { villaId, checkInDate: daysFromNow(20), checkOutDate: daysFromNow(22), guests: 2 };
  const first = await env.api("/api/bookings", { token: guest.token, body: stay });
  assert.equal(first.status, 201);
  const holdId = first.json.booking.id;
  await env.pool.query(
    `INSERT INTO payments (booking_id, provider, provider_reference, provider_capture_id, amount, amount_minor, currency, status)
     VALUES ($1, 'paypal', $2, $3, $4, $5, 'USD', 'pending')`,
    [holdId, `ORDER-${holdId}`, `CAPTURE-${holdId}`, first.json.booking.total_amount, Math.round(Number(first.json.booking.total_amount) * 100)],
  );
  await setVillaPolicy(villaId, { tiers: [{ daysBefore: 30, refundRate: 1 }] });

  const again = await env.api("/api/bookings", { token: guest.token, body: stay });
  assert.equal(again.status, 200);
  assert.equal(again.json.booking.id, holdId);
  const row = await bookingRow(holdId);
  assert.equal(row.booking_status, "pending", "the hold being paid for is not released");
  assert.deepEqual(row.cancellation_policy, D3);
});

// ───────────── PLAN P3-6: the host edits the policy ─────────────

const putPolicy = (token, villaId, cancellationPolicy) =>
  env.api(`/api/properties/${villaId}`, { method: "PUT", token, body: { cancellationPolicy } });

test("the host sets a villa's cancellation policy: checked, stored in one form, for new quotes and holds only", async () => {
  const villaId = await env.seedVilla();
  const stay = { villaId, checkInDate: daysFromNow(40), checkOutDate: daysFromNow(42), guests: 2 };
  const before = await env.api("/api/bookings", { token: guest.token, body: stay });
  assert.equal(before.status, 201);

  const typed = {
    tiers: [
      { daysBefore: 30, refundRate: 1, keepFirstNight: false },
      { daysBefore: 10, refundRate: 0.5, keepFirstNight: true },
    ],
  };
  const stored = { tiers: [{ daysBefore: 30, refundRate: 1 }, { daysBefore: 10, refundRate: 0.5, keepFirstNight: true }] };
  assert.equal((await env.api(`/api/properties/${villaId}`, { method: "PUT", body: { cancellationPolicy: typed } })).status, 401);
  assert.equal((await putPolicy(guest.token, villaId, typed)).status, 403);
  assert.equal((await putPolicy(host.token, "no-such-villa", typed)).status, 404);
  for (const [what, bad] of [
    ["nothing", null],
    ["no tiers", {}],
    ["0 days", { tiers: [{ daysBefore: 0, refundRate: 1 }] }],
    ["a rate as text", { tiers: [{ daysBefore: 14, refundRate: "1" }] }],
    ["the first night kept, then not", { tiers: [{ daysBefore: 14, refundRate: 1, keepFirstNight: true }, { daysBefore: 7, refundRate: 0.5 }] }],
    ["five tiers", { tiers: [50, 40, 30, 20, 10].map((daysBefore) => ({ daysBefore, refundRate: 1 })) }],
  ]) {
    const res = await putPolicy(host.token, villaId, bad);
    assert.equal(res.status, 400, what);
    assert.match(res.json.error, /^cancellationPolicy: /, what);
  }
  assert.deepEqual((await env.api("/api/properties")).json[villaId].cancellation_policy, D3, "a refused policy changes nothing");

  const saved = await putPolicy(host.token, villaId, typed);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json.property.cancellation_policy, stored);
  assert.deepEqual((await env.api("/api/properties")).json[villaId].cancellation_policy, stored, "the villa list shows it");
  const quoted = (await env.api("/api/quotes", { body: { ...stay, checkInDate: daysFromNow(50), checkOutDate: daysFromNow(52) } })).json.quote;
  assert.deepEqual(quoted.cancellationPolicy.tiers, [
    { cancelBy: daysFromNow(20), refundRate: 1 },
    { cancelBy: daysFromNow(40), refundRate: 0.5, keepFirstNight: true },
  ]);
  assert.deepEqual((await bookingRow(before.json.booking.id)).cancellation_policy, D3, "a booking already made keeps its own");
  const after = await env.api("/api/bookings", { token: guest.token, body: stay });
  assert.equal(after.status, 201, "the same stay asked again is a new hold under the new policy");
  assert.deepEqual((await bookingRow(after.json.booking.id)).cancellation_policy, stored);

  // No refunds at all is a policy too.
  assert.deepEqual((await putPolicy(host.token, villaId, { tiers: [] })).json.property.cancellation_policy, { tiers: [] });
});
