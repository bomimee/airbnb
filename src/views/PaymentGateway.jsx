import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { useAuth, useBookings, useVillas } from "../context/contexts";
import { errorOf } from "../api/client";
import { bookingCalendarPath, bookingPath, checkoutPath } from "../utils/paths";
import { cancellationPolicyLines, discountLabel, taxPercent } from "../utils/villaHelpers";
import { MIN_MINUTES_LEFT_TO_PAY } from "../../lib/holds.js";
import { newMessagesNote } from "../../lib/messages.js";
import { CheckCircle, ChevronLeft, Clock, CreditCard, Info, Mail, Pencil } from "lucide-react";
import { GuestDetailsForm, GuestDetailsSummary } from "../components/GuestDetails";
import { ApproxTotal } from "../components/ApproxPrice";
import { formValuesOf, saveGuestDetails } from "../utils/guestDetailsForm";

// Checkout with PayPal (PLAN P3-3), at /checkout/:bookingId (P4-1).
//   1. The booking calendar has held the dates (POST /api/bookings); this page
//      reads the hold back (GET /api/bookings/:id), so a reload or the back
//      button opens it again. The total is the hold's, which is what PayPal
//      charges; the breakdown is the hold's quote, shown only when it adds up
//      to that total. The cancellation policy is the one the hold keeps (P4-2,
//      #71), not the villa's current one.
//   2. The PayPal buttons: createOrder asks for the stay again (the same hold,
//      or a fresh one when it is about to end) and has the server make the
//      order; the guest approves it in the PayPal window.
//   3. onApprove has the server capture it. Only the server's answer confirms
//      the booking; the buttons are locked while it works (#25).
// Before the buttons, the guest says who is coming (PLAN P4-5), saved with the
// hold (a fresh hold made here keeps them). Card details are entered at
// PayPal, never here.

const SDK_SCRIPT_ID = "paypal-js-sdk";

// How long a capture, or a check of one, waits for the server's answer (#149).
// Without a limit, a connection lost without a reset would keep the page
// waiting for good. The server's longest usual answer is under a minute (a few
// PayPal calls of at most 10 seconds each, a fresh access token, lock waits of
// up to 8); one that takes longer is no worse off for being given up: giving
// up is no answer (status 0), so the guest is asked to check the payment,
// never to pay again, and the check finds what the server did.
const ANSWER_WAIT_MS = 60_000;
const answerWait = () => (typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(ANSWER_WAIT_MS) : undefined);

// A hold's stored cancellation terms (P4-2), as compared when the stay is
// held again: the first night's charge counts only under a policy that keeps it.
const termsKey = (terms) =>
  JSON.stringify({
    policy: terms?.policy ?? null,
    firstNightAmount: terms?.policy?.tiers?.some((tier) => tier.keepFirstNight) ? terms.firstNightAmount : null,
  });

// Loads the PayPal JS SDK once for this client id.
const loadPayPal = (clientId, currency) =>
  new Promise((resolve, reject) => {
    if (window.paypal?.Buttons) {
      resolve(window.paypal);
      return;
    }
    let script = document.getElementById(SDK_SCRIPT_ID);
    if (!script) {
      script = document.createElement("script");
      script.id = SDK_SCRIPT_ID;
      script.src =
        "https://www.paypal.com/sdk/js?components=buttons&intent=capture" +
        `&client-id=${encodeURIComponent(clientId)}&currency=${encodeURIComponent(currency)}`;
      script.async = true;
      document.head.appendChild(script);
    }
    script.addEventListener("load", () =>
      window.paypal?.Buttons ? resolve(window.paypal) : reject(new Error("PayPal did not load")),
    );
    script.addEventListener("error", () => {
      script.remove();
      reject(new Error("PayPal could not be loaded"));
    });
  });

const money = (value) =>
  `$${Number(value).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const countdown = (seconds) => {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

const pageStyle = { padding: "40px 24px 100px" };
const cardHeading = {
  display: "flex",
  alignItems: "center",
  gap: "8px",
  marginBottom: "20px",
  borderBottom: "1px solid var(--gray-200)",
  paddingBottom: "12px",
};
const noteStyle = { color: "var(--gray-500)", fontSize: "14.5px", lineHeight: "1.6" };
const errorStyle = {
  color: "#b42318",
  background: "#fef3f2",
  border: "1px solid #fecdca",
  borderRadius: "8px",
  padding: "10px 12px",
  fontSize: "14px",
  lineHeight: "1.5",
};

const NOT_FOUND = "We could not find this booking. It may belong to another account.";

// A payment sent to PayPal whose outcome this page has not heard yet, kept
// for the booking (sessionStorage) so a reload asks about it instead of
// offering to pay again.
const unsettledKey = (bookingId) => `sentilow_unsettled_payment_${bookingId}`;
const readUnsettled = (bookingId) => {
  try {
    return JSON.parse(sessionStorage.getItem(unsettledKey(bookingId)) || "null")?.orderId || null;
  } catch {
    return null;
  }
};
// Answers that end the page's payment for good with nothing taken, though the
// page shows them as a failure: the payment is let go of, so a reload offers
// to pay again instead of asking about it (#146).
const NOTHING_TAKEN = ["PAYMENT_NOT_COMPLETED", "HOLD_EXPIRED", "BOOKING_CANCELLED", "DATES_TAKEN"];

export default function PaymentGateway() {
  const { bookingId: routeBookingId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { apiRequest, currentUser, isHost } = useAuth();
  const { bookings, reloadBookings, fetchStayQuote } = useBookings();
  const { villaConfigs } = useVillas();
  // navigate changes with every address; the PayPal buttons must not be
  // rebuilt (and the open PayPal window lost) when this page's address does.
  const navigateRef = useRef(navigate);
  useEffect(() => {
    navigateRef.current = navigate;
  }, [navigate]);
  // The hold's quote, when the calendar just made it.
  const givenBreakdown = location.state?.priceBreakdown ?? null;

  // loading → missing | closed | confirmed | off | ready → paying → confirmed | processing | uncertain | failed
  // (unavailable: the dates could not be held again; uncertain → checking → as paying)
  const [phase, setPhase] = useState("loading");
  const [paypalConfig, setPaypalConfig] = useState(null);
  const [booking, setBooking] = useState(null);
  const [quote, setQuote] = useState(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [holdSeenAt, setHoldSeenAt] = useState(() => Date.now());

  const bookingRef = useRef(null);
  // When the hold in bookingRef was received (Date.now()), to count down its
  // hold_seconds_left without trusting this device's clock against the server's.
  const holdSeenRef = useRef(0);
  const lastOrderRef = useRef(null);
  // createOrder stopped with its reason on screen: PayPal's onError, which
  // follows, adds nothing to it.
  const explainedRef = useRef(false);
  const buttonsRef = useRef(null);
  const containerRef = useRef(null);

  // `seenAt`: when the server's answer arrived, which its hold_seconds_left
  // counts from.
  // A hold this page made (requestHold): the signed-in user's own.
  const [madeHere, setMadeHere] = useState(null);
  // Who is coming (PLAN P4-5), as saved with the hold. Kept apart from the
  // booking, which a capture's answer replaces.
  const [guestDetails, setGuestDetails] = useState(null);
  const guestDetailsRef = useRef(null);
  const [editingDetails, setEditingDetails] = useState(false);
  // Where the form starts when the hold has none: the details given last, or
  // the account's name. Undefined until loaded.
  const [detailsStart, setDetailsStart] = useState(undefined);

  const keepGuestDetails = useCallback((details) => {
    guestDetailsRef.current = details;
    setGuestDetails(details);
  }, []);

  const showHold = useCallback(
    (held, breakdown, seenAt = Date.now()) => {
      bookingRef.current = held;
      holdSeenRef.current = seenAt;
      setBooking(held);
      setQuote(breakdown);
      setHoldSeenAt(seenAt);
      keepGuestDetails(held.guest_details ?? null);
    },
    [keepGuestDetails],
  );

  // Asks the server to hold the stay on screen again (the same hold while it
  // has time left, or a fresh one). Returns the booking, or null with the
  // reason shown. A fresh hold takes this page's address.
  const requestHold = useCallback(async () => {
    const current = bookingRef.current;
    const res = await apiRequest("/api/bookings", {
      method: "POST",
      body: {
        villaId: current.villa_id,
        checkInDate: current.check_in_date,
        checkOutDate: current.check_out_date,
        guests: current.guests,
        // A fresh hold keeps who is coming.
        ...(guestDetailsRef.current ? { guestDetails: guestDetailsRef.current } : {}),
      },
    });
    if (!res.ok) {
      setMessage(errorOf(res, "These dates could not be held."));
      setPhase("unavailable");
      return null;
    }
    // In the shape GET /api/bookings/:id gives: with the policy it keeps.
    const held = {
      ...res.data.booking,
      cancellation_policy: res.data.cancellationPolicy ?? null,
      cancellation_terms: res.data.cancellationTerms ?? null,
      guest_details: res.data.guestDetails ?? null,
    };
    showHold(held, res.data.priceBreakdown);
    setMadeHere(String(held.id));
    if (String(held.id) !== String(current.id)) {
      navigateRef.current(checkoutPath(held.id), { replace: true });
    }
    return held;
  }, [apiRequest, showHold]);

  // The booking in the address, then the payment settings and the breakdown.
  // Skipped when this page has just moved to a hold it made itself.
  useEffect(() => {
    if (bookingRef.current && String(bookingRef.current.id) === routeBookingId) return undefined;
    let stale = false;
    (async () => {
      const res = await apiRequest(`/api/bookings/${encodeURIComponent(routeBookingId)}`);
      const seenAt = Date.now();
      if (stale) return;
      if (!res.ok) {
        setMessage(res.status === 0 || res.status >= 500 ? errorOf(res, "Could not load this booking.") : NOT_FOUND);
        setPhase("missing");
        return;
      }
      const found = res.data.booking;
      if (["confirmed", "completed"].includes(found.booking_status)) {
        showHold(found, null, seenAt);
        setPhase("confirmed");
        return;
      }
      // Cancelled: nothing to pay here. Whether money was taken (a capture
      // that finished after the hold ended is refunded) is not known here, so
      // nothing is said about a charge.
      if (found.booking_status !== "pending") {
        showHold(found, null, seenAt);
        setPhase("closed");
        return;
      }
      const config = await apiRequest("/api/payments/config");
      if (stale) return;
      if (!config.ok || !config.data.paypal) {
        showHold(found, null, seenAt);
        setPhase("off");
        return;
      }
      // The breakdown is shown only when it adds up to the hold's total: the
      // one the hold kept (P4-2), else one priced again for holds from before.
      const fits = (breakdown) => breakdown && Number(breakdown.totalAmount) === Number(found.total_amount);
      let breakdown = [found.price_breakdown, givenBreakdown].find(fits) ?? null;
      if (!breakdown) {
        const priced = await fetchStayQuote({
          villaId: found.villa_id,
          checkIn: found.check_in_date,
          checkOut: found.check_out_date,
          guests: found.guests,
        });
        if (stale) return;
        breakdown = fits(priced.quote) ? priced.quote : null;
      }
      setPaypalConfig(config.data.paypal);
      showHold(found, breakdown, seenAt);
      setError("");
      // A payment this browser sent for the booking and never heard back
      // about: check it before offering to pay again.
      const unsettled = readUnsettled(found.id);
      // An order of a booking shown before is not this one's (#145 review).
      lastOrderRef.current = unsettled;
      if (unsettled) {
        setMessage("We have not had an answer about your last payment for this booking yet.");
        setPhase("uncertain");
        return;
      }
      setPhase("ready");
    })();
    return () => {
      stale = true;
    };
  }, [routeBookingId, givenBreakdown, apiRequest, fetchStayQuote, showHold]);

  // The hold countdown.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const refreshMyBookings = useCallback(() => {
    void reloadBookings();
  }, [reloadBookings]);

  // A host sees everyone's bookings but pays only for their own: the page
  // waits for the host's list to say whose this booking is, loading the list
  // again once when the booking is not in it yet.
  const shownBookingId = booking?.id;
  const listed = shownBookingId ? bookings.find((b) => String(b.id) === String(shownBookingId)) : null;
  const madeByMe = shownBookingId != null && madeHere === String(shownBookingId);
  const [hostListReloadedFor, setHostListReloadedFor] = useState(null);
  const hostWaitsForList =
    isHost && Boolean(shownBookingId) && !listed && !madeByMe && hostListReloadedFor !== shownBookingId;
  useEffect(() => {
    if (!hostWaitsForList) return;
    Promise.resolve()
      .then(reloadBookings)
      .then(() => setHostListReloadedFor(shownBookingId));
  }, [hostWaitsForList, reloadBookings, shownBookingId]);

  // Remembers a payment whose outcome is open (see readUnsettled), and lets
  // go of it once the booking is paid or the payment was declined.
  useEffect(() => {
    if (!shownBookingId) return;
    if (["processing", "uncertain", "paying", "checking"].includes(phase) && lastOrderRef.current) {
      sessionStorage.setItem(unsettledKey(shownBookingId), JSON.stringify({ orderId: lastOrderRef.current }));
    } else if (["confirmed", "ready", "closed"].includes(phase)) {
      sessionStorage.removeItem(unsettledKey(shownBookingId));
    }
  }, [phase, shownBookingId]);

  // A capture call of an earlier order of the booking (another tab's) has had
  // no answer yet, and PayPal may still take that money (#162): the page
  // checks that order (Check the payment) instead of letting the guest pay
  // again. Without one, it watches the booking.
  const checkEarlierPayment = useCallback((orderId) => {
    lastOrderRef.current = orderId ?? null;
    setMessage("We have not had an answer about an earlier payment for this booking yet.");
    setPhase(orderId ? "uncertain" : "processing");
  }, []);

  // What the server answered to a capture of `orderId`. An answer about an
  // order the page has moved on from (a new order since) is not about this
  // payment, and changes nothing (#145).
  const settle = useCallback(
    (res, actions, orderId) => {
      if (orderId !== lastOrderRef.current) return undefined;
      const { status, data } = res;
      if (status === 200) {
        setBooking(data.booking);
        setPhase("confirmed");
        refreshMyBookings();
        return undefined;
      }
      if (status === 202) {
        setBooking(data.booking);
        setMessage(data.message);
        setPhase("processing");
        return undefined;
      }
      // PayPal could not use the payment method. In PayPal's window, PayPal
      // asks for another one; asked again from this page (Check the payment,
      // the processing poll), the guest pays again, and the new order lets
      // them choose (#146).
      if (data.code === "PAYMENT_METHOD_DECLINED") {
        setError(data.error);
        setPhase("ready");
        return actions ? actions.restart() : undefined;
      }
      if (data.code === "ALREADY_PAID") {
        setPhase("confirmed");
        refreshMyBookings();
        return undefined;
      }
      // No clear answer (PayPal or the server failed midway): the money may
      // have been taken, so the guest checks instead of paying again.
      if (status >= 500 || status === 0) {
        setMessage(data.error || "We could not get an answer about this payment.");
        setPhase("uncertain");
        return undefined;
      }
      if (data.code === "PAYMENT_BEING_CHECKED") {
        checkEarlierPayment(data.orderId);
        return undefined;
      }
      if (data.code === "PAYMENT_IN_PROGRESS") {
        setMessage(data.error);
        setPhase("processing");
        return undefined;
      }
      if (["PAYMENT_DECLINED", "ORDER_NOT_APPROVED"].includes(data.code)) {
        setError(data.error);
        setPhase("ready");
        return undefined;
      }
      // HOLD_EXPIRED, BOOKING_CANCELLED, NOT_CONFIRMED (refunded), anything else.
      if (NOTHING_TAKEN.includes(data.code)) sessionStorage.removeItem(unsettledKey(bookingRef.current.id));
      setMessage(data.error || "The payment could not be completed.");
      setPhase("failed");
      return undefined;
    },
    [refreshMyBookings, checkEarlierPayment],
  );

  const capture = useCallback(
    (orderId) =>
      apiRequest(`/api/bookings/${bookingRef.current.id}/paypal-capture`, {
        method: "POST",
        body: { orderId },
        signal: answerWait(),
      }),
    [apiRequest],
  );

  // The guest's details, saved with the hold on screen. A hold that ended or
  // was let go meanwhile (another tab held other dates) is asked for again
  // with them, as the PayPal button would have: the fresh hold keeps them.
  const saveDetails = useCallback(
    async (details) => {
      const failure = await saveGuestDetails(apiRequest, bookingRef.current.id, details, (saved) => {
        bookingRef.current = { ...bookingRef.current, guest_details: saved };
        keepGuestDetails(saved);
        setEditingDetails(false);
      });
      if (failure?.code !== "HOLD_NOT_LIVE") return failure;
      guestDetailsRef.current = details;
      // On failure requestHold says why (the dates were taken meanwhile).
      if (await requestHold()) setEditingDetails(false);
      return null;
    },
    [apiRequest, keepGuestDetails, requestHold],
  );

  // The PayPal buttons, rendered once the stay is held and the guest has said
  // who is coming.
  const hasHold = Boolean(booking);
  const detailsGiven = Boolean(guestDetails);
  useEffect(() => {
    if (!paypalConfig || !hasHold || !detailsGiven || buttonsRef.current) return undefined;
    let disposed = false;
    loadPayPal(paypalConfig.clientId, paypalConfig.currency)
      .then((paypal) => {
        if (disposed || !containerRef.current) return;
        const buttons = paypal.Buttons({
          style: { layout: "vertical", shape: "rect", label: "pay" },
          createOrder: async () => {
            setError("");
            explainedRef.current = false;
            const stop = (reason) => {
              explainedRef.current = true;
              return new Error(reason);
            };
            // The hold on screen is paid as it is while it has time left: its
            // total was fixed when it was made, whatever the host has changed
            // since (invariant 5). Only a hold about to end is asked for again
            // (which extends it once, P1-8); that prices the stay anew, so a
            // different total stops here, shown, before PayPal opens.
            const shown = bookingRef.current;
            // Holds the stay again; null (reason shown) when it cannot be held
            // or its total is not the one on screen.
            const holdAgain = async () => {
              const held = await requestHold();
              if (held && shown && Number(held.total_amount) !== Number(shown.total_amount)) {
                setError(
                  `The price of this stay is now ${money(held.total_amount)} (it was ${money(shown.total_amount)}). ` +
                    "Please check the summary, then press the PayPal button again to pay the new price.",
                );
                return null;
              }
              // A new hold keeps the villa's policy of now, which the host may
              // have changed (#71): shown before paying under it. Compared as
              // stored, not as dated for display (a date passing is no change).
              if (held && shown && termsKey(held.cancellation_terms) !== termsKey(shown.cancellation_terms)) {
                setError(
                  "The cancellation policy of this stay has changed. " +
                    "Please check it in the summary, then press the PayPal button again.",
                );
                return null;
              }
              return held;
            };
            const orderFor = (held) => apiRequest(`/api/bookings/${held.id}/paypal-order`, { method: "POST", body: {} });
            const secondsLeft = shown
              ? shown.hold_seconds_left - (Date.now() - holdSeenRef.current) / 1000
              : 0;
            let held = secondsLeft > MIN_MINUTES_LEFT_TO_PAY * 60 + 30 ? shown : await holdAgain();
            if (!held) throw stop("hold");
            let res = await orderFor(held);
            // The hold on screen was cancelled meanwhile (another stay asked
            // for in another tab, the host) or is ending sooner than counted
            // here: hold the stay again, on the same terms as above.
            if (held === shown && ["NOT_PAYABLE", "HOLD_ENDING"].includes(res.data.code)) {
              held = await holdAgain();
              if (!held) throw stop("hold");
              res = await orderFor(held);
            }
            // Another channel has taken one of the nights (#147): no hold of
            // them can be paid.
            if (res.data.code === "DATES_TAKEN") {
              setMessage(res.data.error);
              setPhase("unavailable");
              throw stop(res.data.code);
            }
            if (res.data.code === "PAYMENT_BEING_CHECKED") {
              checkEarlierPayment(res.data.orderId);
              throw stop(res.data.code);
            }
            // The booking is watched, not an order this page made before
            // (#162 review): that one may be approved and still uncaptured.
            if (res.data.code === "PAYMENT_IN_PROGRESS") {
              lastOrderRef.current = null;
              setMessage(res.data.error);
              setPhase("processing");
              throw stop(res.data.code);
            }
            if (!res.ok) {
              setError(res.data.error || "The payment could not be started.");
              throw stop(res.data.code || "order");
            }
            lastOrderRef.current = res.data.orderId;
            return res.data.orderId;
          },
          onApprove: async (data, actions) => {
            setPhase("paying");
            lastOrderRef.current = data.orderID;
            return settle(await capture(data.orderID), actions, data.orderID);
          },
          onCancel: () => setError("Payment cancelled. Your dates stay held until the timer runs out."),
          onError: () => {
            if (explainedRef.current) {
              explainedRef.current = false;
              return;
            }
            setError((current) => current || "PayPal ran into a problem. Please try again in a moment.");
          },
        });
        buttonsRef.current = buttons;
        return buttons.render(containerRef.current);
      })
      .catch(() => {
        if (!disposed) setError("PayPal could not be loaded. Please check your connection and reload the page.");
      });
    return () => {
      disposed = true;
      buttonsRef.current?.close?.();
      buttonsRef.current = null;
    };
  }, [paypalConfig, hasHold, detailsGiven, requestHold, apiRequest, capture, settle, checkEarlierPayment]);

  // Where the details form starts when the hold has none yet.
  const needsDetailsStart = phase === "ready" && hasHold && !detailsGiven && detailsStart === undefined;
  useEffect(() => {
    if (!needsDetailsStart) return undefined;
    let stale = false;
    apiRequest("/api/account/guest-details").then((res) => {
      if (stale) return;
      const last = res.ok ? res.data.guestDetails : null;
      setDetailsStart({ leadGuestName: last?.leadGuestName ?? currentUser?.name ?? "", phone: last?.phone, nationality: last?.nationality });
    });
    return () => {
      stale = true;
    };
  }, [needsDetailsStart, apiRequest, currentUser]);

  // While PayPal finishes a pending capture: ask the server to check the
  // capture again (it asks PayPal), or, without an order at hand, the booking.
  const bookingId = booking?.id;
  useEffect(() => {
    if (phase !== "processing" || !bookingId) return undefined;
    let tries = 0;
    let stopped = false;
    let timer;
    const check = async () => {
      tries += 1;
      if (lastOrderRef.current) {
        const orderId = lastOrderRef.current;
        const checked = await capture(orderId);
        if (stopped) return;
        if (checked.status !== 202 && checked.data.code !== "PAYMENT_IN_PROGRESS") {
          settle(checked, null, orderId);
          return;
        }
        if (tries >= 24) {
          // What the booking is now says what the payment can still do: a
          // hold that ended is never promised a confirmation (#140).
          const current = checked.data.booking;
          if (current?.booking_status === "confirmed") {
            setBooking(current);
            setPhase("confirmed");
            refreshMyBookings();
            return;
          }
          const holdOn = current?.booking_status === "pending" && current.hold_seconds_left > 0;
          if (checked.data.code === "UNDER_REVIEW") setMessage(checked.data.message);
          else
            setMessage(
              holdOn
                ? "PayPal is still processing the payment. If it completes while your dates are held, your booking is confirmed; anything taken after that is refunded in full. Check My Bookings later."
                : "PayPal has not finished with this payment yet. It can no longer confirm this booking: if PayPal took the money, it is refunded in full. Check My Bookings later.",
            );
          setPhase("failed");
        }
        return;
      }
      const res = await apiRequest(`/api/bookings/${bookingId}`, { signal: answerWait() });
      if (stopped) return;
      if (res.ok && res.data.booking.booking_status === "confirmed") {
        setBooking(res.data.booking);
        setPhase("confirmed");
        refreshMyBookings();
      } else if (res.ok && res.data.booking.booking_status === "cancelled") {
        setMessage("PayPal did not complete the payment in time. Any amount taken is refunded in full.");
        setPhase("failed");
      } else if (tries >= 24) {
        setMessage("PayPal is still processing the payment. We will confirm the booking as soon as it completes; check My Bookings later.");
        setPhase("failed");
      }
    };
    // Each check goes 5 seconds after the one before has its answer, never
    // while it waits: the server asks PayPal for each (#145).
    const checkThenWait = async () => {
      try {
        await check();
      } finally {
        if (!stopped) timer = setTimeout(checkThenWait, 5000);
      }
    };
    timer = setTimeout(checkThenWait, 5000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [phase, bookingId, apiRequest, capture, settle, refreshMyBookings]);

  // Asks about the payment again. Its own phase: the PayPal buttons stay
  // hidden while the answer is awaited (#141).
  const checkAgain = async () => {
    setPhase("checking");
    const orderId = lastOrderRef.current;
    settle(await capture(orderId), null, orderId);
  };

  const holdAgain = async () => {
    setError("");
    if (await requestHold()) setPhase("ready");
  };

  const centered = { padding: "80px 24px", textAlign: "center" };

  if (phase === "loading" || !booking || hostWaitsForList) {
    return (
      <div className="container" style={centered}>
        {phase === "missing" ? (
          <>
            <p style={{ marginBottom: "24px" }}>{message}</p>
            <Link className="btn btn-primary" to="/account">
              Go to my bookings
            </Link>
          </>
        ) : (
          <p>Loading your booking…</p>
        )}
      </div>
    );
  }

  const villaName = villaConfigs[booking.villa_id]?.name || "Villa";
  const backToCalendar = () =>
    navigate(
      bookingCalendarPath(booking.villa_id, {
        checkIn: booking.check_in_date,
        checkOut: booking.check_out_date,
        guests: booking.guests,
      }),
    );

  // A host opening a guest's booking sees it, but only its guest pays for it
  // (the server refuses anyone else's order, but a host could hold the dates).
  const someoneElses = isHost && !madeByMe && listed?.userEmail !== currentUser?.email;

  if (phase === "confirmed" || phase === "closed" || someoneElses) {
    const confirmed = phase === "confirmed";
    return (
      <div className="container animate-fade-in" style={pageStyle}>
        <div className="card" style={{ maxWidth: "520px", margin: "0 auto", padding: "40px", textAlign: "center" }}>
          {confirmed && <CheckCircle size={48} style={{ color: "var(--secondary)", marginBottom: "16px" }} />}
          <h2 style={{ fontSize: "24px", marginBottom: "12px" }}>
            {confirmed ? "Booking confirmed" : phase === "closed" ? "This booking was cancelled" : "A guest's booking"}
          </h2>
          <p style={noteStyle}>
            {villaName}, {booking.check_in_date} to {booking.check_out_date}
            <br />
            Booking number <strong>{booking.booking_number}</strong>
            {confirmed && <> · Paid {money(booking.total_amount)} with PayPal</>}
          </p>
          {phase === "closed" && <p style={{ ...noteStyle, marginTop: "12px" }}>It can no longer be paid for.</p>}
          {!confirmed && phase !== "closed" && (
            <p style={{ ...noteStyle, marginTop: "12px" }}>Only the guest who made this booking can pay for it.</p>
          )}
          {/* The host's messages not read yet, from the guest's own list (#92). */}
          {!someoneElses && newMessagesNote(listed?.unreadMessages) && (
            <p style={{ ...noteStyle, marginTop: "12px" }}>
              <Link to={`${bookingPath(booking.booking_number)}#messages`} style={{ color: "#2563EB", fontWeight: 600 }}>
                <Mail size={13} style={{ verticalAlign: "-2px", marginRight: "4px" }} />
                {newMessagesNote(listed.unreadMessages)}
              </Link>
            </p>
          )}
          <div style={{ display: "flex", gap: "12px", justifyContent: "center", flexWrap: "wrap", marginTop: "24px" }}>
            <Link className="btn btn-primary" to={bookingPath(booking.booking_number)}>
              {someoneElses ? "View the booking" : "View my booking"}
            </Link>
            {phase === "closed" && !someoneElses && (
              <button className="btn btn-secondary" onClick={backToCalendar}>
                Choose dates again
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const holdSecondsLeft = booking?.hold_seconds_left != null ? booking.hold_seconds_left - (now - holdSeenAt) / 1000 : null;
  const holdEnded = phase === "ready" && holdSecondsLeft !== null && holdSecondsLeft <= 0;
  // Not while a payment's outcome is open: the guest checks it instead of
  // paying again (#141). Dimmed and out of reach (inert) while one is being
  // taken.
  const showButtons =
    paypalConfig &&
    hasHold &&
    detailsGiven &&
    !["unavailable", "failed", "processing", "uncertain", "checking"].includes(phase) &&
    !holdEnded;
  // Who is coming: asked for while the hold can be paid, shown while it is.
  const showDetails = paypalConfig && hasHold && ["ready", "paying", "checking", "processing", "uncertain"].includes(phase) && !holdEnded;
  const detailsFormOpen = phase === "ready" && (!detailsGiven || editingDetails);

  // While a payment is being taken or its outcome is unknown, the guest stays
  // here: picking dates again would replace this hold, and money already taken
  // for it would then only be refunded (PLAN #50).
  const paymentUnderway = ["paying", "checking", "processing", "uncertain"].includes(phase);
  // A long-stay discount (PLAN P2-3), from the hold's quote.
  const discount = quote?.discount ?? null;

  return (
    <div className="container animate-fade-in" style={pageStyle}>
      {!paymentUnderway && (
        <button
          onClick={backToCalendar}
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
          <ChevronLeft size={20} /> Back to Booking Calendar
        </button>
      )}

      <div className="grid grid-cols-2 gap-4" style={{ alignItems: "start" }}>
        <div className="card" style={{ padding: "32px", width: "100%", maxWidth: "440px", justifySelf: "center" }}>
          <div style={cardHeading}>
            <Info size={20} style={{ color: "var(--secondary)" }} />
            <h3 style={{ fontSize: "18px", fontWeight: "600" }}>
              {phase === "off" ? "Online payment is not available yet" : "Pay securely with PayPal"}
            </h3>
          </div>

          {phase === "off" && (
            <p style={noteStyle}>
              Online payment is not available right now, so this booking cannot be paid for yet. You have not been
              charged. Please check back soon.
            </p>
          )}

          {phase === "unavailable" && (
            <>
              <p style={errorStyle}>{message}</p>
              <button className="btn btn-primary" style={{ marginTop: "16px" }} onClick={backToCalendar}>
                Choose other dates
              </button>
            </>
          )}

          {hasHold && !["unavailable", "failed", "off"].includes(phase) && holdSecondsLeft !== null && !holdEnded && (
            <p style={{ ...noteStyle, display: "flex", alignItems: "center", gap: "6px", marginBottom: "16px" }}>
              <Clock size={16} /> Your dates are held for <strong>{countdown(holdSecondsLeft)}</strong>. You are charged
              only when you confirm in PayPal.
            </p>
          )}

          {holdEnded && (
            <>
              <p style={errorStyle}>Your hold on these dates has ended.</p>
              <button className="btn btn-primary" style={{ marginTop: "16px" }} onClick={holdAgain}>
                Hold these dates again
              </button>
            </>
          )}

          {error && <p style={{ ...errorStyle, marginBottom: "16px" }}>{error}</p>}

          {["paying", "checking"].includes(phase) && (
            <p style={{ ...noteStyle, marginBottom: "16px" }}>Confirming your payment… please keep this page open.</p>
          )}

          {phase === "processing" && <p style={{ ...noteStyle, marginBottom: "16px" }}>{message}</p>}

          {phase === "uncertain" && (
            <>
              <p style={{ ...errorStyle, marginBottom: "16px" }}>
                {message} Please do not pay again: check the payment instead.
              </p>
              <button className="btn btn-primary" onClick={checkAgain}>
                Check the payment
              </button>
            </>
          )}

          {phase === "failed" && (
            <>
              <p style={errorStyle}>{message}</p>
              <button className="btn btn-primary" style={{ marginTop: "16px" }} onClick={backToCalendar}>
                Back to the calendar
              </button>
            </>
          )}

          {showDetails && (
            <div style={{ marginBottom: "20px", paddingBottom: "20px", borderBottom: "1px solid var(--gray-200)" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", marginBottom: "10px" }}>
                <h4 style={{ fontSize: "16px", fontWeight: "600" }}>Who is coming</h4>
                {detailsGiven && !detailsFormOpen && phase === "ready" && (
                  <button
                    className="btn btn-secondary"
                    style={{ padding: "4px 10px", fontSize: "12.5px" }}
                    onClick={() => setEditingDetails(true)}
                  >
                    <Pencil size={12} /> Edit
                  </button>
                )}
              </div>
              {detailsFormOpen ? (
                guestDetails || detailsStart !== undefined ? (
                  <>
                    {!detailsGiven && (
                      <p style={{ ...noteStyle, marginBottom: "12px" }}>
                        So the host can welcome you, tell us who is coming. Then you pay with PayPal.
                      </p>
                    )}
                    <GuestDetailsForm
                      initial={formValuesOf(guestDetails, detailsStart)}
                      submitLabel={detailsGiven ? "Save changes" : "Continue to payment"}
                      onCancel={detailsGiven ? () => setEditingDetails(false) : null}
                      onSave={saveDetails}
                    />
                  </>
                ) : (
                  <p style={noteStyle}>Loading…</p>
                )
              ) : (
                guestDetails && <GuestDetailsSummary details={guestDetails} />
              )}
            </div>
          )}

          {paypalConfig && hasHold && detailsGiven && (
            <div
              ref={containerRef}
              aria-busy={phase === "paying"}
              inert={phase !== "ready"}
              style={{
                display: showButtons ? "block" : "none",
                opacity: phase === "ready" ? 1 : 0.4,
                pointerEvents: phase === "ready" ? "auto" : "none",
              }}
            />
          )}
          {showButtons && (
            <p style={{ ...noteStyle, fontSize: "13px", marginTop: "12px" }}>
              By paying, you agree to our{" "}
              <Link to="/terms" target="_blank" rel="noopener">
                Terms of Service
              </Link>
              , the{" "}
              <Link to="/house-rules" target="_blank" rel="noopener">
                House rules
              </Link>{" "}
              {booking?.cancellation_policy ? "and the cancellation policy in the summary" : "and this booking's cancellation policy"}
              . Read how we handle your details in our{" "}
              <Link to="/privacy" target="_blank" rel="noopener">
                Privacy Policy
              </Link>
              .
            </p>
          )}
        </div>

        <div className="card">
          <div style={cardHeading}>
            <CreditCard size={20} style={{ color: "var(--secondary)" }} />
            <h3 style={{ fontSize: "20px" }}>Booking Summary</h3>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: "16px", fontSize: "14.5px", color: "var(--gray-800)" }}>
            <div className="flex justify-between">
              <span>Villa Selection</span>
              <strong style={{ color: "var(--primary)" }}>{villaName}</strong>
            </div>
            <div className="flex justify-between">
              <span>Dates</span>
              <strong style={{ color: "var(--primary)" }}>
                {booking.check_in_date} to {booking.check_out_date}
              </strong>
            </div>
            <div className="flex justify-between">
              <span>Total Nights</span>
              <strong style={{ color: "var(--primary)" }}>{booking.nights} Nights</strong>
            </div>
            <div className="flex justify-between">
              <span>Guests count</span>
              <strong style={{ color: "var(--primary)" }}>{booking.guests} Guests</strong>
            </div>

            <div style={{ borderTop: "1px solid var(--gray-200)", margin: "10px 0" }} />

            {/* The hold's quote: it adds up to the total below. */}
            {quote && (
              <>
                <div className="flex justify-between">
                  <span>Accommodation Rate</span>
                  <span>{money(quote.nightlyTotal)}</span>
                </div>
                {discount && (
                  <div className="flex justify-between" style={{ color: "#22783e" }}>
                    <span>{discountLabel(discount)}</span>
                    <span>-{money(discount.amount)}</span>
                  </div>
                )}
                <div className="flex justify-between">
                  <span>Cleaning Service Fee</span>
                  <span>{money(quote.cleaningFee)}</span>
                </div>
                <div className="flex justify-between">
                  <span>Tax ({taxPercent(quote.taxRate)}%)</span>
                  <span>{money(quote.serviceTax)}</span>
                </div>

                <div style={{ borderTop: "1px solid var(--gray-200)", margin: "10px 0" }} />
              </>
            )}

            {/* The hold's total: what PayPal charges. */}
            <div className="flex justify-between" style={{ fontSize: "18px", fontWeight: "800", color: "var(--primary)" }}>
              <span>Total (USD)</span>
              <span>{money(booking.total_amount)}</span>
            </div>
            {/* Roughly in the guest's currency, until it is paid (P7-3). */}
            {phase !== "confirmed" && <ApproxTotal usd={booking.total_amount} />}

            {/* The policy this hold keeps: the one the booking is cancelled under. */}
            {booking.cancellation_policy && (
              <div style={{ borderTop: "1px solid var(--gray-200)", paddingTop: "14px", fontSize: "13.5px", color: "var(--gray-600)" }}>
                <strong style={{ display: "block", marginBottom: "6px", color: "var(--gray-800)" }}>Cancellation policy</strong>
                <ul style={{ paddingLeft: "18px", margin: 0, lineHeight: 1.7 }}>
                  {cancellationPolicyLines(booking.cancellation_policy).map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
