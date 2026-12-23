// PLAN P5-2: basic defenses.
//   - security headers on every answer (helmet), without an opener policy that
//     would cut the Google sign-in popup off from the tab that opened it;
//   - CORS answers only the origins in CORS_ORIGIN (a list; bad values stop
//     the server at start);
//   - JSON bodies over 1 MB are refused (413), on every route (since P5-4
//     photos go to the photo storage, not in a body);
//   - a server error never tells the guest its cause, nor a provider's answer;
//   - sign-in, emailed links and the exported calendar are limited per
//     network address (429 with Retry-After), counted in the database;
//   - every write endpoint checks its input (zod), and the photo and section
//     routes act only on the villa in their path (#69).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { LIMITS } from "../lib/rateLimits.js";
import { corsOriginsFrom, DEFAULT_CORS_ORIGIN } from "../lib/corsOrigins.js";
import { isAnswerError, unhandledErrorAnswer } from "../lib/httpErrors.js";
import { trustProxyFromEnv } from "../lib/clientAddress.js";
import { PaymentProviderError } from "../lib/payments/paypal.js";
import { CAPTURE_ANSWER_WAIT_MINUTES } from "../lib/payments/timing.js";
import { PriceAdvisorError } from "../lib/priceAdvisor/claude.js";
import { createFakePayPal } from "../lib/payments/fake.js";
import { createFakeCloudinary } from "../lib/photoStorage/fakeCloudinary.js";
import { createCloudinaryStorage } from "../lib/photoStorage/cloudinary.js";

const SITE = "https://sentilow.test";
const WWW = "https://www.sentilow.test";

let env;
let server;
let host;
let villaId;
let otherVillaId;
let cloud;

before(async () => {
  env = await startTestEnv({ env: { CORS_ORIGIN: `${SITE}, ${WWW}/` } });
  server = await import("../server.js");
  host = await env.createUser({ role: "host" });
  villaId = await env.seedVilla({ price: 100 });
  otherVillaId = await env.seedVilla({ price: 100 });
  cloud = createFakeCloudinary();
  server.setPhotoStorage(createCloudinaryStorage(cloud.settings, { fetch: cloud.fetch, now: cloud.now }));
});
after(() => env?.stop());

// A small JPEG as a data URL, padded to about `bytes` characters.
const jpeg = (bytes = 0) => `data:image/jpeg;base64,/9j/${"A".repeat(Math.max(4, bytes - 4 - (bytes % 4)))}`;
const asHost = (path, options = {}) => env.api(path, { token: host.token, ...options });
const addPhoto = (villa, body) => asHost(`/api/properties/${villa}/photos`, { body });
const addSection = (villa, body) => asHost(`/api/properties/${villa}/sections`, { body });
const photosOf = async (villa) => (await env.api(`/api/properties/${villa}/photos`)).json;
// A photo uploaded as the host's browser does (PLAN P5-4): a signed form from
// the server, the photo to (fake) Cloudinary, and Cloudinary's answer.
const uploaded = async () => {
  const form = await asHost("/api/photo-uploads", { method: "POST" });
  assert.equal(form.status, 200, form.text);
  const { status, body } = cloud.receiveUpload({ ...form.json.fields, file: jpeg(1000) });
  assert.equal(status, 200, JSON.stringify(body));
  return body;
};

test("security headers come with every answer, but no opener policy (the Google sign-in popup must reach its tab)", async () => {
  for (const path of ["/api/health", "/auth/google", "/api/no-such-route"]) {
    const res = await env.api(path);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", path);
    assert.ok(res.headers.get("content-security-policy"), `${path}: CSP`);
    assert.ok(res.headers.get("strict-transport-security"), `${path}: HSTS`);
    assert.equal(res.headers.get("x-frame-options"), "SAMEORIGIN", path);
    assert.equal(res.headers.get("x-powered-by"), null, `${path}: no X-Powered-By`);
    assert.equal(res.headers.get("cross-origin-opener-policy"), null, `${path}: no COOP`);
  }
});

test("CORS answers only the site's own origins", async () => {
  for (const origin of [SITE, WWW]) {
    const res = await env.api("/api/health", { headers: { Origin: origin } });
    assert.equal(res.headers.get("access-control-allow-origin"), origin);
  }
  const other = await env.api("/api/health", { headers: { Origin: "https://evil.test" } });
  assert.equal(other.headers.get("access-control-allow-origin"), null);
  const preflight = await env.api("/api/bookings", {
    method: "OPTIONS",
    headers: { Origin: "https://evil.test", "Access-Control-Request-Method": "POST" },
  });
  assert.equal(preflight.headers.get("access-control-allow-origin"), null);

  assert.deepEqual(corsOriginsFrom(undefined), [DEFAULT_CORS_ORIGIN]);
  assert.deepEqual(corsOriginsFrom(" "), [DEFAULT_CORS_ORIGIN]);
  assert.deepEqual(corsOriginsFrom("https://A.test/, http://localhost:5173"), ["https://a.test", "http://localhost:5173"]);
  for (const bad of ["*", "https://a.test/app", "https://a.test?x=1", "ftp://a.test", "a.test", "https://user@a.test", "https://a.test, *"]) {
    assert.throws(() => corsOriginsFrom(bad), /CORS_ORIGIN/, bad);
  }
});

test("JSON bodies over 1 MB are refused on every route, photo and villa content routes too (P5-4)", async () => {
  const big = await env.api("/api/quotes", { body: { villaId, padding: "x".repeat(1_100_000) } });
  assert.equal(big.status, 413);
  assert.ok(big.json.error);

  // Photos go to the photo storage: their routes take a small body like any other.
  const photo = await addPhoto(villaId, { upload: await uploaded() });
  assert.equal(photo.status, 201, photo.text.slice(0, 200));
  assert.equal((await addPhoto(villaId, { image_url: jpeg(2_000_000) })).status, 413);
  assert.equal((await asHost("/api/villa-configs", { method: "PUT", body: { configs: { [villaId]: { name: "x".repeat(1_100_000) } } } })).status, 413);
  const anonymous = await env.api(`/api/properties/${villaId}/photos`, { body: { upload: await uploaded() } });
  assert.equal(anonymous.status, 401);
  const asGuest = await env.api(`/api/properties/${villaId}/photos`, { token: (await env.createUser()).token, body: { upload: await uploaded() } });
  assert.equal(asGuest.status, 403);
  const gzipped = (path, method, body, token) =>
    fetch(`${env.baseUrl}${path}`, {
      method,
      headers: { "Content-Type": "application/json", "Content-Encoding": "gzip", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: gzipSync(JSON.stringify(body)),
    });
  // A small compressed body is read, up to 1 MB inflated.
  const quoted = await gzipped("/api/quotes", "POST", { villaId, checkInDate: daysFromNow(60), checkOutDate: daysFromNow(62), guests: 2 });
  assert.equal(quoted.status, 200, await quoted.text());
  const inflatedTooBig = await gzipped("/api/quotes", "POST", { villaId, padding: "x".repeat(1_100_000) });
  assert.equal(inflatedTooBig.status, 413);
});

test("the server's unhandled-error log line names the failure, never pg's detail or an address (#173)", () => {
  // Every route catches its own errors, so this calls the app's error handler
  // (the last four-argument layer) as Express would.
  const handler = server.app._router.stack.findLast((layer) => layer.handle.length === 4).handle;
  const error = Object.assign(new Error('invalid input syntax for type bigint: "guest@example.test"'), {
    code: "22P02",
    detail: "Key (lower(email))=(guest@example.test) already exists.",
    where: "unnamed portal parameter $1 = 'guest@example.test'",
  });
  const logged = [];
  const answer = {};
  const res = {
    locals: { requestId: "r-173" },
    status: (status) => Object.assign(answer, { status }) && res,
    json: (body) => Object.assign(answer, { body }),
  };
  const errors = console.error;
  console.error = (line) => logged.push(line);
  try {
    handler(error, {}, res, () => {});
  } finally {
    console.error = errors;
  }
  assert.deepEqual(answer, { status: 500, body: { error: "Internal server error" } });
  assert.equal(logged.length, 1);
  const line = JSON.parse(logged[0]);
  assert.deepEqual([line.event, line.requestId, line.code], ["unhandled-error", "r-173", "22P02"]);
  assert.match(line.error, /^Error: invalid input syntax for type bigint: "\[address\]"\n {4}at /);
  assert.doesNotMatch(logged[0], /guest@example\.test|Key \(|portal/);
});

test("a server error says nothing of its cause, nor PayPal's answer", async () => {
  assert.deepEqual(unhandledErrorAnswer(new Error("relation \"users\" does not exist")), { status: 500, body: { error: "Internal server error" } });
  assert.deepEqual(unhandledErrorAnswer(Object.assign(new Error("Please try again."), { status: 503 })), {
    status: 503,
    body: { error: "Please try again." },
  });
  assert.deepEqual(unhandledErrorAnswer(Object.assign(new Error("Hold ended"), { status: 409, code: "HOLD_ENDED" })), {
    status: 409,
    body: { error: "Hold ended", code: "HOLD_ENDED" },
  });
  assert.deepEqual(unhandledErrorAnswer(Object.assign(new Error("db said 23505"), { status: 400, code: "23505" })).body, { error: "db said 23505" }, "only our codes");
  assert.deepEqual(unhandledErrorAnswer(Object.assign(new Error("secret"), { status: 500, expose: false })).body, { error: "Internal server error" });
  // Express's error for a badly encoded path repeats the path: not answered.
  assert.deepEqual(unhandledErrorAnswer(Object.assign(new URIError("Failed to decode param '%E0%A4%A'"), { status: 400 })), {
    status: 400,
    body: { error: "Invalid request" },
  });
  const undecodable = await env.api("/api/properties/%E0%A4%A/photos");
  assert.equal(undecodable.status, 400);
  assert.deepEqual(undecodable.json, { error: "Invalid request" });
  const paypalError = new PaymentProviderError("PayPal POST /v2/checkout/orders: 500 INTERNAL", { status: 500 });
  assert.equal(isAnswerError(paypalError), false);
  assert.equal(isAnswerError(new PriceAdvisorError("Claude 529", { kind: "unavailable", status: 529 })), false);
  assert.deepEqual(unhandledErrorAnswer(paypalError).body, { error: "Internal server error" });

  // PayPal answers 500 or 422 to "create an order": the guest never hears
  // PayPal's status or words. Only a definite no says nothing was charged.
  // (The fake calls any status "rejected"; the real adapter calls 5xx
  // "unknown", so the 5xx cases say so.)
  const paypal = createFakePayPal();
  server.setPaymentAdapter(paypal);
  const guest = await env.createUser();
  const held = await env.api("/api/bookings", {
    token: guest.token,
    body: { villaId, checkInDate: daysFromNow(40), checkOutDate: daysFromNow(42), guests: 2 },
  });
  assert.equal(held.status, 201, held.text);
  const bookingId = held.json.booking.id;
  const createAnswers = [
    [{ status: 500, issue: "INTERNAL_SERVICE_ERROR", kind: "unknown" }, 502, "PAYMENT_PROVIDER_ERROR"],
    [{ status: 422, issue: "UNPROCESSABLE_ENTITY", kind: "rejected" }, 422, "PAYMENT_NOT_STARTED"],
  ];
  for (const [error, status, code] of createAnswers) {
    paypal.nextCreateOrder({ error });
    const res = await env.api(`/api/bookings/${bookingId}/paypal-order`, { token: guest.token, body: {} });
    assert.equal(res.status, status, `${error.status}: ${res.text}`);
    assert.equal(res.json.code, code);
    assert.doesNotMatch(res.text, /fake PayPal|INTERNAL_SERVICE_ERROR|UNPROCESSABLE/);
  }

  // Capture (P5-2 review): no answer, or a 409 that may mean "still working",
  // is a 502 (the page tells the guest to check before paying again). A
  // definite no is a 4xx that says nothing was taken. The payment is recorded
  // failed, and asking again with the same order sends PayPal a new request id
  // (#100), which PayPal here refuses again.
  const capture = (orderId) => env.api(`/api/bookings/${bookingId}/paypal-capture`, { token: guest.token, body: { orderId } });
  const captureAnswers = [
    [{ status: 500, issue: "INTERNAL_SERVICE_ERROR", kind: "unknown" }, 502, "PAYMENT_PROVIDER_ERROR"],
    [{ status: 409, issue: "UNPROCESSABLE_ENTITY", kind: "rejected" }, 502, "PAYMENT_PROVIDER_ERROR"],
    [{ status: 422, issue: "MAX_NUMBER_OF_PAYMENT_ATTEMPTS_EXCEEDED", kind: "rejected" }, 422, "PAYMENT_NOT_COMPLETED"],
  ];
  for (const [error, status, code] of captureAnswers) {
    const order = await env.api(`/api/bookings/${bookingId}/paypal-order`, { token: guest.token, body: {} });
    assert.equal(order.status, 201, order.text);
    paypal.nextCapture({ error });
    const res = await capture(order.json.orderId);
    assert.equal(res.status, status, `${error.status}: ${res.text}`);
    assert.equal(res.json.code, code);
    assert.doesNotMatch(res.text, /fake PayPal|INTERNAL_SERVICE_ERROR|UNPROCESSABLE|MAX_NUMBER/);
    if (status === 502) {
      // PayPal has had its time to answer the call: the next order may start (#162).
      await env.pool.query(
        `UPDATE payments
            SET metadata = metadata || jsonb_build_object('capture_unanswered_at', NOW() - make_interval(mins => $2 + 1))
          WHERE provider_reference = $1`,
        [order.json.orderId, CAPTURE_ANSWER_WAIT_MINUTES],
      );
    }
    if (status === 422) {
      const { rows: payments } = await env.pool.query("SELECT status, metadata FROM payments WHERE provider_reference = $1", [order.json.orderId]);
      assert.equal(payments[0].status, "failed");
      assert.equal(payments[0].metadata.failure, error.issue);
      paypal.nextCapture({ error });
      const again = await capture(order.json.orderId);
      assert.equal(again.status, 422, again.text);
      assert.equal(again.json.code, "PAYMENT_NOT_COMPLETED");
      const ids = paypal.calls.filter((call) => call.method === "captureOrder" && call.orderId === order.json.orderId).map((call) => call.requestId);
      assert.equal(ids.length, 2);
      assert.notEqual(ids[0], ids[1], "a new request id after a definite no");
    }
  }
  const { rows } = await env.pool.query("SELECT booking_status, payment_status FROM bookings WHERE id = $1", [bookingId]);
  assert.deepEqual(rows[0], { booking_status: "pending", payment_status: "pending" }, "nothing was captured");

  // A refusal is recorded only once PayPal says the order has no capture
  // (P6-1 review): PayPal cannot be asked, so it is a 502 and nothing is
  // recorded...
  const unsure = await env.api(`/api/bookings/${bookingId}/paypal-order`, { token: guest.token, body: {} });
  paypal.nextCapture({ error: { status: 422, issue: "UNPROCESSABLE_ENTITY", kind: "rejected" } });
  paypal.nextGetOrderCapture({ error: { status: 401, issue: "AUTHENTICATION_FAILURE", kind: "rejected" } });
  const unknown = await capture(unsure.json.orderId);
  assert.equal(unknown.status, 502, unknown.text);
  assert.equal(unknown.json.code, "PAYMENT_PROVIDER_ERROR");
  const paymentOf = async (orderId) =>
    (await env.pool.query("SELECT status, metadata FROM payments WHERE provider_reference = $1", [orderId])).rows[0];
  assert.equal((await paymentOf(unsure.json.orderId)).status, "pending");
  assert.equal((await paymentOf(unsure.json.orderId)).metadata.capture_attempt, undefined);
  // ...and a refusal sent after PayPal did capture confirms the booking.
  const taken = await env.api(`/api/bookings/${bookingId}/paypal-order`, { token: guest.token, body: {} });
  paypal.nextCapture({ error: { status: 422, issue: "UNPROCESSABLE_ENTITY", kind: "rejected" }, afterEffect: true });
  const confirmed = await capture(taken.json.orderId);
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.json.outcome, "confirmed");
  assert.equal((await paymentOf(taken.json.orderId)).status, "succeeded");
  server.setPaymentAdapter(null);
});

// `rule.limit` requests from one new address, then one more: allowed, then
// refused (a 429 unless `isRefused` says otherwise) with Retry-After. Another
// address is not affected.
const limitedAfter = async (rule, send, isRefused = (res) => res.status === 429) => {
  const address = env.newClientAddress();
  for (let i = 0; i < rule.limit; i += 1) {
    const res = await send(address);
    assert.ok(!isRefused(res), `request ${i + 1} of ${rule.limit}: ${res.status}`);
  }
  const refused = await send(address);
  assert.ok(isRefused(refused), `${refused.status} ${refused.text}`);
  assert.ok(Number(refused.headers.get("retry-after")) > 0, "Retry-After");
  assert.ok(!isRefused(await send(env.newClientAddress())), "another address");
  const counted = await env.pool.query("SELECT COUNT(*)::int AS n FROM rate_limit_events WHERE bucket = $1 AND subject = $2", [rule.bucket, address]);
  assert.equal(counted.rows[0].n, rule.limit, "counted in the database");
  // The server remembers the refusal (#98): the next request from the address
  // is refused without asking the database, which here no longer has its count.
  await env.pool.query("DELETE FROM rate_limit_events WHERE bucket = $1 AND subject = $2", [rule.bucket, address]);
  const again = await send(address);
  assert.ok(isRefused(again), `refused from memory: ${again.status}`);
  // Retry-After is still the wait the database named, not the memory's minute.
  const retryAfter = Number(again.headers.get("retry-after"));
  assert.ok(retryAfter > 0 && retryAfter <= rule.windowMinutes * 60, `Retry-After ${retryAfter}`);
  assert.ok(Math.abs(retryAfter - Number(refused.headers.get("retry-after"))) <= 2, `Retry-After ${retryAfter}`);
  return refused;
};
const from = (address, options = {}) => ({ ...options, headers: { ...(options.headers ?? {}), "X-Forwarded-For": address } });

test("password sign-in is limited per network address", async () => {
  const user = await env.createUser();
  const refused = await limitedAfter(LIMITS.login, (address) =>
    env.api("/api/auth/login", from(address, { body: { email: user.email, password: "wrong-password" } })),
  );
  assert.equal(refused.json.code, "TOO_MANY_REQUESTS");
  assert.match(refused.json.error, /Too many requests/);
  // The right password from a fresh address still works: the account is not locked.
  const login = await env.api("/api/auth/login", from(env.newClientAddress(), { body: { email: user.email, password: user.password } }));
  assert.equal(login.status, 200);
});

test("emailed links and the Google code trade are limited per network address", async () => {
  const token = randomBytes(32).toString("base64url");
  const verify = await limitedAfter(LIMITS.verifyLink, (address) => env.api("/api/auth/verify-email", from(address, { body: { token } })));
  assert.equal(verify.json.code, "TOO_MANY_REQUESTS");
  const access = await limitedAfter(LIMITS.bookingLink, (address) => env.api("/api/booking-access", from(address, { body: { token } })));
  assert.equal(access.json.code, "TOO_MANY_REQUESTS");
  const secret = randomBytes(32).toString("base64url");
  const exchange = await limitedAfter(LIMITS.googleExchange, (address) =>
    env.api("/api/auth/google/exchange", from(address, { body: { code: secret, verifier: secret } })),
  );
  assert.equal(exchange.json.code, "TOO_MANY_REQUESTS");
});

test("starting Google sign-in is limited per address; the refusal ends on the site's sign-in page", async () => {
  const refused = await limitedAfter(
    LIMITS.googleSignIn,
    async (address) => {
      const res = await fetch(`${env.baseUrl}/auth/google`, { redirect: "manual", headers: { "X-Forwarded-For": address } });
      return { status: res.status, headers: res.headers, text: await res.text() };
    },
    (res) => res.status === 302 && /\/signin\/google#error=TOO_MANY_REQUESTS$/.test(res.headers.get("location")),
  );
  assert.equal(refused.status, 302);
});

test("the exported calendar is limited per address (#57)", async () => {
  const exported = await asHost(`/api/properties/${villaId}/ical/export-token`, { method: "POST" });
  assert.equal(exported.status, 200, exported.text);
  const path = exported.json.exportPath;
  assert.match(path, /^\/ical\//);
  const refused = await limitedAfter(LIMITS.calendarExport, async (address) => {
    const res = await fetch(`${env.baseUrl}${path}`, { headers: { "X-Forwarded-For": address } });
    return { status: res.status, headers: res.headers, text: await res.text() };
  });
  assert.match(refused.headers.get("content-type"), /text\/plain/);
});

test("sign-up attempts are limited per address, so asking whether an address has an account is not free", async () => {
  const user = await env.createUser();
  const refused = await limitedAfter(LIMITS.register, (address) =>
    env.api("/api/auth/register", from(address, { body: { name: "N", email: user.email, password: "correct-horse" } })),
  );
  assert.equal(refused.json.code, "TOO_MANY_REQUESTS");
});

test("a deployed site must say whether a proxy is in front of it (TRUST_PROXY)", () => {
  assert.throws(() => trustProxyFromEnv({ FRONTEND_ORIGIN: "https://sentilow.test" }), /TRUST_PROXY must be set/);
  assert.throws(() => trustProxyFromEnv({ FRONTEND_ORIGIN: " HTTPS://sentilow.test", TRUST_PROXY: " " }), /TRUST_PROXY must be set/);
  assert.equal(trustProxyFromEnv({ FRONTEND_ORIGIN: "https://sentilow.test", TRUST_PROXY: "0" }), 0);
  assert.equal(trustProxyFromEnv({ FRONTEND_ORIGIN: "https://sentilow.test", TRUST_PROXY: "1" }), 1);
  assert.deepEqual(trustProxyFromEnv({ FRONTEND_ORIGIN: "https://sentilow.test", TRUST_PROXY: "loopback" }), ["loopback"]);
  assert.equal(trustProxyFromEnv({ FRONTEND_ORIGIN: "http://localhost:5173" }), false);
  assert.equal(trustProxyFromEnv({}), false);
  assert.throws(() => trustProxyFromEnv({ TRUST_PROXY: "true" }), /not true\/false/);
});

test("sign-up and sign-in check their input", async () => {
  for (const body of [{}, { email: 5, password: "x" }, { email: "a@b.test", password: "" }, { email: "a@b.test", password: "x".repeat(201) }]) {
    const res = await env.api("/api/auth/login", from(env.newClientAddress(), { body }));
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
  }
  for (const body of [
    { name: " ", email: "n@b.test", password: "correct-horse" },
    { name: "x".repeat(256), email: "n@b.test", password: "correct-horse" },
    { name: "N", email: "n@b.test", password: ["x"] },
  ]) {
    const res = await env.api("/api/auth/register", from(env.newClientAddress(), { body }));
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
  }
  const named = await env.api("/api/auth/register", from(env.newClientAddress(), { body: { name: "  Ana  ", email: `ana-${Date.now()}@b.test`, password: "correct-horse" } }));
  assert.equal(named.status, 200, named.text);
  assert.equal(named.json.user.name, "Ana");
});

test("photo uploads check the upload and the section; only the villa's own section", async () => {
  const upload = await uploaded();
  for (const [what, body] of [
    ["no upload", {}],
    ["a photo itself (P5-4: never in a body)", { image_url: jpeg() }],
    ["an address", { image_url: "https://photos.example.test/a.jpg" }],
    ["svg", { upload: { ...upload, format: "svg" } }],
    ["not a signature", { upload: { ...upload, signature: "nope" } }],
    ["an id with a path in it", { upload: { ...upload, public_id: "../a" } }],
    ["cover not a boolean", { upload, is_cover: "yes" }],
    ["section not an id", { upload, section_id: "pool" }],
  ]) {
    const res = await addPhoto(villaId, body);
    assert.equal(res.status, 400, `${what}: ${res.text.slice(0, 120)}`);
  }
  const otherSection = await addSection(otherVillaId, { section_key: "pool", section_name: "Pool" });
  assert.equal(otherSection.status, 201, otherSection.text);
  const intoOther = await addPhoto(villaId, { upload, section_id: otherSection.json.id });
  assert.equal(intoOther.status, 400, "another villa's section");
  assert.equal((await addPhoto(villaId, { upload, is_cover: true })).status, 201);

  // A section photo goes only into this villa's section.
  const sectionPhoto = (villa, sectionId, body) => asHost(`/api/properties/${villa}/sections/${sectionId}/photos`, { body });
  assert.equal((await sectionPhoto(villaId, otherSection.json.id, { upload: await uploaded() })).status, 404);
  assert.equal((await sectionPhoto(otherVillaId, otherSection.json.id, { image_url: "nope" })).status, 400);
  assert.equal((await sectionPhoto(otherVillaId, "pool", { upload: await uploaded() })).status, 400);
  assert.equal((await sectionPhoto(otherVillaId, otherSection.json.id, { upload: await uploaded() })).status, 201);
});

test("photo and section changes act only on the villa in the path (#69)", async () => {
  const mine = (await addPhoto(villaId, { upload: await uploaded() })).json;
  const theirs = (await addPhoto(otherVillaId, { upload: await uploaded() })).json;
  const base = `/api/properties/${villaId}/photos`;

  assert.equal((await asHost(`${base}/${theirs.id}`, { method: "DELETE" })).status, 404, "another villa's photo");
  assert.ok((await photosOf(otherVillaId)).some((p) => p.id === theirs.id), "still there");
  assert.equal((await asHost(`${base}/${mine.id}/set-cover`, { method: "POST" })).status, 200);
  assert.equal((await asHost(`${base}/${theirs.id}/set-cover`, { method: "POST" })).status, 404);
  assert.equal((await photosOf(villaId)).filter((p) => p.is_cover).map((p) => p.id).join(), String(mine.id), "a wrong photo keeps the cover");
  assert.equal((await asHost(`${base}/abc`, { method: "DELETE" })).status, 400);
  assert.equal((await asHost(`${base}/1e3/set-cover`, { method: "POST" })).status, 400);

  const before = await photosOf(otherVillaId);
  const reorder = (villa, body) => asHost(`/api/properties/${villa}/photos/reorder`, { method: "PUT", body });
  assert.equal((await reorder(villaId, { photo_ids: [mine.id, theirs.id] })).status, 400, "another villa's photo in the order");
  assert.deepEqual(await photosOf(otherVillaId), before, "its order unchanged");
  for (const photoIds of [[String(mine.id)], [mine.id, mine.id], [0], "1,2"]) {
    assert.equal((await reorder(villaId, { photo_ids: photoIds })).status, 400, JSON.stringify(photoIds));
  }
  const ids = (await photosOf(villaId)).map((p) => p.id).reverse();
  assert.equal((await reorder(villaId, { photo_ids: ids })).status, 200);
  assert.equal((await asHost(`${base}/${mine.id}`, { method: "DELETE" })).status, 200);

  // Sections.
  const mySection = (await addSection(villaId, { section_key: "garden", section_name: "Garden" })).json;
  const theirSection = (await addSection(otherVillaId, { section_key: "garden", section_name: "Garden" })).json;
  const sections = `/api/properties/${villaId}/sections`;
  assert.equal((await asHost(`${sections}/${theirSection.id}`, { method: "DELETE" })).status, 404);
  assert.equal((await asHost(`${sections}/reorder`, { method: "PUT", body: { section_ids: [mySection.id, theirSection.id] } })).status, 400);
  assert.equal((await asHost(`${sections}/reorder`, { method: "PUT", body: { section_ids: [mySection.id] } })).status, 200);
  for (const body of [{ section_key: "../x", section_name: "X" }, { section_key: "x", section_name: " " }, { section_key: "x" }]) {
    assert.equal((await addSection(villaId, body)).status, 400, JSON.stringify(body));
  }
  const theirSectionPhoto = (await asHost(`/api/properties/${otherVillaId}/sections/${theirSection.id}/photos`, { body: { upload: await uploaded() } })).json;
  assert.equal(
    (await asHost(`/api/properties/${villaId}/sections/${theirSection.id}/photos/${theirSectionPhoto.id}`, { method: "DELETE" })).status,
    404,
  );
  assert.equal(
    (await asHost(`/api/properties/${otherVillaId}/sections/${mySection.id}/photos/${theirSectionPhoto.id}`, { method: "DELETE" })).status,
    404,
    "a photo of another section",
  );
  assert.equal(
    (await asHost(`/api/properties/${otherVillaId}/sections/${theirSection.id}/photos/${theirSectionPhoto.id}`, { method: "DELETE" })).status,
    200,
  );
  assert.equal((await asHost(`${sections}/${mySection.id}`, { method: "DELETE" })).status, 200);
});

test("reviews check the rating, the comment and the review id", async () => {
  const guest = await env.createUser();
  for (const body of [
    { rating: 6, comment: "x" },
    { rating: 4.5, comment: "x" },
    { rating: "5", comment: "x" },
    { rating: 5, comment: " " },
    { rating: 5, comment: "x".repeat(2001) },
    { rating: 5, comment: ["x"] },
  ]) {
    const res = await env.api(`/api/properties/${villaId}/reviews`, { token: guest.token, body });
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
  }
  assert.equal((await env.api("/api/reviews/abc", { method: "PUT", token: guest.token, body: { rating: 5, comment: "x" } })).status, 400);
  assert.equal((await env.api("/api/reviews/abc", { method: "DELETE", token: guest.token })).status, 400);
  assert.equal((await env.api("/api/reviews/999999", { method: "DELETE", token: guest.token })).status, 404);
});
