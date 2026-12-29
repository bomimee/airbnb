// What scripts/harness/guard.mjs looks for in a shell command, apart from the
// hook so tests check it (PLAN #125). They match the command as typed: a
// guardrail against accidents, not a security boundary.
//
// Each matches `node` whose script (its first argument after its flags,
// relative, absolute or quoted) is the one named, and `npm` with any flags
// followed by run/run-script and the script's name, quoted or not. Tools that
// merely take these files as arguments (eslint, git) are not matched.

// The launch reset (P6-3): deletes every booking, payment and guest account
// from the database in .env.
export const runsLaunchReset = (cmd) =>
  /\bnode(\.exe)?["']?\s+((--?[\w-]+(=\S+)?|(-r|--require|--import|--env-file|--loader)\s+\S+)\s+)*["']?([^\s"']*[\\/])?reset-for-launch\.mjs\b/.test(cmd) ||
  /\bnpm(\.cmd)?["']?\s([^|;&\n]*\s)?(run|run-script)\s+["']?reset-for-launch\b/.test(cmd);

// All use the DATABASE_URL in .env: the real server writes data on boot,
// `migrate` changes the schema, `create-host` adds a host account (P5-3),
// `move-photos` rewrites photo rows (P5-4), `close-account` makes a guest
// account anonymous (#131) and `copy-photos` reads the photos from it (#184).
export const touchesEnvDb = (cmd) =>
  /\bnode(\.exe)?["']?\s+((--?[\w-]+(=\S+)?|(-r|--require|--import|--env-file|--loader)\s+\S+)\s+)*["']?([^\s"']*[\\/])?(server\.js|migrate\.mjs|create-host\.mjs|move-photos-to-storage\.mjs|close-account\.mjs|copy-photos-to-local\.mjs)\b/.test(cmd) ||
  /\bnpm(\.cmd)?["']?\s([^|;&\n]*\s)?(run|run-script)\s+["']?(server|migrate|create-host|move-photos|close-account|copy-photos)\b/.test(cmd);
