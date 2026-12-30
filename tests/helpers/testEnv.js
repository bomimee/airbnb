// Test environment: a throwaway embedded PostgreSQL with sql/migrations applied
// + the real Express app on an ephemeral port. Nothing here ever touches the
// database in `.env`.
//
// Usage (one env per test file):
//   const env = await startTestEnv();
//   after(() => env?.stop());   // env is unset when a filtered run skips this file (PLAN #26)
//   const guest = await env.createUser();            // { id, email, token }
//   const res = await env.api("/api/bookings", { token: guest.token, body: {...} });
//
// `env` sets more variables before the server is imported, after the defaults
// below (e.g. Google sign-in's keys for its tests, which mock Google's answers).
import net from "node:net";
import { rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import EmbeddedPostgres from "embedded-postgres";
import pkg from "pg";
import { addDays, todayInVillaTz } from "../../lib/dates.js";
import { PAYMENT_KEY_NAMES } from "../../lib/payments/config.js";
import { PRICE_ADVISOR_KEY_NAMES } from "../../lib/priceAdvisor/claude.js";
import { MAIL_KEY_NAMES } from "../../lib/mailer/config.js";
import { PHOTO_STORAGE_KEY_NAMES } from "../../lib/photoStorage/config.js";
import { databaseDir } from "./tempDirs.js";

const getFreePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });

// pool.end() resolves once it has asked its connections to close, not once they
// have. On Linux, stopping PostgreSQL sends "terminating connection due to
// administrator command" to a connection still closing, and a pool with no
// 'error' listener turns that into an uncaught exception that fails the test
// file (first CI run, P6-2). Windows kills the server instead, so it never
// showed there. Wait until no other connection is left before stopping.
const waitForConnectionsToClose = async (connectionString, { timeoutMs = 5000 } = {}) => {
  const client = new pkg.Client({ connectionString });
  client.on("error", () => {});
  await client.connect();
  try {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { rows } = await client.query(
        `SELECT count(*)::int AS open FROM pg_stat_activity
          WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()`,
      );
      if (rows[0].open === 0 || Date.now() > deadline) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } finally {
    await client.end();
  }
};

export const startTestEnv = async ({ env: settings = {} } = {}) => {
  const dataDir = databaseDir();
  const port = await getFreePort();
  const postgres = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: "postgres",
    password: "postgres",
    port,
    // stop() below deletes the data directory itself. With persistent: false the
    // library deletes it right after taskkill on Windows, while child processes
    // may still hold files: EBUSY then failed the whole test file (PLAN #48).
    persistent: true,
    // PostgreSQL 18 starts io_worker child processes that can outlive stop() on
    // Windows and keep the test runner's pipes open. Synchronous I/O avoids them.
    postgresFlags: ["-c", "io_method=sync"],
    onLog: () => {},
    onError: () => {},
  });
  // Retried while Windows releases the files; a temp directory left behind
  // must not fail the run.
  const removeDataDir = () =>
    rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});

  try {
    await postgres.initialise();
    await postgres.start();
    await postgres.createDatabase("sentilow_test");
    return await startApp(`postgresql://postgres:postgres@127.0.0.1:${port}/sentilow_test`, settings, async () => {
      await postgres.stop();
      await removeDataDir();
    });
  } catch (error) {
    // The test file has no env to stop (PLAN #191). stop() never answers for a
    // PostgreSQL that has already ended by itself.
    await Promise.race([postgres.stop(), new Promise((resolve) => setTimeout(resolve, 5000))]).catch(() => {});
    await removeDataDir();
    throw error;
  }
};

// The app on that database. `removeDatabase` stops PostgreSQL and deletes its files.
const startApp = async (databaseUrl, settings, removeDatabase) => {
  // Must be set BEFORE importing db.js/server.js. dotenv never overrides
  // variables that already exist, so the real `.env` values are ignored.
  process.env.DATABASE_URL = databaseUrl;
  process.env.JWT_SECRET = "test-only-secret";
  process.env.GOOGLE_CLIENT_ID = "";
  process.env.GOOGLE_CLIENT_SECRET = "";
  // The test client is a proxy on loopback: each test user signs up from its
  // own X-Forwarded-For address, so the per-address sign-up limit (P1-8)
  // applies per user, as for real guests.
  process.env.TRUST_PROXY = "loopback";
  // Payment providers, Claude, email and photo storage stay off: tests never call the network
  // (fake adapters only).
  for (const key of [...PAYMENT_KEY_NAMES, ...PRICE_ADVISOR_KEY_NAMES, ...MAIL_KEY_NAMES, ...PHOTO_STORAGE_KEY_NAMES]) {
    process.env[key] = "";
  }
  // No exchange rates are fetched (PLAN P7-3): tests give the job a stand-in.
  process.env.FX_RATES = "off";
  Object.assign(process.env, settings);

  const db = await import("../../db.js");
  const { app, mailSettled } = await import("../../server.js");
  await db.migrateSchema({ log: () => {} });

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Separate pool for seeding/inspecting rows directly. A test may close the
  // database's connections (PLAN #119); one of this pool's idle connections
  // closed that way must not end the test process.
  const pool = new pkg.Pool({ connectionString: databaseUrl });
  pool.on("error", () => {});

  const api = async (urlPath, { method, token, body, headers = {} } = {}) => {
    const response = await fetch(`${baseUrl}${urlPath}`, {
      method: method || (body ? "POST" : "GET"),
      headers: {
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* non-JSON body */
    }
    return { status: response.status, headers: response.headers, json, text };
  };

  let addressCounter = 0;
  // A new address (198.18.0.0/15, set aside for tests) for each caller.
  const newClientAddress = () => {
    addressCounter += 1;
    return `198.18.${Math.floor(addressCounter / 250)}.${(addressCounter % 250) + 1}`;
  };
  // Accounts have confirmed their email address (PLAN P4-7) unless a test asks
  // for `verified: false`. The sign-up email, when a test set a mailer, has
  // gone out before this returns.
  const createUser = async ({ role = "guest", name = "Test User", verified = true } = {}) => {
    const email = `${role}-${randomUUID()}@example.test`;
    const password = "correct-horse-battery";
    const res = await api("/api/auth/register", {
      body: { name, email, password },
      headers: { "X-Forwarded-For": newClientAddress() },
    });
    if (res.status !== 200) throw new Error(`register failed: ${res.status} ${res.text}`);
    const { user } = res.json;
    if (role !== "guest") {
      await pool.query("UPDATE users SET role = $1 WHERE id = $2", [role, user.id]);
    }
    if (verified) await pool.query("UPDATE users SET email_verified_at = NOW() WHERE id = $1", [user.id]);
    await mailSettled();
    return { id: Number(user.id), email, password, token: res.json.token, role };
  };

  // Inserts a villa in BOTH stores the app currently reads from
  // (villa_configs JSON for the UI, properties row for server-side pricing).
  const seedVilla = async ({ villaId = `villa-${randomUUID().slice(0, 8)}`, price = 100, capacity = 4 } = {}) => {
    await pool.query(
      `INSERT INTO villa_configs (villa_id, config) VALUES ($1, $2)`,
      [villaId, { name: `Villa ${villaId}`, price, capacity }],
    );
    await pool.query(
      `INSERT INTO properties (villa_id, title, price_per_night, capacity) VALUES ($1, $2, $3, $4)`,
      [villaId, `Villa ${villaId}`, price, capacity],
    );
    return villaId;
  };

  // Inserts a booking row directly, bypassing the API (e.g. to simulate an
  // already-paid reservation without a payment provider).
  const seedBooking = async ({
    villaId,
    guestId,
    checkIn,
    checkOut,
    total = 274,
    bookingStatus = "confirmed",
    paymentStatus = "paid",
    // The policy the booking keeps (P3-1); null is a booking from before it.
    cancellationPolicy = null,
    // Its first night's charge (P3-6); null for bookings from before.
    firstNightAmount = null,
  }) => {
    const result = await pool.query(
      `INSERT INTO bookings (booking_number, villa_id, guest_id, check_in_date, check_out_date,
         guests, nights, price_per_night, total_amount, payment_status, booking_status, cancellation_policy,
         first_night_amount)
       VALUES ($1, $2, $3, $4::date, $5::date, 2, ($5::date - $4::date), 100, $6, $7, $8, $9::jsonb, $10)
       RETURNING id`,
      [
        `BK-T${randomUUID().slice(0, 10)}`, villaId, guestId, checkIn, checkOut, total, paymentStatus, bookingStatus,
        cancellationPolicy && JSON.stringify(cancellationPolicy), firstNightAmount,
      ],
    );
    return Number(result.rows[0].id);
  };

  // An extra empty database on the same server, for tests that need their own
  // schema (e.g. migrations). Returns its connection string.
  const createDatabase = async () => {
    const name = `scratch_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    await pool.query(`CREATE DATABASE ${name}`);
    return databaseUrl.replace(/\/sentilow_test$/, `/${name}`);
  };

  const stop = async () => {
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
    await db.closePool();
    await waitForConnectionsToClose(databaseUrl);
    await removeDatabase();
  };

  return { api, pool, baseUrl, databaseUrl, createDatabase, createUser, newClientAddress, seedVilla, seedBooking, stop };
};

// YYYY-MM-DD for "today + n days", where today is the villa's date (Bali), the
// same "today" the server uses. The UTC date is a day behind it from 00:00 to
// 08:00 Bali time, which would shift boundary tests (e.g. "7 days before").
export const daysFromNow = (n) => addDays(todayInVillaTz(), n);
