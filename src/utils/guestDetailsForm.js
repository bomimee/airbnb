import { errorOf } from "../api/client";

// The guest details form (PLAN P4-5, components/GuestDetails.jsx): where it
// starts and how it saves.

// The form's values: saved details, else a start (the account's name and the
// details given last: arrival and requests belong to one booking, so not those).
export const formValuesOf = (details, start = {}) => ({
  leadGuestName: details?.leadGuestName ?? start?.leadGuestName ?? "",
  phone: details?.phone ?? start?.phone ?? "",
  nationality: details?.nationality ?? start?.nationality ?? "",
  arrivalTime: details?.arrivalTime ?? "",
  specialRequests: details?.specialRequests ?? "",
});

// Saves the details of booking `bookingId`, then calls onSaved with them as
// stored. Returns null, or { field, error, code } for the form to show.
export const saveGuestDetails = async (apiRequest, bookingId, details, onSaved) => {
  const res = await apiRequest(`/api/bookings/${bookingId}/guest-details`, { method: "PUT", body: { guestDetails: details } });
  if (res.ok) {
    onSaved(res.data.guestDetails);
    return null;
  }
  return {
    field: res.data?.field ?? null,
    error: errorOf(res, "Your details could not be saved. Please try again."),
    code: res.data?.code ?? null,
  };
};
