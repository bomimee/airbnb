-- PLAN P3-7: PayPal's fee, as PayPal reports it, so the host sees what a
-- refund cost them (the fee PayPal did not give back).
--
-- payments.provider_fee_minor: the fee PayPal took on the capture
--   (seller_receivable_breakdown.paypal_fee), in the payment's minor units.
-- refunds.provider_fee_returned_minor: the part of that fee PayPal gave back
--   with the refund (seller_payable_breakdown.paypal_fee), in minor units.
--
-- NULL means not known: rows from before this, or PayPal did not say. Existing
-- rows get NULL; no other value changes.

ALTER TABLE payments ADD COLUMN provider_fee_minor BIGINT CHECK (provider_fee_minor >= 0);
ALTER TABLE refunds ADD COLUMN provider_fee_returned_minor BIGINT CHECK (provider_fee_returned_minor >= 0);
