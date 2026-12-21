import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useAuth } from "../context/contexts";
import { apiFetch, errorOf } from "../api/client";
import { verifyEmailPath } from "../utils/paths";

// Where the link that confirms a guest's email address opens
// (/verify-email#<token>, PLAN P4-7). Like the booking link (BookingAccess),
// the token is taken out of the address at once and kept in this tab until
// used, and it is used only when the guest presses the button: a mail scanner
// that opens links does not spend it. Confirming does not sign in.

const LINK_TOKEN_KEY = "sentilow_verify_link";
const pageNote = { padding: "80px 24px", textAlign: "center" };

export default function VerifyEmail({ onOpenAuth }) {
  const navigate = useNavigate();
  const { authStatus, currentUser, refreshUser } = useAuth();
  // The link's token, read once: from the address, or kept from before a reload.
  const [linkToken] = useState(() => window.location.hash.slice(1) || sessionStorage.getItem(LINK_TOKEN_KEY) || "");
  // "link" | "confirming" | "done" | "gone" | "missing"
  const [phase, setPhase] = useState(linkToken ? "link" : "missing");
  const [error, setError] = useState("");
  const started = useRef(false);

  // Once, even when React runs effects twice in development.
  useEffect(() => {
    if (started.current || !linkToken) return;
    started.current = true;
    sessionStorage.setItem(LINK_TOKEN_KEY, linkToken);
    if (window.location.hash) navigate(verifyEmailPath, { replace: true });
  }, [linkToken, navigate]);

  const confirm = async () => {
    setPhase("confirming");
    setError("");
    const res = await apiFetch("/api/auth/verify-email", { method: "POST", body: { token: linkToken } });
    if (res.ok) {
      sessionStorage.removeItem(LINK_TOKEN_KEY);
      // The signed-in account (if any) as it is now, before saying whether it can book.
      await refreshUser();
      setPhase("done");
      return;
    }
    if (res.status === 410 || res.status === 400) {
      sessionStorage.removeItem(LINK_TOKEN_KEY);
      setPhase("gone");
      void refreshUser();
      return;
    }
    setError(errorOf(res, "Your email address could not be confirmed. Please try again."));
    setPhase("link");
  };

  const confirmedAlready = Boolean(currentUser?.email_verified_at);

  if (phase === "link" || phase === "confirming") {
    return (
      <div className="container" style={pageNote}>
        <h2 style={{ marginBottom: "12px" }}>Confirm your email address</h2>
        <p style={{ color: "var(--gray-500)", marginBottom: "24px" }}>
          Press the button to confirm that this email address is yours. You need to before booking a stay.
        </p>
        {error && (
          <p role="alert" style={{ color: "#b42318", marginBottom: "16px" }}>
            {error}
          </p>
        )}
        <button className="btn btn-primary" onClick={confirm} disabled={phase === "confirming"}>
          {phase === "confirming" ? "Confirming…" : "Confirm my email"}
        </button>
      </div>
    );
  }

  if (phase === "done" || confirmedAlready) {
    return (
      <div className="container" style={pageNote}>
        <h2 style={{ marginBottom: "12px" }}>Your email address is confirmed</h2>
        <p style={{ color: "var(--gray-500)", marginBottom: "24px" }}>
          {authStatus !== "signed-in"
            ? "Sign in to book your stay."
            : confirmedAlready
              ? "You can now book your stay."
              : `This tab is signed in as ${currentUser.email}, an account whose address is not confirmed yet. Sign in with the account you confirmed to book.`}
        </p>
        {authStatus === "signed-in" && confirmedAlready ? (
          <Link className="btn btn-primary" to="/">
            Find your stay
          </Link>
        ) : authStatus === "signed-in" ? null : (
          <button className="btn btn-primary" onClick={onOpenAuth}>
            Sign In
          </button>
        )}
      </div>
    );
  }

  // A link that was used, has expired, or is not one of ours; or no link.
  return (
    <div className="container" style={pageNote}>
      <h2 style={{ marginBottom: "12px" }}>{phase === "gone" ? "This link no longer works" : "No link to confirm"}</h2>
      <p style={{ color: "var(--gray-500)", marginBottom: "24px" }}>
        {phase === "gone" ? "A link works once, for 24 hours. " : ""}
        {authStatus === "signed-in"
          ? "Send yourself a new link with the button at the top of the page."
          : "Sign in, then send yourself a new link with the button at the top of the page."}
      </p>
      {authStatus !== "signed-in" && (
        <button className="btn btn-primary" onClick={onOpenAuth}>
          Sign In
        </button>
      )}
    </div>
  );
}
