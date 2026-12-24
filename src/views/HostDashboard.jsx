import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useNavigate } from "react-router";
import { useAuth, useBookings, useVillas } from "../context/contexts";
import AdminContent from "./AdminContent";
import ChannelCalendars, { ChannelConflictBanner } from "../components/ChannelCalendars";
import PaymentAttention from "../components/PaymentAttention";
import EmailAttention from "../components/EmailAttention";
import ProxyCheck from "../components/ProxyCheck";
import MessageInbox from "../components/MessageInbox";
import RefundHistory from "../components/RefundHistory";
import RevenueReport from "../components/RevenueReport";
import {
  BarChart3,
  TrendingUp,
  DollarSign,
  Calendar,
  Sliders,
  Ban,
  LayoutDashboard,
  Edit3,
} from "lucide-react";
import { dayOfMonth, firstOfMonth, monthGrid, monthParts, todayInVillaTz } from "../../lib/dates.js";
import { countryName, whatsappLink } from "../../lib/guestDetails.js";
import { previewOf } from "../../lib/messages.js";
import { occupancyPercent } from "../../lib/revenueReport.js";
import { bookingPath } from "../utils/paths";
import { formatUsd } from "../utils/villaHelpers";

export default function HostDashboard() {
  const { currentUser, apiRequest } = useAuth();
  const { villaIds, villaConfigs } = useVillas();
  const {
    bookings,
    bookingsStatus,
    blockedDates,
    importedDates,
    blockedDatesLoading,
    blockedDatesError,
    toggleDateBlock,
    cancelBooking,
  } = useBookings();
  const { pathname } = useLocation();
  const navigate = useNavigate();

  // Cancelling a booking (P3-1, P3-2): the refund is shown first, and the
  // cancel goes ahead only for the amount shown. For a paid booking the host
  // chooses: everything back (the host's own reason), or what the booking's
  // policy gives a guest who asked the host to cancel (D3). The site sends the
  // refund to PayPal right away; one it could not send stays in
  // PaymentAttention for a retry.
  const [hostCancel, setHostCancel] = useState(null); // { booking, preview, changed }
  const [cancelNotice, setCancelNotice] = useState(null); // { kind: "ok" | "error", text }
  const [attentionReload, setAttentionReload] = useState(0);

  const cancellationPreview = async (booking) => {
    const preview = await apiRequest(`/api/bookings/${booking.id}/cancellation-preview`);
    if (preview.ok && preview.data.canCancel) return preview.data;
    setCancelNotice({ kind: "error", text: `취소할 수 없습니다: ${preview.data.reason || preview.data.error || "예약을 확인하지 못했습니다."}` });
    return null;
  };

  const confirmHostCancel = async (booking) => {
    setCancelNotice(null);
    const preview = await cancellationPreview(booking);
    if (preview) setHostCancel({ booking, preview });
  };

  // What happened to the money, for the host.
  const cancelledNotice = (booking, done) => {
    const name = `예약 ${booking.bookingNumber}을(를) 취소했습니다.`;
    const amount = formatUsd(done.refundAmount);
    if (!done.refund) {
      return done.refundAmount > 0
        ? { kind: "error", text: `${name} 결제 기록이 없는 예약이라 이 사이트에서 환불을 보내지 않았습니다. ${amount}을(를) 직접 환불해 주세요.` }
        : { kind: "ok", text: `${name} 돌려줄 금액은 없습니다.` };
    }
    if (done.refund.status === "succeeded") return { kind: "ok", text: `${name} PayPal로 ${amount} 환불을 보냈습니다.` };
    if (done.refund.status === "failed") {
      return { kind: "error", text: `${name} 그러나 환불 ${amount}을(를) 보내지 못했습니다. '끝나지 않은 환불'에서 다시 보내거나 결제사에서 직접 환불해 주세요.` };
    }
    return { kind: "error", text: `${name} 환불 ${amount}은(는) 아직 끝나지 않았습니다. '끝나지 않은 환불'에서 확인해 주세요.` };
  };

  const doHostCancel = async (choice) => {
    const { booking, preview } = hostCancel;
    const amount = choice === "policy" ? preview.policyRefund.refundAmount : preview.refundAmount;
    setHostCancel(null);
    const done = await cancelBooking(booking.id, amount, preview.policyRefund ? choice : undefined);
    if (!done.ok) {
      if (done.code === "REFUND_CHANGED") {
        const fresh = await cancellationPreview(booking);
        if (fresh) setHostCancel({ booking, preview: fresh, changed: true });
        return;
      }
      setCancelNotice({ kind: "error", text: `취소하지 못했습니다: ${done.error}` });
      return;
    }
    setCancelNotice(cancelledNotice(booking, done));
    setAttentionReload((n) => n + 1);
  };

  // "100%", or "첫날 요금 $X 제외" / "첫날 요금 $X 제외 후 50%" when the
  // booking's policy keeps the first night (P3-6).
  const policyBasis = (refund) => {
    const percent = `${Math.round(refund.refundRate * 100)}%`;
    if (refund.firstNightKept === undefined) return percent;
    const kept = `첫날 요금 ${formatUsd(refund.firstNightKept)} 제외`;
    return refund.refundRate === 1 ? kept : `${kept} 후 ${percent}`;
  };

  // The tab is in the address (/host, /host/content, /host/revenue; PLAN
  // P4-1, P7-2).
  const TAB_PATHS = { dashboard: "/host", content: "/host/content", revenue: "/host/revenue" };
  const hostPath = pathname.replace(/\/+$/, "");
  const activeTab = Object.keys(TAB_PATHS).find((tab) => TAB_PATHS[tab] === hostPath) || "dashboard";
  const setActiveTab = (tab) => navigate(TAB_PATHS[tab]);

  // This month's occupancy for all villas (the revenue report, P7-2), for the
  // dashboard card: { occupancy (null when no night is for sale), channelComplete },
  // or null until it loads.
  const [thisMonth, setThisMonth] = useState(null);
  const isHostUser = ["host", "admin"].includes(currentUser?.role);
  useEffect(() => {
    if (!isHostUser || activeTab !== "dashboard") return undefined;
    let current = true;
    const today = todayInVillaTz();
    apiRequest(`/api/host/revenue-report?year=${today.slice(0, 4)}`).then((res) => {
      if (!current || !res.ok) return;
      setThisMonth(res.data.all.months.find((row) => row.month === today.slice(0, 7)) ?? null);
    });
    return () => {
      current = false;
    };
  }, [apiRequest, isHostUser, activeTab, attentionReload]);
  // The villa whose calendar is shown: the one picked, else the first.
  const [pickedVilla, setActiveVillaTab] = useState("");
  const activeVillaTab = villaIds.includes(pickedVilla) ? pickedVilla : villaIds[0] || "";

  // Date blocker state: the first day of the month on display (YYYY-MM-DD),
  // starting on this month at the villa.
  const [calendarMonth, setCalendarMonth] = useState(() => firstOfMonth(todayInVillaTz()));
  const { year, month: monthNumber } = monthParts(calendarMonth);

  if (!currentUser || !["host", "admin"].includes(currentUser.role)) {
    return (
      <div
        className="container"
        style={{ padding: "80px 0", textAlign: "center" }}
      >
        <h2>접근 권한 없음</h2>
        <p>호스트 또는 관리자 계정으로 로그인해 주세요.</p>
        <p
          style={{
            fontSize: "13px",
            color: "var(--gray-500)",
            marginTop: "12px",
          }}
        >
          데모: host@sentilow.com / hostpassword
        </p>
      </div>
    );
  }

  // Analytics
  const paidBookings = bookings.filter(
    (b) => b.status === "Confirmed" || b.status === "Completed",
  );
  const totalEarnings = paidBookings.reduce(
    (sum, b) => sum + b.totalPrice,
    0,
  );
  const totalBookingsCount = paidBookings.length;
  const pendingCount = bookings.filter((b) => b.status === "Pending").length;

  const statusStyles = {
    Confirmed: {
      backgroundColor: "rgba(19, 46, 39, 0.1)",
      color: "var(--primary)",
    },
    Pending: {
      backgroundColor: "rgba(37, 99, 235, 0.1)",
      color: "#2563EB",
    },
    Completed: {
      backgroundColor: "rgba(19, 46, 39, 0.1)",
      color: "var(--secondary)",
    },
    Cancelled: {
      backgroundColor: "rgba(231, 111, 81, 0.1)",
      color: "var(--accent)",
    },
  };

  // Custom calendar days generation
  const monthNames = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ];
  const weekdays = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

  // Calendar days are YYYY-MM-DD strings (lib/dates.js).
  const handleDateClick = (day) => {
    toggleDateBlock(activeVillaTab, day.date);
  };

  const isBlocked = (date) => {
    const villaBlocks = blockedDates[activeVillaTab] || [];
    return villaBlocks.includes(date);
  };

  // The channel names of a night imported from other channels' calendars
  // (PLAN P1-7), or undefined. Those are bookings there: not unblockable here.
  const importedFrom = (date) => (importedDates[activeVillaTab] || {})[date];

  const villaNames = Object.fromEntries(villaIds.map((id) => [id, villaConfigs[id]?.name || id]));

  // A stay occupies [checkIn, checkOut).
  const isBooked = (date) =>
    bookings.some(
      (b) =>
        b.villaId === activeVillaTab &&
        b.status === "Confirmed" &&
        date >= b.checkIn &&
        date < b.checkOut,
    );

  const days = monthGrid(calendarMonth);

  return (
    <div
      className="container animate-fade-in"
      style={{ padding: "40px 24px 100px" }}
    >
      {/* Title */}
      <div className="flex align-center gap-2" style={{ marginBottom: "12px" }}>
        <span
          style={{
            color: "var(--secondary)",
            fontWeight: "700",
            textTransform: "uppercase",
            letterSpacing: "2px",
            fontSize: "13px",
          }}
        >
          관리자 패널
        </span>
      </div>
      <h2 style={{ fontSize: "36px", marginBottom: "24px" }}>Sentilow 관리</h2>

      {/* Tab Navigation */}
      <div
        className="flex gap-2"
        style={{
          marginBottom: "32px",
          borderBottom: "1px solid var(--gray-200)",
          paddingBottom: "0",
        }}
      >
        <button
          onClick={() => setActiveTab("dashboard")}
          style={{
            display: "flex",
            alignItems: "center",
            gap: "8px",
            padding: "12px 24px",
            fontSize: "14px",
            fontWeight: "600",
            borderBottom:
              activeTab === "dashboard"
                ? "3px solid var(--secondary)"
                : "3px solid transparent",
            color:
              activeTab === "dashboard" ? "var(--primary)" : "var(--gray-500)",
            background: "none",
            cursor: "pointer",
            marginBottom: "-1px",
          }}
        >
          <LayoutDashboard size={16} /> 예약 & 대시보드
        </button>
        <button
          onClick={() => setActiveTab("content")}
          style={{
            display: "flex",
            alignItems: "center",
            gap: "8px",
            padding: "12px 24px",
            fontSize: "14px",
            fontWeight: "600",
            borderBottom:
              activeTab === "content"
                ? "3px solid var(--secondary)"
                : "3px solid transparent",
            color:
              activeTab === "content" ? "var(--primary)" : "var(--gray-500)",
            background: "none",
            cursor: "pointer",
            marginBottom: "-1px",
          }}
        >
          <Edit3 size={16} /> 숙소 콘텐츠 관리
        </button>
        <button
          onClick={() => setActiveTab("revenue")}
          style={{
            display: "flex",
            alignItems: "center",
            gap: "8px",
            padding: "12px 24px",
            fontSize: "14px",
            fontWeight: "600",
            borderBottom:
              activeTab === "revenue"
                ? "3px solid var(--secondary)"
                : "3px solid transparent",
            color:
              activeTab === "revenue" ? "var(--primary)" : "var(--gray-500)",
            background: "none",
            cursor: "pointer",
            marginBottom: "-1px",
          }}
        >
          <BarChart3 size={16} /> 매출 리포트
        </button>
      </div>

      {activeTab === "content" ? (
        <AdminContent />
      ) : activeTab === "revenue" ? (
        <RevenueReport />
      ) : (
        <>
          <ChannelConflictBanner villaNames={villaNames} />
          {cancelNotice && (
            <div
              role="status"
              style={{
                padding: "12px 14px",
                borderRadius: "12px",
                fontSize: "13px",
                marginBottom: "12px",
                ...(cancelNotice.kind === "ok"
                  ? { backgroundColor: "rgba(19, 46, 39, 0.08)", color: "var(--primary)", border: "1px solid rgba(19, 46, 39, 0.15)" }
                  : { backgroundColor: "rgba(231, 111, 81, 0.12)", color: "var(--accent)", border: "1px solid rgba(231, 111, 81, 0.25)" }),
              }}
            >
              {cancelNotice.text}
            </div>
          )}
          <PaymentAttention reloadKey={attentionReload} />
          <EmailAttention reloadKey={attentionReload} />
          <MessageInbox />
          <RefundHistory reloadKey={attentionReload} />
          <ProxyCheck />

          {/* Analytics Grid */}
          <div
            className="grid grid-cols-3 gap-3"
            style={{ marginBottom: "40px" }}
          >
            {/* Earnings Card */}
            <div
              className="card flex align-center justify-between"
              style={{ padding: "24px 30px" }}
            >
              <div>
                <span
                  style={{
                    display: "block",
                    fontSize: "13px",
                    textTransform: "uppercase",
                    color: "var(--gray-500)",
                  }}
                >
                  Gross Revenue
                </span>
                <strong style={{ fontSize: "32px", color: "var(--primary)" }}>
                  ${totalEarnings}
                </strong>
                <span
                  style={{
                    display: "block",
                    fontSize: "12px",
                    color: "var(--gray-500)",
                    marginTop: "4px",
                  }}
                >
                  Confirmed and completed stays
                </span>
              </div>
              <div
                style={{
                  color: "var(--primary)",
                  backgroundColor: "var(--gray-100)",
                  padding: "16px",
                  borderRadius: "50%",
                }}
              >
                <DollarSign size={28} />
              </div>
            </div>

            {/* Occupancy Card */}
            <div
              className="card flex align-center justify-between"
              style={{ padding: "24px 30px" }}
            >
              <div>
                <span
                  style={{
                    display: "block",
                    fontSize: "13px",
                    textTransform: "uppercase",
                    color: "var(--gray-500)",
                  }}
                >
                  Occupancy Rate
                </span>
                <strong style={{ fontSize: "32px", color: "var(--primary)" }}>
                  {thisMonth?.occupancy == null ? "—" : `${occupancyPercent(thisMonth.occupancy)}%`}
                </strong>
                {/* Visual Mini Progress Bar */}
                <div
                  style={{
                    width: "150px",
                    height: "6px",
                    backgroundColor: "var(--gray-200)",
                    borderRadius: "3px",
                    marginTop: "10px",
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      width: `${(thisMonth?.occupancy ?? 0) * 100}%`,
                      height: "100%",
                      backgroundColor: "var(--secondary)",
                    }}
                  ></div>
                </div>
                <span
                  style={{
                    display: "block",
                    fontSize: "12px",
                    color: "var(--gray-500)",
                    marginTop: "4px",
                  }}
                >
                  {thisMonth && !thisMonth.channelComplete ? "This month · some other-channel nights missing" : "This month, all villas"} ·{" "}
                  <Link to="/host/revenue" style={{ color: "var(--secondary)" }}>
                    매출 리포트
                  </Link>
                </span>
              </div>
              <div
                style={{
                  color: "var(--primary)",
                  backgroundColor: "var(--gray-100)",
                  padding: "16px",
                  borderRadius: "50%",
                }}
              >
                <TrendingUp size={28} />
              </div>
            </div>

            {/* Bookings Count Card */}
            <div
              className="card flex align-center justify-between"
              style={{ padding: "24px 30px" }}
            >
              <div>
                <span
                  style={{
                    display: "block",
                    fontSize: "13px",
                    textTransform: "uppercase",
                    color: "var(--gray-500)",
                  }}
                >
                  Paid Bookings
                </span>
                <strong style={{ fontSize: "32px", color: "var(--primary)" }}>
                  {totalBookingsCount}
                </strong>
                <span
                  style={{
                    display: "block",
                    fontSize: "12px",
                    color: "var(--gray-500)",
                    marginTop: "4px",
                  }}
                >
                  {pendingCount > 0
                    ? `${pendingCount} pending payment`
                    : "All bookings settled"}
                </span>
              </div>
              <div
                style={{
                  color: "var(--primary)",
                  backgroundColor: "var(--gray-100)",
                  padding: "16px",
                  borderRadius: "50%",
                }}
              >
                <Calendar size={28} />
              </div>
            </div>
          </div>

          {/* Main Grid: Date Blocker Tool & Reservations List */}
          <div
            className="grid grid-cols-3 gap-4"
            style={{ alignItems: "start" }}
          >
            {/* Date Blocker Tool */}
            <div className="card" style={{ gridColumn: "span 1" }}>
              <h3
                style={{
                  fontSize: "20px",
                  marginBottom: "20px",
                  borderBottom: "1px solid var(--gray-200)",
                  paddingBottom: "12px",
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                }}
              >
                <Sliders size={20} style={{ color: "var(--secondary)" }} />
                <span>Block Dates</span>
              </h3>

              <p
                style={{
                  fontSize: "13px",
                  color: "var(--gray-500)",
                  marginBottom: "20px",
                }}
              >
                Select a villa and click on any available dates to block them
                for maintenance or personal use.
              </p>

              {/* Villa Selector Tabs */}
              <div
                className="flex gap-1"
                style={{
                  marginBottom: "20px",
                  borderBottom: "1px solid var(--gray-200)",
                  paddingBottom: "8px",
                }}
              >
                {villaIds.map((villaId) => (
                  <button
                    key={villaId}
                    className="btn btn-secondary"
                    onClick={() => setActiveVillaTab(villaId)}
                    style={{
                      flex: 1,
                      fontSize: "13px",
                      padding: "8px 12px",
                      backgroundColor: activeVillaTab === villaId ? "var(--primary)" : "transparent",
                      color: activeVillaTab === villaId ? "#fff" : "var(--primary)",
                      borderColor: "var(--primary)",
                    }}
                  >
                    {villaNames[villaId]}
                  </button>
                ))}
              </div>

              {blockedDatesLoading && (
                <div
                  style={{
                    marginBottom: "16px",
                    padding: "12px 14px",
                    borderRadius: "12px",
                    backgroundColor: "rgba(15, 23, 42, 0.05)",
                    color: "var(--gray-700)",
                    fontSize: "13px",
                    textAlign: "center",
                  }}
                >
                  Loading blocked dates...
                </div>
              )}

              {blockedDatesError && (
                <div
                  style={{
                    marginBottom: "16px",
                    padding: "12px 14px",
                    borderRadius: "12px",
                    backgroundColor: "rgba(231, 111, 81, 0.12)",
                    color: "var(--accent)",
                    fontSize: "13px",
                    textAlign: "center",
                    border: "1px solid rgba(231, 111, 81, 0.2)",
                  }}
                >
                  {blockedDatesError}
                </div>
              )}

              {/* Calendar Display Month Nav */}
              <div
                className="flex align-center justify-between"
                style={{ marginBottom: "16px" }}
              >
                <button
                  onClick={() => setCalendarMonth(firstOfMonth(calendarMonth, -1))}
                  className="btn btn-secondary"
                  style={{ padding: "4px 8px", borderRadius: "6px" }}
                >
                  &larr;
                </button>
                <strong style={{ fontSize: "14.5px" }}>
                  {monthNames[monthNumber - 1]} {year}
                </strong>
                <button
                  onClick={() => setCalendarMonth(firstOfMonth(calendarMonth, 1))}
                  className="btn btn-secondary"
                  style={{ padding: "4px 8px", borderRadius: "6px" }}
                >
                  &rarr;
                </button>
              </div>

              {/* Weekday headers */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(7, 1fr)",
                  textAlign: "center",
                  fontWeight: "bold",
                  color: "var(--gray-500)",
                  fontSize: "11px",
                  textTransform: "uppercase",
                  marginBottom: "8px",
                }}
              >
                {weekdays.map((d) => (
                  <div key={d}>{d}</div>
                ))}
              </div>

              {/* Days Grid */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(7, 1fr)",
                  gap: "4px",
                  textAlign: "center",
                }}
              >
                {days.map((day) => {
                  const booked = isBooked(day.date);
                  const blocked = isBlocked(day.date);
                  const channel = importedFrom(day.date);
                  // A night only another channel holds cannot be changed here.
                  const locked = booked || (channel && !blocked);

                  let bg = "transparent";
                  let color = "var(--neutral-dark)";
                  let border = "1px solid transparent";

                  if (!day.isCurrentMonth) {
                    color = "var(--gray-300)";
                  }

                  if (booked) {
                    bg = "rgba(231, 111, 81, 0.15)";
                    color = "var(--accent)";
                    border = "1px solid var(--accent)";
                  } else if (channel) {
                    bg = "rgba(37, 99, 235, 0.12)";
                    color = "#1D4ED8";
                    border = "1px dashed #2563EB";
                  } else if (blocked) {
                    bg = "var(--primary)";
                    color = "var(--neutral-white)";
                  }

                  return (
                    <button
                      key={day.date}
                      onClick={() => !locked && handleDateClick(day)}
                      disabled={locked}
                      style={{
                        height: "36px",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: bg,
                        color: color,
                        border: border,
                        borderRadius: "var(--border-radius-sm)",
                        fontSize: "13px",
                        cursor: locked ? "not-allowed" : "pointer",
                        transition: "all 0.15s ease",
                      }}
                      className={`host-calendar-day ${booked ? "booked" : "avail"}`}
                      title={
                        booked
                          ? "Booked by Guest"
                          : channel
                            ? blocked
                              ? `Booked on ${channel}, also blocked by you (click to remove your block)`
                              : `Booked on ${channel} (imported; cancel it on that channel)`
                          : blocked
                            ? "Blocked for Maintenance (Click to Unblock)"
                            : "Click to Block Date"
                      }
                    >
                      {dayOfMonth(day.date)}
                    </button>
                  );
                })}
              </div>

              {/* Legend */}
              <div
                style={{
                  display: "flex",
                  gap: "12px",
                  marginTop: "20px",
                  fontSize: "11px",
                  color: "var(--gray-800)",
                  justifyContent: "center",
                  borderTop: "1px solid var(--gray-200)",
                  paddingTop: "12px",
                }}
              >
                <span className="flex align-center gap-1">
                  <span
                    style={{
                      width: "10px",
                      height: "10px",
                      backgroundColor: "var(--primary)",
                      borderRadius: "2px",
                    }}
                  />{" "}
                  Blocked
                </span>
                <span className="flex align-center gap-1">
                  <span
                    style={{
                      width: "10px",
                      height: "10px",
                      backgroundColor: "rgba(231, 111, 81, 0.15)",
                      border: "1px solid var(--accent)",
                      borderRadius: "2px",
                    }}
                  />{" "}
                  Guest Booked
                </span>
                <span className="flex align-center gap-1">
                  <span
                    style={{
                      width: "10px",
                      height: "10px",
                      backgroundColor: "rgba(37, 99, 235, 0.12)",
                      border: "1px dashed #2563EB",
                      borderRadius: "2px",
                    }}
                  />{" "}
                  Other Channel
                </span>
                <span className="flex align-center gap-1">
                  <span
                    style={{
                      width: "10px",
                      height: "10px",
                      backgroundColor: "var(--neutral-white)",
                      border: "1px solid var(--gray-300)",
                      borderRadius: "2px",
                    }}
                  />{" "}
                  Open
                </span>
              </div>
            </div>

            {/* Guest Reservations List */}
            <div className="card" style={{ gridColumn: "span 2" }}>
              <h3
                style={{
                  fontSize: "20px",
                  marginBottom: "24px",
                  borderBottom: "1px solid var(--gray-200)",
                  paddingBottom: "12px",
                }}
              >
                All Platform Bookings
              </h3>

              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "16px",
                }}
              >
                {bookings.length === 0 ? (
                  <p
                    style={{
                      color: "var(--gray-500)",
                      textAlign: "center",
                      padding: "20px",
                    }}
                  >
                    {bookingsStatus === "error"
                      ? "Could not load bookings. Please refresh the page."
                      : bookingsStatus === "ready"
                        ? "No bookings on the platform."
                        : "Loading bookings..."}
                  </p>
                ) : (
                  bookings.map((booking) => {
                    const isConfirmed = booking.status === "Confirmed";
                    const badgeStyle =
                      statusStyles[booking.status] || statusStyles.Cancelled;

                    return (
                      <div
                        key={booking.id}
                        style={{
                          padding: "16px 20px",
                          border: "1px solid var(--gray-200)",
                          borderRadius: "var(--border-radius-md)",
                          backgroundColor: "var(--neutral-white)",
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                        }}
                      >
                        <div>
                          <div
                            className="flex align-center gap-2"
                            style={{ marginBottom: "6px" }}
                          >
                            <span
                              style={{
                                padding: "2px 8px",
                                borderRadius: "10px",
                                fontSize: "10.5px",
                                fontWeight: "bold",
                                ...badgeStyle,
                              }}
                            >
                              {booking.status}
                            </span>
                            <Link
                              to={bookingPath(booking.bookingNumber)}
                              style={{
                                fontSize: "12px",
                                color: "var(--gray-500)",
                              }}
                            >
                              {booking.bookingNumber}
                            </Link>
                          </div>

                          <strong
                            style={{
                              fontSize: "16px",
                              color: "var(--primary)",
                              display: "block",
                            }}
                          >
                            {booking.villaName}
                          </strong>

                          <div
                            style={{
                              fontSize: "13px",
                              color: "var(--gray-800)",
                              marginTop: "4px",
                            }}
                          >
                            Guest Email: <strong>{booking.userEmail}</strong>
                          </div>

                          {/* Who is coming (PLAN P4-5), as the guest gave it. */}
                          {booking.guestDetails ? (
                            <div style={{ fontSize: "13px", color: "var(--gray-800)", marginTop: "4px", lineHeight: 1.6 }}>
                              Lead guest: <strong>{booking.guestDetails.leadGuestName}</strong> ·{" "}
                              {countryName(booking.guestDetails.nationality)}
                              <br />
                              Phone:{" "}
                              <a href={`tel:${booking.guestDetails.phone.replace(/[^+\d]/g, "")}`}>{booking.guestDetails.phone}</a> ·{" "}
                              <a href={whatsappLink(booking.guestDetails.phone)} target="_blank" rel="noopener noreferrer">
                                WhatsApp
                              </a>
                              {" · "}Arrival: {booking.guestDetails.arrivalTime ? `${booking.guestDetails.arrivalTime} (Bali time)` : "not given"}
                              {booking.guestDetails.specialRequests && (
                                <div style={{ color: "var(--gray-600)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                                  Requests: {previewOf(booking.guestDetails.specialRequests)}
                                </div>
                              )}
                            </div>
                          ) : (
                            <div style={{ fontSize: "12.5px", color: "var(--gray-500)", marginTop: "2px" }}>
                              {booking.status === "Cancelled" ? "No guest details" : "No guest details yet"}
                            </div>
                          )}

                          <div
                            style={{
                              fontSize: "12.5px",
                              color: "var(--gray-500)",
                              marginTop: "2px",
                            }}
                          >
                            Dates: {booking.checkIn} to {booking.checkOut}
                          </div>
                        </div>

                        <div
                          style={{
                            textAlign: "right",
                            display: "flex",
                            flexDirection: "column",
                            gap: "10px",
                            alignItems: "flex-end",
                          }}
                        >
                          <div>
                            <span
                              style={{
                                fontSize: "11px",
                                color: "var(--gray-500)",
                                display: "block",
                              }}
                            >
                              REVENUE
                            </span>
                            <strong
                              style={{
                                fontSize: "18px",
                                color: "var(--primary)",
                              }}
                            >
                              ${booking.totalPrice}
                            </strong>
                          </div>

                          {isConfirmed && (
                            <button
                              className="btn btn-danger"
                              onClick={() => confirmHostCancel(booking)}
                              style={{
                                padding: "6px 12px",
                                fontSize: "11px",
                                display: "flex",
                                alignItems: "center",
                                gap: "4px",
                                borderRadius: "6px",
                              }}
                            >
                              <Ban size={12} /> Cancel Booking
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>

          <ChannelCalendars villaId={activeVillaTab} villaName={villaNames[activeVillaTab] || activeVillaTab} />
        </>
      )}

      {/* The host's cancel. On document.body: the page's fade-in animation
          would otherwise hold position: fixed inside the page. */}
      {hostCancel && createPortal(
        <div
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            width: "100%",
            height: "100%",
            backgroundColor: "rgba(19, 46, 39, 0.4)",
            backdropFilter: "blur(4px)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 1100,
            padding: "20px",
          }}
        >
          <div className="card" role="dialog" aria-modal="true" style={{ width: "100%", maxWidth: "460px", padding: "28px" }}>
            <h4 style={{ fontSize: "19px", color: "var(--primary)", marginBottom: "12px" }}>
              예약 {hostCancel.booking.bookingNumber} 취소
            </h4>
            <div style={{ color: "var(--gray-700)", fontSize: "14px", lineHeight: 1.6, marginBottom: "20px" }}>
              {hostCancel.changed && (
                <p style={{ marginBottom: "8px", color: "var(--accent)", fontWeight: 600 }}>
                  그사이 환불액이 바뀌었습니다. 다시 확인해 주세요.
                </p>
              )}
              {hostCancel.preview.alreadyRefunded > 0 && (
                <p style={{ marginBottom: "8px" }}>
                  이 결제에서 이미 {formatUsd(hostCancel.preview.alreadyRefunded)}이(가) 따로 환불되어, 아래 금액은 그만큼 뺀 것입니다.
                </p>
              )}
              {hostCancel.preview.policyRefund ? (
                <>
                  <p>
                    돌려줄 금액을 골라 주세요. PayPal로 결제된 예약은 고른 금액을 바로 PayPal로 환불합니다. 결제 기록이 없거나 다른
                    결제사로 결제된 예약은 보내지 않으니 직접 환불해 주세요(취소 뒤 안내).
                  </p>
                  <ul style={{ margin: "8px 0 0", paddingLeft: "20px" }}>
                    <li>
                      게스트가 취소를 요청했다면: 예약 당시 취소 정책대로{" "}
                      {hostCancel.preview.policyRefund.refundAmount > 0 ? (
                        <strong>
                          {formatUsd(hostCancel.preview.policyRefund.refundAmount)}({policyBasis(hostCancel.preview.policyRefund)})
                        </strong>
                      ) : (
                        <strong>환불 없음</strong>
                      )}
                    </li>
                    <li>
                      호스트 사정으로 취소한다면: 전액 <strong>{formatUsd(hostCancel.preview.refundAmount)}</strong>
                    </li>
                  </ul>
                </>
              ) : (
                <p>결제된 금액이 없어 환불할 것이 없습니다.</p>
              )}
              <p style={{ marginTop: "8px", color: "var(--gray-500)" }}>취소하면 되돌릴 수 없습니다.</p>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              {hostCancel.preview.policyRefund ? (
                <>
                  {hostCancel.preview.policyRefund.refundAmount !== hostCancel.preview.refundAmount && (
                    <button className="btn btn-danger" onClick={() => doHostCancel("policy")}>
                      {hostCancel.preview.policyRefund.refundAmount > 0
                        ? `정책대로 ${formatUsd(hostCancel.preview.policyRefund.refundAmount)} 환불하고 취소`
                        : "정책대로 환불 없이 취소"}
                    </button>
                  )}
                  <button className="btn btn-danger" onClick={() => doHostCancel("full")}>
                    전액 {formatUsd(hostCancel.preview.refundAmount)} 환불하고 취소
                  </button>
                </>
              ) : (
                <button className="btn btn-danger" onClick={() => doHostCancel("full")}>
                  예약 취소
                </button>
              )}
              <button className="btn btn-secondary" onClick={() => setHostCancel(null)}>
                닫기
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
