// The API keeps answering when the database closes its connections, as it does
// when Neon restarts or suspends a compute, during maintenance, or when the
// network drops (PLAN #119). node-postgres raises 'error' for a closed
// connection; with no listener, that ended the server process.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import pkg from "pg";
import { startTestEnv } from "./helpers/testEnv.js";

let env;
let db;
let admin; // the test's own connection, which closes the others

before(async () => {
  env = await startTestEnv();
  db = await import("../db.js");
  admin = new pkg.Client({ connectionString: env.databaseUrl });
  await admin.connect();
});

after(async () => {
  await admin?.end();
  await env?.stop();
});

const waitFor = async (check, what) => {
  const deadline = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const otherConnections = async () =>
  (
    await admin.query(
      `SELECT count(*)::int AS open FROM pg_stat_activity
        WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()`,
    )
  ).rows[0].open;

// Records what db.js logs ("[db] ...") instead of printing it.
const recordDbLog = () => {
  const lines = [];
  const realError = console.error;
  console.error = (...args) => {
    const line = args.map(String).join(" ");
    if (line.startsWith("[db] ")) lines.push(line);
    else realError(...args);
  };
  return { lines, stop: () => (console.error = realError) };
};

test("the API keeps answering after the database closes the idle connections in its pool (PLAN #119)", async () => {
  // Leave some of the server's connections idle in its pool.
  const warm = await Promise.all([1, 2, 3].map(() => env.api("/api/properties")));
  assert.deepEqual(warm.map((res) => res.status), [200, 200, 200]);
  const log = recordDbLog();
  try {
    // Every other connection here is the server's: env.pool has opened none.
    const { rowCount: closed } = await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()`,
    );
    assert.ok(closed >= 1);
    await waitFor(async () => (await otherConnections()) === 0, "the closed connections to end");
    // One line per lost connection: the pool has seen them all, so the next
    // request cannot be handed one of them.
    await waitFor(() => log.lines.length === closed, `the server to log ${closed} lost connection(s)`);

    const res = await env.api("/api/properties");
    assert.equal(res.status, 200);
    assert.match(log.lines[0], /^\[db\] lost a database connection: /);
  } finally {
    log.stop();
  }
});

test("a transaction whose connection the database closes between two queries fails, and the API keeps answering (PLAN #119)", async () => {
  // A connection taken from the pool, as while a capture waits for PayPal.
  const log = recordDbLog();
  try {
    await assert.rejects(
      db.withTransaction(async (client) => {
        const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
        const ended = new Promise((resolve) => client.once("end", resolve));
        await admin.query("SELECT pg_terminate_backend($1)", [rows[0].pid]);
        await ended;
        await client.query("SELECT 1");
      }),
    );
    assert.equal(log.lines.length, 1, "one line for the lost connection");

    const res = await env.api("/api/properties");
    assert.equal(res.status, 200);
  } finally {
    log.stop();
  }
});

test("a transaction whose connection the database closes during a query fails, and the API keeps answering (PLAN #119)", async () => {
  const log = recordDbLog();
  try {
    await assert.rejects(
      db.withTransaction(async (client) => {
        const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
        const sleeping = client.query("SELECT pg_sleep(10)");
        // The query can fail before pg_terminate_backend answers: handled now,
        // awaited below.
        sleeping.catch(() => {});
        await admin.query("SELECT pg_terminate_backend($1)", [rows[0].pid]);
        await sleeping;
      }),
      /terminating connection|Connection terminated/,
    );
    await waitFor(() => log.lines.length > 0, "the server to log the lost connection");

    const res = await env.api("/api/properties");
    assert.equal(res.status, 200);
  } finally {
    log.stop();
  }
});
