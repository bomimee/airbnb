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
  // Password tries. Per address only: a limit per account would let anyone
  // lock the host out of their own account by guessing on purpose.
  login: { bucket: "login-ip", limit: 20, windowMinutes: 15 },
  // Starting Google sign-in and coming back from Google (each sign-in counts
  // twice), and trading its one-time code.
  googleSignIn: { bucket: "google-sign-in-ip", limit: 60, windowMinutes: 15 },
  googleExchange: { bucket: "google-exchange-ip", limit: 30, windowMinutes: 15 },
  // Emailed links: confirming an address (P4-7), opening a booking (P4-2).
  verifyLink: { bucket: "verify-link-ip", limit: 30, windowMinutes: 60 },
  bookingLink: { bucket: "booking-link-ip", limit: 30, windowMinutes: 60 },
  // The calendar other sites read (P1-7, #57). Airbnb and Booking.com read it
  // every few minutes at most, from a few addresses.
  calendarExport: { bucket: "ical-export-ip", limit: 120, windowMinutes: 60 },
};

export const TOO_MANY_REQUESTS = "Too many requests from your network. Please wait a few minutes and try again.";
