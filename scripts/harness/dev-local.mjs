// Local API server on an embedded PostgreSQL that lives in .test-tools/dev-db.
// Use this instead of `npm run server` so development never touches the remote
// database configured in .env.          npm run dev:local   (then: npm run dev)
//
// Seeds on first run:  host@local.test / guest@local.test  (password: localdev123)
// and the two villas the frontend expects (sunrise, sunset).
// Reset everything by deleting the .test-tools/dev-db folder.
//
// Payment keys in .env are blanked (#31), so this server holds no payment
// credentials. `npm run dev:local:paypal` keeps the PayPal keys, and only when
// PAYPAL_ENV=sandbox; live PayPal keys stop it from starting.
// ANTHROPIC_API_KEY is blanked too, so the price summary (P2-7) makes no paid
// call; `npm run dev:local -- --claude` keeps it.
// Emails are printed to this console, never sent (P4-2): the booking lookup's
// link shows up here.
// Photo uploads are off (P5-4): Cloudinary keys in .env are blanked.
// `npm run dev:local -- --cloudinary` keeps them and uploads to the folder
// "<CLOUDINARY_FOLDER>-dev", apart from the site's photos.
// Exchange rates for approximate prices (P7-3) come from Frankfurter, which
// needs no key (FX_RATES=off in .env turns them off).
//
// `npm run e2e` starts this with --e2e (PLAN P6-5): a database made afresh in
// .test-tools/e2e-db on every run (PostgreSQL on port 54339 unless
// DEV_PG_PORT says otherwise), seeded as above, and payments taken by the
// in-memory stand-in for PayPal the API tests use (lib/payments/fake.js: no
// keys, no network), and exchange rates by a stand-in with fixed rates
// (lib/exchangeRates/fake.js). It never uses PayPal, Claude, Cloudinary or
// Frankfurter.
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import EmbeddedPostgres from "embedded-postgres";
import bcrypt from "bcrypt";
import pkg from "pg";
import { devLocalPaymentEnv } from "../../lib/payments/config.js";
import { devLocalAdvisorEnv } from "../../lib/priceAdvisor/claude.js";
import { devLocalMailEnv } from "../../lib/mailer/config.js";
import { devLocalPhotoStorageEnv } from "../../lib/photoStorage/config.js";

const e2e = process.argv.includes("--e2e");
const realServices = ["--paypal-sandbox", "--claude", "--cloudinary"].filter((flag) => process.argv.includes(flag));
if (e2e && realServices.length > 0) {
  console.error(`[dev-local] --e2e runs without real services; leave out ${realServices.join(", ")}`);
  process.exit(1);
}
const PG_PORT = Number(process.env.DEV_PG_PORT || (e2e ? 54339 : 54329));

// Set before .env is read: dotenv never overrides a variable that exists, so
// the database in .env is never used here.
process.env.DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:${PG_PORT}/sentilow_dev`;
// Local tokens are signed with a local secret, never the one in .env.
process.env.JWT_SECRET ||= "local-dev-secret";
dotenv.config();
try {
  const payment = devLocalPaymentEnv(process.env, { paypalSandbox: process.argv.includes("--paypal-sandbox") });
  const advisor = devLocalAdvisorEnv(process.env, { claude: process.argv.includes("--claude") });
  const mail = devLocalMailEnv();
  const photos = devLocalPhotoStorageEnv(process.env, { cloudinary: process.argv.includes("--cloudinary") });
  // Blank, not deleted: db.js and server.js call dotenv.config() again.
  Object.assign(process.env, payment.overrides, advisor.overrides, mail.overrides, photos.overrides);
  if (e2e) {
    console.log("[dev-local] e2e: payments by the in-memory PayPal stand-in, fixed exchange rates; price advice and photo uploads off");
  } else {
    console.log(`[dev-local] ${payment.notice}`);
    console.log(`[dev-local] ${advisor.notice}`);
  }
  console.log(`[dev-local] ${mail.notice}`);
  if (!e2e) console.log(`[dev-local] ${photos.notice}`);
} catch (error) {
  console.error(`[dev-local] ${error.message}`);
  process.exit(1);
}

// In the repository's .test-tools, wherever this is started from (--e2e deletes it).
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const dataDir = path.join(repoRoot, ".test-tools", e2e ? "e2e-db" : "dev-db");
if (e2e) {
  // Every run starts from the seed alone. Left in place afterwards, to look at.
  try {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  } catch (error) {
    console.error(`[dev-local] could not clear ${dataDir} (${error.code}): is PostgreSQL from an earlier e2e run still running?`);
    process.exit(1);
  }
}
const postgres = new EmbeddedPostgres({
  databaseDir: dataDir,
  user: "postgres",
  password: "postgres",
  port: PG_PORT,
  persistent: true,
  postgresFlags: ["-c", "io_method=sync"], // no io_worker children left behind on Windows
  onLog: () => {},
  onError: () => {},
});

const firstRun = !existsSync(path.join(dataDir, "PG_VERSION"));
if (firstRun) await postgres.initialise();
await postgres.start();
if (firstRun) await postgres.createDatabase("sentilow_dev");

const db = await import("../../db.js");
await db.migrateSchema(); // local embedded DB only; same runner as `npm run migrate`

const pool = new pkg.Pool({ connectionString: process.env.DATABASE_URL });
const users = await pool.query("SELECT COUNT(*)::int AS n FROM users");
if (users.rows[0].n === 0) {
  const hash = await bcrypt.hash("localdev123", 10);
  await db.createUser({ name: "Local Host", email: "host@local.test", password_hash: hash, role: "host" });
  await db.createUser({ name: "Local Guest", email: "guest@local.test", password_hash: hash, role: "guest" });
  await db.upsertVillaConfigs({
    sunrise: { name: "Sunrise Villa", tagline: "Local dev seed", price: 180, capacity: 4, bedrooms: 2, baths: 2, amenities: ["Private pool", "Wi-Fi"] },
    sunset: { name: "Sunset Villa", tagline: "Local dev seed", price: 220, capacity: 6, bedrooms: 3, baths: 3, amenities: ["Private pool", "Wi-Fi"] },
  });
  console.log("[dev-local] seeded host@local.test / guest@local.test (password: localdev123)");
}
// The seeded accounts have confirmed their email address (PLAN P4-7), also in
// a local database made before that. Accounts signed up locally have not:
// their link is printed below with the other emails.
await pool.query(
  "UPDATE users SET email_verified_at = NOW() WHERE email IN ('host@local.test', 'guest@local.test') AND email_verified_at IS NULL",
);
await pool.end();

const { setExchangeRates, setPaymentAdapter, startServer } = await import("../../server.js");
if (e2e) {
  const { createFakePayPal } = await import("../../lib/payments/fake.js");
  const { createFakeExchangeRates } = await import("../../lib/exchangeRates/fake.js");
  // `mode` is only printed: it says that no PayPal is involved.
  setPaymentAdapter({ ...createFakePayPal({ webhooks: false }), mode: "stand-in for e2e tests (no keys, no network)" });
  setExchangeRates(createFakeExchangeRates());
}
startServer();

const shutdown = async () => {
  await db.closePool().catch(() => {});
  await postgres.stop().catch(() => {});
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
