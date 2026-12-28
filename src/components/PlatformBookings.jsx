import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { Ban } from "lucide-react";
import { useAuth, useBookings, useVillas } from "../context/contexts";
import { countryName, whatsappLink } from "../../lib/guestDetails.js";
import { BOOKING_SITES, hostBookingList } from "../../lib/hostBookingList.js";
import { previewOf } from "../../lib/messages.js";
import { bookingPath } from "../utils/paths";

// The host's bookings (PLAN #183): this site's, and the stays read from other
// channels' calendars (GET /api/host/channel-stays), by check-in date and
// narrowed to a booking site and to dates. Host only (HostDashboard).

const SITE_NAMES = { direct: "Villa website", booking: "Booking.com", airbnb: "Airbnb", other: "Other channels" };

const STATUS_STYLES = {
  Confirmed: { backgroundColor: "rgba(19, 46, 39, 0.1)", color: "var(--primary)" },
  Pending: { backgroundColor: "rgba(37, 99, 235, 0.1)", color: "#2563EB" },
  Completed: { backgroundColor: "rgba(19, 46, 39, 0.1)", color: "var(--secondary)" },
  Cancelled: { backgroundColor: "rgba(231, 111, 81, 0.1)", color: "var(--accent)" },
};
const badge = { padding: "2px 8px", borderRadius: "10px", fontSize: "10.5px", fontWeight: "bold" };
const siteBadge = { ...badge, backgroundColor: "rgba(15, 23, 42, 0.06)", color: "var(--gray-700)" };
const card = {
  padding: "16px 20px",
  border: "1px solid var(--gray-200)",
  borderRadius: "var(--border-radius-md)",
  backgroundColor: "var(--neutral-white)",
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
};
const villaTitle = { fontSize: "16px", color: "var(--primary)", display: "block" };
const datesLine = { fontSize: "12.5px", color: "var(--gray-500)", marginTop: "2px" };
const notice = { color: "var(--gray-500)", textAlign: "center", padding: "20px" };
const filterField = { display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px", color: "var(--gray-500)" };
const filterInput = { padding: "8px 10px", fontSize: "13px", width: "auto" };
const smallButton = { padding: "8px 12px", fontSize: "12.5px", borderRadius: "6px" };

function DirectBooking({ booking, onCancel }) {
  return (
    <li style={card}>
      <div>
        <div className="flex align-center gap-2" style={{ marginBottom: "6px", flexWrap: "wrap" }}>
          <span style={siteBadge}>{SITE_NAMES.direct}</span>
          <span style={{ ...badge, ...(STATUS_STYLES[booking.status] || STATUS_STYLES.Cancelled) }}>{booking.status}</span>
          <Link to={bookingPath(booking.bookingNumber)} style={{ fontSize: "12px", color: "var(--gray-500)" }}>
            {booking.bookingNumber}
          </Link>
        </div>

        <strong style={villaTitle}>{booking.villaName}</strong>

        <div style={{ fontSize: "13px", color: "var(--gray-800)", marginTop: "4px" }}>
          Guest Email: <strong>{booking.userEmail}</strong>
        </div>

        {/* Who is coming (PLAN P4-5), as the guest gave it. */}
        {booking.guestDetails ? (
          <div style={{ fontSize: "13px", color: "var(--gray-800)", marginTop: "4px", lineHeight: 1.6 }}>
            Lead guest: <strong>{booking.guestDetails.leadGuestName}</strong> · {countryName(booking.guestDetails.nationality)}
            <br />
            Phone: <a href={`tel:${booking.guestDetails.phone.replace(/[^+\d]/g, "")}`}>{booking.guestDetails.phone}</a> ·{" "}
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
          <div style={datesLine}>{booking.status === "Cancelled" ? "No guest details" : "No guest details yet"}</div>
        )}

        <div style={datesLine}>
          Dates: {booking.checkIn} to {booking.checkOut}
        </div>
      </div>

      <div style={{ textAlign: "right", display: "flex", flexDirection: "column", gap: "10px", alignItems: "flex-end" }}>
        <div>
          <span style={{ fontSize: "11px", color: "var(--gray-500)", display: "block" }}>REVENUE</span>
          <strong style={{ fontSize: "18px", color: "var(--primary)" }}>${booking.totalPrice}</strong>
        </div>

        {booking.status === "Confirmed" && (
          <button
            className="btn btn-danger"
            onClick={() => onCancel(booking)}
            style={{ padding: "6px 12px", fontSize: "11px", display: "flex", alignItems: "center", gap: "4px", borderRadius: "6px" }}
          >
            <Ban size={12} /> Cancel Booking
          </button>
        )}
      </div>
    </li>
  );
}

function ChannelStay({ stay }) {
  return (
    <li style={card}>
      <div>
        <div className="flex align-center gap-2" style={{ marginBottom: "6px", flexWrap: "wrap" }}>
          <span style={siteBadge}>{SITE_NAMES[stay.site]}</span>
          <span style={{ fontSize: "12px", color: "var(--gray-500)" }}>
            {stay.channel ? `From the calendar "${stay.channel}"` : "From a calendar you removed"}
          </span>
        </div>
        <strong style={villaTitle}>{stay.villaName}</strong>
        <div style={datesLine}>
          Dates: {stay.checkIn} to {stay.checkOut}
        </div>
      </div>
    </li>
  );
}

export default function PlatformBookings({ onCancel }) {
  const { apiRequest } = useAuth();
  const { villaConfigs } = useVillas();
  const { bookings, bookingsStatus, importedDates } = useBookings();
  const [site, setSite] = useState("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [latestFirst, setLatestFirst] = useState(false);
  const [channels, setChannels] = useState({ status: "loading", stays: [] });

  // Again when the imported nights change (a sync ran).
  useEffect(() => {
    let current = true;
    apiRequest("/api/host/channel-stays").then((res) => {
      if (!current) return;
      setChannels((prev) => (res.ok ? { status: "ready", stays: res.data.stays || [] } : { ...prev, status: "error" }));
    });
    return () => {
      current = false;
    };
  }, [apiRequest, importedDates]);

  const entries = useMemo(
    () => [
      ...bookings.map((booking) => ({ ...booking, site: "direct" })),
      ...channels.stays.map((stay) => ({ ...stay, villaName: villaConfigs[stay.villaId]?.name || stay.villaId })),
    ],
    [bookings, channels.stays, villaConfigs],
  );
  const wrongDates = Boolean(from && to && from > to);
  const shown = wrongDates ? [] : hostBookingList(entries, { site, from, to, latestFirst });
  const filtered = site !== "all" || Boolean(from) || Boolean(to);
  // "Other channels" only when there is one.
  const sites = ["all", ...BOOKING_SITES.filter((id) => id !== "other" || site === "other" || entries.some((entry) => entry.site === "other"))];

  // Part of the list would read as all of it: shown once both have answered.
  const loading = !["ready", "error"].includes(bookingsStatus) || channels.status === "loading";
  const failed = [
    bookingsStatus === "error" && "Could not load bookings. Please refresh the page.",
    channels.status === "error" && "Could not load the other channels’ stays. Please refresh the page.",
  ].filter(Boolean);
  const emptyText = loading
    ? "Loading bookings..."
    : wrongDates
      ? "The first date is after the last date."
      : filtered
        ? "No bookings match these filters."
        : failed.length === 0 && "No bookings on the platform.";

  return (
    <section className="card" style={{ gridColumn: "span 2" }} aria-labelledby="platform-bookings-title">
      <h3
        id="platform-bookings-title"
        style={{ fontSize: "20px", marginBottom: "20px", borderBottom: "1px solid var(--gray-200)", paddingBottom: "12px" }}
      >
        All Platform Bookings
      </h3>

      <div role="group" aria-label="Booking site" className="flex" style={{ gap: "8px", flexWrap: "wrap", marginBottom: "12px" }}>
        {sites.map((id) => (
          <button
            key={id}
            type="button"
            className={`btn ${site === id ? "btn-primary" : "btn-secondary"}`}
            aria-pressed={site === id}
            onClick={() => setSite(id)}
            style={smallButton}
          >
            {id === "all" ? "All sites" : SITE_NAMES[id]}
          </button>
        ))}
      </div>

      <div className="flex" style={{ gap: "12px", flexWrap: "wrap", alignItems: "flex-end", marginBottom: "16px" }}>
        <label style={filterField}>
          Staying from
          <input type="date" className="form-control" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} style={filterInput} />
        </label>
        <label style={filterField}>
          to
          <input type="date" className="form-control" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} style={filterInput} />
        </label>
        <label style={filterField}>
          Order
          <select
            className="form-control"
            value={latestFirst ? "latest" : "earliest"}
            onChange={(e) => setLatestFirst(e.target.value === "latest")}
            style={filterInput}
          >
            <option value="earliest">Check-in: earliest first</option>
            <option value="latest">Check-in: latest first</option>
          </select>
        </label>
        {filtered && (
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => {
              setSite("all");
              setFrom("");
              setTo("");
            }}
            style={smallButton}
          >
            Clear filters
          </button>
        )}
      </div>

      {failed.map((text) => (
        <p key={text} role="alert" style={{ fontSize: "13px", color: "var(--accent)", marginBottom: "12px" }}>
          {text}
        </p>
      ))}
      {!loading && shown.some((entry) => entry.site !== "direct") && (
        <p style={{ fontSize: "12.5px", color: "var(--gray-500)", marginBottom: "12px" }}>
          Other channels&rsquo; calendars give dates only: see the guest and the amount on that site. Nights you closed there are
          listed too.
        </p>
      )}

      {loading || shown.length === 0 ? (
        emptyText && <p style={notice}>{emptyText}</p>
      ) : (
        <>
          <p aria-live="polite" style={{ fontSize: "12.5px", color: "var(--gray-500)", marginBottom: "12px" }}>
            {filtered ? `${shown.length} of ${entries.length} bookings` : `${shown.length} bookings`}
          </p>
          <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "16px" }}>
            {shown.map((entry, index) =>
              entry.site === "direct" ? (
                <DirectBooking key={`direct-${entry.id}`} booking={entry} onCancel={onCancel} />
              ) : (
                <ChannelStay key={`${entry.villaId}|${entry.channel}|${entry.checkIn}|${index}`} stay={entry} />
              ),
            )}
          </ul>
        </>
      )}
    </section>
  );
}
