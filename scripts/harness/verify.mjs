// Single gate for "is this task done?":  npm run verify
//   1. lint ratchet (no new ESLint errors)
//   2. production build of the frontend
//   3. API tests against an embedded PostgreSQL (never the .env database)
// Also reports `todo` tests that now pass, so the flag gets removed.
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

// The full TAP output of the last test run, for failures that print no failing
// subtest (PLAN #48). .test-tools/ is not committed.
const TAP_LOG = ".test-tools/last-test-run.tap";

const steps = [
  ["lint (ratchet)", ["scripts/harness/lint-ratchet.mjs"]],
  ["build", ["node_modules/vite/bin/vite.js", "build", "--logLevel", "warn"]],
];
for (const [name, args] of steps) {
  console.log(`\n── ${name} ──`);
  const r = spawnSync(process.execPath, args, { stdio: "inherit" });
  if (r.status !== 0) {
    console.error(`\n✖ verify failed at: ${name}`);
    process.exit(1);
  }
}

console.log("\n── test ──");
const t = spawnSync(process.execPath, ["scripts/harness/run-tests.mjs", "--test-reporter=tap"], {
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
const lines = t.stdout.split(/\r?\n/);
try {
  mkdirSync(".test-tools", { recursive: true });
  writeFileSync(TAP_LOG, `${t.stdout}\n# ── stderr ──\n${t.stderr ?? ""}`);
} catch {
  /* the log is a convenience */
}

// The YAML block TAP prints under a failed top-level entry: its error, the
// failing hook, the exit code. A file can fail with no failing subtest (an
// after hook that throws, a process that does not exit), and then this block
// is the only clue.
const diagnosticsOf = (entry) => {
  const block = [];
  for (let i = lines.indexOf(entry) + 1; i < lines.length && /^\s/.test(lines[i]); i += 1) {
    if (/^\s+(---|\.\.\.|duration_ms:|type: '(suite|test)')/.test(lines[i])) continue;
    block.push(lines[i].trimStart());
  }
  return block.slice(0, 40);
};
const top = lines.filter((l) => /^(not ok|ok) \d+ - /.test(l));
const failed = top.filter((l) => l.startsWith("not ok") && !/# TODO/i.test(l));
const todoStillFailing = top.filter((l) => l.startsWith("not ok") && /# TODO/i.test(l));
const todoNowPassing = top.filter((l) => l.startsWith("ok") && /# TODO/i.test(l));
const passed = top.filter((l) => l.startsWith("ok") && !/# TODO/i.test(l));

console.log(`passed ${passed.length} · failed ${failed.length} · known gaps (todo) ${todoStillFailing.length}`);
if (todoStillFailing.length) {
  console.log("\nKnown gaps still open (see docs/PLAN.md):");
  for (const l of todoStillFailing) console.log("  " + l.replace(/^not ok \d+ - /, ""));
}
if (todoNowPassing.length) {
  console.log("\n⚠ These todo tests PASS now — remove their `todo` option once the PLAN task is complete:");
  for (const l of todoNowPassing) console.log("  " + l.replace(/^ok \d+ - /, ""));
}
if (failed.length || t.status !== 0) {
  console.error("\n✖ verify failed at: test");
  for (const l of failed) {
    console.error("  " + l);
    for (const d of diagnosticsOf(l)) console.error("    " + d);
  }
  if (!failed.length) console.error(`  the test run exited with ${t.status ?? t.signal}`);
  console.error(`\nFull TAP output: ${TAP_LOG}. Re-run \`npm test\` for live output.`);
  process.exit(1);
}
console.log("\n✔ verify passed");
