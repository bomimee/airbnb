import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useAuth } from "../context/contexts";
import { GOOGLE_RESULT_MESSAGE, googleSignInMessage, googleSignInPath, openerOnThisSite } from "../utils/googleSignIn";

// Where a Google sign-in ends (/signin/google#code=... or #error=..., PLAN
// P5-1). The fragment is taken out of the address at once. In the sign-in
// popup, the result goes to the tab that opened it and the popup closes; in a
// tab of its own (popups blocked), the code is traded here and the guest goes
// on to the home page.

const pageNote = { padding: "80px 24px", textAlign: "center" };

export default function GoogleSignIn({ onOpenAuth }) {
  const navigate = useNavigate();
  const { authStatus, finishGoogleSignIn } = useAuth();
  // Read once, before the address is cleaned: the code or the error, and
  // whether this is the popup.
  const [{ code, error, inPopup }] = useState(() => {
    const params = new URLSearchParams(window.location.hash.slice(1));
    return { code: params.get("code") || null, error: params.get("error"), inPopup: openerOnThisSite() };
  });
  // "working" | "handed-over" | "failed"
  const [phase, setPhase] = useState(inPopup ? "handed-over" : code ? "working" : "failed");
  const [message, setMessage] = useState(inPopup || code ? "" : googleSignInMessage(error));
  const started = useRef(false);

  // Once, even when React runs effects twice in development.
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (window.location.hash) navigate(googleSignInPath, { replace: true });
    if (inPopup) {
      window.opener.postMessage(
        code ? { type: GOOGLE_RESULT_MESSAGE, code } : { type: GOOGLE_RESULT_MESSAGE, error: error || "GOOGLE_FAILED" },
        window.location.origin,
      );
      window.close();
      return;
    }
    if (!code) return;
    finishGoogleSignIn(code).then((result) => {
      if (result.success) {
        navigate("/", { replace: true });
        return;
      }
      setMessage(result.message);
      setPhase("failed");
    });
  }, [code, error, inPopup, navigate, finishGoogleSignIn]);

  if (phase === "working") {
    return (
      <div className="container" style={pageNote}>
        <p style={{ color: "var(--gray-500)" }}>Signing you in with Google…</p>
      </div>
    );
  }

  if (phase === "handed-over") {
    return (
      <div className="container" style={pageNote}>
        <p style={{ color: "var(--gray-500)" }}>You can close this window.</p>
      </div>
    );
  }

  return (
    <div className="container" style={pageNote}>
      <h2 style={{ marginBottom: "12px" }}>Google sign-in did not finish</h2>
      <p role="alert" style={{ color: "var(--gray-500)", marginBottom: "24px" }}>
        {message}
      </p>
      <div style={{ display: "flex", gap: "12px", justifyContent: "center" }}>
        {authStatus === "signed-out" && (
          <button className="btn btn-primary" onClick={onOpenAuth}>
            Sign In
          </button>
        )}
        <Link className={authStatus === "signed-out" ? "btn btn-secondary" : "btn btn-primary"} to="/">
          Home
        </Link>
      </div>
    </div>
  );
}
