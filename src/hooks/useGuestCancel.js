import { useState } from "react";
import { useAuth, useBookings } from "../context/contexts";

// A guest cancelling their own booking (P3-1, P3-2), from My bookings or from
// the booking's page (#130), shown by CancelBookingDialog.
//
// `start(booking)` asks the server what cancelling would refund and shows it.
// `confirm()` cancels for exactly that refund: if it has changed meanwhile
// (the day turned over in Bali), nothing is cancelled and the new refund is
// shown to confirm again. Otherwise `onDone(message, result, booking)` gets
// what to tell the guest, with the server's answer (cancelBooking's) and the
// booking it was for ({ id, bookingNumber }); it may return a promise, of the
// page showing the booking as it is now.
// `busy`: from "Yes, cancel" until then, during which no other cancel starts.
export default function useGuestCancel(onDone) {
  const { apiRequest } = useAuth();
  const { cancelBooking } = useBookings();
  // { id, bookingNumber, preview, changed }, preview null while it loads.
  const [cancelling, setCancelling] = useState(null);
  const [busy, setBusy] = useState(false);

  const start = async (booking) => {
    if (busy) return;
    setCancelling({ id: booking.id, bookingNumber: booking.bookingNumber, preview: null });
    const result = await apiRequest(`/api/bookings/${booking.id}/cancellation-preview`);
    const preview = result.ok
      ? result.data
      : { canCancel: false, reason: result.data.error || "We could not check this booking. Please try again." };
    setCancelling((current) => (current?.id === booking.id ? { ...current, preview } : current));
  };

  const keep = () => setCancelling(null);

  const confirm = async () => {
    const current = cancelling;
    if (!current?.preview?.canCancel || busy) return;
    setCancelling(null);
    setBusy(true);
    try {
      const result = await cancelBooking(current.id, current.preview.refundAmount);
      if (result?.code === "REFUND_CHANGED" && result.preview) {
        setCancelling({ ...current, preview: result.preview, changed: true });
        return;
      }
      const message = !result?.ok
        ? result?.error || "The booking could not be cancelled."
        : result.refundMessage
          ? `Your reservation has been cancelled. ${result.refundMessage}`
          : "Your reservation has been successfully cancelled.";
      await onDone(message, result, { id: current.id, bookingNumber: current.bookingNumber });
    } finally {
      setBusy(false);
    }
  };

  return { cancelling, busy, start, keep, confirm };
}
