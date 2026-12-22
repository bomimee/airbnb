import { useEffect, useState } from "react";
import { Link } from "react-router";
import { MessageCircle } from "lucide-react";
import { useAuth } from "../context/contexts";
import { bookingPath } from "../utils/paths";
import { formatVillaDate } from "../utils/villaHelpers";

// The host's inbox (PLAN P4-4): each booking with messages, unread guest
// messages first and counted. A row opens the booking page at its
// conversation, where the host reads and replies. Host only (HostDashboard).

const POLL_MS = 60_000;
const SHOWN = 8;

const badge = {
  minWidth: "22px",
  padding: "2px 8px",
  borderRadius: "999px",
  background: "var(--accent)",
  color: "#fff",
  fontSize: "12px",
  fontWeight: 700,
  textAlign: "center",
};
const timeText = (moment) => new Date(moment).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export default function MessageInbox() {
  const { apiRequest } = useAuth();
  const [inbox, setInbox] = useState(null); // { conversations, unread }
  const [error, setError] = useState(null);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    let current = true;
    const load = () =>
      apiRequest("/api/messages/inbox").then((res) => {
        if (!current) return;
        if (res.ok) {
          setInbox(res.data);
          setError(null);
        } else setError(res.data.error || "메시지를 불러오지 못했습니다.");
      });
    Promise.resolve().then(load);
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") load();
    }, POLL_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [apiRequest]);

  const conversations = inbox?.conversations ?? [];
  const shown = showAll ? conversations : conversations.slice(0, SHOWN);
  return (
    <div className="card" style={{ padding: "24px 28px", marginBottom: "24px" }}>
      <h3 style={{ fontSize: "18px", display: "flex", alignItems: "center", gap: "8px", marginBottom: "6px" }}>
        <MessageCircle size={18} style={{ color: "var(--secondary)" }} /> 게스트 메시지
        {inbox?.unread > 0 && <span style={badge}>읽지 않음 {inbox.unread}</span>}
      </h3>
      <p style={{ fontSize: "13px", color: "var(--gray-500)", marginBottom: "14px" }}>
        누르면 예약 페이지의 대화로 갑니다. 거기서 읽고 답하며, 저장 답변을 골라 넣을 수 있습니다. 새 메시지는 상대가 5분 안에 읽지 않으면
        메일로도 알립니다(메일 설정이 있을 때).
      </p>
      {error && <p style={{ fontSize: "13px", color: "var(--accent)" }}>{error}</p>}
      {inbox && conversations.length === 0 && (
        <p style={{ fontSize: "14px", color: "var(--gray-500)" }}>아직 메시지가 없습니다. 게스트가 예약 페이지에서 보내면 여기에 보입니다.</p>
      )}
      {shown.length > 0 && (
        <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column" }}>
          {shown.map((c) => (
            <li key={c.bookingId} style={{ borderTop: "1px solid var(--gray-200)" }}>
              <Link
                to={`${bookingPath(c.bookingNumber)}#messages`}
                style={{ display: "flex", gap: "12px", alignItems: "center", padding: "12px 4px", color: "inherit", textDecoration: "none" }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: "14px", fontWeight: c.unread > 0 ? 700 : 600 }}>
                    {c.guestName} · {c.villaName} · {formatVillaDate(c.checkInDate)} ~ {formatVillaDate(c.checkOutDate)}
                    {c.bookingStatus === "cancelled" && <span style={{ color: "var(--gray-500)", fontWeight: 400 }}> · 취소된 예약</span>}
                  </div>
                  <div
                    style={{
                      fontSize: "13px",
                      color: c.unread > 0 ? "var(--gray-800, #333)" : "var(--gray-500)",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {c.lastMessage.from === "guest" ? "게스트" : "호스트"}: {c.lastMessage.body}
                  </div>
                  <div style={{ fontSize: "12px", color: "var(--gray-500)" }}>
                    예약 {c.bookingNumber} · {timeText(c.lastMessage.createdAt)} · 메시지 {c.total}개
                  </div>
                </div>
                {c.unread > 0 && <span style={badge}>{c.unread}</span>}
              </Link>
            </li>
          ))}
        </ul>
      )}
      {conversations.length > SHOWN && (
        <button className="btn btn-secondary" style={{ marginTop: "10px", padding: "6px 12px", fontSize: "13px" }} onClick={() => setShowAll((v) => !v)}>
          {showAll ? "접기" : `모두 보기 (${conversations.length})`}
        </button>
      )}
    </div>
  );
}
