import { useEffect, useState } from "react";
import { Mail, RotateCcw, Save } from "lucide-react";
import { useAuth } from "../context/contexts";
import { EMAIL_KIND_NAMES, GUEST_EMAIL_WHEN } from "../utils/emailKinds";

// The opening paragraph of each guest email (PLAN P4-3), the same for every
// villa. The rest of each email (dates, prices, policy, address) comes from
// the booking and is not edited here. Guests read English. Host only
// (AdminContent).

const intro = { fontSize: "13px", color: "var(--gray-700)", marginBottom: "16px", lineHeight: 1.6 };
const notice = (kind) => ({
  fontSize: "12px",
  marginTop: "6px",
  color: kind === "error" ? "var(--accent)" : "var(--primary)",
});

export default function EmailTexts() {
  const { apiRequest } = useAuth();
  const [texts, setTexts] = useState(null); // [{ kind, intro, defaultIntro, custom }]
  const [drafts, setDrafts] = useState({});
  const [info, setInfo] = useState({ maxLength: 1000, mailOn: true });
  const [busy, setBusy] = useState(null);
  const [messages, setMessages] = useState({}); // kind → { kind, text }
  const [loadError, setLoadError] = useState(null);

  useEffect(() => {
    let current = true;
    apiRequest("/api/email-texts").then((res) => {
      if (!current) return;
      if (!res.ok) return setLoadError(res.data.error || "메일 문구를 불러오지 못했습니다.");
      setTexts(res.data.texts);
      setDrafts(Object.fromEntries(res.data.texts.map((t) => [t.kind, t.intro])));
      setInfo({ maxLength: res.data.maxLength, mailOn: res.data.mailOn });
    });
    return () => {
      current = false;
    };
  }, [apiRequest]);

  const save = async (kind, value) => {
    setBusy(kind);
    setMessages((m) => ({ ...m, [kind]: null }));
    const res = await apiRequest(`/api/email-texts/${kind}`, { method: "PUT", body: { intro: value } });
    setBusy(null);
    if (!res.ok) {
      setMessages((m) => ({ ...m, [kind]: { kind: "error", text: res.data.error || "저장하지 못했습니다." } }));
      return;
    }
    const saved = res.data.text;
    setTexts((list) => list.map((t) => (t.kind === kind ? saved : t)));
    setDrafts((d) => ({ ...d, [kind]: saved.intro }));
    setMessages((m) => ({ ...m, [kind]: { kind: "ok", text: value === null ? "기본 문구로 돌렸습니다." : "저장했습니다. 다음 메일부터 이 문구로 보냅니다." } }));
  };

  return (
    <div className="card" style={{ padding: "28px", marginTop: "20px" }}>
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
        <Mail size={18} style={{ color: "var(--secondary)" }} /> 게스트 메일 첫 문단
      </h3>
      <p style={intro}>
        예약 메일은 &quot;Hello,&quot; 다음에 이 문단으로 시작합니다. 모든 빌라에 같은 문구가 쓰입니다. 게스트가 읽으므로 영어로 쓰세요.
        날짜·요금·정책·주소는 예약에서 자동으로 채워지므로 여기에 쓰지 않아도 됩니다.
        {!info.mailOn && (
          <strong style={{ display: "block", color: "var(--accent)", marginTop: "6px" }}>
            이 서버는 메일이 꺼져 있어 아무 메일도 보내지 않습니다(RESEND_API_KEY와 MAIL_FROM 설정 필요).
          </strong>
        )}
      </p>
      {loadError && <p style={notice("error")}>{loadError}</p>}
      {texts?.map((text) => {
        const draft = drafts[text.kind] ?? "";
        const changed = draft.trim() !== text.intro;
        const message = messages[text.kind];
        return (
          <div key={text.kind} className="form-group" style={{ marginBottom: "18px" }}>
            <label style={{ display: "block", fontWeight: 700 }}>
              {EMAIL_KIND_NAMES[text.kind]}
              {text.custom ? "" : " (기본 문구)"}
            </label>
            <div style={{ fontSize: "12px", color: "var(--gray-500)", margin: "2px 0 6px" }}>{GUEST_EMAIL_WHEN[text.kind]}</div>
            <textarea
              className="form-control"
              rows={3}
              maxLength={info.maxLength}
              value={draft}
              onChange={(e) => setDrafts((d) => ({ ...d, [text.kind]: e.target.value }))}
              style={{ width: "100%", boxSizing: "border-box", resize: "vertical" }}
            />
            <div style={{ display: "flex", gap: "8px", marginTop: "6px", alignItems: "center" }}>
              <button
                className="btn btn-primary"
                style={{ padding: "6px 12px", fontSize: "13px", display: "inline-flex", alignItems: "center", gap: "6px" }}
                disabled={busy !== null || !changed || draft.trim() === ""}
                onClick={() => save(text.kind, draft)}
              >
                <Save size={14} /> {busy === text.kind ? "저장 중…" : "저장"}
              </button>
              {text.custom && (
                <button
                  className="btn btn-secondary"
                  style={{ padding: "6px 12px", fontSize: "13px", display: "inline-flex", alignItems: "center", gap: "6px" }}
                  disabled={busy !== null}
                  onClick={() => save(text.kind, null)}
                >
                  <RotateCcw size={14} /> 기본 문구로
                </button>
              )}
              <span style={{ fontSize: "12px", color: "var(--gray-500)", marginLeft: "auto" }}>
                {draft.length}/{info.maxLength}
              </span>
            </div>
            {message && <div style={notice(message.kind)}>{message.text}</div>}
          </div>
        );
      })}
    </div>
  );
}
