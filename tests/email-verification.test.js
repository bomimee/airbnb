// PLAN P4-7 (#87, owner decision 2026-12-18): a guest confirms their email
// address before booking.
//   - signing up emails a link (/verify-email#<token>, 24 hours, works once);
//     only the token's SHA-256 is stored;
//   - POST /api/auth/verify-email confirms the address the link was sent to,
//     once; a used, expired, unknown or outdated link is a 410;
//   - an account whose address is not confirmed cannot hold dates (403);
//   - POST /api/auth/resend-verification sends a new link (signed in; limited
//     per account an hour and a day, and per network address);
//   - all confirmation emails stop past an hourly cap (sign-up used to send mail);
//   - a sign-up address must be one plain address (it receives the email);
//   - finding a booking by email sends nothing to an unconfirmed address;
//   - Google sign-in confirms the address only when Google says it is verified.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { startTestEnv, daysFromNow } from "./helpers/testEnv.js";
import { emailVerificationEmail } from "../lib/mailer/templates.js";
import { googleConfirmsEmail, googleSignInConfirms } from "../lib/emailVerification.js";

let env;
let server;
let fakeMailer;
let villaId;

before(async () => {
  env = await startTestEnv();
  server = await import("../server.js");
  const { createFakeMailer } = await import("../lib/mailer/fake.js");
  fakeMailer = createFakeMailer();
  server.setMailer(fakeMailer);
  villaId = await env.seedVilla({ price: 100, capacity: 4 });
});
after(() => env?.stop());

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

// A new account through the sign-up form, as a guest does it. The email goes
// out after the answer; mailSettled waits for it.
const signUp = async () => {
  const email = `guest-${randomUUID()}@example.test`;
  const res = await env.api("/api/auth/register", {
    body: { name: "New Guest", email, password: "correct-horse-battery" },
    headers: { "X-Forwarded-For": env.newClientAddress() },
  });
  assert.equal(res.status, 200, res.text);
  await server.mailSettled();
  return { email, id: Number(res.json.user.id), token: res.json.token, res };
};

// The token in the link of the last email to `to`.
const linkTokenSentTo = (to) => {
  const mail = fakeMailer.sent.filter((m) => m.to === to).at(-1);
  assert.ok(mail, `an email went to ${to}`);
  const match = mail.text.match(/\/verify-email#([A-Za-z0-9_-]+)/);
  assert.ok(match, "the email has the link");
  return match[1];
};

const verify = (token) => env.api("/api/auth/verify-email", { body: { token } });
// Each from its own network address unless given one.
const resend = (token, address = env.newClientAddress()) =>
  env.api("/api/auth/resend-verification", { token, body: {}, headers: { "X-Forwarded-For": address } });
const me = async (token) => (await env.api("/api/auth/me", { token })).json.user;

let nextStay = 10;
const holdFor = (token) => {
  nextStay += 3;
  return env.api("/api/bookings", {
    token,
    body: { villaId, checkInDate: daysFromNow(nextStay), checkOutDate: daysFromNow(nextStay + 2), guests: 2 },
  });
};

test("signing up emails a link to confirm the address; only its hash is kept", async () => {
  const before = fakeMailer.sent.length;
  const { email, id, res } = await signUp();
  assert.equal(res.json.user.email_verified_at, null);
  assert.equal(res.json.verificationEmailSent, true);
  assert.equal(fakeMailer.sent.length, before + 1);
  const mail = fakeMailer.sent.at(-1);
  assert.equal(mail.to, email);
  assert.match(mail.subject, /confirm/i);
  assert.ok(!mail.text.includes("New Guest"), "not the name the person signing up typed");
  const token = linkTokenSentTo(email);
  assert.ok(token.length >= 40, "256 random bits");
  assert.ok(mail.html.includes(`/verify-email#${token}`));

  const rows = await env.pool.query("SELECT email, token_hash, EXTRACT(EPOCH FROM expires_at - created_at)::int AS lasts, used_at FROM email_verifications WHERE user_id = $1", [id]);
  assert.equal(rows.rows.length, 1);
  assert.equal(rows.rows[0].email, email);
  assert.equal(rows.rows[0].token_hash, sha256(token));
  assert.equal(rows.rows[0].lasts, 24 * 3600, "24 hours");
  assert.equal(rows.rows[0].used_at, null);
  const anywhere = await env.pool.query("SELECT count(*)::int AS n FROM email_verifications WHERE token_hash = $1", [token]);
  assert.equal(anywhere.rows[0].n, 0, "the token itself is not stored");
});

test("an account whose address is not confirmed cannot hold dates", async () => {
  const { token, id } = await signUp();
  const res = await holdFor(token);
  assert.equal(res.status, 403);
  assert.equal(res.json.code, "EMAIL_NOT_VERIFIED");
  assert.match(res.json.error, /confirm your email/i);
  const held = await env.pool.query("SELECT count(*)::int AS n FROM bookings WHERE guest_id = $1", [id]);
  assert.equal(held.rows[0].n, 0);
  // Bad input is still a 400 first.
  const bad = await env.api("/api/bookings", { token, body: { villaId, checkInDate: "soon" } });
  assert.equal(bad.status, 400);
});

test("the link confirms the address once; then the guest can book", async () => {
  const { email, token } = await signUp();
  const link = linkTokenSentTo(email);
  const first = await verify(link);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.verified, true);
  assert.equal(first.json.token, undefined, "confirming does not sign in");
  const user = await me(token);
  assert.ok(user.email_verified_at, "me shows the address confirmed");

  const again = await verify(link);
  assert.equal(again.status, 410);
  assert.equal(again.json.code, "LINK_GONE");

  const hold = await holdFor(token);
  assert.equal(hold.status, 201, hold.text);

  // Signing in again shows it too.
  const login = await env.api("/api/auth/login", { body: { email, password: "correct-horse-battery" } });
  assert.ok(login.json.user.email_verified_at);
});

test("of two requests with one link, one confirms it", async () => {
  const { email } = await signUp();
  const link = linkTokenSentTo(email);
  const answers = await Promise.all([verify(link), verify(link), verify(link)]);
  assert.deepEqual(answers.map((a) => a.status).sort(), [200, 410, 410]);
});

test("an expired, unknown or malformed link does not confirm anything", async () => {
  const { email, id, token } = await signUp();
  const link = linkTokenSentTo(email);
  await env.pool.query(
    "UPDATE email_verifications SET created_at = created_at - interval '25 hours', expires_at = expires_at - interval '25 hours' WHERE user_id = $1",
    [id],
  );
  const expired = await verify(link);
  assert.equal(expired.status, 410);
  assert.equal(expired.json.code, "LINK_GONE");

  const unknown = await verify("A".repeat(43));
  assert.equal(unknown.status, 410);

  for (const bad of ["", "short", "has spaces in it, which no link has", 42, "x".repeat(101)]) {
    const res = await env.api("/api/auth/verify-email", { body: { token: bad } });
    assert.equal(res.status, 400, `token ${JSON.stringify(bad)}`);
  }
  const missing = await env.api("/api/auth/verify-email", { body: {} });
  assert.equal(missing.status, 400);

  assert.equal((await me(token)).email_verified_at, null);
});

test("a link confirms only the address it was sent to", async () => {
  const { email, id, token } = await signUp();
  const link = linkTokenSentTo(email);
  // The account's address changed after the link went out (P5-3 will let a
  // guest do this; here it is done directly).
  await env.pool.query("UPDATE users SET email = $1 WHERE id = $2", [`changed-${email}`, id]);
  const res = await verify(link);
  assert.equal(res.status, 410);
  assert.equal((await me(token)).email_verified_at, null);
});

test("a confirmed address stays confirmed when an older link is opened", async () => {
  const { email, id, token } = await signUp();
  const firstLink = linkTokenSentTo(email);
  const again = await resend(token);
  assert.equal(again.status, 202, again.text);
  await server.mailSettled();
  const secondLink = linkTokenSentTo(email);
  assert.notEqual(secondLink, firstLink);

  assert.equal((await verify(secondLink)).status, 200);
  const confirmedAt = (await env.pool.query("SELECT email_verified_at FROM users WHERE id = $1", [id])).rows[0].email_verified_at;
  assert.equal((await verify(firstLink)).status, 200, "the older link still works once");
  const after = (await env.pool.query("SELECT email_verified_at FROM users WHERE id = $1", [id])).rows[0].email_verified_at;
  assert.equal(after.getTime(), confirmedAt.getTime(), "the first confirmation time is kept");
});

test("a new link: signed in only, not once confirmed, limited per account", async () => {
  const noToken = await resend(undefined);
  assert.equal(noToken.status, 401);

  const { email, token } = await signUp();
  const sentBefore = fakeMailer.sent.filter((m) => m.to === email).length;
  for (let i = 0; i < 3; i += 1) {
    const res = await resend(token);
    assert.equal(res.status, 202, res.text);
    assert.match(res.json.message, /sending a new link/i);
  }
  await server.mailSettled();
  assert.equal(fakeMailer.sent.filter((m) => m.to === email).length, sentBefore + 3);
  const tooMany = await resend(token);
  assert.equal(tooMany.status, 429);
  assert.equal(tooMany.json.code, "TOO_MANY_VERIFICATION_EMAILS");
  assert.ok(Number(tooMany.headers.get("retry-after")) > 0);

  const confirmed = await env.createUser();
  const sentTo = fakeMailer.sent.length;
  const res = await resend(confirmed.token);
  assert.equal(res.status, 200);
  assert.equal(res.json.alreadyVerified, true);
  await server.mailSettled();
  assert.equal(fakeMailer.sent.length, sentTo, "nothing sent");
});

test("without email: signing up works but sends nothing, and a new link is a 503", async () => {
  server.setMailer(null);
  try {
    const { token, id, res } = await signUp();
    assert.equal(res.json.verificationEmailSent, false);
    const rows = await env.pool.query("SELECT count(*)::int AS n FROM email_verifications WHERE user_id = $1", [id]);
    assert.equal(rows.rows[0].n, 0);
    const again = await resend(token);
    assert.equal(again.status, 503);
    assert.equal(again.json.code, "MAIL_OFF");
  } finally {
    server.setMailer(fakeMailer);
  }
});

test("a failed email does not fail the sign-up", async () => {
  fakeMailer.failNext = true;
  const { res } = await signUp();
  assert.equal(res.status, 200);
  assert.ok(res.json.token);
});

test("finding a booking by email sends nothing to an address that is not confirmed", async () => {
  const guest = await env.createUser({ verified: false });
  const bookingId = await env.seedBooking({ villaId, guestId: guest.id, checkIn: daysFromNow(200), checkOut: daysFromNow(202), total: 200 });
  const number = (await env.pool.query("SELECT booking_number FROM bookings WHERE id = $1", [bookingId])).rows[0].booking_number;
  const lookup = async () => {
    const res = await env.api("/api/booking-lookup", {
      body: { bookingNumber: number, email: guest.email },
      headers: { "X-Forwarded-For": env.newClientAddress() },
    });
    await server.mailSettled();
    return res;
  };
  const sentBefore = fakeMailer.sent.length;
  const res = await lookup();
  assert.equal(res.status, 202, "the same answer");
  assert.equal(fakeMailer.sent.length, sentBefore, "no email to an unconfirmed address");

  await env.pool.query("UPDATE users SET email_verified_at = NOW() WHERE id = $1", [guest.id]);
  await lookup();
  assert.equal(fakeMailer.sent.length, sentBefore + 1);
  assert.equal(fakeMailer.sent.at(-1).to, guest.email);
});

test("the test helper makes confirmed accounts unless asked not to", async () => {
  const confirmed = await env.createUser();
  assert.ok((await me(confirmed.token)).email_verified_at);
  const unconfirmed = await env.createUser({ verified: false });
  assert.equal((await me(unconfirmed.token)).email_verified_at, null);
});

test("Google sign-in confirms an address only when Google says it is verified", () => {
  assert.equal(googleConfirmsEmail({ email: "a@example.test", email_verified: "true" }, "a@example.test"), true);
  assert.equal(googleConfirmsEmail({ email: "a@example.test", email_verified: true }, "A@Example.test"), true);
  assert.equal(googleConfirmsEmail({ email: "a@example.test", email_verified: "false" }, "a@example.test"), false);
  assert.equal(googleConfirmsEmail({ email: "a@example.test" }, "a@example.test"), false);
  assert.equal(googleConfirmsEmail({ email: "b@example.test", email_verified: "true" }, "a@example.test"), false, "another address");
  assert.equal(googleConfirmsEmail({ email_verified: "true" }, "a@example.test"), false);
  assert.equal(googleConfirmsEmail(null, "a@example.test"), false);

  const claims = { email: "a@example.test", email_verified: "true" };
  const googleAccount = { email: "a@example.test", email_verified_at: null };
  assert.equal(googleSignInConfirms(claims, googleAccount, { foundByGoogleId: true }), true);
  assert.equal(googleSignInConfirms(claims, { ...googleAccount, password_hash: null }, { foundByGoogleId: false }), true, "made with Google, no password");
  // Someone may have signed up with this address and a password before its
  // owner came with Google: that account is not confirmed this way.
  assert.equal(googleSignInConfirms(claims, { ...googleAccount, password_hash: "$2b$10$x" }, { foundByGoogleId: false }), false);
  assert.equal(googleSignInConfirms(claims, { ...googleAccount, email_verified_at: new Date() }, { foundByGoogleId: true }), false, "already confirmed");
  assert.equal(googleSignInConfirms({ ...claims, email_verified: "false" }, googleAccount, { foundByGoogleId: true }), false);
});

test("the email: the link and how long it works, and nothing the person signing up wrote", () => {
  const mail = emailVerificationEmail({ link: "https://sentilow.example/verify-email#a&b", hours: 24 });
  assert.match(mail.subject, /confirm your email/i);
  assert.ok(mail.text.includes("https://sentilow.example/verify-email#a&b"));
  assert.ok(mail.text.includes("24 hours"));
  assert.ok(mail.html.includes('href="https://sentilow.example/verify-email#a&amp;b"'), "escaped in the HTML");
});

test("new links from one network address are limited over all its accounts", async () => {
  const address = env.newClientAddress();
  const accounts = [await signUp(), await signUp(), await signUp(), await signUp()];
  const statuses = [];
  for (let i = 0; i < 11; i += 1) {
    statuses.push((await resend(accounts[i % 4].token, address)).status);
  }
  assert.deepEqual(statuses.slice(0, 10), Array(10).fill(202));
  assert.equal(statuses[10], 429, "the 11th from that address in an hour");
  assert.equal((await resend(accounts[3].token)).status, 202, "another address still may (an account with a link left this hour)");
  await server.mailSettled();
});

test("an account gets at most five new links a day", async () => {
  const { token, id } = await signUp();
  for (let i = 0; i < 3; i += 1) assert.equal((await resend(token)).status, 202);
  // An hour and a half later: the hour's limit has passed, the day's has not.
  await env.pool.query(
    "UPDATE rate_limit_events SET created_at = created_at - interval '90 minutes' WHERE bucket LIKE 'verify-email-account%' AND subject = $1",
    [String(id)],
  );
  assert.equal((await resend(token)).status, 202);
  assert.equal((await resend(token)).status, 202);
  const sixth = await resend(token);
  assert.equal(sixth.status, 429);
  assert.equal(sixth.json.code, "TOO_MANY_VERIFICATION_EMAILS");
  await server.mailSettled();
});

test("past the hourly cap on all confirmation emails, none go out and the account still gets made", async () => {
  // As if 200 had gone out this hour.
  await env.pool.query(
    "INSERT INTO rate_limit_events (bucket, subject) SELECT 'verify-email-all', 'all' FROM generate_series(1, 200)",
  );
  try {
    const sentBefore = fakeMailer.sent.length;
    const { token, res } = await signUp();
    assert.equal(res.json.verificationEmailSent, false);
    const again = await resend(token);
    assert.equal(again.status, 503);
    assert.equal(again.json.code, "MAIL_BUSY");
    await server.mailSettled();
    assert.equal(fakeMailer.sent.length, sentBefore, "nothing sent");
  } finally {
    await env.pool.query("DELETE FROM rate_limit_events WHERE bucket = 'verify-email-all'");
  }
});

test("a sign-up address is one plain address: no name or words around it", async () => {
  for (const email of ['"Win a prize at evil.example" <victim@example.test>', "victim@example.test, other@example.test", "not an email", `${"a".repeat(250)}@example.test`]) {
    const res = await env.api("/api/auth/register", {
      body: { name: "X", email, password: "correct-horse-battery" },
      headers: { "X-Forwarded-For": env.newClientAddress() },
    });
    assert.equal(res.status, 400, email);
  }
  const plain = `  spaced-${randomUUID()}@example.test `;
  const res = await env.api("/api/auth/register", {
    body: { name: "X", email: plain, password: "correct-horse-battery" },
    headers: { "X-Forwarded-For": env.newClientAddress() },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.user.email, plain.trim());
  await server.mailSettled();
  assert.equal(fakeMailer.sent.at(-1).to, plain.trim());
});
