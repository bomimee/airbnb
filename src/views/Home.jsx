import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useBookings, useVillas } from "../context/contexts";
import { PHOTO_WIDTH, fallbackHueOf, formatUsd, getCoverFromPhotos } from "../utils/villaHelpers";
import ApproxPrice from "../components/ApproxPrice";
import { bookingCalendarPath, villaPath } from "../utils/paths";
import { isDateString, todayInVillaTz } from "../../lib/dates.js";
import {
  Calendar,
  Users,
  Star,
  Sparkles,
  Compass,
  Shield,
  Wind,
} from "lucide-react";

export default function Home() {
  // The villas as the API lists them (PLAN P4-1).
  const { villaIds, villasStatus, villaConfigs, villaProperties, reviews, propertyPhotos } = useVillas();
  const { checkStayAvailability, searchDates, setSearchDates } = useBookings();
  const navigate = useNavigate();

  // Guest limits and prices come from properties (PLAN P2-1), what bookings
  // are checked against and charged. Unknown until loaded.
  const capacityOf = (villaId) => villaProperties[villaId]?.capacity ?? null;
  const largestCapacity = Math.max(0, ...villaIds.map((id) => capacityOf(id) ?? 0));

  // Search Widget State
  const [checkIn, setCheckIn] = useState(searchDates.checkIn || "");
  const [checkOut, setCheckOut] = useState(searchDates.checkOut || "");
  const [guests, setGuests] = useState(searchDates.guests || 2);
  const [searchError, setSearchError] = useState("");
  const [searching, setSearching] = useState(false);
  // The server's answer for each villa about the searched stay (PLAN P1-6):
  // { key: "checkIn|checkOut", byVilla: { sunrise: { available, reason } } }.
  // available is null when the server could not be asked.
  const [availability, setAvailability] = useState({ key: "", byVilla: {} });

  const askVillas = useCallback(
    async (inDate, outDate) => {
      const answers = await Promise.all(villaIds.map((id) => checkStayAvailability(id, inDate, outDate)));
      return Object.fromEntries(villaIds.map((id, i) => [id, answers[i]]));
    },
    [villaIds, checkStayAvailability],
  );

  const handleExploreVilla = (villaId) => navigate(villaPath(villaId));

  const handleBookVillaDirectly = (villaId) => navigate(bookingCalendarPath(villaId, searchDates));

  // A search needs the villa list (#133): without it there would be no villa
  // to ask, and the group would seem too large for all of them. "Check" waits
  // while the list loads; if it could not load, the search says so.
  const villasLoading = villasStatus === "loading";

  const handleSearchAvailability = async (e) => {
    e.preventDefault();
    setSearchError("");

    if (villaIds.length === 0) {
      setSearchError(
        villasLoading
          ? "Our villas are still loading. Please try again in a moment."
          : villasStatus === "error"
            ? "Could not load the villas. Please check your connection and reload the page."
            : "No villas can be booked right now.",
      );
      return;
    }

    if (!isDateString(checkIn) || !isDateString(checkOut)) {
      setSearchError("Please select both Check-In and Check-Out dates.");
      return;
    }

    // YYYY-MM-DD strings compare in date order. "Today" is the villa's date.
    if (checkIn < todayInVillaTz()) {
      setSearchError("Check-in date cannot be in the past.");
      return;
    }

    if (checkIn >= checkOut) {
      setSearchError("Check-out date must be after check-in.");
      return;
    }

    // Ask the server which villas take this stay: the same rules and taken
    // nights as a booking request.
    setSearching(true);
    const byVilla = await askVillas(checkIn, checkOut);
    setSearching(false);
    setAvailability({ key: `${checkIn}|${checkOut}`, byVilla });
    const answers = Object.values(byVilla);
    const fitsGroup = (villaId) => capacityOf(villaId) === null || guests <= capacityOf(villaId);

    if (!villaIds.some(fitsGroup)) {
      setSearchError(`Our villas sleep up to ${largestCapacity} guests. Please choose fewer guests.`);
      setSearchDates({ checkIn: "", checkOut: "", guests });
    } else if (answers.every((answer) => answer.available === null)) {
      setSearchError(answers[0]?.reason || "Could not check availability. Please try again.");
    } else if (answers.every((answer) => answer.available === false)) {
      const reasons = [...new Set(answers.map((answer) => answer.reason).filter(Boolean))];
      setSearchError(
        reasons.length === 1
          ? `${reasons[0]}. Try other dates.`
          : "Sorry, none of our villas is available for those dates. Try other dates.",
      );
      setSearchDates({ checkIn: "", checkOut: "", guests });
    } else {
      setSearchDates({ checkIn, checkOut, guests });
      // Highlight villas or scroll to section
      const element = document.getElementById("our-villas-section");
      if (element) {
        element.scrollIntoView({ behavior: "smooth" });
      }
    }
  };

  const heroVilla = villaIds[0];
  const heroImg = getCoverFromPhotos(propertyPhotos[heroVilla] || [], fallbackHueOf(villaIds, heroVilla), villaConfigs[heroVilla]);

  const searchActive = Boolean(searchDates.checkIn && searchDates.checkOut);
  const searchKey = searchActive ? `${searchDates.checkIn}|${searchDates.checkOut}` : "";

  // Dates kept from an earlier search or from the booking calendar: ask again.
  useEffect(() => {
    if (!searchKey || availability.key === searchKey) return undefined;
    let stale = false;
    const [inDate, outDate] = searchKey.split("|");
    (async () => {
      const byVilla = await askVillas(inDate, outDate);
      if (!stale) setAvailability({ key: searchKey, byVilla });
    })();
    return () => {
      stale = true;
    };
  }, [searchKey, availability.key, askVillas]);

  // true or false from the server; null while asking or when it could not answer.
  const availableFor = (villaId) =>
    searchActive && availability.key === searchKey ? (availability.byVilla[villaId]?.available ?? null) : null;
  // A group larger than the villa sleeps cannot book it (#49).
  const tooSmall = (villaId) =>
    searchActive && capacityOf(villaId) !== null && searchDates.guests > capacityOf(villaId);
  const unavailable = (villaId) => tooSmall(villaId) || (searchActive && availableFor(villaId) === false);
  const badgeFor = (villaId) => {
    if (tooSmall(villaId)) {
      return { text: `Sleeps up to ${capacityOf(villaId)} guests`, color: "var(--accent)", tint: "231,111,81" };
    }
    const available = availableFor(villaId);
    if (available === true) return { text: "Available for your dates", color: "#22783e", tint: "34,120,62" };
    if (available === false) return { text: "Not available", color: "var(--accent)", tint: "231,111,81" };
    return availability.key === searchKey
      ? { text: "Could not check availability", color: "var(--gray-500)", tint: "120,120,120" }
      : { text: "Checking availability...", color: "var(--gray-500)", tint: "120,120,120" };
  };

  const getReviewStats = (villaId) => {
    const villaReviews = reviews.filter((r) => r.villaId === villaId);
    if (!villaReviews.length) return { avg: "5.0", count: 0 };
    const avg = (
      villaReviews.reduce((s, r) => s + r.rating, 0) / villaReviews.length
    ).toFixed(1);
    return { avg, count: villaReviews.length };
  };

  return (
    <div
      className="animate-fade-in"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "80px",
        paddingBottom: "100px",
      }}
    >
      {/* Hero Section */}
      <section
        style={{
          position: "relative",
          height: "85vh",
          width: "100%",
          // Quoted: the placeholder (an SVG data URL) has parentheses, which end
          // an unquoted url() and drop the whole declaration (#101).
          backgroundImage: `linear-gradient(rgba(19, 46, 39, 0.45), rgba(19, 46, 39, 0.75)), url("${heroImg}")`,
          backgroundSize: "cover",
          backgroundPosition: "center",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "0 24px",
        }}
      >
        <div
          style={{
            textAlign: "center",
            color: "#fff",
            maxWidth: "800px",
            display: "flex",
            flexDirection: "column",
            gap: "24px",
          }}
        >
          <div
            style={{
              display: "inline-flex",
              alignSelf: "center",
              alignItems: "center",
              gap: "8px",
              padding: "6px 16px",
              borderRadius: "30px",
              backgroundColor: "rgba(212, 163, 115, 0.25)",
              border: "1px solid var(--secondary)",
            }}
          >
            <Sparkles size={16} style={{ color: "var(--secondary)" }} />
            <span
              style={{
                fontSize: "12px",
                fontWeight: "700",
                textTransform: "uppercase",
                letterSpacing: "2px",
                color: "var(--secondary-light)",
              }}
            >
              Twin Sanctuary
            </span>
          </div>

          <h1
            style={{
              color: "#fff",
              fontSize: "clamp(2.5rem, 6vw, 4.5rem)",
              fontFamily: "var(--font-serif)",
              fontWeight: "700",
              lineHeight: "1.1",
            }}
          >
            Reconnect in the Heart of Bali
          </h1>

          <p
            style={{
              fontSize: "clamp(16px, 2vw, 18px)",
              color: "var(--gray-200)",
              fontWeight: "400",
              maxWidth: "650px",
              margin: "0 auto",
            }}
          >
            Escape to Sentilow—two Balinese twin villas in center of Seminyak
            area. Enjoy private pools, curated Balinese hospitality, and
            Seminyak Beach just minutes away.
          </p>

          {/* Quick Search Widget */}
          <form
            className="glass"
            onSubmit={handleSearchAvailability}
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr 120px auto",
              gap: "16px",
              padding: "24px",
              borderRadius: "var(--border-radius-lg)",
              marginTop: "30px",
              backgroundColor: "rgba(255, 255, 255, 0.92)",
              boxShadow: "var(--shadow-lg)",
            }}
          >
            <div
              className="form-group"
              style={{ marginBottom: 0, textAlign: "left" }}
            >
              <label
                style={{
                  color: "var(--primary)",
                  fontWeight: "700",
                  fontSize: "11px",
                }}
              >
                Check In
              </label>
              <div style={{ position: "relative" }}>
                <Calendar
                  size={16}
                  style={{
                    position: "absolute",
                    left: "12px",
                    top: "50%",
                    transform: "translateY(-50%)",
                    color: "var(--primary)",
                  }}
                />
                <input
                  type="date"
                  className="form-control"
                  value={checkIn}
                  onChange={(e) => setCheckIn(e.target.value)}
                  style={{
                    width: "100%",
                    paddingLeft: "38px",
                    backgroundColor: "transparent",
                    border: "1px solid var(--gray-300)",
                  }}
                />
              </div>
            </div>

            <div
              className="form-group"
              style={{ marginBottom: 0, textAlign: "left" }}
            >
              <label
                style={{
                  color: "var(--primary)",
                  fontWeight: "700",
                  fontSize: "11px",
                }}
              >
                Check Out
              </label>
              <div style={{ position: "relative" }}>
                <Calendar
                  size={16}
                  style={{
                    position: "absolute",
                    left: "12px",
                    top: "50%",
                    transform: "translateY(-50%)",
                    color: "var(--primary)",
                  }}
                />
                <input
                  type="date"
                  className="form-control"
                  value={checkOut}
                  onChange={(e) => setCheckOut(e.target.value)}
                  style={{
                    width: "100%",
                    paddingLeft: "38px",
                    backgroundColor: "transparent",
                    border: "1px solid var(--gray-300)",
                  }}
                />
              </div>
            </div>

            <div
              className="form-group"
              style={{ marginBottom: 0, textAlign: "left" }}
            >
              <label
                style={{
                  color: "var(--primary)",
                  fontWeight: "700",
                  fontSize: "11px",
                }}
              >
                Guests
              </label>
              <div style={{ position: "relative" }}>
                <Users
                  size={16}
                  style={{
                    position: "absolute",
                    left: "12px",
                    top: "50%",
                    transform: "translateY(-50%)",
                    color: "var(--primary)",
                  }}
                />
                <select
                  className="form-control"
                  value={guests}
                  onChange={(e) => setGuests(parseInt(e.target.value))}
                  style={{
                    width: "100%",
                    paddingLeft: "38px",
                    backgroundColor: "transparent",
                    border: "1px solid var(--gray-300)",
                    appearance: "none",
                  }}
                >
                  {Array.from({ length: Math.max(largestCapacity || 4, guests) }, (_, i) => i + 1).map((count) => (
                    <option key={count} value={count}>
                      {count} {count === 1 ? "Guest" : "Guests"}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <button
              type="submit"
              className="btn btn-primary"
              disabled={searching || villasLoading}
              style={{ padding: "0 28px", height: "46px", alignSelf: "end" }}
            >
              {searching ? "Checking..." : "Check"}
            </button>
          </form>
          {searchError && (
            <div
              style={{
                backgroundColor: "rgba(231, 111, 81, 0.9)",
                color: "#white",
                padding: "10px 16px",
                borderRadius: "var(--border-radius-sm)",
                fontSize: "14px",
                alignSelf: "center",
                fontWeight: "600",
                boxShadow: "var(--shadow-md)",
              }}
            >
              {searchError}
            </div>
          )}
        </div>
      </section>

      {/* Overview / Introduction */}
      <section className="container grid grid-cols-2 gap-4 align-center">
        <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
          <span
            style={{
              color: "var(--secondary)",
              fontWeight: "700",
              textTransform: "uppercase",
              letterSpacing: "2px",
              fontSize: "13px",
            }}
          >
            The Twin Experience
          </span>
          <h2 style={{ fontSize: "36px", lineHeight: "1.2" }}>
            Sentilow Twin Villas
          </h2>
          <p style={{ color: "var(--gray-800)", fontSize: "16px" }}>
            Built side-by-side in the center of Seminyak, our matching twin
            villas combine comfort with deep respect for Balinese architecture.
            They can be rented individually for romantic getaways and small
            families, or booked together to host up to 8 guests.
          </p>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: "16px",
              marginTop: "12px",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <Compass style={{ color: "var(--secondary)" }} />
              <div>
                <strong style={{ display: "block", fontSize: "14px" }}>
                  Prime Seminyak Location
                </strong>
                <span style={{ fontSize: "12px", color: "var(--gray-500)" }}>
                  Walkable to trendy cafes & shops
                </span>
              </div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <Wind style={{ color: "var(--secondary)" }} />
              <div>
                <strong style={{ display: "block", fontSize: "14px" }}>
                  Effortless Exploring
                </strong>
                <span style={{ fontSize: "12px", color: "var(--gray-500)" }}>
                  Scooter rentals right next door
                </span>
              </div>
            </div>
          </div>
        </div>
        <div
          style={{
            position: "relative",
            borderRadius: "var(--border-radius-lg)",
            overflow: "hidden",
            height: "400px",
          }}
        >
          <img
            src={heroImg}
            alt="Bali villa"
            style={{ width: "100%", height: "100%", objectFit: "cover" }}
          />
          <div
            style={{
              position: "absolute",
              bottom: "24px",
              left: "24px",
              right: "24px",
              padding: "20px",
              backgroundColor: "rgba(255, 255, 255, 0.9)",
              borderRadius: "var(--border-radius-md)",
              boxShadow: "var(--shadow-md)",
            }}
          >
            <h4
              style={{
                fontSize: "18px",
                color: "var(--primary)",
                marginBottom: "4px",
              }}
            >
              Seminyak, Bali
            </h4>
            <p style={{ fontSize: "13px", color: "var(--gray-800)" }}>
              Located in the heart of Seminyak, just minutes away from trendy
              cafes, boutique shops, and the vibrant Seminyak Beach.
            </p>
          </div>
        </div>
      </section>

      {/* Villa Showcase Section */}
      <section id="our-villas-section" className="container">
        <h2 className="section-title">Select Your Sanctuary</h2>
        <p className="section-subtitle">
          Choose from our two exquisite twin villas
        </p>

        <div className="grid grid-cols-2 gap-4" style={{ marginTop: "40px" }}>
          {villaIds.map((villaId) => {
            const config = villaConfigs[villaId];
            if (!config) return null;
            const stats = getReviewStats(villaId);
            const img = getCoverFromPhotos(propertyPhotos[villaId] || [], fallbackHueOf(villaIds, villaId), config, PHOTO_WIDTH.card);

            return (
              <div
                key={villaId}
                className="card card-hover flex flex-col"
                style={{ padding: 0 }}
              >
                <div
                  style={{
                    height: "320px",
                    overflow: "hidden",
                    position: "relative",
                  }}
                >
                  <img
                    src={img}
                    alt={config.name}
                    style={{
                      width: "100%",
                      height: "100%",
                      objectFit: "cover",
                      transition: "transform var(--transition-slow)",
                    }}
                    className="villa-img-hover"
                  />
                  <div
                    style={{
                      position: "absolute",
                      top: "20px",
                      left: "20px",
                      padding: "6px 14px",
                      backgroundColor: "var(--primary)",
                      color: "var(--neutral-white)",
                      borderRadius: "30px",
                      fontSize: "12px",
                      fontWeight: "600",
                    }}
                  >
                    {config.tagline}
                  </div>
                </div>

                <div
                  style={{
                    padding: "32px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "20px",
                    flex: 1,
                  }}
                >
                  <div className="flex align-center justify-between">
                    <h3 style={{ fontSize: "24px" }}>{config.name}</h3>
                    <div
                      className="flex align-center gap-1"
                      style={{ color: "var(--secondary)" }}
                    >
                      <Star size={16} fill="var(--secondary)" />
                      <span
                        style={{
                          fontWeight: "700",
                          fontSize: "15px",
                          color: "var(--primary)",
                        }}
                      >
                        {stats.avg}
                      </span>
                      <span
                        style={{ fontSize: "12px", color: "var(--gray-500)" }}
                      >
                        ({stats.count} reviews)
                      </span>
                    </div>
                  </div>

                  {searchActive && (
                    <div
                      style={{
                        display: "inline-flex",
                        alignSelf: "flex-start",
                        alignItems: "center",
                        gap: "6px",
                        padding: "6px 12px",
                        borderRadius: "24px",
                        fontSize: "12px",
                        fontWeight: "600",
                        backgroundColor: `rgba(${badgeFor(villaId).tint},0.08)`,
                        color: badgeFor(villaId).color,
                        border: `1px solid rgba(${badgeFor(villaId).tint},0.25)`,
                      }}
                      title={availability.byVilla[villaId]?.reason || undefined}
                    >
                      {badgeFor(villaId).text}
                    </div>
                  )}

                  <p style={{ color: "var(--gray-800)", fontSize: "14px" }}>
                    {config.shortDescription}
                  </p>

                  <div
                    style={{
                      display: "flex",
                      gap: "16px",
                      borderTop: "1px solid var(--gray-200)",
                      borderBottom: "1px solid var(--gray-200)",
                      padding: "16px 0",
                      fontSize: "13px",
                      color: "var(--gray-800)",
                    }}
                  >
                    <div>
                      <strong>{capacityOf(villaId) ?? "–"}</strong> Guests max
                    </div>
                    <div
                      style={{
                        width: "1px",
                        backgroundColor: "var(--gray-200)",
                      }}
                    ></div>
                    <div>
                      <strong>{config.bedrooms}</strong> Bedrooms
                    </div>
                    <div
                      style={{
                        width: "1px",
                        backgroundColor: "var(--gray-200)",
                      }}
                    ></div>
                    <div>
                      <strong>{config.baths}</strong> Baths
                    </div>
                    <div
                      style={{
                        width: "1px",
                        backgroundColor: "var(--gray-200)",
                      }}
                    ></div>
                    <div>
                      <strong>{config.poolType?.split(" ")[0]}</strong> Pool
                    </div>
                  </div>

                  <div
                    className="flex align-center justify-between"
                    style={{ marginTop: "auto", paddingTop: "10px" }}
                  >
                    <div>
                      <span
                        style={{
                          fontSize: "22px",
                          fontWeight: "800",
                          color: "var(--primary)",
                        }}
                      >
                        {villaProperties[villaId] ? formatUsd(villaProperties[villaId].pricePerNight) : "–"}
                      </span>
                      <span
                        style={{ fontSize: "14px", color: "var(--gray-500)" }}
                      >
                        {" "}
                        / night
                      </span>
                      {villaProperties[villaId] && (
                        <ApproxPrice usd={villaProperties[villaId].pricePerNight} style={{ display: "block" }} />
                      )}
                    </div>
                    <div className="flex gap-2">
                      <button
                        className="btn btn-secondary"
                        onClick={() => handleExploreVilla(villaId)}
                        style={{ padding: "10px 18px", fontSize: "14px" }}
                      >
                        View Details
                      </button>
                      <button
                        className="btn btn-primary"
                        disabled={unavailable(villaId)}
                        onClick={() => handleBookVillaDirectly(villaId)}
                        style={{
                          padding: "10px 18px",
                          fontSize: "14px",
                          opacity: unavailable(villaId) ? 0.6 : 1,
                          cursor: unavailable(villaId) ? "not-allowed" : "pointer",
                        }}
                      >
                        {tooSmall(villaId) ? "Too Small for Your Group" : unavailable(villaId) ? "Dates Unavailable" : "Book Now"}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Brand values / Benefits */}
      <section
        style={{ backgroundColor: "var(--gray-100)", padding: "80px 0" }}
      >
        <div className="container">
          <h2 className="section-title">The Sentilow Standard</h2>
          <p className="section-subtitle">
            Every booking includes thoughtful amenities and personalized
            services for your comfort.
          </p>

          <div className="grid grid-cols-3 gap-3" style={{ marginTop: "40px" }}>
            <div
              className="card"
              style={{
                textAlign: "center",
                display: "flex",
                flexDirection: "column",
                gap: "12px",
                alignItems: "center",
              }}
            >
              <div
                style={{
                  color: "var(--secondary)",
                  backgroundColor: "rgba(212, 163, 115, 0.1)",
                  padding: "16px",
                  borderRadius: "50%",
                }}
              >
                <Star size={28} />
              </div>
              <h4 style={{ fontSize: "20px" }}>Personal Host</h4>
              <p style={{ fontSize: "14px", color: "var(--gray-800)" }}>
                our dedicated host is always available to help arrange private
                day tours, hassle-free airport transfers, and anything you need
                for a smooth holiday.
              </p>
            </div>

            <div
              className="card"
              style={{
                textAlign: "center",
                display: "flex",
                flexDirection: "column",
                gap: "12px",
                alignItems: "center",
              }}
            >
              <div
                style={{
                  color: "var(--secondary)",
                  backgroundColor: "rgba(212, 163, 115, 0.1)",
                  padding: "16px",
                  borderRadius: "50%",
                }}
              >
                <Shield size={28} />
              </div>
              <h4 style={{ fontSize: "20px" }}>Safe & Private</h4>
              <p style={{ fontSize: "14px", color: "var(--gray-800)" }}>
                Enjoy complete privacy and peace of mind with secure locks,
                private gated entry, and a quiet, safe neighborhood.
              </p>
            </div>

            <div
              className="card"
              style={{
                textAlign: "center",
                display: "flex",
                flexDirection: "column",
                gap: "12px",
                alignItems: "center",
              }}
            >
              <div
                style={{
                  color: "var(--secondary)",
                  backgroundColor: "rgba(212, 163, 115, 0.1)",
                  padding: "16px",
                  borderRadius: "50%",
                }}
              >
                <Sparkles size={28} />
              </div>
              <h4 style={{ fontSize: "20px" }}> Housekeeping</h4>
              <p style={{ fontSize: "14px", color: "var(--gray-800)" }}>
                We provide professional cleaning and fresh linens for stays of 3
                nights or more, ensuring your private oasis stays perfectly
                fresh.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Embed local style for zoom on hover */}
      <style>{`
        .villa-img-hover:hover {
          transform: scale(1.05);
        }
      `}</style>
    </div>
  );
}
