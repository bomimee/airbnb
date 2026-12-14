// Request validation (PLAN P1-5). Endpoints check their input with a zod
// schema from here and answer 400 with the first problem as "field: message".
// Unknown fields are dropped, so a client-sent amount never reaches the code
// (CLAUDE.md invariant 4).
import { z } from "zod";
import { nightRangeError, MAX_BLOCK_NIGHTS, MAX_CALENDAR_NIGHTS } from "./availability.js";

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
  })
  .superRefine((value, ctx) => {
    if (Object.values(value).every((field) => field === undefined)) {
      ctx.addIssue({ code: "custom", message: "nothing to change" });
    }
    if (value.minNights !== undefined && value.maxNights !== undefined && value.minNights > value.maxNights) {
      ctx.addIssue({ code: "custom", message: "must not be more than maxNights", path: ["minNights"] });
    }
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
