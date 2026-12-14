import { test } from "node:test";
import assert from "node:assert/strict";
import { parseBigintAsNumber, parseDateAsString } from "../lib/pgTypes.js";

test("BIGINT values from pg are read as Numbers", () => {
  assert.equal(parseBigintAsNumber("1"), 1);
  assert.equal(parseBigintAsNumber("0"), 0);
  assert.equal(parseBigintAsNumber("-5"), -5);
  assert.equal(parseBigintAsNumber("9007199254740991"), Number.MAX_SAFE_INTEGER);
});

test("a BIGINT that cannot be represented exactly is refused, not rounded to another id", () => {
  // 2^53 + 1 would silently become 2^53 — a different row.
  assert.throws(() => parseBigintAsNumber("9007199254740993"), RangeError);
  assert.throws(() => parseBigintAsNumber("9007199254740992"), RangeError);
  assert.throws(() => parseBigintAsNumber("-9007199254740993"), RangeError);
});

test("DATE values from pg stay YYYY-MM-DD strings", () => {
  assert.equal(parseDateAsString("2031-07-08"), "2031-07-08");
  assert.equal(parseDateAsString("2032-02-29"), "2032-02-29");
});

test("a DATE that is not a plain calendar date is refused", () => {
  // Non-ISO DateStyle, infinity and BC dates would otherwise slip through as text.
  assert.throws(() => parseDateAsString("07/08/2031"), RangeError);
  assert.throws(() => parseDateAsString("infinity"), RangeError);
  assert.throws(() => parseDateAsString("0044-03-15 BC"), RangeError);
});
