import React, { useContext, useState } from "react";
import { AppContext } from "../context/AppContextStore";
import AdminContent from "./AdminContent";
import ChannelCalendars, { ChannelConflictBanner } from "../components/ChannelCalendars";
import {
  TrendingUp,
  DollarSign,
  Calendar,
  Sliders,
  Ban,
  LayoutDashboard,
  Edit3,
} from "lucide-react";
import { dayOfMonth, firstOfMonth, monthGrid, monthParts, todayInVillaTz } from "../../lib/dates.js";

export default function HostDashboard() {
  const {
    currentUser,
    bookings,
    bookingsStatus,
    blockedDates,
    importedDates,
    blockedDatesLoading,
    blockedDatesError,
    toggleDateBlock,
    cancelBooking,
  } = useContext(AppContext);

  const [activeTab, setActiveTab] = useState("dashboard");
  const [activeVillaTab, setActiveVillaTab] = useState("sunrise");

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

  const villaNames = { sunrise: "Sunrise Villa", sunset: "Sunset Villa" };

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
      </div>

      {activeTab === "content" ? (
        <AdminContent />
      ) : (
        <>
          <ChannelConflictBanner villaNames={villaNames} />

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
                  58%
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
                      width: "58%",
                      height: "100%",
                      backgroundColor: "var(--secondary)",
                    }}
                  ></div>
                </div>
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
                <button
                  className="btn btn-secondary"
                  onClick={() => setActiveVillaTab("sunrise")}
                  style={{
                    flex: 1,
                    fontSize: "13px",
                    padding: "8px 12px",
                    backgroundColor:
                      activeVillaTab === "sunrise"
                        ? "var(--primary)"
                        : "transparent",
                    color:
                      activeVillaTab === "sunrise" ? "#fff" : "var(--primary)",
                    borderColor: "var(--primary)",
                  }}
                >
                  Sunrise Villa
                </button>
                <button
                  className="btn btn-secondary"
                  onClick={() => setActiveVillaTab("sunset")}
                  style={{
                    flex: 1,
                    fontSize: "13px",
                    padding: "8px 12px",
                    backgroundColor:
                      activeVillaTab === "sunset"
                        ? "var(--primary)"
                        : "transparent",
                    color:
                      activeVillaTab === "sunset" ? "#fff" : "var(--primary)",
                    borderColor: "var(--primary)",
                  }}
                >
                  Sunset Villa
                </button>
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
                            <span
                              style={{
                                fontSize: "12px",
                                color: "var(--gray-500)",
                              }}
                            >
                              Ref: {booking.id}
                            </span>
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
                              onClick={() => cancelBooking(booking.id)}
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
    </div>
  );
}
