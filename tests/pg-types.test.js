import { test } from "node:test";
import assert from "node:assert/strict";
import { parseBigintAsNumber } from "../lib/pgTypes.js";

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
