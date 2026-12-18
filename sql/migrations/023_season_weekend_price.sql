-- PLAN P2-9: a season at a fixed price may price its Friday and Saturday
-- nights apart (the villa's weekend nights, lib/pricing.js WEEKEND_NIGHTS).
--
-- price_seasons.weekend_price: the season's price for those nights, in USD.
--   NULL: the season's price_per_night prices every night, as before.
--   Only a fixed-price season has one; a percentage season already follows the
--   villa's weekend price.
--
-- Existing seasons get NULL, so every night keeps its price; no other value
-- changes. Bookings keep the amount they were made for (invariant 5).

ALTER TABLE price_seasons ADD COLUMN weekend_price NUMERIC(10, 2)
  CONSTRAINT price_seasons_weekend_price CHECK (weekend_price IS NULL OR (weekend_price >= 1 AND price_per_night IS NOT NULL));
