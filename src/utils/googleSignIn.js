// Signing in with Google in the browser (PLAN P5-1). The sign-in starts with a
// secret this browser keeps (its SHA-256 goes to the server) and ends on
// /signin/google#code=... with a one-time code, which only that secret trades
// for the sign-in token. The token never goes in an address.
import { apiUrl } from "../api/client";

export const googleSignInPath = "/signin/google";

// What the sign-in popup posts to the tab that opened it: { type, code } or
// { type, error }.
export const GOOGLE_RESULT_MESSAGE = "sentilow:google-sign-in";

// localStorage, not sessionStorage: the popup can trade the code itself when it
// cannot reach the tab that opened it.
const VERIFIER_KEY = "sentilow_google_verifier";

const base64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");

// Where to send the browser to sign in with Google. Keeps a new secret here.
export const googleSignInUrl = async () => {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  localStorage.setItem(VERIFIER_KEY, verifier);
  return apiUrl(`/auth/google?challenge=${challenge}`);
};

// The secret of the sign-in under way, taken out (a code is traded once).
export const takeGoogleVerifier = () => {
  const verifier = localStorage.getItem(VERIFIER_KEY);
  localStorage.removeItem(VERIFIER_KEY);
  return verifier;
};

// True when this window was opened by a page of this same site (the sign-in
// popup). Reading another origin's location throws, which means "no".
export const openerOnThisSite = () => {
  try {
    return Boolean(window.opener && !window.opener.closed && window.opener.location.origin === window.location.origin);
  } catch {
    return false;
  }
};

// What to tell the guest when a Google sign-in did not finish, by the code the
// server gave.
const GOOGLE_SIGN_IN_MESSAGES = {
  GOOGLE_STATE: "That Google sign-in was not started in this browser, or it took too long. Please try again.",
  GOOGLE_CANCELLED: "Google sign-in was cancelled.",
  GOOGLE_EMAIL_UNVERIFIED:
    "Google has not confirmed the email address of this Google account, so it cannot be used to sign in. Please sign up with your email address instead.",
  GOOGLE_PASSWORD_ACCOUNT:
    "An account with this email address already exists and uses a password. Please sign in with your email and password.",
  GOOGLE_OTHER_ACCOUNT:
    "Your account here is connected to a different Google account. Please sign in with that Google account.",
  TOO_MANY_SIGNUPS: "Too many accounts were created from your network in the last hour. Please try again later.",
  TOO_MANY_REQUESTS: "Too many sign-in attempts from your network. Please wait a few minutes and try again.",
  GOOGLE_CODE_INVALID: "This sign-in has expired or was already used. Please sign in with Google again.",
  GOOGLE_FAILED: "Google sign-in did not work. Please try again.",
};
export const googleSignInMessage = (code) => GOOGLE_SIGN_IN_MESSAGES[code] || GOOGLE_SIGN_IN_MESSAGES.GOOGLE_FAILED;
