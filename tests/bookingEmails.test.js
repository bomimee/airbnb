// PLAN P4-3: the booking emails' wording, as pure functions (no database).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_INTROS,
  EMAIL_KINDS,
  GUEST_EMAIL_KINDS,
  dayText,
  moneyText,
  policyLinesOf,
  priceRowsOf,
  readEmailIntro,
  refundStateOf,
  renderBookingEmail,
  villaTimeText,
} from "../lib/mailer/bookingEmails.js";
import { createResendMailer } from "../lib/mailer/resend.js";
import { hideEmailAddresses } from "../lib/redact.js";

const booking = {
  bookingNumber: "BK-ABCDEFGHJKMN",
  checkInDate: "2027-01-15",
  checkOutDate: "2027-01-17",
  nights: 2,
  guests: 2,
  totalAmount: 274,
  priceBreakdown: {
    currency: "USD",
    nights: 2,
    nightly: [
      { date: "2027-01-15", price: 100 },
      { date: "2027-01-16", price: 100 },
    ],
    nightlyTotal: 200,
    cleaningFee: 50,
    taxRate: 0.12,
    discount: null,
    serviceTax: 24,
    totalAmount: 274,
  },
  cancellationPolicy: { tiers: [{ daysBefore: 14, refundRate: 1 }, { daysBefore: 7, refundRate: 1, keepFirstNight: true }] },
  firstNightAmount: 112,
};
const links = { booking: "https://stay.example/bookings/BK-ABCDEFGHJKMN", host: "https://stay.example/host" };
const render = (kind, more = {}) =>
  renderBookingEmail({ kind, booking, villa: { name: "Sunrise" }, details: {}, sentOn: "2026-12-18", today: "2026-12-18", links, ...more });

test("dates read from the string, money from minor units", () => {
  assert.equal(dayText("2027-01-15"), "Fri 15 Jan 2027");
  assert.equal(dayText("2026-12-31"), "Thu 31 Dec 2026");
  assert.equal(moneyText(27400, "USD"), "$274.00");
  assert.equal(moneyText(5, "USD"), "$0.05");
  assert.equal(moneyText(4000000, "IDR"), "4000000 IDR");
});

test("price lines follow the kept quote: one rate, several rates, a long-stay discount, none kept", () => {
  assert.deepEqual(priceRowsOf(booking), [
    ["$100.00 x 2 nights", "$200.00"],
    ["Cleaning fee", "$50.00"],
    ["Tax (12%)", "$24.00"],
    ["Total (USD)", "$274.00"],
  ]);
  const week = {
    ...booking,
    totalAmount: 1001.99,
    priceBreakdown: {
      ...booking.priceBreakdown,
      nights: 7,
      nightly: [100, 100, 100, 100, 150, 150, 99.99].map((price, i) => ({ date: `2027-01-${15 + i}`, price })),
      nightlyTotal: 799.99,
      discount: { minNights: 7, rate: 0.1, amount: 80 },
      serviceTax: 86,
      taxRate: 0.12,
    },
  };
  assert.deepEqual(priceRowsOf(week).slice(0, 2), [
    ["Stay (7 nights): $100.00 x 4 nights, $150.00 x 2 nights, $99.99 x 1 night", "$799.99"],
    ["Weekly discount (10%)", "-$80.00"],
  ]);
  assert.deepEqual(priceRowsOf({ ...booking, priceBreakdown: null }), [["Total (USD)", "$274.00"]]);
});

test("the kept policy is dated from today; passed tiers drop out; an unreadable one is left to the booking page", () => {
  assert.deepEqual(policyLinesOf(booking, "2026-12-18"), [
    "Full refund if cancelled by Fri 1 Jan 2027",
    "Full refund except the first night ($112.00) if cancelled by Fri 8 Jan 2027",
    "No refund after that",
  ]);
  assert.deepEqual(policyLinesOf(booking, "2027-01-05"), [
    "Full refund except the first night ($112.00) if cancelled by Fri 8 Jan 2027",
    "No refund after that",
  ]);
  assert.deepEqual(policyLinesOf(booking, "2027-01-10"), ["No refund if cancelled"]);
  assert.deepEqual(policyLinesOf({ ...booking, cancellationPolicy: { tiers: [{ daysBefore: 7, refundRate: 0.5 }] } }, "2026-12-18"), [
    "50% refund if cancelled by Fri 8 Jan 2027",
    "No refund after that",
  ]);
  assert.equal(policyLinesOf({ ...booking, cancellationPolicy: { tiers: "nope" } }, "2026-12-18"), null);
  const mail = render("booking_confirmed", { booking: { ...booking, cancellationPolicy: { tiers: "nope" } } });
  assert.ok(mail.text.includes("Your booking page shows the cancellation policy."));
});

test("every kind renders; guest emails open with the host's paragraph or the default, host emails with none", () => {
  const details = {
    payment_receipt: { paymentId: 7, provider: "paypal", amountMinor: 27400, currency: "USD" },
    host_new_booking: { amountMinor: 27400, currency: "USD" },
    booking_cancelled: { by: "guest", refundMinor: 27400, currency: "USD", refundHow: "online" },
    host_booking_cancelled: { by: "guest", refundMinor: 0, currency: "USD", refundHow: "none" },
    refund_sent: { refundId: 3, kind: "cancellation", amountMinor: 27400, currency: "USD" },
    host_payment_attention: { item: "event", eventType: "CUSTOMER.DISPUTE.CREATED", outcome: "needs_host_attention" },
  };
  for (const kind of EMAIL_KINDS) {
    const mail = render(kind, { details: details[kind] ?? {} });
    assert.ok(mail.subject.length > 0 && mail.text.endsWith("Sentilow") && mail.html.includes("<p>Sentilow</p>"), kind);
    if (GUEST_EMAIL_KINDS.includes(kind)) {
      assert.ok(mail.text.startsWith(`Hello,\n\n${DEFAULT_INTROS[kind]}`), kind);
      assert.ok(render(kind, { details: details[kind] ?? {}, intro: "Custom words" }).text.startsWith("Hello,\n\nCustom words"), kind);
    } else {
      assert.ok(!Object.values(DEFAULT_INTROS).some((intro) => mail.text.includes(intro)), kind);
    }
  }
  assert.throws(() => render("newsletter"), /No email/);
});

test("a cancel's refund is told as it stands: owed nothing, the host's to arrange, sent, at PayPal, refused, no answer yet", () => {
  const online = { refundMinor: 16200, currency: "USD", refundHow: "online", refundId: 4 };
  assert.equal(refundStateOf({ ...online, refundMinor: 0 }, null), "none");
  assert.equal(refundStateOf({ ...online, refundHow: "host" }, null), "host");
  assert.equal(refundStateOf(online, { status: "succeeded", providerRefundId: true }), "sent");
  assert.equal(refundStateOf(online, { status: "pending", providerRefundId: true }), "processing");
  assert.equal(refundStateOf(online, { status: "failed", providerRefundId: false }), "failed");
  assert.equal(refundStateOf(online, { status: "pending", providerRefundId: false }), "unconfirmed");
  assert.equal(refundStateOf(online, null), "unconfirmed");

  const cancelled = (details, refund = null) => render("booking_cancelled", { details: { by: "guest", ...details }, refund });
  const said = (details, refund) => cancelled(details, refund).text;
  assert.equal(cancelled(online, { status: "succeeded", providerRefundId: true }).refundState, "sent");
  assert.ok(said(online, { status: "succeeded", providerRefundId: true }).includes("Your refund of $162.00 has been sent to the account you paid with. It may take a few days to show."));
  assert.ok(said(online, { status: "pending", providerRefundId: true }).includes("Your refund of $162.00 is being processed by PayPal."));
  assert.ok(said(online, { status: "failed", providerRefundId: false }).includes("Your refund of $162.00 could not be sent automatically. The host will arrange it with you."));
  assert.ok(said(online, null).includes("Your refund of $162.00 is not confirmed yet. The host will make sure it is sent."));
  assert.ok(said({ ...online, refundHow: "host" }).includes("Your refund of $162.00 cannot be sent online. The host will arrange it with you."));
  assert.ok(said({ ...online, refundMinor: 0, refundHow: "none" }).includes("No refund is due for this cancellation."));
  assert.ok(render("booking_cancelled", { details: { by: "host", refundMinor: 0 } }).text.includes("The host cancelled this booking."));
  assert.ok(!said(online, null).includes("We will email you"), "no promise the server may not keep");

  const host = (details, refund = null) => render("host_booking_cancelled", { details: { ...online, ...details }, refund }).text;
  assert.ok(host({}, { status: "succeeded", providerRefundId: true }).includes("Refund: $162.00, sent"));
  assert.ok(host({}, { status: "failed", providerRefundId: false }).includes("Refund: $162.00, NOT sent (PayPal refused it). See the host dashboard."));
  assert.ok(host({ refundHow: "host" }).includes("Refund: $162.00, for you to arrange"));
  assert.ok(host({ refundMinor: 0, refundHow: "none" }).includes("Refund: none"));
  assert.equal(render("booking_confirmed").refundState, null);
});

test("a full refund of a payment that confirmed nothing says whether the booking stands", () => {
  const details = { kind: "unconfirmed_payment", amountMinor: 27400, currency: "USD" };
  const second = render("refund_sent", { booking: { ...booking, bookingStatus: "confirmed" }, details }).text;
  assert.ok(second.includes("We received a second payment of $274.00 for booking BK-ABCDEFGHJKMN, which was already paid. Your booking is confirmed and not affected."));
  for (const status of ["cancelled", "pending"]) {
    const none = render("refund_sent", { booking: { ...booking, bookingStatus: status }, details }).text;
    assert.ok(none.includes("Your payment of $274.00 did not confirm booking BK-ABCDEFGHJKMN, so all of it has been refunded"), status);
  }
  const cancellation = render("refund_sent", { booking: { ...booking, bookingStatus: "cancelled" }, details: { ...details, kind: "cancellation" } }).text;
  assert.ok(cancellation.includes("$274.00 for booking BK-ABCDEFGHJKMN has been refunded to the account you paid with."));
});

test("a payment that needs the host (#91): a refused refund, an unanswered capture, an event PayPal sent; each links to the dashboard and says nothing of the stay", () => {
  const attention = (details) => render("host_payment_attention", { booking: null, villa: null, details });
  const refund = attention({ item: "refund_failed", bookingNumber: "BK-ABCDEFGHJKMN", amountMinor: 16200, currency: "USD", refundKind: "cancellation" });
  assert.equal(refund.subject, "A refund for booking BK-ABCDEFGHJKMN failed");
  assert.ok(refund.text.includes("PayPal did not complete the refund of $162.00 for booking BK-ABCDEFGHJKMN."));
  assert.ok(!refund.text.includes("did not confirm the booking"));
  const leftover = attention({ item: "refund_failed", bookingNumber: "BK-ABCDEFGHJKMN", amountMinor: 27400, currency: "USD", refundKind: "unconfirmed_payment" });
  assert.ok(leftover.text.includes("It gives back a payment that did not confirm the booking."));

  const capture = attention({ item: "unanswered_capture", bookingNumber: "BK-ABCDEFGHJKMN", amountMinor: 27400, currency: "USD", orderId: "ORDER-9" });
  assert.equal(capture.subject, "Check PayPal: no answer about a payment for booking BK-ABCDEFGHJKMN");
  assert.ok(capture.text.includes("take $274.00 for booking BK-ABCDEFGHJKMN (PayPal order ORDER-9)"));
  assert.ok(capture.text.includes("The money may have been taken."));

  const event = (eventType, outcome, bookingNumber = null) => attention({ item: "event", eventType, outcome, bookingNumber });
  assert.equal(event("CUSTOMER.DISPUTE.CREATED", "needs_host_attention").subject, "Check PayPal: a dispute");
  assert.equal(event("PAYMENT.CAPTURE.REVERSED", "needs_host_attention", "BK-ABCDEFGHJKMN").subject, "Check PayPal: a payment for booking BK-ABCDEFGHJKMN was reversed");
  assert.equal(event("PAYMENT.CAPTURE.REFUNDED", "refund_not_ours", "BK-ABCDEFGHJKMN").subject, "Check PayPal: a refund made in PayPal for booking BK-ABCDEFGHJKMN");
  assert.equal(event("PAYMENT.CAPTURE.COMPLETED", "payment_not_found").subject, "Check PayPal: a payment that matches no booking");
  assert.equal(event("PAYMENT.CAPTURE.COMPLETED", "booking_mismatch", "BK-ABCDEFGHJKMN").subject, "Check PayPal: a payment for booking BK-ABCDEFGHJKMN that names another booking");
  assert.equal(event("PAYMENT.CAPTURE.COMPLETED", "capture_status_unexpected").subject, "Check PayPal: a payment in a state the site does not expect");
  assert.equal(event("PAYMENT.CAPTURE.COMPLETED", "capture_amount_unreadable").subject, "Check PayPal: a payment whose amount could not be read");
  assert.equal(event("SOMETHING.NEW", "needs_host_attention").subject, "Check PayPal: an event from PayPal");
  const dispute = event("CUSTOMER.DISPUTE.CREATED", "needs_host_attention");
  assert.ok(dispute.text.includes("PayPal sent an event the site could not settle on its own: CUSTOMER.DISPUTE.CREATED."));
  assert.ok(event("PAYMENT.CAPTURE.REVERSED", "needs_host_attention", "BK-ABCDEFGHJKMN").text.includes(": PAYMENT.CAPTURE.REVERSED for booking BK-ABCDEFGHJKMN."));

  for (const mail of [refund, leftover, capture, dispute]) {
    assert.ok(mail.html.includes('href="https://stay.example/host"') && mail.text.includes("https://stay.example/host"));
    assert.ok(!/undefined|null|NaN/.test(mail.text), mail.subject);
    assert.ok(mail.text.endsWith("Sentilow"));
  }
});

test("the HTML escapes what the host and villa wrote; the subject stays one line", () => {
  const mail = render("pre_arrival", {
    villa: { name: 'Sun "&" <rise>\r\nBcc: x@y.test' },
    intro: "<script>alert(1)</script>\nLine two",
  });
  assert.equal(mail.subject, 'Your stay at Sun "&" <rise> Bcc: x@y.test starts Fri 15 Jan 2027');
  assert.ok(!mail.html.includes("<script>") && !mail.html.includes("<rise>"));
  assert.ok(mail.html.includes("<p>&lt;script&gt;alert(1)&lt;/script&gt;<br>Line two</p>"));
  assert.ok(mail.html.includes("Sun &quot;&amp;&quot; &lt;rise&gt;"));
  assert.ok(mail.html.includes(`<a href="${links.booking}">View your booking</a>`));
});

test("a message email (PLAN P4-4) shows the last 5 unread messages with their Bali time, escaped, and links to the conversation", () => {
  assert.equal(villaTimeText("2027-01-14T07:04:00Z"), "Thu 14 Jan 2027, 3:04 PM (Bali time)");
  assert.equal(villaTimeText("2027-01-14T16:30:00Z"), "Fri 15 Jan 2027, 12:30 AM (Bali time)", "the villa's date, not UTC's");
  const messages = Array.from({ length: 7 }, (_, i) => ({ body: `Message ${i + 1}`, createdAt: `2027-01-14T0${i}:00:00Z` }));
  messages[6].body = "Door <code> & Wi-Fi\nLine two";
  const toGuest = render("message_to_guest", { messages });
  assert.equal(toGuest.subject, "New message from your host about booking BK-ABCDEFGHJKMN");
  assert.ok(toGuest.text.includes("Your host sent you 7 messages about your stay at Sunrise (Fri 15 Jan 2027 to Sun 17 Jan 2027):"));
  assert.ok(toGuest.text.includes("(2 earlier messages are on the booking page.)"));
  assert.ok(!toGuest.text.includes("Message 2\n") && toGuest.text.includes("Thu 14 Jan 2027, 10:00 AM (Bali time)\nMessage 3"));
  assert.ok(toGuest.text.includes(`Reply on your booking page: ${links.booking}#messages`));
  assert.ok(toGuest.html.includes("Door &lt;code&gt; &amp; Wi-Fi<br>Line two") && !toGuest.html.includes("<code>"));
  assert.ok(!Object.values(DEFAULT_INTROS).some((intro) => toGuest.text.includes(intro)), "no host paragraph");

  const toHost = render("message_to_host", { messages: messages.slice(0, 1) });
  assert.equal(toHost.subject, "New message from the guest of booking BK-ABCDEFGHJKMN");
  assert.ok(toHost.text.includes("The guest of booking BK-ABCDEFGHJKMN (Sunrise, Fri 15 Jan 2027 to Sun 17 Jan 2027) sent a message:"));
  assert.ok(!toHost.text.includes("earlier"));
  assert.ok(toHost.text.includes(`Reply on the booking page: ${links.booking}#messages`));
});

test("the host's wording is trimmed, 1 to 1000 characters", () => {
  assert.equal(readEmailIntro("  Hi\r\nthere  "), "Hi\nthere");
  assert.equal(readEmailIntro("x".repeat(1000)).length, 1000);
  for (const bad of ["", "   ", "x".repeat(1001), null, undefined, 5, {}]) assert.equal(readEmailIntro(bad), null);
});

test("Resend gets the outbox row's idempotency key, and none when not given", async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push(init);
    return new Response(JSON.stringify({ id: "re_1" }), { status: 200 });
  };
  const resend = createResendMailer({ apiKey: "test-key", from: "Sentilow <stay@sentilow.test>", fetchImpl });
  await resend.send({ to: "g@example.test", subject: "s", text: "t", html: "h", idempotencyKey: "sentilow-email-9" });
  await resend.send({ to: "g@example.test", subject: "s", text: "t", html: "h" });
  assert.equal(requests[0].headers["Idempotency-Key"], "sentilow-email-9");
  assert.ok(!("Idempotency-Key" in requests[1].headers));
  assert.deepEqual(Object.keys(JSON.parse(requests[0].body)), ["from", "to", "subject", "text", "html"]);
});

test("a refusal keeps what Resend answered, without the addresses in it (#169)", async () => {
  const answer = JSON.stringify({ statusCode: 422, message: "guest.name@example.test is on the suppression list", name: "validation_error" });
  const refusing = createResendMailer({ apiKey: "test-key", from: "Sentilow <stay@sentilow.test>", fetchImpl: async () => new Response(answer, { status: 422 }) });
  await assert.rejects(refusing.send({ to: "guest.name@example.test", subject: "s", text: "t", html: "h" }), {
    message: 'Resend refused the email (HTTP 422): {"statusCode":422,"message":"[address] is on the suppression list","name":"validation_error"}',
  });
  // Taken out before the answer is cut to 300 characters: the cut leaves no
  // piece of one.
  const long = createResendMailer({
    apiKey: "test-key",
    from: "a@b.test",
    fetchImpl: async () => new Response(`${"x".repeat(290)} guestname@example.test`, { status: 400 }),
  });
  await assert.rejects(long.send({ to: "g@example.test", subject: "s", text: "t", html: "h" }), {
    message: `Resend refused the email (HTTP 400): ${"x".repeat(290)} [address]`,
  });
  // A long answer with no @ in it (an error page): not seconds of work for
  // the server, which serves no one meanwhile.
  const page = "x".repeat(100000);
  let started = performance.now();
  assert.equal(hideEmailAddresses(page), page);
  assert.ok(performance.now() - started < 1000, `${Math.round(performance.now() - started)} ms`);
  const errorPage = createResendMailer({ apiKey: "test-key", from: "a@b.test", fetchImpl: async () => new Response(page, { status: 502 }) });
  started = performance.now();
  await assert.rejects(errorPage.send({ to: "g@example.test", subject: "s", text: "t", html: "h" }), {
    message: `Resend refused the email (HTTP 502): ${"x".repeat(300)}`,
  });
  assert.ok(performance.now() - started < 1000, `${Math.round(performance.now() - started)} ms`);
  assert.equal(hideEmailAddresses(`${"a".repeat(300)}@example.test`), `${"a".repeat(46)}[address]`, "each side at most 254 characters");
});
