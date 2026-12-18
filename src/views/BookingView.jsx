import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import { useAuth, useBookings } from "../context/contexts";
import { formatUsd } from "../utils/villaHelpers";
import { checkoutPath } from "../utils/paths";

// One booking by its number (/bookings/:bookingNumber, PLAN P4-1), from the
// signed-in user's own list: a guest sees only their bookings (invariant 10).
// The fuller booking page (refunds, contact, changes) is P4-2.

const pageNote = { padding: "80px 24px", textAlign: "center" };
const row = { display: "flex", justifyContent: "space-between", gap: "16px", padding: "10px 0", borderBottom: "1px solid var(--gray-200)" };

export default function BookingView() {
  const { bookingNumber } = useParams();
  const { currentUser } = useAuth();
  const { bookings, bookingsStatus, reloadBookings } = useBookings();
  const booking = bookings.find((b) => b.bookingNumber === bookingNumber);

  // A booking made a moment ago may not be in the list yet: the list is
  // loaded again once before the page says there is no such booking.
  const [reloadedFor, setReloadedFor] = useState(null);
  const askAgain = !booking && bookingsStatus === "ready" && reloadedFor !== bookingNumber;
  useEffect(() => {
    if (!askAgain) return;
    Promise.resolve()
      .then(reloadBookings)
      .then(() => setReloadedFor(bookingNumber));
  }, [askAgain, reloadBookings, bookingNumber]);

  if (!booking) {
    const loading = bookingsStatus === "loading" || bookingsStatus === "idle" || askAgain;
    return (
      <div className="container" style={pageNote}>
        {loading ? (
          <p>Loading your booking…</p>
        ) : (
          <>
            <h2 style={{ marginBottom: "12px" }}>Booking not found</h2>
            <p style={{ color: "var(--gray-500)", marginBottom: "24px" }}>
              {bookingsStatus === "error"
                ? "Your bookings could not be loaded. Please check your connection."
                : `There is no booking ${bookingNumber} on this account.`}
            </p>
            {bookingsStatus === "error" ? (
              <button className="btn btn-primary" onClick={() => void reloadBookings()}>
                Try again
              </button>
            ) : (
              <Link className="btn btn-primary" to="/account">
                Go to my bookings
              </Link>
            )}
          </>
        )}
      </div>
    );
  }

  return (
    <div className="container animate-fade-in" style={{ padding: "40px 24px 100px" }}>
      <Link to="/account" style={{ color: "var(--primary)", fontWeight: "600", fontSize: "15px" }}>
        ← My bookings
      </Link>
      <div className="card" style={{ maxWidth: "560px", margin: "30px auto 0", padding: "32px" }}>
        <h2 style={{ fontSize: "24px", marginBottom: "4px" }}>{booking.villaName}</h2>
        <p style={{ color: "var(--gray-500)", fontSize: "14px", marginBottom: "20px" }}>Booking {booking.bookingNumber}</p>
        <div style={{ fontSize: "14.5px", color: "var(--gray-800)" }}>
          <div style={row}>
            <span>Status</span>
            <strong>{booking.status}</strong>
          </div>
          <div style={row}>
            <span>Dates</span>
            <strong>
              {booking.checkIn} → {booking.checkOut}
            </strong>
          </div>
          <div style={row}>
            <span>Guests</span>
            <strong>{booking.guests}</strong>
          </div>
          <div style={{ ...row, borderBottom: "none" }}>
            <span>Total (USD)</span>
            <strong>{formatUsd(booking.totalPrice)}</strong>
          </div>
        </div>
        {/* Only its guest pays for a hold (a host sees everyone's bookings). */}
        {booking.status === "Pending" && booking.userEmail === currentUser?.email && (
          <Link className="btn btn-primary" style={{ marginTop: "20px", width: "100%" }} to={checkoutPath(booking.id)}>
            Continue to payment
          </Link>
        )}
        {booking.status === "Confirmed" && (
          <p style={{ marginTop: "20px", fontSize: "13px", color: "var(--gray-500)" }}>
            To cancel this booking, go to <Link to="/account">My bookings</Link>.
          </p>
        )}
      </div>
    </div>
  );
}
