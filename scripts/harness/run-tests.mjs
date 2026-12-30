// Runs the test suite with a fixed timezone (Bali, UTC+8) so date bugs that only
// appear east of UTC reproduce on every machine and in CI.
// Extra args are passed through:  npm test -- --test-name-pattern="refund"
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { removeLeftDirs } from "../../tests/helpers/tempDirs.js";

const files = readdirSync("tests")
  .filter((f) => f.endsWith(".test.js"))
  .map((f) => `tests/${f}`);

// Temporary folders of earlier runs that were cut off (PLAN #191), and below
// those of this run's files that were stopped at their time limit.
await removeLeftDirs();

const result = spawnSync(
  process.execPath,
  ["--test", "--test-concurrency=2", "--test-force-exit", "--test-timeout=120000", ...process.argv.slice(2), ...files],
  { stdio: "inherit", env: { ...process.env, TZ: "Asia/Makassar" } },
);
await removeLeftDirs();
process.exit(result.status ?? 1);
