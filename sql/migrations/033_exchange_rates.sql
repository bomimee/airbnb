-- PLAN P7-3: exchange rates for approximate prices. Prices stay set, shown
-- and charged in USD (CLAUDE.md invariant 8); a guest may also see "≈ Rp
-- 3,580,000" next to a USD price, at a recent reference rate. The rates job
-- (lib/jobs.js) fetches the rates and keeps the latest per currency here;
-- GET /api/exchange-rates gives guests the fresh ones. No booking, quote or
-- payment reads this table.
--
--   currency    ISO 4217 code of a currency guests may pick (never USD)
--   per_usd     units of that currency for one US dollar
--   rate_date   the day the provider published the rate for
--   fetched_at  when the job last kept an answer for it (the job asks again
--               a few hours later)
--
-- A new table: no existing row changes, and code from before this file does
-- not read it.

CREATE TABLE exchange_rates (
  currency TEXT PRIMARY KEY CHECK (currency ~ '^[A-Z]{3}$' AND currency <> 'USD'),
  per_usd NUMERIC NOT NULL CHECK (per_usd > 0),
  rate_date DATE NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
