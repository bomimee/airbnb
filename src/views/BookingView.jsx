import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import { useAuth } from "../context/contexts";
import { errorOf } from "../api/client";
import BookingDetails from "../components/BookingDetails";
import { GuestDetailsCard } from "../components/GuestDetails";
import MessageThread from "../components/MessageThread";
import { bookingCalendarPath, checkoutPath, findBookingPath } from "../utils/paths";

// One booking by its number (/bookings/:bookingNumber, PLAN P4-1, P4-2): its
// guest or the host sees its page (the server answers no one else, invariant
// 10), with who is coming (P4-5) and their conversation under it (P4-4).
// Signed out, the guest signs in or has a link emailed to them.

const pageNote = { padding: "80px 24px", textAlign: "center" };

export default function BookingView({ onOpenAuth }) {
  const { bookingNumber } = useParams();
  const { authStatus, apiRequest, currentUser } = useAuth();
  // { phase: "loading" | "ready" | "missing" | "error", booking, yours, error }
  const [page, setPage] = useState({ phase: "loading", for: null });

  const load = useCallback(
    () =>
      apiRequest(`/api/bookings/by-number/${encodeURIComponent(bookingNumber)}`).then((res) => {
        if (res.ok) return { phase: "ready", booking: res.data.booking, yours: res.data.yours };
        if (res.status === 404 || res.status === 400) return { phase: "missing" };
        return { phase: "error", error: errorOf(res, "Your booking could not be loaded.") };
      }),
    [apiRequest, bookingNumber],
  );

  const signedIn = authStatus === "signed-in";
  useEffect(() => {
    if (!signedIn) return undefined;
    let current = true;
    Promise.resolve()
      .then(load)
      .then((next) => {
        if (current) setPage({ ...next, for: bookingNumber });
      });
    return () => {
      current = false;
    };
  }, [signedIn, load, bookingNumber]);

  const retry = () => {
    setPage({ phase: "loading", for: bookingNumber });
    load().then((next) => setPage({ ...next, for: bookingNumber }));
  };

  if (authStatus === "checking") {
    return (
      <div className="container" style={pageNote}>
        <p>Checking your sign-in…</p>
      </div>
    );
  }
  if (authStatus === "signed-out") {
    return (
      <div className="container" style={pageNote}>
        <h2 style={{ marginBottom: "12px" }}>Booking {bookingNumber}</h2>
        <p style={{ color: "var(--gray-500)", marginBottom: "24px" }}>Sign in to see this booking.</p>
        <button className="btn btn-primary" onClick={onOpenAuth}>
          Sign In
        </button>
        <p style={{ marginTop: "20px", fontSize: "14px" }}>
          Can&apos;t sign in? <Link to={findBookingPath(bookingNumber)}>Get a link to it by email</Link>
        </p>
      </div>
    );
  }

  // The page of another booking number is not shown while this one loads.
  const { phase, booking, yours, error } = page.for === bookingNumber ? page : { phase: "loading" };
  if (phase === "loading") {
    return (
      <div className="container" style={pageNote}>
        <p>Loading your booking…</p>
      </div>
    );
  }
  if (phase !== "ready") {
    return (
      <div className="container" style={pageNote}>
        <h2 style={{ marginBottom: "12px" }}>{phase === "missing" ? "Booking not found" : "Something went wrong"}</h2>
        <p style={{ color: "var(--gray-500)", marginBottom: "24px" }}>
          {phase === "missing" ? `There is no booking ${bookingNumber} on this account.` : error}
        </p>
        {phase === "error" ? (
          <button className="btn btn-primary" onClick={retry}>
            Try again
          </button>
        ) : (
          <Link className="btn btn-primary" to="/account">
            Go to my bookings
          </Link>
        )}
      </div>
    );
  }

  const pending = yours && booking.bookingStatus === "pending";
  const payable = pending && booking.holdSecondsLeft > 0;
  // Not while PayPal is still taking a payment for it (#86): a new hold would
  // replace it, and that money would only be refunded.
  const paymentUnderway = booking.payments.some((payment) => payment.status === "pending");
  const stay = { checkIn: booking.checkInDate, checkOut: booking.checkOutDate, guests: booking.guests };
  return (
    <div className="container animate-fade-in" style={{ padding: "40px 24px 100px" }}>
      <Link to="/account" style={{ color: "var(--primary)", fontWeight: "600", fontSize: "15px" }}>
        ← My bookings
      </Link>
      <BookingDetails booking={booking} forGuest={yours}>
        {/* Only its guest pays for a hold (a host sees everyone's bookings). */}
        {payable && (
          <Link className="btn btn-primary" style={{ marginTop: "8px", width: "100%" }} to={checkoutPath(booking.id)}>
            Continue to payment
          </Link>
        )}
        {pending && !payable && !paymentUnderway && (
          <Link className="btn btn-primary" style={{ marginTop: "8px", width: "100%" }} to={bookingCalendarPath(booking.villaId, stay)}>
            Choose dates again
          </Link>
        )}
        {yours && booking.bookingStatus === "confirmed" && booking.cancellation?.canCancel && (
          <p style={{ marginTop: "8px", fontSize: "13px", color: "var(--gray-500)" }}>
            To cancel this booking, go to <Link to="/account">My bookings</Link>.
          </p>
        )}
      </BookingDetails>
      <GuestDetailsCard
        key={booking.id}
        booking={booking}
        yours={yours}
        apiRequest={apiRequest}
        accountName={currentUser?.name}
        onSaved={(guestDetails) =>
          setPage((current) => (current.booking?.id === booking.id ? { ...current, booking: { ...current.booking, guestDetails } } : current))
        }
      />
      <MessageThread bookingId={booking.id} hostView={!yours} />
    </div>
  );
}
