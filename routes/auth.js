// Signing up and in: email and password, Google (PLAN P5-1), confirming an
// email address (P4-7) and a forgotten password (P5-3).
import bcrypt from "bcrypt";
import express from "express";
import { randomBytes } from "node:crypto";
import {
  confirmEmailOf,
  createEmailVerification,
  createGoogleSignInCode,
  createPasswordReset,
  createUser,
  getUserByEmail,
  getUserByGoogleId,
  linkGoogleAccount,
  passwordResetAccount,
  redeemEmailVerification,
  redeemGoogleSignInCode,
  redeemPasswordReset,
  releaseRateLimitSlot,
  takeRateLimitSlot,
} from "../db.js";
import { limitSubjectOf } from "../lib/clientAddress.js";
import {
  googleSignInConfirms,
  VERIFY_EMAILS_ALL_PER_HOUR,
  VERIFY_EMAILS_PER_ACCOUNT_PER_DAY,
  VERIFY_EMAILS_PER_ACCOUNT_PER_HOUR,
  VERIFY_EMAILS_PER_ADDRESS_PER_HOUR,
  VERIFY_LINK_HOURS,
} from "../lib/emailVerification.js";
import {
  challengeOfState,
  GOOGLE_SIGN_IN_CODE_SECONDS,
  GOOGLE_STATE_COOKIE,
  GOOGLE_STATE_MINUTES,
  googleSignInDecision,
  newGoogleState,
  newSecret,
  readCookie,
  sameState,
  sha256Hex,
} from "../lib/googleSignIn.js";
import { emailVerificationEmail, hostSignInAlertEmail, passwordResetEmail } from "../lib/mailer/templates.js";
import { HOST_PASSWORD_MIN, PASSWORD_MIN, passwordProblem } from "../lib/passwords.js";
import {
  HOST_SIGN_IN_ALERT,
  HOST_SIGN_IN_ALERT_EMAIL,
  LIMITS,
  PASSWORD_RESET_ACCOUNT,
  PASSWORD_RESET_ACCOUNT_ADDRESS,
  PASSWORD_RESET_ALL,
} from "../lib/rateLimits.js";
import { errorForLog } from "../lib/redact.js";
import {
  checkInput,
  emailVerificationSchema,
  googleExchangeSchema,
  loginSchema,
  passwordResetRequestSchema,
  passwordResetSchema,
  registrationSchema,
} from "../lib/validation.js";
import { afterAnswering } from "../services/afterAnswering.js";
import { accountView, authenticate, createToken, tokenHashOf } from "../services/auth.js";
import {
  FRONTEND_ORIGIN,
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_REDIRECT_URI,
  GOOGLE_STATE_COOKIE_OPTIONS,
  SALT_ROUNDS,
} from "../services/config.js";
import { providers } from "../services/providers.js";
import {
  limitRequests,
  sendTooMany,
  takeSignupSlot,
  TOO_MANY_SIGNUPS,
  validInput,
  villaIdParam,
} from "../services/requests.js";

const router = express.Router();
router.param("villaId", villaIdParam);

// The unique indexes on an account's address: as typed (001) and in any
// letter case (028, #90).
const EMAIL_TAKEN_CONSTRAINTS = ["users_email_key", "users_email_lower"];
// The account was made meanwhile by another request (#175, #178): a sign-up
// with the address, or a sign-in with the same Google account (001's unique
// google_id).
const accountMadeMeanwhile = (error, constraints = EMAIL_TAKEN_CONSTRAINTS) =>
  error?.code === "23505" && constraints.includes(error.constraint);

const GOOGLE_ACCOUNT_TAKEN_CONSTRAINTS = [...EMAIL_TAKEN_CONSTRAINTS, "users_google_id_key"];

// Which account a Google sign-in with `claims` reaches, as the accounts are
// now (googleSignInDecision), and the account linked to the Google account.
const googleDecisionFor = async (claims) => {
  const byGoogleId = typeof claims?.sub === "string" && claims.sub ? await getUserByGoogleId(claims.sub) : null;
  const byEmail = !byGoogleId && typeof claims?.email === "string" && claims.email ? await getUserByEmail(claims.email) : null;
  return { byGoogleId, decision: googleSignInDecision({ claims, clientId: GOOGLE_CLIENT_ID, byGoogleId, byEmail }) };
};

// A sign-up that made no account gives its slot back (#178): the request
// that made it counted.
const giveBackSignupSlot = async (slotId) => {
  if (!slotId) return;
  try {
    await releaseRateLimitSlot(slotId);
  } catch (error) {
    console.error("[limits] a sign-up's slot could not be given back:", error.message);
  }
};

router.post("/api/auth/register", limitRequests(LIMITS.register), async (req, res) => {
  // The site emails this address (P4-7): one plain address only.
  const checked = validInput(res, registrationSchema, req.body);
  if (!checked) return;
  const weak = passwordProblem(checked.password, { email: checked.email });
  if (weak) return res.status(400).json({ error: weak, code: "WEAK_PASSWORD" });

  let signupSlotId = null;
  try {
    const existing = await getUserByEmail(checked.email);
    if (existing) {
      return res.status(409).json({ error: "Email already registered" });
    }
    const signup = await takeSignupSlot(req);
    if (signup.refusedFor) {
      return sendTooMany(res, signup.refusedFor, { error: TOO_MANY_SIGNUPS, code: "TOO_MANY_SIGNUPS" });
    }
    signupSlotId = signup.slotId;

    const passwordHash = await bcrypt.hash(checked.password, SALT_ROUNDS);
    const user = await createUser({ name: checked.name, email: checked.email, password_hash: passwordHash });
    const token = createToken(user);
    // The link that confirms the address goes out after the answer (P4-7).
    const verificationEmailSent = await sendEmailConfirmation(user);
    res.json({ user: accountView(user), token, verificationEmailSent });
  } catch (error) {
    // Two sign-ups with one address at once: the other made the account
    // between the check above and this insert (#175), and keeps the slot.
    if (accountMadeMeanwhile(error)) {
      await giveBackSignupSlot(signupSlotId);
      return res.status(409).json({ error: "Email already registered" });
    }
    console.error("Registration failed:", errorForLog(error));
    res.status(500).json({ error: "Registration failed" });
  }
});

// A bcrypt hash of nothing anyone types: compared when there is no account or
// no password, so a wrong address takes as long as a wrong password.
let noAccountHash = null;
const noAccountHashOf = async () => (noAccountHash ??= await bcrypt.hash(randomBytes(24).toString("base64url"), SALT_ROUNDS));

// A wrong password for a host or admin account (PLAN P5-3, #97), counted after
// the answer, so a host's 401 takes as long as anyone's. Too many in an hour,
// from any addresses, email the host (and log it) once an hour; nobody is
// locked out.
const countHostSignInFailure = async (user) => {
  const counted = await takeRateLimitSlot({ ...HOST_SIGN_IN_ALERT, subject: String(user.id) });
  if (counted.allowed) return;
  const alert = await takeRateLimitSlot({ ...HOST_SIGN_IN_ALERT_EMAIL, subject: String(user.id) });
  if (!alert.allowed) return;
  console.warn(`[sign-in] more than ${HOST_SIGN_IN_ALERT.limit} wrong passwords for host account ${user.id} in ${HOST_SIGN_IN_ALERT.windowMinutes} minutes`);
  const send = providers.mailer;
  if (!send) return;
  await send.send({
    to: user.email,
    ...hostSignInAlertEmail({
      attempts: HOST_SIGN_IN_ALERT.limit,
      minutes: HOST_SIGN_IN_ALERT.windowMinutes,
      resetLink: `${FRONTEND_ORIGIN}/reset-password`,
    }),
  });
};

// Every try takes one of the address's slots before the password is checked
// (P5-2), so tries sent all at once cannot pass together; a sign-in that works
// gives its slot back (P5-3, #97), so the limit counts wrong passwords only.
router.post("/api/auth/login", limitRequests(LIMITS.login), async (req, res) => {
  const input = validInput(res, loginSchema, req.body);
  if (!input) return;
  const { email, password } = input;

  try {
    const user = await getUserByEmail(email);
    // An account made with Google has no password: a wrong one, like no account.
    const passwordMatches = await bcrypt.compare(password, user?.password_hash || (await noAccountHashOf()));
    if (!user || !user.password_hash || !passwordMatches) {
      if (user && ["host", "admin"].includes(user.role)) {
        afterAnswering("counting a host's wrong password", () => countHostSignInFailure(user));
      }
      return res.status(401).json({ error: "Invalid email or password" });
    }

    try {
      await releaseRateLimitSlot(res.locals.limitSlotId);
    } catch (error) {
      console.error("[limits] a sign-in's slot could not be given back:", error.message);
    }
    const token = createToken(user);
    res.json({ user: accountView(user), token });
  } catch (error) {
    console.error("Login failed:", errorForLog(error));
    res.status(500).json({ error: "Login failed" });
  }
});

// ───────────── Signing in with Google (PLAN P5-1) ─────────────
// The browser opens /auth/google?challenge=<SHA-256 of a secret it keeps>.
// Google sends the guest back to the callback, which ends on the site at
// /signin/google#code=<one-time code> (or #error=<code>). The page trades the
// code, with its secret, for the sign-in token (POST /api/auth/google/exchange).
// The token never goes in an address. lib/googleSignIn.js says why each piece.

// Where a Google sign-in ends on the site: a one-time code or an error code,
// in the fragment (sent to no server, in no Referer).
const googleSignInEnded = (res, outcome) =>
  res.redirect(`${FRONTEND_ORIGIN}/signin/google#${new URLSearchParams(outcome).toString()}`);

// Google OAuth: send the guest to Google's consent screen.
// Past its limit, a sign-in ends on the site's page, which says why.
const googleSignInLimit = limitRequests(LIMITS.googleSignIn, (req, res) => googleSignInEnded(res, { error: "TOO_MANY_REQUESTS" }));

router.get("/auth/google", googleSignInLimit, (req, res) => {
  if (!GOOGLE_CLIENT_ID) return res.status(500).send("Google OAuth is not configured.");
  const state = newGoogleState(req.query.challenge);
  if (!state) return res.status(400).send("Please start Google sign-in from the site.");
  res.cookie(GOOGLE_STATE_COOKIE, state, { ...GOOGLE_STATE_COOKIE_OPTIONS, maxAge: GOOGLE_STATE_MINUTES * 60 * 1000 });
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: GOOGLE_REDIRECT_URI,
    response_type: "code",
    scope: "openid email profile",
    prompt: "select_account",
    state,
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});

// Google OAuth callback: only for the sign-in this browser started (state),
// then trade Google's code for an id token, ask Google what it says, find,
// link or make the account, and end on the site with a one-time code.
router.get("/auth/google/callback", googleSignInLimit, async (req, res) => {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return res.status(500).send("Google OAuth not configured");
  const { state, code } = req.query;
  // A link to here from elsewhere does not end a sign-in under way: the cookie
  // is used up only by this browser's own state.
  if (!sameState(state, readCookie(req.headers.cookie, GOOGLE_STATE_COOKIE))) return googleSignInEnded(res, { error: "GOOGLE_STATE" });
  res.clearCookie(GOOGLE_STATE_COOKIE, GOOGLE_STATE_COOKIE_OPTIONS);
  if (typeof code !== "string" || !code) {
    return googleSignInEnded(res, { error: req.query.error === "access_denied" ? "GOOGLE_CANCELLED" : "GOOGLE_FAILED" });
  }

  try {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: GOOGLE_REDIRECT_URI,
        grant_type: "authorization_code",
      }),
    });
    const tokenJson = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || typeof tokenJson.id_token !== "string") {
      // Only Google's error code: a successful answer carries tokens.
      console.error("Google sign-in: no id_token from Google:", tokenRes.status, tokenJson.error ?? "");
      return googleSignInEnded(res, { error: "GOOGLE_FAILED" });
    }

    // Google checks the id token's signature and expiry and says what it holds.
    const infoRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(tokenJson.id_token)}`);
    const claims = infoRes.ok ? await infoRes.json().catch(() => null) : null;

    let { byGoogleId, decision } = await googleDecisionFor(claims);
    if (decision.refused) {
      if (decision.refused === "GOOGLE_FAILED") console.error("Google sign-in: Google's answer about the id token was not usable");
      return googleSignInEnded(res, { error: decision.refused });
    }

    let user = decision.user;
    if (decision.create) {
      const signup = await takeSignupSlot(req);
      if (signup.refusedFor) return googleSignInEnded(res, { error: "TOO_MANY_SIGNUPS" });
      try {
        // Kept in lower case, as sign-up keeps addresses (P5-3, #90).
        user = await createUser({ name: claims.name || claims.email, email: claims.email.trim().toLowerCase(), google_id: claims.sub });
      } catch (error) {
        if (!accountMadeMeanwhile(error, GOOGLE_ACCOUNT_TAKEN_CONSTRAINTS)) throw error;
        // Made meanwhile (#178): by another sign-in with this Google account,
        // or a sign-up with its address. Decided again on the account there
        // now, as if it had been there first; never made twice.
        await giveBackSignupSlot(signup.slotId);
        ({ byGoogleId, decision } = await googleDecisionFor(claims));
        if (decision.create) console.error("Google sign-in: the account made meanwhile was not found again");
        if (decision.refused || decision.create) return googleSignInEnded(res, { error: decision.refused ?? "GOOGLE_FAILED" });
        user = decision.user;
      }
    }
    if (decision.link) {
      user = await linkGoogleAccount(user.id, claims.sub, user.email);
      if (!user) return googleSignInEnded(res, { error: "GOOGLE_FAILED" });
    }
    // An address Google says it verified needs no link (P4-7).
    if (googleSignInConfirms(claims, decision.user ?? user, { foundByGoogleId: Boolean(byGoogleId) })) {
      await confirmEmailOf(user.id, user.email);
    }

    const signInCode = newSecret();
    await createGoogleSignInCode({
      userId: user.id,
      codeHash: sha256Hex(signInCode),
      challenge: challengeOfState(state),
      seconds: GOOGLE_SIGN_IN_CODE_SECONDS,
    });
    return googleSignInEnded(res, { code: signInCode });
  } catch (error) {
    console.error("Google OAuth callback failed:", error.message);
    return googleSignInEnded(res, { error: "GOOGLE_FAILED" });
  }
});

const GOOGLE_CODE_GONE = "This sign-in has expired or was already used. Please sign in with Google again.";

// Trades the one-time code a Google sign-in ended with, and the secret of the
// browser that started it, for the sign-in token. A code works once.
router.post("/api/auth/google/exchange", limitRequests(LIMITS.googleExchange), async (req, res) => {
  const { data: input } = checkInput(googleExchangeSchema, req.body);
  if (!input) return res.status(400).json({ error: GOOGLE_CODE_GONE, code: "GOOGLE_CODE_INVALID" });
  const { code, verifier } = input;
  try {
    const user = await redeemGoogleSignInCode({ codeHash: sha256Hex(code), challenge: sha256Hex(verifier) });
    if (!user) return res.status(400).json({ error: GOOGLE_CODE_GONE, code: "GOOGLE_CODE_INVALID" });
    res.json({ user: accountView(user), token: createToken(user) });
  } catch (error) {
    console.error("Google sign-in exchange failed:", error.message);
    res.status(500).json({ error: "Google sign-in failed" });
  }
});

router.get("/api/auth/me", authenticate, async (req, res) => {
  res.json({ user: accountView(req.user) });
});

// ───────────── Confirming a guest's email address (PLAN P4-7, #87) ─────────────
// A guest confirms the address on their account by opening a link sent to
// it, before they can hold dates: their booking emails and the emailed
// booking link (P4-2) go to that address.

// Emails the account a link that confirms its address, after the answer.
// False when it is not sent: there is no email to send it with, or more
// confirmation emails went out in the last hour than sign-ups need (logged).
let confirmationsPausedLoggedAt = 0;
const sendEmailConfirmation = async (user) => {
  if (!providers.mailer) return false;
  const send = providers.mailer;
  try {
    const slot = await takeRateLimitSlot({ bucket: "verify-email-all", subject: "all", limit: VERIFY_EMAILS_ALL_PER_HOUR, windowMinutes: 60 });
    if (!slot.allowed) {
      if (Date.now() - confirmationsPausedLoggedAt > 10 * 60 * 1000) {
        confirmationsPausedLoggedAt = Date.now();
        console.warn(
          `[mail] email confirmations paused: ${VERIFY_EMAILS_ALL_PER_HOUR} went out in the last hour, more than sign-ups need. Someone may be using sign-up to send email.`,
        );
      }
      return false;
    }
  } catch (error) {
    console.error("[mail] an email confirmation link failed:", error.message);
    return false;
  }
  afterAnswering("an email confirmation link", async () => {
    // 256 random bits; the link carries it after "#", so it never reaches a
    // server log or another site's Referer.
    const token = randomBytes(32).toString("base64url");
    await createEmailVerification({ userId: user.id, email: user.email, tokenHash: tokenHashOf(token), hours: VERIFY_LINK_HOURS });
    const link = `${FRONTEND_ORIGIN}/verify-email#${token}`;
    await send.send({ to: user.email, ...emailVerificationEmail({ link, hours: VERIFY_LINK_HOURS }) });
  });
  return true;
};

// Opens a confirmation link: once, before it expires, and only for the
// address it was sent to. It does not sign in.
router.post("/api/auth/verify-email", limitRequests(LIMITS.verifyLink), async (req, res) => {
  const input = validInput(res, emailVerificationSchema, req.body);
  if (!input) return;
  try {
    const userId = await redeemEmailVerification(tokenHashOf(input.token));
    if (!userId) {
      return res.status(410).json({
        error: "This link has expired or has been used. Sign in to send yourself a new one.",
        code: "LINK_GONE",
      });
    }
    res.json({ verified: true });
  } catch (error) {
    console.error("Confirming an email address failed:", errorForLog(error));
    res.status(500).json({ error: "Your email address could not be confirmed. Please try again." });
  }
});

// A new confirmation link for the signed-in account: a few an hour.
router.post("/api/auth/resend-verification", authenticate, async (req, res) => {
  if (req.user.email_verified_at) return res.json({ alreadyVerified: true });
  if (!providers.mailer) {
    return res.status(503).json({
      error: "We cannot send email right now. Please try again later or contact us.",
      code: "MAIL_OFF",
    });
  }
  try {
    // From this network address over all its accounts, then this account in
    // the hour and the day.
    const limits = [
      { bucket: "verify-email-ip", subject: limitSubjectOf(req.ip), limit: VERIFY_EMAILS_PER_ADDRESS_PER_HOUR, windowMinutes: 60 },
      { bucket: "verify-email-account", subject: String(req.user.id), limit: VERIFY_EMAILS_PER_ACCOUNT_PER_HOUR, windowMinutes: 60 },
      { bucket: "verify-email-account-day", subject: String(req.user.id), limit: VERIFY_EMAILS_PER_ACCOUNT_PER_DAY, windowMinutes: 24 * 60 },
    ];
    for (const limit of limits) {
      const slot = await takeRateLimitSlot(limit);
      if (!slot.allowed) {
        return sendTooMany(res, slot.retryAfterSeconds, {
          error: "We have already sent you several links. Please check your inbox and spam folder, or try again later.",
          code: "TOO_MANY_VERIFICATION_EMAILS",
        });
      }
    }
    if (!(await sendEmailConfirmation(req.user))) {
      return res.status(503).json({ error: "We cannot send email right now. Please try again later or contact us.", code: "MAIL_BUSY" });
    }
    res.status(202).json({
      message: `We are sending a new link to ${req.user.email}. It works once, for ${VERIFY_LINK_HOURS} hours. If it has not arrived in a few minutes, check your spam folder.`,
    });
  } catch (error) {
    console.error("Sending an email confirmation link failed:", errorForLog(error));
    res.status(500).json({ error: "The link could not be sent. Please try again." });
  }
});

// ───────────── A forgotten password (PLAN P5-3) ─────────────
// The guest asks for a link with their address; it goes only to the account
// that has that address, and the answer is the same whether there is one
// (it must not tell anyone who has an account). The link opens
// /reset-password#<token> on the site, where the guest chooses a new
// password. Like the confirmation link only the token's SHA-256 is kept.

const RESET_LINK_MINUTES = 30;
const RESET_REQUESTED = {
  message: `If an account uses that address, we are sending it a link to choose a new password. The link works once, for ${RESET_LINK_MINUTES} minutes. Nothing after a few minutes? Check your spam folder.`,
};
const RESET_LINK_GONE = {
  error: "This link has expired or has been used. Ask for a new one.",
  code: "LINK_GONE",
};

// Why a reset link was not sent, in the server log at most every 10 minutes
// for each reason (the guest hears the same as always).
const resetHeldBackLoggedAt = new Map();
const logResetHeldBack = (reason, message) => {
  if (Date.now() - (resetHeldBackLoggedAt.get(reason) ?? 0) < 10 * 60 * 1000) return;
  resetHeldBackLoggedAt.set(reason, Date.now());
  console.warn(`[mail] password reset link not sent: ${message}`);
};

// Emails the account at `email`, if there is one, a reset link. Run after the
// answer, so the answer takes as long whether or not there is an account.
// A few an hour to an account from one network address, more from all of
// them, and a ceiling for the whole site (lib/rateLimits.js).
const sendPasswordReset = async (send, email, from) => {
  const user = await getUserByEmail(email);
  if (!user) return;
  const account = String(user.id);
  const fromHere = await takeRateLimitSlot({ ...PASSWORD_RESET_ACCOUNT_ADDRESS, subject: `${account}:${from}` });
  if (!fromHere.allowed) {
    return logResetHeldBack("account-address", `${PASSWORD_RESET_ACCOUNT_ADDRESS.limit} were asked for account ${account} from one network address in the last hour.`);
  }
  const forAccount = await takeRateLimitSlot({ ...PASSWORD_RESET_ACCOUNT, subject: account });
  if (!forAccount.allowed) {
    return logResetHeldBack("account", `${PASSWORD_RESET_ACCOUNT.limit} went to account ${account} in the last hour.`);
  }
  const forSite = await takeRateLimitSlot({ ...PASSWORD_RESET_ALL, subject: "all" });
  if (!forSite.allowed) {
    return logResetHeldBack("site", `${PASSWORD_RESET_ALL.limit} went out in the last hour, more than forgotten passwords need.`);
  }
  // 256 random bits, after "#": never in a server log or another site's Referer.
  const token = randomBytes(32).toString("base64url");
  await createPasswordReset({ userId: user.id, email: user.email, tokenHash: tokenHashOf(token), minutes: RESET_LINK_MINUTES });
  const link = `${FRONTEND_ORIGIN}/reset-password#${token}`;
  await send.send({ to: user.email, ...passwordResetEmail({ link, minutes: RESET_LINK_MINUTES }) });
};

router.post("/api/auth/password-reset/request", limitRequests(LIMITS.passwordResetRequest), async (req, res) => {
  const input = validInput(res, passwordResetRequestSchema, req.body);
  if (!input) return;
  const send = providers.mailer;
  if (!send) {
    return res.status(503).json({
      error: "We cannot send email right now. Please try again later or contact us.",
      code: "MAIL_OFF",
    });
  }
  const from = limitSubjectOf(req.ip);
  afterAnswering("a password reset link", () => sendPasswordReset(send, input.email, from));
  res.status(202).json(RESET_REQUESTED);
});

// Uses a reset link: the new password must meet the rules (lib/passwords.js;
// a host's at least 12 characters), and is set once. Every sign-in made before
// it ends, the address the link went to counts as confirmed, and this browser
// is signed in.
router.post("/api/auth/password-reset", limitRequests(LIMITS.resetLink), async (req, res) => {
  const input = validInput(res, passwordResetSchema, req.body);
  if (!input) return;
  try {
    const tokenHash = tokenHashOf(input.token);
    const account = await passwordResetAccount(tokenHash);
    if (!account) return res.status(410).json(RESET_LINK_GONE);
    const minLength = ["host", "admin"].includes(account.role) ? HOST_PASSWORD_MIN : PASSWORD_MIN;
    const weak = passwordProblem(input.password, { email: account.email, minLength });
    if (weak) return res.status(400).json({ error: weak, code: "WEAK_PASSWORD" });
    const passwordHash = await bcrypt.hash(input.password, SALT_ROUNDS);
    const user = await redeemPasswordReset({ tokenHash, passwordHash });
    if (!user) return res.status(410).json(RESET_LINK_GONE);
    res.json({ user: accountView(user), token: createToken(user) });
  } catch (error) {
    console.error("Resetting a password failed:", errorForLog(error));
    res.status(500).json({ error: "Your password could not be changed. Please try again." });
  }
});

export default router;
