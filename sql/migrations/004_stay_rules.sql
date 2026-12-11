-- PLAN P1-5: each villa's stay rules. Booking creation, the availability
-- endpoint and the public calendar read them through lib/stayRules.js, so the
-- calendar offers only stays that a booking accepts.
--
--   min_nights, max_nights   how long a stay may be
--   booking_window_months    how far ahead: a stay must check out on or before
--                            today (Bali) plus this many months
--
-- The defaults are the PLAN's assumption D10 (1 to 30 nights, 18 months) and
-- every existing villa gets them. P2-1 lets the host change them; until then
-- the owner does it with SQL, e.g.
--   UPDATE properties SET max_nights = 60 WHERE villa_id = 'sunrise';
-- max_nights is capped at 365: a stay is priced night by night.
-- Guests are limited by the existing properties.capacity.
--
-- Only adds columns with defaults: code from before P1-5 keeps working.

ALTER TABLE properties ADD COLUMN min_nights INT NOT NULL DEFAULT 1;
ALTER TABLE properties ADD COLUMN max_nights INT NOT NULL DEFAULT 30;
ALTER TABLE properties ADD COLUMN booking_window_months INT NOT NULL DEFAULT 18;

ALTER TABLE properties ADD CONSTRAINT properties_stay_rules CHECK (
  min_nights >= 1
  AND max_nights >= min_nights
  AND max_nights <= 365
  AND booking_window_months BETWEEN 1 AND 36
);
