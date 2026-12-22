import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv } from "./helpers/testEnv.js";

let env;
before(async () => {
  env = await startTestEnv();
});
after(() => env?.stop());

test("health endpoints: the process (Render's check) and the database, never from a cache, with a request id (PLAN P6-3)", async () => {
  for (const path of ["/api/health", "/api/health/db"]) {
    const res = await env.api(path);
    assert.equal(res.status, 200, path);
    assert.equal(res.json.status, "ok", path);
    assert.equal(res.headers.get("cache-control"), "no-store", path);
    assert.match(res.headers.get("x-request-id"), /^[0-9a-f-]{36}$/, path);
  }
});

test("register → login → me round trip", async () => {
  const user = await env.createUser();
  const login = await env.api("/api/auth/login", {
    body: { email: user.email, password: user.password },
  });
  assert.equal(login.status, 200);
  const me = await env.api("/api/auth/me", { token: login.json.token });
  assert.equal(me.status, 200);
  assert.equal(me.json.user.email, user.email);
  assert.equal(me.json.user.role, "guest");
});

test("wrong password is rejected", async () => {
  const user = await env.createUser();
  const login = await env.api("/api/auth/login", {
    body: { email: user.email, password: "nope" },
  });
  assert.equal(login.status, 401);
});

test("host-only endpoints reject anonymous and guest callers", async () => {
  const guest = await env.createUser();
  const villaId = await env.seedVilla();
  const cases = [
    ["/api/bookings", "GET", undefined],
    ["/api/blocked-dates", "GET", undefined],
    [`/api/properties/${villaId}/blocks`, "POST", { startDate: "2031-01-01", endDate: "2031-01-02" }],
    [`/api/properties/${villaId}/blocks?startDate=2031-01-01&endDate=2031-01-02`, "DELETE", undefined],
    [`/api/properties/${villaId}/pricing`, "POST", { startDate: "2031-01-01", endDate: "2031-01-05", pricePerNight: 200 }],
    ["/api/villa-configs", "PUT", { configs: {} }],
  ];
  for (const [path, method, body] of cases) {
    const anon = await env.api(path, { method, body });
    assert.equal(anon.status, 401, `${method} ${path} anonymous`);
    const asGuest = await env.api(path, { method, body, token: guest.token });
    assert.equal(asGuest.status, 403, `${method} ${path} guest`);
  }
});

// PLAN P5-1: sign-up, login and "me" answer the account, never its password
// hash (nor its Google id).
test("login response must not leak password_hash", async () => {
  const email = `leak-${Date.now()}@example.test`;
  const password = "correct-horse-battery";
  const register = await env.api("/api/auth/register", {
    body: { name: "Leak Check", email, password },
    headers: { "X-Forwarded-For": env.newClientAddress() },
  });
  assert.equal(register.status, 200, register.text);
  const login = await env.api("/api/auth/login", { body: { email, password } });
  assert.equal(login.status, 200, login.text);
  const me = await env.api("/api/auth/me", { token: login.json.token });
  for (const [what, user] of [["sign-up", register.json.user], ["login", login.json.user], ["me", me.json.user]]) {
    assert.equal(user.password_hash, undefined, what);
    assert.deepEqual(Object.keys(user).sort(), ["email", "email_verified_at", "id", "name", "role"], what);
    assert.equal(user.email, email, what);
  }
  assert.doesNotMatch(login.text, /password_hash|\$2[aby]\$/);
});
