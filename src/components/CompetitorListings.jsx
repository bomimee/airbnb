import { useEffect, useState } from "react";
import { AlertTriangle, ClipboardPaste, ExternalLink, Pencil, Search, Sparkles, Trash2 } from "lucide-react";
import { useAuth, useVillas } from "../context/contexts";
import { extractNoticeOf, formWithExtract } from "../utils/listingPaste";
import { formatUsd, taxPercent } from "../utils/villaHelpers";
import { todayInVillaTz } from "../../lib/dates.js";

// Listings like the villa on other channels, with the prices the host read
// there, against the villa's own (PLAN P2-6, D13). The host types the link and
// the numbers; the site never opens the links. The comparison comes from the
// server (lib/marketComparison.js). Host only (AdminContent).
// Below the comparison, a summary and suggestions from Claude on the host's
// click (PLAN P2-7, lib/priceAdvice.js). They change no price.
// Above the add form, the host may paste the text of a listing page they
// opened; Claude fills the form from it for the host to check and save (PLAN
// P2-10, lib/listingExtract.js). Still no page is opened by the site.

const box = { padding: "12px 14px", borderRadius: "12px", fontSize: "13px", marginBottom: "16px" };
const warningBox = {
  ...box,
  backgroundColor: "rgba(231, 111, 81, 0.12)",
  color: "var(--accent)",
  border: "1px solid rgba(231, 111, 81, 0.25)",
};
const infoBox = { ...box, backgroundColor: "rgba(15, 23, 42, 0.05)", color: "var(--gray-700)" };
const smallButton = { padding: "6px 12px", fontSize: "12px", borderRadius: "6px", display: "inline-flex", alignItems: "center", gap: "6px" };
const cell = { padding: "8px 10px", borderBottom: "1px solid var(--gray-200)", textAlign: "right", whiteSpace: "nowrap" };
const labelStyle = { fontSize: "12px" };

const ROW_LABELS = {
  weekdayPrice: "평일 1박",
  weekendPrice: "주말 1박 (금·토 밤)",
  weekStayAverage: "7박 숙박의 1박 평균 (할인 뒤)",
  monthStayAverage: "28박 숙박의 1박 평균 (할인 뒤)",
  weeklyDiscount: "주간 할인 (7박 이상)",
  monthlyDiscount: "월간 할인 (28박 이상)",
  cleaningFee: "청소비",
};

const formatValue = (unit, value) => {
  if (value === null || value === undefined) return "—";
  return unit === "usd" ? formatUsd(value) : `${taxPercent(value)}%`;
};

const formatDifference = (row) => {
  if (row.difference === null) return "—";
  if (row.difference === 0) return "같음";
  const size = `${Math.abs(row.difference)}${row.unit === "usd" ? "%" : "%p"}`;
  return `${size} ${row.difference > 0 ? "높음" : "낮음"}`;
};

// The pricing form's fields a suggestion can be for (lib/priceAdvice.js).
const SUGGESTION_LABELS = {
  pricePerNight: "평일 1박 (기본 요금)",
  weekendPrice: "주말 1박 (금·토 밤)",
  weeklyDiscount: "주간 할인 (7박 이상)",
  monthlyDiscount: "월간 할인 (28박 이상)",
  cleaningFee: "청소비",
};
const formatSuggested = (field, value) => {
  if (field === "weekendPrice" && value === null) return "평일과 같음";
  return field.endsWith("Discount") ? `${taxPercent(value)}%` : formatUsd(value);
};

const EMPTY_FORM = {
  url: "",
  name: "",
  bedrooms: "",
  baths: "",
  maxGuests: "",
  privatePool: "",
  area: "",
  weekdayPrice: "",
  weekendPrice: "",
  weeklyPercent: "",
  monthlyPercent: "",
  cleaningFee: "",
  checkedOn: "",
  note: "",
};

const text = (value) => (value === null || value === undefined ? "" : String(value));

const formOf = (listing) => ({
  url: listing.url,
  name: listing.name,
  bedrooms: text(listing.bedrooms),
  baths: text(listing.baths),
  maxGuests: text(listing.maxGuests),
  privatePool: listing.privatePool === null ? "" : listing.privatePool ? "yes" : "no",
  area: listing.area,
  weekdayPrice: text(listing.weekdayPrice),
  weekendPrice: text(listing.weekendPrice),
  weeklyPercent: listing.weeklyDiscount ? taxPercent(listing.weeklyDiscount) : "",
  monthlyPercent: listing.monthlyDiscount ? taxPercent(listing.monthlyDiscount) : "",
  cleaningFee: text(listing.cleaningFee),
  checkedOn: listing.checkedOn,
  note: listing.note,
});

// The API's fields. Empty optional fields are null (or no discount); the
// server checks every value and answers with the first problem.
const bodyOf = (form) => {
  const number = (value) => (value.trim() === "" ? null : Number(value));
  const fraction = (percent) => (percent.trim() === "" ? 0 : Math.round(Number(percent) * 100) / 10000);
  return {
    url: form.url,
    name: form.name,
    bedrooms: number(form.bedrooms),
    baths: number(form.baths),
    maxGuests: number(form.maxGuests),
    privatePool: form.privatePool === "" ? null : form.privatePool === "yes",
    area: form.area,
    weekdayPrice: number(form.weekdayPrice),
    weekendPrice: number(form.weekendPrice),
    weeklyDiscount: fraction(form.weeklyPercent),
    monthlyDiscount: fraction(form.monthlyPercent),
    cleaningFee: number(form.cleaningFee),
    ...(form.checkedOn ? { checkedOn: form.checkedOn } : {}),
    note: form.note,
  };
};

const specsOf = (listing) =>
  [
    `침실 ${listing.bedrooms}`,
    listing.baths !== null && `욕실 ${listing.baths}`,
    listing.maxGuests !== null && `최대 ${listing.maxGuests}명`,
    listing.privatePool === true && "개인 수영장",
    listing.privatePool === false && "개인 수영장 없음",
    listing.area,
  ]
    .filter(Boolean)
    .join(" · ");

const pricesOf = (listing) =>
  [
    `평일 ${formatUsd(listing.weekdayPrice)}`,
    `주말 ${listing.weekendPrice === null ? "평일과 같음" : formatUsd(listing.weekendPrice)}`,
    listing.weeklyDiscount > 0 && `주간 ${taxPercent(listing.weeklyDiscount)}%`,
    listing.monthlyDiscount > 0 && `월간 ${taxPercent(listing.monthlyDiscount)}%`,
    listing.cleaningFee !== null && `청소비 ${formatUsd(listing.cleaningFee)}`,
  ]
    .filter(Boolean)
    .join(" · ");

const FIELDS = [
  { key: "url", label: "링크 *", placeholder: "https://www.airbnb.com/rooms/...", wide: true },
  { key: "name", label: "이름 *", placeholder: "예: Villa Kayu", maxLength: 80 },
  { key: "area", label: "지역", placeholder: "예: Canggu", maxLength: 60 },
  { key: "bedrooms", label: "침실 수 *", type: "number", min: "1", max: "20", step: "1" },
  { key: "baths", label: "욕실 수", type: "number", min: "0.5", max: "20", step: "0.5" },
  { key: "maxGuests", label: "최대 인원", type: "number", min: "1", max: "100", step: "1" },
  { key: "privatePool", label: "개인 수영장", options: [["", "모름"], ["yes", "있음"], ["no", "없음"]] },
  { key: "weekdayPrice", label: "평일 1박 요금 (USD) *", type: "number", min: "1", step: "0.01" },
  { key: "weekendPrice", label: "주말 1박 요금 (금·토 밤)", type: "number", min: "1", step: "0.01", placeholder: "비우면 평일과 같음" },
  { key: "cleaningFee", label: "청소비 (USD)", type: "number", min: "0", step: "0.01", placeholder: "비우면 기록 안 함" },
  { key: "weeklyPercent", label: "주간 할인 (%)", type: "number", min: "0", max: "99.99", step: "0.01", placeholder: "비우면 없음" },
  { key: "monthlyPercent", label: "월간 할인 (%)", type: "number", min: "0", max: "99.99", step: "0.01", placeholder: "비우면 없음" },
  { key: "checkedOn", label: "가격을 확인한 날", type: "date" },
  { key: "note", label: "메모", placeholder: "예: 1월 둘째 주, 성인 2명 기준", maxLength: 500, wide: true },
];

export default function CompetitorListings({ villaId, villaName }) {
  const { apiRequest } = useAuth();
  const { villaProperties, villaConfigs } = useVillas();
  const [state, setState] = useState({ villaId: null, report: null, error: null });
  const [form, setForm] = useState(EMPTY_FORM);
  const [editingId, setEditingId] = useState(null);
  const [busy, setBusy] = useState(null); // "save" or "remove-<id>"
  const [confirming, setConfirming] = useState(null); // listing id to remove
  const [message, setMessage] = useState(null); // { kind: "ok" | "error", text }
  // The last summary, { villaId, data, comparisonKey } (the comparison it was
  // written for), and the state of asking for one, per villa.
  const [advice, setAdvice] = useState(null);
  const [adviceState, setAdviceState] = useState({ villaId: null, busy: false, error: null });
  // The pasted page text and the state of reading it, per villa.
  const [pasteText, setPasteText] = useState("");
  const [pasteState, setPasteState] = useState({ villaId: null, busy: false, error: null, notice: null });

  // Reload when the villa's saved prices or bedroom count change elsewhere.
  const pricingKey = JSON.stringify(villaProperties[villaId] ?? null);
  const bedroomsKey = villaConfigs[villaId]?.bedrooms;
  useEffect(() => {
    let current = true;
    apiRequest(`/api/properties/${encodeURIComponent(villaId)}/competitors`).then((res) => {
      if (!current) return;
      setState(
        res.ok
          ? { villaId, report: res.data, error: null }
          : { villaId, report: null, error: res.data.error || `HTTP ${res.status}` },
      );
    });
    return () => {
      current = false;
    };
  }, [apiRequest, villaId, pricingKey, bedroomsKey]);

  // Another villa's answer is never shown for this one.
  const report = state.villaId === villaId ? state.report : null;
  const loadError = state.villaId === villaId ? state.error : null;
  const today = todayInVillaTz();

  const resetForm = () => {
    setForm(EMPTY_FORM);
    setEditingId(null);
  };

  const save = async (event) => {
    event.preventDefault();
    setBusy("save");
    setMessage(null);
    const path = `/api/properties/${encodeURIComponent(villaId)}/competitors${editingId ? `/${editingId}` : ""}`;
    const res = await apiRequest(path, { method: editingId ? "PUT" : "POST", body: bodyOf(form) });
    setBusy(null);
    if (!res.ok) {
      setMessage({ kind: "error", text: `저장하지 못했습니다: ${res.data.error || `HTTP ${res.status}`}` });
      return;
    }
    setState({ villaId, report: res.data, error: null });
    setMessage({ kind: "ok", text: `${res.data.listing.name}을(를) ${editingId ? "고쳤습니다" : "추가했습니다"}.` });
    resetForm();
  };

  const remove = async (listing) => {
    setBusy(`remove-${listing.id}`);
    setMessage(null);
    const res = await apiRequest(`/api/properties/${encodeURIComponent(villaId)}/competitors/${listing.id}`, { method: "DELETE" });
    setBusy(null);
    setConfirming(null);
    if (!res.ok) {
      setMessage({ kind: "error", text: `삭제하지 못했습니다: ${res.data.error || `HTTP ${res.status}`}` });
      return;
    }
    setState({ villaId, report: res.data, error: null });
    if (editingId === listing.id) resetForm();
    setMessage({ kind: "ok", text: `${listing.name}을(를) 목록에서 뺐습니다.` });
  };

  const startEdit = (listing) => {
    setEditingId(listing.id);
    setForm(formOf(listing));
    setMessage(null);
  };

  const comparison = report?.comparison;
  const full = report && report.listings.length >= report.maxListings;
  const comparisonKey = JSON.stringify(comparison ?? null);
  const shownAdvice = advice?.villaId === villaId ? advice : null;
  const asking = adviceState.villaId === villaId && adviceState.busy;
  const adviceError = adviceState.villaId === villaId ? adviceState.error : null;
  const adviceAvailable = report?.priceAdvice?.available === true;
  // The site has no style for disabled buttons; this one says why it is off.
  const adviceDisabled = !adviceAvailable || !comparison || comparison.similarCount === 0 || asking;

  const extractAvailable = report?.listingExtract?.available === true;
  const reading = pasteState.villaId === villaId && pasteState.busy;
  const pasteError = pasteState.villaId === villaId ? pasteState.error : null;
  const pasteNotice = pasteState.villaId === villaId ? pasteState.notice : null;
  const readPastedListing = async () => {
    setPasteState({ villaId, busy: true, error: null, notice: null });
    const res = await apiRequest(`/api/properties/${encodeURIComponent(villaId)}/competitors/extract`, {
      method: "POST",
      body: { text: pasteText },
    });
    if (!res.ok) {
      const wait = res.status === 429 && res.data.retryAfterSeconds ? ` (${Math.ceil(res.data.retryAfterSeconds / 60)}분 뒤 다시)` : "";
      setPasteState({ villaId, busy: false, error: `${res.data.error || `HTTP ${res.status}`}${wait}`, notice: null });
      return;
    }
    setForm((current) => formWithExtract(current, res.data.fields));
    setMessage(null);
    setPasteState({ villaId, busy: false, error: null, notice: extractNoticeOf(res.data, { linkMissing: form.url.trim() === "" }) });
  };

  const askForAdvice = async () => {
    setAdviceState({ villaId, busy: true, error: null });
    const askedFor = comparisonKey;
    const res = await apiRequest(`/api/properties/${encodeURIComponent(villaId)}/competitors/advice`, { method: "POST" });
    if (!res.ok) {
      const wait = res.status === 429 && res.data.retryAfterSeconds ? ` (${Math.ceil(res.data.retryAfterSeconds / 60)}분 뒤 다시)` : "";
      setAdviceState({ villaId, busy: false, error: `${res.data.error || `HTTP ${res.status}`}${wait}` });
      return;
    }
    setAdvice({ villaId, data: res.data, comparisonKey: askedFor });
    setAdviceState({ villaId, busy: false, error: null });
  };

  return (
    <div className="card" style={{ padding: "28px", marginBottom: "20px" }}>
      <h3
        style={{
          fontSize: "18px",
          marginBottom: "16px",
          display: "flex",
          alignItems: "center",
          gap: "8px",
          borderBottom: "1px solid var(--gray-200)",
          paddingBottom: "12px",
        }}
      >
        <Search size={18} style={{ color: "var(--secondary)" }} />
        비슷한 숙소 가격 비교 · {villaName}
      </h3>

      <div style={infoBox}>
        Airbnb·Booking.com 등에서 비슷한 숙소를 찾아 링크와 가격을 적어 두면 우리 요금과 비교합니다. 사이트는 링크를
        열지 않습니다. 날짜와 인원을 넣고 검색했을 때 보이는 1박 요금(청소비·세금 제외)을 USD로 적고, 할인은 7박·28박을
        넣어 보면 확인할 수 있습니다. 숙소 페이지의 글을 복사해 아래에 붙여 넣으면 Claude가 칸을 채워 줍니다.
        {comparison && comparison.bedrooms !== null && <> 침실 {comparison.bedrooms}개인 숙소만 비교에 들어갑니다.</>}
      </div>

      {loadError && <div style={warningBox}>비교 정보를 불러오지 못했습니다: {loadError}</div>}
      {message && (
        <div style={message.kind === "ok" ? infoBox : warningBox} role={message.kind === "ok" ? "status" : "alert"}>
          {message.text}
        </div>
      )}

      {comparison && (
        <div style={{ marginBottom: "20px" }}>
          <h4 style={{ fontSize: "15px", marginBottom: "8px" }}>
            비교 ({comparison.similarCount}곳, 우리 값은 기준 요금이며 달력의 특정 기간 요금은 빠집니다)
          </h4>
          {comparison.similarCount === 0 ? (
            <p style={{ fontSize: "13px", color: "var(--gray-500)" }}>
              침실 수가 같은 숙소를 한 곳 이상 넣으면 비교가 나옵니다.
            </p>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px" }}>
                <thead>
                  <tr style={{ color: "var(--gray-500)" }}>
                    <th style={{ ...cell, textAlign: "left" }}>항목</th>
                    <th style={cell}>우리</th>
                    <th style={cell}>중앙값</th>
                    <th style={cell}>범위</th>
                    <th style={cell}>숙소 수</th>
                    <th style={cell}>중앙값 대비</th>
                  </tr>
                </thead>
                <tbody>
                  {comparison.rows.map((row) => (
                    <tr key={row.key}>
                      <td style={{ ...cell, textAlign: "left" }}>{ROW_LABELS[row.key] ?? row.key}</td>
                      <td style={{ ...cell, fontWeight: 700 }}>{formatValue(row.unit, row.ours)}</td>
                      <td style={cell}>{formatValue(row.unit, row.median)}</td>
                      <td style={cell}>
                        {row.count === 0 ? "—" : `${formatValue(row.unit, row.min)} ~ ${formatValue(row.unit, row.max)}`}
                      </td>
                      <td style={cell}>{row.count}</td>
                      <td style={cell}>{formatDifference(row)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {comparison.staleCount > 0 && (
            <p style={{ fontSize: "12.5px", color: "var(--accent)", margin: "8px 0 0", display: "flex", gap: "6px", alignItems: "center" }}>
              <AlertTriangle size={14} /> {comparison.staleCount}곳은 가격을 확인한 지 {report.staleAfterDays}일이 지났습니다.
              다시 확인하고 날짜를 고쳐 주세요.
            </p>
          )}
          {comparison.otherCount > 0 && (
            <p style={{ fontSize: "12.5px", color: "var(--gray-500)", margin: "6px 0 0" }}>
              {comparison.otherCount}곳은 침실 수가 달라 비교에서 뺐습니다(목록에는 남아 있습니다).
            </p>
          )}
        </div>
      )}

      {report && (
        <div style={{ marginBottom: "20px", borderTop: "1px solid var(--gray-200)", paddingTop: "16px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", marginBottom: "8px" }}>
            <h4 style={{ fontSize: "15px", margin: 0, display: "flex", alignItems: "center", gap: "6px" }}>
              <Sparkles size={16} style={{ color: "var(--secondary)" }} /> Claude 가격 요약
            </h4>
            <button
              type="button"
              className="btn btn-primary"
              style={{ ...smallButton, flexShrink: 0, ...(adviceDisabled ? { opacity: 0.45, cursor: "not-allowed" } : {}) }}
              onClick={askForAdvice}
              disabled={adviceDisabled}
            >
              {asking ? "요약을 쓰는 중..." : shownAdvice ? "다시 요약 받기" : "요약 받기"}
            </button>
          </div>
          <p style={{ fontSize: "12.5px", color: "var(--gray-500)", margin: "0 0 10px" }}>
            {!adviceAvailable
              ? "서버에 ANTHROPIC_API_KEY가 없어 꺼져 있습니다. 키를 넣고 서버를 다시 시작하면 켜집니다."
              : comparison.similarCount === 0
                ? "침실 수가 같은 숙소를 한 곳 이상 넣으면 쓸 수 있습니다."
                : `위 비교표와 비교 숙소의 스펙·가격만 Claude에 보내 요약과 제안을 받습니다(링크·이름·메모·게스트 정보는 보내지 않음). 누를 때마다 유료 호출 한 번이고, 빌라마다 한 시간에 ${report.priceAdvice.perHour}번까지입니다.`}
          </p>
          {asking && <p style={{ fontSize: "12.5px", color: "var(--gray-500)" }}>보통 수십 초 걸립니다.</p>}
          {adviceError && (
            <div style={warningBox} role="alert">
              요약을 받지 못했습니다: {adviceError}
            </div>
          )}
          {shownAdvice && (
            <div>
              {shownAdvice.comparisonKey !== comparisonKey && (
                <p style={{ fontSize: "12.5px", color: "var(--accent)", margin: "0 0 8px", display: "flex", gap: "6px", alignItems: "center" }}>
                  <AlertTriangle size={14} /> 요약을 받은 뒤 비교가 바뀌었습니다. 다시 받으면 반영됩니다.
                </p>
              )}
              <div style={{ ...infoBox, whiteSpace: "pre-wrap", lineHeight: 1.6 }}>{shownAdvice.data.summary}</div>
              {shownAdvice.data.suggestions.length === 0 ? (
                <p style={{ fontSize: "13px", color: "var(--gray-700)" }}>조정 제안은 없습니다.</p>
              ) : (
                <div style={{ overflowX: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px" }}>
                    <thead>
                      <tr style={{ color: "var(--gray-500)" }}>
                        <th style={{ ...cell, textAlign: "left" }}>제안</th>
                        <th style={cell}>지금</th>
                        <th style={cell}>제안 값</th>
                        <th style={{ ...cell, textAlign: "left", whiteSpace: "normal" }}>이유</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shownAdvice.data.suggestions.map((suggestion) => (
                        <tr key={suggestion.field}>
                          <td style={{ ...cell, textAlign: "left" }}>{SUGGESTION_LABELS[suggestion.field] ?? suggestion.field}</td>
                          <td style={cell}>{formatSuggested(suggestion.field, suggestion.current)}</td>
                          <td style={{ ...cell, fontWeight: 700 }}>{formatSuggested(suggestion.field, suggestion.suggested)}</td>
                          <td style={{ ...cell, textAlign: "left", whiteSpace: "normal" }}>{suggestion.reason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <p style={{ fontSize: "12px", color: "var(--gray-500)", margin: "8px 0 0" }}>
                제안일 뿐 요금은 바뀌지 않았습니다. 평일·주말 1박은 위 가격 캘린더의 기본 요금에서, 할인·청소비는 아래 규칙 폼에서 저장하세요. · 비교 숙소{" "}
                {shownAdvice.data.basedOn.similarCount}곳
                {shownAdvice.data.basedOn.staleCount > 0 && ` (오래된 확인 ${shownAdvice.data.basedOn.staleCount}곳 포함)`} ·{" "}
                {shownAdvice.data.model}
              </p>
            </div>
          )}
        </div>
      )}

      <div className="grid grid-cols-2 gap-4" style={{ alignItems: "start" }}>
        <div>
          <h4 style={{ fontSize: "15px", marginBottom: "8px" }}>
            목록 {report ? `(${report.listings.length}/${report.maxListings})` : ""}
          </h4>
          {report && report.listings.length === 0 && (
            <p style={{ fontSize: "12.5px", color: "var(--gray-500)" }}>아직 없습니다. 오른쪽 폼으로 추가하세요.</p>
          )}
          {report?.listings.map((listing) => (
            <div
              key={listing.id}
              style={{
                border: `1px solid ${editingId === listing.id ? "var(--secondary)" : "var(--gray-200)"}`,
                borderRadius: "var(--border-radius-md)",
                padding: "10px 12px",
                marginBottom: "10px",
                fontSize: "12.5px",
                opacity: listing.similar ? 1 : 0.7,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", gap: "8px", alignItems: "center" }}>
                <a
                  href={listing.url}
                  target="_blank"
                  rel="noopener noreferrer nofollow"
                  style={{ fontSize: "14px", fontWeight: 700, display: "inline-flex", alignItems: "center", gap: "4px", wordBreak: "break-all" }}
                >
                  {listing.name} <ExternalLink size={12} />
                </a>
                <div style={{ display: "flex", gap: "6px", flexShrink: 0 }}>
                  <button
                    className="btn btn-secondary"
                    style={smallButton}
                    onClick={() => startEdit(listing)}
                    disabled={busy !== null}
                    aria-label={`${listing.name} 고치기`}
                  >
                    <Pencil size={12} />
                  </button>
                  {confirming === listing.id ? (
                    <>
                      <button className="btn btn-danger" style={smallButton} onClick={() => remove(listing)} disabled={busy !== null}>
                        삭제
                      </button>
                      <button className="btn btn-secondary" style={smallButton} onClick={() => setConfirming(null)}>
                        취소
                      </button>
                    </>
                  ) : (
                    <button
                      className="btn btn-secondary"
                      style={smallButton}
                      onClick={() => setConfirming(listing.id)}
                      disabled={busy !== null}
                      aria-label={`${listing.name} 삭제`}
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
              </div>
              <div style={{ color: "var(--gray-500)", marginTop: "4px" }}>
                {listing.platform} · {specsOf(listing)}
                {!listing.similar && " · 침실 수가 달라 비교에서 뺌"}
              </div>
              <div style={{ marginTop: "4px" }}>{pricesOf(listing)}</div>
              <div style={{ marginTop: "4px", color: listing.stale ? "var(--accent)" : "var(--gray-500)" }}>
                {listing.checkedOn} 확인{listing.stale && ` · ${report.staleAfterDays}일이 지나 다시 확인 필요`}
              </div>
              {listing.note && <div style={{ marginTop: "4px", color: "var(--gray-700)" }}>{listing.note}</div>}
            </div>
          ))}
        </div>

        <form onSubmit={save}>
          <h4 style={{ fontSize: "15px", marginBottom: "8px" }}>{editingId ? "숙소 고치기" : "숙소 추가"}</h4>
          {full && !editingId ? (
            <p style={{ fontSize: "12.5px", color: "var(--accent)" }}>
              빌라마다 {report.maxListings}곳까지 넣을 수 있습니다. 하나를 지운 뒤 추가하세요.
            </p>
          ) : (
            <>
              <div style={{ ...infoBox, marginBottom: "12px" }}>
                <label
                  htmlFor={`competitor-${villaId}-paste`}
                  style={{ ...labelStyle, display: "flex", alignItems: "center", gap: "6px", fontWeight: 700 }}
                >
                  <ClipboardPaste size={14} /> 숙소 페이지 글을 붙여 넣으면 Claude가 아래 칸을 채웁니다
                </label>
                <textarea
                  id={`competitor-${villaId}-paste`}
                  className="form-control"
                  rows={4}
                  maxLength={report?.listingExtract?.maxLength}
                  placeholder="Airbnb·Booking.com 등에서 날짜·인원을 넣고 연 숙소 페이지에서 Ctrl+A, Ctrl+C로 복사한 글을 여기에 붙여 넣으세요."
                  value={pasteText}
                  onChange={(e) => setPasteText(e.target.value)}
                  style={{ margin: "6px 0 8px", fontSize: "12.5px", width: "100%", boxSizing: "border-box", resize: "vertical" }}
                />
                <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={smallButton}
                    onClick={readPastedListing}
                    disabled={!extractAvailable || reading || pasteText.trim().length < 20}
                  >
                    <Sparkles size={13} /> {reading ? "Claude가 읽는 중..." : "Claude로 칸 채우기"}
                  </button>
                  <span style={{ fontSize: "12px", color: "var(--gray-500)" }}>
                    {extractAvailable
                      ? `붙여 넣은 글만 Claude에 보냅니다. 저장은 하지 않으니 채운 값을 확인한 뒤 ${editingId ? "저장" : "추가"}을 누르세요. 한 번에 유료 호출 한 번, 빌라마다 한 시간에 ${report.listingExtract.perHour}번까지.`
                      : "서버에 ANTHROPIC_API_KEY가 없어 꺼져 있습니다. 아래 칸에 직접 넣으세요."}
                  </span>
                </div>
                {pasteError && (
                  <p role="alert" style={{ margin: "8px 0 0", color: "var(--accent)", fontSize: "12.5px" }}>
                    {pasteError}
                  </p>
                )}
                {pasteNotice && (
                  <div role="status" style={{ margin: "8px 0 0", fontSize: "12.5px", color: "var(--gray-700)" }}>
                    {pasteNotice.map((line) => (
                      <p key={line} style={{ margin: "2px 0" }}>
                        {line}
                      </p>
                    ))}
                  </div>
                )}
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                {FIELDS.map(({ key, label, type, options, wide, ...attributes }) => (
                  <div key={key} className="form-group" style={{ marginBottom: 0, gridColumn: wide ? "1 / -1" : undefined }}>
                    <label htmlFor={`competitor-${villaId}-${key}`} style={labelStyle}>
                      {label}
                    </label>
                    {options ? (
                      <select
                        id={`competitor-${villaId}-${key}`}
                        className="form-control"
                        value={form[key]}
                        onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))}
                      >
                        {options.map(([value, optionLabel]) => (
                          <option key={value} value={value}>
                            {optionLabel}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        id={`competitor-${villaId}-${key}`}
                        className="form-control"
                        type={type ?? "text"}
                        max={type === "date" ? today : attributes.max}
                        min={attributes.min}
                        step={attributes.step}
                        maxLength={attributes.maxLength}
                        placeholder={type === "date" ? undefined : attributes.placeholder}
                        value={form[key]}
                        onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))}
                        required={label.endsWith("*")}
                      />
                    )}
                  </div>
                ))}
              </div>
              <p style={{ fontSize: "12px", color: "var(--gray-500)", margin: "8px 0 12px" }}>
                확인한 날을 비우면 오늘로 저장합니다. 가격을 다시 확인했다면 날짜도 고쳐 주세요.
              </p>
              <div style={{ display: "flex", gap: "8px" }}>
                <button className="btn btn-primary" style={{ ...smallButton, justifyContent: "center" }} disabled={busy !== null}>
                  {busy === "save" ? "저장 중..." : editingId ? "저장" : "추가"}
                </button>
                {editingId && (
                  <button type="button" className="btn btn-secondary" style={smallButton} onClick={resetForm}>
                    고치기 취소
                  </button>
                )}
              </div>
            </>
          )}
        </form>
      </div>
    </div>
  );
}
