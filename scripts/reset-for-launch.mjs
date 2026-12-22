// Clears the test data out of the database in DATABASE_URL before launch
// (PLAN P6-3, D1; lib/launchReset.js says what goes and what stays).
//   npm run reset-for-launch              shows what would be deleted and kept; changes nothing
//   npm run reset-for-launch -- --apply   deletes it, once you type the database's host and
//                                         how many bookings it deletes
// DATABASE_URL comes from the shell if it is set there (dotenv does not
// override it), otherwise from .env; the script says which.
// The owner runs it once, right before launch, after a backup of the database
// (on Neon: a branch of it), with the API suspended or not yet deployed.
// docs/DEPLOY.md has the steps around it.
import process from "node:process";
import readline from "node:readline/promises";

const apply = process.argv.includes("--apply");
const unknown = process.argv.slice(2).filter((arg) => arg !== "--apply");
if (unknown.length) {
  console.error(`[reset-for-launch] unknown option ${unknown[0]}. Usage: npm run reset-for-launch [-- --apply]`);
  process.exit(1);
}

// Before db.js loads .env.
const source = process.env.DATABASE_URL ? "your shell" : ".env";
const db = await import("../db.js");
const { launchResetReport, resetForLaunch } = await import("../lib/launchReset.js");

let host = null;
let databaseName = "";
try {
  const url = new URL(process.env.DATABASE_URL);
  host = url.hostname || null;
  databaseName = decodeURIComponent(url.pathname.replace(/^\//, ""));
} catch {
  /* reported below */
}

const say = (line) => console.log(`[reset-for-launch] ${line}`);
const table = (counts) =>
  Object.entries(counts)
    .map(([name, rows]) => `    ${name.padEnd(24)} ${rows}`)
    .join("\n");

const ask = async (question) => {
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await prompt.question(`[reset-for-launch] ${question}`)).trim();
  } finally {
    prompt.close();
  }
};

let exitCode = 0;
try {
  if (!host) throw new Error(`DATABASE_URL (from ${source}) is not a database address`);
  say(`database ${databaseName || "(no name)"} on ${host} (DATABASE_URL from ${source})`);
  const report = await db.withTransaction(async (client) => {
    await client.query("SET TRANSACTION READ ONLY");
    return launchResetReport(client);
  });
  say(`villas: ${report.villas.length ? report.villas.join(", ") : "none"}`);
  say(`would delete (rows):\n${table(report.cleared)}\n    ${"users (guest accounts)".padEnd(24)} ${report.guestAccounts}`);
  say(
    `would keep these accounts, which see every guest's details and get the host emails: ${
      report.keptAccounts.length ? report.keptAccounts.map((a) => `${a.email} (${a.role})`).join(", ") : "none: create the host account afterwards (npm run create-host)"
    }`,
  );
  say(`would keep (rows):\n${table(report.kept)}`);
  if (report.unlisted.length) {
    say(`tables the reset does not know (it will refuse to run): ${report.unlisted.join(", ")}`);
  }

  if (!apply) {
    say("Nothing was changed. Every kept account must be yours. Take a backup first (Neon: a branch of main), then: npm run reset-for-launch -- --apply");
  } else if (report.unlisted.length) {
    say("Not run: the database has tables lib/launchReset.js does not sort. Nothing was changed.");
    exitCode = 1;
  } else {
    if (!process.stdin.isTTY) {
      throw new Error("--apply asks you to type answers; run it in PowerShell or Windows Terminal (Git Bash's window does not count as a terminal here)");
    }
    const typedHost = await ask(`This cannot be undone without the backup. Type the database's host (${host}): `);
    const typedBookings = typedHost === host ? await ask("Type how many bookings it deletes (the number under bookings above): ") : "";
    if (typedHost !== host) {
      say("That is not the host. Nothing was changed.");
      exitCode = 1;
    } else if (typedBookings !== String(report.cleared.bookings)) {
      say(`That is not ${report.cleared.bookings}. Nothing was changed.`);
      exitCode = 1;
    } else {
      const deleted = await db.withTransaction(async (client) => {
        const result = await resetForLaunch(client);
        if (result.bookings !== report.cleared.bookings || result.users !== report.guestAccounts) {
          throw new Error(
            `the data changed since the list above (bookings ${report.cleared.bookings} -> ${result.bookings}, guest accounts ${report.guestAccounts} -> ${result.users}). Nothing was deleted; is the API still running?`,
          );
        }
        return result;
      });
      say(`deleted (rows):\n${table(deleted)}`);
      say("Done. Next: remove .claude/allow-remote-db if it exists, and check the seasons, blocked dates and channel calendars in the host screen (docs/DEPLOY.md).");
    }
  }
} catch (error) {
  if (error.status === 503) {
    // db.js turns a lock wait that timed out into a 503.
    console.error("[reset-for-launch] failed, nothing was changed: another connection is writing to these tables. Suspend the API on Render, then run it again.");
  } else {
    console.error(
      `[reset-for-launch] failed: ${error.message}\n[reset-for-launch] The reset is one transaction, so nothing was changed, unless the connection broke while committing: run the preview again to see what is there.`,
    );
  }
  exitCode = 1;
} finally {
  await db.closePool();
}
process.exit(exitCode);
