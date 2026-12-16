import { useContext, useState } from "react";
import { DollarSign } from "lucide-react";
import { AppContext } from "../context/AppContextStore";
import { taxPercent } from "../utils/villaHelpers";
import { addMonths, todayInVillaTz } from "../../lib/dates.js";

// A villa's prices, weekend price, long-stay discounts, guest limit and stay
// rules (PLAN P2-1, P2-3), saved with PUT /api/properties/:villaId. Quotes and
// bookings read these values; the screens show them. Host only
// (AdminContent). Mount it with a key that changes with the villa and once its
// values have loaded: the draft starts from them.

// Percentages are typed as percent and saved as fractions (12 → 0.12).
const PERCENT_FIELDS = { taxPercent: "taxRate", weeklyPercent: "weeklyDiscount", monthlyPercent: "monthlyDiscount" };

const SECTIONS = [
  {
    title: "요금 (USD)",
    fields: [
      { key: "pricePerNight", label: "기본 1박 요금", step: "0.01", min: "1" },
      { key: "weekendPrice", label: "주말 1박 요금 (금·토 밤)", step: "0.01", min: "1", optional: true },
      { key: "cleaningFee", label: "청소비 (예약당)", step: "0.01", min: "0" },
      { key: "taxPercent", label: "세금·봉사료 (%)", step: "0.01", min: "0", max: "99.99" },
    ],
  },
  {
    title: "장기 숙박 할인 (%, 최대 20)",
    fields: [
      { key: "weeklyPercent", label: "주간 할인 (7박 이상)", step: "0.01", min: "0", max: "20" },
      { key: "monthlyPercent", label: "월간 할인 (28박 이상)", step: "0.01", min: "0", max: "20" },
    ],
  },
  {
    title: "인원·숙박 규칙",
    fields: [
      { key: "capacity", label: "최대 인원", step: "1", min: "1", max: "100" },
      { key: "bookingWindowMonths", label: "예약 가능 기간 (오늘부터 몇 개월 앞까지)", step: "1", min: "1", max: "36" },
      { key: "minNights", label: "최소 숙박일", step: "1", min: "1", max: "365" },
      { key: "maxNights", label: "최대 숙박일", step: "1", min: "1", max: "365" },
    ],
  },
];
const FIELDS = SECTIONS.flatMap((section) => section.fields);

const draftOf = (pricing) =>
  pricing
    ? {
        pricePerNight: String(pricing.pricePerNight),
        weekendPrice: pricing.weekendPrice === null ? "" : String(pricing.weekendPrice),
        cleaningFee: String(pricing.cleaningFee),
        taxPercent: taxPercent(pricing.taxRate),
        weeklyPercent: taxPercent(pricing.weeklyDiscount),
        monthlyPercent: taxPercent(pricing.monthlyDiscount),
        capacity: String(pricing.capacity),
        minNights: String(pricing.minNights),
        maxNights: String(pricing.maxNights),
        bookingWindowMonths: String(pricing.bookingWindowMonths),
      }
    : null;

// The fields that differ from what is saved, in the API's terms. An empty
// weekend price is null: weekends at the base price.
const changedFields = (draft, saved) => {
  const changes = {};
  for (const { key } of FIELDS) {
    if (draft[key].trim() === saved[key]) continue;
    if (key === "weekendPrice" && draft[key].trim() === "") {
      changes.weekendPrice = null;
      continue;
    }
    const value = Number(draft[key]);
    if (PERCENT_FIELDS[key]) changes[PERCENT_FIELDS[key]] = Math.round(value * 100) / 10000;
    else changes[key] = value;
  }
  return changes;
};

// The largest discount, in percent (D12; the server checks it too).
const MAX_DISCOUNT_PERCENT = 20;

// What the host should know about the discounts typed: ones no stay can get.
const discountWarningsOf = (draft) => {
  const weekly = Number(draft.weeklyPercent) || 0;
  const monthly = Number(draft.monthlyPercent) || 0;
  const maxNights = Number(draft.maxNights);
  const warnings = [];
  if (Number.isInteger(maxNights) && maxNights < 7 && (weekly > 0 || monthly > 0)) {
    warnings.push(`최대 숙박일이 ${maxNights}박이라 할인이 적용될 숙박이 없습니다.`);
  } else if (Number.isInteger(maxNights) && maxNights < 28 && monthly > 0) {
    warnings.push(`최대 숙박일이 ${maxNights}박이라 월간 할인이 적용될 숙박이 없습니다.`);
  }
  if (monthly > 0 && monthly <= weekly) {
    warnings.push("월간 할인이 주간 할인보다 크지 않아, 28박 이상 숙박에도 주간 할인이 적용됩니다.");
  }
  return warnings;
};

const wholeMonths = (value) => {
  const months = Number(value);
  return Number.isInteger(months) && months >= 1 && months <= 36 ? months : null;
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
    const missing = FIELDS.some(({ key, optional }) => {
      const text = draft[key].trim();
      if (text === "") return !optional;
      return !Number.isFinite(Number(text));
    });
    if (missing) {
      setMessage({ text: "주말 요금 외의 모든 칸에 숫자를 입력하세요.", error: true });
      return;
    }
    if (["weeklyPercent", "monthlyPercent"].some((key) => Number(draft[key]) > MAX_DISCOUNT_PERCENT)) {
      setMessage({ text: `할인은 ${MAX_DISCOUNT_PERCENT}%까지 정할 수 있습니다.`, error: true });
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

  // The last check-out date the booking window allows today, as the server
  // computes it (lib/stayRules.js bookingWindowEnd).
  const months = wholeMonths(draft.bookingWindowMonths);
  const lastCheckOut = months ? addMonths(todayInVillaTz(), months) : null;
  const hint = { fontSize: "12px", color: "var(--gray-500)", margin: "8px 0 0" };
  const discountWarnings = discountWarningsOf(draft);

  return (
    <div
      className="form-group"
      style={{ border: "1px solid var(--gray-200)", borderRadius: "12px", padding: "16px" }}
    >
      <label style={{ display: "flex", alignItems: "center", gap: "6px", marginBottom: "12px" }}>
        <DollarSign size={14} /> 요금·할인·숙박 규칙
      </label>
      {SECTIONS.map((section) => (
        <fieldset key={section.title} style={{ border: "none", padding: 0, margin: "0 0 16px" }}>
          <legend style={{ fontSize: "13px", fontWeight: 700, marginBottom: "8px" }}>{section.title}</legend>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
            {section.fields.map(({ key, label, step, min, max, optional }) => (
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
                  placeholder={optional ? `비우면 기본 요금 (${saved.pricePerNight})` : undefined}
                  value={draft[key]}
                  onChange={(e) => {
                    setDraft((current) => ({ ...current, [key]: e.target.value }));
                    setMessage({ text: "", error: false });
                  }}
                />
              </div>
            ))}
          </div>
          {section.title.startsWith("장기") && (
            <>
              <p style={hint}>
                숙박 요금(청소비 제외)에서 빼고, 둘 다 해당하면 큰 쪽 하나만 적용합니다. 0이면 할인하지 않습니다.
              </p>
              {discountWarnings.map((warning) => (
                <p key={warning} style={{ ...hint, color: "var(--accent)" }}>
                  {warning}
                </p>
              ))}
            </>
          )}
          {section.title.startsWith("인원") && lastCheckOut && (
            <p style={hint}>오늘 기준 {lastCheckOut} 체크아웃까지 예약을 받습니다. 날마다 하루씩 늘어납니다.</p>
          )}
        </fieldset>
      ))}
      <p style={{ fontSize: "12px", color: "var(--gray-500)", margin: "0 0 12px" }}>
        세금·봉사료는 할인 뒤 숙박 요금(청소비 제외)에 붙고 달러 단위로 반올림됩니다. 날짜별 가격과 시즌(기간별 요금·최소
        숙박일)은 위 가격 캘린더에서 정합니다. 우선순위는 날짜별 가격 &gt; 시즌 &gt; 주말 요금 &gt; 기본가입니다. 최대
        숙박일은 앞으로 남은 시즌의 최소 숙박일보다 짧게 줄일 수 없습니다. 이미 받은 예약의 금액은 바뀌지 않습니다.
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
