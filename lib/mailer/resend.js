// Email through Resend's API (PLAN P4-2). A mailer is { provider, send(mail) }
// where mail is { to, subject, text, html, idempotencyKey? }; send throws when
// the email was not accepted. `idempotencyKey` (P4-3): Resend sends an email
// once for a key, for 24 hours, so a retry of one it took is not a second
// email. Tests use ./fake.js; dev:local uses ./log.js.
import { mailSettings } from "./config.js";
import { createLogMailer } from "./log.js";
import { hideEmailAddresses } from "../redact.js";

export const createResendMailer = ({ apiKey, from, fetchImpl = globalThis.fetch, timeoutMs = 10000 }) => ({
  provider: "resend",
  send: async ({ to, subject, text, html, idempotencyKey }) => {
    const response = await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: JSON.stringify({ from, to: [to], subject, text, html }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      // Its answer may name who the email was for (#169): taken out before
      // the cut to 300 characters, so that no piece of an address is left at
      // it, from the first 2000 (an error page may be long).
      const detail = hideEmailAddresses((await response.text().catch(() => "")).slice(0, 2000)).slice(0, 300);
      throw new Error(`Resend refused the email (HTTP ${response.status}): ${detail}`);
    }
    const body = await response.json().catch(() => ({}));
    return { id: body.id ?? null };
  },
});

// The mailer the environment configures, or null when email is off.
export const mailerFromEnv = (env) => {
  const settings = mailSettings(env);
  if (!settings.enabled) return null;
  return settings.provider === "log" ? createLogMailer() : createResendMailer(settings);
};
