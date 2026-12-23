// Request validation (PLAN P1-5). Endpoints check their input with a zod
// schema from here and answer 400 with the first problem as "field: message".
// Unknown fields are dropped, so a client-sent amount never reaches the code
// (CLAUDE.md invariant 4).
import { isClosedAccountEmail } from "./accountClose.js";
import { z } from "zod";
import { nightRangeError, MAX_BLOCK_NIGHTS, MAX_CALENDAR_NIGHTS } from "./availability.js";
import { isDateString, nightsBetween, todayInVillaTz } from "./dates.js";
import { MAX_SEASON_DAYS, MAX_SEASON_RATE, MAX_YEARLY_SEASON_DAYS, MIN_SEASON_RATE } from "./seasons.js";
import { cancellationPolicyError, normalizeCancellationPolicy } from "./cancellation.js";
import { PHOTO_FORMATS } from "./photoStorage/config.js";
import { HOUSE_RULES_MAX, HOUSE_RULE_MAX_LENGTH, SOCIAL_SITES, isContactPhone, isSocialUrl } from "./site.js";

// properties.villa_id is VARCHAR(50). Villa ids are short slugs (sunrise,
// villa-1a2b3c4d); anything else, such as a NUL byte that PostgreSQL rejects
// with an error (#38), is a 400 before it reaches a query.
export const VILLA_ID_PATTERN = /^[A-Za-z0-9_-]{1,50}$/;
const villaId = z
  .string({ error: "must be a villa id (letters, digits, - or _)" })
  .regex(VILLA_ID_PATTERN, { error: "must be a villa id (letters, digits, - or _)" });

// No stay is longer than this (properties.max_nights is capped at 365), so a
// far-off check-out is refused before the stay is priced night by night.
export const MAX_STAY_NIGHTS = 365;

// Two fields holding the nights [from, to): real YYYY-MM-DD dates, `to` after
// `from`, at most maxNights apart. Reported under "from/to".
const withNightRange = (fromKey, toKey, maxNights, shape = {}) =>
  z.object({ ...shape, [fromKey]: z.unknown(), [toKey]: z.unknown() }).superRefine((value, ctx) => {
    const error = nightRangeError(value[fromKey], value[toKey], maxNights);
    if (error) ctx.addIssue({ code: "custom", message: error, path: [`${fromKey}/${toKey}`] });
  });

export const villaParamSchema = z.object({ villaId });

export const bookingRequestSchema = withNightRange("checkInDate", "checkOutDate", MAX_STAY_NIGHTS, {
  villaId,
  guests: z
    .number({ error: "must be a whole number of guests" })
    .int({ error: "must be a whole number of guests" })
    .min(1, { error: "must be at least 1" }),
});

export const availabilityQuerySchema = withNightRange("checkInDate", "checkOutDate");

export const calendarQuerySchema = withNightRange("from", "to", MAX_CALENDAR_NIGHTS);

export const blockRequestSchema = withNightRange("startDate", "endDate", MAX_BLOCK_NIGHTS, {
  reason: z
    .string({ error: "must be text of at most 500 characters" })
    .max(500, { error: "must be text of at most 500 characters" })
    .nullish(),
});

export const unblockQuerySchema = withNightRange("startDate", "endDate");

// Booking ids are BIGINT identities, read as Numbers (lib/pgTypes.js).
export const bookingParamSchema = z.object({
  id: z
    .string()
    .regex(/^[1-9]\d{0,14}$/, { error: "must be a booking id" })
    .transform(Number),
});

// A booking number as a guest types it (PLAN P4-2): letters, digits and
// dashes. Old numbers (BK-<time><digits>) are found too, so this is no stricter
// than what bookings hold.
const bookingNumber = z
  .string({ error: "must be a booking number" })
  .trim()
  .regex(/^[A-Za-z0-9-]{3,50}$/, { error: "must be a booking number" });

export const bookingNumberParamSchema = z.object({ bookingNumber });

// Finding a booking without signing in: its number and the guest's email.
export const bookingLookupSchema = z.object({
  bookingNumber,
  email: z
    .string({ error: "must be an email address" })
    .trim()
    .max(254, { error: "must be an email address" })
    .pipe(z.email({ error: "must be an email address" })),
});

// Site settings the host edits (PLAN P6-4): where guests write to, shown on
// every page, and the house rules, one rule per item. Blank rules are left
// out; at least one must remain. Each is one line of well-formed text: the
// host's form splits rules at line breaks, and PostgreSQL refuses a NUL or a
// lone surrogate in JSON (a 500, not a 400). The footer's phone number and
// social pages (#128) may be empty (not shown); one left out keeps what is
// saved, as a screen from before them sends only the email and rules.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const footerLink = (check, error) =>
  z
    .string({ error })
    .trim()
    .refine((value) => value === "" || check(value), { error })
    .optional();
export const siteSettingsSchema = z.object({
  contactPhone: footerLink(
    isContactPhone,
    "must be a phone number of 6 to 15 digits, with spaces, dashes, dots or brackets between them and a + only at the start",
  ),
  instagramUrl: footerLink((value) => isSocialUrl("instagramUrl", value), `must be an https address on ${SOCIAL_SITES.instagramUrl.name}`),
  facebookUrl: footerLink((value) => isSocialUrl("facebookUrl", value), `must be an https address on ${SOCIAL_SITES.facebookUrl.name}`),
  contactEmail: z
    .string({ error: "must be an email address" })
    .trim()
    .max(254, { error: "must be an email address" })
    .pipe(z.email({ error: "must be an email address" })),
  houseRules: z
    .array(
      z
        .string({ error: "must be text" })
        .trim()
        .max(HOUSE_RULE_MAX_LENGTH, { error: `must be at most ${HOUSE_RULE_MAX_LENGTH} characters each` })
        .refine((rule) => rule.isWellFormed() && !CONTROL_CHARACTERS.test(rule), {
          error: "must each be one line of text",
        }),
      { error: "must be a list of rules" },
    )
    .transform((rules) => rules.filter((rule) => rule !== ""))
    .pipe(
      z
        .array(z.string())
        .min(1, { error: "must have at least one rule" })
        .max(HOUSE_RULES_MAX, { error: `must have at most ${HOUSE_RULES_MAX} rules` }),
    ),
});

// The token of an emailed booking link: 32 random bytes in base64url.
export const bookingAccessSchema = z.object({
  token: z.string({ error: "must be a link token" }).regex(/^[A-Za-z0-9_-]{20,100}$/, { error: "must be a link token" }),
});

// An account's email address (PLAN P4-7): it is where the site sends email,
// so it must be one address and nothing else (no display name). Kept in lower
// case: an address is one account whatever its letter case (P5-3, #90).
const accountEmail = z
  .string({ error: "must be an email address" })
  .trim()
  .toLowerCase()
  .max(254, { error: "must be an email address" })
  .pipe(z.email({ error: "must be an email address" }))
  // The addresses closed accounts are given (PLAN #131) reach no one.
  .refine((value) => !isClosedAccountEmail(value), { error: "must be an email address" });
const password = z.string({ error: "must be a password" }).min(1, { error: "must be a password" }).max(200, { error: "must be at most 200 characters" });

// A new account. How strong the password must be is lib/passwords.js (a 400
// with code WEAK_PASSWORD, after this).
export const registrationSchema = z.object({
  name: z.string({ error: "must be your name" }).trim().min(1, { error: "must be your name" }).max(255, { error: "must be at most 255 characters" }),
  email: accountEmail,
  password,
});

// Asking for a link that sets a new password (PLAN P5-3), and using it: the
// link's token is 32 random bytes in base64url.
export const passwordResetRequestSchema = z.object({ email: accountEmail });
export const passwordResetSchema = z.object({
  token: z.string({ error: "must be a link token" }).regex(/^[A-Za-z0-9_-]{43}$/, { error: "must be a link token" }),
  password,
});

// Signing in with a password (PLAN P5-2). The address finds its account in
// any letter case (#90); a wrong one is a 401 like a wrong password.
export const loginSchema = z.object({
  email: z.string({ error: "must be an email address" }).trim().min(1, { error: "must be an email address" }).max(254, { error: "must be an email address" }),
  password: z.string({ error: "must be a password" }).min(1, { error: "must be a password" }).max(200, { error: "must be at most 200 characters" }),
});

// The one-time code a Google sign-in ends with and the browser's secret
// (PLAN P5-1): 32 random bytes each, in base64url.
const signInSecret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const googleExchangeSchema = z.object({ code: signInSecret, verifier: signInSecret });

// The token of an emailed link that confirms an email address (PLAN P4-7):
// 32 random bytes in base64url.
export const emailVerificationSchema = z.object({
  token: z.string({ error: "must be a link token" }).regex(/^[A-Za-z0-9_-]{20,100}$/, { error: "must be a link token" }),
});

// A channel calendar (PLAN P1-7). The URL's own rules (public http(s)) are
// checked by lib/icalFetch.js checkFeedUrl.
export const externalCalendarSchema = z.object({
  name: z
    .string({ error: "must be a name of 1 to 60 characters" })
    .trim()
    .min(1, { error: "must be a name of 1 to 60 characters" })
    .max(60, { error: "must be a name of 1 to 60 characters" }),
  url: z
    .string({ error: "must be the calendar's address" })
    .trim()
    .min(1, { error: "must be the calendar's address" })
    .max(2000, { error: "must be at most 2000 characters" }),
});

// "Sync now" options: releaseAll applies a feed with no bookings.
export const calendarSyncSchema = z.object({
  releaseAll: z.boolean({ error: "must be true or false" }).optional(),
});

export const calendarParamSchema = z.object({
  calendarId: z
    .string()
    .regex(/^[1-9]\d{0,14}$/, { error: "must be a calendar id" })
    .transform(Number),
});

// PayPal order ids are short letters and digits; anything else is not ours.
export const paypalCaptureSchema = z.object({
  orderId: z
    .string({ error: "must be a PayPal order id" })
    .regex(/^[A-Za-z0-9-]{1,64}$/, { error: "must be a PayPal order id" }),
});

// A villa's prices, guest limit and stay rules, as the host edits them
// (PLAN P2-1, PUT /api/properties/:villaId). Any of the fields, at least one.
// Amounts are USD with at most two decimals (cents, invariant 8); the tax rate
// is a fraction (0.12 = 12%) with at most four decimals, as properties stores
// it. Stay rule limits match properties_stay_rules (004).
export const MAX_PRICE_USD = 100000;
const hasDecimals = (value, places) => {
  const scaled = value * 10 ** places;
  return Math.abs(scaled - Math.round(scaled)) < 1e-6;
};
const usd = (min) =>
  z
    .number({ error: "must be an amount in USD" })
    .min(min, { error: `must be at least ${min}` })
    .max(MAX_PRICE_USD, { error: `must be at most ${MAX_PRICE_USD}` })
    .refine((value) => hasDecimals(value, 2), { error: "must have at most 2 decimals (cents)" });

// Cancelling a booking (PLAN P3-1, POST /api/bookings/:id/cancel). The refund
// the guest or host was shown, in USD, if the client sends it: the cancel goes
// ahead only while the refund is still that, so a preview left open past
// midnight in Bali never cancels for less than it showed. `refund` is the
// host's choice for a paid booking (PLAN P3-2): "full" (the default) or
// "policy", what the booking's policy gives a guest who asked the host to
// cancel. Only the host sends it; the server answers a guest's with a 400.
export const cancelRequestSchema = z.object({
  expectedRefundAmount: z
    .number({ error: "must be an amount in USD" })
    .min(0, { error: "must be an amount in USD" })
    .max(1e12, { error: "must be an amount in USD" })
    .refine((value) => hasDecimals(value, 2), { error: "must have at most 2 decimals (cents)" })
    .optional(),
  refund: z.enum(["full", "policy"], { error: 'must be "full" or "policy"' }).optional(),
});

// The host checked in PayPal a capture PayPal never answered about (#153, POST
// /api/payments/:id/unanswered-checked): the call as the host's list showed
// it (unansweredAt), so a newer call stays listed.
export const unansweredCheckedSchema = z.object({
  unansweredAt: z.string({ error: "must be the call shown in the list" }).min(1, { error: "must be the call shown in the list" }).max(64, { error: "must be the call shown in the list" }),
});

// The host's retry of a refund (PLAN P3-2, POST /api/refunds/:id/retry): the
// amount the host was shown, in the refund's currency, if the client sends it.
export const refundRetrySchema = z.object({
  expectedAmount: z
    .number({ error: "must be an amount" })
    .min(0, { error: "must be an amount" })
    .max(1e12, { error: "must be an amount" })
    .refine((value) => hasDecimals(value, 2), { error: "must have at most 2 decimals" })
    .optional(),
});

const wholeNumber = (min, max) =>
  z
    .number({ error: `must be a whole number from ${min} to ${max}` })
    .int({ error: `must be a whole number from ${min} to ${max}` })
    .min(min, { error: `must be a whole number from ${min} to ${max}` })
    .max(max, { error: `must be a whole number from ${min} to ${max}` });

// A fraction from 0 to below 1 with at most four decimals, as properties
// stores tax rates and discounts (NUMERIC(5,4)): 0.12 is 12%.
const fraction = () =>
  z
    .number({ error: "must be a fraction from 0 to below 1 (0.12 is 12%)" })
    .min(0, { error: "must be a fraction from 0 to below 1 (0.12 is 12%)" })
    .lt(1, { error: "must be a fraction from 0 to below 1 (0.12 is 12%)" })
    .refine((value) => hasDecimals(value, 4), { error: "must have at most 4 decimals" });

// A long-stay discount: a fraction from 0 to MAX_DISCOUNT (D12, owner decision
// 2026-12-14: at most 20%), as properties_discount_cap (010) allows.
export const MAX_DISCOUNT = 0.2;
const discount = () =>
  z
    .number({ error: "must be a fraction from 0 to 0.2 (0.1 is 10%, at most 20%)" })
    .min(0, { error: "must be a fraction from 0 to 0.2 (0.1 is 10%, at most 20%)" })
    .max(MAX_DISCOUNT, { error: "must be a fraction from 0 to 0.2 (0.1 is 10%, at most 20%)" })
    .refine((value) => hasDecimals(value, 4), { error: "must have at most 4 decimals" });

export const villaPriceSchema = usd(1);
export const villaCapacitySchema = wholeNumber(1, 100);

// A price for particular dates (PLAN P2-2, the host calendar's "가격 설정"):
// the rule startDate..endDate, both days included, at pricePerNight. Prices
// are USD from $1, in cents, as the villa's own (#44). A label is optional.
export const MAX_PRICE_RULE_DAYS = 731;
// The most dates one request may pick one by one (about a year).
export const MAX_PRICE_DATES = 366;
const priceLabel = z
  .string({ error: "must be text of at most 80 characters" })
  .trim()
  .max(80, { error: "must be text of at most 80 characters" })
  .nullish()
  .transform((value) => value || null);

// Why startDate..endDate is not a rule's range, or null. `notPast` says which
// end may not be before today: a new rule starts today or later; an edited
// one may have started already, but must not have ended.
const priceRangeError = (startDate, endDate, notPast) => {
  if (!isDateString(startDate) || !isDateString(endDate)) return "dates must be YYYY-MM-DD calendar dates";
  if (endDate < startDate) return "the end date must not be before the start date";
  if (nightsBetween(startDate, endDate) + 1 > MAX_PRICE_RULE_DAYS) {
    return `a rule may cover at most ${MAX_PRICE_RULE_DAYS} days`;
  }
  const today = todayInVillaTz();
  if (notPast === "start" && startDate < today) return "the start date must not be in the past";
  if (notPast === "end" && endDate < today) return "the end date must not be in the past";
  return null;
};
const priceRuleRange = (notPast) =>
  z
    .object({ startDate: z.unknown(), endDate: z.unknown(), pricePerNight: villaPriceSchema, label: priceLabel })
    .superRefine((value, ctx) => {
      const error = priceRangeError(value.startDate, value.endDate, notPast);
      if (error) ctx.addIssue({ code: "custom", message: error, path: ["startDate/endDate"] });
    });

// POST /api/properties/:villaId/pricing with startDate and endDate.
export const priceRuleSchema = priceRuleRange("start");
// PUT /api/properties/:villaId/pricing/:pricingId: every field, as for a new rule.
export const priceRuleEditSchema = priceRuleRange("end");

// POST /api/properties/:villaId/pricing with dates: days picked one by one,
// each once, none in the past. Returned in date order.
export const priceDatesSchema = z.object({
  dates: z
    .array(z.unknown(), { error: "must be a list of YYYY-MM-DD dates" })
    .superRefine((dates, ctx) => {
      const fail = (message) => ctx.addIssue({ code: "custom", message });
      if (dates.length === 0 || dates.length > MAX_PRICE_DATES) return fail(`must list 1 to ${MAX_PRICE_DATES} dates`);
      if (!dates.every(isDateString)) return fail("must be YYYY-MM-DD calendar dates");
      if (new Set(dates).size !== dates.length) return fail("must list each date once");
      if (dates.some((date) => date < todayInVillaTz())) return fail("must not include a date in the past");
    })
    .transform((dates) => [...dates].sort()),
  pricePerNight: villaPriceSchema,
  label: priceLabel,
});

// Price rule ids in a path (BIGINT identities).
export const priceRuleParamSchema = z.object({
  pricingId: z
    .string()
    .regex(/^[1-9]\d{0,14}$/, { error: "must be a price rule id" })
    .transform(Number),
});

// A season (PLAN P2-5, lib/seasons.js): a name, the dates it covers (both
// included) for one year or, with yearly, every year, and either a fixed
// pricePerNight or an adjustRate of the usual rate (0.1 is +10%), with an
// optional minimum stay for stays checking in during it. A one-year season
// keeps to today as a price rule does; a yearly one may be given with any
// year's dates.
const seasonRateError = `must be a fraction from ${MIN_SEASON_RATE} to ${MAX_SEASON_RATE} (0.1 is +10%, -0.2 is -20%)`;
const seasonRangeError = (startDate, endDate, yearly, notPast) => {
  if (!isDateString(startDate) || !isDateString(endDate)) return "dates must be YYYY-MM-DD calendar dates";
  if (endDate < startDate) return "the end date must not be before the start date";
  const days = nightsBetween(startDate, endDate) + 1;
  if (yearly) {
    if (days > MAX_YEARLY_SEASON_DAYS) return `a yearly season may cover at most ${MAX_YEARLY_SEASON_DAYS} days`;
    if ([startDate, endDate].some((date) => date.endsWith("-02-29"))) {
      return "a yearly season cannot start or end on February 29";
    }
    return null;
  }
  if (days > MAX_SEASON_DAYS) return `a season may cover at most ${MAX_SEASON_DAYS} days`;
  const today = todayInVillaTz();
  if (notPast === "start" && startDate < today) return "the start date must not be in the past";
  if (notPast === "end" && endDate < today) return "the end date must not be in the past";
  return null;
};
const seasonFields = (notPast) =>
  z
    .object({
      name: z
        .string({ error: "must be text of 1 to 40 characters" })
        .trim()
        .min(1, { error: "must be text of 1 to 40 characters" })
        .max(40, { error: "must be text of 1 to 40 characters" }),
      startDate: z.unknown(),
      endDate: z.unknown(),
      yearly: z.boolean({ error: "must be true or false" }).optional().default(false),
      pricePerNight: villaPriceSchema.optional(),
      // Friday and Saturday nights of a fixed-price season (PLAN P2-9); null:
      // its price every night. Left out: none for a new season, and an edit
      // keeps the stored one (a screen from before P2-9 does not send it).
      weekendPricePerNight: villaPriceSchema.nullish(),
      adjustRate: z
        .number({ error: seasonRateError })
        .min(MIN_SEASON_RATE, { error: seasonRateError })
        .max(MAX_SEASON_RATE, { error: seasonRateError })
        .refine((value) => hasDecimals(value, 4), { error: "must have at most 4 decimals" })
        .optional(),
      minNights: wholeNumber(1, MAX_STAY_NIGHTS).nullish(),
    })
    .superRefine((value, ctx) => {
      if ((value.pricePerNight === undefined) === (value.adjustRate === undefined)) {
        ctx.addIssue({ code: "custom", message: "give either pricePerNight or adjustRate", path: ["pricePerNight/adjustRate"] });
      }
      if (value.weekendPricePerNight !== undefined && value.weekendPricePerNight !== null && value.pricePerNight === undefined) {
        ctx.addIssue({
          code: "custom",
          message: "only a fixed price (pricePerNight) has a weekend price; a percentage follows the villa's weekend price",
          path: ["weekendPricePerNight"],
        });
      }
      const error = seasonRangeError(value.startDate, value.endDate, value.yearly, notPast);
      if (error) ctx.addIssue({ code: "custom", message: error, path: ["startDate/endDate"] });
    })
    .transform((value) => ({
      ...value,
      pricePerNight: value.pricePerNight ?? null,
      weekendPricePerNight: value.weekendPricePerNight,
      adjustRate: value.adjustRate ?? null,
      minNights: value.minNights ?? null,
    }));

// POST /api/properties/:villaId/seasons.
export const seasonSchema = seasonFields("start");
// PUT /api/properties/:villaId/seasons/:seasonId: every field, as for a new one.
export const seasonEditSchema = seasonFields("end");

// Season ids in a path (BIGINT identities).
export const seasonParamSchema = z.object({
  seasonId: z
    .string()
    .regex(/^[1-9]\d{0,14}$/, { error: "must be a season id" })
    .transform(Number),
});

// A villa's cancellation policy as the host edits it (PLAN P3-6, D3): what
// lib/cancellation.js accepts, stored in one form.
const cancellationPolicySchema = z.unknown().transform((value, ctx) => {
  const error = cancellationPolicyError(value);
  if (error) {
    ctx.addIssue({ code: "custom", message: error });
    return z.NEVER;
  }
  return normalizeCancellationPolicy(value);
});

export const propertyPricingSchema = z
  .object({
    pricePerNight: villaPriceSchema.optional(),
    cleaningFee: usd(0).optional(),
    taxRate: fraction().optional(),
    // PLAN P2-3. null: weekend nights at the base price.
    weekendPrice: villaPriceSchema.nullable().optional(),
    weeklyDiscount: discount().optional(),
    monthlyDiscount: discount().optional(),
    capacity: villaCapacitySchema.optional(),
    minNights: wholeNumber(1, MAX_STAY_NIGHTS).optional(),
    maxNights: wholeNumber(1, MAX_STAY_NIGHTS).optional(),
    bookingWindowMonths: wholeNumber(1, 36).optional(),
    // PLAN P3-6. New quotes and holds only: bookings keep theirs (invariant 5).
    cancellationPolicy: cancellationPolicySchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (Object.values(value).every((field) => field === undefined)) {
      ctx.addIssue({ code: "custom", message: "nothing to change" });
    }
    if (value.minNights !== undefined && value.maxNights !== undefined && value.minNights > value.maxNights) {
      ctx.addIssue({ code: "custom", message: "must not be more than maxNights", path: ["minNights"] });
    }
  });

// A listing like the villa on another channel (PLAN P2-6, D13), as the host
// types it. The link is only stored and shown, never opened by the server:
// http(s), without a user name or password in it. Amounts are USD; discounts
// are fractions (another listing's may be above our 20% cap). Fields left out
// get their default, so an edit replaces every field.
const isHttpLink = (value) => {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.hostname !== "" &&
      url.username === "" &&
      url.password === "" &&
      url.href.length <= 2000
    );
  } catch {
    return false;
  }
};
const LINK_ERROR = "must be an http(s) link of at most 2000 characters, like https://www.airbnb.com/rooms/123";
const text = (min, max, error) =>
  z.string({ error }).trim().min(min, { error }).max(max, { error });

export const competitorListingSchema = z
  .object({
    url: z
      .string({ error: LINK_ERROR })
      .trim()
      .refine(isHttpLink, { error: LINK_ERROR })
      .transform((value) => new URL(value).href),
    name: text(1, 80, "must be a name of 1 to 80 characters"),
    bedrooms: wholeNumber(1, 20),
    baths: z
      .number({ error: "must be a number of bathrooms from 0.5 to 20, in halves" })
      .min(0.5, { error: "must be a number of bathrooms from 0.5 to 20, in halves" })
      .max(20, { error: "must be a number of bathrooms from 0.5 to 20, in halves" })
      .refine((value) => Number.isInteger(value * 2), { error: "must be a number of bathrooms from 0.5 to 20, in halves" })
      .nullable()
      .optional(),
    maxGuests: wholeNumber(1, 100).nullable().optional(),
    privatePool: z.boolean({ error: "must be true or false" }).nullable().optional(),
    area: text(0, 60, "must be text of at most 60 characters").optional(),
    weekdayPrice: usd(1),
    weekendPrice: usd(1).nullable().optional(),
    weeklyDiscount: fraction().optional(),
    monthlyDiscount: fraction().optional(),
    cleaningFee: usd(0).nullable().optional(),
    checkedOn: z
      .string({ error: "must be a date (YYYY-MM-DD)" })
      .refine(isDateString, { error: "must be a date (YYYY-MM-DD)", abort: true })
      .refine((value) => value <= todayInVillaTz(), { error: "must not be in the future (the day the prices were read)" })
      .optional(),
    note: text(0, 500, "must be text of at most 500 characters").optional(),
  })
  .transform((value) => ({
    url: value.url,
    name: value.name,
    bedrooms: value.bedrooms,
    baths: value.baths ?? null,
    maxGuests: value.maxGuests ?? null,
    privatePool: value.privatePool ?? null,
    area: value.area ?? "",
    weekdayPrice: value.weekdayPrice,
    weekendPrice: value.weekendPrice ?? null,
    weeklyDiscount: value.weeklyDiscount ?? 0,
    monthlyDiscount: value.monthlyDiscount ?? 0,
    cleaningFee: value.cleaningFee ?? null,
    checkedOn: value.checkedOn ?? todayInVillaTz(),
    note: value.note ?? "",
  }));

export const competitorParamSchema = z.object({
  listingId: z
    .string()
    .regex(/^[1-9]\d{0,14}$/, { error: "must be a listing id" })
    .transform(Number),
});

// ───────────── Photos, sections and reviews (PLAN P5-2) ─────────────

// A row id in a path (BIGINT identities).
const rowId = (what) =>
  z
    .string({ error: `must be a ${what} id` })
    .regex(/^[1-9]\d{0,14}$/, { error: `must be a ${what} id` })
    .transform(Number);
export const photoParamSchema = z.object({ photoId: rowId("photo") });
export const sectionParamSchema = z.object({ sectionId: rowId("section") });
export const sectionPhotoParamSchema = z.object({ sectionId: rowId("section"), photoId: rowId("photo") });
export const reviewParamSchema = z.object({ reviewId: rowId("review") });

// A photo the host's browser has uploaded to the photo storage (PLAN P5-4):
// what Cloudinary answered. The server checks Cloudinary's signature on it and
// that the id is one it made (lib/photoStorage/cloudinary.js), then stores the
// address it builds from it. The photo itself, or an address, is not taken.
const UPLOAD_ERROR = "must be what the photo storage answered to the upload";
const uploadedPhoto = z.object(
  {
    public_id: z.string({ error: UPLOAD_ERROR }).max(255).regex(/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+){1,4}$/, { error: UPLOAD_ERROR }),
    version: z.number({ error: UPLOAD_ERROR }).int({ error: UPLOAD_ERROR }).positive({ error: UPLOAD_ERROR }).max(1e12, { error: UPLOAD_ERROR }),
    format: z.enum(PHOTO_FORMATS, { error: `must be one of ${PHOTO_FORMATS.join(", ")}` }),
    signature: z.string({ error: UPLOAD_ERROR }).regex(/^[0-9a-f]{40}$/, { error: UPLOAD_ERROR }),
  },
  { error: UPLOAD_ERROR },
);
const positiveId = (what) => z.number({ error: `must be a ${what} id` }).int({ error: `must be a ${what} id` }).positive({ error: `must be a ${what} id` });

export const photoUploadSchema = z.object({
  upload: uploadedPhoto,
  is_cover: z.boolean({ error: "must be true or false" }).optional(),
  section_id: positiveId("section").nullable().optional(),
});
export const sectionPhotoUploadSchema = z.object({ upload: uploadedPhoto });

// A villa's content as the host's content page saves it (PUT
// /api/villa-configs; PLAN P5-4, #99). Photos are not part of it: the photo
// routes keep them (a page opened before this change may still send the old
// photo fields, which are ignored, VILLA_CONFIG_PHOTO_KEYS). The price and
// guest limit are checked where they are saved (db.js upsertVillaConfigs).
// Other fields are refused, by name.
export const VILLA_CONFIG_PHOTO_KEYS = ["image", "gallery", "spaceSections"];
const contentText = (max) => z.string({ error: "must be text" }).max(max, { error: `must be at most ${max} characters` });
const roomCount = z.union([z.number().min(0).max(100), contentText(20)], { error: "must be a number" });
export const villaContentSchema = z.strictObject(
  {
    name: contentText(200).optional(),
    tagline: contentText(300).optional(),
    description: contentText(10_000).optional(),
    shortDescription: contentText(2_000).optional(),
    location: contentText(300).optional(),
    bedrooms: roomCount.optional(),
    baths: roomCount.optional(),
    poolType: contentText(200).optional(),
    amenities: z.array(contentText(200), { error: "must be a list of amenities" }).max(100, { error: "must be at most 100 amenities" }).optional(),
    price: z.unknown().optional(),
    capacity: z.unknown().optional(),
  },
  {
    error: (issue) =>
      issue.code === "unrecognized_keys" ? `is not a villa field: ${issue.keys.join(", ")}` : "must be a villa config object",
  },
);
export const VILLA_CONTENT_KEYS = Object.keys(villaContentSchema.shape);

// The room counts and pool type of a villa's content as the properties row
// keeps a copy of them (#63): bedrooms a whole number 1-100, baths 0-99.9
// (kept in tenths), the pool type up to 100 characters. A value that does not fit its
// column is null (the copy keeps what it had). The host edits these in the
// content (villa_configs); screens read them there.
export const propertyRoomsOf = (config) => {
  const numberOf = (value) => {
    if (typeof value === "number") return value;
    if (typeof value === "string" && /^\s*\d+(\.\d+)?\s*$/.test(value)) return Number(value);
    return null;
  };
  const bedrooms = numberOf(config?.bedrooms);
  const baths = numberOf(config?.baths);
  const poolType = config?.poolType;
  return {
    bedrooms: Number.isInteger(bedrooms) && bedrooms >= 1 && bedrooms <= 100 ? bedrooms : null,
    baths: baths !== null && baths >= 0 && baths <= 99.9 ? Math.round(baths * 10) / 10 : null,
    poolType: typeof poolType === "string" && poolType.length <= 100 ? poolType : null,
  };
};

// Ids in their new order: each once, at most 1000.
const idOrder = (what) =>
  z
    .array(positiveId(what), { error: `must be a list of ${what} ids` })
    .max(1000, { error: `must be at most 1000 ${what} ids` })
    .refine((ids) => new Set(ids).size === ids.length, { error: `must list each ${what} once` });
export const photoOrderSchema = z.object({ photo_ids: idOrder("photo") });
export const sectionOrderSchema = z.object({ section_ids: idOrder("section") });

// A space of the villa (living room, pool, ...) with its own photos.
export const sectionSchema = z.object({
  section_key: z
    .string({ error: "must be a section key (letters, digits, - or _)" })
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,100}$/, { error: "must be a section key (letters, digits, - or _)" }),
  section_name: z.string({ error: "must be a section name" }).trim().min(1, { error: "must be a section name" }).max(255, { error: "must be at most 255 characters" }),
});

export const REVIEW_COMMENT_MAX = 2000;
export const reviewSchema = z.object({
  rating: z.number({ error: "must be a whole number from 1 to 5" }).int({ error: "must be a whole number from 1 to 5" }).min(1, { error: "must be a whole number from 1 to 5" }).max(5, { error: "must be a whole number from 1 to 5" }),
  comment: z
    .string({ error: "must be a comment" })
    .trim()
    .min(1, { error: "must be a comment" })
    .max(REVIEW_COMMENT_MAX, { error: `must be at most ${REVIEW_COMMENT_MAX} characters` }),
});

// { data } when `input` fits `schema`, otherwise { error: "field: message" }
// for the first problem found.
export const checkInput = (schema, input) => {
  const result = schema.safeParse(input);
  if (result.success) return { data: result.data };
  const [issue] = result.error.issues;
  const field = issue.path.join(".");
  return { error: field ? `${field}: ${issue.message}` : issue.message };
};
