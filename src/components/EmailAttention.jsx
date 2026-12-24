import { useEffect, useState } from "react";
import { MailWarning, RefreshCw } from "lucide-react";
import { useAuth } from "../context/contexts";
import { EMAIL_KIND_NAMES } from "../utils/emailKinds";

// Booking emails the site could not send (PLAN P4-3, #88): ones that failed
// for good, with a button to send them again, and ones waiting to be tried
// again. Host only (HostDashboard). `reloadKey` changes after a cancel.

const warningBox = {
  padding: "12px 14px",
  borderRadius: "12px",
  fontSize: "13px",
  marginBottom: "12px",
  backgroundColor: "rgba(231, 111, 81, 0.12)",
  color: "var(--accent)",
  border: "1px solid rgba(231, 111, 81, 0.25)",
};
const okBox = { ...warningBox, backgroundColor: "rgba(19, 46, 39, 0.08)", color: "var(--primary)", border: "1px solid rgba(19, 46, 39, 0.15)" };
const smallButton = { padding: "4px 10px", fontSize: "12px", borderRadius: "6px", display: "inline-flex", alignItems: "center", gap: "6px" };
const formatTime = (value) => (value ? new Date(value).toLocaleString() : "");

export default function EmailAttention({ reloadKey = 0 }) {
  const { apiRequest } = useAuth();
  const [emails, setEmails] = useState([]);
  const [reloads, setReloads] = useState(0);
  const [busy, setBusy] = useState(null); // the email id being sent again
  const [message, setMessage] = useState(null); // { kind: "ok" | "error", text }

  useEffect(() => {
    let current = true;
    apiRequest("/api/email-outbox/attention").then((res) => {
      if (current && res.ok) setEmails(res.data.emails || []);
    });
    return () => {
      current = false;
    };
  }, [apiRequest, reloadKey, reloads]);

  const retry = async (email) => {
    setBusy(email.id);
    setMessage(null);
    const res = await apiRequest(`/api/email-outbox/${email.id}/retry`, { method: "POST", body: {} });
    setBusy(null);
    setMessage(
      res.ok
        ? { kind: "ok", text: `${email.bookingNumber ?? "예약 없음"}: ${EMAIL_KIND_NAMES[email.kind] || email.kind}을(를) 다시 보내는 중입니다. 잠시 뒤 이 목록에서 사라지면 보냈거나(취소된 예약의 확정 메일은) 건너뛴 것입니다.` }
        : { kind: "error", text: `다시 보내지 못했습니다: ${res.data.error || "서버에 연결하지 못했습니다."}` },
    );
    // The send runs after the answer: look again once it has had a moment.
    setTimeout(() => setReloads((n) => n + 1), 1500);
  };

  if (emails.length === 0 && !message) return null;
  return (
    <div style={{ marginBottom: "24px" }}>
      {message && (
        <div role="status" style={message.kind === "ok" ? okBox : warningBox}>
          {message.text}
        </div>
      )}
      {emails.length > 0 && (
        <div style={warningBox} role="alert">
          <strong style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "6px" }}>
            <MailWarning size={16} /> 보내지 못한 메일 (최근 90일)
          </strong>
          <ul style={{ margin: 0, paddingLeft: "20px", display: "flex", flexDirection: "column", gap: "6px" }}>
            {emails.map((email) => (
              <li key={email.id}>
                {/* A payment email to the host may name no booking (a dispute, #91). */}
                {email.bookingNumber ? `예약 ${email.bookingNumber}` : "예약 없음"} · {EMAIL_KIND_NAMES[email.kind] || email.kind} →{" "}
                {email.recipient}
                {email.toHost ? " (호스트)" : ""}
                {email.bookingStatus === "cancelled" ? " · 예약 취소됨" : ""} ·{" "}
                {email.status === "failed" ? `실패 (${email.attempts}번 시도)` : `다시 시도 예정 ${formatTime(email.nextAttemptAt)}`}
                {email.lastError ? <span style={{ color: "var(--gray-700)" }}> — {email.lastError}</span> : null}
                <span style={{ color: "var(--gray-500)" }}> · {formatTime(email.createdAt)}</span>{" "}
                {email.status === "failed" && (
                  <button className="btn btn-secondary" style={smallButton} disabled={busy !== null} onClick={() => retry(email)}>
                    <RefreshCw size={12} /> {busy === email.id ? "보내는 중…" : "다시 보내기"}
                  </button>
                )}
              </li>
            ))}
          </ul>
          <div style={{ marginTop: "6px" }}>
            실패가 계속되면 Resend 대시보드에서 발신 도메인 인증과 API 키를 확인하세요. 게스트에게는 실패를 알리지 않습니다. 취소된
            예약의 확정 메일과 새 예약 알림은 다시 보내도 보내지 않고 건너뜁니다.
          </div>
        </div>
      )}
    </div>
  );
}
