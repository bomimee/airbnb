// Claude Code PreToolUse hook (see .claude/settings.json).
// Reads the pending tool call as JSON on stdin; exit code 2 blocks it and the
// stderr text is shown to the agent. A guardrail against accidents on a live
// booking system — not a security boundary.
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runsLaunchReset, touchesEnvDb } from "./guardRules.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

let input = {};
try {
  input = JSON.parse(readFileSync(0, "utf8") || "{}");
} catch {
  process.exit(0);
}
const tool = input.tool_name || "";
const ti = input.tool_input || {};
const block = (reason) => {
  console.error(`[sentilow guard] BLOCKED: ${reason}`);
  process.exit(2);
};

if (tool === "Edit" || tool === "Write") {
  const file = String(ti.file_path || "");
  const base = path.basename(file);
  if (base === ".env") {
    block(".env holds live credentials and is edited only by the owner. Add new variables to .env.example and tell the user what to set.");
  }
  if (base === "allow-remote-db") {
    block("Only the owner may create .claude/allow-remote-db.");
  }
  process.exit(0);
}

if (tool === "Bash" || tool === "PowerShell") {
  const cmd = String(ti.command || "");

  if (/airbnb_like_schema\.sql/i.test(cmd) && /\b(psql|pg_restore|node|npx|cat|type|Get-Content)\b/i.test(cmd) && /\b(psql|DATABASE_URL|pool|query)\b/i.test(cmd)) {
    block("sql/airbnb_like_schema.sql starts with DROP TABLE ... CASCADE. Never execute it against any database.");
  }
  if (/\b(DROP\s+(TABLE|DATABASE|SCHEMA)|TRUNCATE\s+)/i.test(cmd) && /\b(psql|DATABASE_URL|neon)\b/i.test(cmd)) {
    block("Destructive SQL from the shell is not allowed. Write a forward-only migration and test it with `npm test`.");
  }
  if (/allow-remote-db/.test(cmd)) {
    block("Only the owner may create or remove .claude/allow-remote-db.");
  }

  // The launch reset (P6-3) deletes every booking, payment and guest account
  // from the database in .env. Only the owner runs it, whatever that database
  // is and even with .claude/allow-remote-db; tests check lib/launchReset.js.
  if (runsLaunchReset(cmd)) {
    block("The launch reset deletes bookings, payments and guest accounts from the database in .env. Only the owner runs it (docs/DEPLOY.md). Test lib/launchReset.js with `npm test` instead.");
  }

  // The server, migrations, create-host, move-photos, close-account and
  // copy-photos all use the DATABASE_URL in .env (scripts/harness/guardRules.mjs).
  // If that is a remote database it may be the production one.
  if (touchesEnvDb(cmd) && !existsSync(path.join(ROOT, ".claude", "allow-remote-db"))) {
    let remote = false;
    try {
      const m = readFileSync(path.join(ROOT, ".env"), "utf8").match(/^DATABASE_URL\s*=\s*(.+)$/m);
      if (m) {
        const host = new URL(m[1].trim().replace(/^["']|["']$/g, "")).hostname;
        remote = !["localhost", "127.0.0.1", "::1", "[::1]"].includes(host);
      }
    } catch {
      remote = true;
    }
    if (remote) {
      block("`.env` points at a remote database: server.js writes to it on boot, `npm run migrate` changes its schema, create-host, move-photos and close-account change its rows, and copy-photos reads it (the owner runs those). Use `npm run dev:local` (embedded local DB, migrates itself) or `npm test` instead. If the owner confirms .env is a disposable dev database they can create the empty file .claude/allow-remote-db.");
    }
  }
}
process.exit(0);
