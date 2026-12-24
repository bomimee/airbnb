-- PLAN #91: the host accounts are emailed when a payment needs them
-- (lib/emailOutbox.js runPaymentAttentionEmails), not only shown it on the
-- dashboard: a refund PayPal refused, a PayPal event the site could not
-- settle, a capture call PayPal never answered in a day.
--
-- email_outbox:
--   - kind 'host_payment_attention' joins the kinds (025's list and it);
--   - booking_id may be NULL for that kind only: a dispute names no capture,
--     so its event names no booking, and it is told all the same. Every
--     other kind still names its booking.
--
-- Additive: no existing row changes (every row has a booking and one of the
-- kinds before), and code from before this file never writes the new kind or
-- a NULL booking. Nothing to check before applying.

ALTER TABLE email_outbox DROP CONSTRAINT email_outbox_kind_check;
ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_kind_check CHECK (kind IN (
  'booking_confirmed', 'payment_receipt', 'host_new_booking',
  'booking_cancelled', 'host_booking_cancelled', 'refund_sent', 'pre_arrival',
  'message_to_guest', 'message_to_host', 'host_payment_attention'
));

ALTER TABLE email_outbox ALTER COLUMN booking_id DROP NOT NULL;
ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_booking_named
  CHECK (booking_id IS NOT NULL OR kind = 'host_payment_attention');
