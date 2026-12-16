-- PLAN P3-6 (D3, owner 2026-12-16): cancelling 7 to 13 days before check-in
-- gives back everything but the first night, instead of half.
--
-- bookings.first_night_amount: what the guest paid for the first night, as the
--   quote showed it (lib/pricing.js firstNightCharge), kept with the booking
--   like its total (CLAUDE.md invariant 5). A policy tier with
--   "keepFirstNight": true keeps it. Existing bookings stay NULL: none of their
--   policies keeps the first night.
-- properties.cancellation_policy: new villas get the new default. Villas still
--   on the P3-1 default (half from 7 days) move to it; a villa with any other
--   policy keeps its own.
--
-- No booking or payment row changes: each booking keeps the policy it was
-- made under.

ALTER TABLE bookings ADD COLUMN first_night_amount NUMERIC(10, 2)
  CHECK (first_night_amount IS NULL OR (first_night_amount >= 0 AND first_night_amount <= total_amount));

ALTER TABLE properties ALTER COLUMN cancellation_policy
  SET DEFAULT '{"tiers": [{"daysBefore": 14, "refundRate": 1}, {"daysBefore": 7, "refundRate": 1, "keepFirstNight": true}]}'::jsonb;

UPDATE properties
   SET cancellation_policy = '{"tiers": [{"daysBefore": 14, "refundRate": 1}, {"daysBefore": 7, "refundRate": 1, "keepFirstNight": true}]}'::jsonb
 WHERE cancellation_policy = '{"tiers": [{"daysBefore": 14, "refundRate": 1}, {"daysBefore": 7, "refundRate": 0.5}]}'::jsonb;
