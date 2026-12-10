// Secrets the server must not run without (PLAN P0-3). Pure functions over an
// env object, so they can be tested without booting the server.

// Values published in this repository: the old fallback in server.js and the
// .env.example placeholder. Anyone who has seen the code could sign a login
// token for any user, host accounts included, with one of these.
const PUBLISHED_JWT_SECRETS = new Set([
  "supersecretjwtkey",
  "change_this_to_a_long_random_secret",
]);

export const requireJwtSecret = (env) => {
  const secret = typeof env.JWT_SECRET === "string" ? env.JWT_SECRET.trim() : "";
  if (!secret) {
    throw new Error(
      "JWT_SECRET is not set. Put a long random value in .env (see .env.example); the server will not sign login tokens with a default.",
    );
  }
  if (PUBLISHED_JWT_SECRETS.has(secret)) {
    throw new Error(
      "JWT_SECRET is a placeholder published in this repository. Replace it in .env with a long random value.",
    );
  }
  return env.JWT_SECRET;
};
