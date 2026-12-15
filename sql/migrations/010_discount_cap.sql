-- PLAN P2-3, D12 (owner decision 2026-12-14): the weekly (7+ nights) and
-- monthly (28+ nights) discounts are at most 20%. 009 allowed up to 99.99%.
--
-- No value is changed. A villa already above 20% stops this file with the
-- villas named: lower their discounts in the pricing form, then run the
-- migrations again. Adds only; the previous code keeps working with it.

DO $$
DECLARE
  over TEXT;
BEGIN
  SELECT string_agg(format('%s (weekly %s, monthly %s)', villa_id, weekly_discount, monthly_discount), '; ' ORDER BY villa_id)
    INTO over
    FROM properties
   WHERE weekly_discount > 0.2 OR monthly_discount > 0.2;
  IF over IS NOT NULL THEN
    RAISE EXCEPTION 'villas with a discount above 20%%, lower it in the pricing form first: %', over;
  END IF;
END $$;

ALTER TABLE properties ADD CONSTRAINT properties_discount_cap CHECK (
  weekly_discount <= 0.2 AND monthly_discount <= 0.2
);
