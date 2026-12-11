// Forward-only schema migrations: sql/migrations/NNN_short_name.sql, applied in
// order, each in its own transaction, and recorded in schema_migrations with a
// checksum. An applied file must never change; add a new file instead.
//
//   runMigrations(pool)       apply what is pending (npm run migrate, dev-local, tests)
//   getMigrationStatus(pool)  read-only; server.js refuses to boot unless it is clean
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "sql", "migrations");

const FILE_PATTERN = /^(\d{3})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/;

// Transaction-level advisory lock, so it also holds behind a transaction-mode
// pooler (Neon's -pooler endpoints). Two int4 keys live in a different lock key
// space from single bigint keys (per-villa booking locks), so they cannot collide.
const LOCK_SQL = "SELECT pg_advisory_xact_lock(1397642316, 1)"; // 0x534E544C "SNTL", 1 = migrations

const CREATE_HISTORY_SQL = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    checksum TEXT NOT NULL,
    applied_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
  )`;

// Git on Windows may check files out with CRLF, and some editors add a BOM;
// neither is an edit.
const BOM = String.fromCharCode(0xfeff);
export const normalizeSql = (text) => (text.startsWith(BOM) ? text.slice(1) : text).replace(/\r\n/g, "\n");
export const checksumOf = (text) => createHash("sha256").update(normalizeSql(text)).digest("hex");

export const readMigrations = async (dir = MIGRATIONS_DIR) => {
  const files = (await readdir(dir)).filter((file) => file.toLowerCase().endsWith(".sql"));
  const byVersion = new Map();
  for (const file of files) {
    const match = FILE_PATTERN.exec(file);
    if (!match) {
      throw new Error(`Migration file name must look like 001_short_name.sql (lowercase, digits, _): ${file}`);
    }
    const [, version, name] = match;
    if (byVersion.has(version)) {
      throw new Error(`Two migrations share version ${version}: ${byVersion.get(version).file} and ${file}`);
    }
    const sql = normalizeSql(await readFile(path.join(dir, file), "utf8"));
    byVersion.set(version, { version, name, file, sql, checksum: checksumOf(sql) });
  }
  return [...byVersion.values()].sort((a, b) => a.version.localeCompare(b.version));
};

const readApplied = async (queryable) => {
  const columns = (
    await queryable.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'schema_migrations'`,
    )
  ).rows.map((row) => row.column_name);
  if (columns.length === 0) return new Map();
  // A schema_migrations table from another tool (e.g. the runner on the old
  // `test` branch: version + applied_at only) means unknown code changed this
  // database. Say so instead of failing on a missing column.
  if (!["version", "name", "checksum"].every((column) => columns.includes(column))) {
    const recorded = columns.includes("version")
      ? (await queryable.query("SELECT version::text AS version FROM schema_migrations ORDER BY 1")).rows.map((r) => r.version)
      : [];
    throw new Error(
      `schema_migrations exists but was not created by this runner (columns: ${columns.join(", ")}; ` +
        `recorded: ${recorded.join(", ") || "none"}). Another migration tool has changed this database. ` +
        "Nothing was changed; the owner must check its schema and decide how to continue before migrating.",
    );
  }
  const result = await queryable.query("SELECT version, name, checksum FROM schema_migrations ORDER BY version");
  return new Map(result.rows.map((row) => [row.version, row]));
};

const compare = (migrations, applied) => {
  const known = new Set(migrations.map((m) => m.version));
  const latestApplied = [...applied.keys()].sort().at(-1) ?? null;
  const pending = migrations.filter((m) => !applied.has(m.version));
  return {
    applied: migrations.filter((m) => applied.has(m.version)),
    pending,
    // Applied, but the file no longer matches what ran.
    modified: migrations.filter((m) => applied.has(m.version) && applied.get(m.version).checksum !== m.checksum),
    // Pending but numbered below something already applied (e.g. from a merged branch).
    outOfOrder: latestApplied ? pending.filter((m) => m.version < latestApplied) : [],
    // Recorded in the database but missing here: this code is older than the schema.
    unknown: [...applied.keys()].filter((version) => !known.has(version)),
  };
};

const files = (list) => list.map((m) => m.file).join(", ");

// Problems that stop both the runner and the server.
const historyProblems = (status) => {
  const problems = [];
  if (status.modified.length) {
    problems.push(
      `Applied migrations were edited after they ran: ${files(status.modified)}. ` +
        "Restore the original file and put the change in a new migration.",
    );
  }
  if (status.outOfOrder.length) {
    problems.push(
      `Migrations are numbered below one that is already applied: ${files(status.outOfOrder)}. ` +
        "Renumber them after the latest applied migration.",
    );
  }
  return problems;
};

// Returns "" when the database matches sql/migrations, otherwise why it does not.
export const describeSchemaProblems = (status) => {
  const problems = historyProblems(status);
  if (status.pending.length) {
    problems.push(`Database schema is behind: pending migrations ${files(status.pending)}. Run \`npm run migrate\` against this database first.`);
  }
  return problems.join("\n");
};

export const getMigrationStatus = async (pool, { dir = MIGRATIONS_DIR } = {}) =>
  compare(await readMigrations(dir), await readApplied(pool));

const inTransaction = async (client, work) => {
  await client.query("BEGIN");
  try {
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      error.connectionBroken = rollbackError;
    }
    throw error;
  }
};

const explain = (error) => {
  let text = error.message;
  if (error.hint) text += ` (${error.hint})`;
  if (error.code === "55P03") text += " Another session holds a lock on a table this migration changes; run it again.";
  return text;
};

// Applies pending migrations in version order. Safe to run concurrently (the
// lock serialises runners and each re-checks the history under it). Throws
// before applying anything if an applied file was edited or numbering is out of
// order. A failing file is rolled back completely and the error names it.
// lockTimeout bounds how long a migration waits for a table lock, so a live
// server's queries do not queue behind it; it starts after the runner lock.
export const runMigrations = async (pool, { dir = MIGRATIONS_DIR, log = console.log, lockTimeout = "5s" } = {}) => {
  const migrations = await readMigrations(dir);
  const client = await pool.connect();
  let destroyClient = false;
  // A migration reports what it changed in existing rows with RAISE NOTICE
  // (SQLSTATE 00000). They are logged only once its transaction commits, since a
  // rolled-back file changed nothing. Other notices ("already exists, skipping")
  // are not logged.
  let notices = null;
  const onNotice = (notice) => {
    if (notices && notice.code === "00000") notices.push(notice.message);
  };
  client.on("notice", onNotice);
  try {
    await inTransaction(client, async () => {
      await client.query(LOCK_SQL);
      await client.query(CREATE_HISTORY_SQL);
    });

    const status = compare(migrations, await readApplied(client));
    const problems = historyProblems(status);
    if (problems.length) throw new Error(problems.join("\n"));
    if (status.unknown.length) {
      log(`[migrate] warning: the database has migrations this code does not know: ${status.unknown.join(", ")}`);
    }

    const applied = [];
    for (const migration of status.pending) {
      notices = [];
      try {
        const ran = await inTransaction(client, async () => {
          await client.query(LOCK_SQL);
          await client.query("SELECT set_config('lock_timeout', $1, true)", [lockTimeout]);
          const existing = await client.query("SELECT checksum FROM schema_migrations WHERE version = $1", [migration.version]);
          if (existing.rowCount) {
            // Another runner applied it while this one waited for the lock.
            if (existing.rows[0].checksum !== migration.checksum) {
              throw new Error(`${migration.file} was applied concurrently from a different file content`);
            }
            return false;
          }
          await client.query(migration.sql);
          await client.query(
            "INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)",
            [migration.version, migration.name, migration.checksum],
          );
          return true;
        });
        if (ran) {
          applied.push(migration.file);
          log(`[migrate] applied ${migration.file}`);
          for (const message of notices) log(`[migrate] ${migration.file}: ${message}`);
        }
      } catch (error) {
        throw new Error(`Migration ${migration.file} failed and was rolled back: ${explain(error)}`, { cause: error });
      } finally {
        notices = null;
      }
    }
    return { applied };
  } catch (error) {
    // A connection that could not even roll back must not go back to the pool.
    if (error.connectionBroken || error.cause?.connectionBroken) destroyClient = true;
    throw error;
  } finally {
    client.off("notice", onNotice);
    client.release(destroyClient || undefined);
  }
};
