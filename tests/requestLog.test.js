// Request log lines (PLAN P6-3): a small Express app with the middleware, no
// database.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { jsonLine, requestLog } from "../lib/requestLog.js";

const lines = [];
let server;
let base;

before(async () => {
  const app = express();
  app.use(
    requestLog({
      write: (line) => lines.push(JSON.parse(line)),
      skip: ({ route, status }) => route === "/api/health" && status < 500,
    }),
  );
  app.get("/api/health", (req, res) => res.json({ status: "ok" }));
  app.get("/api/ical/:token", (req, res) => res.send("BEGIN:VCALENDAR"));
  app.get("/api/broken", (req, res) => res.status(500).json({ error: "Internal server error" }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server?.close(resolve)));

// The line is written when the answer is finished, which can come just after
// the client has read it.
const nextLine = async () => {
  for (let i = 0; i < 100 && lines.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  return lines.shift();
};

test("a request line names the route's pattern, never the address asked for, and nothing about the guest", async () => {
  const res = await fetch(`${base}/api/ical/SECRET-export-token?token=SECRET-link`, {
    headers: { "X-Forwarded-For": "203.0.113.9", Authorization: "Bearer SECRET-jwt" },
  });
  assert.equal(res.status, 200);
  const line = await nextLine();
  assert.deepEqual(Object.keys(line).sort(), ["event", "level", "method", "ms", "requestId", "route", "status", "time"]);
  assert.equal(line.event, "request");
  assert.equal(line.level, "info");
  assert.equal(line.method, "GET");
  assert.equal(line.route, "/api/ical/:token");
  assert.equal(line.status, 200);
  assert.ok(Number.isInteger(line.ms) && line.ms >= 0);
  assert.doesNotMatch(JSON.stringify(line), /SECRET|203\.0\.113\.9/);
  assert.equal(line.requestId, res.headers.get("x-request-id"));
});

test("every answer has its own X-Request-Id; a 404 has no route and a 500 is an error line", async () => {
  const missing = await fetch(`${base}/api/no-such-route`);
  assert.equal(missing.status, 404);
  const notFound = await nextLine();
  assert.equal(notFound.route, null);
  assert.equal(notFound.level, "warn");

  const broken = await fetch(`${base}/api/broken`);
  const errorLine = await nextLine();
  assert.equal(errorLine.level, "error");
  assert.equal(errorLine.status, 500);
  assert.notEqual(broken.headers.get("x-request-id"), missing.headers.get("x-request-id"));
});

test("skipped requests (a healthy health check) write no line but still get an id", async () => {
  const res = await fetch(`${base}/api/health`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("x-request-id"), /^[0-9a-f-]{36}$/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(lines, []);
});

test("jsonLine: one line of JSON with the time, level and event first", () => {
  const line = jsonLine("error", "unhandled-error", { requestId: "r1", error: "Error: boom\n    at x" });
  assert.doesNotMatch(line, /\n/);
  const parsed = JSON.parse(line);
  assert.deepEqual(Object.keys(parsed), ["time", "level", "event", "requestId", "error"]);
  assert.ok(!Number.isNaN(Date.parse(parsed.time)));
});
