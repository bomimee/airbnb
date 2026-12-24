// Sends the booking emails queued in email_outbox (PLAN P4-3, #88). Booking
// events queue them in their own transaction (db.js queue*Emails); this sends
// them afterwards, so a slow or failing mail provider never holds up or undoes
// a payment, cancel or refund. Each email is drawn up when it is sent, from
// the booking as it is then (its price and policy never change, invariant 5),
// the event's details kept in the row and, for a cancellation, where its
// refund stands. What it was first drawn up as is kept in the row and sent
// as is on later tries.
//
// A send that fails is tried again later (EMAIL_RETRY_MINUTES), then left
// failed for the host, who may retry it from the dashboard. Resend gets the
// row's id as an idempotency key with the same email each time, so an email
// the provider took whose answer was lost is not sent twice when it is tried
// again. Safe to run twice at once: each run takes different rows
// (claimDueEmails).
//
// A message email (PLAN P4-4) is due a few minutes after its message and
// tells of the sender's unread messages up to it that no earlier email told
// of: it is skipped when they were all read by then, or when an email about a
// later message to the same address tells of them too (messagesToTell).
//
// A payment that needs the host (PLAN #91) is queued by its own job
// (runPaymentAttentionEmails) and may name no booking: its email is drawn up
// from the row's details alone. It is skipped when the host no longer needs
// to act (paymentAttentionNow): another host account retried the refund, or
// checked the capture.
import {
  claimDueEmails,
  currentGuestEmail,
  releaseClaimedEmails,
  getBookingById,
  getEmailTexts,
  getRefundById,
  getUnreadMessages,
  getVillaConfig,
  lastMessageEmailSent,
  laterMessageEmailCovers,
  markEmailAttemptFailed,
  markEmailSent,
  markEmailSkipped,
  paymentAttentionNow,
  queuePaymentAttentionEmails,
  queuePreArrivalEmails,
  saveRenderedEmail,
  sentCancellationRefundState,
  skipEmailOfClosedAccount,
} from "../db.js";
import { isClosedAccountEmail } from "./accountClose.js";
import { addDays, todayInVillaTz } from "./dates.js";
import { GUEST_EMAIL_KINDS, MESSAGE_EMAIL_KINDS, refundStateOf, renderBookingEmail } from "./mailer/bookingEmails.js";
import { MESSAGE_EMAIL_MAX_WAIT_MINUTES } from "./messages.js";
import { hideEmailAddresses } from "./redact.js";

// The wait before each next try after a failed one (the first try failed:
// 5 minutes, ...). After the last, the email is failed: six tries over about
// 16 hours. The delivery job runs every 15 minutes, so a short wait lasts
// until its next run unless a booking event sends sooner.
export const EMAIL_RETRY_MINUTES = [5, 15, 60, 180, 720];
// A taken email is someone's to send for this long.
export const EMAIL_LEASE_MINUTES = 10;
export const EMAILS_PER_RUN = 25;
// The check-in reminder goes out the day before check-in (the owner's call,
// 2026-12-21).
export const PRE_ARRIVAL_DAYS = 1;
// A payment that needs the host is emailed when it happened in the last this
// many days (#91); older ones are on the dashboard.
export const PAYMENT_ATTENTION_EMAIL_DAYS = 7;

// What a log line says an email is about: its kind, and its booking if any.
const aboutOf = (row) => (row.booking_id == null ? row.kind : `${row.kind}, booking ${row.booking_id}`);

const villaNameOf = (config, villaId) => (typeof config?.name === "string" && config.name.trim() ? config.name.trim() : villaId);

const bookingForEmail = (booking) => ({
  bookingNumber: booking.booking_number,
  bookingStatus: booking.booking_status,
  checkInDate: booking.check_in_date,
  checkOutDate: booking.check_out_date,
  nights: booking.nights,
  guests: booking.guests,
  totalAmount: Number(booking.total_amount),
  priceBreakdown: booking.price_breakdown ?? null,
  cancellationPolicy: booking.cancellation_policy ?? null,
  firstNightAmount: booking.first_night_amount ?? null,
});

const linksFor = (frontendOrigin, booking) => ({
  booking: `${frontendOrigin}/bookings/${encodeURIComponent(booking.booking_number)}`,
  host: `${frontendOrigin}/host`,
});

// Why an email no longer applies, or null:
//   - a check-in reminder is only for a stay still confirmed and not begun;
//   - a confirmation or new-booking notice still waiting when the booking was
//     cancelled would arrive after (or instead of) the cancellation email
//     (the receipt still goes: the payment happened);
//   - a cancellation refund whose cancellation email already said it was
//     sent needs no second email;
//   - a message email: see messagesToTell.
const noLongerApplies = async (row, booking, today) => {
  if (row.kind === "pre_arrival") {
    if (booking.booking_status !== "confirmed") return `the booking is ${booking.booking_status}`;
    if (booking.check_in_date < today) return "the stay has begun";
  }
  if ((row.kind === "booking_confirmed" || row.kind === "host_new_booking") && booking.booking_status === "cancelled") {
    return "the booking was cancelled before this was sent";
  }
  if (row.kind === "refund_sent" && row.details?.kind === "cancellation" && (await sentCancellationRefundState(row.booking_id)) === "sent") {
    return "the cancellation email said the refund was sent";
  }
  return null;
};

// A cancellation's refund as it stands now (refundStateOf), or null.
const refundNow = async (details) => {
  if (!details.refundId) return null;
  const refund = await getRefundById(details.refundId);
  return refund ? { status: refund.status, providerRefundId: Boolean(refund.provider_refund_id) } : null;
};

const CANCEL_KINDS = ["booking_cancelled", "host_booking_cancelled"];
// Whose messages a message email tells of.
const MESSAGE_SENDER = { message_to_guest: "host", message_to_host: "guest" };

// What a message email tells: { messages } (the sender's unread messages up
// to its own that no email sent to this address told of yet), or { skip }:
//   - an email about this message or a later one went out (it told of them);
//   - each of them was read (the reader marks only the ones shown, so an
//     earlier one may still be unread when this one was read: it is told);
//   - an email about a later message to the same address is about to go out
//     (laterMessageEmailCovers) and will tell of them too. Not once the first
//     of them has waited MESSAGE_EMAIL_MAX_WAIT_MINUTES: messages every few
//     minutes would otherwise put the email off until they stop.
// Counted from the last email that went out, not the first unread message: a
// guest who reads the emails and not the site leaves every message unread.
const messagesToTell = async (row) => {
  const messageId = row.details?.messageId;
  const since = await lastMessageEmailSent(row);
  if (since >= messageId) return { skip: "a later email covers it" };
  const unread = await getUnreadMessages(row.booking_id, MESSAGE_SENDER[row.kind], since, messageId);
  if (unread.length === 0) return { skip: "the message was read" };
  const waited = (Date.now() - new Date(unread[0].created_at).getTime()) / 60_000;
  if (waited < MESSAGE_EMAIL_MAX_WAIT_MINUTES && (await laterMessageEmailCovers(row))) {
    return { skip: "a later email covers it" };
  }
  return { messages: unread.map((message) => ({ body: message.body, createdAt: message.created_at })) };
};

// The email of an outbox row: { mail, refundState } to send, or
// { skip: reason }. Drawn up the first time and kept (saveRenderedEmail);
// later tries send the kept one. A cancellation email whose refund has moved
// on since (PayPal finished or refused it) is drawn up again: it would
// otherwise say "being processed" after the refund email said "sent".
export const emailOfRow = async (row, { texts, frontendOrigin, today }) => {
  const details = row.details ?? {};
  if (row.kind === "host_payment_attention") {
    const now = await paymentAttentionNow(details);
    if (!now) return { skip: "the host no longer needs to act" };
    // A refund email tells what is owed: one drawn up for another amount (a
    // host refunded part of it in PayPal since a send that failed) is drawn
    // up again, under a key of its own (idempotencyKeyOf).
    const owed = now.amountMinor === undefined ? null : `owed-${now.amountMinor}`;
    if (details.rendered && (details.refundState ?? null) === owed) return { mail: details.rendered, refundState: owed };
    const { subject, text, html } = renderBookingEmail({
      kind: row.kind,
      booking: null,
      villa: null,
      details: { ...details, ...now },
      links: { host: `${frontendOrigin}/host` },
    });
    const mail = { subject, text, html };
    await saveRenderedEmail(row.id, { rendered: mail, ...(owed ? { refundState: owed } : {}) });
    return { mail, refundState: owed };
  }
  const booking = await getBookingById(row.booking_id);
  const told = MESSAGE_EMAIL_KINDS.includes(row.kind) ? await messagesToTell(row) : null;
  if (told?.skip) return { skip: told.skip };
  const skip = await noLongerApplies(row, booking, today);
  if (skip) return { skip };
  const refund = CANCEL_KINDS.includes(row.kind) ? await refundNow(details) : null;
  if (details.rendered) {
    const kept = details.refundState ?? null;
    if (!CANCEL_KINDS.includes(row.kind) || refundStateOf(details, refund) === kept) return { mail: details.rendered, refundState: kept };
  }
  const messages = told?.messages ?? [];
  const config = await getVillaConfig(booking.villa_id);
  const { refundState, ...mail } = renderBookingEmail({
    kind: row.kind,
    booking: bookingForEmail(booking),
    villa: { name: villaNameOf(config, booking.villa_id) },
    details,
    refund,
    intro: GUEST_EMAIL_KINDS.includes(row.kind) ? (texts[row.kind] ?? null) : null,
    sentOn: todayInVillaTz(new Date(row.created_at)),
    today,
    links: linksFor(frontendOrigin, booking),
    messages,
  });
  await saveRenderedEmail(row.id, { rendered: mail, ...(refundState ? { refundState } : {}) });
  return { mail, refundState };
};

// One key per email as drawn up: a new one for each retry the host asks for,
// and for a cancellation email, for each refund state it tells (each is a
// different email).
export const idempotencyKeyOf = (row, refundState = null) => {
  const retries = Number(row.details?.hostRetries ?? 0);
  return `sentilow-email-${row.id}${retries > 0 ? `-r${retries}` : ""}${refundState ? `-${refundState}` : ""}`;
};

// The emails that go to the booking's guest, at the account's address when
// queued.
const TO_GUEST = [...GUEST_EMAIL_KINDS, "message_to_guest"];

// Why a guest email must not go to the address it was queued for, or null
// (#158): the account was closed since, and the close did not see this email
// (queued at that moment, or taken for sending before it). Asked before the
// email is drawn up, so one skipped or failing for another reason does not
// keep the old address either, and again just before it is sent. Account
// closing is the only way a guest's address changes (an address change, #106,
// would have to send to the new one instead).
const guestAddressGone = async (row) => {
  if (!TO_GUEST.includes(row.kind)) return null;
  const now = await currentGuestEmail(row.booking_id);
  if (typeof now === "string" && now.toLowerCase() === row.recipient.toLowerCase()) return null;
  if (isClosedAccountEmail(now)) {
    await skipEmailOfClosedAccount(row.id, now);
    return "account closed";
  }
  await markEmailSkipped(row.id, "the guest's address is not the one it was queued for");
  return "address changed";
};

// Sends the emails that are due. `mailer`: lib/mailer (null: email is off, and
// nothing is queued then either). Returns counts. Once `signal` is aborted
// (the server stops, #127) no more are sent: the ones taken but not tried are
// handed back, due at once and with the try not counted, for the next run.
export const deliverDueEmails = async ({ mailer, frontendOrigin, limit = EMAILS_PER_RUN, today = todayInVillaTz(), signal }) => {
  if (!mailer) return { skipped: "mail off" };
  if (signal?.aborted) return { sent: 0, retrying: 0, failed: 0, notNeeded: 0, stopped: true };
  const rows = await claimDueEmails(limit, EMAIL_LEASE_MINUTES);
  const counts = { sent: 0, retrying: 0, failed: 0, notNeeded: 0 };
  if (rows.length === 0) return counts;
  const texts = await getEmailTexts();
  for (const [index, row] of rows.entries()) {
    if (signal?.aborted) {
      await releaseClaimedEmails(rows.slice(index));
      return { ...counts, stopped: true };
    }
    let sent = false;
    try {
      // A closed account (PLAN #131): its address reaches no one.
      if (isClosedAccountEmail(row.recipient)) {
        await markEmailSkipped(row.id, "account closed");
        counts.notNeeded += 1;
        continue;
      }
      if (await guestAddressGone(row)) {
        counts.notNeeded += 1;
        continue;
      }
      const { mail, refundState, skip } = await emailOfRow(row, { texts, frontendOrigin, today });
      if (skip) {
        await markEmailSkipped(row.id, skip);
        counts.notNeeded += 1;
        continue;
      }
      // Again: the account may have closed while it was drawn up.
      if (await guestAddressGone(row)) {
        counts.notNeeded += 1;
        continue;
      }
      await mailer.send({ to: row.recipient, ...mail, idempotencyKey: idempotencyKeyOf(row, refundState) });
      sent = true;
      await markEmailSent(row.id);
      counts.sent += 1;
    } catch (error) {
      if (sent) {
        // The provider took it but recording that failed (the database
        // connection was lost, #121): tried once more at once, on another
        // connection. Never a failed try: if that fails too, nothing is
        // written. The email stays taken until its lease ends, and a later
        // run looks at it again: it is sent as first drawn up, under the same
        // key, which the provider does not send twice within a day (a
        // cancellation email is drawn up afresh if its refund moved on
        // meanwhile, #174), and recorded then.
        try {
          await markEmailSent(row.id);
          counts.sent += 1;
        } catch (again) {
          counts.retrying += 1;
          console.error(
            `[mail] email ${row.id} (${aboutOf(row)}) was sent, try ${row.attempts}, but could not be recorded as sent; ` +
              `it is looked at again once its lease ends (${EMAIL_LEASE_MINUTES} minutes): ${hideEmailAddresses(again.message)}`,
          );
        }
        continue;
      }
      const retryInMinutes = EMAIL_RETRY_MINUTES[row.attempts - 1] ?? null;
      // Kept for the host and logged: without an address a provider's answer
      // may name (#169), which would outlive the account it was for.
      const reason = hideEmailAddresses(error.message);
      await markEmailAttemptFailed(row.id, { error: reason, retryInMinutes });
      counts[retryInMinutes === null ? "failed" : "retrying"] += 1;
      console.error(`[mail] email ${row.id} (${aboutOf(row)}) was not sent, try ${row.attempts}: ${reason}`);
    }
  }
  return counts;
};

// Queues the check-in reminders due (once per booking): stays starting
// tomorrow (to PRE_ARRIVAL_DAYS days ahead). Not a stay starting today: by the
// time the reminder went out the guest may have arrived.
export const runPreArrivalEmails = async ({ today = todayInVillaTz() } = {}) => ({
  queued: await queuePreArrivalEmails(addDays(today, 1), addDays(today, PRE_ARRIVAL_DAYS)),
});

// Queues an email to each host account for each payment that needs them and
// has not been told (PLAN #91, db.js queuePaymentAttentionEmails); the
// delivery job sends them.
export const runPaymentAttentionEmails = async () => ({ queued: await queuePaymentAttentionEmails(PAYMENT_ATTENTION_EMAIL_DAYS) });
