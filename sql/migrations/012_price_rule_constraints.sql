-- PLAN P2-8 (#65): two price rules of a villa never share a day, a rule costs
-- at least 1 USD a night, and its dates are from year 1 on. The server has
-- checked this under a lock since P2-2; from here the database refuses it too,
-- also for a write that skips the lock. A rule covers its start and end day
-- (lib/pricing.js nightlyRate), so its days are compared as '[]'.
--
-- No row is changed. Rules already breaking this stop the file, with the
-- villas, rule ids and dates named: fix them in the host pricing screen (move
-- the later rule's start a day on, set the price, or remove the rule), then run
-- the migrations again. Check before applying (read only):
--   SELECT a.villa_id, a.id, a.start_date, a.end_date, b.id, b.start_date, b.end_date
--   FROM date_pricing a JOIN date_pricing b ON b.villa_id = a.villa_id AND b.id > a.id
--    AND daterange(a.start_date, a.end_date, '[]') && daterange(b.start_date, b.end_date, '[]');
--   SELECT id, villa_id, start_date, end_date, price_per_night FROM date_pricing
--   WHERE price_per_night < 1 OR start_date < DATE '0001-01-01';
-- Adds only; the previous code keeps working with it.

DO $$
DECLARE
  shared TEXT;
  invalid TEXT;
BEGIN
  SELECT string_agg(
           format('%s #%s (%s ~ %s) and #%s (%s ~ %s)', a.villa_id, a.id, a.start_date, a.end_date, b.id, b.start_date, b.end_date),
           '; ' ORDER BY a.villa_id, a.start_date, a.id, b.id)
    INTO shared
    FROM date_pricing a
    JOIN date_pricing b ON b.villa_id = a.villa_id AND b.id > a.id
     AND daterange(a.start_date, a.end_date, '[]') && daterange(b.start_date, b.end_date, '[]');
  SELECT string_agg(
           format('%s #%s (%s ~ %s at %s)', villa_id, id, start_date, end_date, price_per_night),
           '; ' ORDER BY villa_id, start_date, id)
    INTO invalid
    FROM date_pricing
   WHERE price_per_night < 1 OR start_date < DATE '0001-01-01';
  IF shared IS NOT NULL OR invalid IS NOT NULL THEN
    RAISE EXCEPTION 'fix these price rules in the host pricing screen first: %',
      concat_ws(' | ', 'sharing a day: ' || shared, 'under 1 USD or before year 1: ' || invalid);
  END IF;
END $$;

-- btree_gist (003) lets villa_id take part in the gist index.
ALTER TABLE date_pricing
  ADD CONSTRAINT date_pricing_one_rule_a_day
    EXCLUDE USING gist (villa_id WITH =, daterange(start_date, end_date, '[]') WITH &&),
  ADD CONSTRAINT date_pricing_price_min CHECK (price_per_night >= 1),
  ADD CONSTRAINT date_pricing_from_year_1 CHECK (start_date >= DATE '0001-01-01');
