// Reading requests: input checked with lib/validation.js, and limits per
// network address (lib/rateLimits.js, P1-8, P5-2; lib/limitMemory.js, P6-1).
import { takeRateLimitSlot } from "../db.js";
import { limitSubjectOf } from "../lib/clientAddress.js";
import { createLimitMemory } from "../lib/limitMemory.js";
import { LIMITS, TOO_MANY_REQUESTS } from "../lib/rateLimits.js";
import { checkInput, villaParamSchema } from "../lib/validation.js";

// Validates `input` with a schema from lib/validation.js (PLAN P1-5). Returns
// the parsed data, or answers 400 with the first problem and returns null.
export const validInput = (res, schema, input) => {
  const { data, error } = checkInput(schema, input);
  if (error) {
    res.status(400).json({ error });
    return null;
  }
  return data;
};

// Every route with a :villaId checks its format first (router.param in each
// router), so a malformed id (a NUL byte used to be a database error, #38) is
// a 400 and never reaches a query.
export const villaIdParam = (req, res, next, villaId) => {
  if (validInput(res, villaParamSchema, { villaId })) next();
};

// A 429 with Retry-After, in seconds.
export const sendTooMany = (res, retryAfterSeconds, body) => {
  res.set("Retry-After", String(retryAfterSeconds));
  return res.status(429).json({ ...body, retryAfterSeconds });
};

// A request of this one's network address against a limit (lib/rateLimits.js,
// P1-8, P5-2): { allowed, id } or { allowed: false, retryAfterSeconds }, or
// { allowed: false, busy: true } when `waitCap` is set and that many requests
// of the address already wait for the database on this limit (#98). A refusal
// the database gave is remembered (lib/limitMemory.js), so the requests after
// it are refused without asking the database again.
const limitMemory = createLimitMemory();
let unknownAddressLogged = false;
const takeAddressSlot = async (req, rule, { waitCap = false } = {}) => {
  const subject = limitSubjectOf(req.ip);
  if (subject === "unknown" && !unknownAddressLogged) {
    unknownAddressLogged = true;
    console.warn("[proxy] A guest's address could not be read; such guests share one limit. Check TRUST_PROXY and the proxy's X-Forwarded-For.");
  }
  const key = `${rule.bucket}:${subject}`;
  const remembered = limitMemory.refusedFor(key);
  if (remembered) return { allowed: false, retryAfterSeconds: remembered };
  if (waitCap && !limitMemory.enter(key)) return { allowed: false, busy: true };
  try {
    const slot = await takeRateLimitSlot({ ...rule, subject });
    if (!slot.allowed) limitMemory.rememberRefusal(key, slot.retryAfterSeconds);
    return slot;
  } finally {
    if (waitCap) limitMemory.leave(key);
  }
};

// Middleware: past `rule`'s limit for this address, `refuse` answers (a 429
// in JSON unless the route is one a browser opens) with Retry-After set. The
// slot taken is kept in res.locals, for a route that gives it back. With
// `waitCap`, a request past the few of its address already waiting for the
// count is told to come back in a second (#98): a 503 in JSON, or the route's
// own `refuse`.
const tooManyJson = (req, res, retryAfterSeconds) =>
  sendTooMany(res, retryAfterSeconds, { error: TOO_MANY_REQUESTS, code: "TOO_MANY_REQUESTS" });
const SERVER_BUSY = { error: "The server is busy. Please try again in a moment." };
export const limitRequests = (rule, refuse = tooManyJson, { waitCap = true } = {}) => async (req, res, next) => {
  try {
    const slot = await takeAddressSlot(req, rule, { waitCap });
    if (slot.allowed) {
      res.locals.limitSlotId = slot.id;
      return next();
    }
    if (slot.busy) {
      res.set("Retry-After", "1");
      return refuse === tooManyJson ? res.status(503).json(SERVER_BUSY) : refuse(req, res, 1);
    }
    res.set("Retry-After", String(slot.retryAfterSeconds));
    return refuse(req, res, slot.retryAfterSeconds);
  } catch (error) {
    console.error(`[limits] ${rule.bucket} could not be counted:`, error.message);
    return res.status(503).json(SERVER_BUSY);
  }
};

// One account created from this request's address (P1-8). Taken just before
// the account is made, so a refused or mistaken sign-up uses no slot:
// { slotId } when allowed (given back if the account was not made after all,
// #178), else { refusedFor }, the seconds until it would be.
export const takeSignupSlot = async (req) => {
  const slot = await takeAddressSlot(req, LIMITS.signup);
  return slot.allowed ? { slotId: slot.id, refusedFor: null } : { slotId: null, refusedFor: slot.retryAfterSeconds };
};
export const TOO_MANY_SIGNUPS = "Too many accounts were created from your network in the last hour. Please try again later.";
