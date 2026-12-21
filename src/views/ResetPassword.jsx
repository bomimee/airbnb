import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useAuth } from "../context/contexts";
import { resetPasswordPath } from "../utils/paths";

// Choosing a new password (PLAN P5-3). Without a link the guest asks for one
// with their address; the emailed link opens /reset-password#<token>. Like the
// email confirmation link (VerifyEmail), the token is taken out of the address
// at once and kept in this tab until used, and it is used only when the guest
// sends the new password: a mail scanner that opens links does not spend it.
// The server checks the password (lib/passwords.js) and says what is wrong.

const LINK_TOKEN_KEY = "sentilow_reset_link";
const PASSWORD_MIN = 8;
const pageStyle = { padding: "64px 24px", maxWidth: "440px", margin: "0 auto" };
const labelStyle = { display: "flex", flexDirection: "column", gap: "6px", fontSize: "13px", color: "var(--gray-700)" };
const errorStyle = { color: "#b42318", fontSize: "14px" };
// The same fields as the booking lookup (FindBooking).
const fieldStyle = { width: "100%", padding: "12px 14px", border: "1px solid var(--gray-300)", borderRadius: "8px", fontSize: "15px" };

export default function ResetPassword() {
  const navigate = useNavigate();
  const { requestPasswordReset, resetPassword } = useAuth();
  // The link's token, read once: from the address, or kept from before a reload.
  const [linkToken] = useState(() => window.location.hash.slice(1) || sessionStorage.getItem(LINK_TOKEN_KEY) || "");
  // "ask" | "asked" | "choose" | "done" | "gone"
  const [phase, setPhase] = useState(linkToken ? "choose" : "ask");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const started = useRef(false);

  // Once, even when React runs effects twice in development.
  useEffect(() => {
    if (started.current || !linkToken) return;
    started.current = true;
    sessionStorage.setItem(LINK_TOKEN_KEY, linkToken);
    if (window.location.hash) navigate(resetPasswordPath, { replace: true });
  }, [linkToken, navigate]);

  const ask = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    const result = await requestPasswordReset(email);
    setBusy(false);
    if (!result.success) {
      setError(result.message);
      return;
    }
    setMessage(result.message);
    setPhase("asked");
  };

  const choose = async (event) => {
    event.preventDefault();
    setError("");
    if ([...password].length < PASSWORD_MIN) {
      setError(`Use at least ${PASSWORD_MIN} characters for your password.`);
      return;
    }
    if (password !== again) {
      setError("The two passwords are not the same.");
      return;
    }
    setBusy(true);
    const result = await resetPassword(linkToken, password);
    setBusy(false);
    if (result.success) {
      sessionStorage.removeItem(LINK_TOKEN_KEY);
      setPhase("done");
      return;
    }
    if (result.status === 410) {
      sessionStorage.removeItem(LINK_TOKEN_KEY);
      setPhase("gone");
      return;
    }
    setError(result.message);
  };

  if (phase === "done") {
    return (
      <div className="container" style={{ ...pageStyle, textAlign: "center" }}>
        <h2 style={{ marginBottom: "12px" }}>Your new password is set</h2>
        <p style={{ color: "var(--gray-500)", marginBottom: "24px" }}>
          You are signed in. Every other browser signed in to your account has been signed out.
        </p>
        <Link className="btn btn-primary" to="/">
          Find your stay
        </Link>
      </div>
    );
  }

  if (phase === "asked") {
    return (
      <div className="container" style={{ ...pageStyle, textAlign: "center" }}>
        <h2 style={{ marginBottom: "12px" }}>Check your email</h2>
        <p style={{ color: "var(--gray-500)" }}>{message}</p>
      </div>
    );
  }

  if (phase === "choose") {
    return (
      <div className="container" style={pageStyle}>
        <h2 style={{ marginBottom: "8px" }}>Choose a new password</h2>
        <p style={{ color: "var(--gray-500)", marginBottom: "24px", fontSize: "14px" }}>
          At least {PASSWORD_MIN} characters. A few words you will remember work well.
        </p>
        <form onSubmit={choose} style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
          <label style={labelStyle}>
            New password
            <input
              type="password"
              style={fieldStyle}
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </label>
          <label style={labelStyle}>
            The same password again
            <input
              type="password"
              style={fieldStyle}
              autoComplete="new-password"
              value={again}
              onChange={(e) => setAgain(e.target.value)}
              required
            />
          </label>
          {error && (
            <p role="alert" style={errorStyle}>
              {error}
            </p>
          )}
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? "Saving…" : "Set my new password"}
          </button>
        </form>
      </div>
    );
  }

  // No link, or a link that no longer works: ask for one.
  return (
    <div className="container" style={pageStyle}>
      <h2 style={{ marginBottom: "8px" }}>{phase === "gone" ? "This link no longer works" : "Forgot your password?"}</h2>
      <p style={{ color: "var(--gray-500)", marginBottom: "24px", fontSize: "14px" }}>
        {phase === "gone" ? "A link works once, for 30 minutes. " : ""}
        Enter the email address of your account and we will send you a link to choose a new password.
      </p>
      <form onSubmit={ask} style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
        <label style={labelStyle}>
          Email
          <input
            type="email"
            style={fieldStyle}
            autoComplete="email"
            placeholder="you@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
        </label>
        {error && (
          <p role="alert" style={errorStyle}>
            {error}
          </p>
        )}
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? "Sending…" : "Send me a link"}
        </button>
      </form>
    </div>
  );
}
