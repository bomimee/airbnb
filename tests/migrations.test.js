// PLAN P1-2: forward-only schema migrations. The runner must succeed on an empty
// database and on one the old boot code built, keep every existing row, and
// refuse edited or misnumbered history. The server only checks; it never
// changes the schema on boot.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pkg from "pg";
import { migrationFilesDir } from "./helpers/tempDirs.js";
import { startTestEnv } from "./helpers/testEnv.js";
import {
  MIGRATIONS_DIR,
  describeSchemaProblems,
  getMigrationStatus,
  readMigrations,
  runMigrations,
} from "../lib/migrations.js";
import { applyLegacyBootSchema, applyLegacyPropertyTables } from "./fixtures/legacyBootSchema.js";
import { addDays } from "../lib/dates.js";
import { DEFAULT_CANCELLATION_POLICY } from "../lib/cancellation.js";

let env;
before(async () => {
  env = await startTestEnv();
});
after(() => env?.stop());

const quiet = { log: () => {} };

const withDatabase = async (work) => {
  const url = await env.createDatabase();
  const pool = new pkg.Pool({ connectionString: url });
  try {
    return await work(pool, url);
  } finally {
    await pool.end();
  }
};

const migrationDir = async (files) => {
  const dir = migrationFilesDir();
  for (const [name, sql] of Object.entries(files)) await writeFile(path.join(dir, name), sql);
  return dir;
};

const tablesOf = async (pool) =>
  (await pool.query("SELECT tablename FROM pg_tables WHERE schemaname = current_schema() ORDER BY 1")).rows.map(
    (r) => r.tablename,
  );

const appliedVersions = async (pool) =>
  (await pool.query("SELECT version FROM schema_migrations ORDER BY version")).rows.map((r) => r.version);

const columnsOf = async (pool) =>
  (
    await pool.query(`
      SELECT table_name, column_name, data_type, character_maximum_length, numeric_precision,
             numeric_scale, is_nullable, column_default, is_identity
      FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name <> 'schema_migrations'
      ORDER BY table_name, column_name`)
  ).rows;

// Constraints and indexes by what they enforce, not by name. The old boot code
// left a second unique constraint on properties(villa_id) (named
// properties_villa_id_unique) next to the one CREATE TABLE made; a fresh
// database has one. Both are dropped from the comparison and checked separately
// with hasUniqueIndexOnVillaId.
const isVillaIdUnique = (table, definition) => table === "properties" && /UNIQUE .*\(villa_id\)$/.test(definition);

const constraintsOf = async (pool) =>
  (
    await pool.query(`
      SELECT conrelid::regclass::text AS table_name, contype, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE connamespace = current_schema()::regnamespace AND conrelid <> 0
        AND conrelid::regclass::text <> 'schema_migrations'
      ORDER BY 1, 2, 3`)
  ).rows.filter((r) => !isVillaIdUnique(r.table_name, r.definition));

const indexesOf = async (pool) =>
  (
    await pool.query(`
      SELECT tablename AS table_name, regexp_replace(indexdef, 'INDEX \\S+ ON', 'INDEX ON') AS definition
      FROM pg_indexes
      WHERE schemaname = current_schema() AND tablename <> 'schema_migrations'
      ORDER BY 1, 2`)
  ).rows.filter((r) => !isVillaIdUnique(r.table_name, r.definition));

const schemaOf = async (pool) => ({
  columns: await columnsOf(pool),
  constraints: await constraintsOf(pool),
  indexes: await indexesOf(pool),
});

const hasUniqueIndexOnVillaId = async (pool) =>
  (
    await pool.query(`
      SELECT EXISTS (
        SELECT 1 FROM pg_index i
        JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
        WHERE i.indrelid = 'properties'::regclass AND i.indisunique AND i.indnkeyatts = 1
          AND i.indpred IS NULL AND a.attname = 'villa_id'
      ) AS ok`)
  ).rows[0].ok;

const APP_TABLES = [
  "availability_blocks",
  "booking_access_links",
  "booking_events",
  "booking_guest_details",
  "booking_messages",
  "bookings",
  "channel_night_gaps",
  "channel_nights",
  "channel_recordings",
  "competitor_listings",
  "date_pricing",
  "email_outbox",
  "email_texts",
  "email_verifications",
  "exchange_rates",
  "external_calendars",
  "google_sign_in_codes",
  "ical_exports",
  "message_templates",
  "password_resets",
  "payments",
  "photo_deletions",
  "price_seasons",
  "properties",
  "property_photos",
  "property_sections",
  "rate_limit_events",
  "refunds",
  "schema_migrations",
  "site_settings",
  "users",
  "villa_configs",
  "villa_reviews",
  "webhook_events",
];

const allMigrationFiles = async () => (await readMigrations()).map((m) => m.file);

// A directory holding the real migrations up to and including `version`, to
// put a database in the state just before a later one.
const migrationsUpTo = async (version) => {
  const files = {};
  for (const m of await readMigrations()) {
    if (m.version <= version) files[m.file] = await readFile(path.join(MIGRATIONS_DIR, m.file), "utf8");
  }
  return migrationDir(files);
};

// For tests about what the baseline alone does to a database.
const baselineOnlyDir = () => migrationsUpTo("001");

// Each row keeps only the columns it had before, so rows can be compared
// across migrations that add columns.
const sameColumnsAs = (rows, earlierRows) =>
  rows.map((row, i) => Object.fromEntries(Object.keys(earlierRows[i] ?? {}).map((key) => [key, row[key]])));

test("on an empty database the runner creates the full schema, and a second run changes nothing", async () => {
  await withDatabase(async (pool) => {
    const files = await allMigrationFiles();
    const first = await runMigrations(pool, quiet);
    assert.deepEqual(first.applied, files);
    assert.equal(files[0], "001_baseline.sql");
    assert.deepEqual(await tablesOf(pool), APP_TABLES);
    assert.deepEqual(await appliedVersions(pool), files.map((f) => f.slice(0, 3)));
    const schema = await schemaOf(pool);
    assert.ok(await hasUniqueIndexOnVillaId(pool));

    const second = await runMigrations(pool, quiet);
    assert.deepEqual(second.applied, []);
    assert.deepEqual(await schemaOf(pool), schema);
    assert.equal(describeSchemaProblems(await getMigrationStatus(pool)), "");
  });
});

// Every row of every table, to prove the migration rewrites nothing.
const snapshot = async (pool) => {
  const rows = {};
  for (const table of await tablesOf(pool)) {
    if (table === "schema_migrations") continue;
    rows[table] = (await pool.query(`SELECT * FROM ${table} ORDER BY 1`)).rows;
  }
  return rows;
};

test("on a database the old boot code built, the runner succeeds, keeps every row and matches a fresh schema", async () => {
  const fresh = await withDatabase(async (pool) => {
    await runMigrations(pool, quiet);
    return schemaOf(pool);
  });

  await withDatabase(async (pool) => {
    // The old server ran this on every boot; run it twice like two restarts.
    for (let boot = 0; boot < 2; boot++) {
      await applyLegacyBootSchema(pool);
      await applyLegacyPropertyTables(pool);
    }
    const user = await pool.query(
      `INSERT INTO users (email, name, password_hash, role) VALUES ('old@example.test', 'Old Guest', 'x', 'guest') RETURNING id`,
    );
    const guestId = user.rows[0].id;
    await pool.query(`INSERT INTO villa_configs (villa_id, config) VALUES ('sunrise', '{"name":"Sunrise","price":180}')`);
    const property = await pool.query(
      `INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('sunrise', 'Sunrise', 180, 4) RETURNING id`,
    );
    await pool.query(`INSERT INTO property_sections (property_id, section_key, section_name) VALUES ($1, 'pool', 'Pool')`, [
      property.rows[0].id,
    ]);
    await pool.query(`INSERT INTO property_photos (property_id, image_url, is_cover) VALUES ($1, 'https://photos.example.test/a.jpg', TRUE)`, [
      property.rows[0].id,
    ]);
    const booking = await pool.query(
      `INSERT INTO bookings (booking_number, villa_id, guest_id, check_in_date, check_out_date, nights,
         price_per_night, total_amount, payment_status, booking_status)
       VALUES ('BK-OLD-1', 'sunrise', $1, '2031-07-08', '2031-07-10', 2, 180, 453.20, 'paid', 'confirmed') RETURNING id`,
      [guestId],
    );
    await pool.query(
      `INSERT INTO payments (booking_id, provider, provider_reference, amount, currency, status)
       VALUES ($1, 'stripe', 'pi_old', 453.20, 'USD', 'succeeded')`,
      [booking.rows[0].id],
    );
    await pool.query(`INSERT INTO villa_reviews (villa_id, guest_id, guest_name, rating, comment) VALUES ('sunrise', $1, 'Old Guest', 5, 'Lovely')`, [
      guestId,
    ]);
    await pool.query(`INSERT INTO availability_blocks (villa_id, block_date, reason) VALUES ('sunrise', '2031-08-01', 'maintenance')`);
    await pool.query(
      `INSERT INTO date_pricing (villa_id, start_date, end_date, price_per_night, label) VALUES ('sunrise', '2031-12-20', '2032-01-05', 250, 'Peak')`,
    );
    const before = await snapshot(pool);

    const baseline = await runMigrations(pool, { dir: await baselineOnlyDir(), ...quiet });
    assert.deepEqual(baseline.applied, ["001_baseline.sql"]);
    assert.deepEqual(await snapshot(pool), before, "the baseline changed existing rows");

    const rest = await runMigrations(pool, quiet);
    assert.deepEqual(rest.applied, (await allMigrationFiles()).slice(1));
    const after = await snapshot(pool);
    // 002 turns each one-night block into the range [block_date, block_date + 1).
    // 006 marks every existing block as the host's own (P1-7).
    assert.deepEqual(
      after.availability_blocks,
      before.availability_blocks.map((row) => ({
        ...row,
        start_date: row.block_date,
        end_date: addDays(row.block_date, 1),
        source: "manual",
        external_uid: null,
      })),
    );
    assert.equal(after.availability_blocks[0].start_date, "2031-08-01");
    assert.equal(after.availability_blocks[0].end_date, "2031-08-02");
    // 003 adds hold_expires_at, empty for a confirmed booking; 007 adds hold_extended, false.
    assert.deepEqual(after.bookings.map((row) => row.hold_expires_at), [null]);
    assert.deepEqual(after.bookings.map((row) => row.hold_extended), [false]);
    // Otherwise every row stays as it was.
    for (const table of Object.keys(before)) {
      if (table === "availability_blocks") continue;
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `a migration changed rows of ${table}`);
    }
    const upgraded = await schemaOf(pool);
    assert.deepEqual(upgraded.columns, fresh.columns, "an upgraded database has different columns from a fresh one");
    assert.deepEqual(upgraded.constraints, fresh.constraints, "an upgraded database has different constraints");
    assert.deepEqual(upgraded.indexes, fresh.indexes, "an upgraded database has different indexes");
    assert.ok(await hasUniqueIndexOnVillaId(pool));
    assert.deepEqual((await runMigrations(pool, quiet)).applied, []);
  });
});

test("an older properties table (required slug and host, no villa_id) is upgraded without touching its rows", async () => {
  await withDatabase(async (pool) => {
    await applyLegacyBootSchema(pool); // users etc., but not properties
    const host = await pool.query(`INSERT INTO users (email, name, role) VALUES ('host@example.test', 'Host', 'host') RETURNING id`);
    await pool.query(`
      CREATE TABLE properties (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        host_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        slug VARCHAR(255) NOT NULL UNIQUE,
        title VARCHAR(255) NOT NULL,
        description TEXT NOT NULL,
        location VARCHAR(255) NOT NULL
      )`);
    await pool.query(
      `INSERT INTO properties (host_id, slug, title, description, location) VALUES ($1, 'old-villa', 'Old Villa', 'Desc', 'Ubud')`,
      [host.rows[0].id],
    );

    await runMigrations(pool, quiet);

    const old = await pool.query("SELECT host_id, slug, title, description, location, villa_id, price_per_night, status FROM properties");
    assert.deepEqual(old.rows, [
      {
        host_id: host.rows[0].id,
        slug: "old-villa",
        title: "Old Villa",
        description: "Desc",
        location: "Ubud",
        villa_id: null,
        price_per_night: "0.00",
        status: "active",
      },
    ]);
    const nullable = await pool.query(`
      SELECT column_name, is_nullable FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'properties'
        AND column_name IN ('host_id', 'slug', 'title', 'description', 'location')
      ORDER BY column_name`);
    assert.deepEqual(
      nullable.rows.map((r) => [r.column_name, r.is_nullable]),
      [["description", "YES"], ["host_id", "YES"], ["location", "YES"], ["slug", "YES"], ["title", "YES"]],
    );
    assert.ok(await hasUniqueIndexOnVillaId(pool));
    // The insert the app and the test helpers use now works, including ON CONFLICT (villa_id).
    await pool.query(`INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('sunset', 'Sunset', 220, 6)`);
    await pool.query(`INSERT INTO properties (villa_id, title) VALUES ('sunset', 'Again') ON CONFLICT (villa_id) DO NOTHING`);
  });
});

test("server.js refuses to boot while a migration is pending, and creates nothing", async () => {
  const serverUrl = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "server.js")).href;
  const boot = (databaseUrl) => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "sentilow-boot-")); // no .env here
    const childEnv = {
      ...process.env,
      DATABASE_URL: databaseUrl,
      JWT_SECRET: "boot-test-secret",
      GOOGLE_CLIENT_ID: "",
      GOOGLE_CLIENT_SECRET: "",
    };
    delete childEnv.NODE_TEST_CONTEXT;
    delete childEnv.PORT;
    try {
      return spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `const { startServer } = await import(${JSON.stringify(serverUrl)});
           const server = await startServer(0);
           server.on("listening", () => process.exit(0));`,
        ],
        { cwd, env: childEnv, encoding: "utf8", timeout: 60_000 },
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };

  await withDatabase(async (pool, url) => {
    const refused = boot(url);
    assert.notEqual(refused.status, 0, "server booted on an unmigrated database");
    assert.match(refused.stderr, /pending migrations 001_baseline\.sql/);
    assert.match(refused.stderr, /npm run migrate/);
    assert.deepEqual(await tablesOf(pool), [], "booting changed the schema");

    await runMigrations(pool, quiet);
    const started = boot(url);
    assert.equal(started.status, 0, started.stderr);
    assert.match(started.stdout, /Server listening/);
  });
});

test("an applied migration that was edited stops the runner and the server; line endings alone do not count", async () => {
  const dir = await migrationDir({ "001_first.sql": "CREATE TABLE t1 (id INT);\n" });
  await withDatabase(async (pool) => {
    assert.deepEqual((await runMigrations(pool, { dir, ...quiet })).applied, ["001_first.sql"]);

    // Git on Windows may check the same file out with CRLF.
    await writeFile(path.join(dir, "001_first.sql"), "CREATE TABLE t1 (id INT);\r\n");
    assert.deepEqual((await runMigrations(pool, { dir, ...quiet })).applied, []);

    await writeFile(path.join(dir, "001_first.sql"), "CREATE TABLE t1 (id BIGINT);\n");
    await writeFile(path.join(dir, "002_second.sql"), "CREATE TABLE t2 (id INT);\n");
    await assert.rejects(runMigrations(pool, { dir, ...quiet }), /edited after they ran: 001_first\.sql/);
    assert.ok(!(await tablesOf(pool)).includes("t2"), "a later migration ran despite the edited history");
    assert.match(describeSchemaProblems(await getMigrationStatus(pool, { dir })), /edited after they ran: 001_first\.sql/);
  });
});

test("a failing migration is rolled back entirely and the ones after it do not run", async () => {
  const dir = await migrationDir({
    "001_ok.sql": "CREATE TABLE ok_table (id INT);\n",
    "002_broken.sql": "CREATE TABLE half_table (id INT);\nSELECT * FROM no_such_table;\n",
    "003_after.sql": "CREATE TABLE after_table (id INT);\n",
  });
  await withDatabase(async (pool) => {
    await assert.rejects(runMigrations(pool, { dir, ...quiet }), /002_broken\.sql failed and was rolled back.*no_such_table/s);
    const tables = await tablesOf(pool);
    assert.ok(tables.includes("ok_table"));
    assert.ok(!tables.includes("half_table"), "a failed migration left part of its changes");
    assert.ok(!tables.includes("after_table"));
    assert.deepEqual(await appliedVersions(pool), ["001"]);

    // A migration that never applied may still be fixed in place.
    await writeFile(path.join(dir, "002_broken.sql"), "CREATE TABLE half_table (id INT);\n");
    assert.deepEqual((await runMigrations(pool, { dir, ...quiet })).applied, ["002_broken.sql", "003_after.sql"]);
  });
});

test("a migration numbered below one already applied is refused", async () => {
  const dir = await migrationDir({ "001_a.sql": "SELECT 1;\n", "003_c.sql": "SELECT 1;\n" });
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir, ...quiet });
    await writeFile(path.join(dir, "002_b.sql"), "CREATE TABLE late (id INT);\n");
    await assert.rejects(runMigrations(pool, { dir, ...quiet }), /numbered below one that is already applied: 002_b\.sql/);
    assert.ok(!(await tablesOf(pool)).includes("late"));
  });
});

test("migration files must be named NNN_short_name.sql with unique numbers", async () => {
  for (const bad of ["1_short.sql", "001-dash.sql", "001_Upper.sql", "001_.sql"]) {
    const dir = await migrationDir({ [bad]: "SELECT 1;\n" });
    await assert.rejects(readMigrations(dir), /must look like 001_short_name\.sql/, bad);
  }
  const dup = await migrationDir({ "001_a.sql": "SELECT 1;\n", "001_b.sql": "SELECT 1;\n" });
  await assert.rejects(readMigrations(dup), /share version 001/);
  const ok = await migrationDir({ "002_b.sql": "SELECT 2;\n", "001_a.sql": "SELECT 1;\n", "README.md": "notes" });
  assert.deepEqual((await readMigrations(ok)).map((m) => m.file), ["001_a.sql", "002_b.sql"]);
});

test("two runners at once apply each migration exactly once", async () => {
  await withDatabase(async (pool) => {
    const otherPool = new pkg.Pool({ connectionString: pool.options.connectionString });
    try {
      const results = await Promise.all([runMigrations(pool, quiet), runMigrations(otherPool, quiet)]);
      const files = (await readMigrations()).map((m) => m.file);
      assert.deepEqual(results.flatMap((r) => r.applied).sort(), files);
      assert.deepEqual(await appliedVersions(pool), files.map((f) => f.slice(0, 3)));
    } finally {
      await otherPool.end();
    }
  });
});

test("a database that is ahead of this code (unknown migration) still boots, with a warning from the runner", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, quiet);
    await pool.query("INSERT INTO schema_migrations (version, name, checksum) VALUES ('999', 'from_newer_code', 'x')");
    const status = await getMigrationStatus(pool);
    assert.deepEqual(status.unknown, ["999"]);
    assert.equal(describeSchemaProblems(status), "");
    const lines = [];
    await runMigrations(pool, { log: (line) => lines.push(line) });
    assert.match(lines.join("\n"), /does not know: 999/);
  });
});

// Strips `--` comments so the header text explaining the rules is not flagged.
const statementsOf = (sql) => sql.replace(/--[^\n]*/g, "");

test("migrations never drop tables or columns, truncate, delete rows, or manage their own transaction", async () => {
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql"));
  assert.ok(files.length > 0);
  for (const file of files) {
    const sql = statementsOf(await readFile(path.join(MIGRATIONS_DIR, file), "utf8"));
    assert.doesNotMatch(
      sql,
      /\bDROP\s+(TABLE|COLUMN|SCHEMA|DATABASE|VIEW|TYPE)\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i,
      `${file}: destructive statement. Schema changes are forward-only; data removal needs the owner's approval.`,
    );
    assert.doesNotMatch(sql, /^\s*(BEGIN|COMMIT|ROLLBACK|START\s+TRANSACTION)\s*;/im, `${file}: the runner owns the transaction`);
  }
});

test("the old schema file that starts with DROP TABLE is gone", async () => {
  const sqlDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "sql");
  assert.ok(!(await readdir(sqlDir)).includes("airbnb_like_schema.sql"));
});

test("tables left by an older schema (bookings with property_id/host_id, no villa_id) stop the baseline, and nothing is kept", async () => {
  await withDatabase(async (pool) => {
    // Shape of the bookings table in the deleted old schema file.
    await pool.query(`
      CREATE TABLE users (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        google_id VARCHAR(100) UNIQUE, email VARCHAR(255) NOT NULL UNIQUE, name VARCHAR(255) NOT NULL,
        avatar_url VARCHAR(500), role VARCHAR(20) NOT NULL DEFAULT 'guest', password_hash VARCHAR(255),
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE properties (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        host_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, villa_id VARCHAR(50) NOT NULL UNIQUE,
        title VARCHAR(255) NOT NULL, description TEXT NOT NULL, location VARCHAR(255) NOT NULL
      );
      CREATE TABLE bookings (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        booking_number VARCHAR(50) NOT NULL UNIQUE,
        property_id BIGINT NOT NULL REFERENCES properties(id),
        guest_id BIGINT NOT NULL REFERENCES users(id),
        host_id BIGINT NOT NULL REFERENCES users(id),
        check_in_date DATE NOT NULL, check_out_date DATE NOT NULL,
        guests INT NOT NULL DEFAULT 1, nights INT NOT NULL DEFAULT 1,
        price_per_night NUMERIC(10,2) NOT NULL DEFAULT 0.00, total_amount NUMERIC(10,2) NOT NULL DEFAULT 0.00,
        payment_status VARCHAR(20) NOT NULL DEFAULT 'pending', booking_status VARCHAR(20) NOT NULL DEFAULT 'pending',
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      );`);
    const host = await pool.query(`INSERT INTO users (email, name, role) VALUES ('h@example.test', 'H', 'host') RETURNING id`);
    const property = await pool.query(
      `INSERT INTO properties (host_id, villa_id, title, description, location) VALUES ($1, 'sunrise', 'S', 'D', 'L') RETURNING id`,
      [host.rows[0].id],
    );
    await pool.query(
      `INSERT INTO bookings (booking_number, property_id, guest_id, host_id, check_in_date, check_out_date)
       VALUES ('BK-8492', $1, $2, $2, '2031-07-08', '2031-07-10')`,
      [property.rows[0].id, host.rows[0].id],
    );
    const before = await snapshot(pool);
    const tablesBefore = await tablesOf(pool);

    const failure = await runMigrations(pool, quiet).then(
      () => assert.fail("the baseline accepted a bookings table without villa_id"),
      (error) => error,
    );
    assert.match(failure.message, /001_baseline\.sql failed and was rolled back/);
    assert.match(failure.message, /bookings\.villa_id is missing/);
    assert.match(failure.message, /bookings\.property_id is required/);
    assert.match(failure.message, /bookings\.host_id is required/);
    assert.match(failure.message, /Nothing was changed/);

    assert.deepEqual(await appliedVersions(pool), []);
    assert.deepEqual(await tablesOf(pool), [...tablesBefore, "schema_migrations"].sort(), "the failed baseline left tables behind");
    assert.deepEqual(await snapshot(pool), before);
    const required = await pool.query(
      `SELECT is_nullable FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'properties' AND column_name = 'host_id'`,
    );
    assert.equal(required.rows[0].is_nullable, "NO", "the failed baseline kept its ALTERs");
    assert.match(describeSchemaProblems(await getMigrationStatus(pool)), /pending migrations 001_baseline\.sql/);
  });
});

test("dates and money stored in another type stop the baseline", async () => {
  await withDatabase(async (pool) => {
    await applyLegacyBootSchema(pool);
    await pool.query("ALTER TABLE availability_blocks ALTER COLUMN block_date TYPE TIMESTAMP WITH TIME ZONE");
    await pool.query("ALTER TABLE payments ALTER COLUMN amount TYPE DOUBLE PRECISION");
    await assert.rejects(
      runMigrations(pool, quiet),
      /availability_blocks\.block_date is timestamp with time zone, expected date.*payments\.amount is double precision, expected numeric/s,
    );
  });
});

test("the baseline's column check lists exactly the columns it creates", async () => {
  const sql = await readFile(path.join(MIGRATIONS_DIR, "001_baseline.sql"), "utf8");
  const block = sql.slice(sql.indexOf("WITH expected"), sql.indexOf("actual AS ("));
  assert.ok(block.length > 0, "column check not found in 001_baseline.sql");
  const listed = [...block.matchAll(/\('(\w+)', '(\w+)', (?:NULL|'([\w ]+)')\)/g)].map(([, table, column, type]) => ({
    table,
    column,
    type: type ?? null,
  }));
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await baselineOnlyDir(), ...quiet });
    const actual = await columnsOf(pool);
    assert.deepEqual(
      listed.map((c) => `${c.table}.${c.column}`).sort(),
      actual.map((c) => `${c.table_name}.${c.column_name}`).sort(),
    );
    for (const c of listed.filter((l) => l.type)) {
      const column = actual.find((a) => a.table_name === c.table && a.column_name === c.column);
      assert.equal(column.data_type, c.type, `${c.table}.${c.column}`);
    }
  });
});

test("a schema_migrations table from another migration tool stops the runner and the server with an explanation", async () => {
  await withDatabase(async (pool) => {
    // What the runner on the old `test` branch created.
    await pool.query("CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
    await pool.query("INSERT INTO schema_migrations (version) VALUES ('001_core_stability'), ('002_property_management')");
    const expected = /not created by this runner \(columns: version, applied_at; recorded: 001_core_stability, 002_property_management\)/;
    await assert.rejects(runMigrations(pool, quiet), expected);
    await assert.rejects(getMigrationStatus(pool), expected);
    assert.deepEqual(await tablesOf(pool), ["schema_migrations"]);
  });
});

test("a migration waiting too long for a table lock gives up and rolls back instead of blocking the live server", async () => {
  const dir = await migrationDir({ "001_t.sql": "CREATE TABLE t (id INT);\n" });
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir, ...quiet });
    await writeFile(path.join(dir, "002_alter.sql"), "ALTER TABLE t ADD COLUMN x INT;\n");
    const reader = await pool.connect();
    try {
      await reader.query("BEGIN");
      await reader.query("SELECT * FROM t"); // a request in flight holds a share lock
      await assert.rejects(
        runMigrations(pool, { dir, lockTimeout: "300ms", ...quiet }),
        /002_alter\.sql failed and was rolled back: .*lock timeout.*run it again/s,
      );
      await reader.query("ROLLBACK");
    } finally {
      reader.release();
    }
    assert.deepEqual((await runMigrations(pool, { dir, ...quiet })).applied, ["002_alter.sql"]);
  });
});

// ── 003_booking_holds (PLAN P1-4) ──

// A database at 002 with a guest, ready for bookings made by older code.
const withDatabaseBefore003 = (work) =>
  withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("002"), ...quiet });
    const user = await pool.query(`INSERT INTO users (email, name, role) VALUES ('g@example.test', 'G', 'guest') RETURNING id`);
    let n = 0;
    const addBooking = async ({ status = "confirmed", checkIn, checkOut, createdAt = "NOW()", villaId = "sunrise" }) => {
      n += 1;
      const result = await pool.query(
        `INSERT INTO bookings (booking_number, villa_id, guest_id, check_in_date, check_out_date, booking_status, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, ${createdAt}) RETURNING id`,
        [`BK-OLD-${n}`, villaId, user.rows[0].id, checkIn, checkOut, status],
      );
      return result.rows[0].id;
    };
    return work(pool, addBooking);
  });

const bookingsOf = async (pool) =>
  (await pool.query("SELECT * FROM bookings ORDER BY id")).rows;

test("003: stale pending bookings are cancelled, recent ones get the hold they would have had, and the runner says so", async () => {
  await withDatabaseBefore003(async (pool, addBooking) => {
    const stale = await addBooking({ status: "pending", checkIn: "2031-07-08", checkOut: "2031-07-10", createdAt: "NOW() - INTERVAL '2 hours'" });
    // A stale hold overlapping a confirmed stay was possible before (only
    // confirmed rows were checked); it must not stop the constraint.
    const confirmed = await addBooking({ checkIn: "2031-07-09", checkOut: "2031-07-12" });
    const recent = await addBooking({ status: "pending", checkIn: "2031-08-01", checkOut: "2031-08-03", createdAt: "NOW() - INTERVAL '5 minutes'" });
    const undated = await addBooking({ status: "pending", checkIn: "2031-09-01", checkOut: "2031-09-03", createdAt: "NULL" });
    // A checkout that was started: its payment row stays 'pending' if the
    // webhook never arrived, so the owner is told to check it.
    await pool.query(
      `INSERT INTO payments (booking_id, provider, provider_reference, amount, status) VALUES ($1, 'stripe', 'pi_lost', 100, 'pending')`,
      [stale],
    );
    const before = await bookingsOf(pool);

    const lines = [];
    const result = await runMigrations(pool, { log: (line) => lines.push(line) });
    assert.ok(result.applied.includes("003_booking_holds.sql"));
    const log = lines.join("\n");
    assert.match(log, /003_booking_holds\.sql: cancelled 2 pending bookings whose hold had expired: BK-OLD-1, BK-OLD-4/);
    assert.match(log, /003_booking_holds\.sql: payment attempts on those bookings; check .* dashboard .*: BK-OLD-1 \(stripe pi_lost pending\)$/m);
    // Only what a migration reports with RAISE NOTICE, not "already exists, skipping".
    assert.doesNotMatch(log, /skipping/);

    const after = await bookingsOf(pool);
    const byId = Object.fromEntries(after.map((row) => [row.id, row]));
    assert.equal(byId[stale].booking_status, "cancelled");
    assert.equal(byId[undated].booking_status, "cancelled");
    assert.equal(byId[recent].booking_status, "pending");
    assert.equal(byId[recent].hold_expires_at.getTime() - byId[recent].created_at.getTime(), 15 * 60 * 1000);
    assert.equal(byId[confirmed].booking_status, "confirmed");
    assert.equal(byId[confirmed].hold_expires_at, null);
    // Nothing else about any row changed, and nothing was deleted (007 adds
    // hold_extended, false for every existing row; 014 cancellation_policy,
    // 015 first_night_amount and 021 price_breakdown, null for every existing row).
    const untouched = (row) => ({ ...row, booking_status: null, updated_at: null, hold_expires_at: null });
    assert.deepEqual(
      after.map(untouched),
      before.map((row) =>
        untouched({
          ...row,
          hold_expires_at: null,
          hold_extended: false,
          cancellation_policy: null,
          first_night_amount: null,
          price_breakdown: null,
        }),
      ),
    );

    await assert.rejects(
      pool.query(`INSERT INTO bookings (booking_number, villa_id, guest_id, check_in_date, check_out_date, booking_status)
                  SELECT 'BK-NEW', 'sunrise', guest_id, '2031-08-02', '2031-08-04', 'confirmed' FROM bookings LIMIT 1`),
      (error) => error.code === "23P01",
    );
  });
});

test("003: active bookings that share a night stop it, and nothing changes", async () => {
  await withDatabaseBefore003(async (pool, addBooking) => {
    await addBooking({ checkIn: "2031-07-08", checkOut: "2031-07-10" });
    await addBooking({ status: "pending", checkIn: "2031-07-09", checkOut: "2031-07-11", createdAt: "NOW() - INTERVAL '1 minute'" });
    await addBooking({ checkIn: "2031-07-10", checkOut: "2031-07-12", villaId: "sunset" }); // other villa
    await addBooking({ status: "pending", checkIn: "2031-07-08", checkOut: "2031-07-10", createdAt: "NOW() - INTERVAL '1 day'" }); // stale
    const before = await bookingsOf(pool);
    const lines = [];
    await assert.rejects(
      runMigrations(pool, { log: (line) => lines.push(line) }),
      /003_booking_holds\.sql failed and was rolled back: active bookings share a night: BK-OLD-1 \(sunrise confirmed 2031-07-08\.\.2031-07-10\) and BK-OLD-2 \(sunrise pending 2031-07-09\.\.2031-07-11\) \(If one of them is a pending booking made in the last 15 minutes/,
    );
    assert.deepEqual(await bookingsOf(pool), before);
    // The stale hold was cancelled before the check failed, then rolled back:
    // the log must not say it was cancelled.
    assert.doesNotMatch(lines.join("\n"), /cancelled/);
    assert.deepEqual(await appliedVersions(pool), ["001", "002"]);
  });
});

test("003: an active booking whose check-out is before its check-in stops it", async () => {
  await withDatabaseBefore003(async (pool, addBooking) => {
    await addBooking({ checkIn: "2031-07-10", checkOut: "2031-07-08" });
    await assert.rejects(runMigrations(pool, quiet), /check-out before check-in: BK-OLD-1/);
    assert.deepEqual(await appliedVersions(pool), ["001", "002"]);
  });
});

test("003: a pending booking with a succeeded payment stops it, and nothing changes", async () => {
  // Money was taken but the booking never confirmed (e.g. a lost Stripe
  // webhook). Cancelling it here would hide that; the owner decides.
  await withDatabaseBefore003(async (pool, addBooking) => {
    const id = await addBooking({ status: "pending", checkIn: "2031-07-08", checkOut: "2031-07-10", createdAt: "NOW() - INTERVAL '30 days'" });
    await pool.query(`INSERT INTO payments (booking_id, provider, provider_reference, amount, status) VALUES ($1, 'stripe', 'pi_x', 100, 'succeeded')`, [id]);
    const before = await bookingsOf(pool);
    await assert.rejects(runMigrations(pool, quiet), /pending bookings with a succeeded payment: BK-OLD-1/);
    assert.deepEqual(await bookingsOf(pool), before);
    assert.deepEqual(await appliedVersions(pool), ["001", "002"]);
  });
});

// ── 004_stay_rules (PLAN P1-5) ──

test("004: existing villas get the default stay rules, and rules that make no sense are refused", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("003"), ...quiet });
    await pool.query(`INSERT INTO properties (villa_id, title, capacity) VALUES ('sunrise', 'Sunrise', 4)`);
    await runMigrations(pool, quiet);
    const { rows } = await pool.query("SELECT capacity, min_nights, max_nights, booking_window_months FROM properties");
    assert.deepEqual(rows, [{ capacity: 4, min_nights: 1, max_nights: 30, booking_window_months: 18 }]);
    for (const change of [
      "min_nights = 0",
      "max_nights = 0",
      "min_nights = 5, max_nights = 4",
      "max_nights = 366",
      "booking_window_months = 0",
      "booking_window_months = 37",
    ]) {
      await assert.rejects(pool.query(`UPDATE properties SET ${change}`), (error) => error.code === "23514", change);
    }
    await pool.query("UPDATE properties SET min_nights = 2, max_nights = 365, booking_window_months = 36");
  });
});

// ── 008_property_pricing (PLAN P2-1) ──

test("008: villas keep their prices and get the fees charged so far; villas whose config showed other values, or with impossible ones, are logged", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("007"), ...quiet });
    const villas = [
      // [villa, properties price, capacity, config]
      ["agree", 180, 4, { price: 180, capacity: 4 }],
      ["agree-text", 220.5, 6, { price: "220.50", capacity: "6" }],
      ["no-copies", 150, 2, { name: "No copies" }],
      ["price-differs", 100, 4, { price: 150, capacity: 4 }],
      ["limit-differs", 100, 4, { price: 100, capacity: 6 }],
      ["garbage", 100, 4, { price: "a lot", capacity: [4] }],
      // Old host screens saved whatever was typed (parseInt(...) || 0).
      ["negative", -1, 0, { price: -1, capacity: 0 }],
    ];
    for (const [villaId, price, capacity, config] of villas) {
      await pool.query(`INSERT INTO villa_configs (villa_id, config) VALUES ($1, $2)`, [villaId, config]);
      await pool.query(`INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ($1, $1, $2, $3)`, [
        villaId,
        price,
        capacity,
      ]);
    }
    const before = (await pool.query("SELECT villa_id, price_per_night, capacity FROM properties ORDER BY villa_id")).rows;
    const configsBefore = (await pool.query("SELECT * FROM villa_configs ORDER BY villa_id")).rows;

    const lines = [];
    assert.deepEqual(
      (await runMigrations(pool, { dir: await migrationsUpTo("008"), log: (line) => lines.push(line) })).applied,
      ["008_property_pricing.sql"],
    );

    assert.deepEqual((await pool.query("SELECT villa_id, price_per_night, capacity FROM properties ORDER BY villa_id")).rows, before);
    assert.deepEqual((await pool.query("SELECT * FROM villa_configs ORDER BY villa_id")).rows, configsBefore);
    const fees = await pool.query("SELECT DISTINCT cleaning_fee, tax_rate, currency FROM properties");
    assert.deepEqual(fees.rows, [{ cleaning_fee: "50.00", tax_rate: "0.1200", currency: "USD" }]);

    const notice = lines.find((line) => line.includes("008_property_pricing.sql: villas whose host screen showed"));
    assert.ok(notice, lines.join("\n"));
    const logged = [...notice.matchAll(/([a-z-]+) \(charged/g)].map((match) => match[1]);
    assert.deepEqual(logged, ["garbage", "limit-differs", "price-differs"]);
    assert.match(notice, /price-differs \(charged 100\.00 USD for 4 guests; host screen showed 150 USD for 4 guests\)/);

    const impossible = lines.find((line) => line.includes("008_property_pricing.sql: villas with a price below 1 USD"));
    assert.match(impossible ?? "", /: negative \(-1\.00 USD a night, 0 guests\)$/);

    for (const change of ["cleaning_fee = -1", "tax_rate = 1", "tax_rate = -0.01", "currency = 'IDR'"]) {
      await assert.rejects(pool.query(`UPDATE properties SET ${change} WHERE villa_id = 'agree'`), (error) => error.code === "23514", change);
    }
    // No check on the price or guest limit: the copy the server makes on boot
    // (INSERT ... ON CONFLICT DO NOTHING) would fail on such a row and stop it.
    await pool.query("UPDATE properties SET price_per_night = -1, capacity = 0 WHERE villa_id = 'agree'");
  });
});

// ── 009_weekend_and_long_stay (PLAN P2-3) ──

test("009: villas keep every price and get no weekend price and no discounts; impossible values are refused", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("008"), ...quiet });
    await pool.query(`INSERT INTO properties (villa_id, title, price_per_night, capacity, cleaning_fee, tax_rate)
                      VALUES ('kept', 'Kept', 180, 4, 42.5, 0.105), ('old', 'Old', -1, 0, 50, 0.12)`);
    const before = (await pool.query("SELECT * FROM properties ORDER BY villa_id")).rows;

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("009"), ...quiet })).applied, ["009_weekend_and_long_stay.sql"]);

    const after = (await pool.query("SELECT * FROM properties ORDER BY villa_id")).rows;
    assert.deepEqual(sameColumnsAs(after, before), before, "no existing value changed");
    assert.equal(Object.keys(after[0]).length, Object.keys(before[0]).length + 3);
    assert.deepEqual(
      after.map((row) => [row.weekend_price, row.weekly_discount, row.monthly_discount]),
      [[null, "0.0000", "0.0000"], [null, "0.0000", "0.0000"]],
    );

    for (const change of ["weekend_price = 0", "weekend_price = -1", "weekly_discount = 1", "weekly_discount = -0.01", "monthly_discount = 1", "monthly_discount = -0.01"]) {
      await assert.rejects(pool.query(`UPDATE properties SET ${change} WHERE villa_id = 'kept'`), (error) => error.code === "23514", change);
    }
    await pool.query("UPDATE properties SET weekend_price = 1, weekly_discount = 0.9999, monthly_discount = 0 WHERE villa_id = 'kept'");
    // The copy the server makes on boot inserts rows without these columns.
    await pool.query("INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('copied', 'Copied', -5, 0)");
  });
});

// ── 010_discount_cap (PLAN P2-3, D12) ──

test("010: discounts are capped at 20%; a villa already above stops it, naming the villa, and nothing changes", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("009"), ...quiet });
    await pool.query(`INSERT INTO properties (villa_id, title, price_per_night, capacity, weekly_discount, monthly_discount)
                      VALUES ('fine', 'Fine', 180, 4, 0.1, 0.2), ('steep', 'Steep', 180, 4, 0.1, 0.35)`);

    const upTo010 = { dir: await migrationsUpTo("010"), ...quiet };
    await assert.rejects(runMigrations(pool, upTo010), /discount above 20%, lower it in the pricing form first: steep \(weekly 0\.1000, monthly 0\.3500\)/);
    assert.deepEqual(
      (await pool.query("SELECT villa_id, weekly_discount, monthly_discount FROM properties ORDER BY villa_id")).rows,
      [
        { villa_id: "fine", weekly_discount: "0.1000", monthly_discount: "0.2000" },
        { villa_id: "steep", weekly_discount: "0.1000", monthly_discount: "0.3500" },
      ],
      "nothing changed",
    );

    await pool.query("UPDATE properties SET monthly_discount = 0.2 WHERE villa_id = 'steep'");
    assert.deepEqual((await runMigrations(pool, upTo010)).applied, ["010_discount_cap.sql"]);
    for (const change of ["weekly_discount = 0.2001", "monthly_discount = 0.25"]) {
      await assert.rejects(pool.query(`UPDATE properties SET ${change} WHERE villa_id = 'fine'`), (error) => error.code === "23514", change);
    }
    await pool.query("UPDATE properties SET weekly_discount = 0.2, monthly_discount = 0 WHERE villa_id = 'fine'");
    await pool.query("INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('copied', 'Copied', 100, 2)");
  });
});

// ── 011_competitor_listings (PLAN P2-6, D13) ──

test("011: a new table of comparable listings; nothing else changes, and impossible values are refused", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("010"), ...quiet });
    await pool.query("INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('kept', 'Kept', 180, 4)");
    const before = (await pool.query("SELECT * FROM properties")).rows;

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("011"), ...quiet })).applied, ["011_competitor_listings.sql"]);
    assert.deepEqual((await pool.query("SELECT * FROM properties")).rows, before, "properties unchanged");

    const insert = (columns, values) =>
      pool.query(
        `INSERT INTO competitor_listings (villa_id, url, name, bedrooms, weekday_price, checked_on${columns})
         VALUES ('kept', $1, 'Villa next door', 3, 200, '2026-12-01'${values})`,
        [`https://www.airbnb.com/rooms/${Math.random()}`],
      );
    await insert("", "");
    const row = (await pool.query("SELECT * FROM competitor_listings")).rows[0];
    assert.deepEqual(
      [row.weekend_price, row.weekly_discount, row.monthly_discount, row.cleaning_fee, row.area, row.note, row.checked_on],
      [null, "0.0000", "0.0000", null, "", "", "2026-12-01"],
    );

    for (const [column, value] of [
      ["weekend_price", "0"],
      ["weekly_discount", "1"],
      ["monthly_discount", "-0.01"],
      ["cleaning_fee", "-1"],
      ["baths", "0"],
      ["max_guests", "0"],
      ["note", "repeat('x', 501)"],
      ["area", "repeat('x', 61)"],
    ]) {
      await assert.rejects(insert(`, ${column}`, `, ${value}`), (error) => error.code === "23514", column);
    }
    for (const url of ["javascript:alert(1)", "ftp://example.com/x"]) {
      await assert.rejects(
        pool.query(
          `INSERT INTO competitor_listings (villa_id, url, name, bedrooms, weekday_price, checked_on)
           VALUES ('kept', $1, 'Bad link', 3, 200, '2026-12-01')`,
          [url],
        ),
        (error) => error.code === "23514",
        url,
      );
    }
    for (const [bedrooms, weekdayPrice] of [[0, 200], [3, 0.99]]) {
      await assert.rejects(
        pool.query(
          `INSERT INTO competitor_listings (villa_id, url, name, bedrooms, weekday_price, checked_on)
           VALUES ('kept', 'https://example.com/a', 'Bad', $1, $2, '2026-12-01')`,
          [bedrooms, weekdayPrice],
        ),
        (error) => error.code === "23514",
        `${bedrooms} bedrooms at ${weekdayPrice}`,
      );
    }
    // The same link twice for one villa is refused; for another villa it is fine.
    const twice = (villaId) =>
      pool.query(
        `INSERT INTO competitor_listings (villa_id, url, name, bedrooms, weekday_price, checked_on)
         VALUES ($1, 'https://www.booking.com/hotel/id/x.html', 'Twice', 3, 200, '2026-12-01')`,
        [villaId],
      );
    await twice("kept");
    await assert.rejects(twice("kept"), (error) => error.code === "23505");
    await twice("other");
  });
});

// ── 012_price_rule_constraints (PLAN P2-8, #65) ──

// Until another connection's statement on `table` waits for a lock, as an
// INSERT does on an exclusion constraint while a conflicting row is uncommitted.
const waitForLockWait = async (pool, table) => {
  for (let i = 0; i < 200; i += 1) {
    const { rows } = await pool.query(
      `SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query LIKE $1 AND pid <> pg_backend_pid()`,
      [`%${table}%`],
    );
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`no statement on ${table} started waiting for a lock`);
};

test("012: rules that share a day, cost under 1 USD or start before year 1 stop it, named, and nothing changes", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("011"), ...quiet });
    const rule = async (villaId, start, end, price) =>
      (await pool.query(
        "INSERT INTO date_pricing (villa_id, start_date, end_date, price_per_night) VALUES ($1, $2, $3, $4) RETURNING id",
        [villaId, start, end, price],
      )).rows[0].id;
    // As text: the app's DATE parser refuses BC dates (lib/dates.js).
    const allRules = async () =>
      (await pool.query("SELECT id, villa_id, start_date::text, end_date::text, price_per_night, label FROM date_pricing ORDER BY id")).rows;
    // Before P2-2 the API let two rules share an end day, and saved 0.10 and BC dates (#44).
    const first = await rule("sunrise", "2027-01-10", "2027-01-15", 300);
    const second = await rule("sunrise", "2027-01-15", "2027-01-20", 250);
    const cheap = await rule("sunset", "2027-02-01", "2027-02-03", 0.1);
    const ancient = await rule("sunset", "0044-03-15 BC", "2027-01-01", 200);
    // Not problems: days in a row, the same days at another villa, the last date there is.
    await rule("sunrise", "2027-01-21", "2027-01-21", 1);
    await rule("sunset", "2027-01-10", "2027-01-20", 180);
    await rule("sunset", "9999-12-31", "9999-12-31", 400);
    const before = await allRules();

    const upTo012 = { dir: await migrationsUpTo("012"), ...quiet };
    const failure = await runMigrations(pool, upTo012).then(
      () => assert.fail("012 applied over rules that break it"),
      (error) => error.message,
    );
    assert.match(failure, /fix these price rules in the host pricing screen first/);
    assert.match(failure, new RegExp(`sharing a day: sunrise #${first} \\(2027-01-10 ~ 2027-01-15\\) and #${second} \\(2027-01-15 ~ 2027-01-20\\)`));
    assert.match(failure, new RegExp(`sunset #${ancient} \\(0044-03-15 BC ~ 2027-01-01 at 200\\.00\\); sunset #${cheap} \\(2027-02-01 ~ 2027-02-03 at 0\\.10\\)`));
    assert.deepEqual(await allRules(), before, "nothing changed");
    assert.equal(
      (await pool.query("SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = 'date_pricing'::regclass AND contype IN ('c', 'x')")).rows[0].n,
      1,
      "only the old end-after-start check",
    );

    await pool.query("UPDATE date_pricing SET start_date = '2027-01-16' WHERE id = $1", [second]);
    await pool.query("UPDATE date_pricing SET price_per_night = 1 WHERE id = $1", [cheap]);
    await pool.query("UPDATE date_pricing SET start_date = '0001-01-01' WHERE id = $1", [ancient]);
    assert.deepEqual((await runMigrations(pool, upTo012)).applied, ["012_price_rule_constraints.sql"]);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM date_pricing")).rows[0].n, before.length, "every rule kept");

    // Written straight to the table, without the server's lock or checks.
    for (const [villaId, start, end] of [
      ["sunrise", "2027-01-15", "2027-01-15"],
      ["sunrise", "2027-01-01", "2027-01-10"],
      ["sunrise", "2027-01-21", "2027-02-01"],
      ["sunset", "9999-12-31", "9999-12-31"],
    ]) {
      await assert.rejects(rule(villaId, start, end, 300), (error) => error.code === "23P01", `${villaId} ${start} ~ ${end}`);
    }
    for (const [start, end, price] of [
      ["2027-03-01", "2027-03-01", 0.99],
      ["2027-03-02", "2027-03-02", 0],
      ["0001-12-31 BC", "2027-03-03", 300],
    ]) {
      await assert.rejects(rule("other", start, end, price), (error) => error.code === "23514", `${start} at ${price}`);
    }
    await rule("sunrise", "2027-01-22", "2027-01-31", 1);
    await rule("other", "2027-01-10", "2027-01-20", 300);
    await pool.query("UPDATE date_pricing SET price_per_night = 280 WHERE id = $1", [first]);
    await assert.rejects(
      pool.query("UPDATE date_pricing SET end_date = '2027-01-16' WHERE id = $1", [first]),
      (error) => error.code === "23P01",
    );
  });
});

test("012: two writes that skip the lock cannot both give a villa's day a price", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, quiet);
    const writer = await pool.connect();
    try {
      await writer.query("BEGIN");
      await writer.query("INSERT INTO date_pricing (villa_id, start_date, end_date, price_per_night) VALUES ('v', '2027-05-01', '2027-05-05', 300)");
      // The second waits for the first to finish, then is refused.
      const second = pool.query("INSERT INTO date_pricing (villa_id, start_date, end_date, price_per_night) VALUES ('v', '2027-05-05', '2027-05-09', 250)");
      const outcome = second.then(() => "saved", (error) => error.code);
      await waitForLockWait(pool, "date_pricing");
      await writer.query("COMMIT");
      assert.equal(await outcome, "23P01");
    } finally {
      writer.release();
    }
    assert.deepEqual(
      (await pool.query("SELECT start_date::text, end_date::text FROM date_pricing")).rows,
      [{ start_date: "2027-05-01", end_date: "2027-05-05" }],
    );
  });
});

// ── 013_price_seasons (PLAN P2-5) ──

test("013: a new table of seasons; nothing else changes, impossible seasons are refused", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("012"), ...quiet });
    await pool.query("INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('kept', 'Kept', 180, 4)");
    await pool.query("INSERT INTO date_pricing (villa_id, start_date, end_date, price_per_night) VALUES ('kept', '2027-01-01', '2027-01-05', 300)");
    const before = {
      properties: (await pool.query("SELECT * FROM properties")).rows,
      rules: (await pool.query("SELECT * FROM date_pricing")).rows,
    };
    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("013"), ...quiet })).applied, ["013_price_seasons.sql"]);
    assert.deepEqual(
      { properties: (await pool.query("SELECT * FROM properties")).rows, rules: (await pool.query("SELECT * FROM date_pricing")).rows },
      before,
      "properties and date rules unchanged",
    );

    const season = (fields) => {
      const row = { villa_id: "kept", name: "High", start_date: "2027-07-01", end_date: "2027-07-31", yearly: false, price_per_night: 250, adjust_rate: null, min_nights: null, ...fields };
      const columns = Object.keys(row);
      return pool.query(
        `INSERT INTO price_seasons (${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *`,
        Object.values(row),
      );
    };
    const saved = (await season({})).rows[0];
    assert.deepEqual(
      [saved.yearly, saved.price_per_night, saved.adjust_rate, saved.min_nights],
      [false, "250.00", null, null],
    );
    for (const [what, fields] of [
      ["no price and no rate", { price_per_night: null }],
      ["both a price and a rate", { adjust_rate: 0.1 }],
      ["a price under 1 USD", { price_per_night: 0.99 }],
      ["a rate under -50%", { price_per_night: null, adjust_rate: -0.5001 }],
      ["a rate over +300%", { price_per_night: null, adjust_rate: 3.0001 }],
      ["no minimum stay of 0", { min_nights: 0 }],
      ["no minimum stay over 365", { min_nights: 366 }],
      ["a blank name", { name: "  " }],
      ["an end before the start", { start_date: "2027-08-02", end_date: "2027-08-01" }],
      ["a date before year 1", { start_date: "0001-12-31 BC", end_date: "2027-08-01" }],
      ["a one-year season over 731 days", { start_date: "2028-01-01", end_date: "2030-01-01" }],
      ["a yearly season over 365 days", { yearly: true, start_date: "2026-03-01", end_date: "2027-03-01" }],
      ["a yearly season starting on February 29", { yearly: true, start_date: "2028-02-29", end_date: "2028-03-10" }],
      ["a yearly season ending on February 29", { yearly: true, start_date: "2028-02-10", end_date: "2028-02-29" }],
    ]) {
      await assert.rejects(season(fields), (error) => error.code === "23514", what);
    }
    // One-year seasons of a villa never share a night (yearly ones are checked by the server).
    await assert.rejects(season({ start_date: "2027-07-31", end_date: "2027-08-05" }), (error) => error.code === "23P01");
    await season({ start_date: "2027-08-01", end_date: "2027-08-05" });
    await season({ villa_id: "other", start_date: "2027-07-15", end_date: "2027-07-20" });
    await season({ yearly: true, start_date: "2026-06-01", end_date: "2026-08-31", price_per_night: null, adjust_rate: 0.2, min_nights: 3 });
    await season({ yearly: true, start_date: "2026-12-20", end_date: "2027-01-05", price_per_night: null, adjust_rate: -0.5 });
    await season({ start_date: "2028-02-20", end_date: "2028-02-29", price_per_night: 1, min_nights: 365 });
  });
});

// ── 014_cancellation_policy (PLAN P3-1) ──

// The default 014 gave villas: half back from 7 days. 015 replaces it (P3-6).
const P3_1_DEFAULT_POLICY = { tiers: [{ daysBefore: 14, refundRate: 1 }, { daysBefore: 7, refundRate: 0.5 }] };

test("014: villas get the D3 policy, existing bookings keep none; no other value changes", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("013"), ...quiet });
    const guestId = (await pool.query(`INSERT INTO users (email, name, role) VALUES ('g@example.test', 'G', 'guest') RETURNING id`)).rows[0].id;
    await pool.query("INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('kept', 'Kept', 180, 4)");
    const booking = await pool.query(
      `INSERT INTO bookings (booking_number, villa_id, guest_id, check_in_date, check_out_date, nights,
         price_per_night, total_amount, payment_status, booking_status)
       VALUES ('BK-OLD-1', 'kept', $1, '2031-07-08', '2031-07-10', 2, 180, 453.20, 'paid', 'confirmed') RETURNING id`,
      [guestId],
    );
    await pool.query(
      `INSERT INTO payments (booking_id, provider, provider_reference, amount, amount_minor, currency, status)
       VALUES ($1, 'paypal', 'ORDER-1', 453.20, 45320, 'USD', 'succeeded')`,
      [booking.rows[0].id],
    );
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("014"), ...quiet })).applied, ["014_cancellation_policy.sql"]);
    const after = await snapshot(pool);
    for (const table of Object.keys(before)) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }
    assert.deepEqual(after.properties[0].cancellation_policy, P3_1_DEFAULT_POLICY, "the P3-1 default");
    assert.equal(after.bookings[0].cancellation_policy, null, "a booking from before keeps none (the server applies the legacy tiers)");

    // A new villa gets the default; a stored policy has a list of tiers.
    await pool.query("INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('new', 'New', 200, 4)");
    assert.deepEqual(
      (await pool.query("SELECT cancellation_policy FROM properties WHERE villa_id = 'new'")).rows[0].cancellation_policy,
      P3_1_DEFAULT_POLICY,
    );
    for (const [table, where] of [["properties", "villa_id = 'kept'"], ["bookings", `id = ${Number(booking.rows[0].id)}`]]) {
      for (const value of ['{"tiers": 14}', '{}', '[]']) {
        await assert.rejects(
          pool.query(`UPDATE ${table} SET cancellation_policy = $1::jsonb WHERE ${where}`, [value]),
          (error) => error.code === "23514",
          `${table}: ${value}`,
        );
      }
    }
    await assert.rejects(
      pool.query("UPDATE properties SET cancellation_policy = NULL WHERE villa_id = 'kept'"),
      (error) => error.code === "23502",
      "a villa always has a policy",
    );
  });
});

// ── 015_first_night_cancellation (PLAN P3-6) ──

test("015: villas on the P3-1 default move to D3, a villa's own policy stays; bookings keep theirs and get no first night", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("014"), ...quiet });
    const guestId = (await pool.query(`INSERT INTO users (email, name, role) VALUES ('g@example.test', 'G', 'guest') RETURNING id`)).rows[0].id;
    const own = { tiers: [{ daysBefore: 30, refundRate: 1 }, { daysBefore: 7, refundRate: 0.5 }] };
    await pool.query("INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('on-default', 'On default', 180, 4)");
    await pool.query(
      "INSERT INTO properties (villa_id, title, price_per_night, capacity, cancellation_policy) VALUES ('own', 'Own', 180, 4, $1::jsonb)",
      [JSON.stringify(own)],
    );
    // One booking made under the P3-1 default, one from before P3-1.
    const booking = (number, policy) =>
      pool.query(
        `INSERT INTO bookings (booking_number, villa_id, guest_id, check_in_date, check_out_date, nights,
           price_per_night, total_amount, payment_status, booking_status, cancellation_policy)
         VALUES ($1, 'on-default', $2, $3, $4, 2, 180, 453.20, 'paid', 'confirmed', $5::jsonb) RETURNING id`,
        [number, guestId, number === "BK-P31" ? "2031-07-08" : "2031-08-08", number === "BK-P31" ? "2031-07-10" : "2031-08-10", policy && JSON.stringify(policy)],
      );
    const madeUnderP31 = (await booking("BK-P31", P3_1_DEFAULT_POLICY)).rows[0].id;
    await booking("BK-OLD", null);
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("015"), ...quiet })).applied, ["015_first_night_cancellation.sql"]);
    const after = await snapshot(pool);
    const withoutPolicy = (rows) =>
      rows.map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => column !== "cancellation_policy")));
    assert.deepEqual(withoutPolicy(after.properties), withoutPolicy(before.properties), "properties: only the policy changes");
    const policies = Object.fromEntries(after.properties.map((row) => [row.villa_id, row.cancellation_policy]));
    assert.deepEqual(policies, { "on-default": DEFAULT_CANCELLATION_POLICY, own }, "the database's D3 is lib/cancellation.js's");
    for (const table of Object.keys(before).filter((table) => table !== "properties")) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }
    assert.deepEqual(after.bookings.map((row) => row.first_night_amount), [null, null]);

    // A new villa gets D3; a first night is never more than the booking's total.
    await pool.query("INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('new', 'New', 200, 4)");
    assert.deepEqual(
      (await pool.query("SELECT cancellation_policy FROM properties WHERE villa_id = 'new'")).rows[0].cancellation_policy,
      DEFAULT_CANCELLATION_POLICY,
    );
    await pool.query("UPDATE bookings SET first_night_amount = 453.20 WHERE id = $1", [madeUnderP31]);
    for (const value of ["453.21", "-0.01"]) {
      await assert.rejects(
        pool.query("UPDATE bookings SET first_night_amount = $2 WHERE id = $1", [madeUnderP31, value]),
        (error) => error.code === "23514",
        value,
      );
    }
  });
});

test("016: a booking whose policy keeps the first night must keep its charge; a P3-1 server's hold after 015 is refused, and one already made stops the migration", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("015"), ...quiet });
    const guestId = (await pool.query(`INSERT INTO users (email, name, role) VALUES ('g@example.test', 'G', 'guest') RETURNING id`)).rows[0].id;
    await pool.query("INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('v', 'V', 180, 4)");
    let night = 0;
    // A booking as a server writes it: P3-1 code knows no first_night_amount.
    const booking = (policy, firstNight) => {
      night += 3;
      return pool.query(
        `INSERT INTO bookings (booking_number, villa_id, guest_id, check_in_date, check_out_date, nights,
           price_per_night, total_amount, payment_status, booking_status, cancellation_policy, first_night_amount)
         VALUES ($1, 'v', $2, '2031-07-01'::date + $3::int, '2031-07-03'::date + $3::int, 2, 180, 453.20, 'paid', 'confirmed', $4::jsonb, $5)
         RETURNING id`,
        [`BK-${night}`, guestId, night, policy && JSON.stringify(policy), firstNight],
      );
    };
    // A P3-1 server ran after 015: its hold copied D3 without the first night.
    const unknown = (await booking(DEFAULT_CANCELLATION_POLICY, null)).rows[0].id;
    await assert.rejects(runMigrations(pool, { dir: await migrationsUpTo("016"), ...quiet }), /016_first_night_known\.sql failed and was rolled back/);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM schema_migrations WHERE version = '016'")).rows[0].n, 0);

    // Once the owner fixes that booking (the query in the file finds it), 016 applies.
    await pool.query("UPDATE bookings SET first_night_amount = 226.60 WHERE id = $1", [unknown]);
    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("016"), ...quiet })).applied, ["016_first_night_known.sql"]);
    await assert.rejects(booking(DEFAULT_CANCELLATION_POLICY, null), (error) => error.code === "23514", "the P3-1 server's hold fails loudly");
    await booking(DEFAULT_CANCELLATION_POLICY, "226.60");
    await booking(P3_1_DEFAULT_POLICY, null);
    await booking(null, null);
  });
});

test("017: payment_status may be partially_refunded; refunds get a kind check, retry attempts and one cancellation refund per booking; no value changes", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("016"), ...quiet });
    const guestId = (await pool.query(`INSERT INTO users (email, name, role) VALUES ('g@example.test', 'G', 'guest') RETURNING id`)).rows[0].id;
    await pool.query("INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('v', 'V', 180, 4)");
    const booking = async (number, night, paymentStatus) =>
      (
        await pool.query(
          `INSERT INTO bookings (booking_number, villa_id, guest_id, check_in_date, check_out_date, nights,
             price_per_night, total_amount, payment_status, booking_status)
           VALUES ($1, 'v', $2, '2031-07-01'::date + $3::int, '2031-07-03'::date + $3::int, 2, 180, 453.20, $4, 'cancelled')
           RETURNING id`,
          [number, guestId, night, paymentStatus],
        )
      ).rows[0].id;
    const paid = await booking("BK-1", 0, "refunded");
    const paymentId = (
      await pool.query(
        `INSERT INTO payments (booking_id, provider, provider_reference, provider_capture_id, amount, amount_minor, currency, status)
         VALUES ($1, 'paypal', 'ORDER-1', 'CAPTURE-1', 453.20, 45320, 'USD', 'refunded') RETURNING id`,
        [paid],
      )
    ).rows[0].id;
    await pool.query(
      `INSERT INTO refunds (booking_id, payment_id, provider, kind, amount_minor, currency, status, provider_refund_id)
       VALUES ($1, $2, 'paypal', 'unconfirmed_payment', 45320, 'USD', 'succeeded', 'REFUND-1')`,
      [paid, paymentId],
    );
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("017"), ...quiet })).applied, ["017_cancellation_refunds.sql"]);
    const after = await snapshot(pool);
    for (const table of Object.keys(before)) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }
    assert.deepEqual(after.refunds.map((row) => row.attempt), [0]);

    // One payment_status check, which knows partially_refunded.
    const checks = await pool.query(
      `SELECT conname FROM pg_constraint
        WHERE conrelid = 'bookings'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%payment_status%'`,
    );
    assert.equal(checks.rowCount, 1);
    await pool.query("UPDATE bookings SET payment_status = 'partially_refunded' WHERE id = $1", [paid]);
    await assert.rejects(pool.query("UPDATE bookings SET payment_status = 'half' WHERE id = $1", [paid]), (error) => error.code === "23514");

    const refund = (kind, bookingId = paid) =>
      pool.query(
        "INSERT INTO refunds (booking_id, payment_id, provider, kind, amount_minor, currency) VALUES ($1, $2, 'paypal', $3, 100, 'USD')",
        [bookingId, paymentId, kind],
      );
    await refund("cancellation");
    await assert.rejects(refund("cancellation"), (error) => error.code === "23505", "one cancellation refund per booking");
    await refund("external");
    await refund("external");
    await assert.rejects(refund("goodwill"), (error) => error.code === "23514", "a kind the code does not know");
    await assert.rejects(pool.query("UPDATE refunds SET attempt = -1"), (error) => error.code === "23514");
  });
});

test("018: refunds remember what a retry took off for refunds made at the provider, 0 for existing rows; no value changes", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("017"), ...quiet });
    const guestId = (await pool.query(`INSERT INTO users (email, name, role) VALUES ('g@example.test', 'G', 'guest') RETURNING id`)).rows[0].id;
    await pool.query("INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('v', 'V', 180, 4)");
    const bookingId = (
      await pool.query(
        `INSERT INTO bookings (booking_number, villa_id, guest_id, check_in_date, check_out_date, nights,
           price_per_night, total_amount, payment_status, booking_status)
         VALUES ('BK-1', 'v', $1, '2031-07-01', '2031-07-03', 2, 180, 453.20, 'paid', 'cancelled')
         RETURNING id`,
        [guestId],
      )
    ).rows[0].id;
    const paymentId = (
      await pool.query(
        `INSERT INTO payments (booking_id, provider, provider_reference, provider_capture_id, amount, amount_minor, currency, status)
         VALUES ($1, 'paypal', 'ORDER-1', 'CAPTURE-1', 453.20, 45320, 'USD', 'succeeded') RETURNING id`,
        [bookingId],
      )
    ).rows[0].id;
    await pool.query(
      `INSERT INTO refunds (booking_id, payment_id, provider, kind, amount_minor, currency, status, attempt)
       VALUES ($1, $2, 'paypal', 'cancellation', 22660, 'USD', 'failed', 1)`,
      [bookingId, paymentId],
    );
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("018"), ...quiet })).applied, ["018_refund_deducted_external.sql"]);
    const after = await snapshot(pool);
    for (const table of Object.keys(before)) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }
    assert.deepEqual(after.refunds.map((row) => Number(row.deducted_external_minor)), [0]);
    await assert.rejects(pool.query("UPDATE refunds SET deducted_external_minor = -1"), (error) => error.code === "23514");
    await assert.rejects(pool.query("UPDATE refunds SET deducted_external_minor = NULL"), (error) => error.code === "23502");
  });
});

test("020: payments and refunds get PayPal's fee, unknown (NULL) for existing rows; no value changes", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("019"), ...quiet });
    const guestId = (await pool.query(`INSERT INTO users (email, name, role) VALUES ('g@example.test', 'G', 'guest') RETURNING id`)).rows[0].id;
    await pool.query("INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('v', 'V', 180, 4)");
    const bookingId = (
      await pool.query(
        `INSERT INTO bookings (booking_number, villa_id, guest_id, check_in_date, check_out_date, nights,
           price_per_night, total_amount, payment_status, booking_status)
         VALUES ('BK-1', 'v', $1, '2031-07-01', '2031-07-03', 2, 180, 453.20, 'refunded', 'confirmed')
         RETURNING id`,
        [guestId],
      )
    ).rows[0].id;
    const paymentId = (
      await pool.query(
        `INSERT INTO payments (booking_id, provider, provider_reference, provider_capture_id, amount, amount_minor, currency, status)
         VALUES ($1, 'paypal', 'ORDER-1', 'CAPTURE-1', 453.20, 45320, 'USD', 'refunded') RETURNING id`,
        [bookingId],
      )
    ).rows[0].id;
    await pool.query(
      `INSERT INTO refunds (booking_id, payment_id, provider, kind, amount_minor, currency, status)
       VALUES ($1, $2, 'paypal', 'external', 45320, 'USD', 'succeeded')`,
      [bookingId, paymentId],
    );
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("020"), ...quiet })).applied, ["020_payment_fees.sql"]);
    const after = await snapshot(pool);
    for (const table of Object.keys(before)) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }
    assert.deepEqual(after.payments.map((row) => row.provider_fee_minor), [null]);
    assert.deepEqual(after.refunds.map((row) => row.provider_fee_returned_minor), [null]);
    await assert.rejects(pool.query("UPDATE payments SET provider_fee_minor = -1"), (error) => error.code === "23514");
    await assert.rejects(pool.query("UPDATE refunds SET provider_fee_returned_minor = -1"), (error) => error.code === "23514");
    await pool.query("UPDATE payments SET provider_fee_minor = 1236");
    await pool.query("UPDATE refunds SET provider_fee_returned_minor = 0");
  });
});

test("022: accounts get an unconfirmed email address (NULL), whatever an older email_verified column says; links are checked; no value changes", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("021"), ...quiet });
    // What the `test` branch's runner left in some databases (#37).
    await pool.query("ALTER TABLE users ADD COLUMN email_verified BOOLEAN NOT NULL DEFAULT false");
    const guestId = (
      await pool.query("INSERT INTO users (email, name, role, email_verified) VALUES ('g@example.test', 'G', 'guest', true) RETURNING id")
    ).rows[0].id;
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("022"), ...quiet })).applied, ["022_email_verification.sql"]);
    const after = await snapshot(pool);
    for (const table of Object.keys(before)) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }
    assert.deepEqual(after.users.map((row) => row.email_verified_at), [null]);
    assert.deepEqual(after.email_verifications, []);

    const addLink = (tokenHash, { userId = guestId, hours = 24 } = {}) =>
      pool.query(
        `INSERT INTO email_verifications (user_id, email, token_hash, expires_at)
         VALUES ($1, 'g@example.test', $2, NOW() + make_interval(hours => $3))`,
        [userId, tokenHash, hours],
      );
    await addLink("a".repeat(64));
    await assert.rejects(addLink("a".repeat(64)), (error) => error.code === "23505", "a token is stored once");
    await assert.rejects(addLink("not a hash"), (error) => error.code === "23514");
    await assert.rejects(addLink("b".repeat(64), { hours: 0 }), (error) => error.code === "23514", "it expires after it is made");
    await assert.rejects(addLink("c".repeat(64), { userId: 999999 }), (error) => error.code === "23503");
  });
});

test("019: booking status changes are checked and recorded from now on; existing bookings keep their values and get no history", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("018"), ...quiet });
    const guestId = (await pool.query(`INSERT INTO users (email, name, role) VALUES ('g@example.test', 'G', 'guest') RETURNING id`)).rows[0].id;
    await pool.query("INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('v', 'V', 180, 4)");
    const booking = async (number, night, status) =>
      (
        await pool.query(
          `INSERT INTO bookings (booking_number, villa_id, guest_id, check_in_date, check_out_date, nights,
             price_per_night, total_amount, payment_status, booking_status)
           VALUES ($1, 'v', $2, '2031-07-01'::date + $3::int, '2031-07-03'::date + $3::int, 2, 180, 360, 'paid', $4)
           RETURNING id`,
          [number, guestId, night, status],
        )
      ).rows[0].id;
    const confirmed = await booking("BK-1", 0, "confirmed");
    const done = await booking("BK-2", 3, "completed");
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("019"), ...quiet })).applied, ["019_booking_events.sql"]);
    const after = await snapshot(pool);
    for (const table of Object.keys(before)) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }
    assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM booking_events")).rows[0].n, 0);

    await pool.query("UPDATE bookings SET booking_status = 'completed' WHERE id = $1", [confirmed]);
    await assert.rejects(
      pool.query("UPDATE bookings SET booking_status = 'confirmed' WHERE id = $1", [done]),
      (error) => error.code === "23514" && error.constraint === "booking_status_transition",
    );
    const events = await pool.query("SELECT booking_id, from_status, to_status, actor, reason FROM booking_events ORDER BY id");
    assert.deepEqual(events.rows, [{ booking_id: confirmed, from_status: "confirmed", to_status: "completed", actor: "unknown", reason: null }]);
  });
});

test("023: seasons may have a weekend price, only with a fixed price; existing seasons get none; no value changes", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("022"), ...quiet });
    await pool.query("INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('v', 'V', 180, 4)");
    await pool.query(
      `INSERT INTO price_seasons (villa_id, name, start_date, end_date, yearly, price_per_night, adjust_rate)
       VALUES ('v', 'Fixed', '2031-07-01', '2031-07-31', false, 250, NULL),
              ('v', 'Up', '2031-08-01', '2031-08-31', false, NULL, 0.2)`,
    );
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("023"), ...quiet })).applied, ["023_season_weekend_price.sql"]);
    const after = await snapshot(pool);
    for (const table of Object.keys(before)) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }
    assert.deepEqual(after.price_seasons.map((row) => row.weekend_price), [null, null]);

    const setWeekend = (name, price) => pool.query("UPDATE price_seasons SET weekend_price = $2 WHERE name = $1", [name, price]);
    await assert.rejects(setWeekend("Up", 300), (error) => error.code === "23514", "not with a percentage");
    await assert.rejects(setWeekend("Fixed", 0.99), (error) => error.code === "23514", "at least 1 USD");
    await setWeekend("Fixed", 1);
    await setWeekend("Fixed", 320.5);
    await setWeekend("Fixed", null);
  });
});

test("024: the email outbox and the host's email wording are new tables; no value changes", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("023"), ...quiet });
    const guestId = (await pool.query(`INSERT INTO users (email, name, role) VALUES ('g@example.test', 'G', 'guest') RETURNING id`)).rows[0].id;
    await pool.query("INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('v', 'V', 180, 4)");
    const bookingId = (
      await pool.query(
        `INSERT INTO bookings (booking_number, villa_id, guest_id, check_in_date, check_out_date, nights,
           price_per_night, total_amount, payment_status, booking_status)
         VALUES ('BK-1', 'v', $1, '2031-07-01', '2031-07-03', 2, 180, 360, 'paid', 'confirmed') RETURNING id`,
        [guestId],
      )
    ).rows[0].id;
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("024"), ...quiet })).applied, ["024_email_outbox.sql"]);
    const after = await snapshot(pool);
    for (const table of Object.keys(before)) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }

    const queue = (key, fields = {}) => {
      const row = { kind: "booking_confirmed", recipient: "g@example.test", status: "pending", sentAt: null, details: "{}", ...fields };
      return pool.query(
        `INSERT INTO email_outbox (kind, booking_id, recipient, dedupe_key, status, sent_at, details)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb) RETURNING *`,
        [row.kind, bookingId, row.recipient, key, row.status, row.sentAt, row.details],
      );
    };
    const row = (await queue("booking_confirmed:1")).rows[0];
    assert.equal(row.status, "pending");
    assert.equal(row.attempts, 0);
    assert.deepEqual(row.details, {});
    await assert.rejects(queue("booking_confirmed:1"), (error) => error.code === "23505", "one email per event and recipient");
    await assert.rejects(queue("a", { kind: "newsletter" }), (error) => error.code === "23514", "booking emails only");
    await assert.rejects(queue("b", { recipient: "not an address" }), (error) => error.code === "23514");
    await assert.rejects(queue("c", { status: "sent" }), (error) => error.code === "23514", "sent has a time");
    await assert.rejects(queue("d", { sentAt: new Date() }), (error) => error.code === "23514", "only sent has a time");
    await assert.rejects(queue("e", { details: "[]" }), (error) => error.code === "23514");
    await queue("f", { status: "sent", sentAt: new Date() });
    await queue("g", { status: "skipped" });

    const setText = (kind, intro) => pool.query("INSERT INTO email_texts (kind, intro) VALUES ($1, $2)", [kind, intro]);
    await setText("booking_confirmed", "Thank you!");
    await assert.rejects(setText("host_new_booking", "x"), (error) => error.code === "23514", "guest emails only");
    await assert.rejects(setText("pre_arrival", ""), (error) => error.code === "23514");
    await assert.rejects(setText("refund_sent", "x".repeat(1001)), (error) => error.code === "23514");
  });
});

test("025: booking messages and saved replies are new tables, and the outbox takes message emails; no value changes", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("024"), ...quiet });
    const guestId = (await pool.query(`INSERT INTO users (email, name, role) VALUES ('g@example.test', 'G', 'guest') RETURNING id`)).rows[0].id;
    await pool.query("INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('v', 'V', 180, 4)");
    const bookingId = (
      await pool.query(
        `INSERT INTO bookings (booking_number, villa_id, guest_id, check_in_date, check_out_date, nights,
           price_per_night, total_amount, payment_status, booking_status)
         VALUES ('BK-1', 'v', $1, '2031-07-01', '2031-07-03', 2, 180, 360, 'paid', 'confirmed') RETURNING id`,
        [guestId],
      )
    ).rows[0].id;
    const queue = (kind, key) =>
      pool.query("INSERT INTO email_outbox (kind, booking_id, recipient, dedupe_key) VALUES ($1, $2, 'g@example.test', $3)", [kind, bookingId, key]);
    await queue("booking_confirmed", "booking_confirmed:1");
    await assert.rejects(queue("message_to_guest", "early"), (error) => error.code === "23514", "not before 025");
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("025"), ...quiet })).applied, ["025_booking_messages.sql"]);
    const after = await snapshot(pool);
    for (const table of Object.keys(before)) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }

    await queue("message_to_guest", "message_to_guest:1");
    await queue("message_to_host", "message_to_host:1:h@example.test");
    await queue("pre_arrival", "pre_arrival:1");
    await assert.rejects(queue("newsletter", "n"), (error) => error.code === "23514", "booking emails only");

    const say = (sender, body, senderId = guestId) =>
      pool.query("INSERT INTO booking_messages (booking_id, sender, sender_id, body) VALUES ($1, $2, $3, $4) RETURNING *", [bookingId, sender, senderId, body]);
    const message = (await say("guest", "Hello")).rows[0];
    assert.equal(message.read_at, null);
    assert.ok(message.created_at);
    await say("host", "Hi", null);
    await say("guest", "x".repeat(2000));
    await assert.rejects(say("admin", "x"), (error) => error.code === "23514", "guest or host");
    await assert.rejects(say("guest", ""), (error) => error.code === "23514");
    await assert.rejects(say("guest", "x".repeat(2001)), (error) => error.code === "23514");
    await assert.rejects(
      pool.query("INSERT INTO booking_messages (booking_id, sender, body) VALUES (999999, 'guest', 'x')"),
      (error) => error.code === "23503",
      "of a booking",
    );

    const save = (title, body) => pool.query("INSERT INTO message_templates (title, body) VALUES ($1, $2)", [title, body]);
    await save("체크인 방법", "Check-in is from 3 PM.");
    await assert.rejects(save("  ", "x"), (error) => error.code === "23514");
    await assert.rejects(save("x".repeat(81), "x"), (error) => error.code === "22001");
    await assert.rejects(save("x", ""), (error) => error.code === "23514");
  });
});

test("026: guest details are a new table of one row per booking; no value changes", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("025"), ...quiet });
    const guestId = (await pool.query(`INSERT INTO users (email, name, role) VALUES ('g@example.test', 'G', 'guest') RETURNING id`)).rows[0].id;
    await pool.query("INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('v', 'V', 180, 4)");
    const bookingId = (
      await pool.query(
        `INSERT INTO bookings (booking_number, villa_id, guest_id, check_in_date, check_out_date, nights,
           price_per_night, total_amount, payment_status, booking_status)
         VALUES ('BK-1', 'v', $1, '2031-07-01', '2031-07-03', 2, 180, 360, 'paid', 'confirmed') RETURNING id`,
        [guestId],
      )
    ).rows[0].id;
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("026"), ...quiet })).applied, ["026_booking_guest_details.sql"]);
    const after = await snapshot(pool);
    for (const table of Object.keys(before)) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }

    const valid = { name: "Ana Guest", phone: "+62 812-3456-7890", nationality: "ID", arrival: "15:30", requests: "A crib" };
    const give = (change = {}, id = bookingId) => {
      const row = { ...valid, ...change };
      return pool.query(
        `INSERT INTO booking_guest_details (booking_id, lead_guest_name, phone, nationality, arrival_time, special_requests)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, row.name, row.phone, row.nationality, row.arrival, row.requests],
      );
    };
    const refused = (code) => (error) => error.code === code;
    await assert.rejects(give({ name: " " }), refused("23514"));
    await assert.rejects(give({ name: "x".repeat(101) }), refused("22001"));
    await assert.rejects(give({ phone: "0812 3456" }), refused("23514"), "international form");
    await assert.rejects(give({ phone: "+62 812 CALL" }), refused("23514"));
    await assert.rejects(give({ nationality: "id" }), refused("23514"));
    await assert.rejects(give({ arrival: "24:00" }), refused("23514"));
    await assert.rejects(give({ requests: "  " }), refused("23514"));
    await assert.rejects(give({ requests: "x".repeat(1001) }), refused("22001"));
    await assert.rejects(give({}, 999999), refused("23503"), "of a booking");
    await give({ arrival: null, requests: null });
    await assert.rejects(give(), refused("23505"), "one row per booking");
    const [row] = (await pool.query("SELECT * FROM booking_guest_details")).rows;
    assert.equal(row.arrival_time, null);
    assert.ok(row.created_at && row.updated_at);
  });
});

test("027: Google sign-in codes are a new table holding only hashes; no value changes", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("026"), ...quiet });
    const userId = (await pool.query(`INSERT INTO users (email, name, role, google_id) VALUES ('g@example.test', 'G', 'guest', 'g-1') RETURNING id`)).rows[0].id;
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("027"), ...quiet })).applied, ["027_google_sign_in_codes.sql"]);
    const after = await snapshot(pool);
    for (const table of Object.keys(before)) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }

    const hash = (c) => c.repeat(64);
    const keep = ({ user = userId, code = hash("a"), challenge = hash("b"), lasts = "2 minutes" } = {}) =>
      pool.query(
        `INSERT INTO google_sign_in_codes (user_id, code_hash, challenge, expires_at) VALUES ($1, $2, $3, NOW() + $4::interval)`,
        [user, code, challenge, lasts],
      );
    const refused = (code) => (error) => error.code === code;
    await keep();
    await assert.rejects(keep(), refused("23505"), "a code once");
    await assert.rejects(keep({ code: "raw-code" }), refused("23514"), "only a SHA-256");
    await assert.rejects(keep({ code: hash("c"), challenge: hash("B") }), refused("23514"));
    await assert.rejects(keep({ code: hash("d"), lasts: "-1 minute" }), refused("23514"), "expires after it is made");
    await assert.rejects(keep({ code: hash("e"), user: 999999 }), refused("23503"), "of an account");
    const [row] = (await pool.query("SELECT * FROM google_sign_in_codes")).rows;
    assert.equal(row.used_at, null);
  });
});

test("028: token versions start at 0, reset links hold only hashes, and addresses are unique in any case; no value changes", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("027"), ...quiet });
    const userId = (await pool.query(`INSERT INTO users (email, name, role) VALUES ('Mixed@Example.test', 'M', 'guest') RETURNING id`)).rows[0].id;
    await pool.query(`INSERT INTO users (email, name, role) VALUES ('other@example.test', 'O', 'host')`);
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("028"), ...quiet })).applied, ["028_account_management.sql"]);
    const after = await snapshot(pool);
    for (const table of Object.keys(before)) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }
    assert.deepEqual((await pool.query("SELECT DISTINCT token_version FROM users")).rows, [{ token_version: 0 }]);

    const refused = (code) => (error) => error.code === code;
    await assert.rejects(pool.query(`INSERT INTO users (email, name) VALUES ('MIXED@example.TEST', 'Copy')`), refused("23505"), "one account per address in any case");
    await assert.rejects(pool.query(`UPDATE users SET token_version = -1 WHERE id = $1`, [userId]), refused("23514"));

    const hash = (c) => c.repeat(64);
    const keep = ({ user = userId, token = hash("a"), lasts = "30 minutes" } = {}) =>
      pool.query(`INSERT INTO password_resets (user_id, email, token_hash, expires_at) VALUES ($1, 'mixed@example.test', $2, NOW() + $3::interval)`, [
        user,
        token,
        lasts,
      ]);
    await keep();
    await assert.rejects(keep(), refused("23505"), "a link once");
    await assert.rejects(keep({ token: "raw-token" }), refused("23514"), "only a SHA-256");
    await assert.rejects(keep({ token: hash("b"), lasts: "-1 minute" }), refused("23514"), "expires after it is made");
    await assert.rejects(keep({ token: hash("c"), user: 999999 }), refused("23503"), "of an account");
  });
});

test("029: photos get a storage id, empty for those stored before, one row per stored photo; no value changes", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("028"), ...quiet });
    const propertyId = (
      await pool.query(`INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('sunrise', 'Sunrise', 180, 4) RETURNING id`)
    ).rows[0].id;
    await pool.query(`INSERT INTO property_photos (property_id, image_url, is_cover) VALUES ($1, 'data:image/png;base64,AA', TRUE)`, [propertyId]);
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("029"), ...quiet })).applied, ["029_photo_storage.sql"]);
    const after = await snapshot(pool);
    for (const table of Object.keys(before)) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }
    assert.deepEqual((await pool.query("SELECT DISTINCT storage_key FROM property_photos")).rows, [{ storage_key: null }]);

    const refused = (code) => (error) => error.code === code;
    const stored = (key) =>
      pool.query(`INSERT INTO property_photos (property_id, image_url, storage_key) VALUES ($1, 'https://res.cloudinary.com/c/image/upload/v1/p.jpg', $2)`, [
        propertyId,
        key,
      ]);
    await stored("sentilow/0123456789abcdef01234567");
    await assert.rejects(stored("sentilow/0123456789abcdef01234567"), refused("23505"), "one row per stored photo");
    for (const key of ["../photo", "a b", "/leading", "trailing/", ""]) await assert.rejects(stored(key), refused("23514"), key);
  });
});

test("030: removing a stored photo queues its removal from the storage, once; other rows are not queued; no value changes", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("029"), ...quiet });
    const propertyId = (
      await pool.query(`INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('sunrise', 'Sunrise', 180, 4) RETURNING id`)
    ).rows[0].id;
    const photo = (key) =>
      pool.query(`INSERT INTO property_photos (property_id, image_url, storage_key) VALUES ($1, 'https://res.cloudinary.com/c/image/upload/v1/p.jpg', $2) RETURNING id`, [
        propertyId,
        key,
      ]);
    await photo("sentilow/0123456789abcdef01234567");
    await photo(null);
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("030"), ...quiet })).applied, ["030_photo_deletions.sql"]);
    const after = await snapshot(pool);
    for (const table of Object.keys(before)) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }
    const queue = async () => (await pool.query("SELECT storage_key, attempts FROM photo_deletions ORDER BY id")).rows;
    assert.deepEqual(await queue(), [], "existing photos are not queued");

    await pool.query("DELETE FROM property_photos WHERE storage_key IS NULL");
    assert.deepEqual(await queue(), [], "a photo without a storage id is not queued");
    await pool.query("DELETE FROM property_photos WHERE storage_key = 'sentilow/0123456789abcdef01234567'");
    await photo("sentilow/0123456789abcdef01234567");
    await pool.query("DELETE FROM properties WHERE id = $1", [propertyId]);
    assert.deepEqual(await queue(), [{ storage_key: "sentilow/0123456789abcdef01234567", attempts: 0 }], "once, also when a villa goes");
    await assert.rejects(pool.query(`INSERT INTO photo_deletions (storage_key) VALUES ('../x')`), (error) => error.code === "23514");
  });
});

test("031: one settings row with the footer's contact email and rule; no value changes; a second row and wrong values are refused", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("030"), ...quiet });
    await pool.query(`INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('sunrise', 'Sunrise', 180, 4)`);
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("031"), ...quiet })).applied, ["031_site_settings.sql"]);
    const after = await snapshot(pool);
    for (const table of Object.keys(before)) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }
    const rows = (await pool.query("SELECT contact_email, house_rules FROM site_settings")).rows;
    assert.deepEqual(rows, [{ contact_email: "contact@sentilowbali.com", house_rules: ["No smoking inside the villas."] }]);
    const refused = (code) => (error) => error.code === code;
    await assert.rejects(pool.query("INSERT INTO site_settings DEFAULT VALUES"), refused("23505"), "one row");
    await assert.rejects(pool.query("INSERT INTO site_settings (id) VALUES (FALSE)"), refused("23514"), "only the TRUE row");
    await assert.rejects(pool.query(`UPDATE site_settings SET house_rules = '"No pets."'::jsonb`), refused("23514"), "rules are a list");
    await assert.rejects(pool.query("UPDATE site_settings SET contact_email = ''"), refused("23514"), "an address");
  });
});

test("032: the footer's phone number and social pages, empty in the settings row; no value changes; wrong values are refused (#128)", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("031"), ...quiet });
    await pool.query(`UPDATE site_settings SET contact_email = 'stay@example.test', house_rules = '["No pets."]'::jsonb`);
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("032"), ...quiet })).applied, ["032_site_contact_links.sql"]);
    const after = await snapshot(pool);
    for (const table of Object.keys(before)) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }
    const rows = (await pool.query("SELECT contact_email, house_rules, contact_phone, instagram_url, facebook_url FROM site_settings")).rows;
    assert.deepEqual(rows, [
      { contact_email: "stay@example.test", house_rules: ["No pets."], contact_phone: "", instagram_url: "", facebook_url: "" },
    ]);
    // A row put back with its defaults (getSiteSettings) has them too.
    await pool.query("DELETE FROM site_settings");
    await pool.query("INSERT INTO site_settings DEFAULT VALUES");
    const restored = (await pool.query("SELECT contact_phone, instagram_url, facebook_url FROM site_settings")).rows;
    assert.deepEqual(restored, [{ contact_phone: "", instagram_url: "", facebook_url: "" }]);

    const refused = (error) => error.code === "23514";
    await assert.rejects(pool.query(`UPDATE site_settings SET contact_phone = '${"1".repeat(31)}'`), refused, "phone length");
    await assert.rejects(pool.query("UPDATE site_settings SET instagram_url = 'http://instagram.com/x'"), refused, "https only");
    await assert.rejects(pool.query("UPDATE site_settings SET facebook_url = 'javascript:alert(1)'"), refused, "https only");
    await assert.rejects(pool.query(`UPDATE site_settings SET facebook_url = 'https://facebook.com/${"a".repeat(300)}'`), refused, "url length");
    await assert.rejects(pool.query("UPDATE site_settings SET contact_phone = NULL"), (error) => error.code === "23502", "not null");
    await pool.query("UPDATE site_settings SET contact_phone = '+62 812 3456 7890', instagram_url = 'https://instagram.com/x', facebook_url = ''");
  });
});

test("033: an empty exchange_rates table, one row per currency other than USD; no existing value changes (P7-3)", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("032"), ...quiet });
    await pool.query(`UPDATE site_settings SET contact_email = 'stay@example.test'`);
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("033"), ...quiet })).applied, ["033_exchange_rates.sql"]);
    const after = await snapshot(pool);
    for (const table of Object.keys(before)) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }
    assert.deepEqual((await pool.query("SELECT * FROM exchange_rates")).rows, []);

    const refused = (error) => error.code === "23514";
    const insert = (currency, perUsd) =>
      pool.query("INSERT INTO exchange_rates (currency, per_usd, rate_date) VALUES ($1, $2, '2026-12-22')", [currency, perUsd]);
    await assert.rejects(insert("USD", 1), refused, "never USD");
    await assert.rejects(insert("Idr", 16000), refused, "a code");
    await assert.rejects(insert("IDR", 0), refused, "positive");
    await insert("IDR", 16250.5);
    await assert.rejects(insert("IDR", 16300), (error) => error.code === "23505", "one row per currency");
    const rows = (await pool.query("SELECT currency, per_usd, rate_date, fetched_at IS NOT NULL AS fetched FROM exchange_rates")).rows;
    assert.deepEqual(rows, [{ currency: "IDR", per_usd: "16250.5", rate_date: "2026-12-22", fetched: true }]);
  });
});

test("034: an empty channel_nights table, one row per villa, night and calendar; calendars' nights_recorded_from NULL; no existing value changes (#138)", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("033"), ...quiet });
    const calendar = await pool.query(
      `INSERT INTO external_calendars (villa_id, name, url, last_synced_at) VALUES ('sunrise', 'Airbnb', 'https://example.test/a.ics', NOW()) RETURNING id`,
    );
    const source = `ical:${calendar.rows[0].id}`;
    await pool.query(
      `INSERT INTO availability_blocks (villa_id, start_date, end_date, source, external_uid) VALUES ('sunrise', '2026-12-22', '2026-12-25', $1, 'uid-1')`,
      [source],
    );
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("034"), ...quiet })).applied, ["034_channel_nights.sql"]);
    const after = await snapshot(pool);
    for (const table of Object.keys(before)) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }
    assert.deepEqual((await pool.query("SELECT * FROM channel_nights")).rows, []);
    assert.deepEqual((await pool.query("SELECT nights_recorded_from FROM external_calendars")).rows, [{ nights_recorded_from: null }]);

    const insert = (night, src = source, uid = "uid-1") =>
      pool.query("INSERT INTO channel_nights (villa_id, night, source, external_uid) VALUES ('sunrise', $1, $2, $3)", [night, src, uid]);
    const refused = (error) => error.code === "23514";
    await assert.rejects(insert("2026-12-22", "manual"), refused, "a calendar's nights only");
    await assert.rejects(insert("2026-12-22", "ical:0"), refused, "a calendar id");
    await assert.rejects(insert("2026-12-22", source, ""), refused, "a UID, when there is one");
    await assert.rejects(insert("2026-12-22", source, "u".repeat(256)), refused, "UID length");
    await insert("2026-12-22");
    await insert("2026-12-22", "ical:999", null);
    await assert.rejects(insert("2026-12-22", source, "uid-2"), (error) => error.code === "23505", "one row per villa, night and calendar");
    const rows = (await pool.query("SELECT villa_id, night, source, recorded_at IS NOT NULL AS recorded FROM channel_nights ORDER BY source")).rows;
    assert.deepEqual(rows, [
      { villa_id: "sunrise", night: "2026-12-22", source, recorded: true },
      { villa_id: "sunrise", night: "2026-12-22", source: "ical:999", recorded: true },
    ]);
  });
});

test("035: channel_recordings starts from the calendars' nights_recorded_from, channel_night_gaps empty; no existing value changes (#142)", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("034"), ...quiet });
    const recorded = await pool.query(
      `INSERT INTO external_calendars (villa_id, name, url, last_synced_at, nights_recorded_from)
       VALUES ('sunrise', 'Airbnb', 'https://example.test/a.ics', NOW(), '2026-12-01') RETURNING id`,
    );
    await pool.query(`INSERT INTO external_calendars (villa_id, name, url) VALUES ('sunrise', 'Booking.com', 'https://example.test/b.ics')`);
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("035"), ...quiet })).applied, ["035_channel_coverage.sql"]);
    const after = await snapshot(pool);
    for (const table of Object.keys(before)) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }
    assert.deepEqual((await pool.query("SELECT villa_id, source, recorded_from FROM channel_recordings")).rows, [
      { villa_id: "sunrise", source: `ical:${recorded.rows[0].id}`, recorded_from: "2026-12-01" },
    ]);
    assert.deepEqual((await pool.query("SELECT * FROM channel_night_gaps")).rows, []);

    const refused = (error) => error.code === "23514";
    const gap = (from, to, source = "ical:1") =>
      pool.query("INSERT INTO channel_night_gaps (villa_id, source, from_night, to_night) VALUES ('sunrise', $1, $2, $3)", [source, from, to]);
    await assert.rejects(gap("2026-12-05", "2026-12-05"), refused, "at least one night");
    await assert.rejects(gap("2026-12-05", "2026-12-07", "manual"), refused, "a calendar's nights only");
    await gap("2026-12-05", "2026-12-07");
    await gap("2026-12-05", "2026-12-07");
    assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM channel_night_gaps")).rows[0].n, 2, "a gap found twice is kept twice");
    await assert.rejects(
      pool.query("INSERT INTO channel_recordings (villa_id, source, recorded_from) VALUES ('sunrise', 'ical:0', '2026-12-01')"),
      refused,
    );
    await assert.rejects(
      pool.query("INSERT INTO channel_recordings (villa_id, source, recorded_from) VALUES ('sunrise', $1, '2026-12-02')", [`ical:${recorded.rows[0].id}`]),
      (error) => error.code === "23505",
      "one row per villa and calendar",
    );
  });
});

test("036: the outbox takes payment emails to the host, which alone may name no booking; no existing value changes (#91)", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("035"), ...quiet });
    const guestId = (await pool.query(`INSERT INTO users (email, name, role) VALUES ('g@example.test', 'G', 'guest') RETURNING id`)).rows[0].id;
    await pool.query("INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('v', 'V', 180, 4)");
    const bookingId = (
      await pool.query(
        `INSERT INTO bookings (booking_number, villa_id, guest_id, check_in_date, check_out_date, nights,
           price_per_night, total_amount, payment_status, booking_status)
         VALUES ('BK-1', 'v', $1, '2031-07-01', '2031-07-03', 2, 180, 360, 'paid', 'confirmed') RETURNING id`,
        [guestId],
      )
    ).rows[0].id;
    const queue = (kind, key, booking = bookingId) =>
      pool.query("INSERT INTO email_outbox (kind, booking_id, recipient, dedupe_key) VALUES ($1, $2, 'h@example.test', $3)", [kind, booking, key]);
    for (const kind of ["booking_confirmed", "host_new_booking", "message_to_host", "pre_arrival"]) await queue(kind, `${kind}:1`);
    const refused = (error) => error.code === "23514";
    await assert.rejects(queue("host_payment_attention", "early"), refused, "not before 036");
    await assert.rejects(queue("booking_confirmed", "no booking", null), (error) => error.code === "23502", "a booking before 036");
    const before = await snapshot(pool);

    assert.deepEqual((await runMigrations(pool, { dir: await migrationsUpTo("036"), ...quiet })).applied, ["036_payment_attention_email.sql"]);
    const after = await snapshot(pool);
    for (const table of Object.keys(before)) {
      assert.deepEqual(sameColumnsAs(after[table], before[table]), before[table], `${table}: no earlier value changes`);
    }

    await queue("host_payment_attention", "host_payment_attention:refund:1:0:h@example.test");
    await queue("host_payment_attention", "host_payment_attention:event:1:h@example.test", null);
    for (const kind of ["booking_confirmed", "host_new_booking", "message_to_guest", "refund_sent"]) {
      await assert.rejects(queue(kind, `${kind}:none`, null), refused, `${kind} names its booking`);
    }
    await assert.rejects(queue("newsletter", "n"), refused, "booking and payment emails only");
    await queue("message_to_guest", "message_to_guest:1");
  });
});

test("037: property_photos keeps addresses only; it stops, changing nothing, while a photo is held in the database (#112)", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("036"), ...quiet });
    const propertyId = (
      await pool.query(`INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ('sunrise', 'Sunrise', 180, 4) RETURNING id`)
    ).rows[0].id;
    const add = async (url) =>
      (await pool.query("INSERT INTO property_photos (property_id, image_url) VALUES ($1, $2) RETURNING id", [propertyId, url])).rows[0].id;
    await add("https://res.cloudinary.com/c/image/upload/v1/sentilow/a.jpg");
    const held = await add("data:image/png;base64,AA");
    const before = await snapshot(pool);

    const dir = await migrationsUpTo("037");
    await assert.rejects(runMigrations(pool, { dir, ...quiet }), /1 photo\(s\)[\s\S]*npm run move-photos[\s\S]*Nothing was changed/);
    assert.deepEqual(await snapshot(pool), before);
    assert.equal((await appliedVersions(pool)).at(-1), "036");

    await pool.query("UPDATE property_photos SET image_url = $2 WHERE id = $1", [held, "https://res.cloudinary.com/c/image/upload/v1/sentilow/b.png"]);
    const moved = await snapshot(pool);
    assert.deepEqual((await runMigrations(pool, { dir, ...quiet })).applied, ["037_photo_addresses_only.sql"]);
    assert.deepEqual(await snapshot(pool), moved, "no value changes");

    const refused = (error) => error.code === "23514" && error.constraint === "property_photos_address_only";
    for (const url of ["data:image/png;base64,AA", "data:,", "DATA:image/png;base64,AA", " \n data:image/png;base64,AA"]) {
      await assert.rejects(add(url), refused, JSON.stringify(url));
    }
    await assert.rejects(pool.query("UPDATE property_photos SET image_url = 'data:image/png;base64,AA' WHERE id = $1", [held]), refused);
    await add("https://res.cloudinary.com/c/image/upload/v1/sentilow/data:c.jpg");
  });
});

test("028 stops, changing nothing, when two accounts differ only in letter case (#90)", async () => {
  await withDatabase(async (pool) => {
    await runMigrations(pool, { dir: await migrationsUpTo("027"), ...quiet });
    await pool.query(`INSERT INTO users (email, name) VALUES ('ann@example.test', 'A'), ('Ann@Example.test', 'B')`);
    await assert.rejects(runMigrations(pool, { dir: await migrationsUpTo("028"), ...quiet }), /differ only in letter case[\s\S]*SELECT lower\(email\)/);
    const columns = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'token_version'`);
    assert.equal(columns.rows.length, 0, "rolled back");
    assert.equal((await pool.query(`SELECT to_regclass('password_resets') AS t`)).rows[0].t, null);
    assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM users`)).rows[0].n, 2);
  });
});

// Checksums of migrations that may already be applied somewhere. Editing one of
// these files (even a comment) makes the production server refuse to boot, so it
// must fail here, before deploying. Add each new file; change an existing value
// only if that file was never applied to a shared database (sql/migrations/README.md).
const PINNED_CHECKSUMS = {
  "001_baseline.sql": "73e12ad20e582c79bd64eb6ea1d2e6153f07fcc91d9e684b673caf71fd0a8aea",
  "002_block_ranges.sql": "1549e71ece1a69e926c3448b095571edbc0e8735e7c0ac875fe3112cc1248cc6",
  "003_booking_holds.sql": "a4d695a7a3546214bf1110152730dc8c489bb2abd8e45b790a8f67dc41a78a36",
  "004_stay_rules.sql": "a8001bcabbb8b2288edd128ca48514223f53d2689450e3109cda3a14b2cb3244",
  "005_paypal_checkout.sql": "3587d94e2f87e9096156a66d3d7509fa2baa2bdb5f7f414e19fda49a5f5867d2",
  "006_ical_sync.sql": "4d0c523ac13ede76f809050fa37099d6aabfca92c47b83c4c32b504503240ff6",
  "007_hold_abuse.sql": "72a7eb0e148cb156882ec406b88a7e6c0a5fe0e191549ecdd90cf75314257500",
  "008_property_pricing.sql": "54bf4cef8e532a4cfd301f8590f4ca28781ae53fddf16f0b0d4dd2b03f5f2404",
  "009_weekend_and_long_stay.sql": "c14e2e8e8704760ed5f8df11ad15b984ef906713dd66104bb01b98817491ebc2",
  "010_discount_cap.sql": "3af0d8039d75e425aae51249cfa05e1443f75fc2cf070e7c081dadc2703eae82",
  "011_competitor_listings.sql": "bf1bf34d4ed2b5308caa348d97a3f6fa4701c886a133b5aafe52dee80a66a146",
  "012_price_rule_constraints.sql": "55efbd46ac7000f269d0e768e217c10cf5188831aca8d8c4cee8fbd0ad28a188",
  "013_price_seasons.sql": "38bc13d15181747b94e22e635995688ab33e5a5ae56bbbf263448d8cfd8ee000",
  "014_cancellation_policy.sql": "d3dea9da47c778c189d3fb34d1cceaf7a3b96f4f8f8744cd1cec19fde149da78",
  "015_first_night_cancellation.sql": "bc412b38c7ce59e8e7987801a0bbecb3aef5dd2e0eeda31b80dd9a7b833b3c71",
  "016_first_night_known.sql": "3af050d6c0e14a20471f198837890fe525b3dc61a6933bcbe22dcb383b752d73",
  "017_cancellation_refunds.sql": "2518f94dd44b72de2438e1c2a4ccbb10dcced6b94e474e25360650a1fac6d36e",
  "018_refund_deducted_external.sql": "b745c71a2f91d622365d26c430727bee3b41da2d426e78c99459e0f5ef635a74",
  "019_booking_events.sql": "df973cef74479502a028d810f8cb8fab81c2edb1f7d21ad26197e061ed85ca3b",
  "020_payment_fees.sql": "2c28e483c2ad1c0e33fc77c9d44304a2f66f8b118da97e90b278dd141085e9c6",
  "021_booking_details.sql": "aabff58eca425576cc28a0b0e4bdf0505f7c10338757d6a0181cc0160134a408",
  "022_email_verification.sql": "171b64b411e37377322f51894feb3cdd90d8c97742518fd5f77b464cad75a4e9",
  "023_season_weekend_price.sql": "1d3db6d772c53cde21277368820ff66d467d9abbef2385bc92380980757d9e02",
  "024_email_outbox.sql": "7efc6da2294edd71732f3b29d4634381e429bfe0ae284a0d44567a91b0fcc145",
  "025_booking_messages.sql": "95348dd81b798a01654b72f6e798461239c6db9fe833940ea7d1f350cae86901",
  "026_booking_guest_details.sql": "8ddcbfc6e0ab8b176e028c3a45f3a3c7cf8d570c6e93bd1671f246f3e120183a",
  "027_google_sign_in_codes.sql": "23aca09c3a3b3f5650ef2fa54c149a6f8d7dd45f7929fdc02adb67c2b3c64519",
  "028_account_management.sql": "146b425d4e3ef2beacd523ea2def55ece02378de993b67dce2cbe0a355bfedd8",
  "029_photo_storage.sql": "b83bdc0378e18b04e0378c58eb7602cd06f7c66e5c814c797d09674a2010c1bb",
  "030_photo_deletions.sql": "0988a7b82879e8b03097fab96334863f9bf38c6045a1840b4fdcb40bcd77fb97",
  "031_site_settings.sql": "dba52ea2e06b146b12ba2daa2dcd4554322a84adca788edb29ab693a81270bfa",
  "032_site_contact_links.sql": "49d54c0ede942a60a1c2045efba0f2a099656719add0685022a4e7a00c39b1ac",
  "033_exchange_rates.sql": "a3ae9ba0b5f3e44bc8aa04ac43d48dbae50a02c1734491319c40accce5f283bf",
  "034_channel_nights.sql": "e632450250bf57b39dbc6fcc378b3b7f7a5cfb0ef5946f4fa1874027ac8842ae",
  "035_channel_coverage.sql": "c0364799acb11c511889fa127f63b6de1193aa8e9b6670aaaea67f2f4b9a3148",
  "036_payment_attention_email.sql": "314deca9e98aa81d84cfbca335c64608eef16e0138c36cae8b563c891c136e44",
  "037_photo_addresses_only.sql": "03661fa772cbb1202b7a2568023df90c1180424ab8ce2545a7fcd5e88b8dd99b",
};

test("migration files match their pinned checksums, and every file is pinned", async () => {
  const actual = Object.fromEntries((await readMigrations()).map((m) => [m.file, m.checksum]));
  assert.deepEqual(
    actual,
    PINNED_CHECKSUMS,
    "sql/migrations changed. An applied migration must not be edited; add a new file instead. " +
      `For a new file, pin it in PINNED_CHECKSUMS: ${JSON.stringify(actual, null, 2)}`,
  );
});
