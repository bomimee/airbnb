// Making the host's account (PLAN P5-3): `npm run create-host` runs this
// against the database in DATABASE_URL (scripts/create-host.mjs). The site's
// sign-up makes guest accounts only.
//
// db.js is loaded inside the functions, not at the top: importing this file
// (as the tests do for the argument reader) opens no database connection.
import bcrypt from "bcrypt";
import { z } from "zod";
import { HOST_PASSWORD_MIN, passwordProblem } from "./passwords.js";

const SALT_ROUNDS = 10;

export class HostAccountError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "HostAccountError";
    this.code = code;
  }
}

const hostInput = z.object({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  name: z.string().trim().min(1).max(255),
});

// --email <address> [--name <name>] [--promote], also as --email=<address>.
// The password is never an argument (it would stay in the shell's history):
// the script asks for it.
export const parseCreateHostArgs = (argv) => {
  const options = { email: null, name: null, promote: false };
  for (let i = 0; i < argv.length; i += 1) {
    const [flag, inline] = argv[i].split(/=(.*)/s);
    const value = () => {
      const next = inline ?? argv[(i += 1)];
      if (next === undefined || next.startsWith("--")) throw new Error(`${flag} needs a value`);
      return next;
    };
    if (flag === "--email") options.email = value();
    else if (flag === "--name") options.name = value();
    else if (flag === "--promote") options.promote = true;
    else if (flag === "--password") throw new Error("--password is not taken: the script asks for the password, so it stays out of the shell's history");
    else throw new Error(`Unknown option ${argv[i]}`);
  }
  if (!options.email) throw new Error("--email <address> is required");
  if (!options.promote && !options.name) throw new Error("--name <name> is required for a new host account");
  return options;
};

// A new host account: its address confirmed (the owner makes it for
// themselves) and a password of at least HOST_PASSWORD_MIN characters.
export const createHostAccount = async ({ email, name, password }) => {
  const input = hostInput.safeParse({ email, name });
  if (!input.success) throw new HostAccountError("Give a plain email address and a name.", "BAD_INPUT");
  const problem = passwordProblem(password, { email: input.data.email, minLength: HOST_PASSWORD_MIN });
  if (problem) throw new HostAccountError(problem, "WEAK_PASSWORD");
  const { createHostUser } = await import("../db.js");
  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
  const user = await createHostUser({ name: input.data.name, email: input.data.email, passwordHash });
  if (!user) {
    throw new HostAccountError(
      `An account already uses ${input.data.email}. To make it a host, run the script again with --promote: you choose a new password for it, and every other sign-in to it ends.`,
      "ACCOUNT_EXISTS",
    );
  }
  return user;
};

// Makes an existing guest account a host, with a new password of at least
// HOST_PASSWORD_MIN characters; every sign-in made before ends. Whoever chose
// the old password (a guest's 8 characters, or someone who signed up with the
// owner's address before the owner did) cannot sign in as the host. Only an
// account whose address was confirmed by its emailed link.
export const promoteToHost = async ({ email, password }) => {
  const address = hostInput.shape.email.safeParse(email);
  if (!address.success) throw new HostAccountError("Give a plain email address.", "BAD_INPUT");
  const problem = passwordProblem(password, { email: address.data, minLength: HOST_PASSWORD_MIN });
  if (problem) throw new HostAccountError(problem, "WEAK_PASSWORD");
  const { promoteUserToHost } = await import("../db.js");
  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
  const outcome = await promoteUserToHost({ email: address.data, passwordHash });
  if (!outcome) throw new HostAccountError(`No account uses ${address.data}.`, "NO_ACCOUNT");
  if (outcome.unconfirmed) {
    throw new HostAccountError(
      `The account at ${address.data} never confirmed its address, so anyone could have made it. On the site, use "Forgot your password?" with this address (the emailed link confirms it), then run --promote again.`,
      "NOT_CONFIRMED",
    );
  }
  if (!outcome.user) throw new HostAccountError(`${address.data} is already a ${outcome.role}.`, "ALREADY_HOST");
  return outcome.user;
};
