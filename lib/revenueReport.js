// The host's revenue report (PLAN P7-2): for each month of a year, per villa
// and for all villas together, the nights sold, how full the villa was, the
// average price of a night, and the money. Pure: the route reads the rows
// (db.js getRevenueReportRows) and passes them here; the host screen and its
// CSV only show what this returns.
//
// What each figure means (defaults the owner may change, PLAN P7-2):
// - A night belongs to the month of its date at the villa. A stay is
//   [check-in, check-out) (invariant 2), so a stay over two months is split
//   night by night.
// - Booked nights: nights of confirmed and completed bookings on this site.
//   Holds (pending) and cancelled bookings are not booked nights.
// - Channel nights: nights a calendar from another channel blocks (iCal, P1-7)
//   that have no booking here. Booked elsewhere, at a price this site does not
//   know: they count towards occupancy, not towards money. A sync keeps only
//   the nights from yesterday on as blocks (lib/ical.js importedStays); the
//   nights before are those the syncs recorded (channel_nights, PLAN #138),
//   from the first sync after migration 034. A villa with a channel calendar
//   is whole from its `channelKnownFrom`: the latest night from which one of
//   its calendars is recorded (removed calendars' too, #142), or yesterday
//   while one is not yet. A month that starts before it, or that has nights
//   a sync may have missed after days without one (`channelGaps`, #142), has
//   `channelComplete` false, and its occupancy may miss other channels'
//   nights.
// - Blocked nights: the host's own blocks, on nights with neither. Not for
//   sale, so they are not available nights.
// - Occupancy: (booked + channel nights) / available nights, where available
//   nights are the month's nights less the blocked ones.
// - Room revenue: the booked nights' prices after any long-stay discount,
//   without the cleaning fee and tax. The average night price (ADR) is room
//   revenue / booked nights.
// - Stay revenue: what guests pay for the booked nights, cleaning fee and tax
//   included, less refunds PayPal has finished (invariant 7: a refund still
//   being sent is not taken off yet). A booking's amount is shared over its
//   nights by night price.
// - Cancellation revenue: what guests of cancelled bookings paid and did not
//   get back, shared over the nights they had booked. A cancelled booking
//   marked paid with no payment on this site (paid before online payment, #8)
//   is left out, because the site does not know what the host gave back:
//   `unknownCancellations` counts those. `refundsInProgress` counts the
//   counted bookings with a refund still being sent or that failed, and their
//   amount: money still in these figures until PayPal confirms it went back.
// - USD only: prices are USD and PayPal charges USD (invariant 8). Xendit's IDR
//   (P3-5) has to be added here.

import { addDays, eachNight, isDateString, nightsBetween } from "./dates.js";
import { formatMinorUnits, toMinorUnits } from "./payments/money.js";

export const REPORT_CURRENCY = "USD";
export const REPORT_YEAR_MIN = 2000;
export const REPORT_YEAR_MAX = 2100;

export const isReportYear = (value) => Number.isInteger(value) && value >= REPORT_YEAR_MIN && value <= REPORT_YEAR_MAX;

// The nights of the report's year: [from, to).
export const reportRange = (year) => {
  if (!isReportYear(year)) throw new RangeError(`Report year out of range: ${year}`);
  return { from: `${year}-01-01`, to: `${year + 1}-01-01` };
};

// A cancelled booking in these with no payment here kept money the site does
// not know. "refunded" without one is a payment refunded in full for not
// confirming the booking: nothing kept.
const KEPT_UNKNOWN_STATUSES = ["paid", "partially_refunded"];
const SOLD_STATUSES = ["confirmed", "completed"];

// `totalMinor` (a whole number >= 0) shared out by `weights` (whole numbers >=
// 0) in whole minor units that add up to it exactly: each share is rounded
// down, and the units left over go to the largest remainders, the earliest on
// a tie. All weights 0 share it equally. BigInt: a large total times a night's
// price in cents is past 2^53.
export const shareOut = (totalMinor, weights) => {
  if (weights.length === 0) return [];
  const units = weights.reduce((sum, weight) => sum + weight, 0);
  if (units === 0) return shareOut(totalMinor, weights.map(() => 1));
  const total = BigInt(totalMinor);
  const sum = BigInt(units);
  const shares = weights.map((weight) => Number((total * BigInt(weight)) / sum));
  const order = weights
    .map((weight, index) => ({ index, rest: (total * BigInt(weight)) % sum }))
    .sort((a, b) => (a.rest === b.rest ? a.index - b.index : a.rest > b.rest ? -1 : 1));
  let left = totalMinor - shares.reduce((acc, share) => acc + share, 0);
  for (let k = 0; left > 0; k += 1, left -= 1) shares[order[k].index] += 1;
  return shares;
};

const minorOf = (amount) => toMinorUnits(amount, REPORT_CURRENCY);

// The booking's nights with their prices in cents, from the price it stored
// (price_breakdown, P4-1), or null when it has none that fits its dates (a
// booking from before, or one whose stored nights do not match).
const storedNights = (booking, nights) => {
  const nightly = booking.priceBreakdown?.nightly;
  if (!Array.isArray(nightly) || nightly.length !== nights.length) return null;
  const prices = nightly.map((night, i) => (night?.date === nights[i] ? minorOf(night.price) : null));
  return prices.every((price) => price !== null) ? prices : null;
};

// Room revenue of a whole booking, in cents: its nights after the long-stay
// discount (stayQuote in lib/pricing.js). A booking without a stored price
// uses its nightly rate times its nights, never more than it paid.
const roomMinorOf = (booking, prices, nights, paidMinor) => {
  if (prices) {
    const discount = booking.priceBreakdown.discount ? minorOf(booking.priceBreakdown.discount.amount) ?? 0 : 0;
    return Math.max(0, prices.reduce((sum, price) => sum + price, 0) - discount);
  }
  const rate = minorOf(booking.pricePerNight);
  return rate === null ? paidMinor : Math.min(rate * nights.length, paidMinor);
};

const emptyMonth = (month, days) => ({
  month,
  days,
  bookedNights: 0,
  channelNights: 0,
  blockedNights: 0,
  roomMinor: 0,
  stayMinor: 0,
  cancellationMinor: 0,
});

const monthsOf = (year) =>
  Array.from({ length: 12 }, (_, i) => {
    const first = `${year}-${String(i + 1).padStart(2, "0")}-01`;
    const next = i === 11 ? `${year + 1}-01-01` : `${year}-${String(i + 2).padStart(2, "0")}-01`;
    return emptyMonth(first.slice(0, 7), nightsBetween(first, next));
  });

const addInto = (target, source) => {
  for (const key of ["days", "bookedNights", "channelNights", "blockedNights", "roomMinor", "stayMinor", "cancellationMinor"]) {
    target[key] += source[key];
  }
  return target;
};

const dollars = (minor) => Number(formatMinorUnits(minor, REPORT_CURRENCY));

// What the screen and the CSV show for a month (or a sum of months).
// `channelComplete`: every other channel's night of it is known (a block or
// a recorded night).
const rowView = (row, channelComplete) => {
  const availableNights = row.days - row.blockedNights;
  const occupied = row.bookedNights + row.channelNights;
  return {
    month: row.month,
    days: row.days,
    availableNights,
    bookedNights: row.bookedNights,
    channelNights: row.channelNights,
    blockedNights: row.blockedNights,
    channelComplete,
    occupancy: availableNights > 0 ? Math.round((occupied / availableNights) * 10000) / 10000 : null,
    roomRevenue: dollars(row.roomMinor),
    adr: row.bookedNights > 0 ? dollars(Math.round(row.roomMinor / row.bookedNights)) : null,
    stayRevenue: dollars(row.stayMinor),
    cancellationRevenue: dollars(row.cancellationMinor),
    revenue: dollars(row.stayMinor + row.cancellationMinor),
  };
};

// An occupancy (rowView, 4 decimals) as a percentage with one decimal, "6.5",
// or null. From the whole number of ten-thousandths, so 0.0645 is 6.5, not the
// 6.4 that 6.449999… would give.
export const occupancyPercent = (ratio) => (ratio === null ? null : (Math.round(Math.round(ratio * 10000) / 10) / 10).toFixed(1));

// `channelKnown(first, next)`: whether other channels' nights [first, next)
// are all known, for this villa or these villas.
const nextMonth = (month) => {
  const [y, m] = month.split("-").map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
};
const sectionView = (months, year, channelKnown) => ({
  months: months.map((month) => rowView(month, channelKnown(`${month.month}-01`, nextMonth(month.month)))),
  total: rowView(
    months.reduce((sum, month) => addInto(sum, month), emptyMonth(String(year), 0)),
    channelKnown(`${year}-01-01`, `${year + 1}-01-01`),
  ),
});

// today: the date at the villa (todayInVillaTz).
// villas: [{ villaId, name, hasChannelCalendar, channelRecordedFrom }]
// bookings: [{ villaId, checkIn, checkOut, status, paymentStatus, totalAmount,
//   pricePerNight, priceBreakdown, refundedMinor, unfinishedRefundMinor,
//   hasPayment }], where refundedMinor is what PayPal finished refunding of the
//   payment that paid for the booking, unfinishedRefundMinor what is still
//   being refunded or failed, and hasPayment says such a payment exists
//   (db.js).
// blocks: [{ villaId, startDate, endDate, source }] ('manual' or 'ical:<id>')
// villas[].channelRecordedFrom: the night from which every night of the
//   villa's channel calendars is in channelNights, or null (db.js).
// channelNights: [{ villaId, night }], the other channels' nights syncs
//   recorded.
// channelGaps: [{ villaId, from, to }], nights [from, to) of a villa a sync
//   may have missed (#142).
// channelSyncedOn: [{ villaId, day }], the day at the villa each of its
//   recording calendars last synced: nights after it and before yesterday
//   (which the next sync's feed shows) may be missing while its feed fails,
//   a gap still open (`ongoing`, #142).
export const revenueReport = ({
  year,
  today,
  villas = [],
  bookings = [],
  blocks = [],
  channelNights = [],
  channelGaps = [],
  channelSyncedOn = [],
}) => {
  const { from, to } = reportRange(year);
  if (!isDateString(today)) throw new RangeError(`Report needs today's date: ${today}`);
  // The first night a channel sync keeps as a block: yesterday's (lib/ical.js).
  const yesterday = addDays(today, -1);
  // From when the villa's other channels' nights are all known: null without a
  // channel calendar. Never after yesterday, which a sync still keeps.
  const channelKnownFromOf = ({ hasChannelCalendar, channelRecordedFrom }) => {
    if (!hasChannelCalendar) return null;
    return isDateString(channelRecordedFrom) && channelRecordedFrom < yesterday ? channelRecordedFrom : yesterday;
  };
  const inYear = (night) => night >= from && night < to;
  const monthIndex = (night) => Number(night.slice(5, 7)) - 1;

  // The villas listed, and any other villa a counted booking is for (one no
  // longer listed). Nothing else adds a villa: its nights would dilute the
  // occupancy of all villas.
  const byVilla = new Map();
  const addVilla = ({ villaId, name, hasChannelCalendar = false, channelRecordedFrom = null }) => {
    const villa = {
      villaId,
      name: name || villaId,
      channelKnownFrom: channelKnownFromOf({ hasChannelCalendar, channelRecordedFrom }),
      months: monthsOf(year),
      gaps: [],
      booked: new Set(),
      channel: new Set(),
      blocked: new Set(),
    };
    byVilla.set(villaId, villa);
    return villa;
  };
  for (const villa of villas) addVilla(villa);
  const villaOf = (villaId) => byVilla.get(villaId) ?? addVilla({ villaId });

  let unknownCancellations = 0;
  const refundsInProgress = { count: 0, minor: 0 };
  for (const booking of bookings) {
    const nights = eachNight(booking.checkIn, booking.checkOut);
    if (!nights.some(inYear)) continue;
    const sold = SOLD_STATUSES.includes(booking.status);
    if (!sold && booking.status !== "cancelled") continue;
    if (!sold && !booking.hasPayment) {
      if (KEPT_UNKNOWN_STATUSES.includes(booking.paymentStatus)) unknownCancellations += 1;
      continue;
    }
    if (booking.unfinishedRefundMinor > 0) {
      refundsInProgress.count += 1;
      refundsInProgress.minor += booking.unfinishedRefundMinor;
    }
    const paidMinor = minorOf(booking.totalAmount) ?? 0;
    const netMinor = Math.max(0, paidMinor - (booking.refundedMinor || 0));
    const prices = storedNights(booking, nights);
    const weights = prices ?? nights.map(() => 1);
    const villa = villaOf(booking.villaId);

    if (sold) {
      const room = shareOut(roomMinorOf(booking, prices, nights, paidMinor), weights);
      const stay = shareOut(netMinor, weights);
      nights.forEach((night, i) => {
        if (!inYear(night)) return;
        const month = villa.months[monthIndex(night)];
        month.roomMinor += room[i];
        month.stayMinor += stay[i];
        villa.booked.add(night);
      });
    } else {
      const kept = shareOut(netMinor, weights);
      nights.forEach((night, i) => {
        if (inYear(night)) villa.months[monthIndex(night)].cancellationMinor += kept[i];
      });
    }
  }

  for (const block of blocks) {
    const start = block.startDate > from ? block.startDate : from;
    const end = block.endDate < to ? block.endDate : to;
    const villa = byVilla.get(block.villaId);
    if (!villa || start >= end) continue;
    const into = block.source === "manual" ? villa.blocked : villa.channel;
    for (let night = start; night < end; night = addDays(night, 1)) into.add(night);
  }
  for (const { villaId, night } of channelNights) {
    const villa = byVilla.get(villaId);
    if (villa && isDateString(night) && inYear(night)) villa.channel.add(night);
  }
  const addGap = (villaId, gapFrom, gapTo, extra = {}) => {
    const villa = byVilla.get(villaId);
    if (villa && isDateString(gapFrom) && isDateString(gapTo) && gapFrom < to && gapTo > from && gapFrom < gapTo) {
      villa.gaps.push({ from: gapFrom, to: gapTo, ...extra });
    }
  };
  for (const gap of channelGaps) addGap(gap.villaId, gap.from, gap.to);
  for (const { villaId, day } of channelSyncedOn) {
    if (isDateString(day)) addGap(villaId, addDays(day, 1) < today ? addDays(day, 1) : today, yesterday, { ongoing: true });
  }

  // Each night counts once: a booking here first, then another channel, then
  // the host's own block.
  for (const villa of byVilla.values()) {
    for (const night of villa.booked) villa.months[monthIndex(night)].bookedNights += 1;
    for (const night of villa.channel) {
      if (!villa.booked.has(night)) villa.months[monthIndex(night)].channelNights += 1;
    }
    for (const night of villa.blocked) {
      if (!villa.booked.has(night) && !villa.channel.has(night)) villa.months[monthIndex(night)].blockedNights += 1;
    }
  }

  const ordered = [...byVilla.values()];
  const allMonths = monthsOf(year).map((month, i) => {
    month.days = 0;
    for (const villa of ordered) addInto(month, villa.months[i]);
    return month;
  });
  // Whether other channels' nights [first, next) are all known: from the
  // known start on, and no gap in them.
  const known = (knownFrom, gaps) => (first, next) =>
    (knownFrom === null || first >= knownFrom) && !gaps.some((gap) => gap.from < next && gap.to > first);
  // All villas are whole from the latest villa's.
  const allKnownFrom = ordered.reduce(
    (latest, villa) => (villa.channelKnownFrom !== null && (latest === null || villa.channelKnownFrom > latest) ? villa.channelKnownFrom : latest),
    null,
  );
  return {
    year,
    currency: REPORT_CURRENCY,
    channelKnownFrom: allKnownFrom ?? yesterday,
    // The gaps of the year, villa by villa, for the screen to name.
    channelGaps: ordered.flatMap((villa) => villa.gaps.map((gap) => ({ villaId: villa.villaId, name: villa.name, ...gap }))),
    villas: ordered.map((villa) => ({
      villaId: villa.villaId,
      name: villa.name,
      channelKnownFrom: villa.channelKnownFrom,
      channelGaps: villa.gaps,
      ...sectionView(villa.months, year, known(villa.channelKnownFrom, villa.gaps)),
    })),
    all: sectionView(allMonths, year, known(allKnownFrom, ordered.flatMap((villa) => villa.gaps))),
    unknownCancellations,
    refundsInProgress: { count: refundsInProgress.count, amount: dollars(refundsInProgress.minor) },
  };
};

// A CSV of the report, for a spreadsheet: a row per villa and month, then a
// year row per villa, then the same for all villas. Comma-separated, CRLF line
// ends (RFC 4180), with a byte order mark so Excel reads the Korean headers as
// UTF-8. A text cell that a spreadsheet would run as a formula (= + - @ at the
// start) gets a leading apostrophe.
export const REVENUE_CSV_HEADERS = [
  "빌라",
  "월",
  "판매 가능 숙박일",
  "예약 숙박일",
  "다른 채널 숙박일",
  "호스트 차단일",
  "점유율(%)",
  "객실 매출(USD)",
  "평균 단가(USD)",
  "숙박 매출(USD)",
  "취소 수입(USD)",
  "합계(USD)",
  "참고",
];

export const CHANNEL_INCOMPLETE_NOTE = "지난 밤의 다른 채널 예약 빠짐";

const csvText = (value) => {
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};
const csvMoney = (amount) => (amount === null ? "" : amount.toFixed(2));
const csvPercent = (ratio) => occupancyPercent(ratio) ?? "";

export const revenueReportCsv = (report, { allVillasName = "전체 빌라" } = {}) => {
  const lines = [REVENUE_CSV_HEADERS.map(csvText).join(",")];
  const section = (name, { months, total }) => {
    for (const row of [...months, { ...total, month: `${report.year} 합계` }]) {
      lines.push(
        [
          csvText(name),
          csvText(row.month),
          row.availableNights,
          row.bookedNights,
          row.channelNights,
          row.blockedNights,
          csvPercent(row.occupancy),
          csvMoney(row.roomRevenue),
          csvMoney(row.adr),
          csvMoney(row.stayRevenue),
          csvMoney(row.cancellationRevenue),
          csvMoney(row.revenue),
          row.channelComplete ? "" : csvText(CHANNEL_INCOMPLETE_NOTE),
        ].join(","),
      );
    }
  };
  for (const villa of report.villas) section(villa.name, villa);
  section(allVillasName, report.all);
  return `\uFEFF${lines.join("\r\n")}\r\n`;
};
