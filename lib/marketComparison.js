// Comparing a villa's standing prices with listings like it on other channels
// (PLAN P2-6, D13). The host types each listing's link, specs and prices; the
// server never opens the links. Only listings with the villa's bedroom count
// are compared; the others stay in the list. Pure functions: the routes read
// the rows and call these.
import { nightsBetween } from "./dates.js";
import { villaFees, weekendPriceOf, WEEKEND_NIGHTS } from "./pricing.js";

export const MAX_COMPETITORS_PER_VILLA = 30;

// Prices read longer ago than this are shown as stale (still compared).
export const STALE_AFTER_DAYS = 60;

export const isStale = (checkedOn, today) => nightsBetween(checkedOn, today) > STALE_AFTER_DAYS;

// The channel a link points to, from its host. Unknown hosts show as the host.
const PLATFORMS = [
  ["Airbnb", /(^|\.)airbnb\.[a-z.]+$/],
  ["Booking.com", /(^|\.)booking\.com$/],
  ["Agoda", /(^|\.)agoda\.com$/],
  ["Vrbo", /(^|\.)vrbo\.com$/],
  ["Traveloka", /(^|\.)traveloka\.com$/],
  ["Expedia", /(^|\.)expedia\.[a-z.]+$/],
];
export const platformOf = (url) => {
  const host = new URL(url).hostname.toLowerCase();
  const known = PLATFORMS.find(([, pattern]) => pattern.test(host));
  return known ? known[0] : host.replace(/^www\./, "");
};

const toCents = (amount) => Math.round(amount * 100);

// The average nightly price of a stay of whole weeks, after the long-stay
// discount a booking of that length would get (the larger of the ones it
// qualifies for, as lib/pricing.js does). Cleaning and tax are left out. Any 7
// nights in a row hold exactly one Friday and one Saturday night, so the
// result does not depend on the dates. A listing without a weekend price
// charges its weekday price.
export const stayAverage = ({ weekdayPrice, weekendPrice, weeklyDiscount, monthlyDiscount }, nights) => {
  if (!Number.isInteger(nights) || nights < 7 || nights % 7 !== 0) {
    throw new RangeError("a stay average is for whole weeks of nights");
  }
  const weekendNights = (nights / 7) * WEEKEND_NIGHTS.length;
  const totalCents =
    (nights - weekendNights) * toCents(weekdayPrice) + weekendNights * toCents(weekendPrice ?? weekdayPrice);
  const rates = [nights >= 7 ? weeklyDiscount : 0, nights >= 28 ? monthlyDiscount : 0];
  const rate = Math.max(0, ...rates.map((value) => value || 0));
  const discountedCents = totalCents - Math.round(totalCents * rate);
  return Math.round(discountedCents / nights) / 100;
};

// A positive whole number of bedrooms, or null.
const bedroomsOf = (value) => {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return Number.isInteger(number) && number >= 1 ? number : null;
};

// The villa's side of the comparison: its standing prices from its properties
// row (date rules are left out) and its bedroom count. The host edits bedrooms
// in villa_configs; properties keeps a copy made on boot (#63).
export const ourMarketValues = (property, config) => {
  const fees = villaFees(property);
  return {
    bedrooms: bedroomsOf(config?.bedrooms) ?? bedroomsOf(property.bedrooms),
    weekdayPrice: Number(property.price_per_night),
    weekendPrice: weekendPriceOf(property),
    weeklyDiscount: fees.weeklyDiscount,
    monthlyDiscount: fees.monthlyDiscount,
    cleaningFee: fees.cleaningFee,
  };
};

const numberOrNull = (value) => (value === null || value === undefined ? null : Number(value));

// A competitor_listings row as the API returns it (NUMERIC arrives as text).
export const listingFromRow = (row) => ({
  id: row.id,
  url: row.url,
  name: row.name,
  bedrooms: row.bedrooms,
  baths: numberOrNull(row.baths),
  maxGuests: row.max_guests,
  privatePool: row.private_pool,
  area: row.area,
  weekdayPrice: Number(row.weekday_price),
  weekendPrice: numberOrNull(row.weekend_price),
  weeklyDiscount: Number(row.weekly_discount),
  monthlyDiscount: Number(row.monthly_discount),
  cleaningFee: numberOrNull(row.cleaning_fee),
  checkedOn: row.checked_on,
  note: row.note,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

// The middle value, the mean of the middle two for an even count. Values are
// whole units (cents, or 1/10000 of a fraction) so the mean rounds exactly.
const medianOf = (units) => {
  const sorted = [...units].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
};

const UNITS = {
  // USD in cents; ours above the median by this percent of the median.
  usd: { scale: 100, difference: (ours, median) => (median === 0 ? null : Math.round(((ours - median) / median) * 1000) / 10) },
  // Fractions to 4 decimals; the difference in percentage points.
  fraction: { scale: 10000, difference: (ours, median) => Math.round((ours - median) * 1000) / 10 },
};

const comparisonRow = (key, unit, ours, values) => {
  const { scale, difference } = UNITS[unit];
  const units = values.filter((value) => value !== null).map((value) => Math.round(value * scale));
  if (units.length === 0) {
    return { key, unit, ours, median: null, min: null, max: null, count: 0, difference: null };
  }
  const median = medianOf(units) / scale;
  const gap = difference(ours, median);
  return {
    key,
    unit,
    ours,
    median,
    min: Math.min(...units) / scale,
    max: Math.max(...units) / scale,
    count: units.length,
    // Math.round(-0.4) is -0; shown and compared as 0.
    difference: gap === null ? null : gap + 0,
  };
};

// Every listing with whether it is compared (same bedroom count as the villa)
// and stale, and per price or discount: ours, the compared listings' median,
// range and count, and how far ours is from the median.
export const marketReport = ({ ours, listings, today }) => {
  const annotated = listings.map((listing) => ({
    ...listing,
    platform: platformOf(listing.url),
    similar: ours.bedrooms !== null && listing.bedrooms === ours.bedrooms,
    stale: isStale(listing.checkedOn, today),
  }));
  const similar = annotated.filter((listing) => listing.similar);
  const effective = (prices) => ({ ...prices, weekendPrice: prices.weekendPrice ?? prices.weekdayPrice });
  const oursEffective = effective(ours);
  const rows = [
    ["weekdayPrice", "usd", oursEffective.weekdayPrice, (l) => l.weekdayPrice],
    ["weekendPrice", "usd", oursEffective.weekendPrice, (l) => effective(l).weekendPrice],
    ["weekStayAverage", "usd", stayAverage(ours, 7), (l) => stayAverage(l, 7)],
    ["monthStayAverage", "usd", stayAverage(ours, 28), (l) => stayAverage(l, 28)],
    ["weeklyDiscount", "fraction", ours.weeklyDiscount, (l) => l.weeklyDiscount],
    ["monthlyDiscount", "fraction", ours.monthlyDiscount, (l) => l.monthlyDiscount],
    ["cleaningFee", "usd", ours.cleaningFee, (l) => l.cleaningFee],
  ].map(([key, unit, oursValue, valueOf]) => comparisonRow(key, unit, oursValue, similar.map(valueOf)));
  return {
    ours,
    listings: annotated,
    comparison: {
      bedrooms: ours.bedrooms,
      similarCount: similar.length,
      otherCount: annotated.length - similar.length,
      staleCount: similar.filter((listing) => listing.stale).length,
      rows,
    },
  };
};
