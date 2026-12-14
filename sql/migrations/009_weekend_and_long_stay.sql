-- PLAN P2-3: a weekend price and long-stay discounts, set by the host in the
-- pricing form (PUT /api/properties/:villaId) and read by quotes and bookings
-- (lib/pricing.js).
--
-- weekend_price: the price of a Friday or Saturday night. NULL (every villa,
-- after this file) means weekends cost the base price.
-- weekly_discount, monthly_discount: the fraction taken off the nights of a
-- stay of at least 7 or 28 nights (0.1 = 10%). 0 (every villa, after this
-- file) means no discount.
--
-- So no price changes until the host sets them, and bookings keep their stored
-- totals (invariant 5). Adds only; the previous code keeps working with it.
-- The boot copy of villa_configs into properties inserts rows without these
-- columns, which get the defaults and pass the check.

ALTER TABLE properties ADD COLUMN weekend_price NUMERIC(10,2);
ALTER TABLE properties ADD COLUMN weekly_discount NUMERIC(5,4) NOT NULL DEFAULT 0;
ALTER TABLE properties ADD COLUMN monthly_discount NUMERIC(5,4) NOT NULL DEFAULT 0;

ALTER TABLE properties ADD CONSTRAINT properties_weekend_and_discounts CHECK (
  (weekend_price IS NULL OR weekend_price >= 1)
  AND weekly_discount >= 0 AND weekly_discount < 1
  AND monthly_discount >= 0 AND monthly_discount < 1
);
