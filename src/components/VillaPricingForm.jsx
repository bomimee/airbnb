import { useContext, useState } from "react";
import { DollarSign } from "lucide-react";
import { AppContext } from "../context/AppContextStore";
import { taxPercent } from "../utils/villaHelpers";

// A villa's prices, guest limit and stay rules (PLAN P2-1), saved with
// PUT /api/properties/:villaId. Quotes and bookings read these values; the
// screens show them. Host only (AdminContent). Mount it with a key that
// changes with the villa and once its values have loaded: the draft starts
// from them.

const FIELDS = [
  { key: "pricePerNight", label: "기본 1박 요금 (USD)", step: "0.01", min: "1" },
  { key: "cleaningFee", label: "청소비 (USD, 예약당)", step: "0.01", min: "0" },
  { key: "taxPercent", label: "세금·봉사료 (%)", step: "0.01", min: "0", max: "99.99" },
  { key: "capacity", label: "최대 인원", step: "1", min: "1", max: "100" },
  { key: "minNights", label: "최소 숙박일", step: "1", min: "1", max: "365" },
  { key: "maxNights", label: "최대 숙박일", step: "1", min: "1", max: "365" },
  { key: "bookingWindowMonths", label: "예약 가능 기간 (개월 앞까지)", step: "1", min: "1", max: "36" },
];

const draftOf = (pricing) =>
  pricing
    ? {
        pricePerNight: String(pricing.pricePerNight),
        cleaningFee: String(pricing.cleaningFee),
        taxPercent: taxPercent(pricing.taxRate),
        capacity: String(pricing.capacity),
        minNights: String(pricing.minNights),
        maxNights: String(pricing.maxNights),
        bookingWindowMonths: String(pricing.bookingWindowMonths),
      }
    : null;

// The fields that differ from what is saved, in the API's terms. The tax is
// typed as a percentage and saved as a fraction (12 → 0.12).
const changedFields = (draft, saved) => {
  const changes = {};
  for (const { key } of FIELDS) {
    if (draft[key] === saved[key]) continue;
    const value = Number(draft[key]);
    if (key === "taxPercent") changes.taxRate = Math.round(value * 100) / 10000;
    else changes[key] = value;
  }
  return changes;
};

export default function VillaPricingForm({ villaId }) {
  const { villaProperties, updateVillaPricing } = useContext(AppContext);
  const pricing = villaProperties[villaId] || null;
  const [draft, setDraft] = useState(() => draftOf(pricing));
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState({ text: "", error: false });

  if (!pricing || !draft) {
    return (
      <div className="form-group" style={{ fontSize: "13px", color: "var(--gray-500)" }}>
        요금 정보를 불러오는 중...
      </div>
    );
  }

  const saved = draftOf(pricing);
  const handleSave = async () => {
    if (FIELDS.some(({ key }) => draft[key].trim() === "" || !Number.isFinite(Number(draft[key])))) {
      setMessage({ text: "모든 칸에 숫자를 입력하세요.", error: true });
      return;
    }
    const changes = changedFields(draft, saved);
    if (Object.keys(changes).length === 0) {
      setMessage({ text: "바뀐 값이 없습니다.", error: false });
      return;
    }
    setSaving(true);
    const result = await updateVillaPricing(villaId, changes);
    setSaving(false);
    setMessage(
      result.ok
        ? { text: "요금과 숙박 규칙을 저장했습니다. 새 견적과 예약부터 적용됩니다.", error: false }
        : { text: `저장하지 못했습니다: ${result.error}`, error: true },
    );
  };

  return (
    <div
      className="form-group"
      style={{ border: "1px solid var(--gray-200)", borderRadius: "12px", padding: "16px" }}
    >
      <label style={{ display: "flex", alignItems: "center", gap: "6px", marginBottom: "12px" }}>
        <DollarSign size={14} /> 요금·인원·숙박 규칙 (USD)
      </label>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
        {FIELDS.map(({ key, label, step, min, max }) => (
          <div key={key} className="form-group" style={{ marginBottom: 0 }}>
            <label htmlFor={`pricing-${villaId}-${key}`} style={{ fontSize: "12px" }}>
              {label}
            </label>
            <input
              id={`pricing-${villaId}-${key}`}
              type="number"
              className="form-control"
              step={step}
              min={min}
              max={max}
              value={draft[key]}
              onChange={(e) => {
                setDraft((current) => ({ ...current, [key]: e.target.value }));
                setMessage({ text: "", error: false });
              }}
            />
          </div>
        ))}
      </div>
      <p style={{ fontSize: "12px", color: "var(--gray-500)", margin: "12px 0" }}>
        세금·봉사료는 숙박 요금(청소비 제외)에 붙고 달러 단위로 반올림됩니다. 기간별 요금은 위 달력의 "가격
        설정"에서 정합니다. 이미 받은 예약의 금액은 바뀌지 않습니다.
      </p>
      <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
        <button
          type="button"
          className="btn btn-primary"
          onClick={handleSave}
          disabled={saving}
          style={{ flexShrink: 0, whiteSpace: "nowrap" }}
        >
          {saving ? "저장 중..." : "요금·규칙 저장"}
        </button>
        {message.text && (
          <span
            role={message.error ? "alert" : "status"}
            style={{ fontSize: "13px", color: message.error ? "var(--accent)" : "#22783e" }}
          >
            {message.text}
          </span>
        )}
      </div>
    </div>
  );
}
