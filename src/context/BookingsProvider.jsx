import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BookingsContext, useAuth, useVillas } from "./contexts";
import { apiFetch, errorOf } from "../api/client";
import { addDays } from "../../lib/dates.js";
import { minNightsFromCalendarDays, nightsFromCalendarDays, yourPaymentNightsFromCalendarDays } from "../../lib/stayPicker.js";

// A booking as the screens show it. `ownEmail`: the signed-in guest's, for
// their own list (which does not repeat it).
const bookingFromServer = (booking, ownEmail) => ({
  id: booking.id,
  bookingNumber: booking.booking_number,
  villaId: booking.villa_id,
  checkIn: booking.check_in_date,
  checkOut: booking.check_out_date,
  guests: booking.guests,
  totalPrice: Number(booking.total_amount),
  userEmail: booking.guest_email || ownEmail || "",
  // Who is coming (PLAN P4-5), in the host's list; null when not given.
  guestDetails: booking.guest_details ?? null,
  // The host's messages the guest has not read, in the guest's own list
  // (PLAN #92); the host's count is the inbox's.
  unreadMessages: booking.unread_messages ?? 0,
  // A payment hold whose time is up is "Expired" until the server marks it
  // cancelled (PLAN P3-4, #43).
  status:
    booking.booking_status === "confirmed"
      ? "Confirmed"
      : booking.booking_status === "completed"
        ? "Completed"
        : booking.booking_status === "cancelled"
          ? "Cancelled"
          : booking.booking_status === "pending"
            ? booking.hold_lapsed
              ? "Expired"
              : "Pending"
            : booking.booking_status,
  createdAt: booking.created_at,
});

// Bookings and availability (PLAN P4-1, from AppContext): the signed-in
// user's bookings (all of them for a host), the host's blocked nights, and
// the public calendar, availability and quotes. Availability always comes
// from the server (PLAN P1-6).
export const BookingsProvider = ({ children }) => {
  const { currentUser, authToken, isHost, getToken } = useAuth();
  const { villaConfigs } = useVillas();

  // The list as the server last answered, for `key` (who asked): a list for
  // someone else is never shown.
  const userId = currentUser?.id ?? null;
  const ownEmail = currentUser?.email ?? "";
  const key = authToken && userId ? `${userId}|${isHost ? "host" : "guest"}|${authToken}` : "";
  const [listState, setListState] = useState({ key: "", list: [], status: "idle" });
  const latestKey = useRef(key);
  useEffect(() => {
    latestKey.current = key;
  }, [key]);

  // Loads the list again; resolves once it is shown.
  const reloadBookings = useCallback(async () => {
    if (!key) return;
    const res = await apiFetch(isHost ? "/api/bookings" : "/api/bookings/me", { token: authToken });
    // Signed out or in as someone else meanwhile: this list is not theirs.
    if (latestKey.current !== key) return;
    if (!res.ok) console.warn("Booking sync failed:", res.data.error);
    setListState((prev) => ({
      key,
      list: res.ok
        ? (res.data.bookings || []).map((booking) => bookingFromServer(booking, isHost ? "" : ownEmail))
        : prev.key === key
          ? prev.list
          : [],
      status: res.ok ? "ready" : "error",
    }));
  }, [key, isHost, authToken, ownEmail]);

  useEffect(() => {
    // Copies earlier versions kept in the browser: a stale copy could show
    // nights as free or taken when they are not.
    localStorage.removeItem("sentilow_bookings");
    localStorage.removeItem("sentilow_blocked_dates");
  }, []);

  useEffect(() => {
    void reloadBookings();
  }, [reloadBookings]);

  // "idle" (signed out), "loading", "ready" or "error", so the dashboards can
  // tell "no bookings" from "not loaded".
  const bookingsStatus = !key ? "idle" : listState.key === key ? listState.status : "loading";
  const bookings = useMemo(
    () =>
      key && listState.key === key
        ? listState.list.map((booking) => ({ ...booking, villaName: villaConfigs[booking.villaId]?.name || booking.villaId }))
        : [],
    [key, listState, villaConfigs],
  );

  // The host's blocked nights, and nights imported from other channels'
  // calendars (PLAN P1-7), with the channel names:
  // { villaId: { "YYYY-MM-DD": "Airbnb" } }. Not the host's to unblock.
  const [blocks, setBlocks] = useState({ key: "", blockedDates: {}, importedDates: {} });
  const [blockedDatesError, setBlockedDatesError] = useState(null);
  const blockUpdateInFlight = useRef(false);
  const hostKey = isHost ? key : "";

  const reloadBlockedDates = useCallback(async () => {
    if (!hostKey) return;
    const res = await apiFetch("/api/blocked-dates", { token: authToken });
    if (latestKey.current !== hostKey) return;
    if (!res.ok || !res.data.blockedDates) {
      setBlockedDatesError(`Failed to load blocked dates: ${errorOf(res, `HTTP ${res.status}`)}`);
      return;
    }
    setBlocks({ key: hostKey, blockedDates: res.data.blockedDates, importedDates: res.data.importedDates || {} });
  }, [hostKey, authToken]);

  useEffect(() => {
    // Started from a callback: the list is set once the server answers.
    Promise.resolve().then(reloadBlockedDates);
  }, [reloadBlockedDates]);

  const blocksShown = hostKey && blocks.key === hostKey;
  const blockedDates = useMemo(() => (blocksShown ? blocks.blockedDates : {}), [blocksShown, blocks]);
  const importedDates = useMemo(() => (blocksShown ? blocks.importedDates : {}), [blocksShown, blocks]);
  const blockedDatesLoading = Boolean(hostKey) && !blocksShown && !blockedDatesError;

  // Blocks or unblocks one night. Blocks are ranges [startDate, endDate) on the
  // server (PLAN P1-3). If the server refuses (e.g. 409: the night is booked),
  // nothing changes here and the reason is shown: the calendar only ever shows
  // blocks the server stored. One change at a time, so a reload started before
  // a later change cannot arrive last and show its stale list.
  const toggleDateBlock = useCallback(
    async (villaId, dateString) => {
      if (!hostKey || blockUpdateInFlight.current) return;
      blockUpdateInFlight.current = true;
      try {
        const range = { startDate: dateString, endDate: addDays(dateString, 1) };
        const isBlocked = (blockedDates[villaId] || []).includes(dateString);
        const blocksPath = `/api/properties/${encodeURIComponent(villaId)}/blocks`;
        setBlockedDatesError(null);
        const res = isBlocked
          ? await apiFetch(`${blocksPath}?${new URLSearchParams(range)}`, { method: "DELETE", token: getToken() })
          : await apiFetch(blocksPath, { method: "POST", body: range, token: getToken() });
        if (!res.ok) {
          setBlockedDatesError(`Could not update ${dateString}: ${errorOf(res, `HTTP ${res.status}`)}`);
          return;
        }
        if (res.data.importedKept) {
          setBlockedDatesError(
            `${dateString} stays blocked: it is booked on another channel. Cancel it there; the next sync frees it here.`,
          );
        }
        await reloadBlockedDates();
      } finally {
        blockUpdateInFlight.current = false;
      }
    },
    [hostKey, blockedDates, getToken, reloadBlockedDates],
  );

  // Cancels for the refund the cancellation preview showed, `expectedRefundAmount`
  // (P3-1): if the refund has changed since, nothing is cancelled and the new
  // preview comes back. `refundChoice`: the host's "full" or "policy" (P3-2).
  // Returns { ok: true, refundAmount, refundIssued, refund, refundMessage }
  // (the refund sent, and what to tell the guest about it) or
  // { ok: false, error, code, preview } with the server's reason.
  const cancelBooking = useCallback(
    async (bookingId, expectedRefundAmount, refundChoice) => {
      if (!key) return { ok: false, error: "Please sign in again." };
      const res = await apiFetch(`/api/bookings/${bookingId}/cancel`, {
        method: "POST",
        token: getToken(),
        body: {
          ...(expectedRefundAmount === undefined ? {} : { expectedRefundAmount }),
          ...(refundChoice === undefined ? {} : { refund: refundChoice }),
        },
      });
      if (!res.ok) {
        return {
          ok: false,
          error: res.status === 0 ? "The booking could not be cancelled. Please try again." : errorOf(res, "The booking could not be cancelled."),
          code: res.data.code,
          preview: res.data.preview,
        };
      }
      setListState((prev) =>
        prev.key === key
          ? { ...prev, list: prev.list.map((booking) => (booking.id === bookingId ? { ...booking, status: "Cancelled" } : booking)) }
          : prev,
      );
      await reloadBookings();
      // What the booking's policy gives back (P3-1), and how sending it went (P3-2).
      return {
        ok: true,
        refundAmount: res.data.refundAmount,
        refundIssued: res.data.refundIssued,
        refund: res.data.refund ?? null,
        refundMessage: res.data.refundMessage ?? null,
      };
    },
    [key, getToken, reloadBookings],
  );

  // Which nights of [from, to) can be booked at a villa, and its stay rules,
  // from the public calendar (PLAN P1-3/P1-6). Other guests' bookings and
  // holds count, with nothing about who made them. Signed in, the guest's own
  // holds count as open (a new request of theirs replaces them), except one
  // PayPal may still be taking payment for: yourPaymentNights (#163).
  // Never throws: { ok: true, nights, minNightsOn, yourPaymentNights, rules } or { ok: false, error }.
  const fetchVillaCalendar = useCallback(
    async (villaId, from, to) => {
      const res = await apiFetch(
        `/api/properties/${encodeURIComponent(villaId)}/calendar?${new URLSearchParams({ from, to })}`,
        { token: authToken },
      );
      if (!res.ok) return { ok: false, error: errorOf(res, "Could not load availability.") };
      return {
        ok: true,
        nights: nightsFromCalendarDays(res.data.days),
        minNightsOn: minNightsFromCalendarDays(res.data.days),
        yourPaymentNights: yourPaymentNightsFromCalendarDays(res.data.days),
        rules: res.data.stayRules || null,
      };
    },
    [authToken],
  );

  // Whether the stay [checkIn, checkOut) can be booked at a villa, by the same
  // rules as a booking request. { available: true|false, reason, yourPayment }
  // or, when the server could not answer, { available: null, reason }.
  // yourPayment: nights of the guest's own stay PayPal may still be taking
  // payment for are in the way (#170).
  const checkStayAvailability = useCallback(
    async (villaId, checkIn, checkOut) => {
      const res = await apiFetch(
        `/api/properties/${encodeURIComponent(villaId)}/availability?${new URLSearchParams({
          checkInDate: checkIn,
          checkOutDate: checkOut,
        })}`,
        { token: authToken },
      );
      if (!res.ok) return { available: null, reason: errorOf(res, "Could not check availability.") };
      return { available: res.data.available === true, reason: res.data.reason || null, yourPayment: res.data.yourPayment === true };
    },
    [authToken],
  );

  // The server's price for a stay (POST /api/quotes, PLAN P2-1): { quote } or
  // { error }. The same function prices the booking, so this is what is charged.
  const fetchStayQuote = useCallback(async ({ villaId, checkIn, checkOut, guests }) => {
    const res = await apiFetch("/api/quotes", {
      method: "POST",
      body: { villaId, checkInDate: checkIn, checkOutDate: checkOut, guests },
    });
    if (!res.ok) return { error: errorOf(res, "Could not price this stay.") };
    return { quote: res.data.quote };
  }, []);

  // The stay the guest is looking for, kept while they move between pages.
  const [searchDates, setSearchDates] = useState({ checkIn: "", checkOut: "", guests: 2 });

  const value = useMemo(
    () => ({
      bookings,
      bookingsStatus,
      reloadBookings,
      cancelBooking,
      blockedDates,
      importedDates,
      blockedDatesLoading,
      blockedDatesError,
      toggleDateBlock,
      reloadBlockedDates,
      fetchVillaCalendar,
      checkStayAvailability,
      fetchStayQuote,
      searchDates,
      setSearchDates,
    }),
    [
      bookings,
      bookingsStatus,
      reloadBookings,
      cancelBooking,
      blockedDates,
      importedDates,
      blockedDatesLoading,
      blockedDatesError,
      toggleDateBlock,
      reloadBlockedDates,
      fetchVillaCalendar,
      checkStayAvailability,
      fetchStayQuote,
      searchDates,
    ],
  );
  return <BookingsContext.Provider value={value}>{children}</BookingsContext.Provider>;
};
