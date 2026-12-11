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

// { data } when `input` fits `schema`, otherwise { error: "field: message" }
// for the first problem found.
export const checkInput = (schema, input) => {
  const result = schema.safeParse(input);
  if (result.success) return { data: result.data };
  const [issue] = result.error.issues;
  const field = issue.path.join(".");
  return { error: field ? `${field}: ${issue.message}` : issue.message };
};
