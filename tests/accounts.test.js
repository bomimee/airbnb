// PLAN P5-3: account management.
//   - new passwords meet a minimum (8 characters, not a common one, not the
//     address itself; a host's 12);
//   - a forgotten password is reset with an emailed link: a hashed one-time
//     token for 30 minutes, sent only to the account's address, while the
//     answer never says whether there is an account;
//   - a new password ends every sign-in made before it (users.token_version);
//   - an address is one account whatever its letter case (#90);
//   - passwords hashed by bcrypt 5 still sign in after the move to bcrypt 6
//     (#64);
//   - the per-address sign-in limit counts failed sign-ins only, and many
//     failures on a host account email the host (#97);
//   - `npm run create-host` makes the host account (lib/hostAccounts.js), and
//     its password prompt shows nothing typed (lib/hiddenPrompt.js).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { format } from "node:util";
import jwt from "jsonwebtoken";
import { startTestEnv } from "./helpers/testEnv.js";
import { HOST_PASSWORD_MIN, PASSWORD_MIN, passwordProblem } from "../lib/passwords.js";
import { HOST_SIGN_IN_ALERT, LIMITS, PASSWORD_RESET_ACCOUNT, PASSWORD_RESET_ACCOUNT_ADDRESS } from "../lib/rateLimits.js";
import { parseCreateHostArgs } from "../lib/hostAccounts.js";
import { askHidden } from "../lib/hiddenPrompt.js";

let env;
let server;
let mailer;
let hostAccounts;

before(async () => {
  env = await startTestEnv();
  server = await import("../server.js");
  const { createFakeMailer } = await import("../lib/mailer/fake.js");
  mailer = createFakeMailer();
  server.setMailer(mailer);
  hostAccounts = await import("../lib/hostAccounts.js");
});
after(() => env?.stop());

const GOOD_PASSWORD = "plumeria-sunset-42";
const from = (address, options = {}) => ({ ...options, headers: { ...(options.headers ?? {}), "X-Forwarded-For": address } });
const newEmail = (prefix = "guest") => `${prefix}-${randomUUID()}@example.test`;
const signUp = async (email = newEmail(), password = GOOD_PASSWORD) => {
  const res = await env.api("/api/auth/register", from(env.newClientAddress(), { body: { name: "Ana", email, password } }));
  assert.equal(res.status, 200, res.text);
  await server.mailSettled();
  return { email: res.json.user.email, id: Number(res.json.user.id), token: res.json.token, password };
};
const login = (email, password, address = env.newClientAddress()) =>
  env.api("/api/auth/login", from(address, { body: { email, password } }));
const me = (token) => env.api("/api/auth/me", { token });
const askForReset = async (email, address = env.newClientAddress()) => {
  const res = await env.api("/api/auth/password-reset/request", from(address, { body: { email } }));
  await server.mailSettled();
  return res;
};
const resetMailsTo = (email) => mailer.sent.filter((mail) => mail.to === email && /new password/i.test(mail.subject));
const tokenOfMail = (mail) => {
  const match = /\/reset-password#([A-Za-z0-9_-]{43})\b/.exec(mail.text);
  assert.ok(match, `a reset link in: ${mail.text}`);
  assert.ok(mail.html.includes(match[0]), "the same link in the HTML");
  return match[1];
};
const lastResetToken = async (email) => tokenOfMail(resetMailsTo(email).at(-1));
const reset = (token, password, address = env.newClientAddress()) =>
  env.api("/api/auth/password-reset", from(address, { body: { token, password } }));

test("password rules: at least 8 characters (a host's 12), not a common password, not the address", () => {
  assert.equal(PASSWORD_MIN, 8);
  assert.equal(HOST_PASSWORD_MIN, 12);
  assert.match(passwordProblem("short1"), /at least 8/);
  assert.match(passwordProblem("password123"), /common/);
  assert.match(passwordProblem("12345678"), /common/);
  assert.match(passwordProblem("Qwerty123"), /common/, "letter case does not make it rare");
  assert.match(passwordProblem("ana@example.test", { email: "Ana@Example.test" }), /email address/);
  assert.equal(passwordProblem("plumeria-sunset"), null);
  assert.equal(passwordProblem("x".repeat(200)), null);
  assert.match(passwordProblem("x".repeat(201)), /200/);
  assert.match(passwordProblem("plumeria-42", { minLength: HOST_PASSWORD_MIN }), /at least 12/);
  assert.equal(passwordProblem("plumeria-sunset", { minLength: HOST_PASSWORD_MIN }), null);
  for (const notText of [undefined, null, 12345678, ["plumeria-sunset"]]) assert.ok(passwordProblem(notText), String(notText));
});

test("sign-up refuses a weak password and says why", async () => {
  for (const [password, why] of [
    ["short1", /at least 8/],
    ["password123", /common/],
  ]) {
    const res = await env.api("/api/auth/register", from(env.newClientAddress(), { body: { name: "Ana", email: newEmail(), password } }));
    assert.equal(res.status, 400, password);
    assert.equal(res.json.code, "WEAK_PASSWORD");
    assert.match(res.json.error, why);
  }
  const email = newEmail();
  const same = await env.api("/api/auth/register", from(env.newClientAddress(), { body: { name: "Ana", email, password: email } }));
  assert.equal(same.status, 400);
  assert.match(same.json.error, /email address/);
  await signUp();
});

test("an address is one account whatever its letter case (#90)", async () => {
  const mixed = `Ana.${randomUUID()}@Example.TEST`;
  const account = await signUp(mixed);
  assert.equal(account.email, mixed.toLowerCase(), "kept in lower case");
  const again = await env.api("/api/auth/register", from(env.newClientAddress(), { body: { name: "Ana", email: mixed.toLowerCase(), password: GOOD_PASSWORD } }));
  assert.equal(again.status, 409);
  assert.equal((await login(mixed.toUpperCase(), GOOD_PASSWORD)).status, 200, "signs in in any letter case");

  // The database refuses a second account that differs only in case.
  await assert.rejects(
    env.pool.query("INSERT INTO users (name, email) VALUES ('Copy', $1)", [mixed.toUpperCase()]),
    (error) => error.code === "23505",
  );
  const index = await env.pool.query("SELECT indexdef FROM pg_indexes WHERE tablename = 'users' AND indexname = 'users_email_lower'");
  assert.match(index.rows[0]?.indexdef ?? "", /UNIQUE.*lower/i);
});

// Hashes made by bcrypt 5.1.1 (cost 10), the version every stored password was
// hashed with until P6-3 4/4 moved to bcrypt 6 (#64). Accounts keep these, so
// the bcrypt in use must accept them. The passwords are test values.
const BCRYPT5_HASHES = [
  ["fixture-password-123", "$2b$10$rOGxKAkoZH715KK0j0hKXuB8A4KFzhlZ95GPDT/iB8QL5rMgZl7MW"],
  ["비밀번호-ünïcode-✓", "$2b$10$iIczJDi3BsHbB9gmTojOJeyJvMVzDtpRz3.7y1fkCPYzfNIHFt4my"],
  // 80 bytes: bcrypt reads the first 72.
  ["x".repeat(80), "$2b$10$ktT7o1Oj3gOjk3uuUi3Mce.SNmzEVr4OW0IkaFjW8IUCvb4rG3Gyi"],
  // The same hash with the $2a$ prefix that other tools write.
  ["fixture-password-123", "$2a$10$rOGxKAkoZH715KK0j0hKXuB8A4KFzhlZ95GPDT/iB8QL5rMgZl7MW"],
];

test("passwords hashed by bcrypt 5 still sign in, and wrong ones do not (#64)", async () => {
  for (const [password, hash] of BCRYPT5_HASHES) {
    const account = await signUp();
    await env.pool.query("UPDATE users SET password_hash = $1 WHERE id = $2", [hash, account.id]);
    const signedIn = await login(account.email, password);
    assert.equal(signedIn.status, 200, `${hash.slice(0, 7)} ${signedIn.text}`);
    assert.equal((await me(signedIn.json.token)).status, 200);
    assert.equal((await login(account.email, `${password}!`)).status, password.length > 72 ? 200 : 401);
    assert.equal((await login(account.email, GOOD_PASSWORD)).status, 401);
  }
  // The 72-byte limit is the same as before: the first 72 bytes are the password.
  const long = await signUp();
  await env.pool.query("UPDATE users SET password_hash = $1 WHERE id = $2", [BCRYPT5_HASHES[2][1], long.id]);
  assert.equal((await login(long.email, "x".repeat(72))).status, 200);
  assert.equal((await login(long.email, "x".repeat(71))).status, 401);

  // New hashes are bcrypt's own format at the configured cost.
  const fresh = await signUp();
  const { rows } = await env.pool.query("SELECT password_hash FROM users WHERE id = $1", [fresh.id]);
  assert.match(rows[0].password_hash, /^\$2b\$10\$[./A-Za-z0-9]{53}$/);
});

test("a reset link goes only to an account's address, and the answer never says whether there is one", async () => {
  const account = await signUp();
  const sentBefore = mailer.sent.length;
  const unknown = await askForReset(newEmail("nobody"));
  assert.equal(unknown.status, 202, unknown.text);
  assert.equal(mailer.sent.length, sentBefore, "no email for an address without an account");

  const known = await askForReset(account.email.toUpperCase());
  assert.equal(known.status, 202, known.text);
  assert.deepEqual(known.json, unknown.json, "the same answer");
  assert.match(known.json.message, /30 minutes/);
  const mails = resetMailsTo(account.email);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, account.email, "to the account's own address");
  tokenOfMail(mails[0]);

  // Only the SHA-256 of the link's token is kept, for 30 minutes.
  const rows = await env.pool.query(
    "SELECT token_hash, email, EXTRACT(EPOCH FROM expires_at - created_at)::int AS seconds FROM password_resets WHERE user_id = $1",
    [account.id],
  );
  assert.equal(rows.rows.length, 1);
  assert.match(rows.rows[0].token_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(rows.rows[0].token_hash, await lastResetToken(account.email));
  assert.equal(rows.rows[0].seconds, 30 * 60);

  // A few links an hour to one account asked from one network address;
  // asking more still answers the same.
  const address = env.newClientAddress();
  for (let i = 0; i < PASSWORD_RESET_ACCOUNT_ADDRESS.limit + 2; i += 1) {
    const res = await askForReset(account.email, address);
    assert.equal(res.status, 202);
    assert.deepEqual(res.json, unknown.json);
  }
  assert.equal(resetMailsTo(account.email).length, 1 + PASSWORD_RESET_ACCOUNT_ADDRESS.limit, "three from that address");
  // Someone asking over and over does not use up the guest's own requests
  // from another network, up to a ceiling for the account.
  for (let i = 0; i < PASSWORD_RESET_ACCOUNT.limit; i += 1) await askForReset(account.email);
  assert.equal(resetMailsTo(account.email).length, PASSWORD_RESET_ACCOUNT.limit, "ten an hour in all");
});

test("a reset link sets a new password once, ends the sign-ins made before it, and confirms the address", async () => {
  const account = await signUp();
  const { token: otherBrowser } = (await login(account.email, account.password)).json;
  await askForReset(account.email);
  const firstLink = await lastResetToken(account.email);
  await askForReset(account.email);
  const link = await lastResetToken(account.email);
  assert.notEqual(firstLink, link);
  assert.equal((await me(otherBrowser)).status, 200);

  // A weak password is refused, and the link still works.
  const weak = await reset(link, "short1");
  assert.equal(weak.status, 400);
  assert.equal(weak.json.code, "WEAK_PASSWORD");
  const sameAsAddress = await reset(link, account.email.toUpperCase());
  assert.equal(sameAsAddress.status, 400);

  const newPassword = "frangipani-morning-7";
  const done = await reset(link, newPassword);
  assert.equal(done.status, 200, done.text);
  assert.equal(done.json.user.email, account.email);
  assert.equal(done.json.user.password_hash, undefined);
  assert.ok(done.json.user.email_verified_at, "opening the link proves the address");
  assert.equal((await me(done.json.token)).status, 200, "signed in with the new password");

  for (const old of [account.token, otherBrowser]) assert.equal((await me(old)).status, 401, "signed out everywhere else");
  assert.equal((await login(account.email, account.password)).status, 401);
  assert.equal((await login(account.email, newPassword)).status, 200);

  for (const used of [link, firstLink]) {
    const again = await reset(used, "another-good-password");
    assert.equal(again.status, 410, "the link and the account's other links are spent");
    assert.equal(again.json.code, "LINK_GONE");
  }
  assert.equal((await login(account.email, newPassword)).status, 200, "unchanged");
});

test("a reset link ends after 30 minutes, and works only while the account has the address it went to", async () => {
  const account = await signUp();
  await askForReset(account.email);
  const link = await lastResetToken(account.email);
  await env.pool.query(
    "UPDATE password_resets SET created_at = NOW() - interval '31 minutes', expires_at = NOW() - interval '1 minute' WHERE user_id = $1",
    [account.id],
  );
  assert.equal((await reset(link, "another-good-password")).status, 410);

  const moved = await signUp();
  await askForReset(moved.email);
  const movedLink = await lastResetToken(moved.email);
  await env.pool.query("UPDATE users SET email = $2 WHERE id = $1", [moved.id, newEmail("moved")]);
  assert.equal((await reset(movedLink, "another-good-password")).status, 410);
});

test("two requests with one reset link: one sets the password", async () => {
  const account = await signUp();
  await askForReset(account.email);
  const link = await lastResetToken(account.email);
  const answers = await Promise.all([reset(link, "first-new-password"), reset(link, "second-new-password")]);
  assert.deepEqual(answers.map((res) => res.status).sort(), [200, 410]);
  const winner = answers.find((res) => res.status === 200) === answers[0] ? "first-new-password" : "second-new-password";
  assert.equal((await login(account.email, winner)).status, 200);

  // Two links for one account at once take turns (no deadlock, no 500).
  const other = await signUp();
  await askForReset(other.email);
  const firstLink = await lastResetToken(other.email);
  await askForReset(other.email);
  const secondLink = await lastResetToken(other.email);
  for (let round = 0; round < 3; round += 1) {
    const both = await Promise.all([reset(firstLink, `first-new-password-${round}`), reset(secondLink, `second-new-password-${round}`)]);
    const statuses = both.map((res) => res.status).sort();
    assert.ok(round === 0 ? statuses.join() === "200,410" : statuses.join() === "410,410", `round ${round}: ${statuses}`);
  }
});

test("an account made with Google gets a 401 for a password, and a reset link gives it one", async () => {
  const email = newEmail("google");
  const made = await env.pool.query("INSERT INTO users (name, email, google_id) VALUES ('G', $1, $2) RETURNING id", [email, `g-${randomUUID()}`]);
  const wrong = await login(email, "any-password-at-all");
  assert.equal(wrong.status, 401, wrong.text);
  assert.equal(wrong.json.error, "Invalid email or password");

  await askForReset(email);
  const done = await reset(await lastResetToken(email), GOOD_PASSWORD);
  assert.equal(done.status, 200, done.text);
  assert.equal((await login(email, GOOD_PASSWORD)).status, 200);
  const row = await env.pool.query("SELECT google_id FROM users WHERE id = $1", [made.rows[0].id]);
  assert.ok(row.rows[0].google_id, "still signs in with Google");
});

test("a sign-in token from before token versions works until the password changes", async () => {
  const account = await signUp();
  const old = jwt.sign({ userId: account.id, role: "guest" }, process.env.JWT_SECRET, { expiresIn: "7d" });
  assert.equal((await me(old)).status, 200);
  const later = jwt.sign({ userId: account.id, role: "guest", v: 1 }, process.env.JWT_SECRET, { expiresIn: "7d" });
  assert.equal((await me(later)).status, 401, "a version the account has not reached");
});

test("reset requests check their input, and both reset routes are limited per address", async () => {
  for (const body of [{}, { email: "not an email" }, { email: "a@b.test, c@d.test" }]) {
    assert.equal((await askForReset(body.email)).status, 400, JSON.stringify(body));
  }
  for (const body of [{}, { token: "short", password: GOOD_PASSWORD }, { token: randomBytes(32).toString("base64url"), password: 5 }]) {
    const res = await env.api("/api/auth/password-reset", from(env.newClientAddress(), { body }));
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  const unknownLink = await reset(randomBytes(32).toString("base64url"), GOOD_PASSWORD);
  assert.equal(unknownLink.status, 410);

  const address = env.newClientAddress();
  for (let i = 0; i < LIMITS.passwordResetRequest.limit; i += 1) assert.equal((await askForReset(newEmail(), address)).status, 202);
  const refused = await askForReset(newEmail(), address);
  assert.equal(refused.status, 429);
  assert.ok(Number(refused.headers.get("retry-after")) > 0);

  const linkAddress = env.newClientAddress();
  for (let i = 0; i < LIMITS.resetLink.limit; i += 1) {
    assert.equal((await reset(randomBytes(32).toString("base64url"), GOOD_PASSWORD, linkAddress)).status, 410);
  }
  assert.equal((await reset(randomBytes(32).toString("base64url"), GOOD_PASSWORD, linkAddress)).status, 429);
});

test("without email a reset cannot be sent, and the answer says so", async () => {
  server.setMailer(null);
  try {
    const res = await askForReset(newEmail());
    assert.equal(res.status, 503);
    assert.equal(res.json.code, "MAIL_OFF");
  } finally {
    server.setMailer(mailer);
  }
});

// A test-only trigger on users that runs `body` before each insert (not the
// inserts it makes itself), then `run`, then drops it, whatever failed.
const withUserInsertTrigger = async (body, run) => {
  try {
    await env.pool.query(`
      CREATE FUNCTION test_user_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF pg_trigger_depth() = 1 THEN
          ${body}
        END IF;
        RETURN NEW;
      END $$`);
    await env.pool.query("CREATE TRIGGER test_user_insert BEFORE INSERT ON users FOR EACH ROW EXECUTE FUNCTION test_user_insert()");
    return await run();
  } finally {
    await env.pool.query("DROP TRIGGER IF EXISTS test_user_insert ON users; DROP FUNCTION IF EXISTS test_user_insert()");
  }
};
const capturingErrors = async (run) => {
  const logged = [];
  const errors = console.error;
  // As the console prints it: a whole error object would show pg's detail.
  console.error = (...args) => logged.push(format(...args));
  try {
    return { result: await run(), logged };
  } finally {
    console.error = errors;
  }
};

test("a sign-up that fails logs what failed, not the address that pg's detail quotes (#173)", async () => {
  const email = newEmail("refused");
  // A constraint that refuses the row, its detail quoting the row (the
  // address) as pg's does.
  const { result: res, logged } = await capturingErrors(() =>
    withUserInsertTrigger(
      `RAISE EXCEPTION 'new row for relation "users" violates check constraint "test_173_check"'
         USING ERRCODE = 'check_violation', CONSTRAINT = 'test_173_check', DETAIL = 'Failing row contains (' || NEW.email || ').';`,
      () => env.api("/api/auth/register", from(env.newClientAddress(), { body: { name: "Ana", email, password: GOOD_PASSWORD } })),
    ),
  );
  assert.equal(res.status, 500, res.text);
  assert.equal(res.json.error, "Registration failed");
  const line = logged.find((text) => text.startsWith("Registration failed:"));
  assert.ok(line, logged.join("\n"));
  assert.match(line, /violates check constraint "test_173_check"/);
  assert.match(line, /code=23514 constraint=test_173_check/);
  assert.ok(!line.toLowerCase().includes(email.toLowerCase()), line);
  assert.doesNotMatch(line, /Failing row/);
  assert.equal((await env.pool.query("SELECT 1 FROM users WHERE lower(email) = lower($1)", [email])).rowCount, 0, "the statement made no account");
});

test("two sign-ups with one address at once: the one that loses is told the address is taken, not that sign-up failed (#175)", async () => {
  // The other commits between this one's check and its insert. The trigger
  // adds the address just before this insert, so the insert hits the unique
  // index as the real race would: in other capitals (users_email_lower) or
  // as typed (users_email_key, 001).
  for (const other of ["upper(NEW.email)", "NEW.email"]) {
    const email = newEmail("race");
    const { result: res, logged } = await capturingErrors(() =>
      withUserInsertTrigger(`INSERT INTO users (name, email, password_hash) VALUES ('Other', ${other}, NEW.password_hash);`, () =>
        env.api("/api/auth/register", from(env.newClientAddress(), { body: { name: "Ana", email, password: GOOD_PASSWORD } })),
      ),
    );
    assert.equal(res.status, 409, `${other}: ${res.text}`);
    assert.equal(res.json.error, "Email already registered");
    assert.equal(res.json.token, undefined);
    assert.ok(!logged.some((text) => text.startsWith("Registration failed")), logged.join("\n"));
  }
});

test("two sign-ups with one address at the same moment make one account, and the one that lost gives its sign-up slot back (#178)", async () => {
  const email = newEmail("together");
  const signupSlots = async () => Number((await env.pool.query("SELECT count(*) FROM rate_limit_events WHERE bucket = 'signup-ip'")).rows[0].count);
  const before = await signupSlots();
  // Each insert waits a second before it is made: both sign-ups find no
  // account first, then one insert waits for the other and fails. A sequence
  // counts the inserts tried (it is not undone with the one that failed).
  await env.pool.query("CREATE SEQUENCE test_178_tries");
  try {
    const answers = await withUserInsertTrigger("PERFORM nextval('test_178_tries'); PERFORM pg_sleep(1);", () =>
      Promise.all(
        [env.newClientAddress(), env.newClientAddress()].map((address) =>
          env.api("/api/auth/register", from(address, { body: { name: "Ana", email, password: GOOD_PASSWORD } })),
        ),
      ),
    );
    assert.equal(Number((await env.pool.query("SELECT last_value FROM test_178_tries")).rows[0].last_value), 2, "both tried to make the account");
    assert.deepEqual(answers.map((res) => res.status).sort(), [200, 409], answers.map((res) => res.text).join("\n"));
  } finally {
    await env.pool.query("DROP SEQUENCE IF EXISTS test_178_tries");
  }
  assert.equal((await env.pool.query("SELECT 1 FROM users WHERE lower(email) = lower($1)", [email])).rowCount, 1);
  assert.equal(await signupSlots(), before + 1, "one account, one slot");
});

test("a sign-in check the database cannot answer is a 503, not a 401 that signs the page out (P6-1)", async () => {
  const account = await signUp();
  const errors = console.error;
  console.error = () => {};
  await env.pool.query("ALTER TABLE users RENAME TO users_away");
  try {
    const res = await me(account.token);
    assert.equal(res.status, 503, res.text);
  } finally {
    await env.pool.query("ALTER TABLE users_away RENAME TO users");
    console.error = errors;
  }
  assert.equal((await me(account.token)).status, 200);
  assert.equal((await me("not-a-token")).status, 401);
});

test("the per-address sign-in limit counts failures only (#97)", async () => {
  const account = await signUp();
  const address = env.newClientAddress();
  for (let i = 0; i < LIMITS.login.limit + 5; i += 1) {
    assert.equal((await login(account.email, account.password, address)).status, 200, `sign-in ${i + 1}`);
  }
  for (let i = 0; i < LIMITS.login.limit; i += 1) {
    assert.equal((await login(account.email, "wrong-password", address)).status, 401, `failure ${i + 1}`);
  }
  const refused = await login(account.email, account.password, address);
  assert.equal(refused.status, 429, "past the limit even the right password waits");
  assert.ok(Number(refused.headers.get("retry-after")) > 0);
  const counted = await env.pool.query("SELECT COUNT(*)::int AS n FROM rate_limit_events WHERE bucket = $1", [LIMITS.login.bucket]);
  assert.ok(counted.rows[0].n >= LIMITS.login.limit);

  // Tries sent all at once from one address: no more than the limit are
  // checked. Four at once wait for the database count (the database lock
  // decides which two of the last four slots are taken)...
  const burstAddress = env.newClientAddress();
  for (let i = 0; i < LIMITS.login.limit - 2; i += 1) {
    assert.equal((await login(account.email, `wrong-before-${i}`, burstAddress)).status, 401);
  }
  const burst = (await Promise.all(Array.from({ length: 4 }, (_, i) => login(account.email, `wrong-burst-${i}`, burstAddress)))).map(
    (res) => res.status,
  );
  assert.equal(burst.filter((status) => status === 401).length, 2, burst.join());
  assert.equal(burst.filter((status) => status === 429).length, 2, burst.join());
  // ...and in a flood the ones past those four are told to try again in a
  // moment without waiting (503, #98).
  const floodAddress = env.newClientAddress();
  const flood = await Promise.all(Array.from({ length: LIMITS.login.limit + 10 }, (_, i) => login(account.email, `wrong-flood-${i}`, floodAddress)));
  const statuses = flood.map((res) => res.status);
  assert.ok(statuses.filter((status) => status === 401).length <= LIMITS.login.limit, statuses.join());
  assert.ok(statuses.every((status) => [401, 429, 503].includes(status)), statuses.join());
  for (const res of flood.filter((each) => each.status !== 401)) assert.ok(Number(res.headers.get("retry-after")) > 0, "Retry-After");
});

test("many failed sign-ins to a host account email the host, once an hour (#97)", async () => {
  const host = await env.createUser({ role: "host" });
  const guest = await env.createUser();
  const alertsTo = (email) => mailer.sent.filter((mail) => mail.to === email && /sign in/i.test(mail.subject));
  for (const account of [host, guest]) {
    for (let i = 0; i < HOST_SIGN_IN_ALERT.limit + 3; i += 1) {
      assert.equal((await login(account.email, `wrong-${i}-password`)).status, 401);
    }
  }
  await server.mailSettled();
  const alerts = alertsTo(host.email);
  assert.equal(alerts.length, 1, "one email");
  assert.match(alerts[0].text, new RegExp(`more than ${HOST_SIGN_IN_ALERT.limit}`));
  assert.doesNotMatch(alerts[0].text, /wrong-\d-password/, "never the passwords tried");
  assert.equal(alertsTo(guest.email).length, 0, "guests are not emailed");
  assert.equal((await login(host.email, host.password)).status, 200, "the host is not locked out");
});

test("create-host makes a host account with a confirmed address and a strong password", async () => {
  const email = `Owner.${randomUUID()}@Villa.TEST`;
  await assert.rejects(hostAccounts.createHostAccount({ email, name: "Owner", password: "plumeria-42" }), (error) => error.code === "WEAK_PASSWORD");
  await assert.rejects(hostAccounts.createHostAccount({ email: "not an email", name: "Owner", password: "plumeria-sunset-42" }), (error) => error.code === "BAD_INPUT");
  const made = await hostAccounts.createHostAccount({ email, name: "Owner", password: "plumeria-sunset-42" });
  assert.equal(made.role, "host");
  assert.equal(made.email, email.toLowerCase());
  assert.ok(made.email_verified_at);
  const signedIn = await login(email, "plumeria-sunset-42");
  assert.equal(signedIn.status, 200, signedIn.text);
  assert.equal(signedIn.json.user.role, "host");
  await assert.rejects(hostAccounts.createHostAccount({ email, name: "Owner", password: "plumeria-sunset-42" }), (error) => error.code === "ACCOUNT_EXISTS");

  // An existing account becomes a host only when asked to, only once its
  // address is confirmed (anyone can sign up with the owner's address), and
  // with a new password of 12 characters: the old one, and every sign-in made
  // with it, stop working.
  const guest = await signUp();
  const hostPassword = "kintamani-ridge-2026";
  await assert.rejects(hostAccounts.createHostAccount({ email: guest.email, name: "Ana", password: hostPassword }), (error) => error.code === "ACCOUNT_EXISTS");
  await assert.rejects(hostAccounts.promoteToHost({ email: guest.email, password: hostPassword }), (error) => error.code === "NOT_CONFIRMED");
  assert.equal((await login(guest.email, guest.password)).json.user.role, "guest", "unchanged");
  await env.pool.query("UPDATE users SET email_verified_at = NOW() WHERE id = $1", [guest.id]);
  await assert.rejects(hostAccounts.promoteToHost({ email: guest.email, password: "frangipani1" }), (error) => error.code === "WEAK_PASSWORD", "11 characters");
  const promoted = await hostAccounts.promoteToHost({ email: guest.email.toUpperCase(), password: hostPassword });
  assert.equal(promoted.role, "host");
  assert.equal((await me(guest.token)).status, 401, "signed out everywhere");
  assert.equal((await login(guest.email, guest.password)).status, 401, "the old password stops working");
  const asHost = await login(guest.email, hostPassword);
  assert.equal(asHost.status, 200, asHost.text);
  assert.equal(asHost.json.user.role, "host");
  await assert.rejects(hostAccounts.promoteToHost({ email: guest.email, password: hostPassword }), (error) => error.code === "ALREADY_HOST");
  await assert.rejects(hostAccounts.promoteToHost({ email: newEmail(), password: hostPassword }), (error) => error.code === "NO_ACCOUNT");
  await assert.rejects(hostAccounts.promoteToHost({ email: "not an email", password: hostPassword }), (error) => error.code === "BAD_INPUT");
});

// A terminal that the prompt reads key by key, and what it shows.
const fakeTerminal = () => {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => input;
  const shown = [];
  const output = { write: (text) => shown.push(String(text)) };
  return { input, output, shown: () => shown.join("") };
};

test("the create-host password prompt shows nothing typed, even when readline redraws the line", async () => {
  const terminal = fakeTerminal();
  const question = "Password for the host account: ";
  const answer = askHidden(question, terminal);
  // A backspace, a cursor move and Ctrl-L each make readline redraw the line.
  for (const keys of ["secretp", "\x7f", "x", "\x1b[D", "\x1b[C", "\x0c", "\r"]) {
    terminal.input.write(keys);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(await answer, "secretx");
  assert.equal(terminal.shown(), `${question}\n`);

  const stopped = fakeTerminal();
  let interrupted = false;
  const asked = askHidden(question, { ...stopped, onInterrupt: () => (interrupted = true) });
  stopped.input.write("abc\x03");
  await assert.rejects(asked, /interrupted/);
  assert.ok(interrupted, "Ctrl-C ends the script");
  assert.doesNotMatch(stopped.shown(), /abc/);
});

test("create-host reads its arguments", () => {
  assert.deepEqual(parseCreateHostArgs(["--email", "owner@villa.test", "--name", "Villa Owner"]), {
    email: "owner@villa.test",
    name: "Villa Owner",
    promote: false,
  });
  assert.deepEqual(parseCreateHostArgs(["--email=owner@villa.test", "--promote"]), { email: "owner@villa.test", name: null, promote: true });
  assert.throws(() => parseCreateHostArgs([]), /--email/);
  assert.throws(() => parseCreateHostArgs(["--email", "owner@villa.test", "--password", "x"]), /--password/);
  assert.throws(() => parseCreateHostArgs(["--email", "owner@villa.test"]), /--name/, "a new host needs a name");
});
