-- PLAN P4-5: who is coming, as the guest gives it with a booking.
--
-- booking_guest_details: one row per booking, for the host. The lead guest's
--   name, a phone number in international form (+ and digits, spaces,
--   brackets, dots or dashes; WhatsApp, PLAN D6), their nationality (an ISO
--   3166-1 alpha-2 code, or XK), the expected arrival time ("HH:MM", Bali
--   time; null: not given) and any requests (null: none). Only what the host
--   needs: no passport or ID numbers. The booking's guest gives and changes
--   it; the guest and the hosts read it (server.js). Lengths are characters,
--   as lib/guestDetails.js counts them.
--
-- A new table: existing rows are not changed, and code from before it does not
-- read it.

CREATE TABLE booking_guest_details (
  booking_id BIGINT PRIMARY KEY REFERENCES bookings(id),
  lead_guest_name VARCHAR(100) NOT NULL CHECK (char_length(btrim(lead_guest_name)) >= 1),
  phone VARCHAR(30) NOT NULL CHECK (phone ~ '^\+[0-9][0-9 ().-]*$'),
  nationality VARCHAR(2) NOT NULL CHECK (nationality ~ '^[A-Z]{2}$'),
  arrival_time VARCHAR(5) CHECK (arrival_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  special_requests VARCHAR(1000) CHECK (special_requests IS NULL OR char_length(btrim(special_requests)) >= 1),
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);
