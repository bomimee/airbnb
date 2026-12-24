// PLAN P4-5: who is coming. The guest gives the lead guest's name, a phone
// number (WhatsApp), their nationality, when they expect to arrive and any
// requests with a booking; the hosts see them in the booking list and on the
// booking page. Only the booking's guest gives or changes them, and only
// while the booking is open. Nothing of them is written to the logs.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { createFakeMailer } from "../lib/mailer/fake.js";
import {
  COUNTRY_CODES,
  LEAD_GUEST_NAME_MAX,
  SPECIAL_REQUESTS_MAX,
  countryName,
  guestDetailsEditable,
  readGuestDetails,
  whatsappLink,
} from "../lib/guestDetails.js";

let env;
let server;
let db;
let jobs;
let mailer;
let villaId;
let host;
let guest;
let stranger;

before(async () => {
  env = await startTestEnv();
  server = await import("../server.js");
  db = await import("../db.js");
  jobs = await import("../lib/jobs.js");
  mailer = createFakeMailer();
  server.setMailer(mailer);
  host = await env.createUser({ role: "host" });
  villaId = await env.seedVilla({ price: 100, capacity: 4 });
});
after(async () => {
  server?.setMailer(null);
  await env?.stop();
});
beforeEach(async () => {
  guest = await env.createUser({ name: "Ana Guest" });
  stranger = await env.createUser();
});

const DETAILS = {
  leadGuestName: "Ana Guest",
  phone: "+62 812-3456-7890",
  nationality: "ID",
  arrivalTime: "15:30",
  specialRequests: "A crib for our baby, please.",
};
const withoutTime = ({ updatedAt, ...details }) => {
  assert.ok(updatedAt, "says when it was last changed");
  return details;
};

// Each hold its own nights, so holds of different tests never meet.
let nextDay = 20;
const stay = (nights = 2) => {
  const from = nextDay;
  nextDay += nights + 1;
  return { checkInDate: daysFromNow(from), checkOutDate: daysFromNow(from + nights) };
};
const hold = (who, body = {}) => env.api("/api/bookings", { token: who.token, body: { villaId, ...stay(), guests: 2, ...body } });
const put = (who, id, guestDetails) =>
  env.api(`/api/bookings/${id}/guest-details`, { method: "PUT", token: who?.token, body: { guestDetails } });
const stored = async (id) => (await env.pool.query("SELECT * FROM booking_guest_details WHERE booking_id = $1", [id])).rows[0];
const numberOf = async (id) => (await env.pool.query("SELECT booking_number FROM bookings WHERE id = $1", [id])).rows[0].booking_number;

test("the details are tidied and checked: name, international phone, nationality, optional arrival time and requests", () => {
  assert.deepEqual(
    readGuestDetails({
      leadGuestName: "  Ana  Guest ",
      phone: " 0044 7700 900123 ",
      nationality: "gb",
      arrivalTime: "",
      specialRequests: " Late check-in\r\n if possible ",
      bookingId: 7,
    }),
    {
      details: {
        leadGuestName: "Ana  Guest",
        phone: "+44 7700 900123",
        nationality: "GB",
        arrivalTime: null,
        specialRequests: "Late check-in\n if possible",
      },
    },
  );
  assert.deepEqual(readGuestDetails({ ...DETAILS, specialRequests: "   " }).details.specialRequests, null);
  assert.deepEqual(readGuestDetails({ ...DETAILS, arrivalTime: null, specialRequests: undefined }).details, {
    ...DETAILS,
    arrivalTime: null,
    specialRequests: null,
  });

  const fieldOf = (change) => readGuestDetails({ ...DETAILS, ...change }).field;
  assert.equal(readGuestDetails(null).field, "guestDetails");
  assert.equal(readGuestDetails([DETAILS]).field, "guestDetails");
  assert.equal(fieldOf({ leadGuestName: "" }), "leadGuestName");
  assert.equal(fieldOf({ leadGuestName: "Ana\nGuest" }), "leadGuestName");
  assert.equal(fieldOf({ leadGuestName: "a".repeat(LEAD_GUEST_NAME_MAX + 1) }), "leadGuestName");
  assert.equal(fieldOf({ leadGuestName: 12 }), "leadGuestName");
  assert.equal(fieldOf({ leadGuestName: "a".repeat(LEAD_GUEST_NAME_MAX) }), undefined);
  assert.equal(fieldOf({ phone: "0812 3456 7890" }), "phone", "the country code is needed");
  assert.equal(fieldOf({ phone: "+62 812" }), "phone", "too few digits");
  assert.equal(fieldOf({ phone: "+62 8123 4567 8901 2345" }), "phone", "more than 15 digits");
  assert.equal(fieldOf({ phone: "+62 812 CALL ME" }), "phone");
  assert.equal(fieldOf({ phone: 6281234567890 }), "phone");
  assert.equal(fieldOf({ phone: "+1 (555) 010-4477" }), undefined);
  assert.equal(fieldOf({ nationality: "ZZ" }), "nationality");
  assert.equal(fieldOf({ nationality: "Indonesia" }), "nationality");
  assert.equal(fieldOf({ nationality: undefined }), "nationality");
  assert.equal(fieldOf({ arrivalTime: "24:00" }), "arrivalTime");
  assert.equal(fieldOf({ arrivalTime: "3 PM" }), "arrivalTime");
  assert.equal(fieldOf({ arrivalTime: "9:30" }), "arrivalTime");
  assert.equal(fieldOf({ arrivalTime: "23:59" }), undefined);
  assert.equal(fieldOf({ specialRequests: "x".repeat(SPECIAL_REQUESTS_MAX + 1) }), "specialRequests");
  assert.equal(fieldOf({ specialRequests: "😀".repeat(SPECIAL_REQUESTS_MAX) }), undefined, "counted in characters");
  assert.equal(fieldOf({ specialRequests: { text: "x" } }), "specialRequests");
  assert.ok(readGuestDetails({ ...DETAILS, phone: "" }).error.includes("country code"), "the form says what is wanted");

  // A huge value is refused at once, not taken apart.
  const started = Date.now();
  assert.equal(fieldOf({ specialRequests: "x".repeat(50_000_000) }), "specialRequests");
  assert.equal(fieldOf({ leadGuestName: "x".repeat(50_000_000) }), "leadGuestName");
  assert.ok(Date.now() - started < 500, `took ${Date.now() - started} ms`);

  assert.equal(COUNTRY_CODES.length, 250);
  assert.equal(new Set(COUNTRY_CODES).size, 250);
  for (const code of COUNTRY_CODES) assert.notEqual(countryName(code), code, code);
  assert.equal(countryName("ID"), "Indonesia");
  assert.equal(whatsappLink("+62 812-3456-7890"), "https://wa.me/6281234567890");

  const today = "2027-03-10";
  assert.equal(guestDetailsEditable({ booking_status: "pending", hold_seconds_left: 120 }, today), true);
  assert.equal(guestDetailsEditable({ booking_status: "pending", hold_seconds_left: -1 }, today), false);
  assert.equal(guestDetailsEditable({ booking_status: "pending", hold_seconds_left: null }, today), false);
  assert.equal(guestDetailsEditable({ booking_status: "confirmed", check_out_date: "2027-03-11" }, today), true);
  assert.equal(guestDetailsEditable({ booking_status: "confirmed", check_out_date: today }, today), false, "the stay is over");
  assert.equal(guestDetailsEditable({ booking_status: "cancelled", check_out_date: "2027-04-01" }, today), false);
  assert.equal(guestDetailsEditable({ booking_status: "completed", check_out_date: "2027-04-01" }, today), false);
});

test("a hold keeps the details sent with it, new or asked for again; without them it keeps what it has", async () => {
  const nights = stay();
  const made = await hold(guest, { ...nights, guestDetails: DETAILS });
  assert.equal(made.status, 201, made.text);
  assert.deepEqual(withoutTime(made.json.guestDetails), DETAILS);
  const id = made.json.booking.id;
  assert.equal((await stored(id)).phone, DETAILS.phone);

  // The booking calendar holds the stay again without them: kept.
  const again = await hold(guest, nights);
  assert.equal(again.status, 200);
  assert.equal(again.json.booking.id, id);
  assert.deepEqual(withoutTime(again.json.guestDetails), DETAILS);

  // The payment page holds it again with them, changed: the hold has the new ones.
  const changed = await hold(guest, { ...nights, guestDetails: { ...DETAILS, arrivalTime: "21:00", specialRequests: null } });
  assert.equal(changed.status, 200);
  assert.deepEqual(withoutTime(changed.json.guestDetails), { ...DETAILS, arrivalTime: "21:00", specialRequests: null });
  assert.equal((await stored(id)).arrival_time, "21:00");

  // Details that are not right hold nothing.
  const count = async () => (await env.pool.query("SELECT COUNT(*)::int AS n FROM bookings WHERE guest_id = $1", [guest.id])).rows[0].n;
  const before = await count();
  const refused = await hold(guest, { guestDetails: { ...DETAILS, phone: "0812 3456 7890" } });
  assert.equal(refused.status, 400);
  assert.equal(refused.json.field, "phone");
  assert.ok(refused.json.error.includes("country code"));
  assert.equal(await count(), before);

  const plain = await hold(guest);
  assert.equal(plain.status, 201, plain.text);
  assert.equal(plain.json.guestDetails, null);
  assert.equal(await stored(plain.json.booking.id), undefined);
});

test("the booking's guest and the hosts read them; nobody else, and not on a page opened from an emailed link", async () => {
  const made = await hold(guest, { guestDetails: DETAILS });
  const id = made.json.booking.id;
  const number = made.json.booking.booking_number;

  const own = await env.api(`/api/bookings/${id}`, { token: guest.token });
  assert.deepEqual(withoutTime(own.json.booking.guest_details), DETAILS);
  const hosts = await env.api(`/api/bookings/${id}`, { token: host.token });
  assert.deepEqual(withoutTime(hosts.json.booking.guest_details), DETAILS);
  assert.equal((await env.api(`/api/bookings/${id}`, { token: stranger.token })).status, 403);

  const page = await env.api(`/api/bookings/by-number/${number}`, { token: guest.token });
  assert.deepEqual(withoutTime(page.json.booking.guestDetails), DETAILS);
  assert.equal(page.json.booking.guestDetailsEditable, true);
  const hostPage = await env.api(`/api/bookings/by-number/${number}`, { token: host.token });
  assert.deepEqual(withoutTime(hostPage.json.booking.guestDetails), DETAILS);
  assert.equal(hostPage.json.booking.guestDetailsEditable, false, "the hosts read them only");
  assert.equal((await env.api(`/api/bookings/by-number/${number}`, { token: stranger.token })).status, 404);

  const list = await env.api("/api/bookings", { token: host.token });
  assert.equal(list.status, 200);
  assert.deepEqual(withoutTime(list.json.bookings.find((booking) => booking.id === id).guest_details), DETAILS);
  assert.ok(list.json.bookings.some((booking) => booking.guest_details === null), "bookings without them say so");
  assert.equal((await env.api("/api/bookings", { token: guest.token })).status, 403);

  // The page an emailed link opens shows no contact details.
  const confirmed = await env.seedBooking({ villaId, guestId: guest.id, ...{ checkIn: daysFromNow(200), checkOut: daysFromNow(202) } });
  await db.updateGuestDetails(confirmed, readGuestDetails(DETAILS).details);
  mailer.sent.length = 0;
  await env.api("/api/booking-lookup", {
    body: { bookingNumber: await numberOf(confirmed), email: guest.email },
    headers: { "X-Forwarded-For": env.newClientAddress() },
  });
  await server.mailSettled();
  const token = mailer.sent.at(-1).text.match(/\/bookings\/access#([A-Za-z0-9_-]+)/)[1];
  const opened = await env.api("/api/booking-access", { body: { token } });
  assert.equal(opened.status, 200, opened.text);
  assert.equal(opened.json.booking.guestDetails, undefined);
  assert.ok(!opened.text.includes(DETAILS.phone));
  const view = await env.api("/api/booking-view", { token: opened.json.viewToken });
  assert.equal(view.status, 200);
  assert.ok(!view.text.includes(DETAILS.phone));
});

test("only the booking's guest changes them, while its hold lasts or until a confirmed stay is over", async () => {
  const made = await hold(guest);
  const id = made.json.booking.id;

  const saved = await put(guest, id, DETAILS);
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual(withoutTime(saved.json.guestDetails), DETAILS);
  const changed = await put(guest, id, { ...DETAILS, arrivalTime: null });
  assert.equal(changed.status, 200);
  assert.equal((await stored(id)).arrival_time, null);

  assert.equal((await put(host, id, DETAILS)).status, 403, "the hosts read them only");
  assert.equal((await put(stranger, id, DETAILS)).status, 403);
  assert.equal((await put(null, id, DETAILS)).status, 401);
  assert.equal((await put(guest, "abc", DETAILS)).status, 400);
  assert.equal((await put(guest, 99999999, DETAILS)).status, 404);
  const wrong = await put(guest, id, { ...DETAILS, nationality: "ZZ", leadGuestName: "Someone Else" });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.json.field, "nationality");
  assert.equal((await stored(id)).lead_guest_name, DETAILS.leadGuestName, "nothing saved");
  assert.equal((await put(guest, id, undefined)).status, 400);

  // A hold whose time is up, or that another hold replaced, is closed: the
  // payment page holds the dates again (HOLD_NOT_LIVE).
  await env.pool.query("UPDATE bookings SET hold_expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1", [id]);
  const lapsed = await put(guest, id, DETAILS);
  assert.equal(lapsed.status, 409);
  assert.equal(lapsed.json.code, "HOLD_NOT_LIVE");
  const first = (await hold(guest)).json.booking.id;
  assert.equal((await hold(guest)).status, 201, "a hold of other dates replaces it");
  const replaced = await put(guest, first, DETAILS);
  assert.equal(replaced.status, 409);
  assert.equal(replaced.json.code, "HOLD_NOT_LIVE");

  // A confirmed booking: until check-out day.
  const upcoming = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(300), checkOut: daysFromNow(303) });
  assert.equal((await put(guest, upcoming, DETAILS)).status, 200);
  const leaving = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(-3), checkOut: daysFromNow(0) });
  const staying = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(0), checkOut: daysFromNow(2) });
  assert.equal((await put(guest, staying, DETAILS)).status, 200, "during the stay");
  const over = await put(guest, leaving, DETAILS);
  assert.deepEqual([over.status, over.json.code], [409, "DETAILS_CLOSED"], "check-out day");
  const page = await env.api(`/api/bookings/by-number/${await numberOf(leaving)}`, { token: guest.token });
  assert.equal(page.json.booking.guestDetailsEditable, false);
  const cancelled = await env.seedBooking({
    villaId,
    guestId: guest.id,
    checkIn: daysFromNow(310),
    checkOut: daysFromNow(312),
    bookingStatus: "cancelled",
  });
  const closed = await put(guest, cancelled, DETAILS);
  assert.deepEqual([closed.status, closed.json.code], [409, "DETAILS_CLOSED"]);
});

test("a hold about to end is held again with its details, and details that cannot be saved hold nothing", async () => {
  // The payment page saved them, then holds the stay again near the end of
  // the hold, sending them back as the server gave them.
  const nights = stay();
  const made = await hold(guest, nights);
  const id = made.json.booking.id;
  const saved = (await put(guest, id, DETAILS)).json.guestDetails;
  await env.pool.query("UPDATE bookings SET hold_expires_at = NOW() + INTERVAL '60 seconds' WHERE id = $1", [id]);
  const fresh = await hold(guest, { ...nights, guestDetails: saved });
  assert.equal(fresh.status, 201, fresh.text);
  assert.notEqual(fresh.json.booking.id, id, "a fresh hold");
  assert.deepEqual(withoutTime(fresh.json.guestDetails), DETAILS);
  assert.equal((await stored(fresh.json.booking.id)).phone, DETAILS.phone);

  // A database failure saving them undoes the whole hold: the one it would
  // replace stays, and no new booking is made.
  await env.pool.query("UPDATE bookings SET hold_expires_at = NOW() + INTERVAL '60 seconds' WHERE id = $1", [fresh.json.booking.id]);
  const before = (await env.pool.query("SELECT id, booking_status FROM bookings WHERE guest_id = $1 ORDER BY id", [guest.id])).rows;
  await assert.rejects(
    db.createBookingHold({
      villaId,
      guestId: guest.id,
      ...nights,
      guests: 2,
      nights: 2,
      pricePerNight: 100,
      totalAmount: made.json.booking.total_amount,
      firstNightAmount: fresh.json.cancellationTerms.firstNightAmount,
      cancellationPolicy: fresh.json.cancellationTerms.policy,
      priceBreakdown: null,
      guestDetails: { ...readGuestDetails(DETAILS).details, phone: "call me" },
    }),
    (error) => error.code === "23514",
  );
  const after = (await env.pool.query("SELECT id, booking_status FROM bookings WHERE guest_id = $1 ORDER BY id", [guest.id])).rows;
  assert.deepEqual(after, before);
  assert.equal(after.find((row) => row.id === fresh.json.booking.id).booking_status, "pending");
});

test("two guests holding the same nights with their details: one hold, one set of details", async () => {
  const other = await env.createUser();
  const body = { villaId, ...stay(), guests: 2 };
  const [a, b] = await Promise.all([
    env.api("/api/bookings", { token: guest.token, body: { ...body, guestDetails: DETAILS } }),
    env.api("/api/bookings", { token: other.token, body: { ...body, guestDetails: { ...DETAILS, leadGuestName: "Other Guest" } } }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [201, 409]);
  const winner = a.status === 201 ? a : b;
  const rows = (
    await env.pool.query(
      "SELECT d.lead_guest_name FROM booking_guest_details d JOIN bookings b ON b.id = d.booking_id WHERE b.villa_id = $1 AND b.check_in_date = $2",
      [villaId, body.checkInDate],
    )
  ).rows;
  assert.deepEqual(rows, [{ lead_guest_name: winner.json.guestDetails.leadGuestName }]);
});

test("a new booking's form starts from the details the guest gave last, never from someone else's", async () => {
  const latest = () => env.api("/api/account/guest-details", { token: guest.token });
  assert.deepEqual((await latest()).json, { guestDetails: null });

  const first = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(400), checkOut: daysFromNow(402) });
  assert.equal((await put(guest, first, DETAILS)).status, 200);
  await hold(guest, { guestDetails: { ...DETAILS, phone: "+61 412 345 678", nationality: "AU" } });
  const read = await latest();
  assert.equal(read.status, 200);
  assert.equal(read.json.guestDetails.phone, "+61 412 345 678");
  assert.equal(read.json.guestDetails.nationality, "AU");

  // Changed later on the first booking: that one is the latest.
  assert.equal((await put(guest, first, { ...DETAILS, phone: "+62 811 000 0000" })).status, 200);
  assert.equal((await latest()).json.guestDetails.phone, "+62 811 000 0000");

  assert.deepEqual((await env.api("/api/account/guest-details", { token: stranger.token })).json, { guestDetails: null });
  assert.equal((await env.api("/api/account/guest-details")).status, 401);
});

test("guest details are never written to the logs, nor in a database error passed on", async () => {
  const secretPhone = "+62 899 1234 5678";
  const secretRequest = "Please hide the key under the blue pot";
  const lines = [];
  const kept = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  for (const level of Object.keys(kept)) {
    console[level] = (...args) => {
      lines.push(args.map((arg) => (arg instanceof Error ? `${arg.message} ${arg.stack} ${arg.detail ?? ""}` : String(arg))).join(" "));
      kept[level](...args);
    };
  }
  try {
    const details = { ...DETAILS, phone: secretPhone, specialRequests: secretRequest };
    const made = await hold(guest, { guestDetails: details });
    assert.equal(made.status, 201);
    await put(guest, made.json.booking.id, details);
    await put(guest, made.json.booking.id, { ...details, nationality: "ZZ" });
    await env.api(`/api/bookings/by-number/${made.json.booking.booking_number}`, { token: host.token });
    await env.api("/api/bookings", { token: host.token });
  } finally {
    Object.assign(console, kept);
  }
  assert.ok(lines.every((line) => !line.includes("1234 5678") && !line.includes("blue pot")), lines.join("\n"));

  // The database's own error quotes the row; it is not passed on.
  const id = (await hold(guest)).json.booking.id;
  await assert.rejects(db.updateGuestDetails(id, { ...readGuestDetails(DETAILS).details, phone: "call 0812 999 777" }), (error) => {
    assert.equal(error.code, "23514");
    assert.equal(error.detail, undefined);
    assert.ok(!error.message.includes("0812"), error.message);
    return true;
  });
});

test("an unpaid hold's details are deleted once it has ended (lapsed, replaced or let go), never a paid booking's, nor while PayPal may still be taking money (#94)", async () => {
  // Holds that ended each way a hold ends, each a guest's own (a guest's new
  // hold lets their other holds go). The first lapses below, after the last
  // hold: a new hold of the villa would cancel it first.
  const lapsed = (await hold(guest, { guestDetails: DETAILS })).json.booking.id;
  const replacing = await env.createUser();
  const nights = stay();
  const replaced = (await hold(replacing, { ...nights, guestDetails: DETAILS })).json.booking.id;
  await env.pool.query("UPDATE bookings SET hold_expires_at = NOW() + INTERVAL '60 seconds' WHERE id = $1", [replaced]);
  const fresh = (await hold(replacing, { ...nights, guestDetails: DETAILS })).json.booking.id;
  assert.notEqual(fresh, replaced, "a fresh hold in its place");
  const letting = await env.createUser();
  const letGo = (await hold(letting, { guestDetails: DETAILS })).json.booking.id;
  const released = await env.api(`/api/bookings/${letGo}/cancel`, { token: letting.token, body: {} });
  assert.equal(released.status, 200, released.text);
  const live = (await hold(stranger, { guestDetails: DETAILS })).json.booking.id;
  await env.pool.query("UPDATE bookings SET hold_expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1", [lapsed]);

  // Ended holds and bookings in the states the payment may be in.
  const ended = async ({ paymentStatus = "pending", bookingStatus = "cancelled" } = {}) => {
    const id = await env.seedBooking({
      villaId, guestId: guest.id, checkIn: daysFromNow(500), checkOut: daysFromNow(502), bookingStatus, paymentStatus,
    });
    await db.saveGuestDetails(env.pool, id, readGuestDetails(DETAILS).details);
    return id;
  };
  let order = 0;
  const pay = (bookingId, { status = "pending", captureId = null } = {}) =>
    env.pool.query(
      `INSERT INTO payments (booking_id, provider, provider_reference, amount_minor, currency, status, provider_capture_id)
       VALUES ($1, 'paypal', $2, 20000, 'USD', $3, $4)`,
      [bookingId, `ORDER-94-${(order += 1)}`, status, captureId],
    );
  // A capture call PayPal did not answer, `hoursAgo`; answered since (no
  // capture), or checked by the host in PayPal (which keeps them all the same).
  const unanswered = async (bookingId, { hoursAgo, answered = false, dismissed = false }) => {
    await env.pool.query(
      `INSERT INTO payments (booking_id, provider, provider_reference, amount_minor, currency, status, metadata)
       VALUES ($1, 'paypal', $2, 20000, 'USD', 'pending',
               jsonb_build_object('capture_unanswered_at', NOW() - make_interval(hours => $3)))`,
      [bookingId, `ORDER-94-${(order += 1)}`, hoursAgo],
    );
    if (answered) {
      await env.pool.query(
        `UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_checked_at',
           (metadata->>'capture_unanswered_at')::timestamptz + INTERVAL '10 minutes') WHERE booking_id = $1`,
        [bookingId],
      );
    }
    if (dismissed) {
      await env.pool.query(
        `UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_dismissed_for', metadata->>'capture_unanswered_at')
          WHERE booking_id = $1`,
        [bookingId],
      );
    }
  };

  const neverPaid = await ended(); // PayPal opened, nothing paid
  await pay(neverPaid);
  const declined = await ended();
  await pay(declined, { status: "failed" });
  const noPayment = await ended();
  const answeredLongAgo = await ended();
  await unanswered(answeredLongAgo, { hoursAgo: 30, answered: true });
  const neverAnsweredLongAgo = await ended(); // gone from the host's list
  await unanswered(neverAnsweredLongAgo, { hoursAgo: 91 * 24 });
  const declinedAfterPending = await ended(); // PayPal said PENDING, then declined it
  await pay(declinedAfterPending, { status: "failed", captureId: "CAPTURE-94-D" });

  const capturing = await ended(); // PayPal is processing a capture
  await pay(capturing, { captureId: "CAPTURE-94-A" });
  const capturedLate = await ended(); // taken after the hold ended (refunded)
  await pay(capturedLate, { status: "succeeded", captureId: "CAPTURE-94-B" });
  const refundedLate = await ended();
  await pay(refundedLate, { status: "refunded", captureId: "CAPTURE-94-C" });
  const unansweredNow = await ended(); // PayPal is still asked about it
  await unanswered(unansweredNow, { hoursAgo: 1 });
  const answeredNow = await ended(); // asked again until the hours are over
  await unanswered(answeredNow, { hoursAgo: 1, answered: true });
  const neverAnswered = await ended(); // on the host's list to check in PayPal
  await unanswered(neverAnswered, { hoursAgo: 30 });
  const checkedByHost = await ended(); // the host found nothing taken, or took it up with the guest
  await unanswered(checkedByHost, { hoursAgo: 30, dismissed: true });
  const neverAnsweredSince = await ended(); // an earlier call answered, a newer one not
  await unanswered(neverAnsweredSince, { hoursAgo: 60, answered: true });
  await env.pool.query(
    `UPDATE payments SET metadata = metadata || jsonb_build_object('capture_unanswered_at', NOW() - INTERVAL '30 hours') WHERE booking_id = $1`,
    [neverAnsweredSince],
  );
  const paidBefore = await ended({ paymentStatus: "paid" }); // from before online payment
  const confirmed = await ended({ bookingStatus: "confirmed", paymentStatus: "paid" });

  const deleted = { lapsed, replaced, letGo, neverPaid, declined, noPayment, answeredLongAgo, neverAnsweredLongAgo, declinedAfterPending };
  const kept = {
    fresh, live, capturing, capturedLate, refundedLate, unansweredNow, answeredNow, neverAnswered, checkedByHost, neverAnsweredSince,
    paidBefore, confirmed,
  };
  for (const [name, id] of Object.entries({ ...deleted, ...kept })) assert.ok(await stored(id), `${name} has details before`);

  // Two runs at once delete each once (earlier tests' ended holds too).
  const count = async () => Number((await env.pool.query("SELECT COUNT(*) FROM booking_guest_details")).rows[0].count);
  const before = await count();
  const runs = await Promise.all([jobs.runHoldExpiry(), jobs.runHoldExpiry()]);
  for (const [name, id] of Object.entries(deleted)) assert.equal(await stored(id), undefined, `${name}: deleted`);
  for (const [name, id] of Object.entries(kept)) assert.equal((await stored(id))?.phone, DETAILS.phone, `${name}: kept`);
  assert.equal(runs[0].cancelled + runs[1].cancelled, 1, JSON.stringify(runs));
  assert.equal(runs[0].guestDetailsDeleted + runs[1].guestDetailsDeleted, before - (await count()), JSON.stringify(runs));
  assert.deepEqual(await jobs.runHoldExpiry(), { cancelled: 0, guestDetailsDeleted: 0 });

  // The bookings stay; the host's list shows no details for them.
  const statuses = (await env.pool.query("SELECT id, booking_status FROM bookings WHERE id = ANY($1::bigint[])", [Object.values(deleted)])).rows;
  assert.deepEqual([...new Set(statuses.map((row) => row.booking_status))], ["cancelled"]);
  assert.equal(statuses.length, Object.keys(deleted).length);
  const listed = (await env.api("/api/bookings", { token: host.token })).json.bookings;
  assert.equal(listed.find((b) => b.id === lapsed).guest_details, null);
  assert.equal(listed.find((b) => b.id === fresh).guest_details.phone, DETAILS.phone);
});
