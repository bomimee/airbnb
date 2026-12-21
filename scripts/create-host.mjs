// Makes the host's account in the database in DATABASE_URL (.env) (PLAN P5-3).
//   npm run create-host -- --email owner@example.com --name "Villa Owner"
//       a new host account; asks for its password (at least 12 characters)
//   npm run create-host -- --email guest@example.com --promote
//       makes an existing account (its address confirmed) a host; asks for a
//       new password for it, and its other sign-ins end
// The owner runs it, against the site's database. The password is typed, not
// passed on the command line; with no terminal it is read from the first line
// of standard input.
import readline from "node:readline";
import { askHidden } from "../lib/hiddenPrompt.js";
import { HostAccountError, createHostAccount, parseCreateHostArgs, promoteToHost } from "../lib/hostAccounts.js";

const interrupted = () => process.exit(130);

const readFirstLine = () =>
  new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin });
    let first = null;
    rl.on("line", (line) => {
      if (first === null) first = line;
    });
    rl.on("close", () => resolve(first ?? ""));
  });

const readPassword = async () => {
  if (!process.stdin.isTTY) {
    // Some Windows terminals (Git Bash's mintty, some editors) are not seen as
    // terminals: there the typing shows and is not asked twice.
    console.error("[create-host] No terminal here, so the password cannot be hidden: reading it from the first line of input.");
    console.error("[create-host] To hide it, run this in PowerShell or Windows Terminal (or prefix it with winpty in Git Bash).");
    process.stderr.write("Password for the host account (shown): ");
    return readFirstLine();
  }
  const password = await askHidden("Password for the host account: ", { onInterrupt: interrupted });
  const again = await askHidden("The same password again: ", { onInterrupt: interrupted });
  if (password !== again) throw new HostAccountError("The two passwords are not the same.", "MISMATCH");
  return password;
};

let options;
try {
  options = parseCreateHostArgs(process.argv.slice(2));
} catch (error) {
  console.error(`[create-host] ${error.message}`);
  console.error('Usage: npm run create-host -- --email <address> --name "<name>"   (or --email <address> --promote)');
  process.exit(1);
}

if (!process.env.DATABASE_URL) {
  // db.js reads .env when it loads; check after that too (below).
  await import("dotenv/config");
}
if (!process.env.DATABASE_URL) {
  console.error("[create-host] DATABASE_URL is not set.");
  process.exit(1);
}

// Show which database this is about to change, without the password.
let target = "(unparseable DATABASE_URL)";
try {
  const url = new URL(process.env.DATABASE_URL);
  target = `${url.hostname}${url.port ? `:${url.port}` : ""}${url.pathname}`;
} catch {
  /* keep the placeholder */
}
console.log(`[create-host] ${target}`);

let exitCode = 0;
try {
  const password = await readPassword();
  const user = options.promote
    ? await promoteToHost({ email: options.email, password })
    : await createHostAccount({ email: options.email, name: options.name, password });
  console.log(`[create-host] ${user.email} is a host (account ${user.id}). Sign in on the site with it.`);
} catch (error) {
  console.error(`[create-host] ${error instanceof HostAccountError ? error.message : `failed: ${error.message}`}`);
  exitCode = 1;
} finally {
  const { closePool } = await import("../db.js");
  await closePool();
}
process.exit(exitCode);
