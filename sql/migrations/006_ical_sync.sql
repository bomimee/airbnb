-- PLAN P1-7: the villa's calendar is shared with other channels (Airbnb,
-- Booking.com, ...) through iCal, both ways.
--
-- availability_blocks.source tells a host's own block ('manual': every row
-- before this file) from one imported from the external_calendars row <id>
-- ('ical:<id>'). external_uid is the imported event's UID; manual blocks have
-- none. An imported block is another channel's booking: the host's unblock
-- leaves it, and the next sync removes it once the channel drops the event.
--
-- ical_exports.token is the secret in the villa's export URL
-- (/ical/<villaId>/<token>.ics), made when the host first opens the channel
-- settings; the host can replace it. Its own table, not a properties column:
-- public routes return whole properties rows (SELECT *).
--
-- Additive: code from before P1-7 inserts blocks without these columns, gets
-- 'manual', and treats every block as manual, as it did. No existing row can
-- break the new constraints (they all become 'manual' with no UID).

ALTER TABLE availability_blocks ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE availability_blocks ADD COLUMN external_uid TEXT;
ALTER TABLE availability_blocks
  ADD CONSTRAINT availability_blocks_source_check CHECK (
    (source = 'manual' AND external_uid IS NULL)
    OR (source ~ '^ical:[1-9][0-9]*$' AND external_uid IS NOT NULL
        AND length(external_uid) BETWEEN 1 AND 255)
  );

-- One row per imported event and range: a sync applied twice cannot double it.
CREATE UNIQUE INDEX availability_blocks_imported_event_idx
  ON availability_blocks (source, external_uid, start_date, end_date)
  WHERE source <> 'manual';

CREATE TABLE external_calendars (
  id BIGSERIAL PRIMARY KEY,
  villa_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  url TEXT NOT NULL CHECK (length(url) BETWEEN 1 AND 2000),
  -- When the feed last applied was fetched (the database clock), NULL before
  -- the first successful sync. last_error: the latest failure, cleared by a
  -- successful sync.
  last_synced_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (villa_id, url)
);

CREATE TABLE ical_exports (
  villa_id TEXT PRIMARY KEY,
  token TEXT NOT NULL UNIQUE CHECK (token ~ '^[A-Za-z0-9_-]{32}$'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
