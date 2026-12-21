// The server's settings from the environment (.env, read here first: every
// module that reads process.env when it loads imports this one before).
import dotenv from "dotenv";
import { corsOriginsFrom } from "../lib/corsOrigins.js";
import { googleStateCookieOptions } from "../lib/googleSignIn.js";
import { requireJwtSecret } from "../lib/secrets.js";

dotenv.config();

export const PORT = process.env.PORT || 4000;
// The sites whose pages may call the API (PLAN P5-2). Throws at import on a
// value that is not a list of origins, so the server never boots open to all.
export const CORS_ORIGINS = corsOriginsFrom(process.env.CORS_ORIGIN);
export const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN || "http://localhost:5173";
// Throws at import, so the server never boots without a real secret.
export const JWT_SECRET = requireJwtSecret(process.env);
export const SALT_ROUNDS = 10;
export const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
export const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
// Where Google sends the guest back: this server's /auth/google/callback, as
// registered with Google (PLAN P5-1).
export const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || `http://localhost:${PORT}/auth/google/callback`;
export const GOOGLE_STATE_COOKIE_OPTIONS = googleStateCookieOptions(GOOGLE_REDIRECT_URI);
