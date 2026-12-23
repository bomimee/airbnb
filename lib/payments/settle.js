// What to do when PayPal reports a capture for one of our payments (PLAN P3-3).
// Pure: the caller holds the booking's locks, reads the booking and payment
// rows, and applies the answer in the same transaction. The server's own
// capture call and the PAYMENT.CAPTURE.* webhooks both come here, in either
// order and any number of times, and a booking is confirmed at most once.
//
//   booking  { booking_status, hold_live }   hold_live: hold_expires_at is
//            still ahead (read under the locks)
//   payment  { status, provider_capture_id, amount_minor, currency, metadata }:
//            the row made when the order was created, with the amount the
//            server quoted (metadata.declined_capture_ids: the declined
//            captures recorded on it, #161)
//   capture  { id, status, amountMinor, currency }: what PayPal says it took
//   holdVerified  the capture path checked the hold under these same locks
//            before capturing, so the hold counts as live even if it ran out
//            while PayPal answered (nobody else could take the nights meanwhile)
//
// Returns { action, outcome }:
//   none            this capture was recorded already (duplicate webhook, or
//                   webhook after the capture call)
//   confirm         record the capture and confirm the booking
//   refund          record the capture and refund all of it: money was taken
//                   but the booking cannot be confirmed by this payment
//   record_pending  PayPal has not finished the capture; wait for its webhook
//   record_failed   the capture was declined; no money moved
//   needs_attention a status or an amount we cannot act on; the host checks PayPal
// Whether `capture` is a declined capture recorded on the payment already
// (#161): it says nothing of a capture call made since.
export const isRecordedDecline = (payment, capture) =>
  Boolean(capture) &&
  ["DECLINED", "FAILED"].includes(capture.status) &&
  (payment.metadata?.declined_capture_ids ?? []).includes(capture.id);

export const decideCapture = ({ booking, payment, capture, holdVerified = false }) => {
  if (payment.provider_capture_id === capture.id && ["succeeded", "refunded"].includes(payment.status)) {
    return { action: "none", outcome: "already_recorded" };
  }
  // A declined capture recorded already (its webhook sent again): it says
  // nothing of a capture call made since, and changes nothing (#161 review).
  // The capture path and the recheck job count it as no capture.
  if (isRecordedDecline(payment, capture)) return { action: "none", outcome: "capture_declined" };
  switch (capture.status) {
    case "COMPLETED":
      break;
    case "PENDING":
      return { action: "record_pending", outcome: "capture_pending" };
    case "DECLINED":
    case "FAILED":
      return { action: "record_failed", outcome: "capture_declined" };
    default:
      return { action: "needs_attention", outcome: "capture_status_unexpected" };
  }

  // An amount we cannot read cannot be refunded by amount either: the host
  // checks it in PayPal.
  if (!Number.isSafeInteger(capture.amountMinor) || capture.amountMinor <= 0 || !capture.currency) {
    return { action: "needs_attention", outcome: "capture_amount_unreadable" };
  }
  // The order was created for exactly this amount; anything else is refunded,
  // whatever happened.
  if (capture.amountMinor !== Number(payment.amount_minor) || capture.currency !== payment.currency) {
    return { action: "refund", outcome: "amount_mismatch" };
  }
  if (booking.booking_status === "pending" && (holdVerified || booking.hold_live)) {
    return { action: "confirm", outcome: "confirmed" };
  }
  if (booking.booking_status === "confirmed") {
    // Another payment confirmed it first: this one is a second charge.
    return { action: "refund", outcome: "booking_already_paid" };
  }
  // Cancelled, completed, or a hold that ran out before the money arrived.
  return { action: "refund", outcome: "booking_not_live" };
};
