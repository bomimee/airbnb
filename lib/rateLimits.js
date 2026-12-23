// Request limits per network address (PLAN P5-2). Like the sign-up and hold
// limits before them (P1-8), they are counted in the database
// (rate_limit_events, db.js takeRateLimitSlot), so they hold across restarts
// and instances; an address is read as limitSubjectOf does (an IPv6 /64 network
// is one address). Each rule is { bucket, limit, windowMinutes }: at most
// `limit` requests in any `windowMinutes`, then 429 with Retry-After.
import { MAX_SIGNUPS_PER_IP_PER_HOUR } from "./holds.js";

export const LIMITS = {
  // Accounts made from one address (P1-8): taken only when an account is made.
  signup: { bucket: "signup-ip", limit: MAX_SIGNUPS_PER_IP_PER_HOUR, windowMinutes: 60 },
  // Every sign-up attempt, made or not: a 409 says the address has an
  // account, so asking it must not be free (P5-2 review). Accounts made are
  // limited by signup above.
  register: { bucket: "register-ip", limit: 30, windowMinutes: 15 },
  // Wrong passwords (P5-3, #97: a sign-in that works gives its slot back, so
  // guests on one hotel network do not use up each other's tries; the slot is
  // taken before the password is checked, so tries sent all at once cannot
  // pass together). Past the limit every sign-in from the address waits, the
  // right password too. Per address only: a limit per account would let
  // anyone lock the host out of their own account by guessing on purpose
  // (HOST_SIGN_IN_ALERT instead).
  login: { bucket: "login-ip", limit: 20, windowMinutes: 15 },
  // Starting Google sign-in and coming back from Google (each sign-in counts
  // twice), and trading its one-time code.
  googleSignIn: { bucket: "google-sign-in-ip", limit: 60, windowMinutes: 15 },
  googleExchange: { bucket: "google-exchange-ip", limit: 30, windowMinutes: 15 },
  // Emailed links: confirming an address (P4-7), opening a booking (P4-2).
  verifyLink: { bucket: "verify-link-ip", limit: 30, windowMinutes: 60 },
  bookingLink: { bucket: "booking-link-ip", limit: 30, windowMinutes: 60 },
  // Asking for a password reset link (P5-3), and using one.
  passwordResetRequest: { bucket: "password-reset-ip", limit: 10, windowMinutes: 60 },
  resetLink: { bucket: "reset-link-ip", limit: 30, windowMinutes: 60 },
  // The calendar other sites read (P1-7, #57). Airbnb and Booking.com read it
  // every few minutes at most, from a few addresses.
  calendarExport: { bucket: "ical-export-ip", limit: 120, windowMinutes: 60 },
};

// Reset links sent in an hour (P5-3): to one account on the asking of one
// network address, to one account in all, and by the whole site (far more
// than forgotten passwords need). Per account and address, so someone asking
// for the host's address over and over does not use up the host's own
// requests from another network. Past any of them, a request is answered as
// usual but nothing is sent (the answer must not say whether there is an
// account); the server log says why.
export const PASSWORD_RESET_ACCOUNT_ADDRESS = { bucket: "password-reset-account-ip", limit: 3, windowMinutes: 60 };
export const PASSWORD_RESET_ACCOUNT = { bucket: "password-reset-account", limit: 10, windowMinutes: 60 };
export const PASSWORD_RESET_ALL = { bucket: "password-reset-all", limit: 200, windowMinutes: 60 };

// Wrong passwords for one host or admin account in an hour before the host is
// emailed (P5-3, #97), and how often: once an hour. Not a lock: the host can
// still sign in. Counted per account, from any address.
export const HOST_SIGN_IN_ALERT = { bucket: "login-fail-account", limit: 10, windowMinutes: 60 };
export const HOST_SIGN_IN_ALERT_EMAIL = { bucket: "login-alert-email", limit: 1, windowMinutes: 60 };

// PayPal orders one account starts (#151): each makes a payment row and a
// PayPal order. A guest paying needs one or two; far more than that in a
// quarter of an hour is no guest paying.
export const PAYPAL_ORDERS_ACCOUNT = { bucket: "paypal-order-account", limit: 20, windowMinutes: 15 };
export const TOO_MANY_ORDERS = "You have started many payments in a short time. Please wait a few minutes and try again.";

export const TOO_MANY_REQUESTS = "Too many requests from your network. Please wait a few minutes and try again.";
