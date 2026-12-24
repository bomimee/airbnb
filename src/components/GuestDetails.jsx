import { useState } from "react";
import { Pencil } from "lucide-react";
import { formValuesOf, saveGuestDetails } from "../utils/guestDetailsForm";
import {
  COUNTRY_CODES,
  LEAD_GUEST_NAME_MAX,
  PHONE_MAX,
  SPECIAL_REQUESTS_MAX,
  countryName,
  readGuestDetails,
  whatsappLink,
} from "../../lib/guestDetails.js";
import { STAY_TIMES } from "../../lib/site.js";

// Who is coming (PLAN P4-5): the details a guest gives with a booking (the
// payment page asks for them before PayPal; the booking page shows them and
// lets the guest change them while the booking is open), and how the host
// reads them. The rules are lib/guestDetails.js, checked here first and again
// by the server.

const FIELDS = ["leadGuestName", "phone", "nationality", "arrivalTime", "specialRequests"];
const COUNTRIES = COUNTRY_CODES.map((code) => ({ code, name: countryName(code) })).sort((a, b) => a.name.localeCompare(b.name, "en"));

const fieldError = { color: "#b42318", fontSize: "13px", marginTop: "2px" };
const help = { color: "var(--gray-500)", fontSize: "12.5px", lineHeight: 1.5 };
const input = { width: "100%", boxSizing: "border-box" };
const muted = { color: "var(--gray-500)", fontSize: "13.5px" };

// `onSave(details)` saves them and returns null, or { field, error } to show.
export function GuestDetailsForm({ initial, onSave, submitLabel = "Save details", onCancel = null }) {
  const [values, setValues] = useState(initial);
  const [problem, setProblem] = useState(null);
  const [saving, setSaving] = useState(false);
  const change = (field) => (event) => setValues((current) => ({ ...current, [field]: event.target.value }));

  const submit = async (event) => {
    event.preventDefault();
    if (saving) return;
    const read = readGuestDetails(values);
    if (read.error) {
      setProblem(read);
      return;
    }
    setProblem(null);
    setSaving(true);
    const failure = await onSave(read.details);
    setSaving(false);
    if (failure) setProblem(failure);
  };

  const errorFor = (field) =>
    problem?.field === field ? (
      <div id={`${field}-error`} style={fieldError} role="alert">
        {problem.error}
      </div>
    ) : null;
  const described = (field, withHelp = false) =>
    [withHelp ? `${field}-help` : null, problem?.field === field ? `${field}-error` : null].filter(Boolean).join(" ") || undefined;
  const requestsLength = [...values.specialRequests].length;

  return (
    <form onSubmit={submit} noValidate>
      <div className="form-group">
        <label htmlFor="leadGuestName">Lead guest&apos;s full name</label>
        <input
          id="leadGuestName"
          className="form-control"
          style={input}
          autoComplete="name"
          maxLength={LEAD_GUEST_NAME_MAX}
          value={values.leadGuestName}
          onChange={change("leadGuestName")}
          aria-invalid={problem?.field === "leadGuestName"}
          aria-describedby={described("leadGuestName")}
        />
        {errorFor("leadGuestName")}
      </div>

      <div className="form-group">
        <label htmlFor="phone">Phone / WhatsApp</label>
        <input
          id="phone"
          className="form-control"
          style={input}
          type="tel"
          autoComplete="tel"
          inputMode="tel"
          placeholder="+62 812 3456 7890"
          maxLength={PHONE_MAX}
          value={values.phone}
          onChange={change("phone")}
          aria-invalid={problem?.field === "phone"}
          aria-describedby={described("phone", true)}
        />
        <div id="phone-help" style={help}>
          With the country code. The host may contact you on this number, by WhatsApp if you use it.
        </div>
        {errorFor("phone")}
      </div>

      <div className="form-group">
        <label htmlFor="nationality">Nationality</label>
        <select
          id="nationality"
          className="form-control"
          style={input}
          value={values.nationality}
          onChange={change("nationality")}
          aria-invalid={problem?.field === "nationality"}
          aria-describedby={described("nationality")}
        >
          <option value="">Choose…</option>
          {COUNTRIES.map((country) => (
            <option key={country.code} value={country.code}>
              {country.name}
            </option>
          ))}
        </select>
        {errorFor("nationality")}
      </div>

      <div className="form-group">
        <label htmlFor="arrivalTime">Expected arrival time (optional)</label>
        <input
          id="arrivalTime"
          className="form-control"
          style={{ ...input, maxWidth: "200px" }}
          type="time"
          value={values.arrivalTime}
          onChange={change("arrivalTime")}
          aria-invalid={problem?.field === "arrivalTime"}
          aria-describedby={described("arrivalTime", true)}
        />
        <div id="arrivalTime-help" style={help}>
          Bali time. Check-in is from {STAY_TIMES.checkInFrom}. You can change it later on your booking page.
        </div>
        {errorFor("arrivalTime")}
      </div>

      <div className="form-group">
        <label htmlFor="specialRequests">Requests for the host (optional)</label>
        <textarea
          id="specialRequests"
          className="form-control"
          style={{ ...input, resize: "vertical" }}
          rows={3}
          placeholder="For example: a baby cot, airport pickup, an early check-in"
          value={values.specialRequests}
          onChange={change("specialRequests")}
          aria-invalid={problem?.field === "specialRequests"}
          aria-describedby={described("specialRequests", true)}
        />
        <div id="specialRequests-help" style={{ ...help, color: requestsLength > SPECIAL_REQUESTS_MAX ? "#b42318" : help.color }}>
          {requestsLength}/{SPECIAL_REQUESTS_MAX}
        </div>
        {errorFor("specialRequests")}
      </div>

      {problem && !FIELDS.includes(problem.field) && (
        <p style={{ ...fieldError, marginBottom: "12px" }} role="alert">
          {problem.error}
        </p>
      )}
      <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
        <button type="submit" className="btn btn-primary" disabled={saving} aria-busy={saving}>
          {saving ? "Saving…" : submitLabel}
        </button>
        {onCancel && (
          <button type="button" className="btn btn-secondary" disabled={saving} onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

// The details as a list. The host gets the phone as call and WhatsApp links.
export function GuestDetailsSummary({ details, forHost = false }) {
  const row = { display: "flex", gap: "16px", padding: "4px 0", fontSize: "14.5px" };
  const label = { color: "var(--gray-500)", minWidth: "130px", flexShrink: 0 };
  return (
    <div>
      <div style={row}>
        <span style={label}>Lead guest</span>
        <strong>{details.leadGuestName}</strong>
      </div>
      <div style={row}>
        <span style={label}>Phone</span>
        <span>
          {forHost ? (
            <>
              <a href={`tel:${details.phone.replace(/[^+\d]/g, "")}`}>{details.phone}</a> ·{" "}
              <a href={whatsappLink(details.phone)} target="_blank" rel="noopener noreferrer">
                WhatsApp
              </a>
            </>
          ) : (
            details.phone
          )}
        </span>
      </div>
      <div style={row}>
        <span style={label}>Nationality</span>
        <span>{countryName(details.nationality)}</span>
      </div>
      <div style={row}>
        <span style={label}>Arrival</span>
        <span>{details.arrivalTime ? `${details.arrivalTime} (Bali time)` : "Not given yet"}</span>
      </div>
      <div style={row}>
        <span style={label}>Requests</span>
        <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{details.specialRequests || "None"}</span>
      </div>
    </div>
  );
}

// The booking page's card (server: guestDetails, guestDetailsEditable). The
// guest sees theirs and changes them while the booking is open; the host
// reads them.
export function GuestDetailsCard({ booking, yours, apiRequest, onSaved, accountName }) {
  const details = booking.guestDetails;
  const [editing, setEditing] = useState(false);
  const formOpen = yours && booking.guestDetailsEditable && (editing || !details);
  return (
    <div className="card" style={{ maxWidth: "620px", margin: "24px auto 0", padding: "28px 32px" }} id="guest-details">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", marginBottom: "12px" }}>
        <h3 style={{ fontSize: "18px", color: "var(--primary)" }}>Guest details</h3>
        {yours && booking.guestDetailsEditable && details && !editing && (
          <button className="btn btn-secondary" style={{ padding: "6px 12px", fontSize: "13px" }} onClick={() => setEditing(true)}>
            <Pencil size={13} /> Edit
          </button>
        )}
      </div>
      {formOpen ? (
        <GuestDetailsForm
          initial={formValuesOf(details, { leadGuestName: accountName })}
          submitLabel={details ? "Save changes" : "Save details"}
          onCancel={details ? () => setEditing(false) : null}
          onSave={(next) =>
            saveGuestDetails(apiRequest, booking.id, next, (saved) => {
              setEditing(false);
              onSaved(saved);
            })
          }
        />
      ) : details ? (
        <GuestDetailsSummary details={details} forHost={!yours} />
      ) : (
        <p style={muted}>
          {booking.bookingStatus === "cancelled" && booking.paymentStatus === "pending"
            ? "Guest details are not kept once a hold ends unpaid."
            : yours
              ? "No guest details were given for this booking."
              : "The guest has not given their details yet."}
        </p>
      )}
    </div>
  );
}
