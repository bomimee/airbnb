// The revenue report's arithmetic (PLAN P7-2): lib/revenueReport.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { weekdayOf } from "../lib/dates.js";
import { stayQuote } from "../lib/pricing.js";
import {
  isReportYear,
  occupancyPercent,
  reportRange,
  revenueReport,
  revenueReportCsv,
  shareOut,
  REVENUE_CSV_HEADERS,
} from "../lib/revenueReport.js";

const VILLAS = [{ villaId: "v1", name: "Villa One" }];
// Before the 2026 reports: every 2026 night is one a channel sync still keeps.
const TODAY = "2025-06-01";

// A booking as db.js getRevenueReportRows returns it, priced by stayQuote.
const booking = ({
  villaId = "v1",
  checkIn,
  checkOut,
  rate = () => 100,
  fees = { cleaningFee: 0, taxRate: 0 },
  status = "confirmed",
  paymentStatus = "paid",
  refundedMinor = 0,
  unfinishedRefundMinor = 0,
  hasPayment = true,
  breakdown = true,
}) => {
  const quote = stayQuote(rate, checkIn, checkOut, fees);
  return {
    villaId,
    checkIn,
    checkOut,
    status,
    paymentStatus,
    totalAmount: quote.totalAmount.toFixed(2),
    pricePerNight: "100.00",
    priceBreakdown: breakdown ? quote : null,
    refundedMinor,
    unfinishedRefundMinor,
    hasPayment,
  };
};

const month = (report, villaIndex, monthNumber) =>
  (villaIndex === null ? report.all : report.villas[villaIndex]).months[monthNumber - 1];

test("shareOut: whole units that add up exactly, the leftovers to the largest remainders", () => {
  assert.deepEqual(shareOut(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(shareOut(1000, [100, 200, 100]), [250, 500, 250]);
  assert.deepEqual(shareOut(101, [1, 2]), [34, 67]);
  assert.deepEqual(shareOut(5, [0, 0]), [3, 2]);
  assert.deepEqual(shareOut(0, [3, 4]), [0, 0]);
  assert.deepEqual(shareOut(7, []), []);
  // Past 2^53 in the middle: 99,999,999.99 USD shared by night prices in cents.
  const big = shareOut(9_999_999_999, [9_999_999, 1]);
  assert.equal(big[0] + big[1], 9_999_999_999);
  assert.ok(big.every(Number.isSafeInteger));
});

test("occupancy shows as a percentage with one decimal, rounded from its four decimals", () => {
  assert.equal(occupancyPercent(0.0645), "6.5");
  assert.equal(occupancyPercent(0.0082), "0.8");
  assert.equal(occupancyPercent(1), "100.0");
  assert.equal(occupancyPercent(0), "0.0");
  assert.equal(occupancyPercent(null), null);
});

test("the report year is a whole year at the villa, 2000 to 2100", () => {
  assert.deepEqual(reportRange(2026), { from: "2026-01-01", to: "2027-01-01" });
  for (const good of [2000, 2026, 2100]) assert.equal(isReportYear(good), true);
  for (const bad of [1999, 2101, 2026.5, "2026", null, NaN]) assert.equal(isReportYear(bad), false);
  assert.throws(() => revenueReport({ today: TODAY, year: 1999 }), RangeError);
  assert.throws(() => revenueReport({ year: 2026 }), RangeError, "today is needed");
  assert.throws(() => revenueReport({ today: "2026-13-01", year: 2026 }), RangeError);
});

test("a stay over two months is split by night, and the month's nights decide occupancy", () => {
  const report = revenueReport({
    today: TODAY,
    year: 2026,
    villas: VILLAS,
    bookings: [booking({ checkIn: "2026-01-30", checkOut: "2026-02-02" })],
  });
  const jan = month(report, 0, 1);
  const feb = month(report, 0, 2);
  assert.equal(jan.days, 31);
  assert.equal(jan.bookedNights, 2);
  assert.equal(feb.days, 28);
  assert.equal(feb.bookedNights, 1);
  assert.equal(jan.roomRevenue, 200);
  assert.equal(feb.roomRevenue, 100);
  assert.equal(jan.adr, 100);
  assert.equal(jan.occupancy, Math.round((2 / 31) * 10000) / 10000);
  assert.equal(feb.occupancy, Math.round((1 / 28) * 10000) / 10000);
  assert.equal(month(report, 0, 3).occupancy, 0);
  assert.equal(month(report, 0, 3).adr, null);
  assert.equal(report.villas[0].total.bookedNights, 3);
  assert.equal(report.villas[0].total.days, 365);
  assert.equal(report.villas[0].total.month, "2026");
  assert.equal(report.currency, "USD");
});

test("checkout day is not a night: a stay ending on the 1st has no night in that month (invariant 2)", () => {
  const report = revenueReport({ today: TODAY, year: 2026, villas: VILLAS, bookings: [booking({ checkIn: "2026-03-29", checkOut: "2026-04-01" })] });
  assert.equal(month(report, 0, 3).bookedNights, 3);
  assert.equal(month(report, 0, 4).bookedNights, 0);
  assert.equal(month(report, 0, 4).stayRevenue, 0);
});

test("room revenue is the nights after the long-stay discount; stay revenue adds cleaning and tax, shared by night price", () => {
  // Fri and Sat at 150, other nights 100; 7 nights with a 10% weekly discount.
  const rate = (night) => ([5, 6].includes(weekdayOf(night)) ? 150 : 100);
  const fees = { cleaningFee: 50, taxRate: 0.1, weeklyDiscount: 0.1 };
  const b = booking({ checkIn: "2026-05-25", checkOut: "2026-06-01", rate, fees });
  const quote = b.priceBreakdown;
  const report = revenueReport({ today: TODAY, year: 2026, villas: VILLAS, bookings: [b] });
  const may = month(report, 0, 5);
  assert.equal(may.bookedNights, 7);
  assert.equal(may.roomRevenue, Math.round((quote.nightlyTotal - quote.discount.amount) * 100) / 100);
  assert.equal(may.stayRevenue, quote.totalAmount);
  assert.equal(may.adr, Math.round(((quote.nightlyTotal - quote.discount.amount) * 100) / 7) / 100);
  assert.equal(may.revenue, quote.totalAmount);
});

test("a stay into the next year counts only this year's nights, by night price", () => {
  const rate = (night) => (night === "2027-01-01" ? 300 : 100);
  const fees = { cleaningFee: 0, taxRate: 0 };
  const report2026 = revenueReport({ today: TODAY, year: 2026, villas: VILLAS, bookings: [booking({ checkIn: "2026-12-30", checkOut: "2027-01-02", rate, fees })] });
  const report2027 = revenueReport({ today: TODAY, year: 2027, villas: VILLAS, bookings: [booking({ checkIn: "2026-12-30", checkOut: "2027-01-02", rate, fees })] });
  assert.equal(month(report2026, 0, 12).bookedNights, 2);
  assert.equal(month(report2026, 0, 12).stayRevenue, 200);
  assert.equal(month(report2027, 0, 1).bookedNights, 1);
  assert.equal(month(report2027, 0, 1).stayRevenue, 300);
  assert.equal(report2026.villas[0].total.stayRevenue + report2027.villas[0].total.stayRevenue, 500);
});

test("a booking from before stored prices shares its amount equally; room revenue is its rate times nights, never more than paid", () => {
  const b = { ...booking({ checkIn: "2026-07-01", checkOut: "2026-07-04", fees: { cleaningFee: 30, taxRate: 0 } }), priceBreakdown: null };
  const report = revenueReport({ today: TODAY, year: 2026, villas: VILLAS, bookings: [b] });
  assert.equal(month(report, 0, 7).stayRevenue, 330);
  assert.equal(month(report, 0, 7).roomRevenue, 300);
  const cheap = { ...b, totalAmount: "250.00" };
  assert.equal(month(revenueReport({ today: TODAY, year: 2026, villas: VILLAS, bookings: [cheap] }), 0, 7).roomRevenue, 250);
  // Stored nights that do not match the dates are not used.
  const mismatched = { ...booking({ checkIn: "2026-07-01", checkOut: "2026-07-04" }), checkIn: "2026-07-02", checkOut: "2026-07-05" };
  assert.equal(month(revenueReport({ today: TODAY, year: 2026, villas: VILLAS, bookings: [mismatched] }), 0, 7).stayRevenue, 300);
});

test("refunds PayPal finished come off stay revenue, not off room revenue", () => {
  const report = revenueReport({
    today: TODAY,
    year: 2026,
    villas: VILLAS,
    bookings: [booking({ checkIn: "2026-08-10", checkOut: "2026-08-12", refundedMinor: 5_000, paymentStatus: "partially_refunded" })],
  });
  const aug = month(report, 0, 8);
  assert.equal(aug.stayRevenue, 150);
  assert.equal(aug.roomRevenue, 200);
  assert.equal(aug.revenue, 150);
});

test("holds and cancelled bookings are not booked nights; a cancelled one adds what the guest did not get back", () => {
  const report = revenueReport({
    today: TODAY,
    year: 2026,
    villas: VILLAS,
    bookings: [
      booking({ checkIn: "2026-09-01", checkOut: "2026-09-03", status: "pending", paymentStatus: "pending", hasPayment: false }),
      // Paid 300, 100 refunded (the first night kept, P3-6).
      booking({ checkIn: "2026-09-10", checkOut: "2026-09-13", status: "cancelled", paymentStatus: "partially_refunded", refundedMinor: 20_000 }),
      // Paid and refunded in full.
      booking({ checkIn: "2026-09-20", checkOut: "2026-09-22", status: "cancelled", paymentStatus: "refunded", refundedMinor: 20_000 }),
      // Never paid: a hold that ran out, or a payment PayPal refunded as not
      // confirming the booking (refunds of that kind are not in refundedMinor
      // and that payment does not count, db.js).
      booking({ checkIn: "2026-09-25", checkOut: "2026-09-27", status: "cancelled", paymentStatus: "refunded", hasPayment: false }),
      booking({ checkIn: "2026-09-27", checkOut: "2026-09-29", status: "cancelled", paymentStatus: "pending", hasPayment: false }),
    ],
  });
  const sep = month(report, 0, 9);
  assert.equal(sep.bookedNights, 0);
  assert.equal(sep.occupancy, 0);
  assert.equal(sep.stayRevenue, 0);
  assert.equal(sep.cancellationRevenue, 100);
  assert.equal(sep.revenue, 100);
  assert.equal(report.unknownCancellations, 0);
});

test("a cancelled booking marked paid with no payment here is left out and counted as unknown", () => {
  const report = revenueReport({
    today: TODAY,
    year: 2026,
    villas: VILLAS,
    bookings: [
      booking({ checkIn: "2026-10-01", checkOut: "2026-10-03", status: "cancelled", paymentStatus: "paid", hasPayment: false }),
      // In another year: not this report's.
      booking({ checkIn: "2025-10-01", checkOut: "2025-10-03", status: "cancelled", paymentStatus: "paid", hasPayment: false }),
    ],
  });
  assert.equal(month(report, 0, 10).cancellationRevenue, 0);
  assert.equal(report.unknownCancellations, 1);
});

test("a confirmed booking paid before online payment counts in full; completed stays count too", () => {
  const report = revenueReport({
    today: TODAY,
    year: 2026,
    villas: VILLAS,
    bookings: [
      booking({ checkIn: "2026-11-01", checkOut: "2026-11-03", hasPayment: false }),
      booking({ checkIn: "2026-11-05", checkOut: "2026-11-06", status: "completed" }),
    ],
  });
  assert.equal(month(report, 0, 11).bookedNights, 3);
  assert.equal(month(report, 0, 11).stayRevenue, 300);
});

test("channel nights count towards occupancy without money; the host's blocks are not for sale; each night counts once", () => {
  const report = revenueReport({
    today: TODAY,
    year: 2026,
    villas: VILLAS,
    bookings: [booking({ checkIn: "2026-06-10", checkOut: "2026-06-12" })],
    blocks: [
      { villaId: "v1", startDate: "2026-06-01", endDate: "2026-06-06", source: "ical:1" },
      // A second channel on the same nights, and one night of the booking.
      { villaId: "v1", startDate: "2026-06-04", endDate: "2026-06-07", source: "ical:2" },
      { villaId: "v1", startDate: "2026-06-11", endDate: "2026-06-12", source: "ical:2" },
      // The host's blocks: two nights on their own, one under a channel night.
      { villaId: "v1", startDate: "2026-06-20", endDate: "2026-06-22", source: "manual" },
      { villaId: "v1", startDate: "2026-06-06", endDate: "2026-06-07", source: "manual" },
    ],
  });
  const jun = month(report, 0, 6);
  assert.equal(jun.bookedNights, 2);
  assert.equal(jun.channelNights, 6);
  assert.equal(jun.blockedNights, 2);
  assert.equal(jun.availableNights, 28);
  assert.equal(jun.occupancy, Math.round((8 / 28) * 10000) / 10000);
  assert.equal(jun.roomRevenue, 200);
  assert.equal(jun.adr, 100);
});

test("blocks are cut to the year, and a month the host blocked whole has no occupancy", () => {
  const report = revenueReport({
    today: TODAY,
    year: 2026,
    villas: VILLAS,
    blocks: [
      { villaId: "v1", startDate: "2025-12-01", endDate: "2026-03-01", source: "manual" },
      { villaId: "v1", startDate: "2026-12-31", endDate: "2028-01-01", source: "ical:3" },
    ],
  });
  assert.equal(month(report, 0, 1).blockedNights, 31);
  assert.equal(month(report, 0, 1).availableNights, 0);
  assert.equal(month(report, 0, 1).occupancy, null);
  assert.equal(month(report, 0, 2).blockedNights, 28);
  assert.equal(month(report, 0, 3).blockedNights, 0);
  assert.equal(month(report, 0, 12).channelNights, 1);
  assert.equal(report.villas[0].total.blockedNights, 59);
});

test("all villas add up night counts and money; villas with no rows still show, unknown ones by id", () => {
  const report = revenueReport({
    today: TODAY,
    year: 2026,
    villas: [...VILLAS, { villaId: "v2", name: "Villa Two" }, { villaId: "v3", name: "" }],
    bookings: [
      booking({ checkIn: "2026-04-01", checkOut: "2026-04-04" }),
      booking({ villaId: "v2", checkIn: "2026-04-01", checkOut: "2026-04-02", rate: () => 200 }),
      booking({ villaId: "old", checkIn: "2026-04-10", checkOut: "2026-04-11" }),
    ],
  });
  assert.deepEqual(
    report.villas.map((v) => [v.villaId, v.name]),
    [
      ["v1", "Villa One"],
      ["v2", "Villa Two"],
      ["v3", "v3"],
      ["old", "old"],
    ],
  );
  const apr = month(report, null, 4);
  assert.equal(apr.days, 120);
  assert.equal(apr.bookedNights, 5);
  assert.equal(apr.roomRevenue, 600);
  assert.equal(apr.adr, 120);
  assert.equal(apr.occupancy, Math.round((5 / 120) * 10000) / 10000);
  assert.equal(report.all.total.days, 365 * 4);
  assert.equal(report.all.total.stayRevenue, 600);
});

test("the CSV has a row per villa and month, a year row each, then all villas; Excel-safe", () => {
  const report = revenueReport({
    today: TODAY,
    year: 2026,
    villas: [{ villaId: "v1", name: '=HYPERLINK("x"), "Sea"' }],
    bookings: [booking({ checkIn: "2026-01-30", checkOut: "2026-02-02" })],
  });
  const csv = revenueReportCsv(report);
  assert.ok(csv.startsWith("\uFEFF"));
  assert.ok(csv.endsWith("\r\n"));
  const lines = csv.slice(1).trimEnd().split("\r\n");
  assert.equal(lines.length, 1 + 13 * 2);
  assert.ok(lines.every((line) => !line.includes("지난 밤")), "no channel calendar: nothing missing");
  assert.equal(lines[0], REVENUE_CSV_HEADERS.join(","));
  // The name starts like a formula: an apostrophe first, then quoted for the
  // comma and the quotes.
  assert.equal(lines[1], `"'=HYPERLINK(""x""), ""Sea""",2026-01,31,2,0,0,6.5,200.00,100.00,200.00,0.00,200.00,`);
  assert.equal(lines[3].split(",").slice(-12, -10).join(","), "2026-03,31");
  assert.ok(lines[3].endsWith(",0.0,0.00,,0.00,0.00,0.00,"));
  assert.ok(lines[13].includes(",2026 합계,365,3,0,0,0.8,300.00,100.00,300.00,0.00,300.00"));
  assert.ok(lines[14].startsWith("전체 빌라,2026-01,31,2,"));
  assert.ok(lines[26].startsWith("전체 빌라,2026 합계,365,3,"));
});

test("other channels' nights before yesterday are gone after a sync: those months say so, for villas with a channel calendar", () => {
  const report = revenueReport({
    year: 2026,
    today: "2026-03-15",
    villas: [
      { villaId: "v1", name: "Villa One", hasChannelCalendar: true },
      { villaId: "v2", name: "Villa Two", hasChannelCalendar: false },
    ],
    blocks: [{ villaId: "v1", startDate: "2026-03-14", endDate: "2026-03-17", source: "ical:1" }],
  });
  assert.equal(report.channelKnownFrom, "2026-03-14");
  const complete = (section) => [...section.months.map((m) => m.channelComplete), section.total.channelComplete];
  // January to March start before yesterday; April on are all kept.
  assert.deepEqual(complete(report.villas[0]), [false, false, false, true, true, true, true, true, true, true, true, true, false]);
  assert.deepEqual(complete(report.villas[1]), Array(13).fill(true));
  assert.deepEqual(complete(report.all), complete(report.villas[0]));
  assert.equal(month(report, 0, 3).channelNights, 3);
  // A month that starts on yesterday is whole.
  const fromFirst = revenueReport({ year: 2026, today: "2026-04-02", villas: [{ villaId: "v1", hasChannelCalendar: true }] });
  assert.equal(month(fromFirst, 0, 4).channelComplete, true);
  assert.equal(month(fromFirst, 0, 3).channelComplete, false);

  const lines = revenueReportCsv(report).slice(1).trimEnd().split("\r\n");
  assert.equal(lines[0].split(",").at(-1), "참고");
  assert.ok(lines[1].startsWith("Villa One,2026-01,") && lines[1].endsWith(",지난 밤의 다른 채널 예약 빠짐"));
  assert.ok(lines[4].startsWith("Villa One,2026-04,") && lines[4].endsWith(","));
  assert.ok(lines[14].startsWith("Villa Two,2026-01,") && lines[14].endsWith(","));
});

test("months with nights a sync may have missed are not whole, per villa and for all villas; the gaps are listed (#142)", () => {
  const report = revenueReport({
    year: 2026,
    today: "2026-12-15",
    villas: [
      { villaId: "v1", name: "Villa One", hasChannelCalendar: true, channelRecordedFrom: "2026-01-01" },
      { villaId: "v2", name: "Villa Two", hasChannelCalendar: true, channelRecordedFrom: "2026-01-01" },
    ],
    channelGaps: [
      // March 30 to April 1 (the night of the 1st not included): March only.
      { villaId: "v1", from: "2026-03-30", to: "2026-04-01" },
      { villaId: "v2", from: "2026-06-10", to: "2026-06-12" },
      // Another year, a villa not listed: not counted.
      { villaId: "v1", from: "2025-05-01", to: "2025-05-03" },
      { villaId: "gone", from: "2026-08-01", to: "2026-08-03" },
    ],
  });
  const complete = (section) => [...section.months.map((m) => m.channelComplete), section.total.channelComplete];
  const allBut = (...months) => [...Array.from({ length: 12 }, (_, i) => !months.includes(i + 1)), false];
  assert.deepEqual(complete(report.villas[0]), allBut(3));
  assert.deepEqual(complete(report.villas[1]), allBut(6));
  assert.deepEqual(complete(report.all), allBut(3, 6));
  assert.deepEqual(report.villas[0].channelGaps, [{ from: "2026-03-30", to: "2026-04-01" }]);
  assert.deepEqual(report.channelGaps, [
    { villaId: "v1", name: "Villa One", from: "2026-03-30", to: "2026-04-01" },
    { villaId: "v2", name: "Villa Two", from: "2026-06-10", to: "2026-06-12" },
  ]);
  // A calendar whose feed has failed since March 3: the nights after that day
  // and before yesterday may be missing, a gap still open.
  const failing = revenueReport({
    year: 2026,
    today: "2026-04-20",
    villas: [{ villaId: "v1", name: "Villa One", hasChannelCalendar: true, channelRecordedFrom: "2026-01-01" }],
    channelSyncedOn: [{ villaId: "v1", day: "2026-03-03" }],
  });
  assert.deepEqual(failing.villas[0].channelGaps, [{ from: "2026-03-04", to: "2026-04-19", ongoing: true }]);
  assert.deepEqual(complete(failing.villas[0]), allBut(3, 4));
  // Synced yesterday or the day before: nothing open.
  for (const day of ["2026-04-19", "2026-04-18"]) {
    const fresh = revenueReport({
      year: 2026,
      today: "2026-04-20",
      villas: [{ villaId: "v1", name: "Villa One", hasChannelCalendar: true, channelRecordedFrom: "2026-01-01" }],
      channelSyncedOn: [{ villaId: "v1", day }],
    });
    assert.deepEqual(fresh.villas[0].channelGaps, [], day);
  }

  // Without gaps, a villa recorded from the start of the year is whole.
  const whole = revenueReport({ year: 2026, today: "2026-12-15", villas: [{ villaId: "v1", name: "One", hasChannelCalendar: true, channelRecordedFrom: "2026-01-01" }] });
  assert.deepEqual(complete(whole.villas[0]), Array(13).fill(true));
  assert.deepEqual(whole.channelGaps, []);
});

test("other channels' nights a sync recorded still count after it lets them go; a villa is whole from the night its calendars were first recorded (#138)", () => {
  const villas = [
    { villaId: "v1", name: "Villa One", hasChannelCalendar: true, channelRecordedFrom: "2026-02-10" },
    { villaId: "v2", name: "Villa Two", hasChannelCalendar: true, channelRecordedFrom: null },
    { villaId: "v3", name: "Villa Three", hasChannelCalendar: false },
  ];
  const report = revenueReport({
    year: 2026,
    today: "2026-03-15",
    villas,
    bookings: [booking({ villaId: "v1", checkIn: "2026-02-21", checkOut: "2026-02-22" })],
    blocks: [{ villaId: "v1", startDate: "2026-03-14", endDate: "2026-03-16", source: "ical:1" }],
    channelNights: [
      // Recorded nights the sync no longer keeps; one a booking here also has
      // counts as booked.
      { villaId: "v1", night: "2026-02-20" },
      { villaId: "v1", night: "2026-02-21" },
      // Yesterday's night, which the block still has too: once.
      { villaId: "v1", night: "2026-03-14" },
      // Another year, and a villa not listed: not counted, no villa added.
      { villaId: "v1", night: "2025-12-31" },
      { villaId: "gone", night: "2026-02-20" },
    ],
  });
  assert.deepEqual(report.villas.map((v) => [v.villaId, v.channelKnownFrom]), [
    ["v1", "2026-02-10"],
    // Not recorded yet: from yesterday, the night a sync still keeps.
    ["v2", "2026-03-14"],
    ["v3", null],
  ]);
  assert.equal(month(report, 0, 2).channelNights, 1);
  assert.equal(month(report, 0, 2).bookedNights, 1);
  assert.equal(month(report, 0, 3).channelNights, 2);
  assert.equal(month(report, 0, 1).channelNights, 0);
  assert.equal(report.all.total.channelNights, 3);

  const complete = (section) => [...section.months.map((m) => m.channelComplete), section.total.channelComplete];
  // February starts before the 10th: not whole. March on are.
  assert.deepEqual(complete(report.villas[0]), [false, false, ...Array(10).fill(true), false]);
  assert.deepEqual(complete(report.villas[1]), [false, false, false, ...Array(9).fill(true), false]);
  assert.deepEqual(complete(report.villas[2]), Array(13).fill(true));
  // All villas: whole only from the latest of them.
  assert.equal(report.channelKnownFrom, "2026-03-14");
  assert.deepEqual(complete(report.all), complete(report.villas[1]));

  const one = revenueReport({ year: 2026, today: "2026-03-15", villas: [villas[0], villas[2]] });
  assert.equal(one.channelKnownFrom, "2026-02-10");
  assert.deepEqual(complete(one.all), complete(one.villas[0]));
  // A recorded start after yesterday (another clock) is never trusted past
  // what a sync keeps; a value that is not a date is not trusted at all.
  for (const channelRecordedFrom of ["2026-04-01", "soon", 20260210]) {
    const odd = revenueReport({ year: 2026, today: "2026-03-15", villas: [{ villaId: "v1", hasChannelCalendar: true, channelRecordedFrom }] });
    assert.equal(odd.villas[0].channelKnownFrom, "2026-03-14", String(channelRecordedFrom));
  }
});

test("refunds still being sent or that failed are counted, with their amount, for the bookings the report counts", () => {
  const report = revenueReport({
    today: TODAY,
    year: 2026,
    villas: VILLAS,
    bookings: [
      booking({ checkIn: "2026-02-01", checkOut: "2026-02-04", status: "cancelled", paymentStatus: "paid", unfinishedRefundMinor: 30_000 }),
      booking({ checkIn: "2026-02-10", checkOut: "2026-02-11", unfinishedRefundMinor: 1_050 }),
      // Not this year's, and not paid here: not counted.
      booking({ checkIn: "2025-02-01", checkOut: "2025-02-03", status: "cancelled", unfinishedRefundMinor: 500 }),
      booking({ checkIn: "2026-02-20", checkOut: "2026-02-22", status: "cancelled", paymentStatus: "paid", hasPayment: false, unfinishedRefundMinor: 500 }),
    ],
  });
  assert.deepEqual(report.refundsInProgress, { count: 2, amount: 310.5 });
  // Still in the money until PayPal confirms the refund (invariant 7).
  assert.equal(month(report, 0, 2).cancellationRevenue, 300);
  assert.equal(month(report, 0, 2).stayRevenue, 100);
  assert.deepEqual(revenueReport({ today: TODAY, year: 2026, villas: VILLAS }).refundsInProgress, { count: 0, amount: 0 });
});

test("a villa that is not listed shows only for a booking the report counts; blocks and holds do not add one", () => {
  const report = revenueReport({
    today: TODAY,
    year: 2026,
    villas: VILLAS,
    bookings: [
      booking({ villaId: "gone", checkIn: "2026-05-01", checkOut: "2026-05-03", status: "cancelled", paymentStatus: "pending", hasPayment: false }),
      booking({ villaId: "gone", checkIn: "2026-05-05", checkOut: "2026-05-07", status: "pending", paymentStatus: "pending", hasPayment: false }),
    ],
    blocks: [{ villaId: "gone", startDate: "2026-05-01", endDate: "2026-05-10", source: "manual" }],
  });
  assert.deepEqual(report.villas.map((v) => v.villaId), ["v1"]);
  assert.equal(report.all.total.days, 365);
  const kept = revenueReport({
    today: TODAY,
    year: 2026,
    villas: VILLAS,
    bookings: [booking({ villaId: "gone", checkIn: "2026-05-01", checkOut: "2026-05-03", status: "cancelled", paymentStatus: "partially_refunded", refundedMinor: 10_000 })],
  });
  assert.deepEqual(kept.villas.map((v) => [v.villaId, v.name]), [["v1", "Villa One"], ["gone", "gone"]]);
  assert.equal(month(kept, 1, 5).cancellationRevenue, 100);
});
