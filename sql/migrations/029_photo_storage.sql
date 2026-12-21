-- PLAN P5-4: villa photos move out of the database to Cloudinary (the owner's
-- choice). A photo's image_url becomes its https address on Cloudinary; the
-- database no longer stores the photo itself.
--
-- property_photos.storage_key: the photo's id on Cloudinary (its public_id,
--   "<folder>/<24 hex characters>"), so removing the photo here also removes it
--   there. NULL for photos stored as before (data URLs, until the owner runs
--   scripts/move-photos-to-storage.mjs, and addresses elsewhere). One row per
--   stored photo.
--
-- Existing rows keep their values.

ALTER TABLE property_photos
  ADD COLUMN storage_key TEXT
  CHECK (storage_key IS NULL OR storage_key ~ '^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*$');

CREATE UNIQUE INDEX property_photos_storage_key ON property_photos (storage_key) WHERE storage_key IS NOT NULL;
