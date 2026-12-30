import { Pencil, Plus, Tag, Trash2 } from "lucide-react";
import useDialog from "../hooks/useDialog";
import { seasonDatesLabel, seasonMinNightsLabel, seasonPriceLabel } from "../utils/seasonForm";

// A villa's seasons (PLAN P2-5) on the host's price calendar (P2-4): the list
// and the form that adds or edits one. HostPriceCalendar keeps the state and
// talks to the API; the server checks every field and its messages are shown
// as they come.

const hint = { fontSize: "12px", color: "var(--gray-500)", margin: "4px 0 0", lineHeight: 1.5 };

// The seasons, with edit and remove. A one-year season that has ended can only
// be removed (the server keeps edits to seasons not yet over).
export default function PriceSeasons({ seasons, today, villaMinNights, onAdd, onEdit, onRemove }) {
  return (
    <div style={{ marginTop: "20px", borderTop: "1px solid var(--gray-200)", paddingTop: "16px" }}>
      <div className="flex align-center justify-between" style={{ marginBottom: "8px" }}>
        <h4 style={{ fontSize: "14px", color: "var(--gray-700)", display: "flex", alignItems: "center", gap: "6px" }}>
          <Tag size={14} /> 시즌 요금
        </h4>
        <button
          className="btn btn-secondary"
          onClick={onAdd}
          style={{ padding: "6px 12px", fontSize: "13px", display: "flex", alignItems: "center", gap: "4px" }}
        >
          <Plus size={14} /> 시즌 추가
        </button>
      </div>
      <p style={{ ...hint, margin: "0 0 12px" }}>
        시즌 기간의 밤은 시즌 요금으로 바뀌고, 나머지 밤은 기본 요금 그대로입니다. 시즌 요금은 평일·주말(금·토 밤)을 따로
        정하거나(주말을 비우면 평일과 같음), 평소 요금 대비 %로 정합니다(금·토 밤은 주말 요금, 나머지는 평일 요금에 적용).
        우선순위: 날짜별 가격 &gt; 시즌 &gt; 기본 요금. 같은 날에 그해 시즌과 매년 시즌이 겹치면 그해 시즌이 이깁니다.
        달력에서 이어진 날짜를 고르고 &quot;시즌으로 지정&quot;을 누르면 그 기간으로 시작합니다.
      </p>
      {seasons.length === 0 ? (
        <p style={{ fontSize: "13px", color: "var(--gray-500)" }}>등록된 시즌이 없습니다.</p>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
          {seasons.map((season) => {
            const ended = !season.yearly && season.end_date < today;
            return (
              <div
                key={season.id}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "8px",
                  padding: "10px 14px",
                  borderRadius: "8px",
                  backgroundColor: "rgba(180, 83, 9, 0.06)",
                  border: "1px solid rgba(180, 83, 9, 0.2)",
                  fontSize: "13px",
                  opacity: ended ? 0.6 : 1,
                }}
              >
                <div>
                  <strong style={{ color: "#B45309" }}>{season.name}</strong>
                  <span style={{ marginLeft: "8px" }}>{seasonPriceLabel(season)}</span>
                  <span style={{ color: "var(--gray-500)", marginLeft: "8px" }}>{seasonDatesLabel(season)}</span>
                  <span style={{ color: "var(--gray-500)", marginLeft: "8px" }}>
                    {seasonMinNightsLabel(season, seasons, villaMinNights)}
                  </span>
                  {ended && <span style={{ marginLeft: "8px", fontSize: "11px", color: "var(--gray-500)" }}>(지난 시즌)</span>}
                </div>
                <div className="flex gap-1">
                  {!ended && (
                    <button
                      onClick={() => onEdit(season)}
                      title="수정"
                      aria-label={`${season.name} 시즌 수정`}
                      style={{ background: "none", border: "none", color: "#B45309", cursor: "pointer", padding: "4px" }}
                    >
                      <Pencil size={14} />
                    </button>
                  )}
                  <button
                    onClick={() => onRemove(season)}
                    title="삭제"
                    aria-label={`${season.name} 시즌 삭제`}
                    style={{ background: "none", border: "none", color: "var(--danger)", cursor: "pointer", padding: "4px" }}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// The add/edit form, in a dialog. `onChange(changes)` edits the draft.
export function SeasonForm({ draft, villaMinNights, villaMaxNights, onChange, onSave, onCancel }) {
  const dialog = useDialog(true, draft.saving ? null : onCancel);
  const field = (key) => ({
    id: `season-${key}`,
    value: draft[key],
    onChange: (e) => onChange({ [key]: e.target.value }),
  });
  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        backgroundColor: "rgba(0,0,0,0.4)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 9999,
      }}
      onClick={() => !draft.saving && onCancel()}
    >
      <div
        className="card"
        ref={dialog}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={draft.id ? "시즌 수정" : "시즌 추가"}
        style={{ padding: "28px", width: "440px", maxWidth: "92vw", maxHeight: "90vh", overflowY: "auto" }}
        onClick={(e) => e.stopPropagation()}
      >
        <h3 style={{ fontSize: "16px", marginBottom: "16px" }}>{draft.id ? "시즌 수정" : "시즌 추가"}</h3>
        <div className="form-group">
          <label htmlFor="season-name">이름</label>
          <input type="text" className="form-control" maxLength={40} placeholder="예: 성수기, 연말 피크" {...field("name")} />
        </div>
        <div className="form-group">
          <label style={{ display: "flex", alignItems: "center", gap: "6px", fontWeight: "normal" }}>
            <input type="checkbox" checked={draft.yearly} onChange={(e) => onChange({ yearly: e.target.checked })} />
            매년 반복
          </label>
          <p style={hint}>
            {draft.yearly
              ? "연도는 보지 않고 월·일만 씁니다. 12/20 ~ 1/5처럼 해를 넘길 수 있고, 2월 29일로 시작하거나 끝날 수는 없습니다."
              : "고른 날짜에만 적용됩니다. 매년 같은 시기라면 매년 반복을 켜세요."}
          </p>
        </div>
        <div className="flex gap-2">
          <div className="form-group" style={{ flex: 1 }}>
            <label htmlFor="season-startDate">시작일</label>
            <input type="date" className="form-control" {...field("startDate")} />
          </div>
          <div className="form-group" style={{ flex: 1 }}>
            <label htmlFor="season-endDate">마지막 날 (포함)</label>
            <input type="date" className="form-control" min={draft.startDate || undefined} {...field("endDate")} />
          </div>
        </div>
        <div className="form-group">
          <label>요금</label>
          <div className="flex gap-2" style={{ marginBottom: "8px", fontSize: "13px" }}>
            {[
              ["fixed", "평일·주말 1박 요금 (USD)"],
              ["percent", "평소 요금 대비 %"],
            ].map(([mode, label]) => (
              <label key={mode} style={{ display: "flex", alignItems: "center", gap: "4px", fontWeight: "normal" }}>
                <input type="radio" name="season-mode" checked={draft.mode === mode} onChange={() => onChange({ mode })} />
                {label}
              </label>
            ))}
          </div>
          {draft.mode === "percent" ? (
            <>
              <input
                type="number"
                className="form-control"
                step="0.01"
                min="-50"
                max="300"
                placeholder="예: 20 (20% 올림), -10 (10% 내림)"
                aria-label="평소 요금 대비 %"
                {...field("percent")}
              />
              <p style={hint}>-50 ~ +300. 금·토 밤은 주말 요금에, 나머지 밤은 평일 요금에 적용됩니다.</p>
            </>
          ) : (
            <>
              <div className="flex gap-2">
                <div style={{ flex: 1, minWidth: 0 }}>
                  <label htmlFor="season-price" style={{ fontSize: "12px", fontWeight: "normal" }}>
                    평일 1박
                  </label>
                  <input type="number" className="form-control" step="0.01" min="1" placeholder="예: 250" {...field("price")} />
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <label htmlFor="season-weekendPrice" style={{ fontSize: "12px", fontWeight: "normal" }}>
                    주말 1박 (금·토 밤)
                  </label>
                  <input
                    type="number"
                    className="form-control"
                    step="0.01"
                    min="1"
                    placeholder="비우면 평일과 같음"
                    {...field("weekendPrice")}
                  />
                </div>
              </div>
              <p style={hint}>이 시즌의 밤에만 적용됩니다. 금요일·토요일에 묵는 밤이 주말입니다(일요일 체크아웃까지).</p>
            </>
          )}
        </div>
        <div className="form-group" style={{ marginBottom: "20px" }}>
          <label htmlFor="season-minNights">최소 숙박일 (선택)</label>
          <input
            type="number"
            className="form-control"
            step="1"
            min="1"
            max={villaMaxNights ?? undefined}
            placeholder={`비우면 기본 (${villaMinNights ?? "-"}박)`}
            {...field("minNights")}
          />
          <p style={hint}>
            이 시즌에 체크인하는 숙박에 적용됩니다. 빌라 최대 숙박일({villaMaxNights ?? "-"}박)보다 길 수 없습니다.
            {!draft.yearly && " 비우면 그 날을 덮는 매년 시즌의 값, 없으면 빌라 기본값을 씁니다."}
          </p>
        </div>
        {draft.error && (
          <div
            role="alert"
            style={{
              marginBottom: "16px",
              padding: "10px 14px",
              borderRadius: "10px",
              backgroundColor: "rgba(231, 111, 81, 0.12)",
              color: "var(--accent)",
              fontSize: "13px",
              border: "1px solid rgba(231, 111, 81, 0.2)",
            }}
          >
            {draft.error}
          </div>
        )}
        <div className="flex gap-2">
          <button className="btn btn-primary" style={{ flex: 1 }} disabled={draft.saving} onClick={onSave}>
            {draft.saving ? "저장 중..." : "저장"}
          </button>
          <button className="btn btn-secondary" disabled={draft.saving} onClick={onCancel}>
            취소
          </button>
        </div>
      </div>
    </div>
  );
}
