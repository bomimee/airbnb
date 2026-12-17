-- PLAN P3-2 (review): a retried refund remembers what it already took off.
--
-- refunds.deducted_external_minor: when the host retries a refund PayPal
--   refused, the server sends what is still owed: the refund less what was
--   refunded in PayPal's dashboard since it was queued ('external' rows that
--   succeeded). amount_minor becomes that, and this column how much of those
--   it took off, so a later retry takes off only what was refunded at the
--   provider after it. What the refund owed when queued is
--   amount_minor + deducted_external_minor.
--
-- Existing rows get 0: nothing was taken off before this.

ALTER TABLE refunds ADD COLUMN deducted_external_minor BIGINT NOT NULL DEFAULT 0 CHECK (deducted_external_minor >= 0);
