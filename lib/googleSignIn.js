// Signing in with Google (PLAN P5-1). The pieces that decide, apart from HTTP
// and the database:
//   - `state`: the browser starts at /auth/google with a challenge (the SHA-256
//     of a secret it keeps). The server sends Google a state of a random value
//     and that challenge, and keeps the same state in an HttpOnly cookie. The
//     callback goes on only when Google's state is the cookie's: the sign-in was
//     started by this browser, not by a link someone else made.
//   - the callback hands the browser a one-time code (in the address's
//     fragment, never the sign-in token). The code is traded for the token only
//     with the browser's secret, so a code made for someone else's sign-in
//     cannot sign this browser in.
//   - which account a Google account signs in to (googleSignInDecision).
import { Buffer } from "node:buffer";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// The cookie holding the state while the guest is at Google, and how long it
// lasts.
export const GOOGLE_STATE_COOKIE = "sentilow_google_state";
export const GOOGLE_STATE_MINUTES = 10;
// How long the one-time code works. The browser trades it at once.
export const GOOGLE_SIGN_IN_CODE_SECONDS = 120;

// The state cookie's attributes. It goes only to /auth/google/* and comes back
// on Google's redirect (a top-level navigation, which SameSite=Lax allows);
// Secure when the callback is https. A cookie belongs to a host, so the API
// address the site opens /auth/google at (VITE_API_BASE_URL) must have the same
// host as GOOGLE_REDIRECT_URI, or every sign-in ends with GOOGLE_STATE.
export const googleStateCookieOptions = (redirectUri) => ({
  httpOnly: true,
  sameSite: "lax",
  secure: String(redirectUri).startsWith("https:"),
  path: "/auth/google",
});

// 32 random bytes as base64url: the state's random part, the one-time code,
// and the browser's secret.
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const CHALLENGE = /^[0-9a-f]{64}$/;
const STATE = /^[A-Za-z0-9_-]{43}\.([0-9a-f]{64})$/;

export const newSecret = () => randomBytes(32).toString("base64url");
export const isSecret = (value) => typeof value === "string" && SECRET.test(value);
export const sha256Hex = (text) => createHash("sha256").update(text).digest("hex");

// A new state carrying the browser's challenge, or null when the challenge is
// not one.
export const newGoogleState = (challenge) =>
  typeof challenge === "string" && CHALLENGE.test(challenge) ? `${newSecret()}.${challenge}` : null;

// The challenge a state carries, or null.
export const challengeOfState = (state) => {
  const match = typeof state === "string" ? STATE.exec(state) : null;
  return match ? match[1] : null;
};

// True when the state Google sent back is the one in this browser's cookie.
export const sameState = (fromGoogle, fromCookie) => {
  if (typeof fromGoogle !== "string" || !challengeOfState(fromCookie)) return false;
  const a = Buffer.from(fromGoogle);
  const b = Buffer.from(fromCookie);
  return a.length === b.length && timingSafeEqual(a, b);
};

// A cookie's value from a Cookie header, or null.
export const readCookie = (header, name) => {
  if (typeof header !== "string") return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
};

const GOOGLE_ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);

// Which account a Google account signs in to. `claims` is what Google says of
// the id token (tokeninfo); `byGoogleId` the account linked to this Google
// account, `byEmail` the account with its address (each a users row or null).
//   { user }               sign in to the account linked to this Google account
//   { user, link: true }   link the account with this address, then sign in
//   { create: true }       make a new account for this Google account
//   { refused: code }      do not sign in (the code says why)
// An address leads to an account only when Google says it verified the
// address, and never to an account with a password: whoever made it may not
// own the address, and would keep the password into the Google user's account.
// A confirmed address does not prove it either, since the owner of the address
// may have opened a confirmation link for an account someone else made.
export const googleSignInDecision = ({ claims, clientId, byGoogleId, byEmail }) => {
  if (!claims || typeof claims.sub !== "string" || !claims.sub) return { refused: "GOOGLE_FAILED" };
  if (!clientId || claims.aud !== clientId || !GOOGLE_ISSUERS.has(claims.iss)) return { refused: "GOOGLE_FAILED" };
  if (byGoogleId) return { user: byGoogleId };
  const verified = claims.email_verified === true || claims.email_verified === "true";
  if (!verified || typeof claims.email !== "string" || !claims.email) return { refused: "GOOGLE_EMAIL_UNVERIFIED" };
  if (!byEmail) return { create: true };
  if (byEmail.google_id) return { refused: "GOOGLE_OTHER_ACCOUNT" };
  if (byEmail.password_hash) return { refused: "GOOGLE_PASSWORD_ACCOUNT" };
  return { user: byEmail, link: true };
};
