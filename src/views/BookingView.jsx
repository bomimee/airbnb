import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import { useAuth } from "../context/contexts";
import { errorOf } from "../api/client";
import BookingDetails from "../components/BookingDetails";
import { GuestDetailsCard } from "../components/GuestDetails";
import MessageThread from "../components/MessageThread";
import CancelBookingDialog from "../components/CancelBookingDialog";
import useGuestCancel from "../hooks/useGuestCancel";
import { bookingCalendarPath, checkoutPath, findBookingPath } from "../utils/paths";

// One booking by its number (/bookings/:bookingNumber, PLAN P4-1, P4-2): its
// guest or the host sees its page (the server answers no one else, invariant
// 10), with who is coming (P4-5) and their conversation under it (P4-4).
// Signed out, the guest signs in or has a link emailed to them. Its guest
// cancels it here, where the confirmation email sends them (#130), as on My
// bookings.

const pageNote = { padding: "80px 24px", textAlign: "center" };
const noticeStyle = {
  maxWidth: "620px",
  margin: "20px auto 0",
  backgroundColor: "rgba(231, 111, 81, 0.1)",
  borderLeft: "4px solid var(--accent)",
  color: "var(--accent)",
  padding: "16px",
  borderRadius: "var(--border-radius-sm)",
  fontSize: "15px",
  fontWeight: "600",
};

export default function BookingView({ onOpenAuth }) {
  const { bookingNumber } = useParams();
  const { authStatus, apiRequest, currentUser } = useAuth();
  // Who the page was loaded for (#137): signed in as someone else since (the
  // session ended in this tab, or another tab signed in or out), it is not
  // shown while this user's page loads.
  const viewer = currentUser?.id ?? null;
  // { phase: "loading" | "ready" | "missing" | "error", booking, yours, error,
  //   for: the booking number, viewer }
  const [page, setPage] = useState({ phase: "loading", for: null, viewer: null });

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
        if (current) setPage({ ...next, for: bookingNumber, viewer });
      });
    return () => {
      current = false;
    };
  }, [signedIn, load, bookingNumber, viewer]);

  const retry = () => {
    setPage({ phase: "loading", for: bookingNumber, viewer });
    load().then((next) => setPage({ ...next, for: bookingNumber, viewer }));
  };

  // What the guest's cancel did ({ for: bookingNumber, text, cancelled }), and
  // the page as it is now: cancelled, with the refund, or as it was if it was
  // not. If that page does not load, the one shown stays under the notice,
  // without its cancel button once the booking is cancelled. The guest pressed
  // cancel at the foot of the page: it scrolls up to the notice.
  const [notice, setNotice] = useState(null);
  const guestCancel = useGuestCancel(async (text, result, cancelled) => {
    const number = cancelled.bookingNumber;
    setNotice({ for: number, viewer, text, cancelled: Boolean(result?.ok) });
    window.scrollTo({ top: 0, behavior: "smooth" });
    const next = await load();
    if (next.phase !== "ready") return;
    setPage((current) => (current.for === number && current.viewer === viewer ? { ...next, for: number, viewer } : current));
  });
  const noticeShown = notice?.for === bookingNumber && notice.viewer === viewer ? notice : null;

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

  // The page of another booking number, or one loaded for someone else, is
  // not shown while this one loads.
  const { phase, booking, yours, error } = page.for === bookingNumber && page.viewer === viewer ? page : { phase: "loading" };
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
  const cancellable =
    yours &&
    booking.bookingStatus === "confirmed" &&
    booking.cancellation?.canCancel &&
    !noticeShown?.cancelled;
  return (
    <div className="container animate-fade-in" style={{ padding: "40px 24px 100px" }}>
      <Link to="/account" style={{ color: "var(--primary)", fontWeight: "600", fontSize: "15px" }}>
        ← My bookings
      </Link>
      {noticeShown && (
        <div role="status" style={noticeStyle}>
          {noticeShown.text}
        </div>
      )}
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
        {cancellable && (
          <button
            className="btn btn-danger"
            style={{ marginTop: "8px", width: "100%" }}
            onClick={() => guestCancel.start(booking)}
            disabled={guestCancel.busy}
          >
            {guestCancel.busy ? "Cancelling…" : "Cancel Reservation"}
          </button>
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
      <CancelBookingDialog cancelling={guestCancel.cancelling} onKeep={guestCancel.keep} onConfirm={guestCancel.confirm} />
    </div>
  );
}
