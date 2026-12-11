-- PLAN P1-4: the database itself refuses two active bookings on the same night
-- of a villa (CLAUDE.md invariant 1), and a pending booking becomes a payment
-- hold that expires (hold_expires_at).
--
-- Active means pending or confirmed. The constraint cannot read the clock, so
-- it also counts a pending booking whose hold has expired; the app cancels such
-- rows (under the villa lock) before it books or blocks that villa's nights.
--
-- Existing pending bookings were made without a hold, and nothing can pay for
-- them (no payment provider since P0-5). Each gets the hold it would have had,
-- created_at + 15 minutes (the hold length when this was written). Those already
-- past it, or with no created_at, become cancelled; the runner logs which ones.
-- No row is deleted. A cancelled one that has a payment row in any status is
-- logged again with its provider and reference: a lost webhook leaves that row
-- 'pending' although the money may have been taken, so the owner checks each
-- in the provider's dashboard.
--
-- Stops, rolled back with nothing changed, when:
--   * a pending booking has a succeeded payment: money was taken for a booking
--     that never confirmed. The owner decides whether to confirm or refund it,
--     not this file;
--   * an active booking ends before it starts;
--   * two bookings that stay active would share a night.
-- To check a shared database before applying (stale pending rows in the last
-- query are cancelled first and do not count):
--   SELECT b.booking_number, p.provider, p.provider_reference, p.status, p.amount
--     FROM bookings b JOIN payments p ON p.booking_id = b.id
--    WHERE b.booking_status = 'pending';
--   SELECT booking_number FROM bookings
--    WHERE booking_status IN ('pending', 'confirmed') AND check_out_date < check_in_date;
--   SELECT a.booking_number, a.booking_status, b.booking_number, b.booking_status, a.villa_id
--     FROM bookings a JOIN bookings b ON b.villa_id = a.villa_id AND b.id > a.id
--    WHERE a.booking_status IN ('pending', 'confirmed') AND b.booking_status IN ('pending', 'confirmed')
--      AND a.check_in_date < b.check_out_date AND b.check_in_date < a.check_out_date;

CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE bookings ADD COLUMN hold_expires_at TIMESTAMP WITH TIME ZONE;

DO $$
DECLARE
  paid TEXT;
BEGIN
  SELECT string_agg(DISTINCT b.booking_number, ', ') INTO paid
    FROM bookings b JOIN payments p ON p.booking_id = b.id
   WHERE b.booking_status = 'pending' AND p.status = 'succeeded';
  IF paid IS NOT NULL THEN
    RAISE EXCEPTION 'pending bookings with a succeeded payment: %', paid
      USING HINT = 'Money was taken for bookings that never confirmed. The owner must confirm or refund them before this migration can run.';
  END IF;
END $$;

UPDATE bookings SET hold_expires_at = created_at + INTERVAL '15 minutes'
 WHERE booking_status = 'pending';

DO $$
DECLARE
  n INT;
  numbers TEXT;
  attempts TEXT;
BEGIN
  WITH expired AS (
    UPDATE bookings SET booking_status = 'cancelled', updated_at = NOW()
     WHERE booking_status = 'pending' AND (hold_expires_at IS NULL OR hold_expires_at <= NOW())
    RETURNING id, booking_number
  )
  SELECT count(*),
         string_agg(booking_number, ', ' ORDER BY id),
         (SELECT string_agg(format('%s (%s %s %s)', e.booking_number, p.provider,
                                   coalesce(p.provider_reference, 'no reference'), p.status),
                            ', ' ORDER BY e.id, p.id)
            FROM expired e JOIN payments p ON p.booking_id = e.id)
    INTO n, numbers, attempts
    FROM expired;
  IF n > 0 THEN
    RAISE NOTICE 'cancelled % pending % whose hold had expired: %',
      n, CASE WHEN n = 1 THEN 'booking' ELSE 'bookings' END, numbers;
  END IF;
  IF attempts IS NOT NULL THEN
    RAISE NOTICE 'payment attempts on those bookings; check in each provider''s dashboard that no money was taken: %', attempts;
  END IF;
END $$;

DO $$
DECLARE
  problem TEXT;
BEGIN
  SELECT string_agg(booking_number, ', ' ORDER BY id) INTO problem
    FROM bookings
   WHERE booking_status IN ('pending', 'confirmed') AND check_out_date < check_in_date;
  IF problem IS NOT NULL THEN
    RAISE EXCEPTION 'active bookings with check-out before check-in: %', problem
      USING HINT = 'The owner must correct or cancel them before this migration can run.';
  END IF;

  SELECT string_agg(
           format('%s (%s %s %s..%s) and %s (%s %s %s..%s)',
                  a.booking_number, a.villa_id, a.booking_status, a.check_in_date, a.check_out_date,
                  b.booking_number, b.villa_id, b.booking_status, b.check_in_date, b.check_out_date),
           '; ' ORDER BY a.id, b.id) INTO problem
    FROM bookings a JOIN bookings b ON b.villa_id = a.villa_id AND b.id > a.id
   WHERE a.booking_status IN ('pending', 'confirmed') AND b.booking_status IN ('pending', 'confirmed')
     AND a.check_in_date < b.check_out_date AND b.check_in_date < a.check_out_date;
  IF problem IS NOT NULL THEN
    RAISE EXCEPTION 'active bookings share a night: %', problem
      USING HINT = 'If one of them is a pending booking made in the last 15 minutes, its hold may still lapse: run the migration again later. Otherwise a double booking exists, and the owner must decide which stays before this migration can run.';
  END IF;
END $$;

ALTER TABLE bookings ADD CONSTRAINT bookings_no_shared_nights
  EXCLUDE USING gist (villa_id WITH =, daterange(check_in_date, check_out_date, '[)') WITH &&)
  WHERE (booking_status IN ('pending', 'confirmed'));
