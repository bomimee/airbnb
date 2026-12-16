-- PLAN P3-1: cancellation policies.
--
-- properties.cancellation_policy: the villa's policy for new bookings,
--   {"tiers": [{"daysBefore": 14, "refundRate": 1}, ...]}: cancelling at least
--   daysBefore days before check-in gives refundRate of the amount paid back,
--   the first tier that applies counting, and nothing after the last one
--   (lib/cancellation.js checks the rest). Every villa starts with the default
--   of D3: everything back up to 14 days before check-in, half up to 7 days.
-- bookings.cancellation_policy: the villa's policy when the booking was made,
--   kept with it (CLAUDE.md invariant 5). Existing bookings keep NULL: they
--   were made while the code refunded everything more than 7 days ahead and
--   half 2 to 7 days ahead, and the server applies that to them.
--
-- New columns only: no existing booking or payment row changes. Existing
-- villas get the default. Nothing to check in existing data first.

ALTER TABLE properties ADD COLUMN cancellation_policy JSONB NOT NULL
  DEFAULT '{"tiers": [{"daysBefore": 14, "refundRate": 1}, {"daysBefore": 7, "refundRate": 0.5}]}'::jsonb
  CHECK (jsonb_typeof(cancellation_policy -> 'tiers') IS NOT DISTINCT FROM 'array');

ALTER TABLE bookings ADD COLUMN cancellation_policy JSONB
  CHECK (cancellation_policy IS NULL OR jsonb_typeof(cancellation_policy -> 'tiers') IS NOT DISTINCT FROM 'array');
