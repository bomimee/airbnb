// Accounts and sign-in tokens (PLAN P5-1, P5-3): what the browser sees of an
// account, the token it signs in with, and the middleware that reads it.
import { isClosedAccountEmail } from "../lib/accountClose.js";
import jwt from "jsonwebtoken";
import { createHash } from "node:crypto";
import { getUserById } from "../db.js";
import { JWT_SECRET } from "./config.js";

// What is stored of an emailed link's token: its SHA-256, so the stored rows
// cannot be turned back into links.
export const tokenHashOf = (token) => createHash("sha256").update(token, "utf8").digest("hex");

// What a guest's own account looks like to the browser: never its password
// hash or Google id (PLAN P5-1).
export const accountView = (user) => ({
  id: user.id,
  email: user.email,
  name: user.name,
  role: user.role,
  email_verified_at: user.email_verified_at ?? null,
});

// A sign-in token carries the account's token_version (PLAN P5-3): a new
// password adds one, and every token made before it stops working. Tokens
// made before versions existed have none and count as 0.
export const createToken = (user) => {
  return jwt.sign({ userId: user.id, role: user.role, v: Number(user.token_version ?? 0) }, JWT_SECRET, {
    expiresIn: "7d",
  });
};
const tokenIsCurrent = (payload, user) => Number(payload.v ?? 0) === Number(user.token_version ?? 0);

export const authenticate = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Authorization required" });
  }

  const token = authHeader.replace("Bearer ", "");
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
  // A database that cannot answer is a 503, not a 401: a 401 tells the page
  // the token is no good, and it signs out (in every tab, P6-1).
  let user;
  try {
    user = await getUserById(payload.userId);
  } catch (error) {
    console.error("[auth] could not look up the signed-in account:", error.message);
    return res.status(503).json({ error: "The server is busy. Please try again in a moment." });
  }
  // A closed account (PLAN #131) is signed out, whatever token it has.
  if (!user || !tokenIsCurrent(payload, user) || isClosedAccountEmail(user.email)) {
    return res.status(401).json({ error: "Invalid token" });
  }
  req.user = user;
  next();
};

// The signed-in user's id on a public route, or null. A missing, malformed or
// expired token makes an anonymous request, never an error: these routes
// answer everyone. Used to show a guest their own holds as open (PLAN P1-6).
export const optionalViewerId = async (req) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  try {
    const payload = jwt.verify(authHeader.slice("Bearer ".length), JWT_SECRET);
    const user = await getUserById(payload.userId);
    return user && tokenIsCurrent(payload, user) && !isClosedAccountEmail(user.email) ? user.id : null;
  } catch {
    return null;
  }
};

export const requireRole = (...roles) => (req, res, next) => {
  if (!req.user || !roles.includes(req.user.role)) {
    return res.status(403).json({ error: "Host access required" });
  }
  next();
};

export const isHost = (user) => ["host", "admin"].includes(user.role);
