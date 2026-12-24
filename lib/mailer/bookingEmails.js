// The booking emails (PLAN P4-3), in English: guests read them. Pure:
// lib/emailOutbox.js gives each the booking, villa and event it is about when
// it is sent, and the opening paragraph the host wrote (email_texts) or the
// default below. Every value shown in the HTML is escaped.
import { cancellationPolicyFor, readCancellationPolicy } from "../cancellation.js";
import { VILLA_TIME_ZONE, weekdayOf } from "../dates.js";
import { formatMinorUnits, toMinorUnits } from "../payments/money.js";
import { STAY_TIMES, VILLA_ADDRESS } from "../site.js";

// Emails to the booking's guest; the host may rewrite their opening paragraph.
export const GUEST_EMAIL_KINDS = ["booking_confirmed", "payment_receipt", "booking_cancelled", "refund_sent", "pre_arrival"];
// Emails to the host accounts (users.role = 'host'). host_payment_attention
// (PLAN #91) may be about no booking: it is drawn up from its details alone.
export const HOST_EMAIL_KINDS = ["host_new_booking", "host_booking_cancelled", "message_to_host", "host_payment_attention"];
// A new message in a booking's conversation (PLAN P4-4), to the other side.
export const MESSAGE_EMAIL_KINDS = ["message_to_guest", "message_to_host"];
export const EMAIL_KINDS = [...GUEST_EMAIL_KINDS, "message_to_guest", ...HOST_EMAIL_KINDS];
export const EMAIL_INTRO_MAX = 1000;

export const DEFAULT_INTROS = {
  booking_confirmed: "Thank you for booking with us. Your stay is confirmed, and we look forward to welcoming you.",
  payment_receipt: "Thank you for your payment. This is your receipt.",
  booking_cancelled: "Your booking has been cancelled.",
  refund_sent: "Your refund is on its way.",
  pre_arrival: "Your stay is coming up soon. Here is what you need for your arrival.",
};

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// "Fri 15 Jan 2027" for a villa date ("2027-01-15"), read from the string
// (invariant 9: no local Date moves it a day).
export const dayText = (date) => {
  const [year, month, day] = String(date).split("-").map(Number);
  return `${WEEKDAYS[weekdayOf(date)]} ${day} ${MONTHS[month - 1]} ${year}`;
};

const VILLA_CLOCK = new Intl.DateTimeFormat("en-US", {
  timeZone: VILLA_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

// "Fri 15 Jan 2027, 3:04 PM (Bali time)" for a moment (a message).
export const villaTimeText = (moment) => {
  const part = Object.fromEntries(VILLA_CLOCK.formatToParts(new Date(moment)).map(({ type, value }) => [type, value]));
  return `${dayText(`${part.year}-${part.month}-${part.day}`)}, ${part.hour}:${part.minute} ${part.dayPeriod} (Bali time)`;
};

// "$274.00" for USD, "4000000 IDR" otherwise, from minor units.
export const moneyText = (minor, currency) =>
  currency === "USD" ? `$${formatMinorUnits(minor, currency)}` : `${formatMinorUnits(minor, currency)} ${currency}`;

// A USD amount the booking keeps in dollars (total_amount, the quote).
const usd = (amount) => moneyText(toMinorUnits(Number(amount), "USD"), "USD");

const percent = (rate) => String(Math.round(Number(rate) * 10000) / 100);
const nightsText = (n) => `${n} ${n === 1 ? "night" : "nights"}`;

// The quote the booking kept (#62), as the booking page words it. Bookings
// made before it was kept show their total only.
export const priceRowsOf = (booking) => {
  const quote = booking.priceBreakdown;
  const total = ["Total (USD)", usd(booking.totalAmount)];
  if (!quote || !Array.isArray(quote.nightly)) return [total];
  const groups = [];
  for (const { price } of quote.nightly) {
    const group = groups.find((g) => g.price === price);
    if (group) group.nights += 1;
    else groups.push({ price, nights: 1 });
  }
  const rates = groups.map((g) => `${usd(g.price)} x ${nightsText(g.nights)}`).join(", ");
  const rows = [[groups.length === 1 ? rates : `Stay (${nightsText(quote.nights)}): ${rates}`, usd(quote.nightlyTotal)]];
  if (quote.discount) {
    const label = quote.discount.minNights >= 28 ? "Monthly" : "Weekly";
    rows.push([`${label} discount (${percent(quote.discount.rate)}%)`, `-${usd(quote.discount.amount)}`]);
  }
  rows.push(["Cleaning fee", usd(quote.cleaningFee)]);
  rows.push([`Tax (${percent(quote.taxRate)}%)`, usd(quote.serviceTax)]);
  rows.push(total);
  return rows;
};

// The cancellation policy the booking keeps (invariant 5), dated from
// `today`, as lines. Null when the stored policy cannot be read.
export const policyLinesOf = (booking, today) => {
  let policy;
  try {
    policy = readCancellationPolicy(booking.cancellationPolicy, { legacy: true });
  } catch {
    return null;
  }
  const firstNight = booking.firstNightAmount == null ? undefined : Number(booking.firstNightAmount);
  const dated = cancellationPolicyFor(booking.checkInDate, today, policy, firstNight);
  const refund = ({ refundRate, keepFirstNight }) => {
    if (!keepFirstNight) return refundRate === 1 ? "Full refund" : `${percent(refundRate)}% refund`;
    const kept = `the first night (${usd(dated.firstNightAmount)})`;
    return refundRate === 1 ? `Full refund except ${kept}` : `${percent(refundRate)}% refund after ${kept}`;
  };
  const lines = dated.tiers.map((tier) => `${refund(tier)} if cancelled by ${dayText(tier.cancelBy)}`);
  lines.push(lines.length > 0 ? "No refund after that" : "No refund if cancelled");
  return lines;
};

const stayRows = (booking, villa) => [
  ["Booking number", booking.bookingNumber],
  ["Villa", villa.name],
  ["Check-in", `${dayText(booking.checkInDate)}, from ${STAY_TIMES.checkInFrom}`],
  ["Check-out", `${dayText(booking.checkOutDate)}, by ${STAY_TIMES.checkOutBy}`],
  ["Nights", String(booking.nights)],
  ["Guests", String(booking.guests)],
];

const shortStay = (booking) => `${dayText(booking.checkInDate)} to ${dayText(booking.checkOutDate)}`;

// Where a cancellation's refund stands when its email is drawn up: the
// cancel decided the amount and whether it goes online (`details`); the
// refunds row says what the provider answered since (`refund`: { status,
// providerRefundId }, null when there is none). As the cancel's answer words
// it (server.js refundMessageOf), so the screen and the email agree.
//   none         nothing is owed
//   host         it cannot go online (paid with no payment row, or a provider
//                the server does not refund through): the host arranges it
//   sent         the provider said it went through (invariant 7)
//   processing   the provider took it and has not finished
//   failed       the provider refused it: listed for the host
//   unconfirmed  no answer yet: listed for the host
export const refundStateOf = (details, refund) => {
  if (!(details.refundMinor > 0)) return "none";
  if (details.refundHow !== "online") return "host";
  if (!refund) return "unconfirmed";
  if (refund.status === "succeeded") return "sent";
  if (refund.status === "failed") return "failed";
  return refund.providerRefundId ? "processing" : "unconfirmed";
};

const GUEST_REFUND_LINES = {
  none: () => "No refund is due for this cancellation.",
  host: (amount) => `Your refund of ${amount} cannot be sent online. The host will arrange it with you.`,
  sent: (amount) => `Your refund of ${amount} has been sent to the account you paid with. It may take a few days to show.`,
  processing: (amount) => `Your refund of ${amount} is being processed by PayPal. It may take a few days to show.`,
  failed: (amount) => `Your refund of ${amount} could not be sent automatically. The host will arrange it with you.`,
  unconfirmed: (amount) => `Your refund of ${amount} is not confirmed yet. The host will make sure it is sent.`,
};

const HOST_REFUND_LINES = {
  none: () => "Refund: none",
  host: (amount) => `Refund: ${amount}, for you to arrange (it cannot be sent online)`,
  sent: (amount) => `Refund: ${amount}, sent`,
  processing: (amount) => `Refund: ${amount}, being processed by PayPal`,
  failed: (amount) => `Refund: ${amount}, NOT sent (PayPal refused it). See the host dashboard.`,
  unconfirmed: (amount) => `Refund: ${amount}, not confirmed yet. See the host dashboard.`,
};

const refundLine = (lines, details, state) => lines[state](state === "none" ? null : moneyText(details.refundMinor, details.currency));

// A message email shows the last few unread messages; the rest are on the
// booking page.
export const MESSAGES_SHOWN = 5;
const countText = (n) => (n === 1 ? "a message" : `${n} messages`);
const messageBlocks = (messages) => {
  const shown = messages.slice(-MESSAGES_SHOWN);
  const earlier = messages.length - shown.length;
  return [
    ...(earlier > 0 ? [{ p: `(${earlier} earlier ${earlier === 1 ? "message is" : "messages are"} on the booking page.)` }] : []),
    ...shown.map((message) => ({ message: { when: villaTimeText(message.createdAt), body: message.body } })),
  ];
};

// Each email's subject and blocks. A block is one of
//   { p: text }  { heading: text }  { rows: [[label, value], ...] }
//   { list: [text, ...] }  { link: { href, label } }
// What a PayPal event the site could not settle is about (PLAN #91), for a
// host email; " for booking N" when the event names one of ours.
const paypalEventWhat = ({ eventType = "", outcome, bookingNumber }) => {
  const forBooking = bookingNumber ? ` for booking ${bookingNumber}` : "";
  if (outcome === "needs_host_attention") {
    if (eventType.startsWith("CUSTOMER.DISPUTE.")) return `a dispute${forBooking}`;
    if (eventType === "PAYMENT.CAPTURE.REVERSED") return `a payment${forBooking} was reversed`;
    return `an event from PayPal${forBooking}`;
  }
  const what = {
    refund_not_ours: `a refund made in PayPal${forBooking}`,
    booking_mismatch: `a payment${forBooking} that names another booking`,
    payment_not_found: "a payment that matches no booking",
    capture_status_unexpected: `a payment${forBooking} in a state the site does not expect`,
    capture_amount_unreadable: `a payment${forBooking} whose amount could not be read`,
  };
  return what[outcome] ?? `an event from PayPal${forBooking}`;
};

// A payment that needs the host (PLAN #91), from the outbox row's details
// (db.js queuePaymentAttentionEmails): a refund PayPal refused, a PayPal event
// the site could not settle (no booking for a dispute), a capture call PayPal
// never answered in a day. Nothing about the guest.
const paymentAttentionEmail = ({ details, links }) => {
  const dashboard = { link: { href: links.host, label: "Open the host dashboard" } };
  if (details.item === "refund_failed") {
    const amount = moneyText(details.amountMinor, details.currency);
    return {
      subject: `A refund for booking ${details.bookingNumber} failed`,
      blocks: [
        {
          p:
            `PayPal did not complete the refund of ${amount} for booking ${details.bookingNumber}.` +
            (details.refundKind === "unconfirmed_payment" ? " It gives back a payment that did not confirm the booking." : ""),
        },
        { p: "Every host account gets this email. If the refund is still listed on the host dashboard, send it again from there, or make it in PayPal." },
        dashboard,
      ],
    };
  }
  if (details.item === "unanswered_capture") {
    const amount = moneyText(details.amountMinor, details.currency);
    return {
      subject: `Check PayPal: no answer about a payment for booking ${details.bookingNumber}`,
      blocks: [
        {
          p:
            `The site asked PayPal to take ${amount} for booking ${details.bookingNumber} (PayPal order ${details.orderId}) ` +
            "and has had no answer for a day. The money may have been taken.",
        },
        { p: "Check the order in PayPal, then mark it checked on the host dashboard." },
        dashboard,
      ],
    };
  }
  const forBooking = details.bookingNumber ? ` for booking ${details.bookingNumber}` : "";
  return {
    subject: `Check PayPal: ${paypalEventWhat(details)}`,
    blocks: [
      { p: `PayPal sent an event the site could not settle on its own: ${details.eventType}${forBooking}.` },
      { p: "Look at it in PayPal. It is also listed on the host dashboard." },
      dashboard,
    ],
  };
};

const EMAILS = {
  booking_confirmed: ({ booking, villa, links, today }) => {
    const policy = policyLinesOf(booking, today);
    return {
      subject: `Your stay at ${villa.name} is confirmed (${booking.bookingNumber})`,
      blocks: [
        { rows: stayRows(booking, villa) },
        { heading: "Price" },
        { rows: priceRowsOf(booking) },
        { heading: "Cancellation policy" },
        policy ? { list: policy } : { p: "Your booking page shows the cancellation policy." },
        { p: "You can cancel online from your booking page until the day before check-in." },
        { heading: "Address" },
        { p: VILLA_ADDRESS },
        { link: { href: links.booking, label: "View your booking" } },
      ],
    };
  },
  payment_receipt: ({ booking, villa, details, sentOn, links }) => ({
    subject: `Receipt for booking ${booking.bookingNumber}`,
    blocks: [
      {
        rows: [
          ["Receipt", `${booking.bookingNumber}-P${details.paymentId}`],
          ["Date", dayText(sentOn)],
          ["Paid", moneyText(details.amountMinor, details.currency)],
          ["Paid with", details.provider === "paypal" ? "PayPal" : String(details.provider ?? "")],
          ["For", `${villa.name}, ${shortStay(booking)} (${nightsText(booking.nights)})`],
        ],
      },
      { heading: "Price" },
      { rows: priceRowsOf(booking) },
      { link: { href: links.booking, label: "View your booking" } },
    ],
  }),
  host_new_booking: ({ booking, villa, details, links }) => ({
    subject: `New booking ${booking.bookingNumber}: ${villa.name}, ${shortStay(booking)}`,
    blocks: [
      { p: "A booking was paid and is confirmed." },
      { rows: [...stayRows(booking, villa), ["Total", usd(booking.totalAmount)], ["Paid", moneyText(details.amountMinor, details.currency)]] },
      { link: { href: links.host, label: "Open the host dashboard" } },
    ],
  }),
  booking_cancelled: ({ booking, villa, details, refundState, links }) => ({
    subject: `Your booking ${booking.bookingNumber} is cancelled`,
    blocks: [
      { p: details.by === "host" ? "The host cancelled this booking." : "You cancelled this booking." },
      { rows: stayRows(booking, villa).slice(0, 4) },
      { p: refundLine(GUEST_REFUND_LINES, details, refundState) },
      { link: { href: links.booking, label: "View your booking" } },
    ],
  }),
  host_booking_cancelled: ({ booking, villa, details, refundState, links }) => ({
    subject: `Booking ${booking.bookingNumber} was cancelled by the guest`,
    blocks: [
      { p: "The guest cancelled this booking online. Its nights are free again." },
      { rows: stayRows(booking, villa) },
      { p: refundLine(HOST_REFUND_LINES, details, refundState) },
      { link: { href: links.host, label: "Open the host dashboard" } },
    ],
  }),
  refund_sent: ({ booking, details, links }) => {
    const amount = moneyText(details.amountMinor, details.currency);
    // A payment that confirmed nothing (settle.js): one for a booking another
    // payment had confirmed (a second tab), or one that could not confirm it
    // (the hold had ended, or the amount was not the booking's).
    const stillBooked = ["confirmed", "completed"].includes(booking.bookingStatus);
    let what = `${amount} for booking ${booking.bookingNumber} has been refunded to the account you paid with.`;
    if (details.kind === "unconfirmed_payment") {
      what = stillBooked
        ? `We received a second payment of ${amount} for booking ${booking.bookingNumber}, which was already paid. Your booking is confirmed and not affected. The extra payment has been refunded in full to the account you paid with.`
        : `Your payment of ${amount} did not confirm booking ${booking.bookingNumber}, so all of it has been refunded to the account you paid with.`;
    }
    return {
      subject: `Your refund for booking ${booking.bookingNumber} has been sent`,
      blocks: [{ p: what }, { p: "It may take a few days to show." }, { link: { href: links.booking, label: "View your booking" } }],
    };
  },
  message_to_guest: ({ booking, villa, messages, links }) => ({
    subject: `New message from your host about booking ${booking.bookingNumber}`,
    blocks: [
      { p: `Your host sent you ${countText(messages.length)} about your stay at ${villa.name} (${shortStay(booking)}):` },
      ...messageBlocks(messages),
      { link: { href: `${links.booking}#messages`, label: "Reply on your booking page" } },
    ],
  }),
  message_to_host: ({ booking, villa, messages, links }) => ({
    subject: `New message from the guest of booking ${booking.bookingNumber}`,
    blocks: [
      { p: `The guest of booking ${booking.bookingNumber} (${villa.name}, ${shortStay(booking)}) sent ${countText(messages.length)}:` },
      ...messageBlocks(messages),
      { link: { href: `${links.booking}#messages`, label: "Reply on the booking page" } },
    ],
  }),
  host_payment_attention: paymentAttentionEmail,
  pre_arrival: ({ booking, villa, links }) => ({
    subject: `Your stay at ${villa.name} starts ${dayText(booking.checkInDate)}`,
    blocks: [
      { rows: stayRows(booking, villa) },
      { heading: "Address" },
      { p: VILLA_ADDRESS },
      { link: { href: links.booking, label: "View your booking" } },
    ],
  }),
};

const textOf = (block) => {
  if (block.p !== undefined) return block.p;
  if (block.heading !== undefined) return block.heading.toUpperCase();
  if (block.rows) return block.rows.map(([label, value]) => `${label}: ${value}`).join("\n");
  if (block.list) return block.list.map((line) => `- ${line}`).join("\n");
  if (block.link) return `${block.link.label}: ${block.link.href}`;
  if (block.message) return `${block.message.when}\n${block.message.body}`;
  return "";
};

const cell = "padding:4px 12px 4px 0;vertical-align:top";
const htmlOf = (block) => {
  if (block.p !== undefined) return `<p>${escapeHtml(block.p).replace(/\n/g, "<br>")}</p>`;
  if (block.heading !== undefined) return `<h3 style="margin:20px 0 6px">${escapeHtml(block.heading)}</h3>`;
  if (block.rows) {
    const rows = block.rows.map(([label, value]) => `<tr><td style="${cell};color:#666">${escapeHtml(label)}</td><td style="${cell}">${escapeHtml(value)}</td></tr>`);
    return `<table style="border-collapse:collapse">${rows.join("")}</table>`;
  }
  if (block.list) return `<ul>${block.list.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul>`;
  if (block.link) return `<p><a href="${escapeHtml(block.link.href)}">${escapeHtml(block.link.label)}</a></p>`;
  if (block.message) {
    return (
      `<div style="margin:12px 0;padding:10px 14px;border-left:3px solid #ccc;background:#f7f7f7">` +
      `<div style="color:#666;font-size:12px;margin-bottom:4px">${escapeHtml(block.message.when)}</div>` +
      `<div>${escapeHtml(block.message.body).replace(/\n/g, "<br>")}</div></div>`
    );
  }
  return "";
};

// One line, so nothing in a villa's name can add a header.
const oneLine = (text) => String(text).replace(/[\r\n]+/g, " ").trim();

// The email of `kind` about `booking` ({ bookingNumber, bookingStatus,
// checkInDate, checkOutDate, nights, guests, totalAmount, priceBreakdown,
// cancellationPolicy, firstNightAmount }) at `villa` ({ name }):
// { subject, text, html, refundState }. `details`: what the event said
// (outbox row). `refund`: a cancellation's refund row as it is now (see
// refundStateOf); `refundState` says what the email told of it. `intro`: the
// host's opening paragraph for a guest email, or null for the default.
// `sentOn`: the villa date the event happened. `today`: the villa date now,
// from which the policy is dated. `links`: { booking, host }. `messages`: for
// a message email, the unread messages it tells of ({ body, createdAt },
// oldest first).
export const renderBookingEmail = ({ kind, booking, villa, details = {}, refund = null, intro = null, sentOn, today, links, messages = [] }) => {
  const email = EMAILS[kind];
  if (!email) throw new Error(`No email for "${kind}"`);
  const refundState = kind === "booking_cancelled" || kind === "host_booking_cancelled" ? refundStateOf(details, refund) : null;
  const { subject, blocks } = email({ booking, villa, details, refundState, sentOn, today, links, messages });
  const forGuest = GUEST_EMAIL_KINDS.includes(kind);
  const opening = forGuest ? [{ p: "Hello," }, { p: intro ?? DEFAULT_INTROS[kind] }] : [{ p: "Hello," }];
  const all = [...opening, ...blocks, { p: "Sentilow" }];
  return {
    subject: oneLine(subject),
    text: all.map(textOf).join("\n\n"),
    html: all.map(htmlOf).join("\n"),
    refundState,
  };
};

// The host's wording of a guest email: trimmed, at most EMAIL_INTRO_MAX
// characters, not empty. Null when it is not.
export const readEmailIntro = (value) => {
  if (typeof value !== "string") return null;
  const intro = value.replace(/\r\n/g, "\n").trim();
  return intro.length >= 1 && intro.length <= EMAIL_INTRO_MAX ? intro : null;
};
