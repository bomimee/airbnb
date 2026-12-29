-- PLAN #112: property_photos keeps the address of each photo, never the photo
-- itself (a data URL). Photos held here made every page load carry them all
-- (62 MB); since P5-4 the host's photos go to Cloudinary, and the ones held
-- here before were moved there with `npm run move-photos` (2026-12-29).
--
-- Before applying: SELECT count(*) FROM property_photos WHERE image_url ~* '^\s*data:';
-- must be 0. If a photo is still held here, this migration stops and changes
-- nothing.
--
-- No existing row changes. Code from before this file adds photos by their
-- address too; only its boot copy of a villa found in villa_configs alone
-- could be refused (a villa already in properties is not copied).

DO $$
DECLARE
  held BIGINT;
BEGIN
  SELECT count(*) INTO held FROM property_photos WHERE image_url ~* '^\s*data:';
  IF held > 0 THEN
    RAISE EXCEPTION '% photo(s) are still held in property_photos as data URLs (PLAN #112). Move them to Cloudinary with npm run move-photos -- --apply, or remove on the host screen the ones it cannot move, then migrate again. Find them with: SELECT id, property_id, length(image_url) FROM property_photos WHERE image_url ~* ''^\s*data:''; Nothing was changed.', held;
  END IF;
END $$;

ALTER TABLE property_photos ADD CONSTRAINT property_photos_address_only
  CHECK (image_url !~* '^\s*data:');
