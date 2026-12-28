import { Link, useNavigate } from "react-router";
import { useVillas } from "../context/contexts";
import { MapPin, Phone, Mail } from "lucide-react";
import { OPERATOR_NAME, SITE_NAME, STAY_TIMES, VILLA_ADDRESS, instagramHandle, telHref } from "../../lib/site.js";

const policyLink = { color: "var(--gray-300)", textDecoration: "none" };
const socialLink = { color: "var(--secondary)", transition: "color var(--transition-fast)", display: "inline-flex" };
const socialIcon = {
  viewBox: "0 0 24 24",
  stroke: "currentColor",
  strokeWidth: "2",
  fill: "none",
  strokeLinecap: "round",
  strokeLinejoin: "round",
};

export default function Footer() {
  const { contactEmail, siteSettings, villaIds, villaConfigs } = useVillas();
  // The phone number and social pages the host gave (#128); none until then.
  const { contactPhone, instagramUrl, facebookUrl } = siteSettings;
  const instagramName = instagramHandle(instagramUrl);
  const navigate = useNavigate();

  return (
    <footer
      style={{
        backgroundColor: "var(--primary)",
        color: "var(--gray-300)",
        padding: "80px 0 40px",
        marginTop: "auto",
        borderTop: "1px solid var(--primary-light)",
      }}
    >
      <div
        className="container grid grid-cols-4 gap-4"
        style={{ marginBottom: "60px" }}
      >
        {/* Branding */}
        <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <div
              style={{
                backgroundColor: "var(--neutral-white)",
                color: "var(--primary)",
                width: "32px",
                height: "32px",
                borderRadius: "50%",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontWeight: "bold",
                fontSize: "15px",
              }}
            >
              S
            </div>
            <span
              style={{
                fontFamily: "var(--font-serif)",
                fontSize: "20px",
                fontWeight: "700",
                letterSpacing: "1px",
                color: "var(--neutral-white)",
              }}
            >
              SENTILOW
            </span>
          </div>
          <p
            style={{
              fontSize: "14px",
              lineHeight: "1.7",
              color: "var(--gray-300)",
            }}
          >
            Experience ultra-luxury twin villas in the heart of Bali. Reconnect
            with nature in our modern sanctuaries designed for peace, privacy,
            and ocean breeze.
          </p>
          {/* The villas' Facebook page, once the host has given it (#128); Instagram is under Contact (#181). */}
          {facebookUrl && (
            <div style={{ display: "flex", marginTop: "8px" }}>
              <a href={facebookUrl} target="_blank" rel="noopener noreferrer" aria-label="Facebook" style={socialLink}>
                <svg {...socialIcon} width="20" height="20">
                  <path d="M18 2h-3a5 5 0 0 0-5 5v3H7v4h3v8h4v-8h3l1-4h-4V7a1 1 0 0 1 1-1h3z"></path>
                </svg>
              </a>
            </div>
          )}
        </div>

        {/* Quick Links */}
        <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
          <h4
            style={{
              color: "var(--neutral-white)",
              fontFamily: "var(--font-serif)",
              fontSize: "18px",
              fontWeight: "500",
            }}
          >
            Explore
          </h4>
          <ul
            style={{
              listStyle: "none",
              display: "flex",
              flexDirection: "column",
              gap: "10px",
              fontSize: "14px",
            }}
          >
            <li>
              <button
                onClick={() => navigate("/")}
                style={{
                  color: "var(--gray-300)",
                  textDecoration: "none",
                  transition: "color 0.2s",
                  background: "none",
                  border: "none",
                  cursor: "pointer",
                  textAlign: "left",
                  padding: "0",
                }}
                onMouseOver={(e) => (e.target.style.color = "var(--secondary)")}
                onMouseOut={(e) => (e.target.style.color = "var(--gray-300)")}
              >
                Home Page
              </button>
            </li>
            {villaIds.map((villaId) => (
              <li key={villaId}>
                <button
                  onClick={() => navigate(`/villas/${villaId}`)}
                  style={{
                    color: "var(--gray-300)",
                    textDecoration: "none",
                    transition: "color 0.2s",
                    background: "none",
                    border: "none",
                    cursor: "pointer",
                    textAlign: "left",
                    padding: "0",
                  }}
                  onMouseOver={(e) => (e.target.style.color = "var(--secondary)")}
                  onMouseOut={(e) => (e.target.style.color = "var(--gray-300)")}
                >
                  {villaConfigs[villaId]?.name || villaId}
                </button>
              </li>
            ))}
            <li>
              <button
                onClick={() => navigate("/bookings/find")}
                style={{
                  color: "var(--gray-300)",
                  textDecoration: "none",
                  transition: "color 0.2s",
                  background: "none",
                  border: "none",
                  cursor: "pointer",
                  textAlign: "left",
                  padding: "0",
                }}
                onMouseOver={(e) => (e.target.style.color = "var(--secondary)")}
                onMouseOut={(e) => (e.target.style.color = "var(--gray-300)")}
              >
                Find a booking
              </button>
            </li>
          </ul>
        </div>

        {/* Contact Info */}
        <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
          <h4
            style={{
              color: "var(--neutral-white)",
              fontFamily: "var(--font-serif)",
              fontSize: "18px",
              fontWeight: "500",
            }}
          >
            Contact
          </h4>
          <ul
            style={{
              listStyle: "none",
              display: "flex",
              flexDirection: "column",
              gap: "12px",
              fontSize: "14px",
            }}
          >
            <li
              style={{ display: "flex", alignItems: "flex-start", gap: "8px" }}
            >
              <MapPin
                size={18}
                style={{
                  color: "var(--secondary)",
                  flexShrink: 0,
                  marginTop: "2px",
                }}
              />
              <span>{VILLA_ADDRESS}</span>
            </li>
            {contactPhone && (
              <li style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <Phone size={18} style={{ color: "var(--secondary)" }} />
                <a href={telHref(contactPhone)} style={policyLink}>
                  {contactPhone}
                </a>
              </li>
            )}
            {contactEmail && (
              <li style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <Mail size={18} style={{ color: "var(--secondary)" }} />
                <span>{contactEmail}</span>
              </li>
            )}
            {instagramUrl && (
              <li style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <svg {...socialIcon} width="18" height="18" aria-hidden="true" style={{ color: "var(--secondary)", flexShrink: 0 }}>
                  <rect x="2" y="2" width="20" height="20" rx="5" ry="5"></rect>
                  <path d="M16 11.37A4 4 0 1 1 12.63 8 4 4 0 0 1 16 11.37z"></path>
                  <line x1="17.5" y1="6.5" x2="17.51" y2="6.5"></line>
                </svg>
                <a
                  href={instagramUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={instagramName ? `Instagram ${instagramName}` : undefined}
                  style={policyLink}
                >
                  {instagramName || "Instagram"}
                </a>
              </li>
            )}
          </ul>
        </div>

        {/* Policies */}
        <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
          <h4
            style={{
              color: "var(--neutral-white)",
              fontFamily: "var(--font-serif)",
              fontSize: "18px",
              fontWeight: "500",
            }}
          >
            Policies
          </h4>
          <ul
            style={{
              listStyle: "none",
              display: "flex",
              flexDirection: "column",
              gap: "10px",
              fontSize: "14px",
              color: "var(--gray-500)",
            }}
          >
            <li>Check-in: {STAY_TIMES.checkInFrom}</li>
            <li>Check-out: {STAY_TIMES.checkOutBy}</li>
            {/* Each villa has its own policy (#75) and the host writes the house rules: the pages show them (P6-4). */}
            <li>
              <Link to="/cancellation-policy" style={policyLink}>
                Cancellation policy
              </Link>
            </li>
            <li>
              <Link to="/house-rules" style={policyLink}>
                House rules
              </Link>
            </li>
          </ul>
        </div>
      </div>

      <div
        style={{ borderTop: "1px solid var(--gray-800)", paddingTop: "30px" }}
      >
        <div
          className="container flex align-center justify-between"
          style={{ fontSize: "12px", color: "var(--gray-500)" }}
        >
          <p>
            &copy; {new Date().getFullYear()} {SITE_NAME}, operated by {OPERATOR_NAME}.
          </p>
          <div style={{ display: "flex", gap: "20px" }}>
            <Link to="/privacy" style={{ color: "inherit" }}>
              Privacy Policy
            </Link>
            <Link to="/terms" style={{ color: "inherit" }}>
              Terms of Service
            </Link>
          </div>
        </div>
      </div>
    </footer>
  );
}
