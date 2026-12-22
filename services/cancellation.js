// What cancelling a booking does and what the guest is told about their money
// (PLAN P3-1, P3-2, P3-6). The preview and the cancel both use planCancellation,
// so the two never disagree.
import { getPayingPayment } from "../db.js";
import { cancellationOutcome, policyRefund, readCancellationPolicy } from "../lib/cancellation.js";
import { todayInVillaTz } from "../lib/dates.js";
import { formatMinorUnits, toMinorUnits } from "../lib/payments/money.js";
import { isHost } from "./auth.js";

// `part` of `total`, as the same part of `amount`, half a minor unit down
// (the guest's way, #35). BigInt: the product may pass 2^53.
const shareOf = (part, amount, total) =>
  total > 0 ? Number((2n * BigInt(part) * BigInt(amount) + BigInt(total) - 1n) / (2n * BigInt(total))) : 0;

// What a payment charged, in its own currency (invariant 8): { currency,
// amountMinor }, or null when it cannot be read (an old row's currency).
export const chargedBy = (payment) => {
  const currency = String(payment.currency ?? "").toUpperCase();
  try {
    const amountMinor = payment.amount_minor != null ? Number(payment.amount_minor) : toMinorUnits(payment.amount, currency);
    return amountMinor > 0 ? { currency, amountMinor } : null;
  } catch {
    return null;
  }
};

// What the guest paid for the booking, and the first night's part of it, in
// the currency it was charged in, with what was refunded of it already
// (refundedMinor: refunds that succeeded or are under way, PLAN P3-2). The
// first night is kept with the booking in USD (P3-6) and becomes the same
// share of the charge: exactly itself for PayPal, which charges USD as is. A
// booking without a payment row (or with one that cannot be read) was charged
// its USD total.
const chargeOf = (booking, payment) => {
  const totalMinor = toMinorUnits(booking.total_amount, "USD");
  const firstNightMinor = booking.first_night_amount == null ? null : toMinorUnits(booking.first_night_amount, "USD");
  const refundedMinor = payment?.refunded_minor ?? 0;
  const charged = payment ? chargedBy(payment) : null;
  if (!charged) return { currency: "USD", amountMinor: totalMinor, firstNightMinor, refundedMinor };
  return {
    ...charged,
    firstNightMinor: firstNightMinor == null ? null : shareOf(firstNightMinor, charged.amountMinor, totalMinor),
    refundedMinor,
  };
};

// "$274.00" for USD, "4000000 IDR" otherwise.
export const moneyText = (minor, currency) =>
  currency === "USD" ? `$${formatMinorUnits(minor, currency)}` : `${formatMinorUnits(minor, currency)} ${currency}`;

// A refund less what was refunded of the payment already.
const netOf = ({ refundRate, refundMinor, firstNightKeptMinor, reason }, { refundedMinor, currency }) => ({
  refundRate,
  refundMinor: Math.max(0, refundMinor - refundedMinor),
  ...(firstNightKeptMinor === undefined ? {} : { firstNightKeptMinor }),
  reason: refundedMinor > 0 ? `${reason} ${moneyText(refundedMinor, currency)} of the payment was refunded separately.` : reason,
});

// What cancelling `booking` as `user` does (PLAN P3-1, P3-2). The preview
// shows it and the cancel does it, so the two never disagree. Either
//   { refused: { status, error, code } }, or
//   { action, refundRate, refundMinor, currency, reason }, action being
//     "release"      a payment hold: no payment was completed;
//     "cancel"       a confirmed booking with nothing to refund: not paid, or
//                    its payment refunded already;
//     "refund"       paid through a payment provider: `payment` gives back
//                    refundMinor, in the currency it charged (invariant 8);
//     "paid_legacy"  marked paid with no payment row (seeded or old rows):
//                    nothing to send a refund through, so the host arranges
//                    it and the booking stays paid (#8).
// The refund follows the policy the booking was made under (invariant 5), of
// what the guest paid, less what was refunded of it already
// (alreadyRefundedMinor: e.g. in PayPal's dashboard; while such a refund is
// still pending at PayPal, the cancel waits for it). A guest cancels online
// and gets the policy's refund. The host refunds everything, or with
// `refundChoice` "policy" what the policy gives a guest who asked the host to
// cancel; the host's plan of a paid booking shows that as `policyRefund`.
// `db`: the transaction the cancel decides in.
export const planCancellation = async (booking, user, { db, refundChoice } = {}) => {
  if (booking.booking_status === "cancelled") {
    return { refused: { status: 400, error: "Booking is already cancelled", code: "ALREADY_CANCELLED" } };
  }
  if (booking.booking_status === "completed") {
    return { refused: { status: 400, error: "Completed bookings cannot be cancelled", code: "COMPLETED" } };
  }
  if (booking.booking_status === "pending") {
    // PayPal may be capturing it right now; a capture that lands after the
    // release is refunded by the webhook (#50).
    return { action: "release", refundRate: 0, refundMinor: 0, currency: "USD", reason: "No payment has been completed for this booking." };
  }
  const by = isHost(user) ? "host" : "guest";
  const paid = ["paid", "partially_refunded"].includes(booking.payment_status);
  const payment = paid ? await getPayingPayment(booking.id, db) : null;
  const charge = chargeOf(booking, payment);
  const stay = {
    checkInDate: booking.check_in_date,
    checkOutDate: booking.check_out_date,
    today: todayInVillaTz(),
    amountMinor: paid ? charge.amountMinor : 0,
    // Kept with the booking (P3-6); null for bookings made before, whose
    // policies never keep it.
    firstNightMinor: charge.firstNightMinor,
    policy: readCancellationPolicy(booking.cancellation_policy, { legacy: true }),
    currency: charge.currency,
  };
  const outcome = cancellationOutcome({ ...stay, by });
  if (!outcome.allowed) return { refused: { status: 409, error: outcome.reason, code: outcome.code } };
  // A refund PayPal has not finished (one made in its dashboard) may still
  // give back money or fail: what is owed is decided once it has (P3-2 review).
  if (payment?.pending_refund_minor > 0) {
    return {
      refused: {
        status: 409,
        error: "PayPal is still processing a refund for this booking. Please try again once it has finished, or contact the host.",
        code: "REFUND_IN_PROGRESS",
      },
    };
  }
  if (!paid) {
    const reason = booking.payment_status === "refunded" ? "The payment for this booking was refunded already." : "Nothing was paid for this booking.";
    return { action: "cancel", refundRate: 0, refundMinor: 0, currency: "USD", reason };
  }
  const guestAsked = policyRefund(stay);
  return {
    action: payment ? "refund" : "paid_legacy",
    ...netOf(by === "host" && refundChoice === "policy" ? guestAsked : outcome, charge),
    currency: charge.currency,
    payment,
    ...(charge.refundedMinor > 0 ? { alreadyRefundedMinor: charge.refundedMinor } : {}),
    ...(by === "host" ? { policyRefund: netOf(guestAsked, charge) } : {}),
  };
};

export const amountOf = (minor, currency) => Number(formatMinorUnits(minor, currency));

// The cancellation preview's body for a plan; also sent with a 409
// REFUND_CHANGED. `refundIssued` is false: a preview sends nothing.
// `firstNightKept`: the first night's charge a tier kept (P3-6).
const firstNightKeptOf = ({ firstNightKeptMinor }, currency) =>
  firstNightKeptMinor === undefined ? {} : { firstNightKept: amountOf(firstNightKeptMinor, currency) };
export const cancellationPreviewOf = (plan) => {
  if (plan.refused) return { canCancel: false, code: plan.refused.code, reason: plan.refused.error };
  const { currency } = plan;
  return {
    canCancel: true,
    refundRate: plan.refundRate,
    refundAmount: amountOf(plan.refundMinor, currency),
    ...firstNightKeptOf(plan, currency),
    ...(plan.alreadyRefundedMinor ? { alreadyRefunded: amountOf(plan.alreadyRefundedMinor, currency) } : {}),
    currency,
    reason: plan.reason,
    refundIssued: false,
    ...(plan.policyRefund
      ? {
          policyRefund: {
            refundRate: plan.policyRefund.refundRate,
            refundAmount: amountOf(plan.policyRefund.refundMinor, currency),
            ...firstNightKeptOf(plan.policyRefund, currency),
            reason: plan.policyRefund.reason,
          },
        }
      : {}),
  };
};

// What the guest is told about their money after a cancel (English, shown to
// the guest; the host's screen shows its own words). Null when nothing is
// owed. Only what is true: the host sees refunds that did not go through in
// the dashboard's list (not by email: #91), and nothing for a booking with
// no payment row.
export const refundMessageOf = (plan, refund) => {
  if (plan.refundMinor === 0) return null;
  const amount = moneyText(plan.refundMinor, plan.currency);
  if (!refund) {
    return plan.action === "paid_legacy" ? `Your refund of ${amount} could not be sent online. Please contact the host about it.` : null;
  }
  if (refund.status === "succeeded") return `Your refund of ${amount} has been sent to the account you paid with. It may take a few days to show.`;
  if (refund.status === "failed") return `Your refund of ${amount} could not be sent automatically. It is listed for the host, who will arrange it.`;
  if (refund.provider_refund_id) return `Your refund of ${amount} is being processed by PayPal. It may take a few days to show.`;
  return `Your refund of ${amount} is not confirmed yet. It is listed for the host, who will make sure it is sent.`;
};

export const refundView = (refund) => ({
  id: refund.id,
  status: refund.status,
  amount: amountOf(Number(refund.amount_minor), refund.currency),
  currency: refund.currency,
});

// The booking a guest may see and cancel: their own, or any for the host.
