-- PLAN P1-3: a host block covers a range of nights [start_date, end_date), the
-- same half-open convention as bookings (CLAUDE.md invariant 2) and as iCal
-- all-day events (P1-7). Until now a block was one row per night (block_date).
--
-- Existing rows keep their meaning: the one-night block on block_date becomes
-- the range [block_date, block_date + 1). block_date stays (forward-only) but the
-- app no longer reads or writes it, so it becomes nullable and new rows leave it
-- NULL.
--
-- Not compatible with code from before P1-3: its toggle writes only block_date
-- and now fails on start_date NOT NULL, and its reads see NULL for new ranges.
-- Deploy the new code together with this migration.
--
-- Before applying to a shared database, rows that would make this fail (the
-- CHECK below cannot hold for them; expected: none):
--   SELECT id, villa_id, block_date::text FROM availability_blocks
--   WHERE block_date IS NULL OR NOT isfinite(block_date);

ALTER TABLE availability_blocks ADD COLUMN start_date DATE;
ALTER TABLE availability_blocks ADD COLUMN end_date DATE;

UPDATE availability_blocks SET start_date = block_date, end_date = block_date + 1;

ALTER TABLE availability_blocks ALTER COLUMN start_date SET NOT NULL;
ALTER TABLE availability_blocks ALTER COLUMN end_date SET NOT NULL;
ALTER TABLE availability_blocks ALTER COLUMN block_date DROP NOT NULL;
ALTER TABLE availability_blocks
  ADD CONSTRAINT availability_blocks_nights_check CHECK (start_date < end_date);

CREATE INDEX availability_blocks_villa_nights_idx ON availability_blocks (villa_id, start_date, end_date);
