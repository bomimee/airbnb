import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Calendar, DollarSign, Lock, Pencil, Tag, Trash2, Unlock, X } from "lucide-react";
import { useAuth, useBookings, useVillas } from "../context/contexts";
import useDialog from "../hooks/useDialog";
import BasePriceCard from "./BasePriceCard";
import PriceSeasons, { SeasonForm } from "./PriceSeasons";
import { newSeasonDraft, seasonBodyOf, seasonDraftOf } from "../utils/seasonForm";
import {
  addDays,
  consecutiveRuns,
  dayOfMonth,
  firstOfMonth,
  monthGrid,
  monthParts,
  nightsBetween,
  todayInVillaTz,
} from "../../lib/dates.js";
import { daysFromTo, planForPicked } from "../../lib/hostCalendar.js";

// The host's price calendar (PLAN P2-4): a month with each night's price as a
// new booking would pay it (from GET /api/properties/:villaId/host-calendar,
// priced by the same function as quotes), its bookings, holds and blocks.
// Days are picked by clicking, Shift+clicking or dragging; the picked days can
// then be given a price, blocked or unblocked, or become a season. A booking
// keeps the amount it was made for (invariant 5); the calendar says so.

// The most days one price may be set on at once, as POST
// /api/properties/:villaId/pricing accepts (lib/validation.js MAX_PRICE_DATES).
const MAX_PICKED_DATES = 366;

const SOURCES = {
  rule: { color: "#1D4ED8", label: "날짜별 가격" },
  season: { color: "#B45309", label: "시즌" },
  weekend: { color: "#7C3AED", label: "기본 주말 요금" },
  base: { color: "var(--gray-500)", label: "기본 평일 요금" },
};
const STATUS_LABELS = { confirmed: "예약", completed: "숙박 완료", pending: "결제 대기" };

const money = (amount) => `$${Number(amount).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
const errorBox = {
  padding: "10px 14px",
  borderRadius: "10px",
  backgroundColor: "rgba(231, 111, 81, 0.12)",
  color: "var(--accent)",
  fontSize: "13px",
  border: "1px solid rgba(231, 111, 81, 0.2)",
};

export default function HostPriceCalendar({ villaId }) {
  const { apiRequest } = useAuth();
  const { villaProperties, datePricing, fetchDatePricing, setPriceForDates, updateDatePricing, removeDatePricing } = useVillas();
  const { reloadBlockedDates } = useBookings();
  const today = todayInVillaTz();
  const property = villaProperties[villaId] || null;

  const [month, setMonth] = useState(() => firstOfMonth(today));
  // Every day loaded so far (date → the host calendar's entry), so days picked
  // in another month are still known; refreshed with each load.
  const [loadedDays, setLoadedDays] = useState(() => new Map());
  const [view, setView] = useState(null);
  const [loadError, setLoadError] = useState("");
  // Bumped after every change, to load the month, prices and seasons again.
  const [version, setVersion] = useState(0);
  const [seasons, setSeasons] = useState([]);
  const [picked, setPicked] = useState(() => new Set());
  const [anchor, setAnchor] = useState(null);
  const [drag, setDrag] = useState(null);
  const dragRef = useRef(null);
  const skipClickRef = useRef(false);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [priceForm, setPriceForm] = useState(null);
  const [seasonDraft, setSeasonDraft] = useState(null);

  const grid = useMemo(() => monthGrid(month), [month]);
  const from = grid[0].date;
  const to = addDays(grid[grid.length - 1].date, 1);
  const base = `/api/properties/${encodeURIComponent(villaId)}`;

  useEffect(() => {
    let current = true;
    apiRequest(`${base}/host-calendar?${new URLSearchParams({ from, to })}`).then((res) => {
      if (!current) return;
      if (!res.ok) {
        setLoadError(res.data.error || `달력을 불러오지 못했습니다 (${res.status}).`);
        return;
      }
      setLoadError("");
      setView(res.data);
      setLoadedDays((known) => {
        const next = new Map(known);
        for (const day of res.data.days) next.set(day.date, day);
        return next;
      });
    });
    return () => {
      current = false;
    };
    // `property` changes when the pricing form saves new prices.
  }, [apiRequest, base, from, to, version, property]);

  useEffect(() => {
    let current = true;
    apiRequest(`${base}/seasons`).then((res) => {
      if (current && res.ok && Array.isArray(res.data)) setSeasons(res.data);
    });
    fetchDatePricing(villaId);
    return () => {
      current = false;
    };
  }, [apiRequest, base, fetchDatePricing, villaId, version]);

  // After a change, days outside the month on screen may be out of date: they
  // are forgotten (picked ones count as unknown and are left out) until their
  // month is loaded again.
  const changed = () => {
    setLoadedDays((known) => new Map([...known].filter(([date]) => date >= from && date < to)));
    setVersion((v) => v + 1);
  };
  const dayOf = (date) => loadedDays.get(date) ?? null;
  const plan = useMemo(() => planForPicked([...picked], (date) => loadedDays.get(date)), [picked, loadedDays]);
  const bookingsById = useMemo(() => new Map((view?.bookings || []).map((booking) => [booking.id, booking])), [view]);
  const priceRules = datePricing[villaId] || [];
  const stayRules = view?.stayRules || null;

  const shortDate = (date) =>
    `${date.slice(0, 4) === today.slice(0, 4) ? "" : `${date.slice(0, 4)}/`}${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
  const describeRuns = (dates) =>
    consecutiveRuns(dates)
      .map((run) => (run.startDate === run.endDate ? shortDate(run.startDate) : `${shortDate(run.startDate)}~${shortDate(run.endDate)}`))
      .join(", ");
  // A range of nights [startDate, endDate) as the days it covers.
  const describeNights = (range) => describeRuns(daysFromTo(range.startDate, addDays(range.endDate, -1)));

  // ── Picking days ──
  const clearPicked = () => {
    setPicked(new Set());
    setAnchor(null);
  };
  const withPicked = useCallback(
    (next, lastDay) => {
      if (next.size > MAX_PICKED_DATES) {
        setNotice({ text: `한 번에 ${MAX_PICKED_DATES}일까지 고를 수 있습니다.`, error: true });
        return;
      }
      setPicked(next);
      setAnchor(lastDay);
      setNotice(null);
    },
    [],
  );
  const addRange = useCallback(
    (a, b) => {
      const next = new Set(picked);
      for (const day of daysFromTo(a, b)) if (day >= today) next.add(day);
      withPicked(next, b);
    },
    [picked, today, withPicked],
  );
  // A click picks or unpicks the day; Shift+click picks every day from the
  // last day clicked.
  const clickDay = (date, event) => {
    if (skipClickRef.current) return;
    if (event.shiftKey && anchor && anchor !== date) {
      addRange(anchor, date);
      return;
    }
    const next = new Set(picked);
    if (next.has(date)) next.delete(date);
    else next.add(date);
    withPicked(next, date);
  };
  // Dragging with the mouse picks every day it passes over.
  const startDrag = (date, event) => {
    if (event.button !== 0 || event.pointerType === "touch" || date < today) return;
    dragRef.current = { start: date, end: date };
    setDrag(dragRef.current);
  };
  const extendDrag = (date) => {
    if (!dragRef.current || dragRef.current.end === date) return;
    dragRef.current = { ...dragRef.current, end: date };
    setDrag(dragRef.current);
  };
  useEffect(() => {
    const finish = () => {
      const current = dragRef.current;
      if (!current) return;
      dragRef.current = null;
      setDrag(null);
      if (current.start === current.end) return; // a click: clickDay picks it
      skipClickRef.current = true;
      setTimeout(() => {
        skipClickRef.current = false;
      }, 0);
      addRange(current.start, current.end);
    };
    window.addEventListener("pointerup", finish);
    return () => window.removeEventListener("pointerup", finish);
  }, [addRange]);
  const dragging = useMemo(() => (drag ? new Set(daysFromTo(drag.start, drag.end)) : null), [drag]);

  // ── Prices ──
  const openPriceForm = () => {
    if (plan.priceable.length === 0) {
      setNotice({ text: "고른 날짜에는 모두 날짜별 가격이 있습니다. 아래 '설정된 가격'에서 고치세요.", error: true });
      return;
    }
    setPriceForm({ dates: plan.priceable, booked: plan.booked, withPrice: plan.withPrice, price: "", label: "", error: "", saving: false });
  };
  const openRuleForm = (rule) =>
    setPriceForm({
      ruleId: rule.id,
      startDate: rule.start_date,
      endDate: rule.end_date,
      price: String(Number(rule.price_per_night)),
      label: rule.label || "",
      error: "",
      saving: false,
    });
  // Not while it is being saved.
  const closePriceForm = priceForm?.saving ? null : () => setPriceForm(null);
  const priceDialog = useDialog(Boolean(priceForm), closePriceForm);
  const editPriceForm = (changes) => setPriceForm((form) => form && { ...form, ...changes, error: "" });
  const savePriceForm = async () => {
    const form = priceForm;
    const price = Number(form.price);
    if (form.price === "" || !Number.isFinite(price)) {
      editPriceForm({ error: "1박 요금을 입력해 주세요." });
      return;
    }
    setPriceForm({ ...form, saving: true, error: "" });
    const result = form.ruleId
      ? await updateDatePricing(villaId, form.ruleId, { pricePerNight: price, label: form.label, startDate: form.startDate, endDate: form.endDate })
      : await setPriceForDates(villaId, form.dates, price, form.label);
    if (!result.ok) {
      setPriceForm((current) => current && { ...current, saving: false, error: result.message });
      return;
    }
    setPriceForm(null);
    if (!form.ruleId) clearPicked();
    changed();
    setNotice({ text: "가격을 저장했습니다. 새 예약부터 적용되고, 이미 받은 예약의 금액은 그대로입니다.", error: false });
  };
  const removePriceRule = async (rule) => {
    if (!window.confirm(`${rule.start_date} ~ ${rule.end_date} 1박 $${Number(rule.price_per_night)} 가격을 삭제할까요?`)) return;
    const result = await removeDatePricing(villaId, rule.id);
    if (!result.ok) {
      setNotice({ text: result.message, error: true });
      return;
    }
    changed();
    setNotice({ text: "가격을 삭제했습니다. 그 날짜는 시즌 또는 기본 요금으로 돌아갑니다.", error: false });
  };

  // ── Blocks ── one request per run of days in a row.
  const changeBlocks = async (block) => {
    const ranges = block ? plan.blockRanges : plan.unblockRanges;
    if (ranges.length === 0) return;
    setBusy(true);
    const failures = [];
    let importedKept = false;
    for (const range of ranges) {
      const res = block
        ? await apiRequest(`${base}/blocks`, { method: "POST", body: range })
        : await apiRequest(`${base}/blocks?${new URLSearchParams(range)}`, { method: "DELETE" });
      if (!res.ok) failures.push(`${describeNights(range)}: ${res.data.error || `HTTP ${res.status}`}`);
      else if (res.data.importedKept) importedKept = true;
    }
    setBusy(false);
    if (failures.length === 0) clearPicked();
    changed();
    reloadBlockedDates();
    const doneCount = ranges.length - failures.length;
    const verb = block ? "차단" : "차단 해제";
    const parts = [];
    if (doneCount > 0) parts.push(`${doneCount}개 구간을 ${verb}했습니다.`);
    if (importedKept) parts.push("다른 채널에서 예약된 밤은 그 채널에서 취소해야 풀립니다.");
    if (failures.length > 0) parts.push(`${verb}하지 못한 구간: ${failures.join(" / ")}`);
    setNotice({ text: parts.join(" "), error: failures.length > 0 });
  };

  // ── Seasons ──
  const openSeasonFromPicked = () => {
    const runs = consecutiveRuns([...picked]);
    if (runs.length !== 1) return;
    setSeasonDraft(newSeasonDraft({ startDate: runs[0].startDate, endDate: runs[0].endDate }));
  };
  const saveSeason = async () => {
    const draft = seasonDraft;
    const { body, error } = seasonBodyOf(draft);
    if (error) {
      setSeasonDraft({ ...draft, error });
      return;
    }
    setSeasonDraft({ ...draft, saving: true, error: "" });
    const res = draft.id
      ? await apiRequest(`${base}/seasons/${draft.id}`, { method: "PUT", body })
      : await apiRequest(`${base}/seasons`, { method: "POST", body });
    if (!res.ok) {
      setSeasonDraft((current) => current && { ...current, saving: false, error: res.data.error || `저장하지 못했습니다 (${res.status}).` });
      return;
    }
    setSeasonDraft(null);
    if (!draft.id) clearPicked();
    changed();
    setNotice({ text: `시즌 '${body.name}'을 저장했습니다. 새 예약부터 적용되고, 이미 받은 예약의 금액은 그대로입니다.`, error: false });
  };
  const removeSeason = async (season) => {
    if (!window.confirm(`시즌 '${season.name}'을 삭제할까요?`)) return;
    const res = await apiRequest(`${base}/seasons/${season.id}`, { method: "DELETE" });
    if (!res.ok) {
      setNotice({ text: res.data.error || `삭제하지 못했습니다 (${res.status}).`, error: true });
      return;
    }
    changed();
    setNotice({ text: `시즌 '${season.name}'을 삭제했습니다.`, error: false });
  };

  // ── Rendering ──
  const pickedCount = picked.size;
  const oneRun = pickedCount > 0 && consecutiveRuns([...picked]).length === 1;
  const blockDays = plan.blockRanges.reduce((sum, range) => sum + nightsBetween(range.startDate, range.endDate), 0);
  const unblockDays = plan.unblockRanges.reduce((sum, range) => sum + nightsBetween(range.startDate, range.endDate), 0);
  const leftOut = [
    plan.withPrice > 0 && `날짜별 가격이 있는 ${plan.withPrice}일은 가격 설정에서 빠집니다(아래 목록에서 수정).`,
    plan.skipped.booked > 0 && `예약·결제 대기 ${plan.skipped.booked}일은 차단할 수 없습니다.`,
    plan.skipped.channel > 0 && `다른 채널 예약 ${plan.skipped.channel}일은 차단에서 빠집니다.`,
    plan.skipped.unknown > 0 &&
      `다른 달에서 고른 ${plan.skipped.unknown}일은 상태를 다시 불러와야 해서 빠집니다. 그 달로 넘어가면 다시 확인합니다.`,
  ].filter(Boolean);
  const percent = (rate) => `${Math.round(Number(rate) * 10000) / 100}%`;
  const monthBookings = (view?.bookings || []).filter(
    (booking) => booking.checkInDate < firstOfMonth(month, 1) && booking.checkOutDate > month,
  );
  const smallButton = { padding: "6px 12px", fontSize: "13px", display: "flex", alignItems: "center", gap: "4px" };

  return (
    <div className="card" style={{ padding: "28px", marginBottom: "20px" }}>
      <h3
        style={{
          fontSize: "18px",
          marginBottom: "8px",
          display: "flex",
          alignItems: "center",
          gap: "8px",
          borderBottom: "1px solid var(--gray-200)",
          paddingBottom: "12px",
        }}
      >
        <Calendar size={18} style={{ color: "var(--secondary)" }} />
        가격 캘린더
      </h3>
      <p style={{ fontSize: "12px", color: "var(--gray-500)", margin: "0 0 16px", lineHeight: 1.5 }}>
        날짜를 누르거나, Shift+클릭하거나, 끌어서 고른 뒤 가격 설정·차단·차단 해제·시즌 지정을 고르세요. 달력의 금액은 새 예약에
        적용되는 1박 요금입니다.
      </p>

      {property && (
        <BasePriceCard
          key={villaId}
          villaId={villaId}
          rules={priceRules.filter((rule) => rule.end_date >= today)}
          seasons={seasons.filter((season) => season.price_per_night !== null && (season.yearly || season.end_date >= today))}
          onRemoveRule={removePriceRule}
          onEditSeason={(season) => setSeasonDraft(seasonDraftOf(season))}
        />
      )}

      {/* What the picked days allow */}
      <div
        style={{
          padding: "12px 16px",
          borderRadius: "8px",
          backgroundColor: "rgba(37, 99, 235, 0.08)",
          border: "1px solid rgba(37, 99, 235, 0.2)",
          marginBottom: "16px",
          display: "flex",
          alignItems: "center",
          gap: "8px",
          flexWrap: "wrap",
          fontSize: "13px",
        }}
      >
        {pickedCount === 0 ? (
          <span style={{ color: "var(--gray-500)" }}>고른 날짜가 없습니다.</span>
        ) : (
          <>
            <span style={{ flex: "1 1 100%" }}>
              고른 날짜 <strong>{pickedCount}일</strong>
              <span style={{ color: "var(--gray-500)", marginLeft: "8px" }}>{describeRuns([...picked])}</span>
            </span>
            <button className="btn btn-primary" style={smallButton} disabled={busy || plan.priceable.length === 0} onClick={openPriceForm}>
              <DollarSign size={14} /> 가격 설정 ({plan.priceable.length}일)
            </button>
            <button className="btn btn-secondary" style={smallButton} disabled={busy || blockDays === 0} onClick={() => changeBlocks(true)}>
              <Lock size={14} /> 차단 ({blockDays}일)
            </button>
            <button className="btn btn-secondary" style={smallButton} disabled={busy || unblockDays === 0} onClick={() => changeBlocks(false)}>
              <Unlock size={14} /> 차단 해제 ({unblockDays}일)
            </button>
            <button
              className="btn btn-secondary"
              style={smallButton}
              disabled={busy || !oneRun}
              title={oneRun ? undefined : "이어진 날짜 한 구간을 고르면 시즌으로 지정할 수 있습니다."}
              onClick={openSeasonFromPicked}
            >
              <Tag size={14} /> 시즌으로 지정
            </button>
            <button className="btn btn-secondary" style={smallButton} disabled={busy} onClick={clearPicked}>
              <X size={14} /> 선택 해제
            </button>
            {leftOut.length > 0 && (
              <span style={{ flexBasis: "100%", color: "var(--gray-500)", fontSize: "12px" }}>{leftOut.join(" ")}</span>
            )}
          </>
        )}
      </div>

      {notice && (
        <div
          role={notice.error ? "alert" : "status"}
          style={
            notice.error
              ? { ...errorBox, marginBottom: "16px" }
              : { marginBottom: "16px", fontSize: "13px", color: "#22783e" }
          }
        >
          {notice.text}
        </div>
      )}
      {loadError && (
        <div role="alert" style={{ ...errorBox, marginBottom: "16px" }}>
          {loadError}
        </div>
      )}

      {/* Month navigation */}
      <div className="flex align-center justify-between" style={{ marginBottom: "16px" }}>
        <button
          onClick={() => setMonth(firstOfMonth(month, -1))}
          className="btn btn-secondary"
          aria-label="이전 달"
          style={{ padding: "4px 8px", borderRadius: "6px" }}
        >
          &larr;
        </button>
        <strong style={{ fontSize: "14.5px" }}>
          {monthParts(month).year}년 {monthParts(month).month}월
        </strong>
        <button
          onClick={() => setMonth(firstOfMonth(month, 1))}
          className="btn btn-secondary"
          aria-label="다음 달"
          style={{ padding: "4px 8px", borderRadius: "6px" }}
        >
          &rarr;
        </button>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(7, 1fr)",
          textAlign: "center",
          fontWeight: "bold",
          color: "var(--gray-500)",
          fontSize: "11px",
          marginBottom: "8px",
        }}
      >
        {["일", "월", "화", "수", "목", "금", "토"].map((d) => (
          <div key={d}>{d}</div>
        ))}
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: "4px", textAlign: "center", userSelect: "none" }}>
        {grid.map(({ date, isCurrentMonth }) => {
          const day = dayOf(date);
          const past = date < today;
          const isPicked = picked.has(date);
          const inDrag = dragging?.has(date) && !past;
          const booking = day?.bookingId ? bookingsById.get(day.bookingId) : null;
          const source = day ? SOURCES[day.priceSource] : null;

          let background = "transparent";
          let color = "var(--neutral-dark)";
          let border = "1px solid var(--gray-200)";
          let status = "";
          if (booking) {
            background = booking.status === "pending" ? "rgba(234, 179, 8, 0.16)" : "rgba(34, 120, 62, 0.14)";
            status = STATUS_LABELS[booking.status] || "예약";
          } else if (day?.blocked) {
            background = "var(--primary)";
            color = "#fff";
            status = "차단";
          } else if (day?.channel) {
            background = "rgba(37, 99, 235, 0.08)";
            border = "1px dashed #2563EB";
            status = day.channel;
          }
          if (isPicked || inDrag) {
            border = "2px solid var(--secondary)";
            if (!booking && !day?.blocked) background = inDrag && !isPicked ? "rgba(37, 99, 235, 0.12)" : "rgba(37, 99, 235, 0.22)";
          }

          const title = day
            ? [
                `${date} · ${money(day.price)} (${source?.label}${day.seasonName ? ` '${day.seasonName}'` : ""})`,
                `이 날 체크인 최소 ${day.minNights}박`,
                booking &&
                  `${STATUS_LABELS[booking.status] || "예약"} ${booking.bookingNumber} (${booking.checkInDate} ~ ${booking.checkOutDate}, ${money(booking.totalAmount)} — 예약할 때 고정된 금액)`,
                day.blocked && "직접 차단한 날",
                day.channel && `${day.channel}에서 예약됨 (그 채널에서 취소)`,
              ]
                .filter(Boolean)
                .join("\n")
            : date;

          return (
            <button
              key={date}
              onPointerDown={(event) => startDrag(date, event)}
              onPointerEnter={() => extendDrag(date)}
              onClick={(event) => !past && clickDay(date, event)}
              aria-pressed={isPicked}
              disabled={past}
              title={title}
              style={{
                height: "60px",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: "1px",
                backgroundColor: background,
                color,
                border,
                borderRadius: "var(--border-radius-sm)",
                fontSize: "13px",
                cursor: past ? "not-allowed" : "pointer",
                opacity: isCurrentMonth ? (past ? 0.45 : 1) : 0.35,
                padding: "2px",
                overflow: "hidden",
              }}
            >
              <span style={{ fontWeight: isPicked ? 700 : 500 }}>{dayOfMonth(date)}</span>
              {day && (
                <span
                  style={{
                    fontSize: "10px",
                    lineHeight: 1.1,
                    fontWeight: day.priceSource === "base" ? 400 : 600,
                    color: day.blocked && !booking ? "#fff" : source?.color,
                  }}
                >
                  {money(day.price)}
                </span>
              )}
              {status && (
                <span
                  style={{
                    fontSize: "9px",
                    lineHeight: 1.1,
                    maxWidth: "100%",
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {status}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Legend */}
      <div
        style={{
          display: "flex",
          gap: "14px",
          marginTop: "16px",
          fontSize: "11px",
          color: "var(--gray-800)",
          justifyContent: "center",
          borderTop: "1px solid var(--gray-200)",
          paddingTop: "12px",
          flexWrap: "wrap",
        }}
      >
        {Object.entries(SOURCES).map(([key, { color, label }]) => (
          <span key={key} className="flex align-center gap-1">
            <strong style={{ color }}>$</strong> {label}
          </span>
        ))}
        <span className="flex align-center gap-1">
          <span style={{ width: "10px", height: "10px", backgroundColor: "rgba(34, 120, 62, 0.3)", borderRadius: "2px" }} /> 예약
        </span>
        <span className="flex align-center gap-1">
          <span style={{ width: "10px", height: "10px", backgroundColor: "rgba(234, 179, 8, 0.4)", borderRadius: "2px" }} /> 결제 대기
        </span>
        <span className="flex align-center gap-1">
          <span style={{ width: "10px", height: "10px", backgroundColor: "var(--primary)", borderRadius: "2px" }} /> 차단
        </span>
        <span className="flex align-center gap-1">
          <span style={{ width: "10px", height: "10px", border: "1px dashed #2563EB", borderRadius: "2px" }} /> 다른 채널 예약
        </span>
      </div>
      <p style={{ fontSize: "12px", color: "var(--gray-500)", margin: "10px 0 0", textAlign: "center", lineHeight: 1.5 }}>
        예약된 날짜의 가격을 바꿔도 이미 받은 예약의 금액은 바뀌지 않습니다(예약할 때 고정). 바꾼 가격은 새 예약부터 적용됩니다.
        {stayRules && ` 기본 최소 숙박 ${stayRules.minNights}박, 최대 ${stayRules.maxNights}박.`}
      </p>
      {property && (
        <p style={{ fontSize: "12px", color: "var(--gray-500)", margin: "6px 0 0", textAlign: "center", lineHeight: 1.5 }}>
          달력의 금액은 할인 전 1박 요금입니다. 숙박 전체에는
          {property.weeklyDiscount > 0 || property.monthlyDiscount > 0
            ? ` 장기 숙박 할인(7박 이상 ${percent(property.weeklyDiscount)}, 28박 이상 ${percent(property.monthlyDiscount)}, 큰 쪽 하나)이 1박 요금 합계에서 빠지고,`
            : " 장기 숙박 할인이 없고,"}
          {` 청소비 ${money(property.cleaningFee)}와 세금·봉사료 ${percent(property.taxRate)}(할인 뒤 1박 요금 합계에)가 붙습니다.`}{" "}
          게스트가 내는 금액은 예약 화면의 견적과 같습니다.
        </p>
      )}

      {/* This month's bookings, with the amounts they were made for */}
      {monthBookings.length > 0 && (
        <div style={{ marginTop: "20px", borderTop: "1px solid var(--gray-200)", paddingTop: "16px" }}>
          <h4 style={{ fontSize: "14px", marginBottom: "8px", color: "var(--gray-700)" }}>이 달의 예약</h4>
          <div style={{ display: "flex", flexDirection: "column", gap: "6px", fontSize: "13px" }}>
            {monthBookings.map((booking) => (
              <div key={booking.id} style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
                <strong>{booking.bookingNumber}</strong>
                <span style={{ color: "var(--gray-500)" }}>
                  {booking.checkInDate} ~ {booking.checkOutDate} ({booking.nights}박, {booking.guests}명)
                </span>
                <span>{STATUS_LABELS[booking.status] || booking.status}</span>
                <span>
                  {money(booking.totalAmount)} <span style={{ color: "var(--gray-500)" }}>예약 시점 금액, 가격을 바꿔도 그대로</span>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Date prices */}
      {priceRules.length > 0 && (
        <div style={{ marginTop: "20px", borderTop: "1px solid var(--gray-200)", paddingTop: "16px" }}>
          <h4 style={{ fontSize: "14px", marginBottom: "12px", color: "var(--gray-700)" }}>설정된 가격 (날짜별)</h4>
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            {priceRules.map((entry) => (
              <div
                key={entry.id}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  padding: "10px 14px",
                  borderRadius: "8px",
                  backgroundColor: "rgba(37, 99, 235, 0.05)",
                  border: "1px solid rgba(37, 99, 235, 0.15)",
                  fontSize: "13px",
                }}
              >
                <div>
                  <strong style={{ color: "var(--secondary)" }}>${Number(entry.price_per_night)}/박</strong>
                  <span style={{ color: "var(--gray-500)", marginLeft: "8px" }}>
                    {entry.start_date === entry.end_date ? entry.start_date : `${entry.start_date} ~ ${entry.end_date}`}
                  </span>
                  {entry.label && <span style={{ marginLeft: "8px", fontSize: "11px", color: "var(--gray-500)" }}>({entry.label})</span>}
                </div>
                <div className="flex gap-1">
                  {entry.end_date >= today && (
                    <button
                      onClick={() => openRuleForm(entry)}
                      title="수정"
                      aria-label={`${entry.start_date} ~ ${entry.end_date} 가격 수정`}
                      style={{ background: "none", border: "none", color: "var(--secondary)", cursor: "pointer", padding: "4px" }}
                    >
                      <Pencil size={14} />
                    </button>
                  )}
                  <button
                    onClick={() => removePriceRule(entry)}
                    title="삭제"
                    aria-label={`${entry.start_date} ~ ${entry.end_date} 가격 삭제`}
                    style={{ background: "none", border: "none", color: "var(--danger)", cursor: "pointer", padding: "4px" }}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <PriceSeasons
        seasons={seasons}
        today={today}
        villaMinNights={stayRules?.minNights ?? null}
        onAdd={() => setSeasonDraft(newSeasonDraft())}
        onEdit={(season) => setSeasonDraft(seasonDraftOf(season))}
        onRemove={removeSeason}
      />

      {/* Price form: the picked days, or a date price being edited. Dialogs go
          to <body>: an animated ancestor (transform) would otherwise hold
          them inside the page instead of the window. */}
      {priceForm &&
        createPortal(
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
          onClick={closePriceForm}
        >
          <div
            className="card"
            ref={priceDialog}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label={priceForm.ruleId ? "가격 수정" : "가격 설정"}
            style={{ padding: "28px", width: "420px", maxWidth: "90vw" }}
            onClick={(e) => e.stopPropagation()}
          >
            <h3 style={{ fontSize: "16px", marginBottom: "16px" }}>{priceForm.ruleId ? "가격 수정" : "가격 설정"}</h3>
            {priceForm.ruleId ? (
              <div className="flex gap-2">
                <div className="form-group" style={{ flex: 1 }}>
                  <label>시작일</label>
                  <input type="date" className="form-control" value={priceForm.startDate} onChange={(e) => editPriceForm({ startDate: e.target.value })} />
                </div>
                <div className="form-group" style={{ flex: 1 }}>
                  <label>마지막 날 (포함)</label>
                  <input
                    type="date"
                    className="form-control"
                    min={priceForm.startDate}
                    value={priceForm.endDate}
                    onChange={(e) => editPriceForm({ endDate: e.target.value })}
                  />
                </div>
              </div>
            ) : (
              <p style={{ fontSize: "13px", color: "var(--gray-500)", marginBottom: "16px", lineHeight: 1.5 }}>
                <strong style={{ color: "var(--neutral-dark)" }}>{priceForm.dates.length}일</strong>의 1박 요금을 정합니다.
                <br />
                {describeRuns(priceForm.dates)}
                {consecutiveRuns(priceForm.dates).length > 1 && (
                  <>
                    <br />
                    이어진 날짜끼리 묶어 {consecutiveRuns(priceForm.dates).length}개의 가격으로 저장됩니다.
                  </>
                )}
                {priceForm.withPrice > 0 && (
                  <>
                    <br />
                    이미 날짜별 가격이 있는 {priceForm.withPrice}일은 빼고 저장합니다.
                  </>
                )}
              </p>
            )}
            {priceForm.booked > 0 && (
              <p style={{ fontSize: "13px", color: "#22783e", marginBottom: "16px", lineHeight: 1.5 }}>
                이 중 {priceForm.booked}일은 이미 예약(또는 결제 대기)되어 있습니다. 그 예약의 금액은 바뀌지 않고, 새 가격은 앞으로의
                예약에만 적용됩니다.
              </p>
            )}
            <div className="form-group">
              <label>1박 요금 (USD)</label>
              <input
                type="number"
                className="form-control"
                min="1"
                step="0.01"
                value={priceForm.price}
                onChange={(e) => editPriceForm({ price: e.target.value })}
                placeholder="예: 250"
              />
            </div>
            <div className="form-group" style={{ marginBottom: "20px" }}>
              <label>라벨 (선택)</label>
              <input
                type="text"
                className="form-control"
                maxLength={80}
                value={priceForm.label}
                onChange={(e) => editPriceForm({ label: e.target.value })}
                placeholder="예: 연말 특가"
              />
            </div>
            {priceForm.error && (
              <div role="alert" style={{ ...errorBox, marginBottom: "16px" }}>
                {priceForm.error}
              </div>
            )}
            <div className="flex gap-2">
              <button className="btn btn-primary" style={{ flex: 1 }} disabled={priceForm.saving} onClick={savePriceForm}>
                {priceForm.saving ? "저장 중..." : "저장"}
              </button>
              <button className="btn btn-secondary" disabled={priceForm.saving} onClick={() => setPriceForm(null)}>
                취소
              </button>
            </div>
          </div>
        </div>,
          document.body,
        )}

      {seasonDraft &&
        createPortal(
          <SeasonForm
            draft={seasonDraft}
            villaMinNights={stayRules?.minNights ?? null}
            villaMaxNights={stayRules?.maxNights ?? null}
            onChange={(changes) => setSeasonDraft((draft) => draft && { ...draft, ...changes, error: "" })}
            onSave={saveSeason}
            onCancel={() => setSeasonDraft(null)}
          />,
          document.body,
        )}
    </div>
  );
}
