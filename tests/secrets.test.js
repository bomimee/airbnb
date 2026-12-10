// PLAN P0-3: the server refuses to start with a missing or published JWT secret.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { requireJwtSecret } from "../lib/secrets.js";

test("a missing, blank or published JWT secret is refused", () => {
  assert.throws(() => requireJwtSecret({}), /JWT_SECRET is not set/);
  for (const value of ["", "   ", "supersecretjwtkey", "change_this_to_a_long_random_secret"]) {
    assert.throws(() => requireJwtSecret({ JWT_SECRET: value }), /JWT_SECRET/, JSON.stringify(value));
  }
});

test("a configured JWT secret is returned unchanged", () => {
  assert.equal(requireJwtSecret({ JWT_SECRET: "k3!x-long-random" }), "k3!x-long-random");
});

const serverUrl = pathToFileURL(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "server.js"),
).href;

// Evaluates server.js in a fresh process, as `node server.js` does on boot, but
// without listening or touching a database: the working directory is an empty
// temp folder so dotenv finds no .env, DATABASE_URL points at a closed local
// port (pg connects lazily), and OAuth keys are blank.
const importServer = (jwtSecret) => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "sentilow-boot-"));
  const env = {
    ...process.env,
    DATABASE_URL: "postgresql://nobody@127.0.0.1:1/none",
    GOOGLE_CLIENT_ID: "",
    GOOGLE_CLIENT_SECRET: "",
  };
  delete env.JWT_SECRET;
  delete env.NODE_TEST_CONTEXT;
  if (jwtSecret !== undefined) env.JWT_SECRET = jwtSecret;
  try {
    return spawnSync(
      process.execPath,
      ["--input-type=module", "--eval", `await import(${JSON.stringify(serverUrl)}); process.exit(0);`],
      { cwd, env, encoding: "utf8", timeout: 60_000 },
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
};

test("server.js refuses to start without JWT_SECRET", () => {
  const result = importServer(undefined);
  assert.notEqual(result.status, 0, "server.js loaded without a JWT secret");
  assert.match(result.stderr, /JWT_SECRET is not set/);
});

test("server.js refuses to start with the old hard-coded JWT secret", () => {
  const result = importServer("supersecretjwtkey");
  assert.notEqual(result.status, 0, "server.js loaded with a published JWT secret");
  assert.match(result.stderr, /JWT_SECRET is a placeholder/);
});

test("server.js loads when JWT_SECRET is set (control for the tests above)", () => {
  const result = importServer("boot-test-secret");
  assert.equal(result.status, 0, result.stderr);
});
