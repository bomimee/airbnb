-- PLAN P2-6, D13 (owner decision 2026-12-14): listings like the villa on other
-- channels, kept by the host to compare prices. The host types each listing's
-- link, specs and prices; the server never opens the link. Amounts are USD
-- (the host converts), discounts are fractions like properties' (0.1 is 10%).
--
-- weekend_price NULL: Friday and Saturday nights at the weekday price.
-- cleaning_fee NULL: not recorded (left out of the comparison). checked_on: the
-- day the host read the prices.
--
-- A new table only; nothing else changes.

CREATE TABLE competitor_listings (
  id BIGSERIAL PRIMARY KEY,
  villa_id TEXT NOT NULL,
  url TEXT NOT NULL CHECK (length(url) BETWEEN 1 AND 2000 AND url ~* '^https?://'),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  bedrooms INT NOT NULL CHECK (bedrooms BETWEEN 1 AND 20),
  baths NUMERIC(3,1) CHECK (baths IS NULL OR (baths > 0 AND baths <= 20)),
  max_guests INT CHECK (max_guests IS NULL OR max_guests BETWEEN 1 AND 100),
  private_pool BOOLEAN,
  area TEXT NOT NULL DEFAULT '' CHECK (length(area) <= 60),
  weekday_price NUMERIC(10,2) NOT NULL CHECK (weekday_price >= 1),
  weekend_price NUMERIC(10,2) CHECK (weekend_price IS NULL OR weekend_price >= 1),
  weekly_discount NUMERIC(5,4) NOT NULL DEFAULT 0 CHECK (weekly_discount >= 0 AND weekly_discount < 1),
  monthly_discount NUMERIC(5,4) NOT NULL DEFAULT 0 CHECK (monthly_discount >= 0 AND monthly_discount < 1),
  cleaning_fee NUMERIC(10,2) CHECK (cleaning_fee IS NULL OR cleaning_fee >= 0),
  checked_on DATE NOT NULL,
  note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (villa_id, url)
);
