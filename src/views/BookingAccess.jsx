import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useAuth } from "../context/contexts";
import { apiFetch, errorOf } from "../api/client";
import BookingDetails from "../components/BookingDetails";
import { bookingAccessPath, bookingPath, findBookingPath } from "../utils/paths";

// Where an emailed booking link opens (/bookings/access#<token>, PLAN P4-2).
// The link works once. It is taken out of the address at once (kept in this
// tab's sessionStorage until used), so it is not left in the history, and it
// is used only when the guest presses "Open": a mail scanner that opens links
// does not spend it. Using it gives a view token that shows the booking again
// for an hour in this tab. It does not sign in: paying or cancelling needs the
// guest's account.

const VIEW_TOKEN_KEY = "sentilow_booking_view";
const LINK_TOKEN_KEY = "sentilow_booking_link";
const pageNote = { padding: "80px 24px", textAlign: "center" };

// The page as the stored view token shows it.
const viewWithStoredToken = async () => {
  const viewToken = sessionStorage.getItem(VIEW_TOKEN_KEY);
  if (!viewToken) return { phase: "expired" };
  const res = await apiFetch("/api/booking-view", { token: viewToken });
  if (res.ok) return { phase: "ready", booking: res.data.booking };
  if (res.status === 401 || res.status === 404) {
    sessionStorage.removeItem(VIEW_TOKEN_KEY);
    return { phase: "expired" };
  }
  return { phase: "error", error: errorOf(res, "Your booking could not be loaded.") };
};

// Uses the link. A link that does not work says so, and the view this tab
// held is forgotten: a reload shows no other booking.
const openLink = async (linkToken) => {
  const res = await apiFetch("/api/booking-access", { method: "POST", body: { token: linkToken } });
  if (res.ok) {
    sessionStorage.removeItem(LINK_TOKEN_KEY);
    sessionStorage.setItem(VIEW_TOKEN_KEY, res.data.viewToken);
    return { phase: "ready", booking: res.data.booking };
  }
  if (res.status === 410 || res.status === 400) {
    sessionStorage.removeItem(LINK_TOKEN_KEY);
    sessionStorage.removeItem(VIEW_TOKEN_KEY);
    return { phase: "gone", error: errorOf(res, "This link has expired or has been used.") };
  }
  return { phase: "link", error: errorOf(res, "Your booking could not be opened. Please try again.") };
};

export default function BookingAccess({ onOpenAuth }) {
  const navigate = useNavigate();
  const { authStatus } = useAuth();
  // The link's token, read once: from the address, or kept from before a reload.
  const [linkToken] = useState(() => window.location.hash.slice(1) || sessionStorage.getItem(LINK_TOKEN_KEY) || "");
  // { phase: "link" | "opening" | "loading" | "ready" | "gone" | "expired" | "error", booking, error }
  const [page, setPage] = useState(() => (linkToken ? { phase: "link" } : { phase: "loading" }));
  const started = useRef(false);

  // Once, even when React runs effects twice in development.
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (linkToken) {
      sessionStorage.setItem(LINK_TOKEN_KEY, linkToken);
      if (window.location.hash) navigate(bookingAccessPath, { replace: true });
      return;
    }
    Promise.resolve().then(viewWithStoredToken).then(setPage);
  }, [linkToken, navigate]);

  const open = () => {
    setPage({ phase: "opening" });
    openLink(linkToken).then(setPage);
  };
  const retry = () => {
    setPage({ phase: "loading" });
    viewWithStoredToken().then(setPage);
  };

  if (page.phase === "link" || page.phase === "opening") {
    return (
      <div className="container" style={pageNote}>
        <h2 style={{ marginBottom: "12px" }}>Your booking</h2>
        <p style={{ color: "var(--gray-500)", marginBottom: "24px" }}>
          This link opens your booking once. For your privacy, the booking stays open in this tab for an hour.
        </p>
        {page.error && (
          <p role="alert" style={{ color: "#b42318", marginBottom: "16px" }}>
            {page.error}
          </p>
        )}
        <button className="btn btn-primary" onClick={open} disabled={page.phase === "opening"}>
          {page.phase === "opening" ? "Opening…" : "Open my booking"}
        </button>
      </div>
    );
  }
  if (page.phase === "loading") {
    return (
      <div className="container" style={pageNote}>
        <p>Opening your booking…</p>
      </div>
    );
  }
  if (page.phase !== "ready") {
    const title = { gone: "This link no longer works", expired: "This page has expired", error: "Something went wrong" }[page.phase];
    const text =
      page.phase === "expired" ? "A booking opened from an email link is shown for an hour. Ask for a new link to see it again." : page.error;
    return (
      <div className="container" style={pageNote}>
        <h2 style={{ marginBottom: "12px" }}>{title}</h2>
        <p style={{ color: "var(--gray-500)", marginBottom: "24px" }}>{text}</p>
        {page.phase === "error" ? (
          <button className="btn btn-primary" onClick={retry}>
            Try again
          </button>
        ) : (
          <Link className="btn btn-primary" to={findBookingPath()}>
            Get a new link
          </Link>
        )}
      </div>
    );
  }

  const { booking } = page;
  return (
    <div className="container animate-fade-in" style={{ padding: "40px 24px 100px" }}>
      <BookingDetails booking={booking}>
        <div style={{ paddingTop: "16px", borderTop: "1px solid var(--gray-200)", fontSize: "14px", color: "var(--gray-600)" }}>
          {authStatus === "signed-in" ? (
            <p>
              To pay for or cancel this booking, or to message your host, open it from{" "}
              <Link to={bookingPath(booking.bookingNumber)}>your account</Link>.
            </p>
          ) : (
            <>
              <p style={{ marginBottom: "12px" }}>
                To pay for or cancel this booking, or to message your host, sign in with the account you booked with.
              </p>
              <button className="btn btn-secondary" onClick={onOpenAuth}>
                Sign In
              </button>
            </>
          )}
        </div>
      </BookingDetails>
    </div>
  );
}
