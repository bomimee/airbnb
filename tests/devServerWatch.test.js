// PLAN #190: `npm run dev` watched .test-tools too, where the local and test
// databases and the browser tests' results live. The databases write all the
// time, which kept two CPU cores busy, and new results reloaded the page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const configFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "vite.config.js");

test("the dev server watches the site's files, not the test databases and results (#190)", async () => {
  // A small stand-in for the repository, served with the repository's config.
  const root = mkdtempSync(path.join(os.tmpdir(), "sentilow-watch-"));
  const source = path.join(root, "src", "main.js");
  const database = path.join(root, ".test-tools", "dev-db", "base", "1");
  let server;
  try {
    for (const file of [source, database]) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "0");
    }
    server = await createServer({
      configFile,
      root,
      logLevel: "silent",
      server: { middlewareMode: true, hmr: false, ws: false },
      optimizeDeps: { noDiscovery: true, include: [] },
    });
    const changed = new Set();
    server.watcher.on("change", (file) => changed.add(path.resolve(file)));

    // Each round writes the database first, so once the source's change has
    // been reported, the database's would have been too.
    const deadline = Date.now() + 30_000;
    for (let round = 1; !(changed.has(source) && round > 5) && Date.now() < deadline; round += 1) {
      writeFileSync(database, String(round));
      writeFileSync(source, String(round));
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.ok(changed.has(source), "a change to the site's code is seen");
    assert.deepEqual([...changed].filter((file) => file !== source), []);
    const watched = Object.keys(server.watcher.getWatched()).map((dir) => path.relative(root, path.resolve(root, dir)));
    assert.ok(watched.includes("src"));
    assert.deepEqual(watched.filter((dir) => dir.startsWith(".test-tools")), []);
  } finally {
    await server?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
