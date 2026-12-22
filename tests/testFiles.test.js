// Rules for the test files themselves.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const testFiles = readdirSync("tests").filter((f) => f.endsWith(".test.js"));

test("a filtered run does not fail in files it skips: teardown tolerates an env that never started (PLAN #26)", () => {
  // `npm test -- --test-name-pattern=...` skips `before` in files with no
  // matching test, so `env` stays undefined there and stopping it without `?.`
  // throws a TypeError.
  const offenders = testFiles.filter((file) => /\benv\.stop\(/.test(readFileSync(`tests/${file}`, "utf8")));
  assert.deepEqual(offenders, [], "use env?.stop() in after()");
});
