// PayPal's webhook (PLAN P3-3). Its own router, mounted before the JSON body
// parser: the signature covers the raw body.
import express from "express";
import { handleWebhookEvent } from "../lib/payments/checkout.js";
import { errorForLog } from "../lib/redact.js";
import { deliverEmailsSoon } from "../services/afterAnswering.js";
import { finishBeforeExit } from "../services/inFlight.js";
import { providers } from "../services/providers.js";

const router = express.Router();

const parseJsonOrNull = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

// PayPal webhooks (PLAN P3-3). The signature covers the raw body, so this route
// has its own parser and comes before express.json. Express matches it in any
// letter case and with a trailing slash, and every variant arrives here: no
// path comparison decides whether a body is verified (#29).
//   503  PayPal or PAYPAL_WEBHOOK_ID not configured, or PayPal could not be
//        asked: PayPal retries (#30)
//   400  not a JSON object    401  signature not confirmed by PayPal
//   500  handling failed: PayPal retries; a handled event is stored once
router.post("/api/webhooks/paypal", express.raw({ type: () => true, limit: "1mb" }), finishBeforeExit(async (req, res) => {
  const adapter = providers.paymentAdapter;
  if (!adapter || !adapter.canVerifyWebhooks) {
    console.error("[payments] PayPal webhook received, but PayPal or PAYPAL_WEBHOOK_ID is not configured");
    return res.status(503).json({ error: "Payments are not configured" });
  }
  const rawBody = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
  const event = parseJsonOrNull(rawBody);
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    return res.status(400).json({ error: "Invalid webhook body" });
  }
  let verified;
  try {
    verified = await adapter.verifyWebhook({ headers: req.headers, rawBody });
  } catch (error) {
    console.error("[payments] could not verify a PayPal webhook:", error.message);
    return res.status(503).json({ error: "Could not verify the webhook" });
  }
  if (!verified) {
    return res.status(401).json({ error: "Invalid webhook signature" });
  }
  try {
    const outcome = await handleWebhookEvent(adapter, event);
    res.json({ received: true, outcome });
    deliverEmailsSoon();
  } catch (error) {
    console.error("[payments] PayPal webhook handling failed:", errorForLog(error));
    res.status(500).json({ error: "Webhook handling failed" });
  }
}));


export default router;
