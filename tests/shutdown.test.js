// Stopping the server without cutting off work in progress (PLAN #122):
// lib/shutdown.js on a plain HTTP server, then `node server.js`'s handler on a
// test database.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeShutdown } from "../lib/shutdown.js";
import { startTestEnv } from "./helpers/testEnv.js";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const listen = (handler) =>
  new Promise((resolve) => {
    const server = http.createServer(handler);
    // Longer than any wait below: a connection left open must not hold the shutdown.
    server.keepAliveTimeout = 10_000;
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
const urlOf = (server) => `http://127.0.0.1:${server.address().port}/`;
const waitFor = async (check) => {
  const until = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await delay(5);
  }
};

test("a request in progress is answered; then the background work ends, the pool closes, and it exits with 0", async () => {
  const events = [];
  let answerNow;
  const server = await listen((req, res) => {
    events.push("request");
    new Promise((resolve) => (answerNow = resolve)).then(() => {
      res.end("ok");
      events.push("answered");
    });
  });
  const shutdown = makeShutdown({
    server,
    beginStopping: () => events.push("stop signal"),
    stopSchedules: async () => {
      events.push("schedules stopping");
      await delay(20);
      events.push("schedules stopped");
    },
    afterRequests: async () => events.push("after requests"),
    closePool: async () => events.push("pool closed"),
    idleSweepMs: 20,
    log: (line) => events.push(line),
    exit: (code) => events.push(`exit ${code}`),
  });

  const url = urlOf(server);
  const answer = fetch(url);
  await waitFor(() => events.includes("request"));
  const done = shutdown("SIGTERM");
  assert.equal(shutdown("SIGINT"), done, "a second signal waits for the same shutdown");
  await delay(50);
  await assert.rejects(fetch(url), "no new connections");
  assert.ok(!events.includes("pool closed"), "the pool stays open while a request runs");

  const answeredAt = Date.now();
  answerNow();
  const res = await answer;
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "ok");
  await done;
  assert.ok(Date.now() - answeredAt < 2_000, "the connection left open after the answer did not hold it");

  const at = (event) => events.indexOf(event);
  assert.deepEqual(events.slice(0, 2), ["request", "[shutdown] SIGTERM: taking no new requests, finishing the ones in progress"]);
  assert.ok(at("stop signal") >= 0 && at("stop signal") < at("schedules stopping"), "work under way hears it first (#156)");
  assert.ok(at("schedules stopping") < at("answered"), "timers stop first");
  assert.ok(at("answered") < at("after requests"));
  assert.ok(at("schedules stopped") < at("pool closed"));
  assert.ok(at("after requests") < at("pool closed"));
  assert.deepEqual(events.slice(at("pool closed")), ["pool closed", "[shutdown] done", "exit 0"]);
});

test("a request that never ends: at the deadline it says so and exits with 1, without waiting for the pool", async () => {
  let received = false;
  const server = await listen(() => {
    received = true; // never answers
  });
  const events = [];
  let poolClosed = false;
  const shutdown = makeShutdown({
    server,
    closePool: async () => {
      poolClosed = true;
    },
    deadlineMs: 200,
    log: (line) => events.push(line),
    exit: (code) => events.push(`exit ${code}`),
  });
  const answer = fetch(urlOf(server)).then(
    () => "answered",
    () => "connection closed",
  );
  await waitFor(() => received);
  await shutdown("SIGTERM");
  assert.match(events.join("\n"), /still running after 0\.2s: requests, background work; exiting anyway/);
  assert.equal(events.at(-1), "exit 1");
  assert.equal(poolClosed, false);
  assert.equal(await answer, "connection closed");
});

test("background work that does not end in time is named, and a step that fails does not end the waiting", async () => {
  const slow = await listen((req, res) => res.end());
  const events = [];
  await makeShutdown({
    server: slow,
    afterRequests: () => new Promise(() => {}),
    deadlineMs: 200,
    log: (line) => events.push(line),
    exit: (code) => events.push(`exit ${code}`),
  })("SIGTERM");
  assert.match(events.join("\n"), /still running after 0\.2s: background work;/);
  assert.equal(events.at(-1), "exit 1");

  // A step that fails while a request is still running: logged, and the rest
  // still waits for the request and the after-answer work.
  let answerNow;
  const failing = await listen((req, res) => {
    new Promise((resolve) => (answerNow = resolve)).then(() => res.end("ok"));
  });
  const url = urlOf(failing);
  const more = [];
  let poolClosed = false;
  const shutdown = makeShutdown({
    server: failing,
    beginStopping: () => {
      throw new Error("test: signal failed");
    },
    stopSchedules: async () => {
      throw new Error("test: stop failed");
    },
    afterRequests: async () => more.push("after requests"),
    closePool: async () => {
      poolClosed = true;
      throw new Error("test: pool failed");
    },
    idleSweepMs: 20,
    log: (line) => more.push(line),
    exit: (code) => more.push(`exit ${code}`),
  });
  const answer = fetch(url);
  await waitFor(() => answerNow);
  const done = shutdown("SIGTERM");
  await delay(50);
  assert.ok(more.includes("[shutdown] giving the stop signal failed: test: signal failed"));
  assert.ok(more.includes("[shutdown] stopping the schedules failed: test: stop failed"));
  assert.ok(!more.includes("after requests"), "still waiting for the request");
  answerNow();
  assert.equal((await answer).status, 200);
  await done;
  assert.ok(more.includes("after requests"));
  assert.equal(poolClosed, true);
  assert.ok(more.includes("[shutdown] closing the database pool failed: test: pool failed"));
  assert.equal(more.at(-1), "exit 0");
});

test("a money handler whose client has gone is still waited for (services/inFlight.js)", async () => {
  const { allFinished, finishBeforeExit } = await import("../services/inFlight.js");
  const events = [];
  let finishCapture;
  const server = await listen(
    finishBeforeExit(async (req, res) => {
      events.push("capture started");
      await new Promise((resolve) => (finishCapture = resolve));
      events.push("capture recorded");
      if (!res.destroyed) res.end("ok");
    }),
  );
  const shutdown = makeShutdown({
    server,
    afterRequests: allFinished,
    closePool: async () => events.push("pool closed"),
    idleSweepMs: 20,
    log: (line) => events.push(line),
    exit: (code) => events.push(`exit ${code}`),
  });
  const guestLeaves = new AbortController();
  const answer = fetch(urlOf(server), { signal: guestLeaves.signal }).catch(() => "tab closed");
  await waitFor(() => events.includes("capture started"));
  const done = shutdown("SIGTERM");
  guestLeaves.abort();
  assert.equal(await answer, "tab closed");
  await delay(150);
  assert.ok(!events.includes("pool closed"), "the pool stays open for the handler");
  finishCapture();
  await done;
  const at = (event) => events.indexOf(event);
  assert.ok(at("capture recorded") < at("pool closed"));
  assert.equal(events.at(-1), "exit 0");
});

test("a database pool that does not close in time is named at the deadline", async () => {
  const server = await listen((req, res) => res.end());
  const events = [];
  await makeShutdown({
    server,
    closePool: () => new Promise(() => {}),
    deadlineMs: 200,
    log: (line) => events.push(line),
    exit: (code) => events.push(`exit ${code}`),
  })("SIGTERM");
  assert.match(events.join("\n"), /still running after 0\.2s: database pool;/);
  assert.equal(events.at(-1), "exit 1");
});

// server.js itself: runServer gives SIGTERM to the handler above. Run in a
// child process on a test database (its DATABASE_URL wins over .env, and the
// working directory has no .env).
test("node server.js: SIGTERM answers the request in progress, waits for tracked work, closes the pool and exits with 0", async () => {
  const env = await startTestEnv();
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const serverUrl = pathToFileURL(path.join(root, "server.js")).href;
  const inFlightUrl = pathToFileURL(path.join(root, "services", "inFlight.js")).href;
  const cwd = mkdtempSync(path.join(os.tmpdir(), "sentilow-shutdown-"));
  try {
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `const { runServer } = await import(${JSON.stringify(serverUrl)});
         const { trackUntilSettled } = await import(${JSON.stringify(inFlightUrl)});
         const server = await runServer(0);
         // The signal arrives while this request is being answered, with work
         // still running that a money handler would have left.
         server.once("request", () => {
           trackUntilSettled(new Promise((resolve) => setTimeout(() => {
             console.log("tracked work done");
             resolve();
           }, 300)));
           process.emit("SIGTERM");
         });
         const ask = async () => {
           const res = await fetch("http://127.0.0.1:" + server.address().port + "/api/health/db");
           console.log("answered " + res.status);
         };
         if (server.listening) ask();
         else server.on("listening", ask);`,
      ],
      {
        cwd,
        env: { ...process.env, DATABASE_URL: env.databaseUrl, JWT_SECRET: "shutdown-test-secret", GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "" },
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
    assert.match(child.stdout, /\[shutdown\] SIGTERM: taking no new requests/);
    assert.match(child.stdout, /answered 200/);
    assert.match(child.stdout, /\[shutdown\] done/);
    assert.ok(child.stdout.indexOf("answered 200") < child.stdout.indexOf("[shutdown] done"));
    assert.match(child.stdout, /tracked work done/);
    assert.ok(child.stdout.indexOf("tracked work done") < child.stdout.indexOf("[shutdown] done"), "waits for tracked work");
    assert.doesNotMatch(`${child.stdout}\n${child.stderr}`, /\[shutdown\] .*failed/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    await env?.stop();
  }
});
