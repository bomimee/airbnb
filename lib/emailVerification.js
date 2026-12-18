// Confirming a guest's email address (PLAN P4-7, #87). A guest confirms the
// address on their account by opening a link sent to it, before they can hold
// dates: booking emails and the emailed booking link (P4-2) go to that address.

// How long an emailed confirmation link works.
export const VERIFY_LINK_HOURS = 24;

// New links a signed-in guest can ask for (the one sent at sign-up is not
// counted): a few an hour and a day for an account, and from one network
// address over all its accounts, so accounts made to send email cannot send
// much each.
export const VERIFY_EMAILS_PER_ACCOUNT_PER_HOUR = 3;
export const VERIFY_EMAILS_PER_ACCOUNT_PER_DAY = 5;
export const VERIFY_EMAILS_PER_ADDRESS_PER_HOUR = 10;

// Confirmation emails of all kinds the site sends in an hour, far more than
// its real sign-ups need. Past it they stop and the server log says so:
// someone is using sign-up to send email, which would get the mail account
// suspended and stop every email (and so every new booking).
export const VERIFY_EMAILS_ALL_PER_HOUR = 200;

// True when Google's claims about a Google account (from its id token) say
// Google verified `email`, the account's address here. Google gives
// email_verified as a boolean or as the string "true".
export const googleConfirmsEmail = (claims, email) => {
  if (!claims || typeof claims.email !== "string" || typeof email !== "string") return false;
  const verified = claims.email_verified === true || claims.email_verified === "true";
  return verified && claims.email.trim().toLowerCase() === email.trim().toLowerCase();
};

// Whether signing in with Google confirms this account's address: Google
// verified it, and the account is the Google account's own (found by its
// Google id, or made without a password). Not a password account found only
// by its address: whoever made it may not own the address (linking it at all
// is PLAN P5-1).
export const googleSignInConfirms = (claims, user, { foundByGoogleId }) =>
  Boolean(user) &&
  !user.email_verified_at &&
  (foundByGoogleId || !user.password_hash) &&
  googleConfirmsEmail(claims, user.email);
