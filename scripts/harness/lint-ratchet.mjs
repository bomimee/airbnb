// ESLint ratchet: the codebase started with pre-existing lint errors. This fails
// only when the error count goes UP, and lowers the stored baseline when it goes
// down, so the number can only shrink. When it reaches 0, replace this script
// with plain `eslint .` in the verify step (PLAN P6-1).
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const BASELINE_FILE = "scripts/harness/lint-baseline.json";
const run = spawnSync(process.execPath, ["node_modules/eslint/bin/eslint.js", ".", "-f", "json"], {
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
let results;
try {
  results = JSON.parse(run.stdout);
} catch {
  console.error("ESLint did not produce JSON output:\n", run.stdout, run.stderr);
  process.exit(1);
}
const errors = results.reduce((sum, r) => sum + r.errorCount, 0);

if (process.argv.includes("--init")) {
  writeFileSync(BASELINE_FILE, JSON.stringify({ maxErrors: errors }, null, 2) + "\n");
  console.log(`lint baseline initialised at ${errors} errors`);
  process.exit(0);
}

const { maxErrors } = JSON.parse(readFileSync(BASELINE_FILE, "utf8"));
if (errors > maxErrors) {
  console.error(`✖ lint: ${errors} errors, baseline is ${maxErrors}. New errors:`);
  for (const r of results) {
    for (const m of r.messages.filter((m) => m.severity === 2)) {
      console.error(`  ${r.filePath}:${m.line}:${m.column}  ${m.ruleId}  ${m.message.split("\n")[0]}`);
    }
  }
  console.error("(The list shows all errors; compare with `git stash && npm run lint` if unsure which are new.)");
  process.exit(1);
}
if (errors < maxErrors) {
  writeFileSync(BASELINE_FILE, JSON.stringify({ maxErrors: errors }, null, 2) + "\n");
  console.log(`✔ lint: ${errors} errors (baseline lowered from ${maxErrors} — commit ${BASELINE_FILE})`);
} else {
  console.log(`✔ lint: ${errors} errors (baseline ${maxErrors}, no regression)`);
}
