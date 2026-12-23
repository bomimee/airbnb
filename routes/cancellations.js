// Cancelling a booking (PLAN P3-1, P3-2): the preview and the cancel, which
// decide the same way (services/cancellation.js).
import express from "express";
import {
  cancelBookingForHost,
  cancelPendingBooking,
  getBookingById,
  getRefundById,
  lockBookingRow,
  queueCancellationEmails,
  queueCancellationRefund,
  withTransaction,
} from "../db.js";
import { actorOf } from "../lib/bookingStatus.js";
import { isAnswerError } from "../lib/httpErrors.js";
import { REFUNDABLE_PROVIDERS, sendRefunds } from "../lib/payments/checkout.js";
import { toMinorUnits } from "../lib/payments/money.js";
import { errorForLog } from "../lib/redact.js";
import { cancelRequestSchema } from "../lib/validation.js";
import { deliverEmailsSoon } from "../services/afterAnswering.js";
import { authenticate, isHost } from "../services/auth.js";
import {
  amountOf,
  cancellationPreviewOf,
  moneyText,
  planCancellation,
  refundMessageOf,
  refundView,
} from "../services/cancellation.js";
import { providers } from "../services/providers.js";
import { finishBeforeExit } from "../services/inFlight.js";
import { validInput, villaIdParam } from "../services/requests.js";

const router = express.Router();
router.param("villaId", villaIdParam);

// Answers 400/404/403 itself and returns null then.
const cancellableBookingFor = async (req, res) => {
  const bookingId = parseInt(req.params.id, 10);
  if (!bookingId) {
    res.status(400).json({ error: "Invalid booking id" });
    return null;
  }
  const booking = await getBookingById(bookingId);
  if (!booking) {
    res.status(404).json({ error: "Booking not found" });
    return null;
  }
  // Both come from BIGINT columns, which db.js parses as Numbers.
  if (booking.guest_id !== req.user.id && !["host", "admin"].includes(req.user.role)) {
    res.status(403).json({ error: "Not authorized to cancel this booking" });
    return null;
  }
  return booking;
};

// What cancelling would do, before doing it (PLAN P3-1): whether it may be
// cancelled and, if so, the refund the booking's policy gives. Same decision
// as the cancel below.
router.get("/api/bookings/:id/cancellation-preview", authenticate, async (req, res) => {
  try {
    const booking = await cancellableBookingFor(req, res);
    if (!booking) return;
    res.json(cancellationPreviewOf(await planCancellation(booking, req.user)));
  } catch (error) {
    console.error("Failed to preview a cancellation:", errorForLog(error));
    res.status(500).json({ error: "Failed to preview the cancellation" });
  }
});

// Cancels the booking as planCancellation says, and refunds what it gives
// back (PLAN P3-2):
//   1. the plan is made as the preview makes it, and the cancel goes ahead
//      only for the refund the client showed (`expectedRefundAmount`, else a
//      409 REFUND_CHANGED with the new preview);
//   2. in one transaction under the booking's row lock it is planned again,
//      and if anything changed meanwhile (another cancel, a payment, a refund
//      made in PayPal) nothing is done: 409, or 400 when it is cancelled;
//      otherwise the booking is cancelled and the refund queued, pending;
//   3. after commit the refund is sent (issueRefund), and recorded succeeded
//      only when PayPal says it is done.
// Two cancels of one booking therefore make one refund, sent once (#27). A
// refund that failed or got no answer stays for the host's retry; one through
// a provider the server has no adapter for is recorded failed for the host
// and never sent elsewhere. The host's `refund` choice: see cancelRequestSchema.
router.post("/api/bookings/:id/cancel", authenticate, finishBeforeExit(async (req, res) => {
  const input = validInput(res, cancelRequestSchema, req.body ?? {});
  if (!input) return;
  try {
    const booking = await cancellableBookingFor(req, res);
    if (!booking) return;
    if (input.refund !== undefined && !isHost(req.user)) {
      return res.status(400).json({ error: "Only the host chooses the refund" });
    }
    const options = { refundChoice: input.refund };
    const shown = await planCancellation(booking, req.user, options);
    if (shown.refused) {
      const { status, error, code } = shown.refused;
      return res.status(status).json({ error, ...(code ? { code } : {}) });
    }
    if (input.expectedRefundAmount !== undefined && toMinorUnits(input.expectedRefundAmount, shown.currency) !== shown.refundMinor) {
      return res.status(409).json({
        error: "The refund for this cancellation has changed. Please check it and try again.",
        code: "REFUND_CHANGED",
        preview: cancellationPreviewOf(shown),
      });
    }

    const done = await withTransaction(async (client) => {
      const locked = await lockBookingRow(client, booking.id);
      const plan = await planCancellation(locked, req.user, { ...options, db: client });
      if (plan.refused) return { refused: plan.refused };
      if (plan.action !== shown.action || plan.refundMinor !== shown.refundMinor || plan.currency !== shown.currency) return { changed: true };
      const actor = actorOf(req.user);
      const cancelled =
        plan.action === "release" ? await cancelPendingBooking(booking.id, client, actor) : await cancelBookingForHost(booking.id, client, actor);
      if (!cancelled) return { changed: true };
      let refundId = null;
      // What the guest's email says of the money (PLAN P4-3).
      let refundHow = plan.refundMinor > 0 ? "host" : "none";
      if (plan.action === "refund" && plan.refundMinor > 0) {
        const { payment } = plan;
        const refundable = REFUNDABLE_PROVIDERS.includes(payment.provider);
        refundId = await queueCancellationRefund(client, {
          bookingId: booking.id,
          paymentId: payment.id,
          provider: payment.provider,
          amountMinor: plan.refundMinor,
          currency: plan.currency,
          ...(refundable ? {} : { status: "failed", error: `The server cannot refund ${payment.provider} payments: refund it in ${payment.provider}` }),
        });
        if (refundable) refundHow = "online";
      }
      // A released payment hold was never confirmed: no email.
      if (plan.action !== "release") {
        await queueCancellationEmails(client, {
          bookingId: booking.id,
          by: isHost(req.user) ? "host" : "guest",
          refundMinor: plan.refundMinor,
          currency: plan.currency,
          refundHow,
          refundId,
        });
      }
      return { plan, refundId };
    });
    if (done.refused) {
      const { status, error, code } = done.refused;
      return res.status(status).json({ error, ...(code ? { code } : {}) });
    }
    if (done.changed) {
      return res.status(409).json({ error: "This booking has just changed. Please reload it and try again." });
    }

    const { plan, refundId } = done;
    if (refundId && providers.paymentAdapter) await sendRefunds(providers.paymentAdapter, [refundId]);
    const refund = refundId ? await getRefundById(refundId) : null;
    if (refund && refund.status !== "succeeded") {
      console.warn(`[payments] booking ${booking.id} was cancelled; refund ${refund.id} is ${refund.status}: the host should check it`);
    }
    if (plan.action === "paid_legacy" && plan.refundMinor > 0) {
      console.warn(`[payments] booking ${booking.id} was cancelled with no payment row; the host refunds ${moneyText(plan.refundMinor, plan.currency)}`);
    }
    res.json({
      booking: await getBookingById(booking.id),
      refundAmount: amountOf(plan.refundMinor, plan.currency),
      refundRate: plan.refundRate,
      currency: plan.currency,
      reason: plan.reason,
      refundIssued: refund?.status === "succeeded",
      refund: refund ? refundView(refund) : null,
      refundMessage: refundMessageOf(plan, refund),
    });
    deliverEmailsSoon();
  } catch (error) {
    // 503 when the booking stayed locked too long (a slow capture): nothing changed.
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to cancel booking:", errorForLog(error));
    res.status(500).json({ error: "Failed to cancel booking" });
  }
}));

export default router;
