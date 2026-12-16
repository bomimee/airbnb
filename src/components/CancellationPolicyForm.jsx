import { useContext, useState } from "react";
import { RotateCcw } from "lucide-react";
import { AppContext } from "../context/AppContextStore";
import { MAX_CANCELLATION_TIERS, cancellationPolicyError } from "../../lib/cancellation.js";

// A villa's cancellation policy (PLAN P3-6), saved with PUT
// /api/properties/:villaId. New quotes and bookings take it; each booking keeps
// the policy it was made under (invariant 5). The server checks it again
// (lib/cancellation.js cancellationPolicyError). Host only (AdminContent).
// Mount it with a key that changes with the villa and once its values have
// loaded: the draft starts from them.

const KINDS = [
  { value: "full", label: "전액 환불", rate: false, keepFirstNight: false },
  { value: "firstNight", label: "첫날 요금 빼고 전액 환불", rate: false, keepFirstNight: true },
  { value: "percent", label: "일부 환불 (%)", rate: true, keepFirstNight: false },
  { value: "percentAfterFirstNight", label: "첫날 요금 빼고 일부 환불 (%)", rate: true, keepFirstNight: true },
];
const kindOf = (value) => KINDS.find((kind) => kind.value === value);

const rowOf = ({ daysBefore, refundRate, keepFirstNight }) => {
  const full = refundRate === 1;
  const value = keepFirstNight ? (full ? "firstNight" : "percentAfterFirstNight") : full ? "full" : "percent";
  return { daysBefore: String(daysBefore), kind: value, percent: full ? "" : String(Math.round(refundRate * 100)) };
};

const draftOf = (policy) => (policy ? policy.tiers.map(rowOf) : null);

// The policy the rows describe, or { error } in words the host reads. The
// server checks the same rules; its message is shown for anything else.
const policyOf = (rows) => {
  const tiers = [];
  for (const [index, row] of rows.entries()) {
    const kind = kindOf(row.kind);
    const daysBefore = Number(row.daysBefore);
    if (row.daysBefore.trim() === "" || !Number.isInteger(daysBefore) || daysBefore < 1 || daysBefore > 365) {
      return { error: `${index + 1}번째 구간: 며칠 전인지 1부터 365까지의 정수로 입력하세요.` };
    }
    let percent = 100;
    if (kind.rate) {
      percent = Number(row.percent);
      if (row.percent.trim() === "" || !Number.isInteger(percent) || percent < 1 || percent > 99) {
        return { error: `${index + 1}번째 구간: 환불 비율을 1부터 99까지의 정수(%)로 입력하세요. 100%는 "전액"을 고르세요.` };
      }
    }
    const previous = tiers[tiers.length - 1];
    if (previous && daysBefore >= previous.daysBefore) {
      return { error: "아래 구간일수록 체크인에 더 가까워야 합니다(며칠 전 숫자가 줄어야 합니다)." };
    }
    if (previous && percent > Math.round(previous.refundRate * 100)) {
      return { error: "아래 구간이 위 구간보다 더 많이 환불할 수 없습니다." };
    }
    if (previous?.keepFirstNight && !kind.keepFirstNight) {
      return { error: "첫날 요금을 빼는 구간 아래에는 첫날 요금을 빼는 구간만 둘 수 있습니다." };
    }
    tiers.push({ daysBefore, refundRate: percent / 100, ...(kind.keepFirstNight ? { keepFirstNight: true } : {}) });
  }
  const policy = { tiers };
  const error = cancellationPolicyError(policy);
  return error ? { error } : { policy };
};

export default function CancellationPolicyForm({ villaId }) {
  const { villaProperties, updateVillaPricing } = useContext(AppContext);
  const saved = villaProperties[villaId]?.cancellationPolicy || null;
  const [rows, setRows] = useState(() => draftOf(saved));
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState({ text: "", error: false });

  if (!saved || !rows) {
    return (
      <div className="form-group" style={{ fontSize: "13px", color: "var(--gray-500)" }}>
        취소 정책을 불러오는 중...
      </div>
    );
  }

  const edit = (index, changes) => {
    setRows((current) => current.map((row, i) => (i === index ? { ...row, ...changes } : row)));
    setMessage({ text: "", error: false });
  };
  // A new tier below the last one: half its days, half back, keeping the first
  // night if the last tier does (the rules policyOf checks).
  const addRow = () => {
    const last = rows[rows.length - 1];
    const days = last ? Math.max(1, Math.floor(Number(last.daysBefore) / 2) || 1) : 14;
    const kind = last && kindOf(last.kind).keepFirstNight ? "percentAfterFirstNight" : "percent";
    setRows((current) => [...current, { daysBefore: String(days), kind, percent: "50" }]);
    setMessage({ text: "", error: false });
  };
  const removeRow = (index) => {
    setRows((current) => current.filter((_, i) => i !== index));
    setMessage({ text: "", error: false });
  };

  const handleSave = async () => {
    const built = policyOf(rows);
    if (built.error) {
      setMessage({ text: built.error, error: true });
      return;
    }
    if (JSON.stringify(built.policy) === JSON.stringify(saved)) {
      setMessage({ text: "바뀐 값이 없습니다.", error: false });
      return;
    }
    setSaving(true);
    const result = await updateVillaPricing(villaId, { cancellationPolicy: built.policy });
    setSaving(false);
    setMessage(
      result.ok
        ? { text: "취소 정책을 저장했습니다. 새 견적과 예약부터 적용됩니다.", error: false }
        : { text: `저장하지 못했습니다: ${result.error}`, error: true },
    );
  };

  const lastDays = rows.length > 0 ? rows[rows.length - 1].daysBefore : null;
  const hint = { fontSize: "12px", color: "var(--gray-500)", margin: "8px 0 0" };

  return (
    <div
      className="form-group"
      style={{ border: "1px solid var(--gray-200)", borderRadius: "12px", padding: "16px" }}
    >
      <label style={{ display: "flex", alignItems: "center", gap: "6px", marginBottom: "12px" }}>
        <RotateCcw size={14} /> 취소·환불 정책
      </label>
      {rows.length === 0 && <p style={{ fontSize: "13px", margin: "0 0 8px" }}>환불 구간이 없습니다: 언제 취소해도 환불하지 않습니다.</p>}
      {rows.map((row, index) => {
        const kind = kindOf(row.kind);
        return (
          <div
            key={index}
            style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "8px", fontSize: "13px" }}
          >
            <span>체크인</span>
            <input
              aria-label={`${index + 1}번째 구간: 체크인 며칠 전까지`}
              type="number"
              className="form-control"
              step="1"
              min="1"
              max="365"
              value={row.daysBefore}
              onChange={(e) => edit(index, { daysBefore: e.target.value })}
              style={{ width: "80px" }}
            />
            <span>일 전까지 취소하면</span>
            <select
              aria-label={`${index + 1}번째 구간: 환불`}
              className="form-control"
              value={row.kind}
              onChange={(e) => edit(index, { kind: e.target.value, percent: kindOf(e.target.value).rate ? row.percent || "50" : "" })}
              style={{ width: "auto" }}
            >
              {KINDS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            {kind.rate && (
              <>
                <input
                  aria-label={`${index + 1}번째 구간: 환불 비율(%)`}
                  type="number"
                  className="form-control"
                  step="1"
                  min="1"
                  max="99"
                  value={row.percent}
                  onChange={(e) => edit(index, { percent: e.target.value })}
                  style={{ width: "72px" }}
                />
                <span>%</span>
              </>
            )}
            <button type="button" className="btn btn-secondary" onClick={() => removeRow(index)} style={{ padding: "4px 10px" }}>
              삭제
            </button>
          </div>
        );
      })}
      <button
        type="button"
        className="btn btn-secondary"
        onClick={addRow}
        disabled={rows.length >= MAX_CANCELLATION_TIERS}
        style={{ padding: "4px 10px", marginTop: "4px" }}
      >
        + 구간 추가 (최대 {MAX_CANCELLATION_TIERS}개)
      </button>
      <p style={hint}>
        {lastDays ? `체크인 ${lastDays}일 전이 지나 취소하면 환불하지 않습니다. ` : ""}
        위에서부터 먼저 해당하는 구간 하나만 적용합니다. 체크인 당일부터는 게스트가 온라인으로 취소할 수 없습니다(호스트에게 연락).
      </p>
      <p style={hint}>
        첫날 요금 = 첫날 밤 숙박 요금에 그 몫의 할인·세금·봉사료를 반영한 금액입니다(예약 때 정해져 예약에 저장됩니다). 청소비는
        첫날 요금에 들어가지 않습니다.
      </p>
      <p style={hint}>
        바꾼 정책은 새 견적과 예약부터 적용되고, 이미 받은 예약은 예약 당시 정책을 따릅니다. 호스트가 대신 취소할 때는 확인
        창에 정책상 환불액과 전액이 함께 나옵니다. 사이트 하단의 &quot;Free up to 14 days before arrival&quot; 문구는 자동으로
        바뀌지 않습니다.
      </p>
      <div style={{ display: "flex", alignItems: "center", gap: "12px", marginTop: "12px" }}>
        <button
          type="button"
          className="btn btn-primary"
          onClick={handleSave}
          disabled={saving}
          style={{ flexShrink: 0, whiteSpace: "nowrap" }}
        >
          {saving ? "저장 중..." : "취소 정책 저장"}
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
