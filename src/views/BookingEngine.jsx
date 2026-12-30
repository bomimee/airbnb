import { useState, useEffect, useRef } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { useAuth, useBookings, useVillas } from "../context/contexts";
import { errorOf } from "../api/client";
import { calendarDayName, MONTH_NAMES } from "../utils/calendarDay";
import { checkoutPath, stayQuery, villaPath } from "../utils/paths";
import {
  Calendar as CalendarIcon,
  Users,
  ChevronLeft,
  ChevronRight,
  Info,
} from "lucide-react";
import {
  dayOfMonth,
  firstOfMonth,
  isDateString,
  monthGrid,
  monthParts,
  todayInVillaTz,
} from "../../lib/dates.js";
import {
  calendarFetchRange,
  canCheckIn,
  canCheckOut,
  checkOutProblem,
  lostSelectionNotice,
  minNightsFor,
  selectionProblem,
} from "../../lib/stayPicker.js";
import { cancellationPolicyLines, discountLabel, formatUsd, rateGroupsOf, taxPercent } from "../utils/villaHelpers";
import { ApproxTotal } from "../components/ApproxPrice";

// The stay in the address (?checkIn=&checkOut=&guests=, PLAN P4-1), so a
// reload or a shared link opens on it; otherwise the one searched for on the
// home page. Dates are YYYY-MM-DD strings (lib/dates.js); "" is not chosen.
const startingStay = (searchParams, searchDates) => {
  const fromAddress = searchParams.has("checkIn") || searchParams.has("guests");
  const wanted = fromAddress
    ? { checkIn: searchParams.get("checkIn"), checkOut: searchParams.get("checkOut"), guests: Number(searchParams.get("guests")) }
    : searchDates;
  const checkIn = isDateString(wanted.checkIn) ? wanted.checkIn : "";
  const checkOut = checkIn && isDateString(wanted.checkOut) && wanted.checkOut > checkIn ? wanted.checkOut : "";
  const guests = Number.isInteger(wanted.guests) && wanted.guests > 0 ? wanted.guests : 2;
  return { checkIn, checkOut, guests };
};

// The guest booking calendar (/villas/:villaId/book). Which nights can be
// booked comes from the server's public calendar (PLAN P1-6), so every guest
// sees the same nights taken, whoever booked them. Going on to payment holds
// the dates (POST /api/bookings), which has the last word: when it is refused
// (409), the calendar loads again and says the dates were taken.
export default function BookingEngine({ onOpenAuth }) {
  const { villaId: selectedVillaId } = useParams();
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { currentUser, apiRequest } = useAuth();
  const { villaConfigs } = useVillas();
  const { fetchVillaCalendar, fetchStayQuote, searchDates, setSearchDates, reloadBookings } = useBookings();

  const config = villaConfigs[selectedVillaId];

  // Booking Parameters
  const [start] = useState(() => startingStay(searchParams, searchDates));
  const [checkIn, setCheckIn] = useState(start.checkIn);
  const [checkOut, setCheckOut] = useState(start.checkOut);
  const [guests, setGuests] = useState(start.guests);
  const [error, setError] = useState("");
  const [lostNotice, setLostNotice] = useState("");
  const [holding, setHolding] = useState(false);
  // Whether the guest is still on this page when the hold comes back.
  const onPage = useRef(true);
  useEffect(() => {
    onPage.current = true;
    return () => {
      onPage.current = false;
    };
  }, []);

  // Calendar UI state: the first day of the month on display. Opens on the
  // chosen check-in's month, otherwise this month at the villa.
  const [calendarMonth, setCalendarMonth] = useState(() => firstOfMonth(start.checkIn || todayInVillaTz()));
  const { year: currentYear, month: currentMonthNumber } = monthParts(calendarMonth);

  // What the server said: { villaId, key, nights, minNightsOn,
  // yourPaymentNights, rules, error }. `nights`, `minNightsOn` (each night's
  // minimum stay, P2-5) and `yourPaymentNights` (#163) gather every range
  // loaded for this villa; `key` names the last range asked for that has
  // answered.
  const [calendar, setCalendar] = useState({
    villaId: null,
    key: "",
    nights: {},
    minNightsOn: {},
    yourPaymentNights: {},
    rules: null,
    error: "",
  });
  const [reloads, setReloads] = useState(0);
  const sameVilla = calendar.villaId === selectedVillaId;
  const nights = sameVilla ? calendar.nights : {};
  const yourPaymentNights = sameVilla ? calendar.yourPaymentNights : {};
  const rules = sameVilla && calendar.rules ? { ...calendar.rules, minNightsOn: calendar.minNightsOn } : null;

  const days = monthGrid(calendarMonth);
  const { from, to } = calendarFetchRange({
    gridFirst: days[0].date,
    gridLast: days[days.length - 1].date,
    checkIn,
    checkOut,
    // Enough look-ahead for the longest minimum stay of a day on screen.
    minNights: rules ? Math.max(...days.map((day) => minNightsFor(rules, day.date))) : 1,
  });
  const rangeKey = `${selectedVillaId}|${from}|${to}|${reloads}`;
  const loading = !(sameVilla && calendar.key === rangeKey);

  useEffect(() => {
    if (!selectedVillaId) return undefined;
    let stale = false;
    (async () => {
      const result = await fetchVillaCalendar(selectedVillaId, from, to);
      if (stale) return;
      setCalendar((prev) => {
        const keep = prev.villaId === selectedVillaId;
        if (!result.ok) {
          return {
            ...(keep ? prev : { nights: {}, minNightsOn: {}, yourPaymentNights: {}, rules: null }),
            villaId: selectedVillaId,
            key: rangeKey,
            error: result.error,
          };
        }
        return {
          villaId: selectedVillaId,
          key: rangeKey,
          nights: { ...(keep ? prev.nights : {}), ...result.nights },
          minNightsOn: { ...(keep ? prev.minNightsOn : {}), ...result.minNightsOn },
          yourPaymentNights: { ...(keep ? prev.yourPaymentNights : {}), ...result.yourPaymentNights },
          rules: result.rules,
          error: "",
        };
      });
    })();
    return () => {
      stale = true;
    };
  }, [selectedVillaId, from, to, rangeKey, fetchVillaCalendar]);

  // Dates picked earlier (here, on the home search, or before a refused
  // booking) that the calendar now says cannot be booked are let go for good,
  // with the reason. This adjusts state while rendering (React re-renders at
  // once); the condition is false as soon as the dates are cleared.
  const lostProblem = selectionProblem({ nights, rules, checkIn, checkOut });
  if (lostProblem) {
    setCheckIn("");
    setCheckOut("");
    setError("");
    setLostNotice(lostSelectionNotice({ problem: lostProblem, nights, yourPaymentNights, rules, checkIn, checkOut }));
  }
  const activeCheckIn = lostProblem ? "" : checkIn;
  // The minimum stay shown under the calendar: the picked check-in day's (a
  // season may change it, P2-5), else the villa's.
  const shownMinNights = rules ? (activeCheckIn ? minNightsFor(rules, activeCheckIn) : rules.minNights) : 1;
  const activeCheckOut = lostProblem ? "" : checkOut;
  const maxGuests = rules?.maxGuests ?? null;
  const activeGuests = maxGuests ? Math.min(guests, maxGuests) : guests;

  // Keep the shared search and the address in step with the selected stay
  // (the address is replaced, so the back button leaves the calendar).
  const wantedSearch = stayQuery({ checkIn: activeCheckIn, checkOut: activeCheckOut, guests: activeGuests });
  useEffect(() => {
    setSearchDates({ checkIn: activeCheckIn, checkOut: activeCheckOut, guests: activeGuests });
  }, [activeCheckIn, activeCheckOut, activeGuests, setSearchDates]);
  useEffect(() => {
    if (location.search.replace(/^\?/, "") !== wantedSearch) {
      navigate({ search: wantedSearch ? `?${wantedSearch}` : "" }, { replace: true });
    }
  }, [wantedSearch, location.search, navigate]);

  // The stay's price is the server's quote (POST /api/quotes, PLAN P2-1): the
  // function that prices the booking, so the total shown is the total charged
  // (CLAUDE.md invariant 4). Asked once the calendar's rules are in, so the
  // guest count has been fitted to the villa. `key` names the stay answered;
  // a retry after a failed quote asks again (quoteRetries).
  const [quoteState, setQuoteState] = useState({ key: "", quote: null, error: "" });
  const [quoteRetries, setQuoteRetries] = useState(0);
  const quoteKey =
    rules && activeCheckIn && activeCheckOut
      ? `${selectedVillaId}|${activeCheckIn}|${activeCheckOut}|${activeGuests}|${quoteRetries}`
      : "";
  useEffect(() => {
    if (!quoteKey) return undefined;
    let stale = false;
    fetchStayQuote({ villaId: selectedVillaId, checkIn: activeCheckIn, checkOut: activeCheckOut, guests: activeGuests }).then(
      (result) => {
        if (!stale) setQuoteState({ key: quoteKey, quote: result.quote ?? null, error: result.error ?? "" });
      },
    );
    return () => {
      stale = true;
    };
  }, [quoteKey, selectedVillaId, activeCheckIn, activeCheckOut, activeGuests, fetchStayQuote]);
  const quoteAnswered = Boolean(quoteKey) && quoteState.key === quoteKey;
  const quote = quoteAnswered ? quoteState.quote : null;
  const quoteError = quoteAnswered ? quoteState.error : "";

  if (!config) {
    return (
      <div className="container" style={{ padding: "80px 0", textAlign: "center" }}>
        <p>Loading booking details...</p>
      </div>
    );
  }
  const villaName = config.name;
  // Nights at different rates (weekend nights, special dates) are shown as one
  // stay total with how many nights each rate covers.
  const rateGroups = quote ? rateGroupsOf(quote.nightly) : [];
  const onePrice = rateGroups.length === 1 ? rateGroups[0].price : null;
  const nightsText = (n) => `${n} ${n === 1 ? "night" : "nights"}`;

  // Navigation Months
  const handlePrevMonth = () => {
    setCalendarMonth(firstOfMonth(calendarMonth, -1));
  };

  const handleNextMonth = () => {
    setCalendarMonth(firstOfMonth(calendarMonth, 1));
  };

  const pickingCheckOut = Boolean(activeCheckIn) && !activeCheckOut;
  const isCheckOutChoice = (date) =>
    pickingCheckOut && date > activeCheckIn && canCheckOut({ nights, rules, checkIn: activeCheckIn, checkOut: date });
  const isCheckInChoice = (date) => canCheckIn({ nights, rules, checkIn: date });
  // A check-out day may be a night someone else holds: only [check-in,
  // check-out) has to be free (CLAUDE.md invariant 2).
  const isSelectable = (date) => isCheckOutChoice(date) || isCheckInChoice(date);

  const handleDateClick = (date) => {
    setLostNotice("");
    if (isCheckOutChoice(date)) {
      setCheckIn(activeCheckIn);
      setCheckOut(date);
      setError("");
      return;
    }
    if (!isCheckInChoice(date)) return;
    // A later date that cannot end this stay starts a new one; say why.
    setError(
      pickingCheckOut && date > activeCheckIn
        ? `${checkOutProblem({ nights, rules, checkIn: activeCheckIn, checkOut: date })}. Check-in moved to ${date}.`
        : "",
    );
    setCheckIn(date);
    setCheckOut("");
  };

  // Helpers for calendar styling
  const isDateSelectedIn = (date) => date === activeCheckIn;
  const isDateSelectedOut = (date) => date === activeCheckOut;
  const isDateInRange = (date) =>
    Boolean(activeCheckIn && activeCheckOut) && date > activeCheckIn && date < activeCheckOut;

  const handleProceedToPayment = async () => {
    if (holding) return;
    if (!activeCheckIn || !activeCheckOut) {
      setError("Please select check-in and check-out dates on the calendar.");
      return;
    }

    if (!currentUser) {
      setError("Please sign in or create an account to proceed.");
      onOpenAuth();
      return;
    }

    if (!quote) {
      if (quoteError) {
        // Ask again (the summary says it is calculating): the failure may
        // have been the connection.
        setQuoteRetries((count) => count + 1);
        setError("");
      } else {
        setError("The price of your stay is still loading. Please try again in a moment.");
      }
      return;
    }

    // Hold the dates, then pay for the hold on its own page
    // (/checkout/:bookingId). The server prices the hold again with the same
    // function as the quote; the checkout page shows the hold's numbers,
    // which are what PayPal charges. Nothing is held while online payment is
    // off.
    setHolding(true);
    setError("");
    const payments = await apiRequest("/api/payments/config");
    // Left meanwhile: nothing is held.
    if (!onPage.current) return;
    if (!payments.ok || !payments.data.paypal) {
      setHolding(false);
      setError(
        payments.ok
          ? "Online payment is not available yet. These dates are not reserved and you have not been charged. Please check back soon."
          : errorOf(payments, "Could not start the payment. Please try again."),
      );
      return;
    }
    const res = await apiRequest("/api/bookings", {
      method: "POST",
      body: { villaId: selectedVillaId, checkInDate: activeCheckIn, checkOutDate: activeCheckOut, guests: activeGuests },
    });
    // Left meanwhile: the hold stays the guest's and My bookings lists it
    // (loaded again here), but they are not taken back to pay for it.
    if (!onPage.current) {
      if (res.ok) void reloadBookings();
      return;
    }
    setHolding(false);
    if (!res.ok) {
      setError(errorOf(res, "These dates could not be held. Please try again."));
      // Taken meanwhile: the calendar loads again and lets the dates go. Not
      // for a payment of the guest's own PayPal may still be taking: the
      // server's answer says when to try again, which letting the dates go
      // would replace (#163 review).
      if (res.status === 409 && res.data?.code !== "OTHER_PAYMENT_IN_PROGRESS") setReloads((n) => n + 1);
      return;
    }
    navigate(checkoutPath(res.data.booking.id), { state: { priceBreakdown: res.data.priceBreakdown } });
  };

  const notice = lostNotice || error;
  const weekdays = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

  return (
    <div
      className="container animate-fade-in"
      style={{ padding: "40px 24px 100px" }}
    >
      {/* Back Nav */}
      <button
        onClick={() => navigate(villaPath(selectedVillaId))}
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

      {notice && (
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
          <Info size={18} /> {notice}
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
                  aria-label="Previous month"
                  className="btn btn-secondary"
                  style={{ padding: "6px 10px", borderRadius: "8px" }}
                >
                  <ChevronLeft size={16} />
                </button>
                <strong
                  aria-live="polite"
                  aria-atomic="true"
                  style={{
                    minWidth: "130px",
                    textAlign: "center",
                    fontSize: "16px",
                  }}
                >
                  {MONTH_NAMES[currentMonthNumber - 1]} {currentYear}
                </strong>
                <button
                  onClick={handleNextMonth}
                  aria-label="Next month"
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
                const isBlocked = !isSelectable(day.date);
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
                    onClick={() => handleDateClick(day.date)}
                    aria-label={calendarDayName(day.date, { checkIn: activeCheckIn, checkOut: activeCheckOut })}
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

            <div
              style={{ marginTop: "16px", fontSize: "13px", color: "var(--gray-500)", textAlign: "center", minHeight: "20px" }}
              aria-live="polite"
            >
              {sameVilla && calendar.error && calendar.key === rangeKey ? (
                <span style={{ color: "var(--accent)" }}>
                  {calendar.error}{" "}
                  <button
                    onClick={() => setReloads((n) => n + 1)}
                    style={{ color: "var(--primary)", fontWeight: "700", textDecoration: "underline" }}
                  >
                    Try again
                  </button>
                </span>
              ) : loading ? (
                "Checking availability..."
              ) : shownMinNights > 1 ? (
                `Minimum stay: ${shownMinNights} nights`
              ) : null}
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
                  {!maxGuests
                    ? "Loading the villa's guest limit..."
                    : guests > maxGuests
                      ? `This villa sleeps up to ${maxGuests}, so your stay is set to ${maxGuests} ${maxGuests === 1 ? "guest" : "guests"} instead of ${guests}.`
                      : `This villa sleeps up to ${maxGuests} ${maxGuests === 1 ? "guest" : "guests"}.`}
                </span>
              </div>

              <div className="flex align-center gap-2">
                <button
                  onClick={() => setGuests(Math.max(1, activeGuests - 1))}
                  disabled={activeGuests <= 1}
                  aria-label="Fewer guests"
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
                  aria-live="polite"
                  style={{
                    fontSize: "18px",
                    width: "30px",
                    textAlign: "center",
                  }}
                >
                  {activeGuests}
                </strong>
                <button
                  onClick={() => setGuests(Math.min(maxGuests ?? activeGuests, activeGuests + 1))}
                  disabled={!maxGuests || activeGuests >= maxGuests}
                  aria-label="More guests"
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
                {activeCheckIn || "--"}
              </strong>
            </div>

            <div className="flex justify-between">
              <span>Check-Out</span>
              <strong style={{ color: "var(--primary)" }}>
                {activeCheckOut || "--"}
              </strong>
            </div>

            <div className="flex justify-between">
              <span>Guests</span>
              <strong style={{ color: "var(--primary)" }}>
                {activeGuests} {activeGuests === 1 ? "Guest" : "Guests"}
              </strong>
            </div>

            {quoteKey && !quoteAnswered && (
              <div style={{ fontSize: "13px", color: "var(--gray-500)" }}>Calculating your price…</div>
            )}

            {quoteError && (
              <div style={{ fontSize: "13px", color: "#b91c1c" }} role="alert">
                {quoteError}
              </div>
            )}

            {quote && (
              <>
                <div
                  style={{
                    borderTop: "1px solid var(--gray-200)",
                    margin: "10px 0",
                  }}
                />

                <div className="flex justify-between">
                  <span>
                    {onePrice !== null
                      ? `${formatUsd(onePrice)} x ${nightsText(quote.nights)}`
                      : `Stay (${nightsText(quote.nights)})`}
                  </span>
                  <span>{formatUsd(quote.nightlyTotal)}</span>
                </div>

                {onePrice === null && (
                  <div
                    style={{
                      fontSize: "12px",
                      color: "var(--gray-500)",
                      fontStyle: "italic",
                    }}
                  >
                    {rateGroups.map((group) => `${formatUsd(group.price)} x ${nightsText(group.nights)}`).join(", ")}
                  </div>
                )}

                {quote.discount && (
                  <div className="flex justify-between" style={{ color: "#22783e" }}>
                    <span>{discountLabel(quote.discount)}</span>
                    <span>-{formatUsd(quote.discount.amount)}</span>
                  </div>
                )}

                <div className="flex justify-between">
                  <span>Cleaning fee</span>
                  <span>{formatUsd(quote.cleaningFee)}</span>
                </div>

                <div className="flex justify-between">
                  <span>Taxes & service fee ({taxPercent(quote.taxRate)}%)</span>
                  <span>{formatUsd(quote.serviceTax)}</span>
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
                  <span>{formatUsd(quote.totalAmount)}</span>
                </div>
                <ApproxTotal usd={quote.totalAmount} />

                {quote.cancellationPolicy && (
                  <div
                    style={{
                      marginTop: "16px",
                      padding: "12px 14px",
                      borderRadius: "8px",
                      backgroundColor: "var(--gray-50, #F9FAFB)",
                      fontSize: "13px",
                      color: "var(--gray-600)",
                      lineHeight: 1.6,
                    }}
                  >
                    <div style={{ fontWeight: 700, color: "var(--primary)", marginBottom: "4px" }}>Cancellation policy</div>
                    {cancellationPolicyLines(quote.cancellationPolicy).map((line) => (
                      <div key={line}>{line}</div>
                    ))}
                    <div style={{ marginTop: "4px", fontSize: "12px" }}>
                      Dates are in Bali time. Bookings cannot be cancelled online from the check-in day.
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          <button
            onClick={handleProceedToPayment}
            disabled={holding}
            aria-busy={holding}
            className="btn btn-primary"
            style={{ width: "100%", marginTop: "24px", padding: "14px 0" }}
          >
            {holding ? "Holding your dates…" : currentUser ? "Proceed to Payment" : "Sign In to Book"}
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
