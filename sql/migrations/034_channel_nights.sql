-- PLAN #138: other channels' nights, kept after the sync lets them go. A
-- channel calendar sync (lib/channelSync.js) keeps only the nights from
-- yesterday on as blocks, so the nights of other channels that have passed
-- were lost, and the revenue report (P7-2) could not count them. Each sync
-- now writes the passed nights its calendar blocked here, one row a night,
-- and the report reads them.
--
-- channel_nights
--   villa_id      the villa
--   night         the night (a stay is [check-in, check-out))
--   source        the calendar, as availability_blocks.source ('ical:<id>').
--                 No foreign key: a night stays here after the host removes
--                 the calendar, as it was sold all the same
--   external_uid  the channel's event UID, for looking a night up
--   recorded_at   when a sync first wrote it
--
-- external_calendars.nights_recorded_from: the first night from which every
-- night that calendar blocked is in channel_nights (yesterday, at its first
-- sync after this file). NULL until then: the report treats earlier nights
-- of a villa with such a calendar as unknown.
--
-- Additive: a new table and a new column, NULL in every existing row. No
-- existing row changes, and code from before this file does not read them.

CREATE TABLE channel_nights (
  villa_id TEXT NOT NULL,
  night DATE NOT NULL,
  source TEXT NOT NULL CHECK (source ~ '^ical:[1-9][0-9]*$'),
  external_uid TEXT CHECK (length(external_uid) BETWEEN 1 AND 255),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (villa_id, night, source)
);

ALTER TABLE external_calendars ADD COLUMN nights_recorded_from DATE;
