// PayPal checkout (PLAN P3-3), between server.js and the payment adapter:
//
//   1. createOrderForBooking: an order for the booking's stored total (the
//      server's quote, invariant 4), only while the hold has
//      MIN_MINUTES_LEFT_TO_PAY left and no earlier payment is still being
//      processed. No money moves.
//   2. The guest approves it in the PayPal window.
//   3. captureOrderForBooking: under the booking's locks, captures only a live
//      hold of an unpaid booking, then confirms it with the result.
//   4. handleWebhookEvent: PAYMENT.CAPTURE.* events settle a capture the same
//      way (lib/payments/settle.js), so whichever arrives first confirms and
//      the other changes nothing. Money that confirms nothing is refunded in
//      full (refunds table), after the transaction commits.
//
// Whenever the server is not sure whether PayPal took the money, it asks
// PayPal (getOrderCapture) before telling the guest they were not charged.
import {
  confirmBookingPaid,
  createPaymentAttempt,
  findPayPalPayment,
  findRefundByProviderId,
  getBookingById,
  getBookingForPayment,
  getRefundsForPayment,
  hasCaptureInProgress,
  hasUnrecordedRefundForCapture,
  insertWebhookEvent,
  lockPaymentById,
  lockPaymentForOrder,
  lockRefundForIssue,
  markPaymentFailed,
  noteCaptureRefused,
  queueUnconfirmedPaymentRefund,
  recordCapture,
  recordRefundResult,
  setPaymentOrder,
  setWebhookEventOutcome,
  unsentRefundIds,
  withBookingLocked,
  withTransaction,
} from "../../db.js";
import { MIN_MINUTES_LEFT_TO_PAY } from "../holds.js";
import { formatMinorUnits, toMinorUnits } from "./money.js";
import { decideCapture } from "./settle.js";

// PayPal charges the USD price as is (D2).
const CHARGE_CURRENCY = "USD";

// Writes a settle.js decision in the caller's transaction. Returns the id of
// a refund to issue after commit, if any.
const applyDecision = async (client, { booking, payment, capture, decision }) => {
  switch (decision.action) {
    case "confirm":
      await recordCapture(client, payment.id, capture, "succeeded");
      await confirmBookingPaid(client, booking.id);
      return null;
    case "refund":
      // Money was taken: the payment succeeded, and all of it goes back.
      await recordCapture(client, payment.id, capture, "succeeded");
      console.warn(`[payments] booking ${booking.id}: payment ${payment.id} cannot confirm it (${decision.outcome}); refunding in full`);
      return queueUnconfirmedPaymentRefund(client, {
        bookingId: booking.id,
        paymentId: payment.id,
        provider: payment.provider,
        amountMinor: capture.amountMinor,
        currency: capture.currency,
      });
    case "record_pending":
      await recordCapture(client, payment.id, capture, null);
      return null;
    case "record_failed":
      await markPaymentFailed(payment.id, `capture ${capture.status}`, client);
      return null;
    case "needs_attention":
      await recordCapture(client, payment.id, capture, null);
      console.error(`[payments] booking ${booking.id}: capture ${capture.id} (${decision.outcome}, status ${capture.status}); check it in PayPal`);
      return null;
    default:
      return null;
  }
};

// The guest-facing outcome of a settled capture.
const CAPTURE_OUTCOMES = {
  confirmed: "confirmed",
  already_recorded: "confirmed",
  capture_pending: "capture_pending",
  capture_declined: "declined",
};

const settleAndAnswer = async (client, { booking, payment, capture, holdVerified }) => {
  const decision = decideCapture({ booking, payment, capture, holdVerified });
  const refundId = await applyDecision(client, { booking, payment, capture, decision });
  const outcome = CAPTURE_OUTCOMES[decision.outcome] ?? (decision.action === "refund" ? "refunding" : "review");
  return { outcome, decision, refundIds: refundId ? [refundId] : [] };
};

// Sends a queued refund to the provider and records the answer. Safe to call
// again: a refund that is no longer pending, or that PayPal already took (it
// has PayPal's id), is left alone, and the request id is the refund row's id,
// so the provider refunds it once. A refund that got no answer stays pending
// with the error noted; the next capture call, webhook of that payment, or
// server start sends it again (P3-2 adds the host's retry).
export const issueRefund = async (adapter, refundId) => {
  return withTransaction(async (client) => {
    const refund = await lockRefundForIssue(client, refundId);
    if (!refund || refund.status !== "pending" || refund.provider_refund_id) return refund;
    try {
      const result = await adapter.refundCapture({
        captureId: refund.provider_capture_id,
        amountMinor: Number(refund.amount_minor),
        currency: refund.currency,
        requestId: `refund-${refund.id}`,
      });
      const status = result.status === "COMPLETED" ? "succeeded" : ["FAILED", "CANCELLED"].includes(result.status) ? "failed" : "pending";
      if (status !== "succeeded") console.warn(`[payments] refund ${refund.id}: PayPal says ${result.status}`);
      return recordRefundResult(client, refund.id, { status, providerRefundId: result.id });
    } catch (error) {
      const definite = error.kind === "rejected" || error.kind === "declined";
      console.error(`[payments] refund ${refund.id} failed: ${error.message}`);
      return recordRefundResult(client, refund.id, { status: definite ? "failed" : "pending", error: error.message.slice(0, 500) });
    }
  });
};

// Issues refunds after the transaction that queued them committed. Never
// throws: what happened is already recorded, and an unsent refund is sent again
// later (see issueRefund).
const issueRefunds = async (adapter, refundIds = []) => {
  for (const id of new Set(refundIds)) {
    try {
      await issueRefund(adapter, id);
    } catch (error) {
      console.error(`[payments] refund ${id} could not be sent: ${error.message}`);
    }
  }
};

// Every queued refund PayPal never received. Run when the server starts.
export const retryUnsentRefunds = async (adapter) => issueRefunds(adapter, await unsentRefundIds());

// Creates a PayPal order for the booking's stored total. The caller checked
// that the booking is the guest's. Outcomes: created (with orderId),
// not_payable (not a pending hold), hold_ending (too little time left),
// payment_in_progress (PayPal is still processing an earlier payment).
export const createOrderForBooking = async (adapter, bookingId) => {
  const booking = await getBookingForPayment(bookingId);
  if (!booking || booking.booking_status !== "pending") return { outcome: "not_payable", booking };
  if (await hasCaptureInProgress(booking.id)) return { outcome: "payment_in_progress", booking };
  if (!(booking.hold_seconds_left >= MIN_MINUTES_LEFT_TO_PAY * 60)) return { outcome: "hold_ending", booking };

  const amountMinor = toMinorUnits(booking.total_amount, CHARGE_CURRENCY);
  if (!amountMinor) throw new Error(`Booking ${booking.id} has no payable total`);
  const payment = await createPaymentAttempt({
    bookingId: booking.id,
    provider: adapter.provider,
    amountMinor,
    amountDecimal: formatMinorUnits(amountMinor, CHARGE_CURRENCY),
    currency: CHARGE_CURRENCY,
  });
  // Unique per payment row, so PayPal refuses a second bill for the same order.
  const invoiceId = `${booking.booking_number}-${payment.id}`;
  try {
    const order = await adapter.createOrder({
      requestId: `order-${payment.id}`,
      bookingId: booking.id,
      invoiceId,
      amountMinor,
      currency: CHARGE_CURRENCY,
      description: `Sentilow villa ${booking.villa_id}, ${booking.check_in_date} to ${booking.check_out_date}`,
    });
    await setPaymentOrder(payment.id, order.orderId, invoiceId);
    return { outcome: "created", orderId: order.orderId, booking };
  } catch (error) {
    await markPaymentFailed(payment.id, "order not created");
    throw error;
  }
};

// For a payment whose capture is recorded: what to tell the guest now. A
// capture PayPal was still processing is asked about again, which settles it
// even without webhooks.
const answerForRecordedCapture = async (client, adapter, { booking, payment, orderId }) => {
  if (payment.status === "pending") {
    const capture = await adapter.getOrderCapture(orderId);
    if (capture && capture.id === payment.provider_capture_id && capture.status !== "PENDING") {
      return settleAndAnswer(client, { booking, payment, capture, holdVerified: false });
    }
    return { outcome: "capture_pending" };
  }
  if ((await getRefundsForPayment(payment.id, client)).length > 0) {
    return { outcome: "refunding", refundIds: await unsentRefundIds(payment.id, client) };
  }
  if (payment.status === "succeeded" && booking.booking_status === "confirmed") return { outcome: "confirmed" };
  return { outcome: "review" };
};

// Captures an approved order of the booking and settles it. Outcomes:
//   confirmed            booking confirmed (now, or by an earlier call/webhook)
//   capture_pending      PayPal is still processing; asked again on the next call
//   refunding            money taken that confirms nothing; refunded in full
//   review               taken, but nothing the server can act on: the host checks
//   payment_not_found    no such order for this booking
//   payment_in_progress  PayPal is still processing another payment of it
//   already_paid         another payment confirmed it; this order was not captured
//   hold_expired         not captured: the hold ended or the booking was cancelled
//   dates_taken          not captured: another channel's booking now covers a night (P1-7)
//   restart              the buyer must choose another way to pay (not captured)
//   declined             PayPal declined it (not captured)
//   not_approved         the buyer has not approved the order yet
// Throws a PaymentProviderError of kind "unknown" when PayPal did not answer:
// the capture may have happened. Calling again asks PayPal with the same
// request id, and the webhook settles it in any case.
export const captureOrderForBooking = async (adapter, bookingId, orderId) => {
  // The access token is fetched before the locks, so they wait only for the capture.
  await adapter.warmUp();
  const result = await withBookingLocked(bookingId, async (client, booking) => {
    const payment = await lockPaymentForOrder(client, bookingId, orderId);
    if (!payment) return { outcome: "payment_not_found" };
    if (payment.provider_capture_id) return answerForRecordedCapture(client, adapter, { booking, payment, orderId });
    if (await hasCaptureInProgress(bookingId, payment.id, client)) return { outcome: "payment_in_progress" };

    if (booking.booking_status !== "pending" || !booking.hold_live || booking.nights_blocked) {
      // Not captured by our records, but an earlier capture call may have
      // taken the money without an answer: ask PayPal before saying nobody
      // was charged.
      const capture = await adapter.getOrderCapture(orderId);
      if (capture) return settleAndAnswer(client, { booking, payment, capture, holdVerified: false });
      if (booking.booking_status === "confirmed") return { outcome: "already_paid" };
      return { outcome: booking.hold_live ? "dates_taken" : "hold_expired" };
    }

    const attempt = Number(payment.metadata?.capture_attempt ?? 0);
    const requestId = attempt > 0 ? `capture-${payment.id}-${attempt}` : `capture-${payment.id}`;
    let capture;
    try {
      capture = await adapter.captureOrder({ orderId, requestId });
    } catch (error) {
      if (error.issue === "ORDER_ALREADY_CAPTURED") {
        capture = await adapter.getOrderCapture(orderId);
      } else if (error.kind === "restart" || error.kind === "declined" || error.issue === "ORDER_NOT_APPROVED") {
        // A definite no: nothing was captured, and the next try needs a new request id.
        await noteCaptureRefused(client, payment.id);
        if (error.kind === "declined") {
          await markPaymentFailed(payment.id, error.issue ?? "declined", client);
          return { outcome: "declined" };
        }
        return { outcome: error.kind === "restart" ? "restart" : "not_approved" };
      } else {
        throw error;
      }
    }
    if (!capture) throw new Error(`PayPal reported no capture for order ${orderId}`);
    return settleAndAnswer(client, { booking, payment, capture, holdVerified: true });
  });
  await issueRefunds(adapter, result.refundIds);
  return { outcome: result.outcome, booking: await getBookingById(bookingId) };
};

const paymentForCapture = (capture) =>
  findPayPalPayment({ orderId: capture.orderId, captureId: capture.id, invoiceId: capture.invoiceId });

// Handles a webhook event whose signature was verified. Returns the outcome
// stored with it. Throws when it could not be handled: the caller answers 5xx
// and PayPal sends it again.
export const handleWebhookEvent = async (adapter, event) => {
  const info = adapter.describeEvent(event);
  if (!info.eventId) return "ignored_no_id";
  const stored = { provider: adapter.provider, eventId: info.eventId, eventType: info.type, payload: event };

  if (info.kind === "capture" && info.capture) {
    const found = await paymentForCapture(info.capture);
    if (found) {
      const result = await withBookingLocked(found.booking_id, async (client, booking) => {
        const eventRow = await insertWebhookEvent(client, { ...stored, outcome: "processing", bookingId: booking.id, paymentId: found.id });
        // A redelivery changes nothing, but sends a refund that never reached PayPal.
        if (!eventRow) return { outcome: "duplicate", refundIds: await unsentRefundIds(found.id, client) };
        const payment = await lockPaymentById(client, found.id);
        if (info.capture.customId && info.capture.customId !== String(booking.id)) {
          // custom_id is the booking id we sent; never confirm a different one.
          console.error(`[payments] event ${info.eventId}: capture says booking ${info.capture.customId}, payment ${payment.id} is for ${booking.id}`);
          await setWebhookEventOutcome(client, eventRow, "booking_mismatch");
          return { outcome: "booking_mismatch" };
        }
        const { decision, refundIds } = await settleAndAnswer(client, { booking, payment, capture: info.capture, holdVerified: false });
        await setWebhookEventOutcome(client, eventRow, decision.outcome);
        return { outcome: decision.outcome, refundIds: [...refundIds, ...(await unsentRefundIds(payment.id, client))] };
      });
      await issueRefunds(adapter, result.refundIds);
      return result.outcome;
    }
    console.error(`[payments] event ${info.eventId}: capture ${info.capture.id} matches no payment of ours; check it in PayPal`);
  }

  return withTransaction(async (client) => {
    if (info.kind === "refund" && info.refund) {
      const refund = await findRefundByProviderId(client, adapter.provider, info.refund.id);
      if (!refund && info.refund.captureId && (await hasUnrecordedRefundForCapture(client, adapter.provider, info.refund.captureId))) {
        // Our refund call for this capture has not recorded PayPal's answer
        // yet: let PayPal send the event again instead of filing it as not ours.
        throw new Error(`refund ${info.refund.id} arrived before the server recorded it`);
      }
      const outcome = refund ? `refund_${(info.refund.status ?? "unknown").toLowerCase()}` : "refund_not_ours";
      const eventRow = await insertWebhookEvent(client, {
        ...stored,
        outcome,
        bookingId: refund?.booking_id ?? null,
        paymentId: refund?.payment_id ?? null,
      });
      if (!eventRow) return "duplicate";
      if (refund && refund.status === "pending") {
        if (info.refund.status === "COMPLETED") await recordRefundResult(client, refund.id, { status: "succeeded" });
        if (["FAILED", "CANCELLED"].includes(info.refund.status)) await recordRefundResult(client, refund.id, { status: "failed", error: `PayPal: ${info.refund.status}` });
      }
      if (!refund) console.warn(`[payments] event ${info.eventId}: refund ${info.refund.id} was not made by the server (made in PayPal?); the host should check it`);
      return outcome;
    }
    let payment = null;
    if (info.kind === "alert" && info.capture) payment = await paymentForCapture(info.capture);
    const outcome = info.kind === "alert" ? "needs_host_attention" : info.kind === "capture" ? "payment_not_found" : "ignored";
    const eventRow = await insertWebhookEvent(client, { ...stored, outcome, bookingId: payment?.booking_id ?? null, paymentId: payment?.id ?? null });
    if (!eventRow) return "duplicate";
    if (info.kind === "alert") console.warn(`[payments] event ${info.eventId} ${info.type}: the host must look at it in PayPal${payment ? ` (booking ${payment.booking_id})` : ""}`);
    return outcome;
  });
};
