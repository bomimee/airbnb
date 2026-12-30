import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";
import { useAuth } from "../context/contexts";
import useDialog from "../hooks/useDialog";
import { googleSignInUrl } from "../utils/googleSignIn";
import { resetPasswordPath } from "../utils/paths";
import { X } from "lucide-react";

export default function AuthModal({ isOpen, onClose }) {
  const { login, register, currentUser, googleError, clearGoogleError } = useAuth();
  const navigate = useNavigate();
  const [mode, setMode] = useState("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  // After signing up: { email, sent }, shown until closed (PLAN P4-7).
  const [registeredAs, setRegisteredAs] = useState(null);
  // While the Google popup is being sent to Google: one sign-in per press.
  const [googleStarting, setGoogleStarting] = useState(false);

  // A Google sign-in that failed while this window was closed is not news
  // when it opens again.
  useEffect(() => {
    if (isOpen) clearGoogleError();
  }, [isOpen, clearGoogleError]);

  // Google sign-in finishes in its popup, which hands the token to this tab
  // (AuthProvider). Close once this tab is signed in, unless it has just
  // signed up and says to confirm the address.
  useEffect(() => {
    if (isOpen && currentUser && !registeredAs) onClose();
  }, [isOpen, currentUser, registeredAs, onClose]);

  const close = () => {
    setRegisteredAs(null);
    clearGoogleError();
    onClose();
  };

  const dialog = useDialog(isOpen, close);

  // A forgotten password is reset on its own page (PLAN P5-3).
  const forgotPassword = () => {
    close();
    navigate(resetPasswordPath);
  };

  if (!isOpen) return null;

  // A Google sign-in that did not finish says why here (AuthProvider).
  const shownError = error || googleError;

  // Google sign-in ends on /signin/google with a one-time code that only this
  // browser's secret trades for the token (PLAN P5-1). The popup opens at once
  // (a popup opened after waiting may be blocked) and goes to Google once the
  // secret is ready. Not "noopener": the popup must reach this tab
  // (window.opener) to sign it in. If popups are blocked, sign in in this tab.
  const startGoogleOAuth = async () => {
    if (googleStarting) return;
    setGoogleStarting(true);
    setError("");
    clearGoogleError();
    const popup = window.open("", "sentilow-google-sign-in", "width=500,height=700");
    let oauthUrl;
    try {
      oauthUrl = await googleSignInUrl();
    } catch {
      popup?.close();
      setError("Google sign-in is not available in this browser.");
      setGoogleStarting(false);
      return;
    }
    if (popup) popup.location.href = oauthUrl;
    else window.location.assign(oauthUrl);
    setGoogleStarting(false);
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setError("");
    clearGoogleError();
    setLoading(true);

    try {
      if (mode === "login") {
        const result = await login(email, password);
        if (!result.success) {
          setError(result.message || "Login failed.");
          setLoading(false);
          return;
        }
      } else {
        const result = await register(name, email, password);
        if (!result.success) {
          setError(result.message || "Registration failed.");
          setLoading(false);
          return;
        }
        setRegisteredAs({ email, sent: Boolean(result.verificationEmailSent) });
        return;
      }

      onClose();
    } catch (err) {
      setError("Authentication failed. Please try again.");
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  return createPortal(
    <div
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        width: "100%",
        height: "100%",
        backgroundColor: "rgba(19, 46, 39, 0.4)",
        backdropFilter: "blur(6px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000,
        padding: "20px",
      }}
    >
      <div
        className="card animate-fade-in"
        ref={dialog}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={registeredAs ? "Confirm your email" : "Sign in or create an account"}
        style={{
          width: "100%",
          maxWidth: "420px",
          position: "relative",
          boxShadow: "var(--shadow-lg)",
          backgroundColor: "var(--neutral-white)",
          padding: "36px 28px",
        }}
      >
        <button
          onClick={close}
          aria-label="Close"
          style={{
            position: "absolute",
            top: 16,
            right: 16,
            border: "none",
            background: "transparent",
            cursor: "pointer",
          }}
        >
          <X size={18} />
        </button>

        {registeredAs ? (
          <div style={{ textAlign: "center" }}>
            <h3 style={{ fontSize: "22px", color: "var(--primary)", marginBottom: "12px" }}>Confirm your email</h3>
            <p style={{ color: "var(--gray-600)", fontSize: "14px", lineHeight: 1.6, marginBottom: "20px" }}>
              {registeredAs.sent ? (
                <>
                  Your account is ready. We are sending a link to <strong>{registeredAs.email}</strong>. Open it to
                  confirm your address: you need to before booking a stay. The link works for 24 hours. Nothing after a
                  few minutes? Check your spam folder, or send a new link from the top of the page.
                </>
              ) : (
                "Your account is ready, but we could not send the email that confirms your address. You need to confirm it before booking: send yourself a link from the top of the page later."
              )}
            </p>
            <button className="btn btn-primary" style={{ padding: "12px 28px" }} onClick={close}>
              OK
            </button>
          </div>
        ) : (
        <>
        <div style={{ textAlign: "center", marginBottom: "18px" }}>
          <h3
            style={{
              fontSize: "22px",
              color: "var(--primary)",
              marginBottom: "6px",
            }}
          >
            {mode === "login" ? "Sign in" : "Create account"}
          </h3>
          <p style={{ color: "var(--gray-500)", fontSize: "13px" }}>
            {mode === "login"
              ? "Use your account to sign in, or continue with Google."
              : "Create an account to book your stay."}
          </p>
        </div>

        <form
          onSubmit={handleSubmit}
          style={{ display: "flex", gap: "12px", flexDirection: "column" }}
        >
          <div
            style={{
              display: "grid",
              gridTemplateRows: "auto auto",
              gap: "12px",
            }}
          >
            {mode === "register" && (
              <label
                style={{
                  display: "grid",
                  gridTemplateColumns: "80px 1fr",
                  alignItems: "center",
                  fontSize: "13px",
                  color: "var(--gray-700)",
                }}
              >
                <span>Name</span>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="form-control"
                  placeholder="Your name"
                  autoComplete="name"
                  required
                />
              </label>
            )}
            <label
              style={{
                display: "grid",
                gridTemplateColumns: "80px 1fr",
                alignItems: "center",
                fontSize: "13px",
                color: "var(--gray-700)",
              }}
            >
              <span>Email</span>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="form-control"
                placeholder="you@example.com"
                required
              />
            </label>

            <label
              style={{
                display: "grid",
                gridTemplateColumns: "80px 1fr",
                alignItems: "center",
                fontSize: "13px",
                color: "var(--gray-700)",
              }}
            >
              <span>Password</span>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="form-control"
                placeholder={mode === "register" ? "At least 8 characters" : "Password"}
                autoComplete={mode === "register" ? "new-password" : "current-password"}
                minLength={mode === "register" ? 8 : undefined}
                required
              />
            </label>
          </div>
          {mode === "login" && (
            <button
              type="button"
              className="btn btn-text"
              onClick={forgotPassword}
              style={{ alignSelf: "flex-end", padding: "0", fontSize: "13px" }}
            >
              Forgot your password?
            </button>
          )}

          {shownError && (
            <div
              role="alert"
              style={{
                color: "var(--accent)",
                backgroundColor: "rgba(231, 111, 81, 0.12)",
                padding: "10px 12px",
                borderRadius: "10px",
                fontSize: "13px",
              }}
            >
              {shownError}
            </div>
          )}

          <button
            type="submit"
            className="btn btn-primary"
            style={{ padding: "12px", fontSize: "15px" }}
            disabled={loading}
          >
            {loading
              ? mode === "login"
                ? "Signing in..."
                : "Creating account..."
              : mode === "login"
                ? "Sign In"
                : "Register"}
          </button>

          <button
            type="button"
            className="btn btn-secondary"
            onClick={startGoogleOAuth}
            disabled={googleStarting}
            style={{ padding: "12px", fontSize: "15px" }}
          >
            Continue with Google
          </button>

          <button
            type="button"
            className="btn btn-text"
            onClick={() => setMode(mode === "login" ? "register" : "login")}
            style={{ padding: "10px", fontSize: "14px" }}
          >
            {mode === "login"
              ? "Create an account"
              : "Already have an account? Sign in"}
          </button>
        </form>
        </>
        )}
      </div>
    </div>,
    document.body,
  );
}
