import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { MessageCircle, Send } from "lucide-react";
import { useAuth, useBookings } from "../context/contexts";
import { errorOf } from "../api/client";

// A booking's conversation between its guest and the host (PLAN P4-4), on the
// booking page. Only those two sides get it from the server. The other side's
// messages are marked read once they are in front of the reader (the end of
// the conversation on screen, in a focused window); the other side is emailed
// a few minutes after a message unless it was read by then. `hostView`: the host is looking,
// who can put a saved reply into the message. Words for the guest are in
// English; the host's own controls are in Korean, as the host screens are.

const POLL_MS = 30_000;

const card = { maxWidth: "620px", margin: "24px auto 0", padding: "28px 32px" };
const muted = { color: "var(--gray-500)", fontSize: "13px" };
const bubble = (mine) => ({
  maxWidth: "85%",
  alignSelf: mine ? "flex-end" : "flex-start",
  background: mine ? "var(--primary)" : "var(--gray-100, #f2f2f2)",
  color: mine ? "#fff" : "inherit",
  borderRadius: mine ? "14px 14px 4px 14px" : "14px 14px 14px 4px",
  padding: "10px 14px",
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
  fontSize: "14.5px",
  lineHeight: 1.5,
});

// In the reader's own time zone, worded in English as the rest of the page.
const timeText = (moment) => new Date(moment).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
const characters = (text) => [...text].length;
// A saved reply's "[fill this in]" left in the message.
const PLACEHOLDER = /\[[^\]\n]{1,60}\]/;

export default function MessageThread({ bookingId, hostView = false }) {
  const { apiRequest } = useAuth();
  const { reloadBookings } = useBookings();
  const [thread, setThread] = useState(null); // { messages, you, maxLength }
  const [loadError, setLoadError] = useState(null);
  const [freshIds, setFreshIds] = useState(() => new Set()); // unread when opened
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState(null);
  const [replies, setReplies] = useState([]);
  const [onScreen, setOnScreen] = useState(false); // the newest messages are in view
  const [attentive, setAttentive] = useState(() => document.visibilityState === "visible" && document.hasFocus());
  const box = useRef(null);
  const end = useRef(null);
  const scrolled = useRef(false);
  const marked = useRef(new Set()); // ids already sent as read

  const load = useCallback(async () => {
    const res = await apiRequest(`/api/bookings/${bookingId}/messages`);
    if (!res.ok) {
      setLoadError(errorOf(res, "The messages could not be loaded."));
      return;
    }
    setLoadError(null);
    setThread(res.data);
    const unread = res.data.messages.filter((m) => m.from !== res.data.you && !m.readAt);
    if (unread.length > 0) setFreshIds((ids) => new Set([...ids, ...unread.map((m) => m.id)]));
  }, [apiRequest, bookingId]);

  useEffect(() => {
    let current = true;
    const tick = () => {
      if (current && document.visibilityState === "visible") load();
    };
    Promise.resolve().then(load);
    const timer = setInterval(tick, POLL_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [load]);

  useEffect(() => {
    if (!hostView) return undefined;
    let current = true;
    apiRequest("/api/message-templates").then((res) => {
      if (current && res.ok) setReplies(res.data.templates || []);
    });
    return () => {
      current = false;
    };
  }, [apiRequest, hostView]);

  // Whether the reader is looking: this tab shown and its window focused.
  useEffect(() => {
    const update = () => setAttentive(document.visibilityState === "visible" && document.hasFocus());
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);

  // Whether the end of the conversation (its newest messages) is on screen.
  const loaded = thread !== null;
  useEffect(() => {
    const sentinel = end.current;
    if (!loaded || !sentinel || typeof IntersectionObserver === "undefined") return undefined;
    const observer = new IntersectionObserver(([entry]) => setOnScreen(entry.isIntersecting));
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [loaded]);

  // The other side's unread messages, once they are in front of the reader,
  // are read: only the ones shown. A page left open in the background, or
  // scrolled above the conversation, marks nothing, so their email still goes.
  // The guest's booking list then loads again: its count of new messages from
  // the host (My bookings, the payment page, PLAN #92) leaves these out.
  const unreadKey = thread
    ? thread.messages
        .filter((m) => m.from !== thread.you && !m.readAt)
        .map((m) => m.id)
        .join(",")
    : "";
  const guestReads = thread?.you === "guest";
  useEffect(() => {
    if (!onScreen || !attentive || !unreadKey) return;
    const ids = unreadKey
      .split(",")
      .map(Number)
      .filter((id) => !marked.current.has(id));
    if (ids.length === 0) return;
    ids.forEach((id) => marked.current.add(id));
    apiRequest(`/api/bookings/${bookingId}/messages/read`, { method: "POST", body: { ids } }).then((res) => {
      if (res.ok && guestReads) void reloadBookings();
    });
  }, [onScreen, attentive, unreadKey, apiRequest, bookingId, guestReads, reloadBookings]);

  // An emailed link ends in #messages: bring the conversation into view once.
  useEffect(() => {
    if (thread && !scrolled.current && window.location.hash === "#messages") {
      scrolled.current = true;
      box.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [thread]);

  const maxLength = thread?.maxLength ?? 2000;
  const length = characters(draft.trim());
  const canSend = !sending && length >= 1 && length <= maxLength;

  const send = async () => {
    if (!canSend) return;
    setSending(true);
    setSendError(null);
    const res = await apiRequest(`/api/bookings/${bookingId}/messages`, { method: "POST", body: { body: draft } });
    setSending(false);
    if (!res.ok) {
      setSendError(errorOf(res, "Your message could not be sent. Please try again."));
      return;
    }
    setDraft("");
    setThread((t) => (t ? { ...t, messages: [...t.messages, res.data.message] } : t));
  };

  const putReply = (id) => {
    const reply = replies.find((r) => String(r.id) === id);
    if (!reply) return;
    setDraft((d) => (d.trim() ? `${d.trimEnd()}\n\n${reply.body}` : reply.body));
  };

  const you = thread?.you;
  const labelOf = (m) => (m.from === you ? "You" : m.from === "host" ? "Host" : "Guest");
  return (
    <div className="card" style={card} id="messages" ref={box}>
      <h3 style={{ fontSize: "18px", marginBottom: "4px", display: "flex", alignItems: "center", gap: "8px", color: "var(--primary)" }}>
        <MessageCircle size={18} /> Messages
      </h3>
      <p style={{ ...muted, marginBottom: "16px" }}>
        {hostView ? "Your conversation with the guest of this booking." : "Your conversation with the host about this booking."}
      </p>

      {loadError && !thread && <p style={{ color: "var(--accent)", fontSize: "14px" }}>{loadError}</p>}
      {thread && thread.messages.length === 0 && (
        <p style={{ ...muted, marginBottom: "16px" }}>
          {hostView ? "No messages yet." : "No messages yet. Ask your host anything about your stay."}
        </p>
      )}
      {thread && thread.messages.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: "12px", marginBottom: "20px" }}>
          {thread.messages.map((m) => {
            const mine = m.from === you;
            return (
              <div key={m.id} style={{ display: "flex", flexDirection: "column", alignItems: mine ? "flex-end" : "flex-start" }}>
                <div style={{ ...muted, fontSize: "12px", marginBottom: "3px" }}>
                  {labelOf(m)} · {timeText(m.createdAt)}
                  {!mine && freshIds.has(m.id) && <strong style={{ color: "var(--secondary)", marginLeft: "6px" }}>New</strong>}
                </div>
                <div style={bubble(mine)}>{m.body}</div>
                {mine && m.readAt && <div style={{ ...muted, fontSize: "11.5px", marginTop: "2px" }}>Seen</div>}
              </div>
            );
          })}
        </div>
      )}

      {/* On screen: the newest messages are in view (marked read then). */}
      <div ref={end} aria-hidden="true" />

      {thread && (
        <div>
          {hostView && (
            <div style={{ display: "flex", gap: "8px", alignItems: "center", marginBottom: "8px", flexWrap: "wrap" }}>
              <select
                className="form-control"
                style={{ width: "auto", fontSize: "13px", padding: "6px 10px" }}
                value=""
                onChange={(e) => putReply(e.target.value)}
                disabled={replies.length === 0}
              >
                <option value="">{replies.length === 0 ? "저장 답변 없음" : "저장 답변 넣기…"}</option>
                {replies.map((r) => (
                  <option key={r.id} value={String(r.id)}>
                    {r.title}
                  </option>
                ))}
              </select>
              <Link to="/host/content#saved-replies" style={{ fontSize: "12.5px" }}>
                저장 답변 관리
              </Link>
            </div>
          )}
          <textarea
            className="form-control"
            rows={3}
            value={draft}
            placeholder={hostView ? "Write to the guest…" : "Write a message to your host…"}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) send();
            }}
            style={{ width: "100%", boxSizing: "border-box", resize: "vertical" }}
            aria-label="Message"
          />
          {hostView && PLACEHOLDER.test(draft) && (
            <div style={{ fontSize: "12.5px", color: "#9a6700", marginTop: "4px" }}>대괄호 [ ] 안을 채웠는지 확인하세요.</div>
          )}
          {sendError && (
            <div role="alert" style={{ fontSize: "13px", color: "var(--accent)", marginTop: "6px" }}>
              {sendError}
            </div>
          )}
          <div style={{ display: "flex", alignItems: "center", gap: "12px", marginTop: "8px" }}>
            <button className="btn btn-primary" onClick={send} disabled={!canSend} style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
              <Send size={15} /> {sending ? "Sending…" : "Send"}
            </button>
            <span style={{ ...muted, marginLeft: "auto", color: length > maxLength ? "var(--accent)" : muted.color }}>
              {length}/{maxLength}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
