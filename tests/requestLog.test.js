// Request log lines (PLAN P6-3): a small Express app with the middleware, no
// database.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { readdirSync, readFileSync } from "node:fs";
import { errorFieldsForLog, errorForLog, errorTextForLog } from "../lib/redact.js";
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

// What a log line says about an error (#173): pg's `detail` quotes the row
// (`Key (lower(email))=(...)`), so a log never prints the whole error object.
const pgUniqueViolation = () =>
  Object.assign(new Error('duplicate key value violates unique constraint "users_email_lower"'), {
    code: "23505",
    constraint: "users_email_lower",
    detail: "Key (lower(email))=(guest@example.test) already exists.",
    table: "users",
    schema: "public",
    severity: "ERROR",
  });

test("errorForLog: the message, stack and the fields that name the failure, never pg's detail or an address (#173)", () => {
  const text = errorForLog(pgUniqueViolation());
  assert.match(text, /^Error: duplicate key value violates unique constraint "users_email_lower"\n {4}at /);
  assert.match(text, /\n {4}\(code=23505 constraint=users_email_lower\)$/);
  assert.doesNotMatch(text, /guest@example\.test|Key \(|already exists|public/);
  assert.deepEqual(errorFieldsForLog(pgUniqueViolation()), { code: "23505", constraint: "users_email_lower" });
  const paypal = Object.assign(new Error("PayPal said no"), { status: 422, issue: "INSTRUMENT_DECLINED", debugId: "abc123", body: { payer: "x" } });
  assert.deepEqual(errorFieldsForLog(paypal), { status: 422, issue: "INSTRUMENT_DECLINED", debugId: "abc123" });
  assert.deepEqual(errorFieldsForLog(Object.assign(new Error("x"), { code: { nested: true } })), {}, "only plain values");
});

test("errorTextForLog: hides addresses in the message, keeps the stack's frames as they are (#173)", () => {
  const error = new Error('invalid input syntax for type bigint: "guest@example.test"\nsecond line to: other@example.test');
  error.stack = `${error.stack.split("\n")[0]}\nsecond line to: other@example.test\n    at run (/srv/app/node_modules/@anthropic-ai/sdk/index.js:10:5)\n    at async main (/srv/app/server.js:1:1)`;
  assert.equal(
    errorTextForLog(error),
    'Error: invalid input syntax for type bigint: "[address]"\nsecond line to: [address]\n' +
      "    at run (/srv/app/node_modules/@anthropic-ai/sdk/index.js:10:5)\n    at async main (/srv/app/server.js:1:1)",
  );
  assert.equal(errorTextForLog(Object.assign(new Error("no stack to: a@b.test"), { stack: undefined })), "no stack to: [address]");
  assert.equal(errorTextForLog("thrown text for c@d.test"), "thrown text for [address]");
  assert.equal(errorTextForLog(undefined), "undefined");
  assert.equal(errorForLog(null), "null");
  // A message line that looks like a frame is still the message.
  assert.equal(errorTextForLog(new Error("first\n   at guest@example.test")).split("\n").slice(0, 2).join("\n"), "Error: first\n   at [address]");
  assert.equal(errorTextForLog({ message: "not an Error, to e@f.test" }), "not an Error, to [address]");
});

test("errorForLog: the errors it wraps, as the whole object showed them, with the same care (#173)", () => {
  // pg-pool wraps a connection timeout; the cause has its own fields.
  const timeout = new Error("Connection terminated due to connection timeout", {
    cause: Object.assign(new Error("connect to guest@example.test failed"), { code: "ETIMEDOUT", detail: "row of guest@example.test" }),
  });
  const text = errorForLog(timeout);
  assert.match(text, /^Error: Connection terminated due to connection timeout\n {4}at /);
  assert.match(text, /\n {4}\[cause\] Error: connect to \[address\] failed\n {4}at [^\n]+[\s\S]*\n {4}\(code=ETIMEDOUT\)$/);
  assert.doesNotMatch(text, /guest@example\.test|row of/);
  // Connecting to every address of a host failed: an empty message, the
  // members say why.
  const members = [1, 2, 3, 4, 5, 6, 7].map((n) => Object.assign(new Error(`connect ECONNREFUSED 10.0.0.${n}:5432`), { code: "ECONNREFUSED" }));
  const refused = Object.assign(new AggregateError(members, ""), { code: "ECONNREFUSED" });
  const lines = errorForLog(refused).split("\n");
  assert.equal(lines[0], "AggregateError");
  assert.ok(lines.includes("    (code=ECONNREFUSED)"));
  assert.ok(lines.includes("    [errors 1] connect ECONNREFUSED 10.0.0.1:5432 (code=ECONNREFUSED)"));
  assert.ok(lines.includes("    [errors 5] connect ECONNREFUSED 10.0.0.5:5432 (code=ECONNREFUSED)"));
  assert.equal(lines.at(-1), "    [errors] 2 more");
  assert.ok(!lines.some((line) => line.startsWith("    [errors 6]")), "at most five members");
  // A cause that is its own cause ends three deep.
  const loop = new Error("loop");
  loop.cause = loop;
  assert.equal(errorForLog(loop).match(/\[cause\]/g).length, 3);
  // The top fields stay apart for the unhandled-error line; a cause's are in the text.
  assert.doesNotMatch(errorTextForLog(Object.assign(new Error("top"), { code: "X1" })), /X1/);
  assert.match(errorTextForLog(new Error("top", { cause: Object.assign(new Error("inner"), { code: "X2" }) })), /\(code=X2\)$/);
});

test("errorForLog never throws: it runs in catch blocks (#173)", () => {
  const throwing = Object.defineProperty(new Error("getter"), "stack", {
    get() {
      throw new Error("no stack");
    },
  });
  assert.equal(errorForLog(throwing), "(the error could not be described)");
  assert.equal(errorForLog(Object.create(null)), "(the error could not be described)");
  assert.deepEqual(errorFieldsForLog(Object.defineProperty({}, "code", { get: () => { throw new Error("x"); } })), {});
  assert.match(errorForLog(Object.assign(new Error("odd stack to g@h.test"), { stack: 42 })), /^odd stack to \[address\]$/);
  assert.match(errorForLog(new AggregateError([Object.create(null)], "some")), /\[errors 1\] \(the error could not be described\)/);
});

test("no server log prints a whole error object (#173)", () => {
  const sources = [
    "server.js",
    "db.js",
    ...["routes", "services", "lib"].flatMap((dir) =>
      readdirSync(dir, { recursive: true })
        .filter((file) => /\.(js|mjs)$/.test(file))
        .map((file) => `${dir}/${file.replaceAll("\\", "/")}`),
    ),
  ];
  const ERROR = "(?:error|err|e|again|reason|cause)";
  const WHOLE_ERROR = [
    // console.error(error), console.error(label, error), ..., error, ...),
    // over several lines too.
    new RegExp(`console\\.\\w+\\(\\s*${ERROR}\\s*[,)]`, "g"),
    new RegExp(`console\\.\\w+\\([^;]*?,\\s*${ERROR}\\s*[,)]`, "gs"),
    // { error } in a logged object: JSON.stringify writes pg's detail.
    new RegExp(`console\\.\\w+\\([^;]*?(?:(?<!\\$)\\{\\s*${ERROR}\\s*[,}]|,\\s*${ERROR}\\s*\\})`, "gs"),
    /\.catch\(\s*console\./g,
  ];
  const offenders = sources.flatMap((file) => {
    const text = readFileSync(file, "utf8");
    return WHOLE_ERROR.flatMap((pattern) =>
      [...text.matchAll(pattern)].map((match) => `${file}:${text.slice(0, match.index).split("\n").length}`),
    );
  });
  assert.deepEqual(offenders, [], "log errorForLog(error), not error");
  // The check finds what it is for.
  const sample = 'console.error("a", error);\nconsole.error(\n  "b",\n  err,\n);\nconsole.warn(e);\nconsole.log({ error });\nconsole.log({ at, err });\nconsole.error(`x ${reason}`);\np.catch(console.error);\nconsole.error("c", errorForLog(error));';
  assert.deepEqual(
    WHOLE_ERROR.map((pattern) => [...sample.matchAll(pattern)].length),
    [1, 2, 2, 1],
  );
});
