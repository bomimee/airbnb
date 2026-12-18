import { useEffect, useState } from "react";
import { MailCheck } from "lucide-react";
import { useAuth } from "../context/contexts";
import { errorOf } from "../api/client";

// Shown at the top of every page to anyone signed in whose email address is
// not confirmed yet (PLAN P4-7): they cannot book until it is, hosts included.
// The button sends a new link (a few an hour).
export default function EmailConfirmBanner() {
  const { currentUser, apiRequest, refreshUser } = useAuth();
  // { userId, state: "idle" | "sending" | "sent" | "failed", text }, for the
  // account it was sent for (another sign-in starts again).
  const [sent, setSent] = useState({ userId: null, state: "idle", text: "" });
  const send = sent.userId === currentUser?.id ? sent : { state: "idle", text: "" };
  const unconfirmed = Boolean(currentUser && !currentUser.email_verified_at);

  // The email's link opens in another tab: coming back to this one checks
  // again, so the banner goes once the address is confirmed.
  useEffect(() => {
    if (!unconfirmed) return undefined;
    const onFocus = () => void refreshUser();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [unconfirmed, refreshUser]);

  if (!unconfirmed) return null;

  const sendLink = async () => {
    const userId = currentUser.id;
    const setSend = (next) => setSent({ userId, ...next });
    setSend({ state: "sending", text: "" });
    const res = await apiRequest("/api/auth/resend-verification", { method: "POST", body: {} });
    if (res.ok && res.data.alreadyVerified) {
      void refreshUser();
      return;
    }
    if (res.ok) {
      setSend({ state: "sent", text: res.data.message || "We have sent you a new link." });
      return;
    }
    setSend({ state: "failed", text: errorOf(res, "The link could not be sent. Please try again.") });
  };

  return (
    <div
      role="status"
      style={{
        backgroundColor: "#fff8e6",
        borderBottom: "1px solid #f3d48a",
        color: "var(--gray-700)",
        fontSize: "14px",
      }}
    >
      <div
        className="container"
        style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap", padding: "12px 24px" }}
      >
        <MailCheck size={18} style={{ color: "var(--secondary)", flexShrink: 0 }} />
        <span style={{ flex: "1 1 320px" }}>
          {send.state === "sent" || send.state === "failed" ? (
            send.text
          ) : (
            <>
              Please confirm your email address, <strong>{currentUser.email}</strong>, to book a stay. Open the link we
              sent you.
            </>
          )}
        </span>
        <button
          className="btn btn-secondary"
          style={{ padding: "6px 14px", fontSize: "13px" }}
          onClick={sendLink}
          disabled={send.state === "sending"}
        >
          {send.state === "sending" ? "Sending…" : send.state === "sent" ? "Send another link" : "Send a new link"}
        </button>
      </div>
    </div>
  );
}
