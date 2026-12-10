import { isDateString } from "./dates.js";

// pg returns BIGINT (OID 20) as a string by default, because it can exceed
// Number.MAX_SAFE_INTEGER. Every BIGINT in this schema is an identity id (and
// COUNT(*) results), far below 2^53, so the app reads them as Numbers and can
// compare ids with ===. A value that would lose precision throws instead of
// silently turning into a different id.
export const parseBigintAsNumber = (value) => {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) {
    throw new RangeError(`BIGINT ${value} cannot be represented exactly as a Number`);
  }
  return number;
};

// pg turns DATE (OID 1082) into a JS Date at local midnight, and code that then
// calls toISOString() gets the previous day east of UTC (defect #12). Calendar
// dates stay "YYYY-MM-DD" strings instead (CLAUDE.md invariant 9). Anything else
// (a non-ISO DateStyle, "infinity", a BC date) fails the query loudly.
export const parseDateAsString = (value) => {
  if (!isDateString(value)) {
    throw new RangeError(`DATE ${value} is not a YYYY-MM-DD calendar date`);
  }
  return value;
};
