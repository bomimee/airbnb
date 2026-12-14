// Applies pending sql/migrations/*.sql to the database in DATABASE_URL (.env).
//   npm run migrate               apply pending migrations
//   npm run migrate -- --status   show applied/pending, change nothing
// Run it before starting a new server version: server.js refuses to boot while
// a migration is pending. Local development (`npm run dev:local`) and the tests
// apply migrations to their own embedded databases by themselves.
import { closePool, getSchemaStatus, migrateSchema } from "../db.js"; // loads .env
import { describeSchemaProblems } from "../lib/migrations.js";

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set.");
  process.exit(1);
}

// Show which database this is about to touch, without the password.
let target = "(unparseable DATABASE_URL)";
try {
  const url = new URL(process.env.DATABASE_URL);
  target = `${url.hostname}${url.port ? `:${url.port}` : ""}${url.pathname}`;
} catch {
  /* keep the placeholder */
}

let exitCode = 0;
try {
  if (process.argv.includes("--status")) {
    const status = await getSchemaStatus();
    console.log(`[migrate] ${target}`);
    for (const m of status.applied) console.log(`  applied  ${m.file}`);
    for (const m of status.pending) console.log(`  pending  ${m.file}`);
    for (const version of status.unknown) console.log(`  unknown  ${version} (recorded in the database, no file here)`);
    const problems = describeSchemaProblems(status);
    if (problems) {
      console.log(`\n${problems}`);
      exitCode = 1;
    }
  } else {
    console.log(`[migrate] ${target}`);
    const { applied } = await migrateSchema();
    console.log(applied.length ? `[migrate] done, ${applied.length} applied` : "[migrate] already up to date");
  }
} catch (error) {
  console.error(`[migrate] ${error.message}`);
  exitCode = 1;
} finally {
  await closePool().catch(() => {});
}
process.exit(exitCode);
