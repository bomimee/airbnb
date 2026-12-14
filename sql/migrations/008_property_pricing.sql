-- PLAN P2-1: a villa's prices and guest limit come from `properties` alone.
-- The booking total already used properties.price_per_night and the guest
-- limit properties.capacity, but the host screens edited
-- villa_configs.config.price and .capacity, which were copied into
-- properties once and never again (#11, the P2-1 todo test).
--
-- Adds the cleaning fee and the tax rate, until now fixed in server.js
-- (50 USD and 12%), and the currency prices are set in (USD only, CLAUDE.md
-- invariant 8). Existing villas get those same values, so no price changes.
--
-- No existing value is changed. Where villa_configs shows the host another
-- price or guest limit than the one charged and enforced, the runner logs the
-- villa: the host checks it in the new pricing form, which shows and edits
-- the properties values. Bookings keep their stored totals (invariant 5).
--
-- Adds only; the previous code keeps working with it.

ALTER TABLE properties ADD COLUMN cleaning_fee NUMERIC(10,2) NOT NULL DEFAULT 50.00;
ALTER TABLE properties ADD COLUMN tax_rate NUMERIC(5,4) NOT NULL DEFAULT 0.1200;
ALTER TABLE properties ADD COLUMN currency CHAR(3) NOT NULL DEFAULT 'USD';

-- Only the new columns are constrained. A check on price_per_night or
-- capacity would also stop the copy the server makes on every boot
-- (INSERT ... ON CONFLICT DO NOTHING checks before the conflict), and so the
-- server, for one villa whose old config holds a negative price. The API
-- checks both (lib/validation.js), the server books no villa priced below
-- 1 USD, and such rows are logged below.
ALTER TABLE properties ADD CONSTRAINT properties_prices CHECK (
  cleaning_fee >= 0
  AND tax_rate >= 0 AND tax_rate < 1
  AND currency = 'USD'
);

DO $$
DECLARE
  differing TEXT;
  invalid TEXT;
BEGIN
  SELECT string_agg(format('%s (%s USD a night, %s guests)', villa_id, price_per_night, capacity), '; ' ORDER BY villa_id)
    INTO invalid
    FROM properties
   WHERE price_per_night < 1 OR capacity < 1;
  IF invalid IS NOT NULL THEN
    RAISE NOTICE 'villas with a price below 1 USD or a guest limit below 1, not bookable until fixed in the pricing form: %', invalid;
  END IF;

  SELECT string_agg(
           format('%s (charged %s USD for %s guests; host screen showed %s USD for %s guests)',
                  p.villa_id, p.price_per_night, p.capacity,
                  COALESCE(c.config->>'price', '-'), COALESCE(c.config->>'capacity', '-')),
           '; ' ORDER BY p.villa_id)
    INTO differing
    FROM properties p
    JOIN villa_configs c ON c.villa_id = p.villa_id
   -- CASE, not AND: PostgreSQL does not promise to check the pattern before
   -- the cast, and a config value that is not a number must not stop this.
   WHERE (c.config ? 'price'
          AND CASE WHEN (c.config->>'price') ~ '^-?[0-9]{1,8}(\.[0-9]+)?$'
                   THEN (c.config->>'price')::numeric <> p.price_per_night
                   ELSE TRUE END)
      OR (c.config ? 'capacity'
          AND CASE WHEN (c.config->>'capacity') ~ '^-?[0-9]{1,6}$'
                   THEN (c.config->>'capacity')::int <> p.capacity
                   ELSE TRUE END);
  IF differing IS NOT NULL THEN
    RAISE NOTICE 'villas whose host screen showed another price or guest limit than the one charged; check them in the pricing form: %', differing;
  END IF;
END $$;
