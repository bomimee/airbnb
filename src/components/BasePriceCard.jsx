import { useState } from "react";
import { AlertTriangle, DollarSign, Pencil, Trash2 } from "lucide-react";
import { useVillas } from "../context/contexts";
import { seasonDatesLabel, seasonPriceLabel } from "../utils/seasonForm";

// The villa's usual nightly prices (PLAN P2-9) at the top of the host's price
// calendar: a weekday price and an optional weekend price (Friday and Saturday
// nights). They price every night without a date price or a season, so saving
// them changes the whole calendar for new bookings; a booking keeps the amount
// it was made for (invariant 5). Saved with PUT /api/properties/:villaId,
// only the fields that changed. Mount it once the villa's prices have loaded,
// keyed on the villa: the draft starts from them.
//
// What hides them is listed with a way out: the date prices and fixed-price
// seasons still to come (`rules`, `seasons`), which price their nights first.
// A percentage season follows these prices, so it is not listed.

const textOf = (price) => (price === null || price === undefined ? "" : String(Number(price)));

const ruleDatesLabel = (rule) => (rule.start_date === rule.end_date ? rule.start_date : `${rule.start_date} ~ ${rule.end_date}`);

export default function BasePriceCard({ villaId, rules, seasons, onRemoveRule, onEditSeason }) {
  const { villaProperties, updateVillaPricing } = useVillas();
  const pricing = villaProperties[villaId];
  const [weekday, setWeekday] = useState(() => textOf(pricing.pricePerNight));
  const [weekend, setWeekend] = useState(() => textOf(pricing.weekendPrice));
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState({ text: "", error: false });

  const typed = (setter) => (e) => {
    setter(e.target.value);
    setMessage({ text: "", error: false });
  };

  const handleSave = async () => {
    const weekdayPrice = Number(weekday);
    if (weekday.trim() === "" || !Number.isFinite(weekdayPrice) || weekdayPrice < 1) {
      setMessage({ text: "평일 1박 요금을 1달러 이상으로 입력하세요.", error: true });
      return;
    }
    const weekendPrice = weekend.trim() === "" ? null : Number(weekend);
    if (weekendPrice !== null && (!Number.isFinite(weekendPrice) || weekendPrice < 1)) {
      setMessage({ text: "주말 1박 요금은 1달러 이상으로 입력하거나 비워 두세요.", error: true });
      return;
    }
    const changes = {};
    if (weekdayPrice !== Number(pricing.pricePerNight)) changes.pricePerNight = weekdayPrice;
    const savedWeekend = pricing.weekendPrice === null ? null : Number(pricing.weekendPrice);
    if (weekendPrice !== savedWeekend) changes.weekendPrice = weekendPrice;
    if (Object.keys(changes).length === 0) {
      setMessage({ text: "바뀐 값이 없습니다.", error: false });
      return;
    }
    setSaving(true);
    const result = await updateVillaPricing(villaId, changes);
    setSaving(false);
    if (!result.ok) {
      setMessage({ text: `저장하지 못했습니다: ${result.error}`, error: true });
      return;
    }
    setWeekday(textOf(weekdayPrice));
    setWeekend(textOf(weekendPrice));
    setMessage({
      text:
        rules.length + seasons.length > 0
          ? "기본 요금을 저장했습니다. 아래 날짜별 가격·시즌이 있는 날을 뺀 모든 밤에 새 예약부터 적용됩니다."
          : "기본 요금을 저장했습니다. 달력의 모든 밤에 새 예약부터 적용됩니다.",
      error: false,
    });
  };

  const hint = { fontSize: "12px", color: "var(--gray-500)", margin: "8px 0 0", lineHeight: 1.5 };
  const iconButton = { background: "none", border: "none", cursor: "pointer", padding: "4px", display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "12px" };
  const overrideRow = { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", padding: "4px 0" };

  return (
    <div
      style={{
        border: "1px solid var(--gray-200)",
        borderRadius: "12px",
        padding: "16px",
        marginBottom: "16px",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: "6px", fontWeight: 700, fontSize: "14px", marginBottom: "12px" }}>
        <DollarSign size={14} /> 기본 요금 (달력 전체, USD)
      </div>
      <div style={{ display: "flex", gap: "12px", flexWrap: "wrap", alignItems: "flex-end" }}>
        <div className="form-group" style={{ marginBottom: 0, flex: "1 1 160px" }}>
          <label htmlFor={`base-price-${villaId}-weekday`} style={{ fontSize: "12px" }}>
            평일 1박 요금 (일~목 밤)
          </label>
          <input
            id={`base-price-${villaId}-weekday`}
            type="number"
            className="form-control"
            step="0.01"
            min="1"
            value={weekday}
            onChange={typed(setWeekday)}
          />
        </div>
        <div className="form-group" style={{ marginBottom: 0, flex: "1 1 160px" }}>
          <label htmlFor={`base-price-${villaId}-weekend`} style={{ fontSize: "12px" }}>
            주말 1박 요금 (금·토 밤, 선택)
          </label>
          <input
            id={`base-price-${villaId}-weekend`}
            type="number"
            className="form-control"
            step="0.01"
            min="1"
            placeholder="비우면 평일과 같음"
            value={weekend}
            onChange={typed(setWeekend)}
          />
        </div>
        <button
          type="button"
          className="btn btn-primary"
          onClick={handleSave}
          disabled={saving}
          style={{ flexShrink: 0, whiteSpace: "nowrap" }}
        >
          {saving ? "저장 중..." : "기본 요금 저장"}
        </button>
      </div>
      {message.text && (
        <p
          role={message.error ? "alert" : "status"}
          style={{ fontSize: "13px", margin: "10px 0 0", color: message.error ? "var(--accent)" : "#22783e" }}
        >
          {message.text}
        </p>
      )}
      <p style={hint}>
        날짜별 가격이나 고정가 시즌이 없는 모든 밤에 적용됩니다. 금요일·토요일에 묵는 밤이 주말입니다(토·일 체크아웃). 이미
        받은 예약의 금액은 바뀌지 않습니다.
      </p>
      {rules.length + seasons.length > 0 && (
        <div
          role="note"
          style={{
            marginTop: "12px",
            padding: "10px 14px",
            borderRadius: "10px",
            backgroundColor: "rgba(231, 111, 81, 0.08)",
            border: "1px solid rgba(231, 111, 81, 0.25)",
            fontSize: "13px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "6px", fontWeight: 700, color: "var(--accent)", marginBottom: "6px" }}>
            <AlertTriangle size={14} /> 이 날짜에는 기본 요금 대신 아래 요금이 적용됩니다
          </div>
          {rules.map((rule) => (
            <div key={`rule-${rule.id}`} style={overrideRow}>
              <span>
                날짜별 가격{rule.label ? ` '${rule.label}'` : ""} · {ruleDatesLabel(rule)} · 1박 ${Number(rule.price_per_night)}
                <span style={{ color: "var(--gray-500)" }}> (금·토 포함 매일)</span>
              </span>
              <button
                type="button"
                onClick={() => onRemoveRule(rule)}
                aria-label={`${ruleDatesLabel(rule)} 날짜별 가격 지우기`}
                style={{ ...iconButton, color: "var(--danger)", flexShrink: 0 }}
              >
                <Trash2 size={14} /> 지우기
              </button>
            </div>
          ))}
          {seasons.map((season) => (
            <div key={`season-${season.id}`} style={overrideRow}>
              <span>
                시즌 &apos;{season.name}&apos; · {seasonDatesLabel(season)} · {seasonPriceLabel(season)}
                {season.weekend_price === null && <span style={{ color: "var(--gray-500)" }}> (주말 요금 없음: 금·토도 같은 요금)</span>}
              </span>
              <button
                type="button"
                onClick={() => onEditSeason(season)}
                aria-label={`시즌 ${season.name} 수정`}
                style={{ ...iconButton, color: "var(--secondary)", flexShrink: 0 }}
              >
                <Pencil size={14} /> 수정
              </button>
            </div>
          ))}
          <p style={{ ...hint, margin: "6px 0 0" }}>
            기본 요금이 보이게 하려면 날짜별 가격을 지우세요. 시즌은 수정에서 주말 1박 요금을 넣거나 시즌 목록에서 삭제할 수 있습니다.
          </p>
        </div>
      )}
    </div>
  );
}
