// Copies the villas' photos from the site's database into the local test
// database of `npm run dev:local` (PLAN #184; lib/photoCopy.js says what is
// read and replaced), to look at them on the test site.
//   npm run copy-photos      with `npm run dev:local` running
// DATABASE_URL (from the shell if it is set there, otherwise from .env) is
// only read. What is written is always dev:local's database on this computer:
// that address is fixed here, not taken from .env.
// The owner runs it. Running it again brings the photos up to date.
import process from "node:process";
import dotenv from "dotenv";
import pg from "pg";
import { copyPhotos } from "../lib/photoCopy.js";

const say = (line) => console.log(`[copy-photos] ${line}`);
const fail = (message) => {
  console.error(`[copy-photos] ${message}`);
  process.exit(1);
};

if (process.argv.length > 2) fail(`unknown option ${process.argv[2]}. Usage: npm run copy-photos`);

// As scripts/harness/dev-local.mjs starts it.
const LOCAL = { host: "127.0.0.1", port: Number(process.env.DEV_PG_PORT || 54329), database: "sentilow_dev" };

const from = process.env.DATABASE_URL ? "your shell" : ".env";
dotenv.config();
let site;
try {
  site = new URL(process.env.DATABASE_URL);
} catch {
  fail(`DATABASE_URL (from ${from}) is not a database address`);
}
const siteDatabase = decodeURIComponent(site.pathname.replace(/^\//, ""));
const onThisComputer = ["127.0.0.1", "localhost", "[::1]"].includes(site.hostname);
if (onThisComputer && Number(site.port || 5432) === LOCAL.port && siteDatabase === LOCAL.database) {
  fail(`DATABASE_URL (from ${from}) is the local test database itself: there is nothing to copy`);
}

const target = new pg.Client({ ...LOCAL, user: "postgres", password: "postgres", connectionTimeoutMillis: 10_000 });
try {
  await target.connect();
} catch {
  fail("The local test database is not running. Start it with `npm run dev:local`, leave it running, and run this again in another terminal.");
}

const source = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 20_000 });
let exitCode = 0;
try {
  await source.connect();
  say(`reading photos from ${siteDatabase} on ${site.hostname} (DATABASE_URL from ${from}); nothing is changed there`);
  const outcome = await copyPhotos({ source, target, log: say });
  for (const villa of outcome.villas) {
    say(`${villa.villaId}: ${villa.photos} photo(s) copied${villa.replaced ? `, replacing ${villa.replaced} the test database had` : ""}`);
  }
  if (outcome.skipped.length) say(`not copied (no photos, or not a villa of the test database): ${outcome.skipped.join(", ")}`);
  if (outcome.villas.length === 0) {
    say("No photos were copied.");
    exitCode = 1;
  } else {
    say("Done. Reload http://localhost:5173 to see them.");
  }
} catch (error) {
  console.error(`[copy-photos] failed: ${error.message}. The test database's photos are as they were.`);
  exitCode = 1;
} finally {
  await source.end().catch(() => {});
  await target.end().catch(() => {});
}
process.exit(exitCode);
