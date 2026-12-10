// Local API server on an embedded PostgreSQL that lives in .test-tools/dev-db.
// Use this instead of `npm run server` so development never touches the remote
// database configured in .env.          npm run dev:local   (then: npm run dev)
//
// Seeds on first run:  host@local.test / guest@local.test  (password: localdev123)
// and the two villas the frontend expects (sunrise, sunset).
// Reset everything by deleting the .test-tools/dev-db folder.
import { existsSync } from "node:fs";
import path from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import bcrypt from "bcrypt";
import pkg from "pg";

const PG_PORT = Number(process.env.DEV_PG_PORT || 54329);
const dataDir = path.resolve(".test-tools", "dev-db");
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

process.env.DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:${PG_PORT}/sentilow_dev`;
process.env.JWT_SECRET ||= "local-dev-secret";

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
await pool.end();

const { startServer } = await import("../../server.js");
startServer();

const shutdown = async () => {
  await db.closePool().catch(() => {});
  await postgres.stop().catch(() => {});
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
