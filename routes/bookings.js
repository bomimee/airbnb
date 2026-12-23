// Bookings: the guest's and the host's lists, booking a stay (a payment hold,
// P1-6), a booking and its page (P4-2), finding it by email, and the guest's
// details (P4-5).
import express from "express";
import jwt from "jsonwebtoken";
import { createHmac, randomBytes } from "node:crypto";
import {
  createBookingAccessLink,
  createBookingHold,
  findBookingAccessLink,
  findBookingByNumberAndEmail,
  getAllBookings,
  getBookingByNumber,
  getBookingForPage,
  getBookingMoney,
  getBookingsByUserId,
  getGuestDetails,
  getLatestGuestDetails,
  getVillaConfig,
  takeRateLimitSlot,
  updateGuestDetails,
  useBookingAccessLink,
} from "../db.js";
import { actorOf } from "../lib/bookingStatus.js";
import { limitSubjectOf } from "../lib/clientAddress.js";
import { todayInVillaTz } from "../lib/dates.js";
import { guestDetailsEditable, readGuestDetails } from "../lib/guestDetails.js";
import { isAnswerError } from "../lib/httpErrors.js";
import { bookingAccessEmail } from "../lib/mailer/templates.js";
import { CAPTURE_ANSWER_WAIT_MINUTES } from "../lib/payments/checkout.js";
import { LIMITS } from "../lib/rateLimits.js";
import { errorForLog } from "../lib/redact.js";
import { STAY_TIMES } from "../lib/site.js";
import {
  bookingAccessSchema,
  bookingLookupSchema,
  bookingNumberParamSchema,
  bookingRequestSchema,
} from "../lib/validation.js";
import { afterAnswering } from "../services/afterAnswering.js";
import { authenticate, isHost, tokenHashOf } from "../services/auth.js";
import { bookingFor, bookingForGuest, keptPolicyOf, keptTermsOf } from "../services/bookings.js";
import {
  amountOf,
  cancellationPreviewOf,
  chargedBy,
  planCancellation,
  refundView,
} from "../services/cancellation.js";
import { FRONTEND_ORIGIN, JWT_SECRET } from "../services/config.js";
import { providers } from "../services/providers.js";
import { limitRequests, sendTooMany, validInput, villaIdParam } from "../services/requests.js";
import { quoteStay } from "../services/villas.js";

const router = express.Router();
router.param("villaId", villaIdParam);

router.get("/api/bookings/me", authenticate, async (req, res) => {
  try {
    const bookings = await getBookingsByUserId(req.user.id);
    res.json({ bookings });
  } catch (error) {
    console.error("Failed to fetch user bookings:", errorForLog(error));
    res.status(500).json({ error: "Failed to fetch bookings" });
  }
});

router.get("/api/bookings", authenticate, async (req, res) => {
  if (!["host", "admin"].includes(req.user.role)) {
    return res.status(403).json({ error: "Host access required" });
  }

  try {
    const bookings = await getAllBookings();
    res.json({ bookings });
  } catch (error) {
    console.error("Failed to fetch all bookings:", errorForLog(error));
    res.status(500).json({ error: "Failed to fetch bookings" });
  }
});

router.post("/api/bookings", authenticate, async (req, res) => {
  // Only villaId, the dates and guests are read: a client-sent amount is
  // dropped here (invariant 4).
  const input = validInput(res, bookingRequestSchema, req.body);
  if (!input) return;
  // Who is coming (PLAN P4-5), when the payment page holds the stay again for
  // a guest who gave it: the new hold keeps it.
  let guestDetails = null;
  if (req.body.guestDetails !== undefined && req.body.guestDetails !== null) {
    const read = readGuestDetails(req.body.guestDetails);
    if (read.error) return res.status(400).json({ error: read.error, field: read.field });
    guestDetails = read.details;
  }
  // Booking emails go to the account's address, so it is confirmed first (P4-7).
  if (!req.user.email_verified_at) {
    return res.status(403).json({
      error: "Please confirm your email address before booking. Open the link we sent you, or send yourself a new one from the top of the page.",
      code: "EMAIL_NOT_VERIFIED",
    });
  }
  const { villaId, checkInDate, checkOutDate, guests } = input;

  try {
    const { quote: total, cancellationPolicy, firstNightAmount } = await quoteStay({ villaId, checkInDate, checkOutDate, guests });

    // A payment hold (P1-4): booked, held or blocked nights are a 409, checked
    // and inserted under the villa lock with the database constraint behind it.
    // Asking again for the same stay returns the same hold (200).
    const { booking: held, reused } = await createBookingHold({
      villaId,
      guestId: req.user.id,
      checkInDate,
      checkOutDate,
      guests,
      nights: total.nights,
      pricePerNight: Math.round(total.nightlyTotal / total.nights),
      totalAmount: total.totalAmount,
      firstNightAmount,
      cancellationPolicy,
      priceBreakdown: total,
      actor: actorOf(req.user),
      guestDetails,
    });

    // A hold asked for again comes with the breakdown it was made from (the
    // same total: the hold is reused only then), and every hold with the
    // cancellation policy it keeps (#71).
    const booking = { ...held };
    delete booking.price_breakdown;
    delete booking.cancellation_policy;
    res.status(reused ? 200 : 201).json({
      booking,
      priceBreakdown: (reused && held.price_breakdown) || total,
      cancellationPolicy: keptPolicyOf(held),
      cancellationTerms: keptTermsOf(held),
      guestDetails: await getGuestDetails(held.id),
    });
  } catch (error) {
    // 409 HOLD_ENDED and 429 TOO_MANY_HOLDS say when to try again (P1-8).
    if (error.retryAfterSeconds) res.set("Retry-After", String(error.retryAfterSeconds));
    if (isAnswerError(error)) {
      return res.status(error.status).json({
        error: error.message,
        ...(error.code ? { code: error.code } : {}),
        ...(error.retryAfterSeconds ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
      });
    }
    console.error("Failed to create booking:", errorForLog(error));
    res.status(500).json({ error: "Failed to create booking" });
  }
});

router.get("/api/bookings/:id", authenticate, async (req, res) => {
  try {
    const booking = await bookingFor(req, res, { hostToo: true });
    if (booking) res.json({ booking: { ...bookingForGuest(booking), guest_details: await getGuestDetails(booking.id) } });
  } catch (error) {
    console.error("Failed to fetch booking:", errorForLog(error));
    res.status(500).json({ error: "Failed to fetch booking" });
  }
});

// ───────────── The booking page (PLAN P4-2) ─────────────


// An emailed booking link works once, for this long.
const ACCESS_LINK_MINUTES = 30;
// What opening it gives: the booking's page, for this long, on that browser.
const VIEW_TOKEN_LIFETIME = "1h";
const VIEW_TOKEN_SCOPE = "booking-view";
// Lookups ask for an email to be sent: a few an hour from one address, and
// for one booking number from anywhere.
const LOOKUPS_PER_ADDRESS_PER_HOUR = 5;
const LOOKUPS_PER_BOOKING_PER_HOUR = 3;
// View tokens have their own key, derived from JWT_SECRET: a sign-in token is
// never taken for a view token, nor a view token for a sign-in.
const VIEW_TOKEN_KEY = createHmac("sha256", JWT_SECRET).update("sentilow booking-view token").digest();

// A payment on the booking page: what it took, in the currency it charged.
const paymentView = (payment) => {
  const charged = chargedBy(payment);
  return {
    id: payment.id,
    provider: payment.provider,
    status: payment.status,
    amount: charged ? amountOf(charged.amountMinor, charged.currency) : Number(payment.amount),
    currency: charged ? charged.currency : String(payment.currency ?? "").toUpperCase(),
    createdAt: payment.created_at,
  };
};

// The policy the booking keeps, from today on, and what cancelling it today
// would give the guest back (the guest's own cancel; the host may give more).
// Null, and logged, if the booking's stored terms cannot be read: the rest of
// the page still shows.
// refundOnline: false when the booking was marked paid with no payment row
// (#8): its refund cannot be sent online and the host arranges it.
const cancellationTermsOf = async (booking) => {
  const cancellationPolicy = keptPolicyOf(booking);
  try {
    const plan = await planCancellation(booking, { role: "guest" });
    const cancellation = cancellationPreviewOf(plan);
    return {
      cancellationPolicy,
      cancellation: plan.refused ? cancellation : { ...cancellation, refundOnline: plan.action !== "paid_legacy" },
    };
  } catch (error) {
    console.error(`[booking-page] what cancelling booking ${booking.id} would refund:`, error.message);
    return { cancellationPolicy, cancellation: null };
  }
};

// What the booking page shows: the stay, what it cost (the quote the hold
// kept; null for bookings from before #62), its cancellation terms, its
// payments and refunds, and the check-in times. No guest contact details and
// no payment provider ids. `paymentBeingChecked`: PayPal has not answered
// about a payment yet, for as long as the payment page says so (#143).
const bookingPageOf = async (booking) => {
  const [config, money, terms] = await Promise.all([
    getVillaConfig(booking.villa_id),
    getBookingMoney(booking.id, { answerWaitMinutes: CAPTURE_ANSWER_WAIT_MINUTES }),
    cancellationTermsOf(booking),
  ]);
  return {
    id: booking.id,
    bookingNumber: booking.booking_number,
    villaId: booking.villa_id,
    villaName: typeof config?.name === "string" && config.name ? config.name : booking.villa_id,
    villaLocation: typeof config?.location === "string" && config.location ? config.location : null,
    checkInDate: booking.check_in_date,
    checkOutDate: booking.check_out_date,
    nights: booking.nights,
    guests: booking.guests,
    bookingStatus: booking.booking_status,
    paymentStatus: booking.payment_status,
    holdSecondsLeft: booking.booking_status === "pending" ? Math.max(0, Math.floor(booking.hold_seconds_left ?? 0)) : null,
    totalAmount: Number(booking.total_amount),
    currency: "USD",
    priceBreakdown: booking.price_breakdown ?? null,
    ...terms,
    payments: money.payments.map(paymentView),
    refunds: money.refunds.map((refund) => ({ ...refundView(refund), kind: refund.kind, createdAt: refund.created_at })),
    paymentBeingChecked: money.paymentBeingChecked,
    stay: STAY_TIMES,
  };
};

// A signed-in guest's own booking, or any booking for the host. Anyone else
// is told there is no such booking, as for a number that does not exist.
// `yours`: the signed-in user is its guest (only they pay for it).
router.get("/api/bookings/by-number/:bookingNumber", authenticate, async (req, res) => {
  const params = validInput(res, bookingNumberParamSchema, req.params);
  if (!params) return;
  try {
    const booking = await getBookingByNumber(params.bookingNumber);
    const yours = booking?.guest_id === req.user.id;
    if (!booking || (!yours && !isHost(req.user))) {
      return res.status(404).json({ error: "Booking not found" });
    }
    // Who is coming (PLAN P4-5): for the signed-in guest and the hosts only,
    // not on a page opened from an emailed link.
    const [page, guestDetails] = await Promise.all([bookingPageOf(booking), getGuestDetails(booking.id)]);
    res.json({
      booking: { ...page, guestDetails, guestDetailsEditable: yours && guestDetailsEditable(booking, todayInVillaTz()) },
      yours,
    });
  } catch (error) {
    console.error("Failed to fetch booking page:", errorForLog(error));
    res.status(500).json({ error: "Failed to fetch booking" });
  }
});

const LOOKUP_ANSWER = {
  message: `If that booking number belongs to that email address, we have sent it a link to the booking. The link works once, for ${ACCESS_LINK_MINUTES} minutes.`,
};
const TOO_MANY_LOOKUPS = "Too many booking lookups. Please try again later, or sign in to see your bookings.";

// Finding a booking without signing in: its number and the guest's email.
// When both match, a link to the booking is emailed to the guest; the answer
// is the same either way, so this never tells whether a booking or an address
// exists. Without email (no provider set) it is off for everyone: 503.
router.post("/api/booking-lookup", async (req, res) => {
  const input = validInput(res, bookingLookupSchema, req.body);
  if (!input) return;
  if (!providers.mailer) {
    return res.status(503).json({
      error: "Finding a booking by email is not available right now. Please sign in to see your bookings.",
      code: "MAIL_OFF",
    });
  }
  try {
    const byAddress = await takeRateLimitSlot({
      bucket: "booking-lookup-ip",
      subject: limitSubjectOf(req.ip),
      limit: LOOKUPS_PER_ADDRESS_PER_HOUR,
      windowMinutes: 60,
    });
    if (!byAddress.allowed) return sendTooMany(res, byAddress.retryAfterSeconds, { error: TOO_MANY_LOOKUPS, code: "TOO_MANY_LOOKUPS" });
    // Per booking number and email together, so someone who knows a number
    // cannot use up its guest's lookups with other addresses.
    const byNumber = await takeRateLimitSlot({
      bucket: "booking-lookup-number",
      subject: `${input.bookingNumber.toUpperCase()}:${tokenHashOf(input.email.toLowerCase()).slice(0, 32)}`,
      limit: LOOKUPS_PER_BOOKING_PER_HOUR,
      windowMinutes: 60,
    });
    if (!byNumber.allowed) return sendTooMany(res, byNumber.retryAfterSeconds, { error: TOO_MANY_LOOKUPS, code: "TOO_MANY_LOOKUPS" });

    const found = await findBookingByNumberAndEmail(input.bookingNumber, input.email);
    if (found) {
      const send = providers.mailer;
      afterAnswering("a booking link", async () => {
        // 256 random bits; the link carries it after "#", so it never reaches
        // a server log or another site's Referer.
        const token = randomBytes(32).toString("base64url");
        await createBookingAccessLink({ bookingId: found.id, tokenHash: tokenHashOf(token), minutes: ACCESS_LINK_MINUTES });
        const link = `${FRONTEND_ORIGIN}/bookings/access#${token}`;
        await send.send({ to: found.email, ...bookingAccessEmail({ bookingNumber: found.booking_number, link, minutes: ACCESS_LINK_MINUTES }) });
      });
    }
    res.status(202).json(LOOKUP_ANSWER);
  } catch (error) {
    console.error("Booking lookup failed:", errorForLog(error));
    res.status(500).json({ error: "Could not look up the booking. Please try again." });
  }
});

const viewTokenFor = (bookingId) =>
  jwt.sign({ scope: VIEW_TOKEN_SCOPE, bookingId }, VIEW_TOKEN_KEY, { algorithm: "HS256", expiresIn: VIEW_TOKEN_LIFETIME });

// The booking id a view token gives, or null.
const bookingIdOfViewToken = (req) => {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return null;
  try {
    const payload = jwt.verify(header.slice("Bearer ".length), VIEW_TOKEN_KEY, { algorithms: ["HS256"] });
    return payload.scope === VIEW_TOKEN_SCOPE && Number.isSafeInteger(payload.bookingId) && payload.bookingId > 0 ? payload.bookingId : null;
  } catch {
    return null;
  }
};

// Opens an emailed link: once, before it expires. Gives the booking's page
// and a view token that shows it again for an hour (GET /api/booking-view);
// it does not sign in, so paying or cancelling still needs the guest's account.
router.post("/api/booking-access", limitRequests(LIMITS.bookingLink), async (req, res) => {
  const input = validInput(res, bookingAccessSchema, req.body);
  if (!input) return;
  const gone = () =>
    res.status(410).json({ error: "This link has expired or has been used. Please ask for a new one.", code: "LINK_GONE" });
  try {
    // The page is made before the link is used, so a failure on the way does
    // not spend it. Using it is one statement: of two requests with the same
    // link, one gets the page.
    const tokenHash = tokenHashOf(input.token);
    const bookingId = await findBookingAccessLink(tokenHash);
    const booking = bookingId ? await getBookingForPage(bookingId) : null;
    if (!booking) return gone();
    const page = await bookingPageOf(booking);
    if ((await useBookingAccessLink(tokenHash)) !== booking.id) return gone();
    res.json({ booking: page, viewToken: viewTokenFor(booking.id) });
  } catch (error) {
    console.error("Opening a booking link failed:", errorForLog(error));
    res.status(500).json({ error: "Could not open the booking. Please try again." });
  }
});

router.get("/api/booking-view", async (req, res) => {
  const bookingId = bookingIdOfViewToken(req);
  if (!bookingId) {
    return res.status(401).json({ error: "This page has expired. Please ask for a new link to your booking.", code: "VIEW_EXPIRED" });
  }
  try {
    const booking = await getBookingForPage(bookingId);
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    res.json({ booking: await bookingPageOf(booking) });
  } catch (error) {
    console.error("Failed to fetch booking page:", errorForLog(error));
    res.status(500).json({ error: "Failed to fetch booking" });
  }
});

// ───────────── Guest details (PLAN P4-5) ─────────────

// The booking's own guest gives or changes who is coming (lib/guestDetails.js):
// while its hold lasts, and once confirmed until the stay is over. The hosts
// read it (the booking list and page) but do not change it. Nothing of it is
// logged.
router.put("/api/bookings/:id/guest-details", authenticate, async (req, res) => {
  try {
    const booking = await bookingFor(req, res, { hostToo: false });
    if (!booking) return;
    const read = readGuestDetails(req.body?.guestDetails);
    if (read.error) return res.status(400).json({ error: read.error, field: read.field });
    if (!guestDetailsEditable(booking, todayInVillaTz())) {
      // An unpaid hold whose time is up, or that was let go (another hold
      // replaced it): the payment page holds the dates again with the details.
      const holdEnded =
        booking.booking_status === "pending" || (booking.booking_status === "cancelled" && booking.payment_status === "pending");
      return res.status(409).json(
        holdEnded
          ? { error: "Your hold on these dates has ended.", code: "HOLD_NOT_LIVE" }
          : { error: "The details of this booking can no longer be changed here. Please message your host instead.", code: "DETAILS_CLOSED" },
      );
    }
    res.json({ guestDetails: await updateGuestDetails(booking.id, read.details) });
  } catch (error) {
    console.error("[guest details] could not save:", error.message);
    res.status(500).json({ error: "Your details could not be saved. Please try again." });
  }
});

// The details the signed-in guest gave last, so a new booking's form starts
// from them (null if none). Only their own.
router.get("/api/account/guest-details", authenticate, async (req, res) => {
  try {
    res.json({ guestDetails: await getLatestGuestDetails(req.user.id) });
  } catch (error) {
    console.error("[guest details] could not read:", error.message);
    res.status(500).json({ error: "Could not load your details" });
  }
});

export default router;
