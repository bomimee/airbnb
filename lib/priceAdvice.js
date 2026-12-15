// A summary in Korean and price suggestions from Claude for the comparison of
// PLAN P2-6 (PLAN P2-7). Pure functions: what is sent, the answer's schema,
// and reading the answer. The call itself is behind lib/priceAdvisor/.
//
// Only the comparison is sent: the villa's standing prices and specs, and the
// comparable listings' specs and prices by letter. Links, listing names, the
// host's notes, guests and bookings are never sent. A suggestion is kept only
// when the pricing form (PUT /api/properties/:villaId) would take it, and
// nothing here changes a price: the host does that in the form.
import { z } from "zod";
import { STALE_AFTER_DAYS } from "./marketComparison.js";
import { MONTHLY_DISCOUNT_NIGHTS, WEEKLY_DISCOUNT_NIGHTS } from "./pricing.js";
import { MAX_DISCOUNT, MAX_PRICE_USD } from "./validation.js";

// Each summary is a paid call on the host's click: per villa, at most this
// many an hour.
export const PRICE_ADVICE_PER_HOUR = 10;

const MAX_DISCOUNT_PERCENT = Math.round(MAX_DISCOUNT * 100);

// What Claude may suggest, in the units it is told: USD, or percent for the
// discounts. Each maps to the pricing form's field and unit.
const SUGGESTIONS = {
  weekdayPrice: { field: "pricePerNight", kind: "usd", min: 1, current: (ours) => ours.weekdayPrice },
  // A villa without a weekend price charges its weekday price on Fridays and
  // Saturdays: that is what a weekend suggestion is compared with.
  weekendPrice: { field: "weekendPrice", kind: "usd", min: 1, current: (ours) => ours.weekendPrice, now: (ours) => ours.weekendPrice ?? ours.weekdayPrice },
  weeklyDiscountPercent: { field: "weeklyDiscount", kind: "percent", current: (ours) => ours.weeklyDiscount },
  monthlyDiscountPercent: { field: "monthlyDiscount", kind: "percent", current: (ours) => ours.monthlyDiscount },
  cleaningFee: { field: "cleaningFee", kind: "usd", min: 0, current: (ours) => ours.cleaningFee },
};
export const SUGGESTION_FIELDS = Object.keys(SUGGESTIONS);

// The answer's JSON schema, for structured outputs: closed objects and no
// numeric or length limits (the API does not take them; readPriceAdvice checks).
export const PRICE_ADVICE_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string", description: "For the host, in Korean." },
    suggestions: {
      type: "array",
      description: "At most one per field; empty when the prices already sit well.",
      items: {
        type: "object",
        properties: {
          field: { type: "string", enum: SUGGESTION_FIELDS },
          value: { type: "number", description: "USD for prices and the cleaning fee, percent (0 to 20) for discounts." },
          reason: { type: "string", description: "One or two sentences in Korean." },
        },
        required: ["field", "value", "reason"],
        additionalProperties: false,
      },
    },
  },
  required: ["summary", "suggestions"],
  additionalProperties: false,
};

const SYSTEM_PROMPT = `You help the host of a private villa in Bali set the prices of its direct-booking site.
The host looked up listings like the villa on other channels (Airbnb, Booking.com and others) and typed their specs and prices by hand. You get the villa's standing prices, those listings (by letter; only the ones with the villa's bedroom count) and a comparison of the two.

How the prices work:
- Prices are USD per night, without the cleaning fee and tax. Weekend nights are Friday and Saturday nights; a null weekend price means weekend nights cost the weekday price.
- A stay of ${WEEKLY_DISCOUNT_NIGHTS} nights or more gets the weekly discount, ${MONTHLY_DISCOUNT_NIGHTS} or more the monthly discount; only the larger of the two applies. The villa's discounts can be at most ${MAX_DISCOUNT_PERCENT}%; other listings' are not capped.
- weekStayAverage and monthStayAverage are the average nightly price of a ${WEEKLY_DISCOUNT_NIGHTS}-night and a ${MONTHLY_DISCOUNT_NIGHTS}-night stay after the discount.
- In the comparison, difference is how far the villa is from the median: percent of the median for USD rows, percentage points for discounts. A negative difference means the villa is lower.
- The villa's values are its standing prices; prices the host set for particular dates are not included.

Write for the host, in Korean, plainly:
- summary: where the villa's prices stand against these listings and what stands out, in two to four short paragraphs. Say how far the comparison can be trusted: how many listings there are, whether some prices were read more than ${STALE_AFTER_DAYS} days ago (stale), and how their specs differ from the villa's.
- suggestions: changes to the villa's prices that the data supports, each with a short reason. Use only the listed fields, at most one per field, and only values that differ from the current ones. Leave the list empty when the prices already sit well.

Work only from the data given. Do not assume facts about the market, the season or demand that it does not show.`;

const percentOf = (fraction) => (fraction === null ? null : Math.round(fraction * 10000) / 100);
const positiveOrNull = (value) => {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) && number > 0 ? number : null;
};
// A, B, ... Z, AA, AB, ... (a villa keeps at most 30 listings).
const labelOf = (index) => (index < 26 ? "" : String.fromCharCode(64 + Math.floor(index / 26))) + String.fromCharCode(65 + (index % 26));

// The request for a report from lib/marketComparison.js marketReport. `villa`
// carries the villa's specs that the report leaves out (null when unknown).
export const priceAdviceRequest = (report, { today, villa = {} }) => {
  const similar = report.listings.filter((listing) => listing.similar);
  if (similar.length === 0) throw new RangeError("no listing with the villa's bedroom count to compare");
  const { ours } = report;
  const data = {
    today,
    currency: "USD",
    rules: {
      weekendNights: ["Friday", "Saturday"],
      weeklyDiscountFromNights: WEEKLY_DISCOUNT_NIGHTS,
      monthlyDiscountFromNights: MONTHLY_DISCOUNT_NIGHTS,
      maxDiscountPercent: MAX_DISCOUNT_PERCENT,
      staleAfterDays: STALE_AFTER_DAYS,
    },
    ourVilla: {
      bedrooms: ours.bedrooms,
      baths: positiveOrNull(villa.baths),
      maxGuests: positiveOrNull(villa.maxGuests),
      weekdayPrice: ours.weekdayPrice,
      weekendPrice: ours.weekendPrice,
      weeklyDiscountPercent: percentOf(ours.weeklyDiscount),
      monthlyDiscountPercent: percentOf(ours.monthlyDiscount),
      cleaningFee: ours.cleaningFee,
    },
    listings: similar.map((listing, index) => ({
      label: labelOf(index),
      platform: listing.platform,
      bedrooms: listing.bedrooms,
      baths: listing.baths,
      maxGuests: listing.maxGuests,
      privatePool: listing.privatePool,
      area: listing.area || null,
      weekdayPrice: listing.weekdayPrice,
      weekendPrice: listing.weekendPrice,
      weeklyDiscountPercent: percentOf(listing.weeklyDiscount),
      monthlyDiscountPercent: percentOf(listing.monthlyDiscount),
      cleaningFee: listing.cleaningFee,
      checkedOn: listing.checkedOn,
      stale: listing.stale,
    })),
    comparison: report.comparison.rows.map((row) => {
      const value = row.unit === "usd" ? (amount) => amount : percentOf;
      return {
        item: row.key,
        unit: row.unit === "usd" ? "USD" : "percent",
        ours: value(row.ours),
        median: value(row.median),
        min: value(row.min),
        max: value(row.max),
        count: row.count,
        difference: row.difference,
      };
    }),
  };
  return { system: SYSTEM_PROMPT, prompt: JSON.stringify(data, null, 2), schema: PRICE_ADVICE_SCHEMA };
};

const answerSchema = z.object({
  summary: z.string(),
  suggestions: z.array(z.unknown()),
});
const suggestionSchema = z.object({
  field: z.string(),
  value: z.number(),
  reason: z.string(),
});

// One suggestion in the pricing form's field and unit, or null when the form
// would not take it.
const formValueOf = (spec, value) => {
  if (spec.kind === "usd") {
    const amount = Math.round(value * 100) / 100;
    return amount >= spec.min && amount <= MAX_PRICE_USD ? amount : null;
  }
  const percent = Math.round(value * 100) / 100;
  return percent >= 0 && percent <= MAX_DISCOUNT_PERCENT ? Math.round(percent * 100) / 10000 : null;
};

// The answer as the screen shows it: { summary, suggestions: [{ field,
// current, suggested, reason }] } in the pricing form's fields and units, or
// null when there is no summary to show. Suggestions the form would refuse,
// that change nothing, or repeat a field are left out.
export const readPriceAdvice = (output, ours) => {
  const answer = answerSchema.safeParse(output);
  if (!answer.success) return null;
  const summary = answer.data.summary.trim();
  if (summary === "") return null;
  const suggestions = [];
  for (const item of answer.data.suggestions) {
    const parsed = suggestionSchema.safeParse(item);
    if (!parsed.success || !Object.hasOwn(SUGGESTIONS, parsed.data.field)) continue;
    const spec = SUGGESTIONS[parsed.data.field];
    if (suggestions.some((kept) => kept.field === spec.field)) continue;
    const suggested = formValueOf(spec, parsed.data.value);
    const now = (spec.now ?? spec.current)(ours);
    if (suggested === null || suggested === now) continue;
    suggestions.push({ field: spec.field, current: spec.current(ours), suggested, reason: parsed.data.reason.trim() });
  }
  return { summary, suggestions };
};
