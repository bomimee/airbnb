import { useEffect, useState } from "react";
import { MessageSquareText, Pencil, Plus, Save, Trash2, X } from "lucide-react";
import { useAuth } from "../context/contexts";
import { STAY_TIMES, VILLA_ADDRESS } from "../../lib/site.js";

// The host's saved replies (PLAN P4-4): picked in a booking's conversation,
// put into the message and edited before sending. The examples only fill the
// form: the host completes the [ ] parts and saves. Guests read English.
// Host only (AdminContent).

const EXAMPLES = [
  {
    title: "체크인 방법",
    body:
      `Check-in is from ${STAY_TIMES.checkInFrom}. Here is how to get in: [door code / key box / we will meet you].\n` +
      `The address is ${VILLA_ADDRESS}.\n` +
      "Please let us know roughly when you will arrive.",
  },
  {
    title: "와이파이",
    body: "Wi-Fi network: [network name]\nPassword: [password]\nIf the connection drops, please restart the router [where the router is].",
  },
  {
    title: "공항 픽업",
    body:
      "We can arrange a pickup from Ngurah Rai International Airport (DPS) to the villa. It costs [price] and takes about [time].\n" +
      "Send us your flight number and arrival time, and a driver will wait for you at arrivals with a sign with your name.",
  },
];

const small = { padding: "6px 12px", fontSize: "13px", display: "inline-flex", alignItems: "center", gap: "6px" };
const notice = (kind) => ({ fontSize: "12.5px", marginTop: "6px", color: kind === "error" ? "var(--accent)" : "var(--primary)" });
const characters = (text) => [...text].length;
const EMPTY_FORM = { id: null, title: "", body: "" };

export default function SavedReplies() {
  const { apiRequest } = useAuth();
  const [replies, setReplies] = useState(null);
  const [limits, setLimits] = useState({ titleMax: 80, bodyMax: 2000, max: 50 });
  const [form, setForm] = useState(EMPTY_FORM); // id: the reply being edited, null for a new one
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null); // { kind, text }

  useEffect(() => {
    let current = true;
    apiRequest("/api/message-templates").then((res) => {
      if (!current) return;
      if (!res.ok) return setMessage({ kind: "error", text: res.data.error || "저장 답변을 불러오지 못했습니다." });
      setReplies(res.data.templates);
      setLimits({ titleMax: res.data.titleMax, bodyMax: res.data.bodyMax, max: res.data.max });
    });
    return () => {
      current = false;
    };
  }, [apiRequest]);

  const save = async () => {
    setBusy(true);
    setMessage(null);
    const editing = form.id !== null;
    const res = await apiRequest(editing ? `/api/message-templates/${form.id}` : "/api/message-templates", {
      method: editing ? "PUT" : "POST",
      body: { title: form.title, body: form.body },
    });
    setBusy(false);
    if (!res.ok) return setMessage({ kind: "error", text: res.data.error || "저장하지 못했습니다." });
    const saved = res.data.template;
    setReplies((list) => (editing ? list.map((r) => (r.id === saved.id ? saved : r)) : [...list, saved]));
    setForm(EMPTY_FORM);
    setMessage({ kind: "ok", text: `"${saved.title}"을(를) 저장했습니다.` });
  };

  const remove = async (reply) => {
    if (!window.confirm(`저장 답변 "${reply.title}"을(를) 지울까요?`)) return;
    setBusy(true);
    setMessage(null);
    const res = await apiRequest(`/api/message-templates/${reply.id}`, { method: "DELETE" });
    setBusy(false);
    if (!res.ok) return setMessage({ kind: "error", text: res.data.error || "지우지 못했습니다." });
    setReplies((list) => list.filter((r) => r.id !== reply.id));
    if (form.id === reply.id) setForm(EMPTY_FORM);
    setMessage({ kind: "ok", text: `"${reply.title}"을(를) 지웠습니다.` });
  };

  // "저장 답변 관리" on a booking's conversation links here. Once more after
  // a moment: the villa content above this card loads later and moves it.
  const loaded = replies !== null;
  useEffect(() => {
    if (!loaded || window.location.hash !== "#saved-replies") return undefined;
    const scroll = () => document.getElementById("saved-replies")?.scrollIntoView({ behavior: "smooth", block: "start" });
    scroll();
    const later = setTimeout(scroll, 1200);
    return () => clearTimeout(later);
  }, [loaded]);

  const titleLength = characters(form.title.trim());
  const bodyLength = characters(form.body.trim());
  const valid = titleLength >= 1 && titleLength <= limits.titleMax && bodyLength >= 1 && bodyLength <= limits.bodyMax;
  const full = replies !== null && replies.length >= limits.max && form.id === null;
  const placeholderLeft = /\[[^\]\n]{1,60}\]/.test(form.body);

  return (
    <div className="card" id="saved-replies" style={{ padding: "28px", marginTop: "20px" }}>
      <h3
        style={{
          fontSize: "18px",
          marginBottom: "12px",
          display: "flex",
          alignItems: "center",
          gap: "8px",
          borderBottom: "1px solid var(--gray-200)",
          paddingBottom: "12px",
        }}
      >
        <MessageSquareText size={18} style={{ color: "var(--secondary)" }} /> 저장 답변
      </h3>
      <p style={{ fontSize: "13px", color: "var(--gray-700)", marginBottom: "16px", lineHeight: 1.6 }}>
        예약 페이지의 메시지 칸에서 골라 넣고, 고쳐서 보냅니다. 게스트가 읽으므로 영어로 쓰세요. 아래 예시 버튼은 입력 칸만 채웁니다. [ ] 부분을
        채운 뒤 저장하세요.
      </p>

      {replies?.length === 0 && <p style={{ fontSize: "13.5px", color: "var(--gray-500)", marginBottom: "12px" }}>아직 저장 답변이 없습니다.</p>}
      {replies?.map((reply) => (
        <div key={reply.id} style={{ borderTop: "1px solid var(--gray-200)", padding: "10px 0", display: "flex", gap: "12px" }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <strong style={{ fontSize: "14px" }}>{reply.title}</strong>
            <div style={{ fontSize: "13px", color: "var(--gray-600)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{reply.body}</div>
          </div>
          <div style={{ display: "flex", gap: "6px", alignItems: "flex-start" }}>
            <button className="btn btn-secondary" style={small} disabled={busy} onClick={() => setForm({ id: reply.id, title: reply.title, body: reply.body })}>
              <Pencil size={13} /> 수정
            </button>
            <button className="btn btn-secondary" style={small} disabled={busy} onClick={() => remove(reply)}>
              <Trash2 size={13} /> 삭제
            </button>
          </div>
        </div>
      ))}

      <div style={{ borderTop: "1px solid var(--gray-200)", paddingTop: "14px", marginTop: "4px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "10px" }}>
          <strong style={{ fontSize: "14px" }}>{form.id === null ? "새 저장 답변" : "저장 답변 수정"}</strong>
          {form.id === null &&
            EXAMPLES.map((example) => (
              <button key={example.title} className="btn btn-secondary" style={{ ...small, padding: "4px 10px", fontSize: "12px" }} onClick={() => setForm({ id: null, ...example })}>
                <Plus size={12} /> 예시: {example.title}
              </button>
            ))}
        </div>
        <input
          className="form-control"
          placeholder="제목 (예: 체크인 방법). 게스트에게는 보이지 않습니다"
          value={form.title}
          onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
          style={{ width: "100%", boxSizing: "border-box", marginBottom: "8px" }}
          aria-label="저장 답변 제목"
        />
        <textarea
          className="form-control"
          rows={5}
          placeholder="게스트에게 보낼 내용 (영어)"
          value={form.body}
          onChange={(e) => setForm((f) => ({ ...f, body: e.target.value }))}
          style={{ width: "100%", boxSizing: "border-box", resize: "vertical" }}
          aria-label="저장 답변 내용"
        />
        {placeholderLeft && <div style={{ fontSize: "12.5px", color: "#9a6700", marginTop: "4px" }}>대괄호 [ ] 부분을 실제 내용으로 바꾸세요.</div>}
        <div style={{ display: "flex", gap: "8px", alignItems: "center", marginTop: "8px" }}>
          <button className="btn btn-primary" style={small} disabled={busy || !valid || full} onClick={save}>
            <Save size={14} /> {busy ? "저장 중…" : "저장"}
          </button>
          {(form.id !== null || form.title || form.body) && (
            <button className="btn btn-secondary" style={small} disabled={busy} onClick={() => setForm(EMPTY_FORM)}>
              <X size={14} /> 취소
            </button>
          )}
          <span style={{ fontSize: "12px", color: "var(--gray-500)", marginLeft: "auto" }}>
            {bodyLength}/{limits.bodyMax}
          </span>
        </div>
        {full && <div style={notice("error")}>저장 답변은 {limits.max}개까지입니다. 하나를 지운 뒤 추가하세요.</div>}
        {message && <div style={notice(message.kind)}>{message.text}</div>}
      </div>
    </div>
  );
}
