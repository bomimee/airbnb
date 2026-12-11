import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestEnv } from "./helpers/testEnv.js";

let env;
before(async () => {
  env = await startTestEnv();
});
after(() => env?.stop());

test("health endpoint responds", async () => {
  const res = await env.api("/api/health");
  assert.equal(res.status, 200);
  assert.equal(res.json.status, "ok");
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

test("login response must not leak password_hash", { todo: "PLAN P5-1" }, async () => {
  const user = await env.createUser();
  const login = await env.api("/api/auth/login", {
    body: { email: user.email, password: user.password },
  });
  assert.equal(login.json.user.password_hash, undefined);
});
