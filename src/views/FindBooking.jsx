import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import { apiFetch, errorOf } from "../api/client";

// Finding a booking without signing in (/bookings/find, PLAN P4-2): the
// booking number and the guest's email. The server emails a link to the
// booking when both match, and answers the same when they do not, so this
// page never says whether a booking was found.

const field = {
  width: "100%",
  padding: "12px 14px",
  border: "1px solid var(--gray-300)",
  borderRadius: "8px",
  fontSize: "15px",
  marginTop: "6px",
};

export default function FindBooking() {
  const [searchParams] = useSearchParams();
  const [bookingNumber, setBookingNumber] = useState(() => searchParams.get("number") ?? "");
  const [email, setEmail] = useState("");
  // { phase: "form" | "sending" | "sent", message, error }
  const [state, setState] = useState({ phase: "form" });

  const submit = async (event) => {
    event.preventDefault();
    setState({ phase: "sending" });
    const res = await apiFetch("/api/booking-lookup", { method: "POST", body: { bookingNumber, email } });
    if (res.ok) {
      setState({ phase: "sent", message: res.data.message });
      return;
    }
    setState({ phase: "form", error: errorOf(res, "Could not look up the booking. Please try again.") });
  };

  return (
    <div className="container animate-fade-in" style={{ padding: "60px 24px 100px" }}>
      <div className="card" style={{ maxWidth: "460px", margin: "0 auto", padding: "32px" }}>
        <h2 style={{ fontSize: "24px", marginBottom: "8px" }}>Find your booking</h2>
        {state.phase === "sent" ? (
          <>
            <p style={{ lineHeight: 1.6, marginBottom: "16px" }}>{state.message}</p>
            <p style={{ color: "var(--gray-500)", fontSize: "14px", lineHeight: 1.6 }}>
              No email after a few minutes? Check your spam folder, and that the booking number and email are the ones
              you booked with. We only send it to an email address that has been confirmed: if you have not confirmed
              yours, sign in and use the link at the top of the page.
            </p>
            <button className="btn btn-secondary" style={{ marginTop: "20px" }} onClick={() => setState({ phase: "form" })}>
              Try again
            </button>
          </>
        ) : (
          <form onSubmit={submit}>
            <p style={{ color: "var(--gray-500)", fontSize: "14px", lineHeight: 1.6, marginBottom: "20px" }}>
              Enter your booking number and the email address you booked with. We will email you a link to your booking.
            </p>
            <label style={{ display: "block", fontWeight: "600", fontSize: "14px", marginBottom: "16px" }}>
              Booking number
              <input
                style={field}
                value={bookingNumber}
                onChange={(e) => setBookingNumber(e.target.value)}
                placeholder="BK-..."
                autoComplete="off"
                maxLength={50}
                required
              />
            </label>
            <label style={{ display: "block", fontWeight: "600", fontSize: "14px", marginBottom: "20px" }}>
              Email
              <input
                style={field}
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="email"
                maxLength={254}
                required
              />
            </label>
            {state.error && (
              <p role="alert" style={{ color: "#b42318", fontSize: "14px", marginBottom: "16px" }}>
                {state.error}
              </p>
            )}
            <button className="btn btn-primary" style={{ width: "100%" }} disabled={state.phase === "sending"}>
              {state.phase === "sending" ? "Sending…" : "Email me a link"}
            </button>
            <p style={{ marginTop: "20px", fontSize: "14px", textAlign: "center" }}>
              Have an account? <Link to="/account">Sign in to see your bookings</Link>
            </p>
          </form>
        )}
      </div>
    </div>
  );
}
