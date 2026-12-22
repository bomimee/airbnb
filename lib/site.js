// Who runs the site and the villas (owner, 2026-12-22): the terms and the
// privacy policy name them (PLAN P6-4).
export const OPERATOR_NAME = "HCK Partners group";
export const SITE_NAME = "Sentilow Bali";
// The date the terms and privacy policy were last changed: change it with them.
export const POLICIES_UPDATED = "2026-12-22";

// Facts about the villas that the site and its emails both show, so they are
// written once. The two villas share one address (#84, owner 2026-12-18).
export const VILLA_ADDRESS = "Jl. Beraban No.69, Kerobokan Kelod, Kec. Kuta Utara, Kabupaten Badung, Bali 80361, Indonesia";

// Check-in and check-out times, as the footer gives them (PLAN P4-2). How to
// get in, the Wi-Fi and directions are the host's saved replies, sent in the
// booking's conversation (P4-4).
export const STAY_TIMES = { checkInFrom: "3:00 PM", checkOutBy: "11:00 AM" };

// Where guests write to until the host sets another address (PLAN P6-4):
// the default of site_settings.contact_email (migration 031), which the
// footer shows if the settings cannot be loaded.
export const DEFAULT_CONTACT_EMAIL = "contact@sentilowbali.com";

// The house rules the host writes (PLAN P6-4): at most this many, each at
// most this long. The API checks them (lib/validation.js) and the host's form
// says so before saving.
export const HOUSE_RULES_MAX = 30;
export const HOUSE_RULE_MAX_LENGTH = 300;
