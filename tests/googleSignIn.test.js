// PLAN P5-1: signing in with Google.
//   - /auth/google uses GOOGLE_REDIRECT_URI and sends Google a state that is
//     also kept in an HttpOnly cookie; the callback goes on only when they
//     match (a sign-in this browser started);
//   - the callback ends on the site with a one-time code in the fragment,
//     never the sign-in token; the code is traded once, within two minutes,
//     and only with the secret of the browser that started the sign-in;
//   - Google's answer must be about this site's client (aud) and from Google
//     (iss);
//   - a Google account reaches an existing account by its address only when
//     Google verified the address, never an account with a password (confirmed
//     or not: the address's owner may have confirmed an account someone else
//     made), and never one linked to another Google account.
// Google's two endpoints are mocked (fetch); nothing here calls the network.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { startTestEnv } from "./helpers/testEnv.js";
import {
  challengeOfState,
  googleSignInDecision,
  googleStateCookieOptions,
  newGoogleState,
  readCookie,
  sameState,
} from "../lib/googleSignIn.js";

const CLIENT_ID = "test-client.apps.googleusercontent.com";
const REDIRECT_URI = "https://api.sentilow.test/auth/google/callback";
const FRONTEND = "https://sentilow.test";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const SECRET = /^[A-Za-z0-9_-]{43}$/;

let env;
let db;
const realFetch = globalThis.fetch;
// What the mocked Google answers, and what it was asked.
const google = { calls: [], claims: null, tokenStatus: 200, infoStatus: 200 };

before(async () => {
  env = await startTestEnv({
    env: {
      GOOGLE_CLIENT_ID: CLIENT_ID,
      GOOGLE_CLIENT_SECRET: "test-client-secret",
      GOOGLE_REDIRECT_URI: REDIRECT_URI,
      FRONTEND_ORIGIN: FRONTEND,
    },
  });
  db = await import("../db.js");
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://oauth2.googleapis.com/token") {
      google.calls.push({ url, body: new URLSearchParams(init.body) });
      return google.tokenStatus === 200
        ? Response.json({ id_token: "id-token-from-google", access_token: "not-for-logs" })
        : Response.json({ error: "invalid_grant" }, { status: google.tokenStatus });
    }
    if (url.startsWith("https://oauth2.googleapis.com/tokeninfo")) {
      google.calls.push({ url });
      return google.infoStatus === 200
        ? Response.json(google.claims)
        : Response.json({ error: "invalid_token" }, { status: google.infoStatus });
    }
    if (!url.startsWith(env.baseUrl)) throw new Error(`unexpected network call: ${url}`);
    return realFetch(input, init);
  };
});
after(async () => {
  globalThis.fetch = realFetch;
  await env?.stop();
});
beforeEach(() => {
  google.calls = [];
  google.claims = null;
  google.tokenStatus = 200;
  google.infoStatus = 200;
});

// True when a callback's answer cleared the state cookie.
const clearsStateCookie = (setCookie) =>
  setCookie.some((c) => c.startsWith("sentilow_google_state=;") && /Expires=Thu, 01 Jan 1970/i.test(c) && /Path=\/auth\/google/i.test(c));

// The secret a browser keeps, and its SHA-256 (the challenge it starts with).
const browserSecret = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: sha256(verifier) };
};

// GET /auth/google as the browser opens it: where it is sent, and the cookie.
const start = async (challenge) => {
  const res = await realFetch(`${env.baseUrl}/auth/google?challenge=${challenge}`, { redirect: "manual" });
  assert.equal(res.status, 302, await res.text());
  const to = new URL(res.headers.get("location"));
  const setCookie = res.headers.getSetCookie().find((c) => c.startsWith("sentilow_google_state="));
  return { to, state: to.searchParams.get("state"), setCookie, cookie: setCookie?.split(";")[0] };
};

// Google sends the browser back to the callback.
const callback = async (query, cookie) => {
  const res = await realFetch(`${env.baseUrl}/auth/google/callback?${new URLSearchParams(query)}`, {
    redirect: "manual",
    headers: { "X-Forwarded-For": env.newClientAddress(), ...(cookie ? { Cookie: cookie } : {}) },
  });
  assert.equal(res.status, 302, await res.text());
  const location = new URL(res.headers.get("location"));
  return {
    res,
    location,
    outcome: Object.fromEntries(new URLSearchParams(location.hash.slice(1))),
    setCookie: res.headers.getSetCookie(),
  };
};

// A whole sign-in in one browser, Google saying `claims` of the id token.
const signInWithGoogle = async (claims) => {
  const { verifier, challenge } = browserSecret();
  const { state, cookie } = await start(challenge);
  google.claims = { aud: CLIENT_ID, iss: "https://accounts.google.com", email_verified: "true", ...claims };
  return { ...(await callback({ code: "code-from-google", state }, cookie)), verifier };
};

const exchange = (code, verifier) => env.api("/api/auth/google/exchange", { body: { code, verifier } });
const userRow = async (id) => (await env.pool.query("SELECT google_id, email_verified_at FROM users WHERE id = $1", [id])).rows[0];
const usersWithEmail = async (email) => Number((await env.pool.query("SELECT count(*) FROM users WHERE email = $1", [email])).rows[0].count);

test("/auth/google sends the guest to Google with the configured redirect address and a state kept in an HttpOnly cookie", async () => {
  const { challenge } = browserSecret();
  const { to, state, setCookie } = await start(challenge);
  assert.equal(`${to.origin}${to.pathname}`, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(to.searchParams.get("redirect_uri"), REDIRECT_URI);
  assert.equal(to.searchParams.get("client_id"), CLIENT_ID);
  assert.equal(to.searchParams.get("prompt"), "select_account");
  assert.equal(to.searchParams.get("access_type"), null, "no refresh token asked for");
  assert.match(state, new RegExp(`^[A-Za-z0-9_-]{43}\\.${challenge}$`), "a random value and the browser's challenge");
  assert.ok(setCookie, "the state cookie is set");
  assert.equal(readCookie(setCookie.split(";")[0], "sentilow_google_state"), state);
  for (const part of ["HttpOnly", "SameSite=Lax", "Path=/auth/google", "Secure", "Max-Age=600"]) {
    assert.match(setCookie, new RegExp(`(^|; )${part}(;|$)`, "i"), part);
  }
  assert.notEqual((await start(challenge)).state, state, "a new random value each time");

  for (const bad of ["", "abc", "A".repeat(64), `${challenge}x`]) {
    const res = await realFetch(`${env.baseUrl}/auth/google?challenge=${bad}`, { redirect: "manual" });
    assert.equal(res.status, 400, `challenge ${JSON.stringify(bad)}`);
    assert.equal(res.headers.getSetCookie().length, 0);
  }
});

test("the callback refuses a state that is not this browser's, before asking Google anything", async () => {
  const { state, cookie } = await start(browserSecret().challenge);
  const other = await start(browserSecret().challenge);

  for (const [what, query, sentCookie] of [
    ["no cookie (a link someone else made)", { code: "c", state }, undefined],
    ["another sign-in's cookie", { code: "c", state }, other.cookie],
    ["no state", { code: "c" }, cookie],
    ["a state that is not one", { code: "c", state: "x" }, "sentilow_google_state=x"],
  ]) {
    const back = await callback(query, sentCookie);
    assert.equal(`${back.location.origin}${back.location.pathname}`, `${FRONTEND}/signin/google`, what);
    assert.deepEqual(back.outcome, { error: "GOOGLE_STATE" }, what);
    assert.equal(back.location.search, "", what);
    assert.ok(!clearsStateCookie(back.setCookie), `${what}: a sign-in under way is not ended`);
  }
  assert.equal(google.calls.length, 0, "Google was not asked");

  // The cookie is used once: the callback clears it.
  const back = await callback({ error: "access_denied", state }, cookie);
  assert.deepEqual(back.outcome, { error: "GOOGLE_CANCELLED" }, "the guest said no at Google");
  assert.ok(clearsStateCookie(back.setCookie), "the state cookie is cleared");
  assert.equal(google.calls.length, 0);
});

test("a new Google guest gets a one-time code, not a token, in the address; it signs in once, and only with the browser's secret", async () => {
  const email = `new-${randomUUID()}@gmail.test`;
  const { location, outcome, verifier, setCookie } = await signInWithGoogle({ sub: "g-new-1", email, name: "New Google Guest" });
  assert.ok(clearsStateCookie(setCookie), "the state cookie is used up");

  assert.equal(`${location.origin}${location.pathname}`, `${FRONTEND}/signin/google`);
  assert.equal(location.search, "", "nothing in the query");
  assert.deepEqual(Object.keys(outcome), ["code"]);
  assert.match(outcome.code, SECRET);
  assert.doesNotMatch(location.href, /token|eyJ/, "no sign-in token in the address");

  const tokenCall = google.calls.find((c) => c.body);
  assert.equal(tokenCall.body.get("redirect_uri"), REDIRECT_URI);
  assert.equal(tokenCall.body.get("code"), "code-from-google");
  assert.equal(tokenCall.body.get("client_id"), CLIENT_ID);
  assert.ok(google.calls.some((c) => c.url.includes("tokeninfo?id_token=id-token-from-google")));

  // Only the code's SHA-256 is kept.
  const [stored] = (await env.pool.query("SELECT * FROM google_sign_in_codes")).rows.slice(-1);
  assert.equal(stored.code_hash, sha256(outcome.code));
  assert.equal(stored.challenge, sha256(verifier));
  assert.ok(!Object.values(stored).includes(outcome.code));

  // Another browser's secret does not trade it (and does not use it up).
  const wrong = await exchange(outcome.code, browserSecret().verifier);
  assert.equal(wrong.status, 400);
  assert.equal(wrong.json.code, "GOOGLE_CODE_INVALID");

  const traded = await exchange(outcome.code, verifier);
  assert.equal(traded.status, 200, traded.text);
  assert.deepEqual(Object.keys(traded.json.user).sort(), ["email", "email_verified_at", "id", "name", "role"]);
  assert.equal(traded.json.user.email, email);
  assert.equal(traded.json.user.name, "New Google Guest");
  assert.ok(traded.json.user.email_verified_at, "Google verified the address");
  const me = await env.api("/api/auth/me", { token: traded.json.token });
  assert.equal(me.status, 200);
  assert.equal(me.json.user.email, email);
  assert.equal((await userRow(traded.json.user.id)).google_id, "g-new-1");

  const again = await exchange(outcome.code, verifier);
  assert.equal(again.status, 400, "a code works once");
  assert.equal(again.json.code, "GOOGLE_CODE_INVALID");

  // The next sign-in finds the account by its Google id.
  const next = await signInWithGoogle({ sub: "g-new-1", email });
  const second = await exchange(next.outcome.code, next.verifier);
  assert.equal(second.status, 200);
  assert.equal(second.json.user.id, traded.json.user.id);
  assert.equal(await usersWithEmail(email), 1);
});

test("a one-time code stops working after its two minutes", async () => {
  const { outcome, verifier } = await signInWithGoogle({ sub: "g-late", email: `late-${randomUUID()}@gmail.test` });
  const row = (
    await env.pool.query("SELECT EXTRACT(EPOCH FROM expires_at - created_at)::int AS seconds FROM google_sign_in_codes WHERE code_hash = $1", [
      sha256(outcome.code),
    ])
  ).rows[0];
  assert.equal(row.seconds, 120);
  await env.pool.query(
    "UPDATE google_sign_in_codes SET created_at = NOW() - interval '3 minutes', expires_at = NOW() - interval '1 minute' WHERE code_hash = $1",
    [sha256(outcome.code)],
  );
  const late = await exchange(outcome.code, verifier);
  assert.equal(late.status, 400);
  assert.equal(late.json.code, "GOOGLE_CODE_INVALID");
});

test("the trade refuses anything that is not a code and a secret", async () => {
  const { verifier } = browserSecret();
  for (const body of [{}, { code: "short", verifier }, { code: randomBytes(32).toString("base64url") }, { code: 5, verifier }]) {
    const res = await env.api("/api/auth/google/exchange", { body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.json.code, "GOOGLE_CODE_INVALID");
  }
  const unknown = await exchange(randomBytes(32).toString("base64url"), verifier);
  assert.equal(unknown.status, 400);
});

test("Google never links to an account with a password, confirmed or not; it links an account with neither only when it verified the address", async () => {
  // Password accounts: whoever made one may not own the address (and a
  // confirmed address does not prove it). Not linked, not signed in, unchanged.
  for (const verified of [true, false]) {
    const account = await env.createUser({ verified });
    const before = await userRow(account.id);
    const back = await signInWithGoogle({ sub: `g-pw-${verified}`, email: account.email });
    assert.deepEqual(back.outcome, { error: "GOOGLE_PASSWORD_ACCOUNT" }, `confirmed: ${verified}`);
    assert.deepEqual(await userRow(account.id), before);
    assert.equal(before.google_id, null);
  }

  // An account with neither a password nor a Google account: linked, signed
  // in, and confirmed (Google verified the address).
  const plainEmail = `plain-${randomUUID()}@gmail.test`;
  const plainId = Number((await env.pool.query("INSERT INTO users (email, name, role) VALUES ($1, 'Plain', 'guest') RETURNING id", [plainEmail])).rows[0].id);
  const linked = await signInWithGoogle({ sub: "g-link", email: plainEmail });
  const traded = await exchange(linked.outcome.code, linked.verifier);
  assert.equal(traded.status, 200, traded.text);
  assert.equal(traded.json.user.id, plainId);
  const row = await userRow(plainId);
  assert.equal(row.google_id, "g-link");
  assert.ok(row.email_verified_at);

  // Google has not verified the address: no account by that address, and none made.
  const plain2 = `plain2-${randomUUID()}@gmail.test`;
  const plain2Id = (await env.pool.query("INSERT INTO users (email, name, role) VALUES ($1, 'Plain', 'guest') RETURNING id", [plain2])).rows[0].id;
  for (const emailVerified of [false, "false", undefined]) {
    const back = await signInWithGoogle({ sub: "g-unverified", email: plain2, email_verified: emailVerified });
    assert.deepEqual(back.outcome, { error: "GOOGLE_EMAIL_UNVERIFIED" }, String(emailVerified));
  }
  assert.equal((await userRow(plain2Id)).google_id, null);
  const nobody = `nobody-${randomUUID()}@gmail.test`;
  assert.deepEqual((await signInWithGoogle({ sub: "g-unverified-new", email: nobody, email_verified: false })).outcome, {
    error: "GOOGLE_EMAIL_UNVERIFIED",
  });
  assert.equal(await usersWithEmail(nobody), 0);

  // The account is linked to another Google account already.
  const otherGoogle = await signInWithGoogle({ sub: "g-someone-else", email: plainEmail });
  assert.deepEqual(otherGoogle.outcome, { error: "GOOGLE_OTHER_ACCOUNT" });
  assert.equal((await userRow(plainId)).google_id, "g-link");
});

test("linking checks again, in the same statement, that the account still has no password or Google account and the same address", async () => {
  const email = `race-${randomUUID()}@gmail.test`;
  const id = Number((await env.pool.query("INSERT INTO users (email, name, role) VALUES ($1, 'Race', 'guest') RETURNING id", [email])).rows[0].id);
  assert.equal(await db.linkGoogleAccount(id, "g-race", "other@gmail.test"), null, "another address");
  await env.pool.query("UPDATE users SET password_hash = 'x' WHERE id = $1", [id]);
  assert.equal(await db.linkGoogleAccount(id, "g-race", email), null, "a password was set meanwhile");
  await env.pool.query("UPDATE users SET password_hash = NULL WHERE id = $1", [id]);
  const linked = await db.linkGoogleAccount(id, "g-race", email);
  assert.equal(linked.google_id, "g-race");
  assert.equal(linked.password_hash, undefined);
  assert.equal(await db.linkGoogleAccount(id, "g-race-2", email), null, "linked first by another sign-in");
  assert.equal((await userRow(id)).google_id, "g-race");
});

test("two trades of one code at once: exactly one signs in", async () => {
  const { outcome, verifier } = await signInWithGoogle({ sub: "g-twice", email: `twice-${randomUUID()}@gmail.test` });
  const answers = await Promise.all([1, 2, 3].map(() => exchange(outcome.code, verifier)));
  assert.deepEqual(answers.map((a) => a.status).sort(), [200, 400, 400]);
});

// Runs `run` while each insert into users waits `seconds` (an SQL expression
// of NEW) before it is made, so requests made together all find no account
// first: one insert then waits for the other and fails, as in a real race.
// Gives what `run` gave and how many inserts were tried (a sequence counts
// them: it is not undone with the one that failed).
const withSlowAccountInserts = async (seconds, run) => {
  try {
    await env.pool.query("CREATE SEQUENCE test_178_tries");
    await env.pool.query(`
      CREATE FUNCTION test_178_slow() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM nextval('test_178_tries');
        PERFORM pg_sleep(${seconds});
        RETURN NEW;
      END $$`);
    await env.pool.query("CREATE TRIGGER test_178_slow BEFORE INSERT ON users FOR EACH ROW EXECUTE FUNCTION test_178_slow()");
    const result = await run();
    const tries = Number((await env.pool.query("SELECT last_value FROM test_178_tries")).rows[0].last_value);
    return { result, tries };
  } finally {
    await env.pool.query("DROP TRIGGER IF EXISTS test_178_slow ON users; DROP FUNCTION IF EXISTS test_178_slow(); DROP SEQUENCE IF EXISTS test_178_tries");
  }
};
const signupSlots = async () => Number((await env.pool.query("SELECT count(*) FROM rate_limit_events WHERE bucket = 'signup-ip'")).rows[0].count);

test("two sign-ins of one new Google account at the same moment make one account and both sign in to it; the one that lost gives its sign-up slot back (#178)", async () => {
  const sub = `google-${randomUUID()}`;
  const email = `together-${randomUUID()}@gmail.test`;
  const before = await signupSlots();
  const { result: signIns, tries } = await withSlowAccountInserts("1", () => Promise.all([signInWithGoogle({ sub, email }), signInWithGoogle({ sub, email })]));
  assert.equal(tries, 2, "both tried to make the account");
  const ids = [];
  for (const { outcome, verifier } of signIns) {
    assert.ok(outcome.code, JSON.stringify(outcome));
    const traded = await exchange(outcome.code, verifier);
    assert.equal(traded.status, 200, traded.text);
    ids.push(traded.json.user.id);
  }
  assert.equal(ids[0], ids[1], "the same account");
  assert.equal(await usersWithEmail(email), 1);
  assert.equal((await userRow(ids[0])).google_id, sub);
  assert.equal(await signupSlots(), before + 1, "one account, one slot");
});

test("a Google sign-in that loses to a password sign-up with its address at the same moment is refused, as if the account had been there first (#178)", async () => {
  const email = `together-${randomUUID()}@gmail.test`;
  const before = await signupSlots();
  // Both find no account; the sign-up's insert is made first.
  const { result, tries } = await withSlowAccountInserts("CASE WHEN NEW.google_id IS NULL THEN 0.5 ELSE 1.5 END", () =>
    Promise.all([
      env.api("/api/auth/register", {
        body: { name: "Ana", email, password: "plumeria-sunset-42" },
        headers: { "X-Forwarded-For": env.newClientAddress() },
      }),
      signInWithGoogle({ sub: `google-${randomUUID()}`, email }),
    ]),
  );
  const [signUp, signIn] = result;
  assert.equal(tries, 2, "both tried to make the account");
  assert.equal(signUp.status, 200, signUp.text);
  assert.deepEqual(signIn.outcome, { error: "GOOGLE_PASSWORD_ACCOUNT" });
  assert.equal(await usersWithEmail(email), 1);
  assert.equal((await userRow(signUp.json.user.id)).google_id, null, "never linked to an account with a password");
  assert.equal(await signupSlots(), before + 1, "one account, one slot");
});

test("Google's answer must be about this site's client and come from Google", async () => {
  const email = `aud-${randomUUID()}@gmail.test`;
  for (const [what, claims] of [
    ["another site's client", { aud: "someone-else.apps.googleusercontent.com" }],
    ["not Google's issuer", { iss: "https://evil.test" }],
    ["no subject", { sub: "" }],
  ]) {
    const back = await signInWithGoogle({ sub: "g-aud", email, ...claims });
    assert.deepEqual(back.outcome, { error: "GOOGLE_FAILED" }, what);
  }
  google.infoStatus = 400;
  assert.deepEqual((await signInWithGoogle({ sub: "g-aud", email })).outcome, { error: "GOOGLE_FAILED" }, "Google refused the id token");
  google.infoStatus = 200;
  google.tokenStatus = 400;
  assert.deepEqual((await signInWithGoogle({ sub: "g-aud", email })).outcome, { error: "GOOGLE_FAILED" }, "Google refused the code");
  assert.equal(await usersWithEmail(email), 0, "no account made");
});

test("googleSignInDecision, readCookie and the state (unit)", () => {
  const claims = { sub: "s", aud: "c", iss: "accounts.google.com", email: "a@b.test", email_verified: true };
  const decide = (change = {}, accounts = {}) =>
    googleSignInDecision({ claims: { ...claims, ...change }, clientId: "c", byGoogleId: null, byEmail: null, ...accounts });
  const passwordAccount = { id: 1, google_id: null, password_hash: "$2b$10$x", email_verified_at: new Date() };
  const plainAccount = { id: 2, google_id: null, password_hash: null, email_verified_at: null };

  assert.deepEqual(decide(), { create: true });
  assert.deepEqual(decide({}, { byGoogleId: { id: 9 } }), { user: { id: 9 } });
  assert.deepEqual(decide({ email_verified: false }, { byGoogleId: { id: 9 } }), { user: { id: 9 } }, "linked already: Google id suffices");
  assert.deepEqual(decide({}, { byEmail: plainAccount }), { user: plainAccount, link: true });
  assert.deepEqual(decide({}, { byEmail: passwordAccount }), { refused: "GOOGLE_PASSWORD_ACCOUNT" }, "even a confirmed one");
  assert.deepEqual(decide({}, { byEmail: { ...passwordAccount, email_verified_at: null } }), { refused: "GOOGLE_PASSWORD_ACCOUNT" });
  assert.deepEqual(decide({}, { byEmail: { ...plainAccount, google_id: "other" } }), { refused: "GOOGLE_OTHER_ACCOUNT" });
  assert.deepEqual(decide({ email_verified: "false" }, { byEmail: plainAccount }), { refused: "GOOGLE_EMAIL_UNVERIFIED" });
  assert.deepEqual(decide({ email: undefined }), { refused: "GOOGLE_EMAIL_UNVERIFIED" });
  assert.deepEqual(decide({ aud: "x" }, { byGoogleId: { id: 9 } }), { refused: "GOOGLE_FAILED" });
  assert.deepEqual(decide({ iss: "x" }), { refused: "GOOGLE_FAILED" });
  assert.deepEqual(googleSignInDecision({ claims: null, clientId: "c" }), { refused: "GOOGLE_FAILED" });
  assert.deepEqual(googleSignInDecision({ claims, clientId: "" }), { refused: "GOOGLE_FAILED" });

  assert.equal(readCookie("a=1; sentilow_google_state=xyz; b=2", "sentilow_google_state"), "xyz");
  assert.equal(readCookie("xsentilow_google_state=1", "sentilow_google_state"), null);
  assert.equal(readCookie(undefined, "a"), null);

  const challenge = sha256("secret");
  const state = newGoogleState(challenge);
  assert.equal(challengeOfState(state), challenge);
  assert.equal(newGoogleState("nope"), null);
  assert.equal(newGoogleState([challenge]), null);
  assert.equal(sameState(state, state), true);
  assert.equal(sameState(state, newGoogleState(challenge)), false);
  assert.equal(sameState(state, null), false);
  assert.equal(sameState([state], state), false);
  assert.equal(sameState("x", "x"), false, "the cookie must hold a state");

  assert.deepEqual(googleStateCookieOptions("http://localhost:4000/auth/google/callback"), {
    httpOnly: true,
    sameSite: "lax",
    secure: false,
    path: "/auth/google",
  });
  assert.equal(googleStateCookieOptions(REDIRECT_URI).secure, true);
});
