-- PLAN P1-8: limits on payment holds and sign-ups (#41, owner default D9).
--
-- bookings.hold_extended: a guest who asks again for nights of their own
-- recent hold gets that hold's end time, not a new one, except once per run of
-- holds when too little time is left to pay. This records that the one
-- extension was used. Existing rows: false.
--
-- rate_limit_events: one row per counted action (e.g. an account created from
-- an IP address), so a limit holds across restarts and server instances. The
-- app deletes rows older than its longest window.
--
-- Adds only; the previous code keeps working with it.

ALTER TABLE bookings ADD COLUMN hold_extended BOOLEAN NOT NULL DEFAULT FALSE;

-- Holds a guest made in the last hour, and their recent holds on a villa.
CREATE INDEX bookings_guest_created_idx ON bookings (guest_id, created_at);
CREATE INDEX bookings_guest_villa_hold_idx ON bookings (guest_id, villa_id, hold_expires_at);

CREATE TABLE rate_limit_events (
  id BIGSERIAL PRIMARY KEY,
  bucket TEXT NOT NULL CHECK (bucket ~ '^[a-z][a-z0-9-]{0,39}$'),
  subject TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX rate_limit_events_lookup_idx ON rate_limit_events (bucket, subject, created_at);
CREATE INDEX rate_limit_events_created_idx ON rate_limit_events (created_at);
