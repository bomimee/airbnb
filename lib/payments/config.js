// Which payment provider the server may use, read from the environment
// (PLAN P3-3). Pure functions, so the rules are tested without starting
// anything or calling a provider.

// Every payment secret the app knows about. Tests and dev:local blank them.
export const PAYMENT_KEY_NAMES = [
  "PAYPAL_ENV",
  "PAYPAL_CLIENT_ID",
  "PAYPAL_CLIENT_SECRET",
  "PAYPAL_WEBHOOK_ID",
  "XENDIT_SECRET_KEY",
  "XENDIT_WEBHOOK_TOKEN",
];

const value = (env, name) => (typeof env[name] === "string" ? env[name].trim() : "");

// PayPal settings, or { enabled: false, problem } when PayPal cannot be used.
// PAYPAL_ENV must say sandbox or live: the server never guesses which money it
// is handling. Live payments also need the webhook id: a capture PayPal is
// still processing, or one whose answer was lost, is settled by its webhook.
// The sandbox runs without it (a local server cannot receive webhooks).
export const paypalSettings = (env) => {
  const clientId = value(env, "PAYPAL_CLIENT_ID");
  const clientSecret = value(env, "PAYPAL_CLIENT_SECRET");
  if (!clientId || !clientSecret) {
    return { enabled: false, problem: "PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET are not both set" };
  }
  const mode = value(env, "PAYPAL_ENV");
  if (mode !== "sandbox" && mode !== "live") {
    return { enabled: false, problem: "PAYPAL_ENV must be sandbox or live" };
  }
  const webhookId = value(env, "PAYPAL_WEBHOOK_ID") || null;
  if (mode === "live" && !webhookId) {
    return { enabled: false, problem: "PAYPAL_WEBHOOK_ID is required for live payments" };
  }
  return { enabled: true, mode, clientId, clientSecret, webhookId };
};

// What scripts/harness/dev-local.mjs sets before it loads the server (#31).
// By default every payment key from .env is blanked, so a local server never
// holds payment credentials. With --paypal-sandbox only the PayPal sandbox
// keys are kept; live PayPal keys are refused even then. Returns the variables
// to overwrite and a line to print (never a secret); throws when refused.
export const devLocalPaymentEnv = (env, { paypalSandbox = false } = {}) => {
  const blank = (names) => Object.fromEntries(names.map((name) => [name, ""]));
  if (!paypalSandbox) {
    return {
      overrides: blank(PAYMENT_KEY_NAMES),
      notice: "payments off; run `npm run dev:local:paypal` to use the PayPal sandbox keys in .env",
    };
  }
  const paypal = paypalSettings(env);
  if (!paypal.enabled) throw new Error(`--paypal-sandbox: ${paypal.problem}`);
  if (paypal.mode !== "sandbox") {
    throw new Error("--paypal-sandbox: PAYPAL_ENV is not sandbox. dev:local never runs with live PayPal keys.");
  }
  return {
    overrides: blank(PAYMENT_KEY_NAMES.filter((name) => !name.startsWith("PAYPAL_"))),
    notice: `PayPal sandbox on (webhook id ${paypal.webhookId ? "set" : "not set: webhooks cannot be verified"})`,
  };
};
