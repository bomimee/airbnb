// Clearing the test data before launch (PLAN P6-3, D1): lib/launchReset.js on
// a throwaway database. scripts/reset-for-launch.mjs runs it against .env's
// database; only the owner runs that (scripts/harness/guard.mjs blocks it).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { startTestEnv } from "./helpers/testEnv.js";
import { addDays, todayInVillaTz } from "../lib/dates.js";

let env;
let db;
let launch;

before(async () => {
  env = await startTestEnv();
  db = await import("../db.js");
  launch = await import("../lib/launchReset.js");
});
after(() => env?.stop());

const daysFromNow = (days) => addDays(todayInVillaTz(), days);
const count = async (table, where = "TRUE") =>
  (await env.pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`)).rows[0].n;

test("every table is either cleared or kept, and the cleared ones go before what they reference", async () => {
  const { rows } = await env.pool.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'",
  );
  const listed = new Set([...launch.CLEARED_TABLES, ...launch.KEPT_TABLES, "users"]);
  assert.deepEqual(rows.map((r) => r.table_name).filter((name) => !listed.has(name)).sort(), []);
  const both = launch.CLEARED_TABLES.filter((name) => launch.KEPT_TABLES.includes(name));
  assert.deepEqual(both, []);

  // Foreign keys: among the cleared tables (users last), a table is deleted
  // before every table it references; a kept table references a cleared one
  // only where deleting the row leaves it alone (properties.host_id SET NULL).
  const order = [...launch.CLEARED_TABLES, "users"];
  const keys = await env.pool.query(
    `SELECT conrelid::regclass::text AS child, confrelid::regclass::text AS parent, confdeltype AS on_delete
       FROM pg_constraint WHERE contype = 'f'`,
  );
  assert.ok(keys.rows.length > 10);
  for (const { child, parent, on_delete: onDelete } of keys.rows) {
    if (child === parent || !order.includes(parent)) continue;
    if (order.includes(child)) {
      assert.ok(order.indexOf(child) < order.indexOf(parent), `${child} is deleted before ${parent}`);
    } else {
      assert.deepEqual([child, parent, onDelete], ["properties", "users", "n"], `${child} -> ${parent}`);
    }
  }
});

test("the reset deletes bookings, payments, guest accounts and their traces, and keeps the villas, prices and host accounts", async () => {
  const villaId = await env.seedVilla();
  const host = await env.createUser({ role: "host", name: "Host" });
  const admin = await env.createUser({ role: "admin", name: "Admin" });
  const guest = await env.createUser({ name: "Guest" });
  const other = await env.createUser({ name: "Other Guest" });

  // A paid booking with a payment, a refund, a webhook, an email, a link,
  // guest details and a message.
  const paid = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(30), checkOut: daysFromNow(33) });
  const payment = await env.pool.query(
    `INSERT INTO payments (booking_id, provider, amount, currency, status, amount_minor, provider_capture_id)
     VALUES ($1, 'paypal', 274, 'USD', 'succeeded', 27400, 'CAPTURE-RESET') RETURNING id`,
    [paid],
  );
  const paymentId = payment.rows[0].id;
  await env.pool.query(
    `INSERT INTO refunds (booking_id, payment_id, provider, kind, amount_minor, currency, status)
     VALUES ($1, $2, 'paypal', 'external', 1000, 'USD', 'succeeded')`,
    [paid, paymentId],
  );
  await env.pool.query(
    `INSERT INTO webhook_events (provider, event_id, event_type, outcome, booking_id, payment_id, payload)
     VALUES ('paypal', 'WH-RESET', 'PAYMENT.CAPTURE.COMPLETED', 'processed', $1, $2, '{}')`,
    [paid, paymentId],
  );
  await env.pool.query(
    "INSERT INTO email_outbox (kind, booking_id, recipient, dedupe_key) VALUES ('booking_confirmed', $1, 'guest@example.test', 'reset-1')",
    [paid],
  );
  await env.pool.query(
    "INSERT INTO booking_access_links (booking_id, token_hash, expires_at) VALUES ($1, $2, NOW() + interval '1 day')",
    [paid, "a".repeat(64)],
  );
  await env.pool.query(
    "INSERT INTO booking_guest_details (booking_id, lead_guest_name, phone, nationality) VALUES ($1, 'Guest', '+6281234567', 'ID')",
    [paid],
  );
  const message = await env.api(`/api/bookings/${paid}/messages`, { token: guest.token, body: { body: "Hello host" } });
  assert.equal(message.status, 201, message.text);

  // The host's own test booking goes too: every booking is test data.
  await env.seedBooking({ villaId, guestId: host.id, checkIn: daysFromNow(40), checkOut: daysFromNow(42) });

  // A finished stay with a review.
  await env.seedBooking({
    villaId, guestId: other.id, checkIn: daysFromNow(-10), checkOut: daysFromNow(-7), bookingStatus: "completed",
  });
  const review = await env.api(`/api/properties/${villaId}/reviews`, {
    token: other.token,
    body: { rating: 5, comment: "Lovely stay" },
  });
  assert.ok(review.status < 300, review.text);

  // Short-lived sign-in tokens, a guest's and the host's.
  for (const [i, userId] of [guest.id, host.id].entries()) {
    await env.pool.query(
      "INSERT INTO email_verifications (user_id, email, token_hash, expires_at) VALUES ($1, 'x@example.test', $2, NOW() + interval '1 day')",
      [userId, `b${i}`.repeat(32)],
    );
    await env.pool.query(
      "INSERT INTO password_resets (user_id, email, token_hash, expires_at) VALUES ($1, 'x@example.test', $2, NOW() + interval '1 day')",
      [userId, `c${i}`.repeat(32)],
    );
    await env.pool.query(
      "INSERT INTO google_sign_in_codes (user_id, code_hash, challenge, expires_at) VALUES ($1, $2, $3, NOW() + interval '1 minute')",
      [userId, `d${i}`.repeat(32), "e".repeat(64)],
    );
  }

  // What the host made.
  await env.pool.query("INSERT INTO availability_blocks (villa_id, start_date, end_date) VALUES ($1, $2, $3)", [
    villaId, daysFromNow(60), daysFromNow(62),
  ]);
  await env.pool.query(
    "INSERT INTO date_pricing (villa_id, start_date, end_date, price_per_night) VALUES ($1, $2, $2, 150)",
    [villaId, daysFromNow(90)],
  );
  await env.pool.query(
    "INSERT INTO price_seasons (villa_id, name, start_date, end_date, price_per_night, min_nights) VALUES ($1, 'Peak', $2, $3, 200, 2)",
    [villaId, daysFromNow(120), daysFromNow(140)],
  );
  await env.pool.query("UPDATE properties SET host_id = $1 WHERE villa_id = $2", [host.id, villaId]);

  const report = await db.withTransaction((client) => launch.launchResetReport(client));
  for (const table of launch.CLEARED_TABLES) assert.ok(report.cleared[table] > 0, `${table} has rows to delete`);
  assert.equal(report.cleared.bookings, 3);
  assert.equal(report.cleared.payments, 1);
  assert.equal(report.cleared.refunds, 1);
  assert.equal(report.cleared.villa_reviews, 1);
  assert.equal(report.guestAccounts, 2);
  assert.deepEqual(report.keptAccounts, [
    { email: admin.email, role: "admin" },
    { email: host.email, role: "host" },
  ]);
  assert.deepEqual(report.villas, [villaId]);
  assert.deepEqual(report.unlisted, []);
  assert.equal(report.kept.availability_blocks, 1);
  assert.equal(await count("bookings"), 3, "the report changes nothing");

  const deleted = await db.withTransaction((client) => launch.resetForLaunch(client));
  assert.equal(deleted.bookings, 3);
  assert.equal(deleted.users, 2);

  for (const table of launch.CLEARED_TABLES) assert.equal(await count(table), 0, table);
  assert.deepEqual(
    (await env.pool.query("SELECT id, role FROM users ORDER BY id")).rows.map((r) => [Number(r.id), r.role]),
    [[host.id, "host"], [admin.id, "admin"]],
  );
  const after = await db.withTransaction((client) => launch.launchResetReport(client));
  assert.deepEqual(after.kept, report.kept, "kept tables keep every row");
  assert.equal((await env.pool.query("SELECT host_id FROM properties WHERE villa_id = $1", [villaId])).rows[0].host_id, host.id);

  // The site still works: the villa shows, the host signs in, a deleted guest's token is refused.
  const villas = await env.api("/api/properties");
  assert.equal(villas.status, 200);
  assert.ok(JSON.stringify(villas.json).includes(villaId));
  const login = await env.api("/api/auth/login", { body: { email: host.email, password: host.password } });
  assert.equal(login.status, 200, login.text);
  assert.equal((await env.api("/api/auth/me", { token: guest.token })).status, 401);
});

// The database the reset runs on is older than the migrations. These change
// the schema inside a transaction that rolls back, so the next tests see the
// migrated schema again.
test("the reset refuses a database with a table it does not know, and deletes nothing", async () => {
  const guest = await env.createUser();
  await assert.rejects(
    db.withTransaction(async (client) => {
      await client.query("CREATE TABLE reviews (id INT, guest_id BIGINT)");
      const report = await launch.launchResetReport(client);
      assert.deepEqual(report.unlisted, ["reviews"]);
      await launch.resetForLaunch(client);
    }),
    /tables the reset does not know: reviews/,
  );
  assert.equal(await count("users", `id = ${Number(guest.id)}`), 1);
  assert.equal(await count("information_schema.tables", "table_name = 'reviews'"), 0);
});

test("the reset stops if deleting guests would take kept rows with them (an old ON DELETE CASCADE)", async () => {
  const villaId = await env.seedVilla();
  const guest = await env.createUser();
  await assert.rejects(
    db.withTransaction(async (client) => {
      const { rows } = await client.query(
        "SELECT conname FROM pg_constraint WHERE contype = 'f' AND conrelid = 'properties'::regclass AND confrelid = 'users'::regclass",
      );
      assert.equal(rows.length, 1);
      await client.query(`ALTER TABLE properties DROP CONSTRAINT ${rows[0].conname}`);
      await client.query(
        "ALTER TABLE properties ADD CONSTRAINT properties_host_old FOREIGN KEY (host_id) REFERENCES users(id) ON DELETE CASCADE",
      );
      await client.query("UPDATE properties SET host_id = $1 WHERE villa_id = $2", [guest.id, villaId]);
      await launch.resetForLaunch(client);
    }),
    /change kept tables \(properties \d+ -> \d+ rows\)/,
  );
  assert.equal(await count("properties", `villa_id = '${villaId}'`), 1);
  assert.equal(await count("users", `id = ${Number(guest.id)}`), 1);
});

test("a connection still writing makes the reset fail, with nothing deleted", async () => {
  const guest = await env.createUser();
  const writer = await env.pool.connect();
  try {
    await writer.query("BEGIN");
    await writer.query("LOCK TABLE rate_limit_events IN ROW EXCLUSIVE MODE");
    await assert.rejects(
      db.withTransaction(async (client) => {
        await client.query("SET LOCAL lock_timeout = '300ms'");
        await launch.resetForLaunch(client);
      }),
      (error) => error.status === 503,
    );
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
  }
  assert.equal(await count("users", `id = ${Number(guest.id)}`), 1);
});

// The script itself, on this test's throwaway database: DATABASE_URL is given
// to it (it wins over .env), and db.js accepts only a local database under
// node --test, which the child inherits.
const runScript = (...args) =>
  spawnSync(process.execPath, ["scripts/reset-for-launch.mjs", ...args], {
    env: { ...process.env, DATABASE_URL: env.databaseUrl },
    input: "",
    encoding: "utf8",
    timeout: 60_000,
  });

test("the script: shows what it would do and changes nothing; --apply wants a person at a terminal; unknown options are refused", async () => {
  const villaId = await env.seedVilla();
  const guest = await env.createUser();
  await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(300), checkOut: daysFromNow(302) });
  const before = await count("bookings");
  assert.ok(before >= 1);

  const preview = runScript();
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /database \S+ on 127\.0\.0\.1 \(DATABASE_URL from your shell\)/);
  assert.match(preview.stdout, new RegExp(`villas: .*${villaId}`));
  assert.match(preview.stdout, new RegExp(`would delete \\(rows\\):[\\s\\S]*bookings\\s+${before}\\n`));
  assert.match(preview.stdout, /would keep these accounts, which see every guest's details/);
  assert.match(preview.stdout, /would keep \(rows\):[\s\S]*villa_configs\s+\d+/);
  assert.match(preview.stdout, /Nothing was changed/);
  assert.doesNotMatch(preview.stdout, /does not know/);

  const unattended = runScript("--apply");
  assert.equal(unattended.status, 1);
  assert.match(unattended.stderr, /run it in PowerShell or Windows Terminal/);

  const unknown = runScript("--yes");
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /unknown option --yes/);

  assert.equal(await count("bookings"), before);
  assert.equal(await count("users", `id = ${Number(guest.id)}`), 1);
});

test("a reset that fails part-way changes nothing", async () => {
  const villaId = await env.seedVilla();
  const guest = await env.createUser();
  await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(200), checkOut: daysFromNow(202) });
  const bookings = await count("bookings");
  assert.ok(bookings >= 1);
  await assert.rejects(
    db.withTransaction(async (client) => {
      await launch.resetForLaunch(client);
      throw new Error("stopped after the deletes");
    }),
    /stopped after the deletes/,
  );
  assert.equal(await count("bookings"), bookings);
  assert.equal(await count("users", `id = ${Number(guest.id)}`), 1);
});
