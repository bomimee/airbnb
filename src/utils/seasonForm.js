// The season form's draft and labels for the host's price calendar (PLAN
// P2-4, seasons from P2-5). Kept out of the component files so they export
// components only.
import { seasonsShareANight } from "../../lib/seasons.js";

// "12-20" → "12/20"
const monthDayLabel = (date) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;

export const seasonDatesLabel = (season) =>
  season.yearly
    ? `매년 ${monthDayLabel(season.start_date)} ~ ${monthDayLabel(season.end_date)}`
    : `${season.start_date} ~ ${season.end_date}`;

// A rate as typed: 0.2 → "20", -0.125 → "-12.5".
const percentOf = (rate) => String(Math.round(Number(rate) * 10000) / 100);

export const seasonPriceLabel = (season) => {
  if (season.price_per_night !== null) {
    if (season.weekend_price === null || season.weekend_price === undefined) return `1박 $${Number(season.price_per_night)}`;
    return `평일 $${Number(season.price_per_night)} · 주말(금·토 밤) $${Number(season.weekend_price)}`;
  }
  const percent = percentOf(season.adjust_rate);
  return `평소 요금 ${percent.startsWith("-") ? "" : "+"}${percent}%`;
};

// The form's draft for a new season over `startDate`..`endDate`, or for
// `season` as saved.
export const newSeasonDraft = ({ startDate = "", endDate = "" } = {}) => ({
  id: null,
  name: "",
  startDate,
  endDate,
  yearly: false,
  mode: "fixed",
  price: "",
  weekendPrice: "",
  percent: "",
  minNights: "",
  error: "",
  saving: false,
});

export const seasonDraftOf = (season) => ({
  id: season.id,
  name: season.name,
  startDate: season.start_date,
  endDate: season.end_date,
  yearly: season.yearly,
  mode: season.price_per_night !== null ? "fixed" : "percent",
  price: season.price_per_night !== null ? String(Number(season.price_per_night)) : "",
  weekendPrice:
    season.weekend_price === null || season.weekend_price === undefined ? "" : String(Number(season.weekend_price)),
  percent: season.adjust_rate !== null ? percentOf(season.adjust_rate) : "",
  minNights: season.min_nights === null ? "" : String(season.min_nights),
  error: "",
  saving: false,
});

// The request body for a draft: { body } or { error } for what is missing.
// Percentages are typed as percent and sent as fractions (20 → 0.2). A fixed
// season's weekend price is optional (PLAN P2-9): left empty, it is cleared.
export const seasonBodyOf = (draft) => {
  if (draft.name.trim() === "") return { error: "시즌 이름을 입력하세요." };
  if (!draft.startDate || !draft.endDate) return { error: "시작일과 마지막 날을 고르세요." };
  const amount = Number(draft.mode === "fixed" ? draft.price : draft.percent);
  if ((draft.mode === "fixed" ? draft.price : draft.percent).trim() === "" || !Number.isFinite(amount)) {
    return { error: draft.mode === "fixed" ? "평일 1박 요금을 입력하세요." : "평소 요금 대비 %를 입력하세요 (예: 20, -10)." };
  }
  const weekendText = (draft.weekendPrice ?? "").trim();
  const weekendPrice = weekendText === "" ? null : Number(weekendText);
  if (draft.mode === "fixed" && weekendPrice !== null && !Number.isFinite(weekendPrice)) {
    return { error: "주말 1박 요금은 숫자로 입력하거나 비워 두세요." };
  }
  const minNights = draft.minNights.trim() === "" ? null : Number(draft.minNights);
  if (minNights !== null && !Number.isFinite(minNights)) return { error: "최소 숙박일은 숫자로 입력하세요." };
  return {
    body: {
      name: draft.name.trim(),
      startDate: draft.startDate,
      endDate: draft.endDate,
      yearly: draft.yearly,
      ...(draft.mode === "fixed"
        ? { pricePerNight: amount, weekendPricePerNight: weekendPrice }
        : { adjustRate: Math.round(amount * 100) / 10000 }),
      minNights,
    },
  };
};

// A season's minimum stay as the list shows it. A one-year season left empty
// keeps the minimum of the yearly seasons it falls in (lib/seasons.js
// seasonMinNights), else the villa's.
export const seasonMinNightsLabel = (season, seasons, villaMinNights) => {
  if (season.min_nights !== null) return `최소 ${season.min_nights}박`;
  const villa = `기본(${villaMinNights ?? "-"}박)`;
  if (season.yearly) return `최소 숙박: ${villa}`;
  const inYearly = seasons.filter(
    (other) => other.yearly && other.min_nights !== null && seasonsShareANight(other, season),
  );
  if (inYearly.length === 0) return `최소 숙박: ${villa}`;
  const named = inYearly.map((other) => `${other.name} ${other.min_nights}박`).join(", ");
  return `최소 숙박: 겹치는 매년 시즌 값(${named}), 그 밖의 날은 ${villa}`;
};
