// Closes a guest's account when they ask (PLAN #131; lib/accountClose.js says
// what is cleared and what is kept), in the database in DATABASE_URL.
//   npm run close-account -- --email guest@example.com
//       shows the account and its bookings; changes nothing
//   npm run close-account -- --email guest@example.com --apply
//       closes it, once you type the account's number shown above
// DATABASE_URL comes from the shell if it is set there (dotenv does not
// override it), otherwise from .env; the script says which.
// The owner runs it, against the site's database. It cannot be undone: the
// name and address are not kept anywhere.
import process from "node:process";
import readline from "node:readline/promises";
import { AccountCloseError, accountCloseReport, closeGuestAccount, parseCloseAccountArgs } from "../lib/accountClose.js";

let options;
try {
  options = parseCloseAccountArgs(process.argv.slice(2));
} catch (error) {
  console.error(`[close-account] ${error.message}`);
  console.error("Usage: npm run close-account -- --email <address> [--apply]");
  process.exit(1);
}

// Before db.js loads .env.
const source = process.env.DATABASE_URL ? "your shell" : ".env";
const db = await import("../db.js");

let host = null;
let databaseName = "";
try {
  const url = new URL(process.env.DATABASE_URL);
  host = url.hostname || null;
  databaseName = decodeURIComponent(url.pathname.replace(/^\//, ""));
} catch {
  /* reported below */
}

const say = (line) => console.log(`[close-account] ${line}`);

const ask = async (question) => {
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await prompt.question(`[close-account] ${question}`)).trim();
  } finally {
    prompt.close();
  }
};

let exitCode = 0;
try {
  if (!host) throw new Error(`DATABASE_URL (from ${source}) is not a database address`);
  say(`database ${databaseName || "(no name)"} on ${host} (DATABASE_URL from ${source})`);
  const report = await accountCloseReport({ email: options.email });
  if (!report) throw new AccountCloseError(`No account has the address ${options.email}. Nothing was changed.`, "NOT_FOUND");
  const { user } = report;
  const signIn = [user.hasPassword && "password", user.hasGoogle && "Google"].filter(Boolean).join(" and ") || "none";
  say(`account ${user.id}: ${user.name} <${user.email}>, ${user.role}; signs in with ${signIn}`);
  say(`bookings kept: ${report.bookings} (with their payments, refunds, messages and the guest details given for them)`);
  say('the name becomes "Former guest" (on its reviews too); the address, password, Google link and sign-in links are removed');
  if (report.paidWithoutRecord > 0) {
    say(
      `note: ${report.paidWithoutRecord} cancelled booking(s) marked paid have no payment record (from before online payment). ` +
        "Make sure the guest got back what they were owed before closing: you cannot email them afterwards.",
    );
  }
  if (report.problem) throw new AccountCloseError(`${report.problem.message} Nothing was changed.`, report.problem.code);

  if (!options.apply) {
    say(`Nothing was changed. To close it: npm run close-account -- --email ${user.email} --apply`);
  } else {
    if (!process.stdin.isTTY) {
      throw new Error("--apply asks you to type an answer; run it in PowerShell or Windows Terminal (Git Bash's window does not count as a terminal here)");
    }
    const typed = await ask(`This cannot be undone. Type the account's number (${user.id}) to close it: `);
    if (typed !== String(user.id)) {
      say(`That is not ${user.id}. Nothing was changed.`);
      exitCode = 1;
    } else {
      const closed = await closeGuestAccount({ email: user.email, userId: user.id });
      say(
        `Closed: account ${closed.userId} is now "Former guest" <${closed.closedEmail}>; ${closed.linksDeleted} sign-in link(s) deleted, ` +
          `${closed.emailsSkipped} waiting email(s) not sent, ${closed.reviewsRenamed} review(s) renamed, ${closed.bookingsKept} booking(s) kept.`,
      );
      say("Let the guest know it is closed. They may make a new account with the same address later.");
    }
  }
} catch (error) {
  console.error(
    `[close-account] ${
      error instanceof AccountCloseError
        ? error.message
        : `failed: ${error.message}. Closing is one transaction: unless the connection broke while committing, nothing was changed. Run the preview again to see.`
    }`,
  );
  exitCode = 1;
} finally {
  await db.closePool();
}
process.exit(exitCode);
