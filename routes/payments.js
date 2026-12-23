// Paying for a booking with PayPal (PLAN P3-3) and what needs the host:
// refunds and payment events (P3-2). The webhook has its own router, mounted
// before the JSON body parser (its signature covers the raw body).
import express from "express";
import {
  getBookingForPayment,
  getPaymentAttention,
  getRefundById,
  getRefundHistory,
  noteUnansweredCaptureDismissed,
  takeRateLimitSlot,
} from "../db.js";
import { isAnswerError } from "../lib/httpErrors.js";
import {
  captureOrderForBooking,
  createOrderForBooking,
  refusedOutright,
  retryRefund,
} from "../lib/payments/checkout.js";
import { refundCosts } from "../lib/payments/fees.js";
import { toMinorUnits } from "../lib/payments/money.js";
import { PaymentProviderError } from "../lib/payments/paypal.js";
import { PAYPAL_ORDERS_ACCOUNT, TOO_MANY_ORDERS } from "../lib/rateLimits.js";
import { errorForLog } from "../lib/redact.js";
import { paypalCaptureSchema, refundRetrySchema, unansweredCheckedSchema } from "../lib/validation.js";
import { deliverEmailsSoon } from "../services/afterAnswering.js";
import { authenticate, requireRole } from "../services/auth.js";
import { finishBeforeExit } from "../services/inFlight.js";
import { bookingFor, bookingForGuest } from "../services/bookings.js";
import { amountOf, refundView } from "../services/cancellation.js";
import { providers } from "../services/providers.js";
import { sendTooMany, validInput, villaIdParam } from "../services/requests.js";
import { stopping } from "../services/stopping.js";

const router = express.Router();
router.param("villaId", villaIdParam);

// What the browser needs to show the PayPal buttons, or paypal: null when
// online payment is off.
router.get("/api/payments/config", (req, res) => {
  res.json({ paypal: providers.paymentAdapter ? providers.paymentAdapter.publicConfig() : null });
});

const PAYMENTS_OFF = { error: "Online payment is not available yet", code: "PAYMENTS_OFF" };
const PAYMENT_IN_PROGRESS = {
  error: "PayPal is still processing an earlier payment for this booking. Please wait a few minutes instead of paying again.",
  code: "PAYMENT_IN_PROGRESS",
};
// A capture call of another order of the booking PayPal has not answered yet
// (#162): sent with that order (`orderId`), which the payment page checks
// instead of paying again.
const PAYMENT_BEING_CHECKED = {
  error: "We are still waiting for PayPal's answer about an earlier payment for this booking. Please check that payment instead of paying again.",
  code: "PAYMENT_BEING_CHECKED",
};
const PROVIDER_UNREACHABLE = {
  error: "We could not get an answer from PayPal. Please try again in a moment; you will not be charged twice.",
  code: "PAYMENT_PROVIDER_ERROR",
};
// PayPal said a definite no (refusedOutright), so nothing was taken. Never
// PayPal's own words or status (P5-2). A capture refusal is a 4xx, so the
// payment page does not tell the guest to check for a charge that never
// happened and resend the same refused capture (P5-2 review).
const ORDER_REFUSED = {
  error: "PayPal could not start this payment, and you have not been charged. Please try again later or contact the host.",
  code: "PAYMENT_NOT_STARTED",
};
const CAPTURE_REFUSED = {
  error: "PayPal did not take this payment, so you have not been charged. Please go back to the calendar and try again.",
  code: "PAYMENT_NOT_COMPLETED",
};
// Another channel's booking covers one of the hold's nights (P1-7, #147).
const DATES_TAKEN = { error: "These dates were just booked on another channel. You have not been charged.", code: "DATES_TAKEN" };

// Creates a PayPal order for the booking's stored total (PLAN P3-3). Only its
// guest may pay; anything the client sends about amounts is ignored
// (invariant 4). 409 when it is not a hold with enough time left to pay, or
// another channel has taken one of its nights. 429 past the orders one
// account may start in a short time (#151).
router.post("/api/bookings/:id/paypal-order", authenticate, finishBeforeExit(async (req, res) => {
  if (!providers.paymentAdapter) return res.status(503).json(PAYMENTS_OFF);
  try {
    const booking = await bookingFor(req, res, { hostToo: false });
    if (!booking) return;
    const slot = await takeRateLimitSlot({ ...PAYPAL_ORDERS_ACCOUNT, subject: String(req.user.id) });
    if (!slot.allowed) return sendTooMany(res, slot.retryAfterSeconds, { error: TOO_MANY_ORDERS, code: "TOO_MANY_ORDERS" });
    const result = await createOrderForBooking(providers.paymentAdapter, booking.id);
    if (result.outcome === "not_payable") {
      return res.status(409).json({ error: "This booking is not waiting for payment.", code: "NOT_PAYABLE" });
    }
    if (result.outcome === "payment_in_progress") return res.status(409).json(PAYMENT_IN_PROGRESS);
    if (result.outcome === "payment_unanswered") {
      return res.status(409).json({ ...PAYMENT_BEING_CHECKED, orderId: result.unansweredOrderId });
    }
    if (result.outcome === "dates_taken") return res.status(409).json(DATES_TAKEN);
    if (result.outcome === "hold_ending") {
      return res.status(409).json({
        error: "Your hold on these dates is about to end. Please start the booking again.",
        code: "HOLD_ENDING",
      });
    }
    res.status(201).json({ orderId: result.orderId });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    if (error instanceof PaymentProviderError) {
      console.error("[payments] PayPal order failed:", error.message, error.debugId ?? "");
      if (refusedOutright(error)) return res.status(422).json(ORDER_REFUSED);
      return res.status(502).json(PROVIDER_UNREACHABLE);
    }
    console.error("Failed to create PayPal order:", errorForLog(error));
    res.status(500).json({ error: "Failed to start the payment" });
  }
}));

// Captures the PayPal order the guest approved and confirms the booking
// (PLAN P3-3). Never captures for a booking that is paid already, cancelled,
// or whose hold ended (see lib/payments/checkout.js).
const CAPTURE_ANSWERS = {
  confirmed: [200, {}],
  capture_pending: [202, { message: "PayPal is still processing this payment. Your booking is confirmed as soon as it completes." }],
  refunding: [409, { error: "We could not confirm the booking with this payment, so it is being refunded in full.", code: "NOT_CONFIRMED" }],
  payment_not_found: [404, { error: "Payment not found" }],
  already_paid: [409, { error: "This booking is already paid. If PayPal took this payment as well, it is refunded in full.", code: "ALREADY_PAID" }],
  // 202: the payment page keeps asking (#140). A live hold gets
  // CAPTURE_UNCONFIRMED_LIVE instead (see below).
  capture_unconfirmed: [
    202,
    {
      message:
        "We are still waiting for PayPal's answer about this payment. It can no longer confirm this booking, so if PayPal took the money, it is refunded in full.",
      code: "CAPTURE_UNCONFIRMED",
    },
  ],
  hold_expired: [409, { error: "Your hold on these dates ended before the payment went through. You have not been charged.", code: "HOLD_EXPIRED" }],
  booking_cancelled: [
    409,
    { error: "This booking was cancelled before this payment went through. You have not been charged for this payment.", code: "BOOKING_CANCELLED" },
  ],
  dates_taken: [409, DATES_TAKEN],
  restart: [422, { error: "PayPal could not use that payment method. Please choose another one.", code: "PAYMENT_METHOD_DECLINED" }],
  declined: [422, { error: "PayPal declined this payment. You have not been charged.", code: "PAYMENT_DECLINED" }],
  refused: [422, CAPTURE_REFUSED],
  not_approved: [409, { error: "The payment has not been approved in PayPal yet.", code: "ORDER_NOT_APPROVED" }],
  payment_in_progress: [409, PAYMENT_IN_PROGRESS],
  payment_unanswered: [409, PAYMENT_BEING_CHECKED],
  review: [202, { message: "We are checking this payment with PayPal. The host will contact you about this booking.", code: "UNDER_REVIEW" }],
};

// capture_unconfirmed while the hold is live: the payment, if it lands, still
// confirms the booking (#140).
const CAPTURE_UNCONFIRMED_LIVE = [
  202,
  {
    message:
      "We are still waiting for PayPal's answer about this payment. If PayPal took the money while your dates are held, your booking is confirmed; anything taken after that is refunded in full.",
    code: "CAPTURE_UNCONFIRMED",
  },
];

// "Not charged" for an order that was never captured, while another order of
// the booking is refunded in full (#167): both are said.
const OTHER_REFUND_NOTES = {
  refunding: (several) =>
    several ? "Earlier payments for this booking are being refunded in full." : "An earlier payment for this booking is being refunded in full.",
  refunded: (several) =>
    several ? "Earlier payments for this booking were refunded in full." : "An earlier payment for this booking was refunded in full.",
};
const withOtherRefund = (body, otherRefund) => {
  const note = otherRefund && OTHER_REFUND_NOTES[otherRefund.state]?.(otherRefund.payments > 1);
  if (!note || !body.error) return body;
  return { ...body, error: `${body.error.replace("You have not been charged.", "You have not been charged for this payment.")} ${note}` };
};

router.post("/api/bookings/:id/paypal-capture", authenticate, finishBeforeExit(async (req, res) => {
  if (!providers.paymentAdapter) return res.status(503).json(PAYMENTS_OFF);
  const input = validInput(res, paypalCaptureSchema, req.body);
  if (!input) return;
  try {
    const booking = await bookingFor(req, res, { hostToo: false });
    if (!booking) return;
    const result = await captureOrderForBooking(providers.paymentAdapter, booking.id, input.orderId, {
      guestId: booking.guest_id,
      signal: stopping(),
    });
    const [status, answer] = result.outcome === "capture_unconfirmed" && result.confirmable ? CAPTURE_UNCONFIRMED_LIVE : CAPTURE_ANSWERS[result.outcome];
    const body = withOtherRefund(answer, result.otherRefund);
    const current = bookingForGuest(await getBookingForPayment(booking.id));
    const orderToCheck = result.unansweredOrderId ? { orderId: result.unansweredOrderId } : {};
    res.status(status).json({ outcome: result.outcome, booking: current, ...body, ...orderToCheck });
    deliverEmailsSoon();
  } catch (error) {
    // 503 when the villa's locks were busy: nothing was captured, try again.
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    // Every definite no from PayPal comes back as an outcome above, after
    // PayPal said the order has no capture. A PayPal error thrown here (no
    // answer, a failed order lookup, a refused access token) says nothing
    // about whether money moved: the guest is told to check, never that they
    // were not charged (#114).
    if (error instanceof PaymentProviderError) {
      console.error("[payments] PayPal capture got no clear answer:", error.message, error.debugId ?? "");
      return res.status(502).json(PROVIDER_UNREACHABLE);
    }
    console.error("Failed to capture PayPal order:", errorForLog(error));
    res.status(500).json({ error: "Failed to complete the payment" });
  }
}));

// What needs the host (PLAN P3-2, #46): refunds still pending or failed, with
// whether the retry below can send them, payment events filed for a person in
// the last 90 days, and capture calls PayPal never answered about in a day
// (#148) that the host has not checked (#153). The newest 100 events and
// captures (PAYMENT_ATTENTION_LIMIT); unansweredCapturesTruncated says there
// were more captures. Booking numbers only, no guest details.
router.get("/api/payments/attention", authenticate, requireRole("host", "admin"), async (req, res) => {
  try {
    const { refunds, events, captures, capturesTruncated } = await getPaymentAttention();
    res.json({
      refunds: refunds.map((refund) => ({
        id: refund.id,
        bookingId: refund.booking_id,
        bookingNumber: refund.booking_number,
        villaId: refund.villa_id,
        kind: refund.kind,
        provider: refund.provider,
        // What a retry sends: a failed refund less what was refunded at
        // PayPal since (retryRefund).
        amount: amountOf(Number(refund.still_owed_minor), refund.currency),
        currency: refund.currency,
        status: refund.status,
        attempt: refund.attempt,
        providerRefundId: refund.provider_refund_id,
        lastError: refund.last_error,
        // PayPal is still processing a refund of this payment made in its
        // dashboard: a retry waits for it (it may yet fail).
        externalPending: refund.status === "failed" && Number(refund.external_pending_minor) > 0,
        // PayPal is still processing one it has: its webhook finishes it.
        canRetry:
          providers.paymentAdapter?.provider === refund.provider &&
          !(refund.status === "pending" && refund.provider_refund_id) &&
          !(refund.status === "failed" && Number(refund.external_pending_minor) > 0),
        createdAt: refund.created_at,
        updatedAt: refund.updated_at,
      })),
      events: events.map((event) => ({
        id: event.id,
        type: event.event_type,
        outcome: event.outcome,
        bookingId: event.booking_id,
        bookingNumber: event.booking_number,
        receivedAt: event.received_at,
      })),
      unansweredCaptures: captures.map((payment) => ({
        paymentId: payment.id,
        bookingId: payment.booking_id,
        bookingNumber: payment.booking_number,
        villaId: payment.villa_id,
        orderId: payment.order_id,
        amount: amountOf(Number(payment.amount_minor), payment.currency),
        currency: payment.currency,
        unansweredAt: payment.unanswered_at,
      })),
      unansweredCapturesTruncated: capturesTruncated,
    });
  } catch (error) {
    console.error("Failed to list payments needing attention:", errorForLog(error));
    res.status(500).json({ error: "Failed to list payments needing attention" });
  }
});

// The host checked in PayPal a capture PayPal never answered about (#153):
// the call `unansweredAt` the list showed leaves it. The payment is left as
// it is: whatever PayPal did, the host settles in PayPal. 409 CAPTURE_CHANGED
// when the payment is not listed for that call (a newer call since, PayPal
// answered, or not such a payment); the host reloads the list.
router.post("/api/payments/:id/unanswered-checked", authenticate, requireRole("host", "admin"), async (req, res) => {
  const paymentId = /^\d{1,15}$/.test(req.params.id) ? Number(req.params.id) : 0;
  if (!paymentId) return res.status(400).json({ error: "Invalid payment id" });
  const input = validInput(res, unansweredCheckedSchema, req.body ?? {});
  if (!input) return;
  try {
    const outcome = await noteUnansweredCaptureDismissed(paymentId, input.unansweredAt, req.user.id);
    if (outcome === "not_found") return res.status(404).json({ error: "Payment not found" });
    if (outcome === "changed") {
      return res.status(409).json({
        error: "This payment has changed since the list was loaded. Please check the list again.",
        code: "CAPTURE_CHANGED",
      });
    }
    res.json({ checked: true });
  } catch (error) {
    console.error("Failed to note a checked payment:", errorForLog(error));
    res.status(500).json({ error: "Failed to note the check" });
  }
});

// The host's refund history (PLAN P3-7): payments with a refund that finished
// in the last `days` days (1–365, default 90). For each, what the guest got
// back and what the host lost: PayPal's fee less what PayPal gave back with
// the refunds. A fee PayPal did not report is null (unknown), never 0. The
// newest REFUND_HISTORY_LIMIT payments only; `truncated` says there were more
// (the totals then cover those shown).
const REFUND_HISTORY_LIMIT = 200;
router.get("/api/payments/refunds", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { days: daysText = "90" } = req.query;
  if (typeof daysText !== "string" || !/^\d{1,3}$/.test(daysText) || Number(daysText) < 1 || Number(daysText) > 365) {
    return res.status(400).json({ error: "days must be a whole number from 1 to 365" });
  }
  const days = Number(daysText);
  try {
    const found = await getRefundHistory(days, REFUND_HISTORY_LIMIT + 1);
    const truncated = found.length > REFUND_HISTORY_LIMIT;
    const rows = found.slice(0, REFUND_HISTORY_LIMIT);
    const orNull = (minor, currency) => (minor === null ? null : amountOf(minor, currency));
    // Sums per currency, in minor units: what guests got back, and what the
    // host lost (null while any payment's is unknown).
    const sums = new Map();
    const entries = rows.map((row) => {
      const refunds = row.refunds.map((refund) => ({
        id: Number(refund.id),
        kind: refund.kind,
        amountMinor: Number(refund.amount_minor),
        feeReturnedMinor: refund.fee_returned_minor === null ? null : Number(refund.fee_returned_minor),
        refundedAt: refund.refunded_at,
      }));
      const costs = refundCosts({ feeMinor: row.provider_fee_minor === null ? null : Number(row.provider_fee_minor), refunds });
      const sum = sums.get(row.currency) ?? { refundedMinor: 0, feeKeptMinor: 0 };
      sum.refundedMinor += costs.refundedMinor;
      sum.feeKeptMinor = sum.feeKeptMinor === null || costs.feeKeptMinor === null ? null : sum.feeKeptMinor + costs.feeKeptMinor;
      sums.set(row.currency, sum);
      return { row, refunds, costs };
    });
    res.json({
      days,
      truncated,
      totals: [...sums].map(([currency, sum]) => ({
        currency,
        refunded: amountOf(sum.refundedMinor, currency),
        feeKept: orNull(sum.feeKeptMinor, currency),
      })),
      payments: entries.map(({ row, refunds, costs }) => {
        const { currency } = row;
        return {
          paymentId: row.payment_id,
          bookingId: row.booking_id,
          bookingNumber: row.booking_number,
          currency,
          charged: amountOf(Number(row.amount_minor), currency),
          fee: orNull(costs.feeMinor, currency),
          refunded: amountOf(costs.refundedMinor, currency),
          feeReturned: orNull(costs.feeReturnedMinor, currency),
          feeKept: orNull(costs.feeKeptMinor, currency),
          refunds: refunds.map((refund) => ({
            id: refund.id,
            kind: refund.kind,
            amount: amountOf(refund.amountMinor, currency),
            feeReturned: orNull(refund.feeReturnedMinor, currency),
            refundedAt: refund.refundedAt,
          })),
        };
      }),
    });
  } catch (error) {
    console.error("Failed to list refund history:", errorForLog(error));
    res.status(500).json({ error: "Failed to list refund history" });
  }
});

const REFUND_RETRY_REFUSED = {
  already_refunded: "This refund has already gone through.",
  external: "This refund was made in PayPal, not by this site.",
  processing: "PayPal is still processing this refund. It finishes on its own.",
  external_pending:
    "PayPal is still processing a refund of this payment made in PayPal. Try again once it has finished, so the right amount is sent.",
  refunded_elsewhere: "This refund has since been made in PayPal, so nothing is left to send.",
};

// The host sends a refund again (PLAN P3-2): one that failed, with a new
// request id, for what is still owed; or one that got no answer, with the
// same (retryRefund). `expectedAmount`: the amount the host was shown; if it
// is no longer that, nothing is sent (409 AMOUNT_CHANGED with the new one).
router.post("/api/refunds/:id/retry", authenticate, requireRole("host", "admin"), finishBeforeExit(async (req, res) => {
  const refundId = /^\d{1,15}$/.test(req.params.id) ? Number(req.params.id) : 0;
  if (!refundId) return res.status(400).json({ error: "Invalid refund id" });
  const input = validInput(res, refundRetrySchema, req.body ?? {});
  if (!input) return;
  try {
    const current = input.expectedAmount === undefined ? null : await getRefundById(refundId);
    const expectedAmountMinor = current ? toMinorUnits(input.expectedAmount, current.currency) : undefined;
    const result = await retryRefund(providers.paymentAdapter, refundId, { expectedAmountMinor });
    if (result.outcome === "not_found") return res.status(404).json({ error: "Refund not found" });
    if (result.outcome === "no_adapter") {
      const { provider } = result.refund;
      const error = providers.paymentAdapter
        ? `Refunds of ${provider} payments cannot be sent from this site. Refund it in ${provider}.`
        : "Online payments are off, so the refund cannot be sent now. It is sent when the server starts with PayPal.";
      return res.status(409).json({ error, code: "NO_ADAPTER" });
    }
    if (result.outcome === "amount_changed") {
      return res.status(409).json({
        error: "What is left to refund has changed. Please check it and try again.",
        code: "AMOUNT_CHANGED",
        amount: amountOf(result.amountMinor, result.refund.currency),
      });
    }
    if (result.outcome !== "sent") {
      return res.status(409).json({ error: REFUND_RETRY_REFUSED[result.outcome], code: result.outcome.toUpperCase() });
    }
    res.json({ refund: refundView(result.refund) });
    deliverEmailsSoon();
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to retry a refund:", errorForLog(error));
    res.status(500).json({ error: "Failed to retry the refund" });
  }
}));

export default router;
