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
  captureUnansweredWithin,
  confirmBookingPaid,
  createPaymentAttempt,
  externalRefundsSince,
  findPaymentByCapture,
  findPaymentForOrder,
  findPayPalPayment,
  findRefundByProviderId,
  getBookingById,
  getBookingForPayment,
  getRefundById,
  getRefundsForPayment,
  cancelledByPerson,
  hasCaptureInProgress,
  hasUnrecordedRefundForCapture,
  insertExternalRefund,
  noteRefundFeeReturned,
  insertWebhookEvent,
  lockBookingRow,
  lockPaymentById,
  lockPaymentForOrder,
  lockRefundForIssue,
  markPaymentFailed,
  noteCaptureDeclined,
  noteCaptureFee,
  noteCaptureRefused,
  noteCaptureUnanswered,
  queueBookingConfirmedEmails,
  queueUnconfirmedPaymentRefund,
  recordCapture,
  recordRefundResult,
  reopenFailedPayment,
  unansweredCaptureOf,
  unconfirmedRefundOf,
  reopenFailedRefund,
  setPaymentOrder,
  setWebhookEventOutcome,
  unsentRefundIds,
  withBookingLocked,
  withTransaction,
} from "../../db.js";
import { MIN_MINUTES_LEFT_TO_PAY } from "../holds.js";
import { formatMinorUnits, toMinorUnits } from "./money.js";
import { PaymentProviderError } from "./paypal.js";
import { decideCapture, isRecordedDecline } from "./settle.js";
import { CAPTURE_ANSWER_WAIT_MINUTES } from "./timing.js";

// PayPal charges the USD price as is (D2).
const CHARGE_CURRENCY = "USD";

// How long after a capture call that got no answer PayPal may still finish
// it (#140): lib/payments/timing.js.
export { CAPTURE_ANSWER_WAIT_MINUTES };

// Writes a settle.js decision in the caller's transaction. Returns the id of
// a refund to issue after commit, if any.
const applyDecision = async (client, { booking, payment, capture, decision }) => {
  switch (decision.action) {
    case "confirm":
      await recordCapture(client, payment.id, capture, "succeeded");
      await confirmBookingPaid(client, booking.id);
      // Sent after commit by lib/emailOutbox.js (PLAN P4-3).
      await queueBookingConfirmedEmails(client, { bookingId: booking.id, payment, capture });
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
      // A definite no, as a declined capture call is (#161): it answers an
      // earlier call that got none, and the next try of the order goes under
      // a new request id, so PayPal does not hand back this answer again.
      // The capture is kept, so seeing it again changes nothing (settle.js).
      if (capture.id) await noteCaptureDeclined(client, payment.id, capture.id);
      else await noteCaptureRefused(client, payment.id);
      await markPaymentFailed(payment.id, `capture ${capture.status}`, client);
      return null;
    case "needs_attention":
      await recordCapture(client, payment.id, capture, null);
      console.error(`[payments] booking ${booking.id}: capture ${capture.id} (${decision.outcome}, status ${capture.status}); check it in PayPal`);
      return null;
    case "none":
      // Recorded from an earlier answer; this one may say PayPal's fee it did not (P3-7).
      await noteCaptureFee(client, payment.id, capture);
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

// The providers the server has an adapter for. A payment taken through any
// other (Stripe, before P0-5) is never refunded from here: its refund is
// recorded failed for the host (PLAN P3-2).
export const REFUNDABLE_PROVIDERS = ["paypal"];

// PayPal's request id for a refund: the refund row's id, and the attempt
// after a definite refusal (the host's retry), so PayPal does not answer the
// retry with the refusal it stored.
const refundRequestId = (refund) => (refund.attempt > 0 ? `refund-${refund.id}-r${refund.attempt}` : `refund-${refund.id}`);

// Whether a PayPal call's error is a definite no, so PayPal did nothing: a
// refusal (4xx), unless it may only say the same request is still being
// worked on (P3-2 review). Only a definite no makes a refund failed, which the
// host's retry sends with a new request id; anything else stays pending and is
// sent again with the same id, which PayPal refunds at most once. The order
// and capture routes tell the guest they were not charged only on this
// (P5-2 review); anything else may have taken the money.
const STILL_WORKING = /IN_PROGRESS|DUPLICATE|IDEMPOTEN|CONFLICT/i;
export const refusedOutright = (error) =>
  (error.kind === "rejected" || error.kind === "declined") && error.status !== 409 && !STILL_WORKING.test(error.issue ?? "");

// Sends a queued refund to the provider and records the answer. Safe to call
// again: a refund that is no longer pending, or that PayPal already took (it
// has PayPal's id), is left alone, and the request id stays the same until
// PayPal refuses it, so the provider refunds it once. A refund that got no
// answer, or whose answer could not be recorded (the transaction rolls back),
// stays pending without PayPal's id; the next capture call, webhook of that
// payment, server start or host's retry sends it again with the same id.
// Throws when the database fails.
export const issueRefund = async (adapter, refundId) => {
  return withTransaction(async (client) => {
    const refund = await lockRefundForIssue(client, refundId);
    if (!refund || refund.status !== "pending" || refund.provider_refund_id) return refund;
    if (refund.provider !== adapter.provider) {
      console.error(`[payments] refund ${refund.id} is for ${refund.provider}; not sent through ${adapter.provider}`);
      return refund;
    }
    let result;
    try {
      result = await adapter.refundCapture({
        captureId: refund.provider_capture_id,
        amountMinor: Number(refund.amount_minor),
        currency: refund.currency,
        requestId: refundRequestId(refund),
      });
    } catch (error) {
      console.error(`[payments] refund ${refund.id} failed: ${error.message}`);
      return recordRefundResult(client, refund.id, { status: refusedOutright(error) ? "failed" : "pending", error: error.message.slice(0, 500) });
    }
    const status = result.status === "COMPLETED" ? "succeeded" : ["FAILED", "CANCELLED"].includes(result.status) ? "failed" : "pending";
    if (status !== "succeeded") console.warn(`[payments] refund ${refund.id}: PayPal says ${result.status}`);
    return recordRefundResult(client, refund.id, { status, providerRefundId: result.id, feeReturnedMinor: feeReturnedOf(result, refund) });
  });
};

// Issues refunds after the transaction that queued them committed. Never
// throws: what happened is already recorded, and an unsent refund is sent again
// later (see issueRefund).
// `signal` (the refund-resend job's, #127): no refund is sent once it is
// aborted; the next run sends the rest. Returns how many were sent (tried).
export const sendRefunds = async (adapter, refundIds = [], { signal } = {}) => {
  let tried = 0;
  for (const id of new Set(refundIds)) {
    if (signal?.aborted) break;
    tried += 1;
    try {
      await issueRefund(adapter, id);
    } catch (error) {
      console.error(`[payments] refund ${id} could not be sent: ${error.message}`);
    }
  }
  return tried;
};

// Every queued refund PayPal never received. Run when the server starts.
export const retryUnsentRefunds = async (adapter) => sendRefunds(adapter, await unsentRefundIds());

// A refund PayPal has (its id is recorded) and called PENDING, asked about
// again when no webhook said how it ended (PLAN P3-4): ours, or one made in
// PayPal's dashboard (#77). PayPal's answer is recorded as its webhook's
// would be: succeeded only when PayPal says COMPLETED (invariant 7). PayPal
// is asked outside any lock; the refund row is locked to record, after the
// webhook may have done it. Returns the refund row.
export const recheckRefund = async (adapter, refundId) => {
  const before = await getRefundById(refundId);
  if (!before || before.status !== "pending" || !before.provider_refund_id || before.provider !== adapter.provider) return before;
  const found = await adapter.getRefund(before.provider_refund_id);
  const status = EXTERNAL_REFUND_STATUS[found?.status];
  if (!status || status === "pending") return before;
  return withTransaction(async (client) => {
    const refund = await lockRefundForIssue(client, refundId);
    if (refund.status !== "pending" || refund.provider_refund_id !== before.provider_refund_id) return refund;
    if (status === "failed") console.warn(`[payments] refund ${refund.id} (${refund.kind}): PayPal says ${found.status}`);
    return recordRefundResult(
      client,
      refund.id,
      status === "succeeded" ? { status, feeReturnedMinor: feeReturnedOf(found, refund) } : { status, error: `PayPal: ${found.status}` },
    );
  });
};

// What a retry of `refund` sends, in minor units, and the refunds made at the
// provider taken off by then: a failed one, less what came back at the
// provider since it was queued that an earlier retry did not take off already
// (the host refunded it by hand); one still pending without PayPal's answer,
// as it was, since it goes with the same request id. `pending` when PayPal is
// still processing one made in its dashboard: it may yet fail, so the retry
// waits for it.
const retryAmountOf = async (client, refund) => {
  const amountMinor = Number(refund.amount_minor);
  const deductedMinor = Number(refund.deducted_external_minor);
  if (refund.status !== "failed") return { amountMinor, deductedMinor };
  const external = await externalRefundsSince(client, refund.id);
  if (external.pendingMinor > 0) return { pending: true };
  return { amountMinor: Math.max(0, amountMinor - (external.succeededMinor - deductedMinor)), deductedMinor: external.succeededMinor };
};

// The host's retry of a refund (PLAN P3-2). Outcomes:
//   sent              sent (again) and recorded: `refund` says how it went
//   not_found
//   already_refunded  it succeeded
//   external          made at the provider, not by the server
//   no_adapter        payments are off, or the server cannot refund through its provider
//   processing        PayPal has it and is still processing it; its webhook finishes it
//   external_pending  PayPal is still processing a refund of the payment made in its dashboard
//   refunded_elsewhere  a failed refund the host has since made at the provider
//   amount_changed    it would send `amountMinor`, not the `expectedAmountMinor` shown
// A failed refund is sent with a new request id, for what is still owed; one
// still pending without PayPal's answer, with the same id and amount, so
// PayPal refunds it once. Under the booking's row lock, as a refund made at
// the provider is recorded (handleWebhookEvent), so the two take turns.
export const retryRefund = async (adapter, refundId, { expectedAmountMinor } = {}) => {
  const prepared = await withTransaction(async (client) => {
    const refund = await lockRefundForIssue(client, refundId);
    if (!refund) return { outcome: "not_found" };
    if (refund.status === "succeeded") return { outcome: "already_refunded", refund };
    if (refund.kind === "external") return { outcome: "external", refund };
    if (!adapter || adapter.provider !== refund.provider) return { outcome: "no_adapter", refund };
    if (refund.status === "pending" && refund.provider_refund_id) return { outcome: "processing", refund };
    await lockBookingRow(client, refund.booking_id);
    const { pending, amountMinor, deductedMinor } = await retryAmountOf(client, refund);
    if (pending) return { outcome: "external_pending", refund };
    if (amountMinor === 0) return { outcome: "refunded_elsewhere", refund };
    if (expectedAmountMinor !== undefined && expectedAmountMinor !== amountMinor) return { outcome: "amount_changed", refund, amountMinor };
    if (refund.status === "failed") await reopenFailedRefund(client, refund.id, amountMinor, deductedMinor);
    return { outcome: "sent" };
  });
  if (prepared.outcome !== "sent") return prepared;
  await sendRefunds(adapter, [refundId]);
  return { outcome: "sent", refund: await getRefundById(refundId) };
};

// Creates a PayPal order for the booking's stored total. The caller checked
// that the booking is the guest's. Outcomes: created (with orderId),
// not_payable (not a pending hold), hold_ending (too little time left),
// payment_in_progress (PayPal is still processing an earlier payment),
// payment_unanswered (a capture call of another order PayPal has not answered
// may still take the money, #162: with that order as unansweredOrderId),
// dates_taken (another channel's booking now covers a night, as when the sync
// left the hold while a capture was in progress: its capture would be refused,
// so the guest is not sent to approve one, #147).
export const createOrderForBooking = async (adapter, bookingId) => {
  const booking = await getBookingForPayment(bookingId);
  if (!booking || booking.booking_status !== "pending") return { outcome: "not_payable", booking };
  if (await hasCaptureInProgress(booking.id)) return { outcome: "payment_in_progress", booking };
  // A capture call PayPal has not answered may still take the money: a second
  // order would let the guest pay twice, from a page (another tab) that knows
  // nothing of that call (#162). The page checks that order instead.
  const unanswered = await unansweredCaptureOf(booking.id, CAPTURE_ANSWER_WAIT_MINUTES);
  if (unanswered) return { outcome: "payment_unanswered", unansweredOrderId: unanswered.orderId, booking };
  if (booking.nights_blocked) return { outcome: "dates_taken", booking };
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

// The capture PayPal has for the order, or null. A lookup that fails is
// "unknown" whatever its status: it says nothing about whether money moved.
const orderCaptureOrUnknown = async (adapter, orderId) => {
  try {
    return await adapter.getOrderCapture(orderId);
  } catch (error) {
    if (!(error instanceof PaymentProviderError) || error.kind === "unknown") throw error;
    throw new PaymentProviderError(`PayPal could not be asked about order ${orderId}: ${error.message}`, {
      status: error.status,
      issue: error.issue,
      debugId: error.debugId,
      kind: "unknown",
    });
  }
};

// PayPal's answer about an order, asked before the locks when the capture
// call would only ask it (#145): about a capture PayPal is still processing,
// and about an order our records show no capture for once its hold has ended
// or another channel has taken one of its nights (an earlier capture call may
// have taken the money; #150). The payment page asks every few seconds, and a
// slow PayPal would keep the villa's other guests waiting; the locks then
// wait only for the answer to be recorded.
// { captureId, capture }: what PayPal said, about the payment as it was then
// (captureId: the capture recorded, or null); { captureId, error }: PayPal
// could not be asked, thrown only if the answer is still needed under the
// locks. Null when the call would capture, or the payment no longer waits on
// PayPal.
const askBeforeLocks = async (adapter, bookingId, orderId) => {
  const known = await findPaymentForOrder(bookingId, orderId);
  if (!known || known.status !== "pending") return null;
  if (!known.provider_capture_id) {
    // A live hold on free nights is captured, under the locks. One that has
    // ended stays ended, and one on nights taken since is never captured.
    const booking = await getBookingForPayment(bookingId);
    if (!booking || (booking.booking_status === "pending" && booking.hold_seconds_left > 0 && !booking.nights_blocked)) return null;
    // Under the locks, another payment's capture still with PayPal is
    // answered first, without this answer (#150 review).
    if (await hasCaptureInProgress(bookingId, known.id)) return null;
  }
  try {
    return { captureId: known.provider_capture_id, capture: await orderCaptureOrUnknown(adapter, orderId) };
  } catch (error) {
    return { captureId: known.provider_capture_id, error };
  }
};
const captureAsked = (asked) => {
  if (asked.error) throw asked.error;
  return asked.capture;
};

// For a payment whose capture is recorded: what to tell the guest now. A
// capture PayPal was still processing is asked about again, which settles it
// even without webhooks. `asked`: PayPal's answer from before the locks
// (askBeforeLocks), used when it is about the capture recorded.
const answerForRecordedCapture = async (client, adapter, { booking, payment, orderId, asked }) => {
  if (payment.status === "pending") {
    const capture =
      asked && asked.captureId === payment.provider_capture_id ? captureAsked(asked) : await orderCaptureOrUnknown(adapter, orderId);
    if (capture && capture.id === payment.provider_capture_id && capture.status !== "PENDING") {
      return settleAndAnswer(client, { booking, payment, capture, holdVerified: false });
    }
    return { outcome: "capture_pending" };
  }
  // Refunded for confirming nothing; a cancellation's refund is not this.
  if ((await getRefundsForPayment(payment.id, client)).some((refund) => refund.kind === "unconfirmed_payment")) {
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
//   payment_unanswered   not captured: a capture call of another order of it
//                        got no answer less than CAPTURE_ANSWER_WAIT_MINUTES
//                        ago and may still take the money (#162; also once
//                        the hold has ended or its nights were taken, #165);
//                        that order is unansweredOrderId, for the page to
//                        check instead
//   already_paid         another payment confirmed it; this order was not captured
//                        (or, after a capture call with no answer, is refunded
//                        in full if it lands)
//   capture_unconfirmed  the hold ended or the nights were taken after a capture
//                        call that got no answer less than
//                        CAPTURE_ANSWER_WAIT_MINUTES ago, and PayPal shows no
//                        capture yet: it may still land (#140). `confirmable`:
//                        the hold is live, so it would confirm the booking;
//                        otherwise it is refunded in full
//   hold_expired         not captured: the hold ended (lapsed, or let go)
//   booking_cancelled    not captured: the guest or the host cancelled the booking (#171)
//   dates_taken          not captured: another channel's booking now covers a night (P1-7)
//                        (these three, and declined: `otherRefund` { state,
//                        payments } when other payments of the booking are
//                        refunded in full for confirming nothing,
//                        unconfirmedRefundOf, #167, #171)
//   restart              the buyer must choose another way to pay (not captured)
//   declined             PayPal declined it (not captured)
//   refused              PayPal refused it otherwise, a 4xx (not captured, #100)
//   not_approved         the buyer has not approved the order yet
// Throws a PaymentProviderError of kind "unknown" when PayPal did not answer:
// the capture may have happened. Calling again asks PayPal with the same
// request id, and the webhook settles it in any case. Every lookup of the
// order goes through orderCaptureOrUnknown, so a failed lookup is never
// answered "you have not been charged" (#114).
// Calls for an order that come while one for it is on its way take its
// answer (#150): checks sent all at once ask PayPal once and take the locks,
// and a database connection, once, not once each. The answer is as old as
// that call, as if they had come a moment sooner. By adapter, booking and
// order, in this server process. The PayPal recheck job runs its own
// (captureOrderUnshared): a run that never ends would otherwise stop the
// job's other payments too (#150 review).
// Calls of one guest's orders take their turn (#151), the booking's guest
// being `guestId` (the guest's locks are the ones a call waits on, whichever
// of the guest's bookings it is for): a call waits for its turn holding no
// database connection, so checks of many orders at once neither use up the
// pool's connections nor keep the villa's other guests waiting on the locks;
// past CAPTURES_WAITING_PER_GUEST waiting, a call is answered busy at once
// (503, try again). An order that is none of the booking's is answered before
// any of that. Once `signal` is aborted (the server stops), a call whose turn
// comes is answered busy instead of starting a capture the shutdown may cut
// off midway (#151 review).
const capturesOnTheirWay = new WeakMap();
export const captureOrderForBooking = (adapter, bookingId, orderId, { guestId, signal } = {}) => {
  if (!capturesOnTheirWay.has(adapter)) capturesOnTheirWay.set(adapter, new Map());
  const calls = capturesOnTheirWay.get(adapter);
  const key = `${bookingId}:${orderId}`;
  if (!calls.has(key)) {
    const call = (async () => {
      if (!(await findPaymentForOrder(bookingId, orderId))) {
        return { outcome: "payment_not_found", booking: await getBookingById(bookingId) };
      }
      return inTurn(guestId ? `guest:${guestId}` : `booking:${bookingId}`, () => {
        if (signal?.aborted) throw serverStopping();
        return captureOrderUnshared(adapter, bookingId, orderId);
      });
    })();
    calls.set(key, call.finally(() => calls.delete(key)));
  }
  return calls.get(key);
};

export const CAPTURES_WAITING_PER_GUEST = 4;
const turns = new Map(); // "guest:<id>" → { tail, waiting }
const capturesBusy = () =>
  Object.assign(new Error("Other payment checks of yours are under way. Please try again in a moment."), { status: 503 });
const serverStopping = () =>
  Object.assign(new Error("The server is restarting. Please try again in a moment."), { status: 503 });
const inTurn = (turnKey, work) => {
  const turn = turns.get(turnKey) ?? { tail: Promise.resolve(), waiting: 0 };
  if (turn.waiting >= CAPTURES_WAITING_PER_GUEST) return Promise.reject(capturesBusy());
  turn.waiting += 1;
  const run = turn.tail.then(() => {
    turn.waiting -= 1;
    return work();
  });
  const tail = run.then(
    () => {},
    () => {},
  );
  turn.tail = tail;
  turns.set(turnKey, turn);
  tail.then(() => {
    if (turn.tail === tail) turns.delete(turnKey);
  });
  return run;
};

export const captureOrderUnshared = async (adapter, bookingId, orderId) => {
  // The access token is fetched before the locks, so they wait only for the capture.
  await adapter.warmUp();
  const asked = await askBeforeLocks(adapter, bookingId, orderId);
  let paymentId = null;
  const result = await withBookingLocked(bookingId, async (client, booking) => {
    const payment = await lockPaymentForOrder(client, bookingId, orderId);
    if (!payment) return { outcome: "payment_not_found" };
    paymentId = payment.id;
    if (payment.provider_capture_id) return answerForRecordedCapture(client, adapter, { booking, payment, orderId, asked });
    if (await hasCaptureInProgress(bookingId, payment.id, client)) return { outcome: "payment_in_progress" };

    if (booking.booking_status !== "pending" || !booking.hold_live || booking.nights_blocked) {
      // Not captured by our records, but an earlier capture call may have
      // taken the money without an answer: ask PayPal before saying nobody
      // was charged (before the locks when the hold had ended already).
      // A declined capture recorded already is no capture (#161 review).
      let capture = asked && !asked.captureId ? captureAsked(asked) : await orderCaptureOrUnknown(adapter, orderId);
      if (isRecordedDecline(payment, capture)) capture = null;
      if (capture) return settleAndAnswer(client, { booking, payment, capture, holdVerified: false });
      if (booking.booking_status === "confirmed") return { outcome: "already_paid" };
      // A capture call that got no answer a short while ago may still be
      // finishing at PayPal: the guest is told it is being checked, not that
      // nothing was taken (#140). If it lands, it confirms a live hold
      // (settle.js confirms one whose nights another channel took since:
      // `confirmable`), and is refunded in full otherwise.
      // (A definite no from PayPal clears the record: noteCaptureRefused.)
      if (await captureUnansweredWithin(client, payment.id, CAPTURE_ANSWER_WAIT_MINUTES)) {
        return { outcome: "capture_unconfirmed", confirmable: booking.hold_live };
      }
      // "You have not been charged" ends the page's checking, so it rests on
      // an answer PayPal gave under the locks, never one from before them: a
      // capture call of the order may have finished in between (#145 review).
      if (asked && !asked.captureId) {
        const now = await orderCaptureOrUnknown(adapter, orderId);
        if (now && !isRecordedDecline(payment, now)) return settleAndAnswer(client, { booking, payment, capture: now, holdVerified: false });
      }
      // Nothing was taken with this order, but another order's capture call
      // PayPal has not answered may still take the money: the page checks
      // that one, as when paying again, and does not end on "not charged"
      // (#165).
      const unanswered = await unansweredCaptureOf(bookingId, CAPTURE_ANSWER_WAIT_MINUTES, { exceptPaymentId: payment.id, db: client });
      if (unanswered) return { outcome: "payment_unanswered", unansweredOrderId: unanswered.orderId };
      // Nothing was taken with this order, but another order's money may be
      // on its way back: "not charged" says so too (#167).
      const otherRefund = await unconfirmedRefundOf(bookingId, payment.id, client);
      const outcome = booking.hold_live
        ? "dates_taken"
        : booking.booking_status === "cancelled" && (await cancelledByPerson(bookingId, client))
          ? "booking_cancelled"
          : "hold_expired";
      return { outcome, ...(otherRefund ? { otherRefund } : {}) };
    }

    // Another order's capture call PayPal has not answered may still take the
    // money: capturing this one too could charge the guest twice (#162). The
    // order this call is about is not counted: asking again about it is how
    // its answer is found.
    const unanswered = await unansweredCaptureOf(bookingId, CAPTURE_ANSWER_WAIT_MINUTES, { exceptPaymentId: payment.id, db: client });
    if (unanswered) return { outcome: "payment_unanswered", unansweredOrderId: unanswered.orderId };

    const attempt = Number(payment.metadata?.capture_attempt ?? 0);
    const requestId = attempt > 0 ? `capture-${payment.id}-${attempt}` : `capture-${payment.id}`;
    // Refused before: it waits on PayPal again for this call (#159).
    if (payment.status === "failed") await reopenFailedPayment(client, payment.id);
    let capture;
    try {
      capture = await adapter.captureOrder({ orderId, requestId });
    } catch (error) {
      if (error.issue === "ORDER_ALREADY_CAPTURED") {
        try {
          capture = await orderCaptureOrUnknown(adapter, orderId);
        } catch (lookupError) {
          // PayPal says it took the money but cannot say what it took: kept
          // as a call with no answer, so it is asked about again (#159).
          await noteCaptureUnanswered(client, payment.id);
          return { unanswered: lookupError };
        }
        // Its capture is one PayPal declined, recorded already: the order
        // cannot be captured again, a definite no (#161 review).
        if (isRecordedDecline(payment, capture)) {
          await noteCaptureRefused(client, payment.id);
          await markPaymentFailed(payment.id, "the order's capture was declined", client);
          return { outcome: "declined" };
        }
      } else if (error.kind === "restart" || error.kind === "declined" || error.issue === "ORDER_NOT_APPROVED") {
        // A definite no: nothing was captured, and the next try needs a new request id.
        await noteCaptureRefused(client, payment.id);
        if (error.kind === "declined") {
          await markPaymentFailed(payment.id, error.issue ?? "declined", client);
          return { outcome: "declined" };
        }
        return { outcome: error.kind === "restart" ? "restart" : "not_approved" };
      } else if (refusedOutright(error)) {
        // Any other definite no (#100). PayPal is asked first whether the
        // order was captured after all (an earlier try that got no answer):
        // only an order without a capture is recorded refused, as a decline
        // is, so asking again with it sends PayPal a new request id instead of
        // getting back the refusal PayPal stored. When PayPal cannot be asked,
        // nothing is recorded and the guest is told to check (P6-1 review).
        capture = await orderCaptureOrUnknown(adapter, orderId);
        if (isRecordedDecline(payment, capture)) capture = null;
        if (!capture) {
          console.error(`[payments] PayPal refused capture ${requestId}: ${error.issue ?? error.status}`, error.debugId ?? "");
          await noteCaptureRefused(client, payment.id);
          await markPaymentFailed(payment.id, error.issue ?? `refused ${error.status}`, client);
          return { outcome: "refused" };
        }
      } else {
        // No answer: PayPal may have captured it, or may still. Kept on the
        // payment (#140), so the error is thrown once this is committed.
        await noteCaptureUnanswered(client, payment.id);
        return { unanswered: error };
      }
    }
    if (!capture) {
      // PayPal said the order was captured, then showed no capture: as good
      // as no answer.
      await noteCaptureUnanswered(client, payment.id);
      return { unanswered: new PaymentProviderError(`PayPal reported no capture for order ${orderId}`) };
    }
    return settleAndAnswer(client, { booking, payment, capture, holdVerified: true });
  });
  if (result.unanswered) throw result.unanswered;
  await sendRefunds(adapter, result.refundIds);
  const booking = await getBookingById(bookingId);
  // A decline says "not charged" too: read after the locks (it only words
  // the answer) when another order's money is on its way back, for a booking
  // no payment confirmed (#171). A confirmed one keeps its payment: a note
  // of a refund would read as if that were refunded.
  const declinedUnpaid = result.outcome === "declined" && !["confirmed", "completed"].includes(booking?.booking_status);
  const otherRefund = result.otherRefund ?? (declinedUnpaid ? await unconfirmedRefundOf(bookingId, paymentId) : null);
  return {
    outcome: result.outcome,
    confirmable: result.confirmable,
    unansweredOrderId: result.unansweredOrderId,
    otherRefund: otherRefund ?? undefined,
    booking,
  };
};

// Asks PayPal about a payment whose capture call got no answer (#144), and
// never captures: a capture PayPal shows is settled as the capture call would
// have settled it (it confirms a live hold, and is refunded in full
// otherwise), as the webhook would; no capture, and nothing changes. PayPal
// is asked before the locks, which are taken only for a capture to settle:
// most of these orders were never captured, and a slow PayPal would keep
// other guests of the villa waiting (#144 review). Throws when PayPal cannot
// be asked.
export const recheckUnansweredCapture = async (adapter, bookingId, orderId) => {
  const capture = await orderCaptureOrUnknown(adapter, orderId);
  if (!capture) return { outcome: "not_captured" };
  const result = await withBookingLocked(bookingId, async (client, booking) => {
    const payment = await lockPaymentForOrder(client, bookingId, orderId);
    // Settled meanwhile (the guest's check, the webhook, a definite no).
    if (!payment || payment.provider_capture_id || payment.status !== "pending") return { outcome: "settled", refundIds: [] };
    // Only a declined capture recorded already: no capture of the call (#161 review).
    if (isRecordedDecline(payment, capture)) return { outcome: "not_captured", refundIds: [] };
    return settleAndAnswer(client, { booking, payment, capture, holdVerified: false });
  });
  await sendRefunds(adapter, result.refundIds);
  return { outcome: result.outcome };
};

// The part of PayPal's fee a refund gave back (P3-7), when PayPal said it in
// the refund's currency; else null (not known).
const feeReturnedOf = (answer, refund) =>
  answer?.currency === refund.currency && Number.isSafeInteger(answer?.feeReturnedMinor) ? answer.feeReturnedMinor : null;

// A refund PayPal reports, as a refunds row status.
const EXTERNAL_REFUND_STATUS = { COMPLETED: "succeeded", PENDING: "pending", FAILED: "failed", CANCELLED: "failed" };

const paymentForCapture = (capture) =>
  findPayPalPayment({ orderId: capture.orderId, captureId: capture.id, invoiceId: capture.invoiceId });

// What is kept of a webhook event (#172): what the site read from it
// (describeEvent), never the message itself, which may name the buyer (a
// dispute's has their name and what they wrote, perhaps an address). The
// message stays in PayPal.
const storedEventOf = (info) => ({
  id: info.eventId,
  event_type: info.type,
  kind: info.kind,
  ...(info.capture ? { capture: info.capture } : {}),
  ...(info.refund ? { refund: info.refund } : {}),
  ...(info.dispute ? { dispute: info.dispute } : {}),
});

// Handles a webhook event whose signature was verified. Returns the outcome
// stored with it. Throws when it could not be handled: the caller answers 5xx
// and PayPal sends it again.
export const handleWebhookEvent = async (adapter, event) => {
  const info = adapter.describeEvent(event);
  if (!info.eventId) return "ignored_no_id";
  const stored = { provider: adapter.provider, eventId: info.eventId, eventType: info.type, payload: storedEventOf(info) };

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
      await sendRefunds(adapter, result.refundIds);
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
      // Not made by the server: made in PayPal's dashboard. When it gives back
      // one of our payments, it is recorded against it (PLAN P3-2), under the
      // booking's row lock so a cancel deciding its refund meanwhile waits.
      const payment = !refund && info.refund.captureId ? await findPaymentByCapture(client, adapter.provider, info.refund.captureId) : null;
      if (payment) await lockBookingRow(client, payment.booking_id);
      const eventRow = await insertWebhookEvent(client, {
        ...stored,
        outcome,
        bookingId: refund?.booking_id ?? payment?.booking_id ?? null,
        paymentId: refund?.payment_id ?? payment?.id ?? null,
      });
      if (!eventRow) return "duplicate";
      if (refund && refund.status === "pending") {
        if (info.refund.status === "COMPLETED") {
          await recordRefundResult(client, refund.id, { status: "succeeded", feeReturnedMinor: feeReturnedOf(info.refund, refund) });
        }
        if (["FAILED", "CANCELLED"].includes(info.refund.status)) await recordRefundResult(client, refund.id, { status: "failed", error: `PayPal: ${info.refund.status}` });
      } else if (refund && refund.status === "succeeded" && info.refund.status === "COMPLETED") {
        // Recorded from PayPal's first answer; this one may say the fee it did not (P3-7).
        await noteRefundFeeReturned(client, refund.id, feeReturnedOf(info.refund, refund));
      }
      if (!refund) {
        const status = EXTERNAL_REFUND_STATUS[info.refund.status];
        const readable = payment && status && info.refund.amountMinor > 0 && info.refund.currency === payment.currency;
        if (readable) {
          await insertExternalRefund(client, {
            bookingId: payment.booking_id,
            paymentId: payment.id,
            provider: adapter.provider,
            providerRefundId: info.refund.id,
            amountMinor: info.refund.amountMinor,
            currency: info.refund.currency,
            status,
            feeReturnedMinor: info.refund.feeReturnedMinor ?? null,
          });
        }
        console.warn(
          `[payments] event ${info.eventId}: refund ${info.refund.id} was not made by the server (made in PayPal?)` +
            (payment ? ` for booking ${payment.booking_id}${readable ? ", recorded" : ", not recorded"}` : "") +
            "; the host should check it",
        );
      }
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
