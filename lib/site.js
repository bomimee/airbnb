// Who runs the site and the villas (owner, 2026-12-22): the terms and the
// privacy policy name them (PLAN P6-4).
export const OPERATOR_NAME = "HCK Partners group";
export const SITE_NAME = "Sentilow Bali";
// The date the terms and privacy policy were last changed: change it with them.
export const POLICIES_UPDATED = "2026-12-24";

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

// The footer's phone number and its Instagram and Facebook links (#128), which
// the host gives with the contact email; empty ones are not shown. The API
// checks them (lib/validation.js), and the host's form says so before saving.
//
// A phone number is written as guests should read it: digits, spaces and
// - ( ) ., a + only first, with 6 to 15 digits (the most a number has).
export const CONTACT_PHONE_MAX_LENGTH = 30;
const PHONE_CHARACTERS = /^\+?[0-9 ().-]+$/;
export const isContactPhone = (value) => {
  if (value.length > CONTACT_PHONE_MAX_LENGTH || !PHONE_CHARACTERS.test(value)) return false;
  const digits = value.replace(/[^0-9]/g, "").length;
  return digits >= 6 && digits <= 15;
};

// A link is an https address on one of its site's own hosts (not, say,
// Facebook's l.facebook.com, which sends visitors on to other sites), written
// in plain ASCII as a browser's address bar copies it. It starts "https://"
// as written: the database checks that, and the URL parser would also take
// "HTTPS://" or "https:instagram.com".
export const SOCIAL_URL_MAX_LENGTH = 300;
export const SOCIAL_SITES = {
  instagramUrl: { name: "Instagram", hosts: ["instagram.com", "www.instagram.com"] },
  facebookUrl: {
    name: "Facebook",
    hosts: ["facebook.com", "www.facebook.com", "m.facebook.com", "fb.com", "www.fb.com", "fb.me"],
  },
};
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;
export const isSocialUrl = (field, value) => {
  if (value.length > SOCIAL_URL_MAX_LENGTH || !PRINTABLE_ASCII.test(value) || !value.startsWith("https://")) return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
  return SOCIAL_SITES[field].hosts.includes(url.hostname.toLowerCase());
};

// The account an Instagram address opens, as guests know it ("@villasentilow"):
// the footer names it (#181). Null when the address is not an account's page.
export const instagramHandle = (url) => {
  if (!isSocialUrl("instagramUrl", url)) return null;
  const name = new URL(url).pathname.match(/^\/([A-Za-z0-9._]{1,30})\/?$/)?.[1];
  return name ? `@${name}` : null;
};

// The phone number as a tel: link: its digits, with the + if it has one.
export const telHref = (phone) => `tel:${phone.trim().startsWith("+") ? "+" : ""}${phone.replace(/[^0-9]/g, "")}`;
