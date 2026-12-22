-- PLAN P6-4: settings for the whole site that the host edits in the host
-- screen, for the policy pages.
--
-- site_settings: one row.
--   contact_email  where guests write to the operator: the footer, the privacy
--                  policy and the terms show it. Until P6-4 the host's screen
--                  kept it in that browser only, so every visitor saw the
--                  default below; it stays that until the host saves another.
--   house_rules    the house rules page, one rule per item (a JSON array of
--                  strings), the same for every villa. It starts with the one
--                  rule the footer gave.
--
-- No existing rows change.

CREATE TABLE site_settings (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  contact_email TEXT NOT NULL DEFAULT 'contact@sentilowbali.com' CHECK (char_length(contact_email) BETWEEN 3 AND 254),
  house_rules JSONB NOT NULL DEFAULT '["No smoking inside the villas."]'::jsonb CHECK (jsonb_typeof(house_rules) = 'array'),
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

INSERT INTO site_settings DEFAULT VALUES;
