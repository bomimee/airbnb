import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Copy, Link2, RefreshCw, Trash2 } from "lucide-react";
import { useAuth, useBookings } from "../context/contexts";
import { API_BASE_URL } from "../api/client";

// Channel calendars (PLAN P1-7): the villa's export link for other channels,
// the channels' calendars imported here, and direct bookings that clash with
// an imported one. Host only (HostDashboard).

const box = {
  padding: "12px 14px",
  borderRadius: "12px",
  fontSize: "13px",
  marginBottom: "16px",
};
const warningBox = {
  ...box,
  backgroundColor: "rgba(231, 111, 81, 0.12)",
  color: "var(--accent)",
  border: "1px solid rgba(231, 111, 81, 0.25)",
};
const infoBox = { ...box, backgroundColor: "rgba(15, 23, 42, 0.05)", color: "var(--gray-700)" };
const smallButton = { padding: "6px 12px", fontSize: "12px", borderRadius: "6px", display: "inline-flex", alignItems: "center", gap: "6px" };
const input = {
  width: "100%",
  padding: "8px 10px",
  border: "1px solid var(--gray-300)",
  borderRadius: "6px",
  fontSize: "13px",
};

const formatTime = (value) => (value ? new Date(value).toLocaleString() : "never");

const conflictText = (c) =>
  `${c.channel} has a booking on ${c.overlapStart} to ${c.overlapEnd} that overlaps direct booking ` +
  `${c.bookingNumber} (${c.checkIn} to ${c.checkOut}${c.bookingStatus === "pending" ? ", payment in progress" : ""}).`;

// Every villa's clashes, for the top of the dashboard. Reloads when the
// imported nights change (a sync ran).
export function ChannelConflictBanner({ villaNames }) {
  const { apiRequest } = useAuth();
  const { importedDates } = useBookings();
  const [found, setFound] = useState({ conflicts: [], failingCalendars: [] });

  useEffect(() => {
    let current = true;
    apiRequest("/api/ical/conflicts").then((res) => {
      if (current && res.ok) {
        setFound({ conflicts: res.data.conflicts || [], failingCalendars: res.data.failingCalendars || [] });
      }
    });
    return () => {
      current = false;
    };
  }, [apiRequest, importedDates]);

  const { conflicts, failingCalendars } = found;
  if (conflicts.length === 0 && failingCalendars.length === 0) return null;
  return (
    <div style={{ marginBottom: "24px" }}>
      {conflicts.length > 0 && (
        <div style={{ ...warningBox, marginBottom: "12px" }} role="alert">
          <strong style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "6px" }}>
            <AlertTriangle size={16} /> Possible double bookings with other channels
          </strong>
          <ul style={{ margin: 0, paddingLeft: "20px" }}>
            {conflicts.map((c) => (
              <li key={`${c.bookingId}-${c.calendarId}-${c.overlapStart}`}>
                {villaNames[c.villaId] || c.villaId}: {conflictText(c)}
              </li>
            ))}
          </ul>
          <div style={{ marginTop: "6px" }}>
            Nothing was cancelled automatically. Cancel one of the bookings on its channel.
          </div>
        </div>
      )}
      {failingCalendars.length > 0 && (
        <div style={warningBox} role="alert">
          <strong style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "6px" }}>
            <AlertTriangle size={16} /> Channel calendars not up to date
          </strong>
          <ul style={{ margin: 0, paddingLeft: "20px" }}>
            {failingCalendars.map((c) => (
              <li key={c.id}>
                {villaNames[c.villaId] || c.villaId}, {c.name}:{" "}
                {c.needsConfirmation
                  ? "it sent an empty calendar. Its nights stay blocked until you confirm below the villa's calendar."
                  : c.lastError}
              </li>
            ))}
          </ul>
          <div style={{ marginTop: "6px" }}>
            Until it syncs again, its nights stay as they were: bookings made there since are not blocked here.
          </div>
        </div>
      )}
    </div>
  );
}

export default function ChannelCalendars({ villaId, villaName }) {
  const { apiRequest } = useAuth();
  const { reloadBlockedDates } = useBookings();
  const [state, setState] = useState({ villaId: null, info: null, error: null });
  const [reloads, setReloads] = useState(0);
  const [form, setForm] = useState({ name: "", url: "" });
  const [busy, setBusy] = useState(null); // what is being done, e.g. "add", "sync-3"
  const [message, setMessage] = useState(null); // { kind: "ok" | "error", text }
  const [confirming, setConfirming] = useState(null); // "new-link" or "remove-<id>"
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let current = true;
    apiRequest(`/api/properties/${encodeURIComponent(villaId)}/ical`).then((res) => {
      if (!current) return;
      setState(
        res.ok
          ? { villaId, info: res.data, error: null }
          : { villaId, info: null, error: res.data.error || `HTTP ${res.status}` },
      );
    });
    return () => {
      current = false;
    };
  }, [apiRequest, villaId, reloads]);

  // Another villa's answer is never shown for this one.
  const info = state.villaId === villaId ? state.info : null;
  const loadError = state.villaId === villaId ? state.error : null;
  const exportUrl = info ? `${API_BASE_URL}${info.exportPath}` : "";

  const afterChange = useCallback(async () => {
    setReloads((n) => n + 1);
    await reloadBlockedDates();
  }, [reloadBlockedDates]);

  const run = async (what, request, describe) => {
    setBusy(what);
    setMessage(null);
    setConfirming(null);
    const res = await request();
    setBusy(null);
    setMessage(describe(res));
    await afterChange();
  };

  const addCalendar = (event) => {
    event.preventDefault();
    run(
      "add",
      () => apiRequest(`/api/properties/${encodeURIComponent(villaId)}/ical/calendars`, { method: "POST", body: form }),
      (res) => {
        if (!res.ok) return { kind: "error", text: res.data.error || `HTTP ${res.status}` };
        setForm({ name: "", url: "" });
        return res.data.sync.ok
          ? { kind: "ok", text: `${res.data.calendar.name} added: ${res.data.calendar.importedStays} bookings imported.` }
          : { kind: "error", text: `${res.data.calendar.name} added, but the first import failed: ${res.data.sync.error}` };
      },
    );
  };

  // releaseAll: apply a feed that came back without bookings (held otherwise).
  const syncCalendar = (calendar, { releaseAll = false } = {}) =>
    run(
      `sync-${calendar.id}`,
      () =>
        apiRequest(`/api/properties/${encodeURIComponent(villaId)}/ical/calendars/${calendar.id}/sync`, {
          method: "POST",
          body: releaseAll ? { releaseAll: true } : {},
        }),
      (res) => {
        if (res.ok) {
          return { kind: "ok", text: `${calendar.name} synced: ${res.data.calendar?.importedStays ?? 0} bookings imported.` };
        }
        if (res.data.needsConfirmation) {
          return { kind: "error", text: `${calendar.name}: the calendar came back empty. Nothing was released.` };
        }
        return { kind: "error", text: `${calendar.name} could not be synced: ${res.data.error || `HTTP ${res.status}`}` };
      },
    );

  const removeCalendar = (calendar) =>
    run(
      `remove-${calendar.id}`,
      () => apiRequest(`/api/properties/${encodeURIComponent(villaId)}/ical/calendars/${calendar.id}`, { method: "DELETE" }),
      (res) =>
        res.ok
          ? { kind: "ok", text: `${calendar.name} removed. The nights it imported are open again.` }
          : { kind: "error", text: res.data.error || `HTTP ${res.status}` },
    );

  const newLink = () =>
    run(
      "new-link",
      () => apiRequest(`/api/properties/${encodeURIComponent(villaId)}/ical/export-token`, { method: "POST" }),
      (res) =>
        res.ok
          ? { kind: "ok", text: "New link made. Update it on every channel: the old link no longer works." }
          : { kind: "error", text: res.data.error || `HTTP ${res.status}` },
    );

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(exportUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setMessage({ kind: "error", text: "Could not copy. Select the link and copy it by hand." });
    }
  };

  return (
    <div className="card" style={{ marginTop: "24px" }}>
      <h3
        style={{
          fontSize: "20px",
          marginBottom: "16px",
          borderBottom: "1px solid var(--gray-200)",
          paddingBottom: "12px",
          display: "flex",
          alignItems: "center",
          gap: "8px",
        }}
      >
        <Link2 size={20} style={{ color: "var(--secondary)" }} />
        <span>Channel Calendars (iCal) · {villaName}</span>
      </h3>

      <div style={infoBox}>
        Calendars are exchanged, not shared live. This site imports each channel every{" "}
        {info?.syncIntervalMinutes ?? 15} minutes, and channels such as Airbnb or Booking.com read this
        site&apos;s link on their own schedule, from a few minutes to several hours later. A guest can still
        book the same night on two channels in that gap, so check new bookings on every channel.
      </div>

      {loadError && <div style={warningBox}>Could not load channel calendars: {loadError}</div>}
      {message && <div style={message.kind === "ok" ? infoBox : warningBox}>{message.text}</div>}

      {info && info.conflicts.length > 0 && (
        <div style={warningBox} role="alert">
          <strong style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "6px" }}>
            <AlertTriangle size={16} /> Double booking with another channel
          </strong>
          <ul style={{ margin: 0, paddingLeft: "20px" }}>
            {info.conflicts.map((c) => (
              <li key={`${c.bookingId}-${c.calendarId}-${c.overlapStart}`}>{conflictText(c)}</li>
            ))}
          </ul>
          <div style={{ marginTop: "6px" }}>Nothing was cancelled automatically.</div>
        </div>
      )}

      <div className="grid grid-cols-2 gap-4" style={{ alignItems: "start" }}>
        <div>
          <h4 style={{ fontSize: "15px", marginBottom: "8px" }}>This villa&apos;s calendar, for other channels</h4>
          <p style={{ fontSize: "12.5px", color: "var(--gray-500)", marginBottom: "10px" }}>
            Paste this link into each channel&apos;s calendar import. It lists direct bookings and the dates you
            block here, as &quot;Not available&quot;, without guest details. Dates imported from other channels are
            not in it: connect those channels to each other directly. Keep the link private.
          </p>
          <div style={{ display: "flex", gap: "8px", marginBottom: "10px" }}>
            <input style={input} value={exportUrl} readOnly aria-label="Export link" onFocus={(e) => e.target.select()} />
            <button className="btn btn-secondary" style={smallButton} onClick={copyLink} disabled={!info}>
              <Copy size={12} /> {copied ? "Copied" : "Copy"}
            </button>
          </div>
          {confirming === "new-link" ? (
            <div style={{ fontSize: "12.5px", display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
              <span>The old link will stop working on every channel.</span>
              <button className="btn btn-danger" style={smallButton} onClick={newLink} disabled={busy !== null}>
                Make a new link
              </button>
              <button className="btn btn-secondary" style={smallButton} onClick={() => setConfirming(null)}>
                Keep the link
              </button>
            </div>
          ) : (
            <button className="btn btn-secondary" style={smallButton} onClick={() => setConfirming("new-link")} disabled={!info}>
              Replace link
            </button>
          )}
        </div>

        <div>
          <h4 style={{ fontSize: "15px", marginBottom: "8px" }}>Other channels&apos; calendars</h4>
          {info && info.calendars.length === 0 && (
            <p style={{ fontSize: "12.5px", color: "var(--gray-500)", marginBottom: "10px" }}>
              None yet. Add each channel&apos;s iCal export link so its bookings block these dates here.
            </p>
          )}
          {info?.calendars.map((calendar) => (
            <div
              key={calendar.id}
              style={{
                border: "1px solid var(--gray-200)",
                borderRadius: "var(--border-radius-md)",
                padding: "10px 12px",
                marginBottom: "10px",
                fontSize: "12.5px",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", gap: "8px", alignItems: "center" }}>
                <strong style={{ fontSize: "14px" }}>{calendar.name}</strong>
                <div style={{ display: "flex", gap: "6px" }}>
                  <button
                    className="btn btn-secondary"
                    style={smallButton}
                    onClick={() => syncCalendar(calendar)}
                    disabled={busy !== null}
                  >
                    <RefreshCw size={12} /> {busy === `sync-${calendar.id}` ? "Syncing..." : "Sync now"}
                  </button>
                  {confirming === `remove-${calendar.id}` ? (
                    <>
                      <button className="btn btn-danger" style={smallButton} onClick={() => removeCalendar(calendar)} disabled={busy !== null}>
                        Remove
                      </button>
                      <button className="btn btn-secondary" style={smallButton} onClick={() => setConfirming(null)}>
                        Keep
                      </button>
                    </>
                  ) : (
                    <button
                      className="btn btn-secondary"
                      style={smallButton}
                      onClick={() => setConfirming(`remove-${calendar.id}`)}
                      disabled={busy !== null}
                      aria-label={`Remove ${calendar.name}`}
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
              </div>
              <div style={{ color: "var(--gray-500)", wordBreak: "break-all", marginTop: "4px" }}>{calendar.url}</div>
              <div style={{ marginTop: "4px" }}>
                Last synced: {formatTime(calendar.lastSyncedAt)} · {calendar.importedStays} bookings imported
              </div>
              {confirming === `remove-${calendar.id}` && (
                <div style={{ marginTop: "4px", color: "var(--accent)" }}>
                  Removing it opens the nights it imported here.
                </div>
              )}
              {calendar.lastError && !calendar.needsConfirmation && (
                <div style={{ marginTop: "4px", color: "var(--accent)" }}>
                  Last sync failed: {calendar.lastError}. The bookings imported before stay blocked.
                </div>
              )}
              {calendar.needsConfirmation && (
                <div style={{ marginTop: "6px", color: "var(--accent)" }}>
                  {calendar.lastError}
                  <div style={{ marginTop: "6px", display: "flex", gap: "6px", flexWrap: "wrap" }}>
                    {confirming === `release-${calendar.id}` ? (
                      <>
                        <span>Open these {calendar.importedStays} bookings&apos; nights for booking here?</span>
                        <button
                          className="btn btn-danger"
                          style={smallButton}
                          onClick={() => syncCalendar(calendar, { releaseAll: true })}
                          disabled={busy !== null}
                        >
                          Release them
                        </button>
                        <button className="btn btn-secondary" style={smallButton} onClick={() => setConfirming(null)}>
                          Keep them blocked
                        </button>
                      </>
                    ) : (
                      <button
                        className="btn btn-secondary"
                        style={smallButton}
                        onClick={() => setConfirming(`release-${calendar.id}`)}
                        disabled={busy !== null}
                      >
                        The channel really has no bookings
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          ))}

          <form onSubmit={addCalendar} style={{ display: "grid", gap: "8px", marginTop: "6px" }}>
            <input
              style={input}
              placeholder="Channel name, e.g. Airbnb"
              value={form.name}
              maxLength={60}
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
              aria-label="Channel name"
              required
            />
            <input
              style={input}
              placeholder="https://... iCal export link from the channel"
              value={form.url}
              onChange={(e) => setForm((f) => ({ ...f, url: e.target.value }))}
              aria-label="Channel calendar link"
              required
            />
            <button className="btn btn-primary" style={{ ...smallButton, justifyContent: "center" }} disabled={busy !== null}>
              {busy === "add" ? "Adding..." : "Add calendar"}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
