// PLAN P3-3 / #31: which payment keys a server may hold.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PAYMENT_KEY_NAMES, devLocalPaymentEnv, paypalSettings } from "../lib/payments/config.js";

const sandbox = {
  PAYPAL_ENV: "sandbox",
  PAYPAL_CLIENT_ID: "sandbox-client-id",
  PAYPAL_CLIENT_SECRET: "sandbox-secret-value",
  PAYPAL_WEBHOOK_ID: "WH-123",
  XENDIT_SECRET_KEY: "xnd_development_abc",
  XENDIT_WEBHOOK_TOKEN: "xendit-token",
};

test("PayPal is on only with a client id, a secret and PAYPAL_ENV of sandbox or live", () => {
  assert.deepEqual(paypalSettings(sandbox), {
    enabled: true,
    mode: "sandbox",
    clientId: "sandbox-client-id",
    clientSecret: "sandbox-secret-value",
    webhookId: "WH-123",
  });
  assert.equal(paypalSettings({ ...sandbox, PAYPAL_ENV: "live" }).mode, "live");
  assert.equal(paypalSettings({ ...sandbox, PAYPAL_WEBHOOK_ID: "" }).webhookId, null, "the sandbox runs without webhooks");
  // Live money is never taken without the webhooks that settle pending captures.
  assert.deepEqual(paypalSettings({ ...sandbox, PAYPAL_ENV: "live", PAYPAL_WEBHOOK_ID: " " }), {
    enabled: false,
    problem: "PAYPAL_WEBHOOK_ID is required for live payments",
  });
  for (const env of [
    {},
    { ...sandbox, PAYPAL_CLIENT_ID: "" },
    { ...sandbox, PAYPAL_CLIENT_SECRET: "   " },
    { ...sandbox, PAYPAL_ENV: "" },
    { ...sandbox, PAYPAL_ENV: "production" },
    { ...sandbox, PAYPAL_ENV: undefined },
  ]) {
    const settings = paypalSettings(env);
    assert.equal(settings.enabled, false, JSON.stringify(env));
    assert.ok(settings.problem);
  }
});

test("dev:local blanks every payment key unless asked for the PayPal sandbox", () => {
  const { overrides, notice } = devLocalPaymentEnv(sandbox);
  assert.deepEqual(Object.keys(overrides).sort(), [...PAYMENT_KEY_NAMES].sort());
  assert.ok(Object.values(overrides).every((v) => v === ""));
  assert.match(notice, /payments off/);
});

test("dev:local --paypal-sandbox keeps only the PayPal sandbox keys, and refuses live keys", () => {
  const { overrides, notice } = devLocalPaymentEnv(sandbox, { paypalSandbox: true });
  assert.deepEqual(overrides, { XENDIT_SECRET_KEY: "", XENDIT_WEBHOOK_TOKEN: "" });
  assert.match(notice, /PayPal sandbox on/);
  const secrets = Object.entries(sandbox).filter(([name]) => name !== "PAYPAL_ENV").map(([, secret]) => secret);
  for (const secret of secrets) assert.ok(!notice.includes(secret), "the notice prints no key");

  assert.throws(() => devLocalPaymentEnv({ ...sandbox, PAYPAL_ENV: "live" }, { paypalSandbox: true }), /never runs with live/);
  assert.throws(() => devLocalPaymentEnv({ ...sandbox, PAYPAL_CLIENT_SECRET: "" }, { paypalSandbox: true }), /--paypal-sandbox/);
  assert.match(devLocalPaymentEnv({ ...sandbox, PAYPAL_WEBHOOK_ID: "" }, { paypalSandbox: true }).notice, /webhook id not set/);
});
