import { cancellationPolicyLines, discountLabel, formatUsd, formatVillaDate, rateGroupsOf, taxPercent } from "../utils/villaHelpers";

// A booking's page (PLAN P4-2), as the server describes it (bookingPageOf in
// server.js): the stay and check-in times, what it cost, its cancellation
// terms with what cancelling today would give back, and its payments and
// refunds. Every amount comes from the server; this only words them.
// `children`: what the guest can do next, under the details. `forGuest`: false
// when the host is looking, who is not shown what the guest's own cancel would
// refund (a host's cancel refunds in full unless they choose otherwise).
//
// Two kinds of booking need their own words: one marked paid with no payment
// on record (paid before online payment, #8: its refund is arranged by the
// host), and a hold whose payment PayPal is still taking when its time is up.

const section = { padding: "20px 0", borderTop: "1px solid var(--gray-200)" };
const heading = { fontSize: "16px", fontWeight: "700", marginBottom: "12px", color: "var(--primary)" };
const row = { display: "flex", justifyContent: "space-between", gap: "16px", padding: "5px 0" };
const muted = { color: "var(--gray-500)", fontSize: "13.5px" };

const money = (amount, currency) => (currency === "USD" ? formatUsd(amount) : `${amount} ${currency}`);

// A moment (a payment, a refund) as its day at the villa.
const villaDay = (timestamp) =>
  new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Makassar", month: "short", day: "numeric", year: "numeric" }).format(
    new Date(timestamp),
  );

const statusOf = (booking) => {
  if (booking.bookingStatus === "pending") {
    // PayPal may still be taking a payment when the time is up (#86).
    if (booking.payments.some((payment) => payment.status === "pending")) return { text: "Payment processing", color: "#9a6700" };
    return booking.holdSecondsLeft > 0
      ? { text: "Awaiting payment", color: "#9a6700" }
      : { text: "Payment time ended", color: "var(--gray-500)" };
  }
  if (booking.bookingStatus === "confirmed") return { text: "Confirmed", color: "#22783e" };
  if (booking.bookingStatus === "completed") return { text: "Stay completed", color: "var(--gray-600)" };
  return { text: "Cancelled", color: "#b42318" };
};

const PAYMENT_STATUS = { succeeded: "Paid", refunded: "Paid, then refunded", pending: "Processing", failed: "Failed" };
const REFUND_KIND = {
  cancellation: "Refund for the cancellation",
  unconfirmed_payment: "Payment returned (the booking was not confirmed)",
  external: "Refund",
};
const REFUND_STATUS = { succeeded: "Sent", pending: "Processing", failed: "Not sent yet: the host will arrange it" };

const nightsText = (n) => `${n} ${n === 1 ? "night" : "nights"}`;

// The quote the booking kept, worded as the booking calendar words it:
// nights at different rates are one stay total, with the rates under it.
function PriceSection({ booking }) {
  const quote = booking.priceBreakdown;
  const rateGroups = quote ? rateGroupsOf(quote.nightly) : [];
  const onePrice = rateGroups.length === 1 ? rateGroups[0].price : null;
  return (
    <div style={section}>
      <h3 style={heading}>Price</h3>
      {quote ? (
        <>
          <div style={row}>
            <span>
              {onePrice !== null ? `${formatUsd(onePrice)} x ${nightsText(quote.nights)}` : `Stay (${nightsText(quote.nights)})`}
              {onePrice === null && (
                <span style={{ ...muted, display: "block" }}>
                  {rateGroups.map((group) => `${formatUsd(group.price)} x ${nightsText(group.nights)}`).join(", ")}
                </span>
              )}
            </span>
            <span>{formatUsd(quote.nightlyTotal)}</span>
          </div>
          {quote.discount && (
            <div style={{ ...row, color: "#22783e" }}>
              <span>{discountLabel(quote.discount)}</span>
              <span>-{formatUsd(quote.discount.amount)}</span>
            </div>
          )}
          <div style={row}>
            <span>Cleaning fee</span>
            <span>{formatUsd(quote.cleaningFee)}</span>
          </div>
          <div style={row}>
            <span>Tax ({taxPercent(quote.taxRate)}%)</span>
            <span>{formatUsd(quote.serviceTax)}</span>
          </div>
        </>
      ) : (
        <p style={{ ...muted, marginBottom: "6px" }}>The price details of this booking were not kept; its total is below.</p>
      )}
      <div style={{ ...row, fontWeight: "800", fontSize: "17px", color: "var(--primary)", paddingTop: "10px" }}>
        <span>Total (USD)</span>
        <span>{formatUsd(booking.totalAmount)}</span>
      </div>
    </div>
  );
}

function CancellationSection({ booking, forGuest }) {
  const { cancellationPolicy: policy, cancellation } = booking;
  if (!["pending", "confirmed"].includes(booking.bookingStatus)) return null;
  return (
    <div style={section}>
      <h3 style={heading}>Cancellation</h3>
      {policy ? (
        <ul style={{ paddingLeft: "18px", margin: 0, lineHeight: 1.7 }}>
          {cancellationPolicyLines(policy).map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : (
        <p style={muted}>The cancellation terms could not be shown. Please contact the host.</p>
      )}
      {forGuest && booking.bookingStatus === "confirmed" && cancellation && (
        <div style={{ marginTop: "12px", padding: "12px 14px", background: "var(--gray-100)", borderRadius: "8px" }}>
          {cancellation.canCancel ? (
            <>
              <strong>
                If you cancelled today: {money(cancellation.refundAmount, cancellation.currency)} back
              </strong>
              <div style={{ ...muted, marginTop: "4px" }}>{cancellation.reason}</div>
              {cancellation.refundOnline === false && cancellation.refundAmount > 0 && (
                <div style={{ ...muted, marginTop: "4px" }}>
                  This booking was paid before online payment, so its refund cannot be sent online: the host would
                  arrange it. Please contact them.
                </div>
              )}
            </>
          ) : (
            <span>{cancellation.reason}</span>
          )}
        </div>
      )}
    </div>
  );
}

function MoneySection({ booking }) {
  const { payments, refunds } = booking;
  // Worded as the payment page words it (#140, #143).
  const holdLive = booking.bookingStatus === "pending" && booking.holdSecondsLeft > 0;
  return (
    <div style={section}>
      <h3 style={heading}>Payments and refunds</h3>
      {booking.paymentBeingChecked && (
        <p style={{ ...muted, marginBottom: "8px" }}>
          {holdLive
            ? "We are still waiting for PayPal's answer about a payment for this booking. If PayPal took the money while your dates are held, your booking is confirmed; anything taken after that is refunded in full."
            : "We are still waiting for PayPal's answer about a payment for this booking. It can no longer confirm this booking, so if PayPal took the money, it is refunded in full."}
        </p>
      )}
      {payments.length === 0 && refunds.length === 0 ? (
        !booking.paymentBeingChecked && (
          <p style={muted}>
            {["paid", "partially_refunded", "refunded"].includes(booking.paymentStatus)
              ? "This booking was paid before online payment, so its payment is not shown here. Please contact the host about it."
              : "No payment has been made for this booking."}
          </p>
        )
      ) : (
        <>
          {payments.map((payment) => (
            <div key={`p${payment.id}`} style={row}>
              <span>
                {villaDay(payment.createdAt)} · {payment.provider === "paypal" ? "PayPal" : payment.provider} payment
                <span style={{ ...muted, display: "block" }}>{PAYMENT_STATUS[payment.status] ?? payment.status}</span>
              </span>
              <span>{money(payment.amount, payment.currency)}</span>
            </div>
          ))}
          {refunds.map((refund) => (
            <div key={`r${refund.id}`} style={row}>
              <span>
                {villaDay(refund.createdAt)} · {REFUND_KIND[refund.kind] ?? "Refund"}
                <span style={{ ...muted, display: "block" }}>{REFUND_STATUS[refund.status] ?? refund.status}</span>
              </span>
              <span>-{money(refund.amount, refund.currency)}</span>
            </div>
          ))}
          {refunds.length > 0 && (
            <p style={{ ...muted, marginTop: "8px" }}>A refund may take a few days to show on your statement.</p>
          )}
        </>
      )}
    </div>
  );
}

export default function BookingDetails({ booking, forGuest = true, children }) {
  const status = statusOf(booking);
  return (
    <div className="card" style={{ maxWidth: "620px", margin: "30px auto 0", padding: "32px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "16px", marginBottom: "16px" }}>
        <div>
          <h2 style={{ fontSize: "24px", marginBottom: "4px" }}>{booking.villaName}</h2>
          <p style={muted}>Booking {booking.bookingNumber}</p>
        </div>
        <strong style={{ color: status.color, whiteSpace: "nowrap" }}>{status.text}</strong>
      </div>

      <div style={section}>
        <h3 style={heading}>Your stay</h3>
        <div style={row}>
          <span>Check-in</span>
          <strong>
            {formatVillaDate(booking.checkInDate)}, from {booking.stay.checkInFrom}
          </strong>
        </div>
        <div style={row}>
          <span>Check-out</span>
          <strong>
            {formatVillaDate(booking.checkOutDate)}, by {booking.stay.checkOutBy}
          </strong>
        </div>
        <div style={row}>
          <span>Nights</span>
          <strong>{booking.nights}</strong>
        </div>
        <div style={row}>
          <span>Guests</span>
          <strong>{booking.guests}</strong>
        </div>
        {booking.villaLocation && (
          <div style={row}>
            <span>Location</span>
            <strong style={{ textAlign: "right" }}>{booking.villaLocation}</strong>
          </div>
        )}
      </div>

      <PriceSection booking={booking} />
      <CancellationSection booking={booking} forGuest={forGuest} />
      <MoneySection booking={booking} />
      {children}
    </div>
  );
}
