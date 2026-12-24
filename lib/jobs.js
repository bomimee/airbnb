// The server's periodic jobs (PLAN P3-4). Each is safe to run twice at once,
// on two servers or when a run overlaps the next: it changes only what is
// still left to change, under the same locks and conditions a request uses,
// and PayPal gets the same request id for the same refund. On one server a
// schedule runs one of each job at a time. The functions are exported so
// tests call them directly.
import {
  completeEndedStays,
  deleteEndedHoldGuestDetails,
  deleteOldRateLimitEvents,
  deleteSpentAccountLinks,
  expireLapsedHolds,
  getExchangeRates,
  lastExchangeRateFetch,
  pendingCapturesOlderThan,
  pendingRefundIdsOlderThan,
  noteUnansweredCaptureChecked,
  noteUnansweredCaptureReported,
  saveExchangeRates,
  unansweredCapturesNeverAnswered,
  unansweredCapturesOlderThan,
  unsentRefundIdsOlderThan,
} from "../db.js";
import { RATE_MAX_JUMP, RATE_REFRESH_HOURS, plausibleRates } from "./currency.js";
import { todayInVillaTz } from "./dates.js";
import { deliverDueEmails, runPaymentAttentionEmails, runPreArrivalEmails } from "./emailOutbox.js";
import { runPhotoDeletions } from "./photoStorage/deletions.js";
import { captureOrderUnshared, recheckRefund, recheckUnansweredCapture, sendRefunds } from "./payments/checkout.js";
import { UNANSWERED_CAPTURE_RECHECK_HOURS } from "./payments/timing.js";

// PayPal usually answers or sends its webhook within this; after it the
// server asks PayPal itself.
export const PAYPAL_RECHECK_AFTER_MINUTES = 10;
// A capture call PayPal did not answer (#140) is asked about for this long
// after it (lib/payments/timing.js).
export { UNANSWERED_CAPTURE_RECHECK_HOURS };
// A queued refund PayPal never answered is sent again (with the same request
// id) once this has passed, so a request still on its way is not raced.
export const REFUND_RESEND_AFTER_MINUTES = 5;

// Payment holds whose time is up become cancelled (#43): the nights are free
// anyway (P1-4), and lists stop showing them as in progress. Then the guest
// details of holds that ended unpaid, however they ended, are deleted (#94).
export const runHoldExpiry = async () => ({
  cancelled: await expireLapsedHolds(),
  guestDetailsDeleted: await deleteEndedHoldGuestDetails(),
});

// Confirmed stays whose checkout day has come in Bali become completed (#28,
// #33): the guest may then review it.
export const runStayCompletion = async ({ today = todayInVillaTz() } = {}) => ({ completed: await completeEndedStays(today) });

// Queued refunds PayPal never answered (the call got no reply, or the server
// stopped before it), sent again with their request id: PayPal refunds each once.
// `signal` (the schedule's, aborted when the server stops, #127): no refund is
// sent after it; the rest are sent by the next run.
export const runRefundResend = async ({ adapter, signal }) => {
  if (!adapter) return { skipped: "payments off" };
  const ids = await unsentRefundIdsOlderThan(REFUND_RESEND_AFTER_MINUTES);
  const sent = await sendRefunds(adapter, ids, { signal });
  return sent < new Set(ids).size ? { sent, stopped: true } : { sent };
};

// Captures and refunds PayPal called PENDING, asked about again when no
// webhook settled them: a capture confirms the booking (or is refunded) as its
// webhook would; a refund is recorded succeeded or failed. So are capture
// calls PayPal did not answer (#144): PayPal is asked whether it took the
// money, never sent the capture again. Once `signal` is aborted (the server
// stops, #127) PayPal is asked about nothing more; the next run goes on.
export const runPayPalRecheck = async ({ adapter, signal }) => {
  if (!adapter) return { skipped: "payments off" };
  let captures = 0;
  let refunds = 0;
  const stopped = () => signal?.aborted === true;
  const halt = () => ({ captures, refunds, stopped: true });
  if (stopped()) return halt();
  for (const payment of await pendingCapturesOlderThan(PAYPAL_RECHECK_AFTER_MINUTES)) {
    if (stopped()) return halt();
    try {
      await captureOrderUnshared(adapter, payment.booking_id, payment.order_id);
      captures += 1;
    } catch (error) {
      console.error(`[jobs] payment ${payment.id}: could not ask PayPal about its capture: ${error.message}`);
    }
  }
  if (stopped()) return halt();
  for (const payment of await unansweredCapturesOlderThan(PAYPAL_RECHECK_AFTER_MINUTES, UNANSWERED_CAPTURE_RECHECK_HOURS)) {
    if (stopped()) return halt();
    try {
      const { outcome } = await recheckUnansweredCapture(adapter, payment.booking_id, payment.order_id);
      // PayPal answered, with no capture: kept, so a payment PayPal never
      // answered about is told apart once the day is over (#148).
      if (outcome === "not_captured") await noteUnansweredCaptureChecked(payment.id, payment.unanswered_at);
      captures += 1;
    } catch (error) {
      console.error(`[jobs] payment ${payment.id}: could not ask PayPal about its unanswered capture: ${error.message}`);
    }
  }
  // A day of asking without one answer (PayPal could not be asked, and no
  // webhook came): the money may have been taken, and the server no longer
  // asks. Said once here for each such call (#168), and listed for the host
  // (getPaymentAttention, #148).
  if (stopped()) return halt();
  for (const payment of await unansweredCapturesNeverAnswered(UNANSWERED_CAPTURE_RECHECK_HOURS)) {
    if (stopped()) return halt();
    try {
      console.error(
        `[jobs] payment ${payment.id} (booking ${payment.booking_number}): PayPal never answered about capture call of order ` +
          `${payment.order_id} in ${UNANSWERED_CAPTURE_RECHECK_HOURS} hours. The host should check the order in PayPal.`,
      );
      await noteUnansweredCaptureReported(payment.id, payment.unanswered_at);
    } catch (error) {
      console.error(`[jobs] payment ${payment.id}: could not note its unanswered capture as reported: ${error.message}`);
    }
  }
  if (stopped()) return halt();
  for (const id of await pendingRefundIdsOlderThan(PAYPAL_RECHECK_AFTER_MINUTES)) {
    if (stopped()) return halt();
    try {
      await recheckRefund(adapter, id);
      refunds += 1;
    } catch (error) {
      console.error(`[jobs] refund ${id}: could not ask PayPal about it: ${error.message}`);
    }
  }
  return { captures, refunds };
};

// Sign-in codes and address or password links are kept this long after they
// stop working, then deleted (#96, #105).
export const SPENT_LINK_KEEP_DAYS = 7;

// Deletes sign-in codes and emailed links that stopped working a week ago:
// nothing reads them again, and the tables would grow with every sign-in.
export const runSpentLinkCleanup = async () => deleteSpentAccountLinks({ keepDays: SPENT_LINK_KEEP_DAYS });

// Security records (rate_limit_events: IP addresses and accounts of sign-in
// attempts and the like) a day old, every hour: the privacy policy says they
// are kept for "normally about a day", requests or not (#132).
export const runRateLimitCleanup = async () => ({ deleted: await deleteOldRateLimitEvents() });

// Booking emails waiting in the outbox (PLAN P4-3): ones a booking event did
// not send at once (the provider failed, or the event came from a job) and
// their next tries.
export const runEmailDelivery = async ({ mailer, frontendOrigin, signal }) => deliverDueEmails({ mailer, frontendOrigin, signal });

// Exchange rates for approximate prices (PLAN P7-3), asked for again
// RATE_REFRESH_HOURS after the last answer kept (less a few minutes, so the
// hourly run that lands on that hour asks): the job runs every hour, so a
// server just started or a failed ask gets rates within the hour, and the
// provider is asked a few times a day. A failure keeps the rates there are
// (guests stop seeing one once it is a week old), and so does a rate far off
// the one kept (lib/currency.js plausibleRates).
const REFRESH_SLACK_MINUTES = 10;
export const runExchangeRateUpdate = async ({ exchangeRates } = {}) => {
  if (!exchangeRates) return { skipped: "exchange rates off" };
  const last = await lastExchangeRateFetch();
  if (last && Date.now() - last.getTime() < (RATE_REFRESH_HOURS * 60 - REFRESH_SLACK_MINUTES) * 60_000) {
    return { skipped: "fetched recently" };
  }
  const today = todayInVillaTz();
  const answer = plausibleRates(await exchangeRates.latest({ today }), await getExchangeRates(), today);
  if (answer.doubtful.length > 0) {
    console.error(
      `[jobs] exchange-rates: left out ${answer.doubtful.join(", ")}, more than ${RATE_MAX_JUMP} times off the rate kept; ` +
        "the rate kept shows until it is a week old",
    );
  }
  const saved = Object.keys(answer.rates).length > 0 ? await saveExchangeRates(answer) : 0;
  return { saved, doubtful: answer.doubtful.length };
};

// Every 15 minutes, as the channel calendar sync (P1-7), and every hour: a
// job every minute would keep the database awake (Neon suspends one left idle
// 5 minutes). Nothing waits on them to be correct: a lapsed hold frees its
// nights and is listed as expired at once, and a refund or capture is also
// settled by its webhook, the next capture call or the host's retry.
export const JOB_SCHEDULE = [
  { name: "hold-expiry", everyMinutes: 15, run: runHoldExpiry },
  { name: "stay-completion", everyMinutes: 60, run: runStayCompletion },
  { name: "refund-resend", everyMinutes: 15, run: runRefundResend },
  { name: "paypal-recheck", everyMinutes: 15, run: runPayPalRecheck },
  { name: "email-delivery", everyMinutes: 15, run: runEmailDelivery },
  { name: "pre-arrival-emails", everyMinutes: 60, run: runPreArrivalEmails },
  { name: "payment-attention-emails", everyMinutes: 15, run: runPaymentAttentionEmails },
  { name: "spent-link-cleanup", everyMinutes: 24 * 60, run: runSpentLinkCleanup },
  { name: "rate-limit-cleanup", everyMinutes: 60, run: runRateLimitCleanup },
  { name: "photo-deletions", everyMinutes: 60, run: runPhotoDeletions },
  { name: "exchange-rates", everyMinutes: 60, run: runExchangeRateUpdate },
];

// Starts the jobs; returns a function that stops them. `getAdapter`,
// `getMailer`, `getPhotoStorage` and `getExchangeRates` give the payment
// adapter, the mailer, the photo storage and the exchange rate source at each
// run (null while that is off); `frontendOrigin` is where emails link to.
// Each run also gets `signal`, aborted when the schedule is stopped: a job
// that works through a list stops between items, so a long list does not run
// past the server's shutdown deadline (#127). An item already started (a
// PayPal call) is finished.
export const startJobSchedule = ({
  getAdapter = () => null,
  getMailer = () => null,
  getPhotoStorage = () => null,
  getExchangeRates = () => null,
  frontendOrigin,
  schedule = JOB_SCHEDULE,
  firstRunDelayMs = 10_000,
} = {}) => {
  const stops = [];
  const stopping = new AbortController();
  for (const { name, everyMinutes, run } of schedule) {
    // The run in progress, if any: one at a time per job.
    let running = null;
    const tick = () => {
      if (running) return;
      // Started in a later microtask, so `running` is set before it can end.
      running = Promise.resolve()
        .then(() =>
          run({
            adapter: getAdapter(),
            mailer: getMailer(),
            photoStorage: getPhotoStorage(),
            exchangeRates: getExchangeRates(),
            frontendOrigin,
            signal: stopping.signal,
          }),
        )
        .then((result) => {
          const counts = Object.values(result).filter((value) => typeof value === "number");
          if (counts.some((count) => count > 0)) console.log(`[jobs] ${name}: ${JSON.stringify(result)}`);
        })
        .catch((error) => console.error(`[jobs] ${name} failed: ${error.message}`))
        .finally(() => {
          running = null;
        });
    };
    const first = setTimeout(tick, firstRunDelayMs);
    const timer = setInterval(tick, everyMinutes * 60_000);
    first.unref();
    timer.unref();
    stops.push(() => {
      clearTimeout(first);
      clearInterval(timer);
      return running ?? Promise.resolve();
    });
  }
  // Stops the timers at once and tells the runs in progress to stop; the
  // promise settles when they have finished (server shutdown waits for it,
  // PLAN #122).
  return () => {
    stopping.abort();
    return Promise.all(stops.map((stop) => stop())).then(() => {});
  };
};
