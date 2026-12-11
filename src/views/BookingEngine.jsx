import React, { useContext, useState, useEffect } from "react";
import { AppContext } from "../context/AppContextStore";
import {
  Calendar as CalendarIcon,
  Users,
  ChevronLeft,
  ChevronRight,
  Info,
  Star,
} from "lucide-react";
import {
  dayOfMonth,
  eachNight,
  firstOfMonth,
  isDateString,
  monthGrid,
  monthParts,
  todayInVillaTz,
} from "../../lib/dates.js";

export default function BookingEngine({ onOpenAuth }) {
  const {
    selectedVillaId,
    setCurrentView,
    bookings,
    blockedDates,
    isDateRangeAvailable,
    setCurrentReservation,
    currentUser,
    villaConfigs,
    datePricing,
    fetchDatePricing,
    searchDates,
    setSearchDates,
  } = useContext(AppContext);

  const config = villaConfigs[selectedVillaId] || villaConfigs.sunrise;
  if (!config) {
    return (
      <div className="container" style={{ padding: "80px 0", textAlign: "center" }}>
        <p>Loading booking details...</p>
      </div>
    );
  }
  const villaName = config.name;
  const basePrice = config.price;

  // Dates are YYYY-MM-DD strings (lib/dates.js); "" means not chosen yet.
  const initialCheckIn = isDateString(searchDates.checkIn) ? searchDates.checkIn : "";
  const initialCheckOut =
    initialCheckIn && isDateString(searchDates.checkOut) && searchDates.checkOut > initialCheckIn
      ? searchDates.checkOut
      : "";
  const initialGuests = searchDates.guests || 2;
  // Opens on the chosen check-in's month, otherwise this month at the villa.
  const initialCalendarMonth = firstOfMonth(initialCheckIn || todayInVillaTz());

  // Booking Parameters
  const [checkIn, setCheckIn] = useState(initialCheckIn);
  const [checkOut, setCheckOut] = useState(initialCheckOut);
  const [guests, setGuests] = useState(initialGuests);
  const [error, setError] = useState("");

  // Calendar UI state: the first day of the month on display.
  const [calendarMonth, setCalendarMonth] = useState(initialCalendarMonth);
  const { year: currentYear, month: currentMonthNumber } = monthParts(calendarMonth);
  const today = todayInVillaTz();

  // Month names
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

  // Keep the shared search in step with the selected dates
  useEffect(() => {
    setSearchDates({ checkIn, checkOut, guests });
  }, [checkIn, checkOut, guests, setSearchDates]);

  useEffect(() => {
    void fetchDatePricing(selectedVillaId);
  }, [selectedVillaId, fetchDatePricing]);

  // Price calculations
  const villaPricing = datePricing[selectedVillaId] || [];
  const getNightlyRate = (night) => {
    const rule = villaPricing.find(
      (p) => night >= p.start_date && night <= p.end_date,
    );
    return rule ? Number(rule.price_per_night) : basePrice;
  };

  const stayNights = checkIn && checkOut ? eachNight(checkIn, checkOut) : [];
  const nights = stayNights.length;
  const accommodationTotal = stayNights.reduce(
    (total, night) => total + getNightlyRate(night),
    0,
  );
  const cleaningFee = nights > 0 ? 50 : 0;
  const serviceTax = Math.round(accommodationTotal * 0.12);
  const grandTotal = accommodationTotal + cleaningFee + serviceTax;
  const usesSpecialPricing = nights > 0 && villaPricing.some(
    (p) => checkIn <= p.end_date && checkOut >= p.start_date,
  );

  // Navigation Months
  const handlePrevMonth = () => {
    setCalendarMonth(firstOfMonth(calendarMonth, -1));
  };

  const handleNextMonth = () => {
    setCalendarMonth(firstOfMonth(calendarMonth, 1));
  };

  // Helper: Check if date is booked or manually blocked
  const isDateBlocked = (date) => {
    // Check manual host blocks
    const villaBlocks = blockedDates[selectedVillaId] || [];
    if (villaBlocks.includes(date)) return true;

    // Confirmed bookings cover [checkIn, checkOut): the check-out day is free
    // for the next check-in.
    const isBooked = bookings.some(
      (b) =>
        b.villaId === selectedVillaId &&
        b.status === "Confirmed" &&
        date >= b.checkIn &&
        date < b.checkOut,
    );
    if (isBooked) return true;

    // Prevent past dates
    return date < today;
  };

  const handleDateClick = (day) => {
    const clickedDate = day.date;

    // If date is blocked, do nothing
    if (isDateBlocked(clickedDate)) return;

    if (!checkIn || checkOut) {
      // Step 1: Set check-in date
      setCheckIn(clickedDate);
      setCheckOut("");
      setError("");
    } else if (clickedDate <= checkIn) {
      // Step 2: before or on check-in, so restart from this date
      setCheckIn(clickedDate);
    } else if (isDateRangeAvailable(selectedVillaId, checkIn, clickedDate)) {
      // Step 2: Set check-out date
      setCheckOut(clickedDate);
      setError("");
    } else {
      setError("Selected range contains dates that are blocked or booked.");
      setCheckIn(clickedDate);
    }
  };

  // Helpers for calendar styling
  const isDateSelectedIn = (date) => date === checkIn;
  const isDateSelectedOut = (date) => date === checkOut;
  const isDateInRange = (date) =>
    Boolean(checkIn && checkOut) && date > checkIn && date < checkOut;

  const handleProceedToPayment = () => {
    if (!checkIn || !checkOut) {
      setError("Please select check-in and check-out dates on the calendar.");
      return;
    }

    if (!currentUser) {
      setError("Please sign in or create an account to proceed.");
      onOpenAuth();
      return;
    }

    // Save reservation summary in context
    const reservation = {
      villaId: selectedVillaId,
      villaName,
      checkIn,
      checkOut,
      guests,
      nights,
      accommodationTotal,
      cleaningFee,
      serviceTax,
      grandTotal,
      userEmail: currentUser.email,
    };

    setCurrentReservation(reservation);
    setCurrentView(`checkout-${selectedVillaId}`);
  };

  const days = monthGrid(calendarMonth);
  const weekdays = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

  return (
    <div
      className="container animate-fade-in"
      style={{ padding: "40px 24px 100px" }}
    >
      {/* Back Nav */}
      <button
        onClick={() => setCurrentView(`details-${selectedVillaId}`)}
        style={{
          display: "flex",
          alignItems: "center",
          gap: "8px",
          color: "var(--primary)",
          fontWeight: "600",
          marginBottom: "30px",
          fontSize: "15px",
        }}
      >
        <ChevronLeft size={20} /> Back to Villa Details
      </button>

      <h2 style={{ fontSize: "36px", marginBottom: "8px" }}>
        Book {villaName}
      </h2>
      <p
        style={{
          color: "var(--gray-500)",
          fontSize: "15px",
          marginBottom: "40px",
        }}
      >
        Select your travel dates on the calendar and complete your details to
        secure your luxurious Bali escape.
      </p>

      {error && (
        <div
          style={{
            backgroundColor: "rgba(231, 111, 81, 0.1)",
            borderLeft: "4px solid var(--accent)",
            color: "var(--accent)",
            padding: "16px",
            borderRadius: "var(--border-radius-sm)",
            fontSize: "15px",
            marginBottom: "24px",
            display: "flex",
            alignItems: "center",
            gap: "8px",
            fontWeight: "600",
          }}
        >
          <Info size={18} /> {error}
        </div>
      )}

      <div className="grid grid-cols-3 gap-4" style={{ alignItems: "start" }}>
        {/* Left Side: Calendar & Guests Selection */}
        <div
          style={{
            gridColumn: "span 2",
            display: "flex",
            flexDirection: "column",
            gap: "30px",
          }}
        >
          {/* Custom Calendar Card */}
          <div className="card" style={{ padding: "32px" }}>
            <div
              className="flex align-center justify-between"
              style={{ marginBottom: "24px" }}
            >
              <h3
                style={{
                  fontSize: "20px",
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                }}
              >
                <CalendarIcon size={20} style={{ color: "var(--secondary)" }} />
                <span>Select Dates</span>
              </h3>

              <div className="flex align-center gap-2">
                <button
                  onClick={handlePrevMonth}
                  className="btn btn-secondary"
                  style={{ padding: "6px 10px", borderRadius: "8px" }}
                >
                  <ChevronLeft size={16} />
                </button>
                <strong
                  style={{
                    minWidth: "130px",
                    textAlign: "center",
                    fontSize: "16px",
                  }}
                >
                  {monthNames[currentMonthNumber - 1]} {currentYear}
                </strong>
                <button
                  onClick={handleNextMonth}
                  className="btn btn-secondary"
                  style={{ padding: "6px 10px", borderRadius: "8px" }}
                >
                  <ChevronRight size={16} />
                </button>
              </div>
            </div>

            {/* Weekdays header */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(7, 1fr)",
                textAlign: "center",
                fontWeight: "bold",
                color: "var(--gray-500)",
                fontSize: "13px",
                textTransform: "uppercase",
                marginBottom: "12px",
              }}
            >
              {weekdays.map((day) => (
                <div key={day}>{day}</div>
              ))}
            </div>

            {/* Days grid */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(7, 1fr)",
                gap: "6px",
                textAlign: "center",
              }}
            >
              {days.map((day) => {
                const isBlocked = isDateBlocked(day.date);
                const isSelectedIn = isDateSelectedIn(day.date);
                const isSelectedOut = isDateSelectedOut(day.date);
                const isInRange = isDateInRange(day.date);

                let bg = "transparent";
                let color = "var(--neutral-dark)";
                let border = "1px solid transparent";
                let borderRadius = "var(--border-radius-sm)";

                if (!day.isCurrentMonth) {
                  color = "var(--gray-300)";
                }

                if (isBlocked) {
                  bg = "rgba(233, 230, 223, 0.4)";
                  color = "var(--gray-300)";
                  border = "1px dashed var(--gray-200)";
                  borderRadius = "var(--border-radius-sm)";
                }

                if (isSelectedIn) {
                  bg = "var(--primary)";
                  color = "var(--neutral-white)";
                  borderRadius =
                    "var(--border-radius-sm) 0 0 var(--border-radius-sm)";
                } else if (isSelectedOut) {
                  bg = "var(--primary)";
                  color = "var(--neutral-white)";
                  borderRadius =
                    "0 var(--border-radius-sm) var(--border-radius-sm) 0";
                } else if (isInRange) {
                  bg = "rgba(212, 163, 115, 0.15)";
                  color = "var(--primary)";
                  borderRadius = "0";
                }

                return (
                  <button
                    key={day.date}
                    disabled={isBlocked && !isSelectedIn && !isSelectedOut}
                    onClick={() => handleDateClick(day)}
                    style={{
                      height: "48px",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: bg,
                      color: color,
                      border: border,
                      borderRadius: borderRadius,
                      fontWeight:
                        isSelectedIn || isSelectedOut || isInRange
                          ? "bold"
                          : "normal",
                      fontSize: "14.5px",
                      cursor: isBlocked ? "not-allowed" : "pointer",
                      transition: "all 0.15s ease",
                    }}
                    className={`calendar-day-btn ${isBlocked ? "" : "avail"}`}
                  >
                    {dayOfMonth(day.date)}
                  </button>
                );
              })}
            </div>

            {/* Calendar Legend */}
            <div
              style={{
                display: "flex",
                gap: "20px",
                marginTop: "24px",
                fontSize: "12px",
                color: "var(--gray-800)",
                justifyContent: "center",
                borderTop: "1px solid var(--gray-200)",
                paddingTop: "16px",
              }}
            >
              <span className="flex align-center gap-1">
                <span
                  style={{
                    width: "12px",
                    height: "12px",
                    backgroundColor: "var(--neutral-white)",
                    border: "1px solid var(--gray-300)",
                    borderRadius: "3px",
                  }}
                />{" "}
                Available
              </span>
              <span className="flex align-center gap-1">
                <span
                  style={{
                    width: "12px",
                    height: "12px",
                    backgroundColor: "rgba(233, 230, 223, 0.5)",
                    border: "1px dashed var(--gray-200)",
                    borderRadius: "3px",
                  }}
                />{" "}
                Unavailable/Booked
              </span>
              <span className="flex align-center gap-1">
                <span
                  style={{
                    width: "12px",
                    height: "12px",
                    backgroundColor: "var(--primary)",
                    borderRadius: "3px",
                  }}
                />{" "}
                Selected
              </span>
            </div>
          </div>

          {/* Guest Count Card */}
          <div className="card" style={{ padding: "32px" }}>
            <h3
              style={{
                fontSize: "20px",
                display: "flex",
                alignItems: "center",
                gap: "8px",
                marginBottom: "20px",
              }}
            >
              <Users size={20} style={{ color: "var(--secondary)" }} />
              <span>Number of Guests</span>
            </h3>

            <div className="flex align-center justify-between">
              <div>
                <strong style={{ display: "block", fontSize: "15px" }}>
                  Guests
                </strong>
                <span style={{ fontSize: "12.5px", color: "var(--gray-500)" }}>
                  Maximum 4 guests capacity for twin villas.
                </span>
              </div>

              <div className="flex align-center gap-2">
                <button
                  onClick={() => setGuests(Math.max(1, guests - 1))}
                  className="btn btn-secondary"
                  style={{
                    width: "38px",
                    height: "38px",
                    padding: 0,
                    borderRadius: "50%",
                    fontSize: "18px",
                  }}
                >
                  -
                </button>
                <strong
                  style={{
                    fontSize: "18px",
                    width: "30px",
                    textAlign: "center",
                  }}
                >
                  {guests}
                </strong>
                <button
                  onClick={() => setGuests(Math.min(4, guests + 1))}
                  className="btn btn-secondary"
                  style={{
                    width: "38px",
                    height: "38px",
                    padding: 0,
                    borderRadius: "50%",
                    fontSize: "18px",
                  }}
                >
                  +
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* Right Side: Reservation Price Breakdown Card */}
        <div className="card" style={{ position: "sticky", top: "100px" }}>
          <h3
            style={{
              fontSize: "20px",
              marginBottom: "20px",
              borderBottom: "1px solid var(--gray-200)",
              paddingBottom: "12px",
            }}
          >
            Reservation Summary
          </h3>

          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "16px",
              fontSize: "14.5px",
              color: "var(--gray-800)",
            }}
          >
            <div className="flex justify-between">
              <span>Villa</span>
              <strong style={{ color: "var(--primary)" }}>{villaName}</strong>
            </div>

            <div className="flex justify-between">
              <span>Check-In</span>
              <strong style={{ color: "var(--primary)" }}>
                {checkIn || "--"}
              </strong>
            </div>

            <div className="flex justify-between">
              <span>Check-Out</span>
              <strong style={{ color: "var(--primary)" }}>
                {checkOut || "--"}
              </strong>
            </div>

            <div className="flex justify-between">
              <span>Guests</span>
              <strong style={{ color: "var(--primary)" }}>
                {guests} Guests
              </strong>
            </div>

            {nights > 0 && (
              <>
                <div
                  style={{
                    borderTop: "1px solid var(--gray-200)",
                    margin: "10px 0",
                  }}
                />

                <div className="flex justify-between">
                  <span>
                    {usesSpecialPricing
                      ? "Stay total (seasonal rates)"
                      : `$${basePrice} x ${nights} nights`}
                  </span>
                  <span>${accommodationTotal}</span>
                </div>

                {usesSpecialPricing && (
                  <div
                    style={{
                      fontSize: "12px",
                      color: "var(--gray-500)",
                      fontStyle: "italic",
                    }}
                  >
                    Special seasonal pricing applies to some nights of your
                    stay.
                  </div>
                )}

                <div className="flex justify-between">
                  <span>Cleaning fee</span>
                  <span>${cleaningFee}</span>
                </div>

                <div className="flex justify-between">
                  <span>Taxes & service fee (12%)</span>
                  <span>${serviceTax}</span>
                </div>

                <div
                  style={{
                    borderTop: "1px solid var(--gray-200)",
                    margin: "10px 0",
                  }}
                />

                <div
                  className="flex justify-between"
                  style={{
                    fontSize: "18px",
                    fontWeight: "800",
                    color: "var(--primary)",
                  }}
                >
                  <span>Total (USD)</span>
                  <span>${grandTotal}</span>
                </div>
              </>
            )}
          </div>

          <button
            onClick={handleProceedToPayment}
            className="btn btn-primary"
            style={{ width: "100%", marginTop: "24px", padding: "14px 0" }}
          >
            {currentUser ? "Proceed to Payment" : "Sign In to Book"}
          </button>
        </div>
      </div>

      <style>{`
        .calendar-day-btn.avail:hover {
          background-color: var(--secondary-light) !important;
          color: var(--primary) !important;
        }
      `}</style>
    </div>
  );
}
