-- PLAN P3-2: cancelling a paid booking refunds it through its payment.
--
-- bookings.payment_status gains 'partially_refunded': part of what was paid
--   came back (a policy refund of less than everything). The old check is found
--   by what it checks, not by name: databases the old boot code built may name
--   it differently (sql/migrations/README.md).
-- refunds.kind: 'cancellation' (a cancelled booking's refund, one per booking)
--   joins 'unconfirmed_payment' (P3-3), and 'external' records a refund made
--   in PayPal itself, matched to our payment by its capture.
-- refunds.attempt: how many times the host retried a refund PayPal refused.
--   The request id of a try is refund-<id> for the first and refund-<id>-r<n>
--   after: a refused request is answered again with the same refusal, while a
--   try that got no answer is sent again with its own id, so it is refunded
--   once.
--
-- Existing rows keep their values. Before applying, this lists any booking
-- whose payment_status the new check would refuse (none expected):
--   SELECT id, payment_status FROM bookings
--    WHERE payment_status NOT IN ('pending', 'paid', 'failed', 'refunded', 'partially_refunded');

DO $$
DECLARE
  old_check record;
BEGIN
  FOR old_check IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'bookings'::regclass AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%payment_status%'
  LOOP
    EXECUTE format('ALTER TABLE bookings DROP CONSTRAINT %I', old_check.conname);
  END LOOP;
END $$;

ALTER TABLE bookings ADD CONSTRAINT bookings_payment_status_known
  CHECK (payment_status IN ('pending', 'paid', 'failed', 'refunded', 'partially_refunded'));

ALTER TABLE refunds ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0);
ALTER TABLE refunds ADD CONSTRAINT refunds_kind_known
  CHECK (kind IN ('unconfirmed_payment', 'cancellation', 'external'));

CREATE UNIQUE INDEX refunds_one_cancellation_per_booking ON refunds (booking_id) WHERE kind = 'cancellation';
