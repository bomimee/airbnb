import { useState } from "react";
import { Mail, Save } from "lucide-react";
import { useVillas } from "../context/contexts";
import {
  CONTACT_PHONE_MAX_LENGTH,
  HOUSE_RULES_MAX,
  HOUSE_RULE_MAX_LENGTH,
  SOCIAL_URL_MAX_LENGTH,
  isContactPhone,
  isSocialUrl,
} from "../../lib/site.js";

// The contact email and house rules (PLAN P6-4), the same for every villa.
// Guests see the email in the footer, the terms and the privacy policy, and
// the rules on the house rules page; they read English. The footer also shows
// the phone number and the Instagram and Facebook links given here (#128), and
// none that is left empty. Host only (AdminContent).

const help = { fontSize: "12px", color: "var(--gray-500)", marginTop: "6px", lineHeight: 1.5 };
const notice = (kind) => ({
  fontSize: "13px",
  marginTop: "12px",
  color: kind === "error" ? "var(--accent)" : "var(--primary)",
});

// The drafts start from the saved settings: the parent gives this a new key
// when they change (loaded, or saved here).
function SiteSettingsForm({ saved, onSave, onEdit }) {
  const [email, setEmail] = useState(saved.contactEmail);
  const [rules, setRules] = useState(saved.houseRules.join("\n"));
  const [phone, setPhone] = useState(saved.contactPhone);
  const [instagram, setInstagram] = useState(saved.instagramUrl);
  const [facebook, setFacebook] = useState(saved.facebookUrl);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null); // { kind, text }

  const ruleList = rules.split("\n").map((rule) => rule.trim()).filter(Boolean);
  const tooLong = ruleList.find((rule) => rule.length > HOUSE_RULE_MAX_LENGTH);
  const problem = !email.trim()
    ? "문의 이메일을 입력하세요."
    : ruleList.length === 0
      ? "하우스 룰을 하나 이상 입력하세요."
      : ruleList.length > HOUSE_RULES_MAX
        ? `하우스 룰은 ${HOUSE_RULES_MAX}개까지입니다(지금 ${ruleList.length}개).`
        : tooLong
          ? `한 줄은 ${HOUSE_RULE_MAX_LENGTH}자까지입니다: "${tooLong.slice(0, 40)}…"`
          : phone.trim() && !isContactPhone(phone.trim())
            ? "전화번호는 숫자 6~15개로 쓰고, 사이에는 띄어쓰기, -, ., 괄호만 쓸 수 있습니다. +는 맨 앞에만 씁니다."
            : instagram.trim() && !isSocialUrl("instagramUrl", instagram.trim())
              ? "Instagram 주소는 https://www.instagram.com/... 형식이어야 합니다."
              : facebook.trim() && !isSocialUrl("facebookUrl", facebook.trim())
                ? "Facebook 주소는 https://www.facebook.com/... 형식이어야 합니다."
                : null;

  const save = async () => {
    setBusy(true);
    setMessage(null);
    const result = await onSave({
      contactEmail: email.trim(),
      houseRules: ruleList,
      contactPhone: phone.trim(),
      instagramUrl: instagram.trim(),
      facebookUrl: facebook.trim(),
    });
    setBusy(false);
    // On success the parent remounts this form with the saved values.
    if (!result.ok) setMessage({ kind: "error", text: result.error || "저장하지 못했습니다." });
  };

  return (
    <>
      <div className="form-group">
        <label htmlFor="site-contact-email">문의 이메일</label>
        <input
          id="site-contact-email"
          type="email"
          className="form-control"
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            onEdit();
          }}
        />
        <p style={help}>푸터, 이용약관, 개인정보 처리방침에 게스트 문의처로 나옵니다.</p>
      </div>
      <div className="form-group">
        <label htmlFor="site-contact-phone">전화번호 (선택)</label>
        <input
          id="site-contact-phone"
          type="tel"
          className="form-control"
          placeholder="+62 812 3456 7890"
          maxLength={CONTACT_PHONE_MAX_LENGTH}
          value={phone}
          onChange={(e) => {
            setPhone(e.target.value);
            onEdit();
          }}
        />
        <p style={help}>
          푸터에 게스트 연락처로 나오고, 휴대폰에서 누르면 전화가 걸립니다. 해외 게스트도 걸 수 있게 +62로 시작하는 국제
          형식으로 쓰세요. 비워 두면 나오지 않습니다.
        </p>
      </div>
      <div className="form-group">
        <label htmlFor="site-instagram-url">Instagram 주소 (선택)</label>
        <input
          id="site-instagram-url"
          type="url"
          className="form-control"
          placeholder="https://www.instagram.com/..."
          maxLength={SOCIAL_URL_MAX_LENGTH}
          value={instagram}
          onChange={(e) => {
            setInstagram(e.target.value);
            onEdit();
          }}
        />
        <p style={help}>
          푸터의 Contact에 계정 이름(@...)으로 나오고, 누르면 이 주소가 새 탭으로 열립니다. 브라우저 주소창의 주소를 붙여
          넣으세요. 비워 두면 나오지 않습니다.
        </p>
      </div>
      <div className="form-group">
        <label htmlFor="site-facebook-url">Facebook 주소 (선택)</label>
        <input
          id="site-facebook-url"
          type="url"
          className="form-control"
          placeholder="https://www.facebook.com/..."
          maxLength={SOCIAL_URL_MAX_LENGTH}
          value={facebook}
          onChange={(e) => {
            setFacebook(e.target.value);
            onEdit();
          }}
        />
        <p style={help}>
          푸터의 Facebook 아이콘이 이 주소를 새 탭으로 엽니다. 브라우저 주소창의 주소를 붙여 넣으세요. 비워 두면 아이콘이
          나오지 않습니다.
        </p>
      </div>
      <div className="form-group" style={{ marginBottom: 0 }}>
        <label htmlFor="site-house-rules">하우스 룰 (한 줄에 하나, 영어)</label>
        <textarea
          id="site-house-rules"
          className="form-control"
          rows={Math.min(12, Math.max(4, ruleList.length + 2))}
          value={rules}
          onChange={(e) => {
            setRules(e.target.value);
            onEdit();
          }}
        />
        <p style={help}>
          두 빌라에 똑같이 적용되고, 하우스 룰 페이지에 나옵니다. 이용약관이 이 페이지를 따르도록 정하고 있습니다.
          빈 줄은 빠지고, {HOUSE_RULES_MAX}개까지, 줄마다 {HOUSE_RULE_MAX_LENGTH}자까지입니다.
        </p>
      </div>
      {problem && <p style={notice("error")}>{problem}</p>}
      {message && <p style={notice(message.kind)}>{message.text}</p>}
      <button
        type="button"
        className="btn btn-primary"
        onClick={save}
        disabled={busy || Boolean(problem)}
        style={{ marginTop: "16px", display: "flex", alignItems: "center", gap: "8px" }}
      >
        <Save size={16} /> {busy ? "저장 중..." : "연락처·하우스 룰 저장"}
      </button>
    </>
  );
}

export default function SiteSettings() {
  const { siteSettings, siteSettingsStatus, saveSiteSettings } = useVillas();
  const [savedNote, setSavedNote] = useState(false);
  const onSave = async (settings) => {
    const result = await saveSiteSettings(settings);
    setSavedNote(result.ok);
    return result;
  };
  return (
    <div className="card" style={{ padding: "28px", marginTop: "20px" }}>
      <h3
        style={{
          fontSize: "18px",
          marginBottom: "20px",
          display: "flex",
          alignItems: "center",
          gap: "8px",
          borderBottom: "1px solid var(--gray-200)",
          paddingBottom: "12px",
        }}
      >
        <Mail size={18} style={{ color: "var(--secondary)" }} /> 연락처·하우스 룰
      </h3>
      {siteSettingsStatus === "loading" && <p style={help}>불러오는 중...</p>}
      {siteSettingsStatus === "error" && (
        <p style={notice("error")}>설정을 불러오지 못했습니다. 페이지를 새로 고쳐 주세요.</p>
      )}
      {siteSettingsStatus === "ready" && (
        <SiteSettingsForm
          key={JSON.stringify(siteSettings)}
          saved={siteSettings}
          onSave={onSave}
          onEdit={() => setSavedNote(false)}
        />
      )}
      {savedNote && <p style={notice("ok")}>저장했습니다. 사이트에 바로 반영됩니다.</p>}
    </div>
  );
}
