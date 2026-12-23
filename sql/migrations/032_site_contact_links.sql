-- PLAN #128: the footer's phone number and its Instagram and Facebook links,
-- which the host edits with the contact email (site_settings, migration 031).
-- Until now the footer showed a phone number written into the code that the
-- owner had not confirmed, and links to "#". They start empty, and the footer
-- shows none of them until the host gives them.
--
--   contact_phone  as guests should read it: digits, spaces and + - ( ) .
--                  (the API checks the form, lib/validation.js)
--   instagram_url  https addresses of the villas' pages on Instagram and
--   facebook_url   Facebook (the API checks the site)
--
-- Columns are added with defaults: no existing value changes, and code from
-- before this file reads and saves the settings as before.

ALTER TABLE site_settings
  ADD COLUMN contact_phone TEXT NOT NULL DEFAULT '' CHECK (char_length(contact_phone) <= 30),
  ADD COLUMN instagram_url TEXT NOT NULL DEFAULT ''
    CHECK (instagram_url = '' OR (instagram_url LIKE 'https://%' AND char_length(instagram_url) <= 300)),
  ADD COLUMN facebook_url TEXT NOT NULL DEFAULT ''
    CHECK (facebook_url = '' OR (facebook_url LIKE 'https://%' AND char_length(facebook_url) <= 300));
