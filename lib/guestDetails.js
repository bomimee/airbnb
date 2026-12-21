// Who is coming (PLAN P4-5): the details a guest gives with a booking, for the
// host. Only what the host needs to welcome them: the lead guest's name, a
// phone number (WhatsApp, PLAN D6), their nationality, when they expect to
// arrive and any requests. No passport or ID numbers. Pure; server.js and
// db.js do the rest, and none of it is written to the logs.
import { characters, cleanText } from "./messages.js";

// Characters, as the database counts them (VARCHAR lengths, 026).
export const LEAD_GUEST_NAME_MAX = 100;
export const PHONE_MAX = 30;
export const SPECIAL_REQUESTS_MAX = 1000;
// A phone number in international form has at most 15 digits (E.164),
// country code included; fewer than 8 is no reachable number.
const PHONE_DIGITS_MIN = 8;
const PHONE_DIGITS_MAX = 15;

// ISO 3166-1 alpha-2, with Kosovo (XK). Names come from Intl.DisplayNames.
export const COUNTRY_CODES = (
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ " +
  "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR " +
  "GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP " +
  "KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT " +
  "MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW " +
  "SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG " +
  "UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW"
).split(" ");
const COUNTRIES = new Set(COUNTRY_CODES);

let regionNames = null;
// A country's English name ("ID" → "Indonesia"), or the code itself.
export const countryName = (code) => {
  regionNames ??= new Intl.DisplayNames(["en"], { type: "region" });
  try {
    return regionNames.of(code) ?? code;
  } catch {
    return code;
  }
};

// The digits of a phone number, as a WhatsApp link wants them.
export const phoneDigits = (phone) => String(phone ?? "").replace(/\D/g, "");
export const whatsappLink = (phone) => `https://wa.me/${phoneDigits(phone)}`;

const ARRIVAL_TIME = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const PHONE_CHARACTERS = /^\+[0-9][0-9 ().-]*$/;

// A required one-line text of at most `max` characters, or { error }.
const oneLine = (value, max, missing, tooLong) => {
  if (typeof value !== "string") return { error: missing };
  const text = cleanText(value, max);
  if (text === "") return { error: missing };
  if (text === null || text.includes("\n") || characters(text) > max) return { error: tooLong };
  return { text };
};

// The details as given, made tidy, or { field, error } for the first one that
// is not right (in the words the form shows under that field):
//   leadGuestName    1 to LEAD_GUEST_NAME_MAX characters, one line
//   phone            international, starting with + (00 is taken as +),
//                    8 to 15 digits; spaces, brackets, dots and dashes kept
//   nationality      a country code from COUNTRY_CODES
//   arrivalTime      optional "HH:MM", Bali time
//   specialRequests  optional, up to SPECIAL_REQUESTS_MAX characters
export const readGuestDetails = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { field: "guestDetails", error: "Please fill in the guest's details." };

  const name = oneLine(
    value.leadGuestName,
    LEAD_GUEST_NAME_MAX,
    "Please enter the lead guest's name.",
    `The name must be one line of at most ${LEAD_GUEST_NAME_MAX} characters.`,
  );
  if (name.error) return { field: "leadGuestName", error: name.error };

  const phoneProblem = "Please enter a phone number with its country code, like +44 7700 900123.";
  const typed = oneLine(value.phone, PHONE_MAX, phoneProblem, phoneProblem);
  if (typed.error) return { field: "phone", error: phoneProblem };
  const phone = typed.text.replace(/\s+/g, " ").replace(/^00/, "+");
  const digits = phoneDigits(phone).length;
  if (!PHONE_CHARACTERS.test(phone) || digits < PHONE_DIGITS_MIN || digits > PHONE_DIGITS_MAX || characters(phone) > PHONE_MAX) {
    return { field: "phone", error: phoneProblem };
  }

  const nationality = typeof value.nationality === "string" ? value.nationality.trim().toUpperCase() : "";
  if (!COUNTRIES.has(nationality)) return { field: "nationality", error: "Please choose the lead guest's nationality." };

  let arrivalTime = null;
  if (value.arrivalTime !== undefined && value.arrivalTime !== null && value.arrivalTime !== "") {
    if (typeof value.arrivalTime !== "string" || !ARRIVAL_TIME.test(value.arrivalTime)) {
      return { field: "arrivalTime", error: "Please give the arrival time like 15:30, or leave it empty." };
    }
    arrivalTime = value.arrivalTime;
  }

  let specialRequests = null;
  if (value.specialRequests !== undefined && value.specialRequests !== null) {
    const text = cleanText(value.specialRequests, SPECIAL_REQUESTS_MAX);
    if (text === null || characters(text) > SPECIAL_REQUESTS_MAX) {
      return { field: "specialRequests", error: `Requests must be at most ${SPECIAL_REQUESTS_MAX} characters.` };
    }
    specialRequests = text || null;
  }

  return { details: { leadGuestName: name.text, phone, nationality, arrivalTime, specialRequests } };
};

// Whether a booking's guest may still change its details: while its payment
// hold lasts, and once confirmed until the stay is over (`today` in Bali).
export const guestDetailsEditable = (booking, today) =>
  (booking.booking_status === "pending" && Number(booking.hold_seconds_left) > 0) ||
  (booking.booking_status === "confirmed" && booking.check_out_date > today);
