-- PLAN P3-4: every change of a booking's status is checked and recorded.
--
-- booking_events: one row when a booking is made and one per change of its
--   booking_status: from_status (NULL when made), to_status, actor (who:
--   'guest:<id>', 'host:<id>', 'admin:<id>', 'system', 'paypal'; 'unknown'
--   when the code did not say), reason (why, e.g. 'hold_lapsed') and when.
--   The server names the actor and reason for its transaction with
--   set_config('sentilow.actor', ..., true) and 'sentilow.reason'.
-- A trigger writes the rows, so no path that changes a status can skip them,
--   and refuses a change the state machine does not allow (lib/bookingStatus.js):
--   pending -> confirmed or cancelled, confirmed -> completed or cancelled.
--   completed and cancelled are final. A refused change fails its statement
--   (check_violation, constraint booking_status_transition).
--
-- Existing bookings get no rows: their history before this is not known.
-- The P3-2 server makes only the changes above, so it keeps working while
-- this is applied (its changes are recorded with actor 'unknown').

CREATE TABLE booking_events (
  id BIGSERIAL PRIMARY KEY,
  booking_id BIGINT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  from_status VARCHAR(20),
  to_status VARCHAR(20) NOT NULL,
  actor TEXT NOT NULL,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX booking_events_booking ON booking_events (booking_id, id);

CREATE FUNCTION record_booking_status() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  previous TEXT := CASE WHEN TG_OP = 'UPDATE' THEN OLD.booking_status END;
BEGIN
  IF TG_OP = 'UPDATE' AND NOT (
       (previous = 'pending' AND NEW.booking_status IN ('confirmed', 'cancelled'))
    OR (previous = 'confirmed' AND NEW.booking_status IN ('completed', 'cancelled'))
  ) THEN
    RAISE EXCEPTION 'booking % cannot go from % to %', NEW.id, previous, NEW.booking_status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'booking_status_transition';
  END IF;
  INSERT INTO booking_events (booking_id, from_status, to_status, actor, reason)
  VALUES (
    NEW.id,
    previous,
    NEW.booking_status,
    COALESCE(NULLIF(current_setting('sentilow.actor', true), ''), 'unknown'),
    NULLIF(current_setting('sentilow.reason', true), '')
  );
  RETURN NULL;
END
$$;

CREATE TRIGGER bookings_status_recorded_when_made
  AFTER INSERT ON bookings
  FOR EACH ROW EXECUTE FUNCTION record_booking_status();

CREATE TRIGGER bookings_status_checked_and_recorded
  AFTER UPDATE OF booking_status ON bookings
  FOR EACH ROW WHEN (OLD.booking_status IS DISTINCT FROM NEW.booking_status)
  EXECUTE FUNCTION record_booking_status();
