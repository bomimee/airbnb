// The database check behind GET /api/health/db (PLAN P6-3): pure, with a fake
// database and clock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeHealthCheck } from "../lib/healthCheck.js";

const clock = () => {
  let ms = 1_000_000;
  return { now: () => ms, advance: (by) => (ms += by) };
};

test("healthy while the database answers; one question per cacheMs, shared by the requests in between", async () => {
  const time = clock();
  let asked = 0;
  const check = makeHealthCheck({ ping: async () => void asked++, cacheMs: 5000, now: time.now });
  assert.equal(await check(), true);
  assert.deepEqual(await Promise.all([check(), check(), check()]), [true, true, true]);
  assert.equal(asked, 1);
  time.advance(5000);
  assert.equal(await check(), true);
  assert.equal(asked, 2);
});

test("requests that arrive while the question is out wait for its answer (one question)", async () => {
  let asked = 0;
  let answer;
  const check = makeHealthCheck({ ping: () => (asked++, new Promise((resolve) => (answer = resolve))) });
  const waiting = [check(), check(), check()];
  answer();
  assert.deepEqual(await Promise.all(waiting), [true, true, true]);
  assert.equal(asked, 1);
});

test("down when the database refuses or does not answer in time; said once, and again when it is back", async () => {
  const time = clock();
  const changes = [];
  let behaviour = "refuse";
  const ping = () =>
    behaviour === "refuse"
      ? Promise.reject(new Error("connect ECONNREFUSED"))
      : behaviour === "hang"
        ? new Promise(() => {})
        : Promise.resolve();
  const check = makeHealthCheck({ ping, cacheMs: 1000, timeoutMs: 30, now: time.now, onChange: (c) => changes.push(c) });

  assert.equal(await check(), false);
  time.advance(1000);
  behaviour = "hang";
  assert.equal(await check(), false);
  time.advance(1000);
  behaviour = "answer";
  assert.equal(await check(), true);
  time.advance(1000);
  assert.equal(await check(), true);

  assert.deepEqual(changes, [{ ok: false, problem: "connect ECONNREFUSED" }, { ok: true }]);
});

test("a log call that throws changes nothing: the next question is asked as usual", async () => {
  const time = clock();
  let asked = 0;
  const check = makeHealthCheck({
    ping: async () => {
      asked += 1;
      throw new Error("down");
    },
    cacheMs: 1000,
    now: time.now,
    onChange: () => {
      throw new Error("the log failed");
    },
  });
  assert.equal(await check(), false);
  time.advance(1000);
  assert.equal(await check(), false);
  assert.equal(asked, 2);
});

test("a first answer that is healthy is not logged", async () => {
  const changes = [];
  const check = makeHealthCheck({ ping: async () => {}, onChange: (c) => changes.push(c) });
  assert.equal(await check(), true);
  assert.deepEqual(changes, []);
});
