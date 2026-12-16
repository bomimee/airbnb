-- PLAN P3-6 review: a booking whose policy keeps the first night also keeps
-- that night's charge. Without it the booking could not be cancelled:
-- lib/cancellation.js refuses to guess it.
--
-- A P3-1 server running on a database where 015 is applied would make such
-- bookings: it copies the villa's new policy but knows no first_night_amount.
-- With this check its holds fail instead (sql/migrations/README.md: stop the
-- P3-1 server before applying 015 and 016).
--
-- Before applying, this lists the bookings that break the check (none, unless
-- a P3-1 server ran after 015 was applied):
--   SELECT id, booking_number FROM bookings
--    WHERE first_night_amount IS NULL
--      AND cancellation_policy @> '{"tiers": [{"keepFirstNight": true}]}'::jsonb;

ALTER TABLE bookings ADD CONSTRAINT bookings_first_night_known
  CHECK (first_night_amount IS NOT NULL
         OR cancellation_policy IS NULL
         OR NOT cancellation_policy @> '{"tiers": [{"keepFirstNight": true}]}'::jsonb);
