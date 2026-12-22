// A booking as its guest sees it, with the policy and terms it keeps
// (invariant 5), and the booking a request may see (its guest's, or any for
// the host).
import { getBookingForPayment } from "../db.js";
import { cancellationPolicyFor, readCancellationPolicy } from "../lib/cancellation.js";
import { todayInVillaTz } from "../lib/dates.js";
import { bookingParamSchema } from "../lib/validation.js";
import { validInput } from "./requests.js";

// The cancellation policy a booking keeps (invariant 5), dated from today on,
// as a quote shows a villa's (cancellationPolicyFor). Null, and logged, when
// the stored policy cannot be read.
export const keptPolicyOf = (booking) => {
  try {
    const policy = readCancellationPolicy(booking.cancellation_policy, { legacy: true });
    const firstNightAmount = booking.first_night_amount == null ? undefined : Number(booking.first_night_amount);
    return cancellationPolicyFor(booking.check_in_date, todayInVillaTz(), policy, firstNightAmount);
  } catch (error) {
    console.error(`[booking] the cancellation policy of booking ${booking.id} cannot be read:`, error.message);
    return null;
  }
};

// The cancellation terms a booking keeps, as stored: its policy and its first
// night's charge. Two holds with equal terms are cancelled alike; the payment
// page compares them (#71). Not dated, so they do not change overnight.
export const keptTermsOf = (booking) => ({
  policy: booking.cancellation_policy ?? null,
  firstNightAmount: booking.first_night_amount == null ? null : Number(booking.first_night_amount),
});

// The fields of a booking its guest (or the host) is shown while paying, with
// the quote and the cancellation policy it keeps (P4-2, #71): the payment page
// shows the hold's own terms, not the villa's current ones.
export const bookingForGuest = (booking) => ({
  id: booking.id,
  booking_number: booking.booking_number,
  villa_id: booking.villa_id,
  check_in_date: booking.check_in_date,
  check_out_date: booking.check_out_date,
  guests: booking.guests,
  nights: booking.nights,
  total_amount: booking.total_amount,
  payment_status: booking.payment_status,
  booking_status: booking.booking_status,
  hold_expires_at: booking.hold_expires_at,
  hold_seconds_left: booking.booking_status === "pending" ? Math.max(0, Math.floor(booking.hold_seconds_left ?? 0)) : null,
  price_breakdown: booking.price_breakdown ?? null,
  cancellation_policy: keptPolicyOf(booking),
  cancellation_terms: keptTermsOf(booking),
});

// The booking `id` from the path, after checking the caller may see it (its
// guest, or with hostToo the host). Answers 400/404/403 and returns null.
export const bookingFor = async (req, res, { hostToo }) => {
  const params = validInput(res, bookingParamSchema, req.params);
  if (!params) return null;
  const booking = await getBookingForPayment(params.id);
  if (!booking) {
    res.status(404).json({ error: "Booking not found" });
    return null;
  }
  const isHost = ["host", "admin"].includes(req.user.role);
  if (booking.guest_id !== req.user.id && !(hostToo && isHost)) {
    res.status(403).json({ error: "Not your booking" });
    return null;
  }
  return booking;
};
