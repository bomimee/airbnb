import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, Download } from "lucide-react";
import { useAuth } from "../context/contexts";
import { addDays, todayInVillaTz } from "../../lib/dates.js";
import { REPORT_YEAR_MAX, REPORT_YEAR_MIN, occupancyPercent, revenueReportCsv } from "../../lib/revenueReport.js";
import { formatUsd } from "../utils/villaHelpers";

// The host's revenue report (PLAN P7-2): month by month for a year, for all
// villas or one, and the whole report as a CSV. The server computes every
// figure (GET /api/host/revenue-report, lib/revenueReport.js); this only shows
// them, and the CSV comes from the same report. Host only (HostDashboard,
// /host/revenue).

const cell = { padding: "8px 10px", borderBottom: "1px solid var(--gray-200)", textAlign: "right", whiteSpace: "nowrap" };
const box = {
  padding: "16px 18px",
  borderRadius: "12px",
  backgroundColor: "var(--neutral-white)",
  border: "1px solid var(--gray-200)",
};
const percent = (ratio) => (ratio === null ? "—" : `${occupancyPercent(ratio)}%`);
const money = (amount) => (amount === null ? "—" : formatUsd(amount));
const monthLabel = (month) => `${Number(month.slice(5, 7))}월`;

// The CSV, downloaded as a file.
const downloadCsv = (report) => {
  const url = URL.createObjectURL(new Blob([revenueReportCsv(report)], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `sentilow-revenue-${report.year}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Some browsers start the download after click() returns.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
};

// "2026-12-22" → "12월 22일".
const dateLabel = (date) => `${Number(date.slice(5, 7))}월 ${Number(date.slice(8, 10))}일`;

function Figure({ label, value, note }) {
  return (
    <div style={box}>
      <span style={{ display: "block", fontSize: "12px", color: "var(--gray-500)" }}>{label}</span>
      <strong style={{ display: "block", fontSize: "24px", color: "var(--primary)", marginTop: "4px" }}>{value}</strong>
      {note && <span style={{ display: "block", fontSize: "12px", color: "var(--gray-500)", marginTop: "2px" }}>{note}</span>}
    </div>
  );
}

export default function RevenueReport() {
  const { apiRequest } = useAuth();
  const thisYear = Number(todayInVillaTz().slice(0, 4));
  const [year, setYear] = useState(thisYear);
  const [villaId, setVillaId] = useState("all");
  // The answer for `year`: { year, status: "ready" | "error", report | error }.
  const [answer, setAnswer] = useState(null);

  useEffect(() => {
    let current = true;
    apiRequest(`/api/host/revenue-report?year=${year}`).then((res) => {
      if (!current) return;
      setAnswer(
        res.ok
          ? { year, status: "ready", report: res.data }
          : { year, status: "error", error: res.data?.error || "매출 리포트를 불러오지 못했습니다." },
      );
    });
    return () => {
      current = false;
    };
  }, [apiRequest, year]);

  const loaded = answer?.year === year ? answer : null;
  const report = loaded?.status === "ready" ? loaded.report : null;
  const villa = report?.villas.find((v) => v.villaId === villaId);
  const section = villa || report?.all;
  // Other channels' nights from before they were recorded are missing: marked
  // "*" (PLAN #138).
  const mark = (row) => (row.channelComplete ? "" : "*");
  const channelMissing = section && !section.total.channelComplete;
  const channelKnownFrom = villa ? villa.channelKnownFrom : report?.channelKnownFrom;
  // Recorded only from after the year began (#138), or nights a sync may
  // have missed after days without one (#142).
  const recordedLate = Boolean(channelKnownFrom) && report && channelKnownFrom > `${report.year}-01-01`;
  const channelGaps = report ? (report.channelGaps || []).filter((gap) => !villa || gap.villaId === villa.villaId) : [];

  return (
    <section aria-labelledby="revenue-report-title">
      <div className="flex align-center justify-between" style={{ flexWrap: "wrap", gap: "12px", marginBottom: "20px" }}>
        <h3 id="revenue-report-title" style={{ fontSize: "24px", margin: 0 }}>
          매출 리포트
        </h3>
        <div className="flex align-center" style={{ gap: "8px", flexWrap: "wrap" }}>
          <button
            type="button"
            className="btn btn-secondary"
            aria-label="이전 해"
            disabled={year <= REPORT_YEAR_MIN}
            onClick={() => setYear((y) => y - 1)}
            style={{ padding: "8px 10px" }}
          >
            <ChevronLeft size={16} />
          </button>
          <strong aria-live="polite" style={{ minWidth: "56px", textAlign: "center" }}>
            {year}년
          </strong>
          <button
            type="button"
            className="btn btn-secondary"
            aria-label="다음 해"
            disabled={year >= REPORT_YEAR_MAX}
            onClick={() => setYear((y) => y + 1)}
            style={{ padding: "8px 10px" }}
          >
            <ChevronRight size={16} />
          </button>
          <label className="flex align-center" style={{ gap: "6px", fontSize: "13px" }}>
            빌라
            <select value={villa ? villaId : "all"} onChange={(e) => setVillaId(e.target.value)} style={{ padding: "8px 10px", borderRadius: "8px" }}>
              <option value="all">전체 빌라</option>
              {report?.villas.map((v) => (
                <option key={v.villaId} value={v.villaId}>
                  {v.name}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!report}
            onClick={() => downloadCsv(report)}
            style={{ display: "flex", alignItems: "center", gap: "6px", padding: "8px 14px" }}
          >
            <Download size={16} /> CSV 내려받기
          </button>
        </div>
      </div>

      {!loaded && <p style={{ color: "var(--gray-500)" }}>불러오는 중…</p>}
      {loaded?.status === "error" && (
        <p role="alert" style={{ color: "var(--accent)" }}>
          {loaded.error}
        </p>
      )}

      {section && (
        <>
          <div className="grid grid-cols-4 gap-3" style={{ marginBottom: "20px" }}>
            <Figure label={`${year}년 매출`} value={money(section.total.revenue)} note="숙박 매출 + 취소 수입" />
            <Figure
              label="점유율"
              value={`${percent(section.total.occupancy)}${mark(section.total)}`}
              note={`${section.total.bookedNights + section.total.channelNights}박 / 판매 가능 ${section.total.availableNights}박`}
            />
            <Figure label="평균 단가 (1박)" value={money(section.total.adr)} note="이 사이트 예약 기준" />
            <Figure label="예약 숙박일" value={`${section.total.bookedNights}박`} note={section.total.channelNights > 0 ? `다른 채널 ${section.total.channelNights}박 별도` : "이 사이트 예약"} />
          </div>

          <div style={{ ...box, padding: 0, overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px" }}>
              <thead>
                <tr style={{ color: "var(--gray-500)" }}>
                  <th style={{ ...cell, textAlign: "left" }}>월</th>
                  <th style={cell}>예약 숙박일</th>
                  <th style={cell}>다른 채널</th>
                  <th style={cell}>호스트 차단</th>
                  <th style={cell}>점유율</th>
                  <th style={cell}>평균 단가</th>
                  <th style={cell}>객실 매출</th>
                  <th style={cell}>숙박 매출</th>
                  <th style={cell}>취소 수입</th>
                  <th style={cell}>합계</th>
                </tr>
              </thead>
              <tbody>
                {[...section.months, { ...section.total, month: "total" }].map((row) => {
                  const total = row.month === "total";
                  return (
                    <tr key={row.month} style={total ? { fontWeight: 700, backgroundColor: "var(--gray-100)" } : undefined}>
                      <th scope="row" style={{ ...cell, textAlign: "left", fontWeight: total ? 700 : 500 }}>
                        {total ? `${year}년 합계` : monthLabel(row.month)}
                      </th>
                      <td style={cell}>{row.bookedNights}</td>
                      <td style={cell}>
                        {row.channelNights}
                        {mark(row)}
                      </td>
                      <td style={cell}>{row.blockedNights}</td>
                      <td style={cell}>
                        {percent(row.occupancy)}
                        {mark(row)}
                      </td>
                      <td style={cell}>{money(row.adr)}</td>
                      <td style={cell}>{money(row.roomRevenue)}</td>
                      <td style={cell}>{money(row.stayRevenue)}</td>
                      <td style={cell}>{money(row.cancellationRevenue)}</td>
                      <td style={{ ...cell, fontWeight: 700 }}>{money(row.revenue)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {channelMissing && recordedLate && (
            <p style={{ marginTop: "12px", fontSize: "13px", color: "var(--gray-700)" }}>
              * 다른 채널 캘린더의 숙박일은 동기화가 {channelKnownFrom.slice(0, 4)}년 {dateLabel(channelKnownFrom)} 밤부터 기록했습니다. 그 전 밤의 다른 채널 예약은 빠져 있고, 그 달의
              점유율은 실제보다 낮을 수 있습니다.
            </p>
          )}
          {channelMissing && channelGaps.length > 0 && (
            <p style={{ marginTop: "12px", fontSize: "13px", color: "var(--gray-700)" }}>
              * 다른 채널 캘린더가 며칠 동기화되지 않아 이 밤들의 다른 채널 예약은 빠졌을 수 있습니다:{" "}
              {channelGaps
                .map(
                  (gap) =>
                    `${villa ? "" : `${gap.name} `}${dateLabel(gap.from)}~${dateLabel(addDays(gap.to, -1))}${gap.ongoing ? "(아직 동기화되지 않음)" : ""}`,
                )
                .join(", ")}
              . 그 달의 점유율은 실제보다 낮을 수 있습니다.
            </p>
          )}

          {report.refundsInProgress.count > 0 && (
            <p
              role="status"
              style={{
                marginTop: "12px",
                padding: "10px 12px",
                borderRadius: "10px",
                fontSize: "13px",
                backgroundColor: "rgba(231, 111, 81, 0.12)",
                color: "var(--accent)",
              }}
            >
              끝나지 않은 환불(보내는 중이거나 실패) {report.refundsInProgress.count}건, {money(report.refundsInProgress.amount)}이 아직 위 매출에 들어
              있습니다. 대시보드의 &apos;끝나지 않은 환불&apos;에서 확인해 주세요. PayPal 밖에서 돌려줬다면 그만큼 빼서 보세요.
            </p>
          )}

          {report.unknownCancellations > 0 && (
            <p
              role="status"
              style={{
                marginTop: "12px",
                padding: "10px 12px",
                borderRadius: "10px",
                fontSize: "13px",
                backgroundColor: "rgba(231, 111, 81, 0.12)",
                color: "var(--accent)",
              }}
            >
              결제 기록 없이 결제됨으로 표시된 취소 예약 {report.unknownCancellations}건은 취소 수입에 넣지 않았습니다(온라인 결제 전에 받은 예약).
              돌려주지 않은 금액이 있으면 따로 더해 주세요.
            </p>
          )}

          <ul style={{ marginTop: "16px", paddingLeft: "18px", fontSize: "12px", color: "var(--gray-500)", lineHeight: 1.7 }}>
            <li>모든 숫자는 숙박한 날짜(발리 기준)의 달에 들어갑니다. 두 달에 걸친 숙박은 밤마다 나눕니다. 금액은 USD입니다.</li>
            <li>예약 숙박일: 이 사이트의 확정·완료 예약. 결제를 기다리는 예약과 취소된 예약은 넣지 않습니다.</li>
            <li>다른 채널: 연결한 다른 채널 캘린더(iCal)가 막은 밤. 점유율에는 넣지만 금액은 이 사이트가 모릅니다.</li>
            <li>호스트 차단: 직접 막은 밤. 판매하지 않는 밤이라 점유율 계산에서 뺍니다.</li>
            <li>점유율 = (예약 숙박일 + 다른 채널) ÷ (그 달의 밤 수 − 호스트 차단).</li>
            <li>객실 매출: 1박 요금 합계에서 장기 숙박 할인을 뺀 금액(청소비·세금 제외). 평균 단가 = 객실 매출 ÷ 예약 숙박일.</li>
            <li>숙박 매출: 게스트가 낸 금액(청소비·세금 포함)에서 끝난 환불을 뺀 금액. 보내는 중이거나 실패한 환불은 끝난 뒤에 빠집니다.</li>
            <li>취소 수입: 취소된 예약에서 환불하지 않고 남은 금액. 원래 숙박하려던 밤들에 나눠 넣습니다.</li>
            <li>PayPal 수수료는 빼지 않았습니다(환불 내역에서 확인).</li>
          </ul>
        </>
      )}
    </section>
  );
}
