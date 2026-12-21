// The addresses of the site's pages (PLAN P4-1, routes in App.jsx).

export const villaPath = (villaId) => `/villas/${encodeURIComponent(villaId)}`;

// The stay a booking calendar opens on, as its query string (no "?"):
// checkIn and checkOut together, and the guest count.
export const stayQuery = ({ checkIn, checkOut, guests } = {}) => {
  const query = new URLSearchParams();
  if (checkIn && checkOut) {
    query.set("checkIn", checkIn);
    query.set("checkOut", checkOut);
  }
  if (guests) query.set("guests", String(guests));
  return query.toString();
};

// A villa's booking calendar, with the stay the guest has in mind when there
// is one, so the link opens on it (BookingEngine reads it back).
export const bookingCalendarPath = (villaId, stay) => {
  const search = stayQuery(stay);
  return `${villaPath(villaId)}/book${search ? `?${search}` : ""}`;
};

export const checkoutPath = (bookingId) => `/checkout/${encodeURIComponent(bookingId)}`;

export const bookingPath = (bookingNumber) => `/bookings/${encodeURIComponent(bookingNumber)}`;

// Finding a booking without signing in (PLAN P4-2), with its number filled in
// when known.
export const findBookingPath = (bookingNumber) =>
  `/bookings/find${bookingNumber ? `?${new URLSearchParams({ number: bookingNumber })}` : ""}`;

// Where an emailed booking link opens (the server writes the same address,
// with the link's token after "#").
export const bookingAccessPath = "/bookings/access";

// Where the link that confirms an email address opens (PLAN P4-7; the server
// writes the same address, with the link's token after "#").
export const verifyEmailPath = "/verify-email";

// Choosing a new password (PLAN P5-3): with the emailed link's token after
// "#" (the server writes the same address), or without one to ask for a link.
export const resetPasswordPath = "/reset-password";
