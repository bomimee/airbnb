// Which mail provider the server may use, read from the environment (PLAN
// P4-2). Pure functions, so the rules are tested without sending anything.

// Every mail setting the app knows about. Tests blank them; dev:local sets the
// console mailer.
export const MAIL_KEY_NAMES = ["MAIL_PROVIDER", "RESEND_API_KEY", "MAIL_FROM"];

const value = (env, name) => (typeof env[name] === "string" ? env[name].trim() : "");

// The mail settings, or { enabled: false, problem } when no email can be sent.
//   resend  Resend's API (RESEND_API_KEY) from MAIL_FROM, e.g.
//           "Sentilow <stay@your-domain>" on a domain verified at Resend.
//           MAIL_PROVIDER may be left out when RESEND_API_KEY is set.
//   log     prints each email to the server's console instead: for local
//           development only, since an email may carry a sign-in link. Refused
//           when NODE_ENV is production.
export const mailSettings = (env) => {
  const provider = value(env, "MAIL_PROVIDER") || (value(env, "RESEND_API_KEY") ? "resend" : "");
  if (!provider) return { enabled: false, problem: "no mail provider is set (MAIL_PROVIDER, RESEND_API_KEY)" };
  if (provider === "log") {
    if (value(env, "NODE_ENV") === "production") {
      return { enabled: false, problem: "MAIL_PROVIDER=log prints emails to the console and is not used in production" };
    }
    return { enabled: true, provider: "log" };
  }
  if (provider === "resend") {
    const apiKey = value(env, "RESEND_API_KEY");
    const from = value(env, "MAIL_FROM");
    if (!apiKey || !from) return { enabled: false, problem: "Resend needs RESEND_API_KEY and MAIL_FROM" };
    // .env.example's sender (a reserved .example domain) would have every
    // email refused while guests are told it was sent.
    if (/\.example>?$/i.test(from)) return { enabled: false, problem: "MAIL_FROM is still the example address" };
    return { enabled: true, provider: "resend", apiKey, from };
  }
  return { enabled: false, problem: `MAIL_PROVIDER must be resend or log, not "${provider}"` };
};

// What scripts/harness/dev-local.mjs sets before it loads the server: emails
// are printed to its console, never sent, whatever .env holds.
export const devLocalMailEnv = () => ({
  overrides: { MAIL_PROVIDER: "log", RESEND_API_KEY: "", MAIL_FROM: "" },
  notice: "emails are printed to this console, not sent",
});
