// PLAN #191: test runs left their temporary folders behind, thousands of them
// and some 47 MB each. A test file removes its own, also when it fails, and
// the runner removes those of files that were cut off.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { removeLeftDirs } from "./helpers/tempDirs.js";

const helper = (file) => JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "helpers", file)).href);

// A temporary folder of the test's own, in place of the system's.
const withRoot = async (work) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "sentilow-root-"));
  try {
    await work(root);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
};

// Runs `code` as a test file's process would, with `root` as the system's
// temporary folder.
const runIn = (root, code) => {
  const env = { ...process.env, TEMP: root, TMP: root, TMPDIR: root };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ["--input-type=module", "--eval", code], { env, encoding: "utf8", timeout: 90_000 });
};

test("the folders of test processes that are gone are removed, and no others (#191)", async () => {
  await withRoot(async (root) => {
    const gone = spawnSync(process.execPath, ["--eval", ""]).pid;
    const make = (name, files = {}) => {
      mkdirSync(path.join(root, name));
      for (const [file, text] of Object.entries({ PG_VERSION: "18", ...files })) writeFileSync(path.join(root, name, file), text);
    };
    make(`sentilow-pg-${gone}-aaaaaa`);
    make(`sentilow-pg-${gone}-bbbbbb`, { "postmaster.pid": `${gone}\nC:/data\n` });
    make(`sentilow-mig-${gone}-cccccc`);
    const kept = [
      `sentilow-pg-${process.pid}-dddddd`, // its test file is running
      `sentilow-pg-${gone}-eeeeee`, // its database is
      "sentilow-pg-ffffff", // from before the names said whose they are
      "sentilow-mig-123456",
      `other-pg-${gone}-gggggg`,
    ];
    for (const name of kept) make(name, name.endsWith("eeeeee") ? { "postmaster.pid": `${process.pid}\nC:/data\n` } : {});

    assert.equal(await removeLeftDirs(root), 3);
    assert.deepEqual(readdirSync(root).sort(), [...kept].sort());
  });
});

test("a test file that fails leaves no migration folder (#191)", async () => {
  await withRoot((root) => {
    const child = runIn(
      root,
      `const { migrationFilesDir } = await import(${helper("tempDirs.js")});
       console.log(migrationFilesDir());
       console.log(migrationFilesDir());
       throw new Error("the test failed");`,
    );
    assert.match(child.stderr, /the test failed/);
    const dirs = child.stdout.trim().split(/\r?\n/);
    assert.equal(dirs.length, 2);
    for (const dir of dirs) {
      assert.equal(path.dirname(dir), root);
      assert.equal(existsSync(dir), false);
    }
  });
});

test("a test environment that cannot start leaves no database folder (#191)", async () => {
  await withRoot((root) => {
    // The server refuses to load without a JWT secret, once PostgreSQL runs.
    const child = runIn(
      root,
      `const { startTestEnv } = await import(${helper("testEnv.js")});
       await startTestEnv({ env: { JWT_SECRET: "" } }).then(
         () => console.log("started"),
         (error) => console.log("refused: " + error.message),
       );
       process.exit(0);`,
    );
    assert.match(child.stdout, /^refused: .*JWT_SECRET/m);
    assert.deepEqual(readdirSync(root).filter((name) => name.startsWith("sentilow-")), []);
  });
});
