// PayPal adapter (PLAN P3-3): Orders v2 to create and capture, Payments v2 to
// refund, Webhooks v1 to verify a webhook's signature. The server talks to
// PayPal only through these methods; tests use lib/payments/fake.js, which has
// the same methods and never touches the network.
//
// Field names follow developer.paypal.com (checked 2026-12-11). Where the docs
// did not show a response in full (the capture inside a capture response, the
// webhook resource), the parsing below accepts what the samples show and
// treats anything else as missing rather than guessing.
import { Buffer } from "node:buffer";
import { formatMinorUnits, toMinorUnits } from "./money.js";
import { paypalSettings } from "./config.js";

const BASE_URLS = {
  sandbox: "https://api-m.sandbox.paypal.com",
  live: "https://api-m.paypal.com",
};

// Issues that mean the buyer should pick another way to pay in the PayPal
// window (the JS SDK's actions.restart()); the order can still be captured.
const RESTART_ISSUES = new Set(["INSTRUMENT_DECLINED", "PAYER_ACTION_REQUIRED"]);
// Issues that mean PayPal refused this payment; no money moved.
const DECLINED_ISSUES = new Set([
  "PAYMENT_DENIED",
  "TRANSACTION_REFUSED",
  "PAYER_CANNOT_PAY",
  "PAYER_ACCOUNT_RESTRICTED",
  "PAYEE_BLOCKED_TRANSACTION",
  "COMPLIANCE_VIOLATION",
  "DECLINED_DUE_TO_RELATED_TXN",
]);

// An error from a payment provider. `kind` tells the caller what it may assume:
//   restart   the buyer can choose another payment method; nothing captured
//   declined  refused; nothing captured
//   rejected  any other answer from the provider (4xx): the request failed
//   unknown   no answer, or a server error: the request may or may not have
//             taken effect. Retry with the same request id, never a new one.
export class PaymentProviderError extends Error {
  constructor(message, { status = null, issue = null, debugId = null, kind = "unknown" } = {}) {
    super(message);
    this.name = "PaymentProviderError";
    this.status = status;
    this.issue = issue;
    this.debugId = debugId;
    this.kind = kind;
  }
}

const kindOf = (status, issue) => {
  if (RESTART_ISSUES.has(issue)) return "restart";
  if (DECLINED_ISSUES.has(issue)) return "declined";
  if (status && status >= 400 && status < 500 && status !== 429) return "rejected";
  return "unknown";
};

// { amountMinor, currency } of a PayPal amount object. amountMinor is null
// when the value is unreadable or in a currency we do not charge in, so it
// never equals an expected amount.
const amountOf = (amount) => {
  const currency = typeof amount?.currency_code === "string" ? amount.currency_code : null;
  try {
    return { amountMinor: currency ? toMinorUnits(amount.value, currency) : null, currency };
  } catch {
    return { amountMinor: null, currency };
  }
};

// PayPal's fee in a breakdown (PLAN P3-7), in minor units of `currency`: what
// it took on a capture (seller_receivable_breakdown) or gave back with a
// refund (seller_payable_breakdown). Its paypal_fee, or else gross less net.
// null when PayPal did not say, said it in another currency, or the numbers do
// not add up: the host then checks it in PayPal. (Read from the documented
// fields; the sandbox check in P3-7 confirms what PayPal actually sends.)
const feeOf = (breakdown, currency) => {
  if (!breakdown || typeof breakdown !== "object" || !currency) return null;
  if (breakdown.paypal_fee !== undefined) {
    const fee = amountOf(breakdown.paypal_fee);
    return fee.currency === currency ? fee.amountMinor : null;
  }
  const gross = amountOf(breakdown.gross_amount);
  const net = amountOf(breakdown.net_amount);
  if (gross.currency !== currency || net.currency !== currency || gross.amountMinor === null || net.amountMinor === null) return null;
  return gross.amountMinor >= net.amountMinor ? gross.amountMinor - net.amountMinor : null;
};

// { id, status, amountMinor, currency, orderId, invoiceId, customId, feeMinor }
// from a PayPal capture object; amountMinor is null when the amount is
// unreadable, so it never equals an expected amount. feeMinor: PayPal's fee,
// or null when not known.
export const captureFromResource = (resource, orderId = null) => {
  if (!resource || typeof resource.id !== "string") return null;
  const amount = amountOf(resource.amount);
  return {
    id: resource.id,
    status: typeof resource.status === "string" ? resource.status : null,
    ...amount,
    orderId: resource.supplementary_data?.related_ids?.order_id ?? orderId,
    invoiceId: resource.invoice_id ?? null,
    customId: resource.custom_id ?? null,
    feeMinor: feeOf(resource.seller_receivable_breakdown, amount.currency),
  };
};

// The capture of an order (intent CAPTURE allows one), or null.
export const captureFromOrder = (order) => {
  const captures = (order?.purchase_units ?? []).flatMap((unit) => unit?.payments?.captures ?? []);
  return captures.length > 0 ? captureFromResource(captures[0], order.id ?? null) : null;
};

// { id, status, amountMinor, currency, captureId, feeReturnedMinor } from a
// PayPal refund object. The capture is the last path segment of its "up" link.
// feeReturnedMinor: the part of the capture's fee PayPal gave back with this
// refund, or null when not known.
export const refundFromResource = (resource) => {
  if (!resource || typeof resource.id !== "string") return null;
  const up = (resource.links ?? []).find((link) => link?.rel === "up")?.href ?? "";
  const amount = amountOf(resource.amount);
  return {
    id: resource.id,
    status: typeof resource.status === "string" ? resource.status : null,
    ...amount,
    captureId: /\/captures\/([^/?#]+)/.exec(up)?.[1] ?? null,
    feeReturnedMinor: feeOf(resource.seller_payable_breakdown, amount.currency),
  };
};

// What a verified webhook event is about. `kind`:
//   capture  PAYMENT.CAPTURE.COMPLETED / PENDING / DECLINED (DENIED in v1)
//   refund   PAYMENT.CAPTURE.REFUNDED, PAYMENT.REFUND.PENDING / FAILED
//   alert    PAYMENT.CAPTURE.REVERSED, CUSTOMER.DISPUTE.*: the host must look
//            (a dispute with its id, which PayPal's dashboard finds it by)
//   other    anything else
export const describePayPalEvent = (event) => {
  const type = typeof event?.event_type === "string" ? event.event_type : "";
  const base = { eventId: typeof event?.id === "string" ? event.id : null, type };
  const resource = event?.resource;
  if (["PAYMENT.CAPTURE.COMPLETED", "PAYMENT.CAPTURE.PENDING", "PAYMENT.CAPTURE.DECLINED", "PAYMENT.CAPTURE.DENIED"].includes(type)) {
    const capture = captureFromResource(resource);
    // The event names the outcome even if the resource status were missing.
    if (capture && !capture.status) capture.status = type.split(".").pop();
    if (capture && type === "PAYMENT.CAPTURE.DENIED") capture.status = "DECLINED";
    return { ...base, kind: "capture", capture };
  }
  if (["PAYMENT.CAPTURE.REFUNDED", "PAYMENT.REFUND.PENDING", "PAYMENT.REFUND.FAILED"].includes(type)) {
    return { ...base, kind: "refund", refund: refundFromResource(resource) };
  }
  if (type === "PAYMENT.CAPTURE.REVERSED") {
    return { ...base, kind: "alert", capture: captureFromResource(resource) };
  }
  if (type.startsWith("CUSTOMER.DISPUTE.")) {
    const disputeId = typeof resource?.dispute_id === "string" ? resource.dispute_id : null;
    return { ...base, kind: "alert", capture: null, ...(disputeId ? { dispute: { id: disputeId } } : {}) };
  }
  return { ...base, kind: "other" };
};

const parseJson = (text) => {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
};

const WEBHOOK_HEADERS = {
  auth_algo: "paypal-auth-algo",
  cert_url: "paypal-cert-url",
  transmission_id: "paypal-transmission-id",
  transmission_sig: "paypal-transmission-sig",
  transmission_time: "paypal-transmission-time",
};

// Each PayPal call gives up after timeoutMs. A capture runs while the
// booking's locks are held, so the wait is kept short.
export const createPayPalAdapter = ({ mode, clientId, clientSecret, webhookId = null, fetchImpl = globalThis.fetch, timeoutMs = 10000 }) => {
  const baseUrl = BASE_URLS[mode];
  if (!baseUrl) throw new Error("PayPal mode must be sandbox or live");
  let token = null; // { value, expiresAt }

  const send = async (method, path, { body, headers = {}, auth } = {}) => {
    let response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: { Accept: "application/json", ...headers, Authorization: auth ?? `Bearer ${await accessToken()}` },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error instanceof PaymentProviderError) throw error;
      throw new PaymentProviderError(`PayPal ${method} ${path}: ${error.message}`);
    }
    const json = parseJson(await response.text());
    if (!response.ok) {
      const issue = json?.details?.[0]?.issue ?? json?.name ?? null;
      throw new PaymentProviderError(`PayPal ${method} ${path}: ${response.status} ${issue ?? ""}`.trim(), {
        status: response.status,
        issue,
        debugId: json?.debug_id ?? response.headers.get("paypal-debug-id"),
        kind: kindOf(response.status, issue),
      });
    }
    return json;
  };

  const accessToken = async () => {
    if (token && token.expiresAt > Date.now()) return token.value;
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    const json = await send("POST", "/v1/oauth2/token", {
      auth: `Basic ${basic}`,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "grant_type=client_credentials",
    });
    if (typeof json?.access_token !== "string") throw new PaymentProviderError("PayPal returned no access token");
    const seconds = Number(json.expires_in) || 300;
    token = { value: json.access_token, expiresAt: Date.now() + Math.max(seconds - 60, 30) * 1000 };
    return token.value;
  };

  const jsonRequest = (method, path, body, requestId) =>
    send(method, path, {
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        ...(requestId ? { "PayPal-Request-Id": requestId } : {}),
        Prefer: "return=representation",
      },
    });

  return {
    provider: "paypal",
    mode,
    canVerifyWebhooks: Boolean(webhookId),
    // What the browser needs to load the PayPal buttons. The client id is public.
    publicConfig: () => ({ provider: "paypal", clientId, currency: "USD" }),

    // Gets the access token ahead of a call made under locks.
    warmUp: async () => {
      await accessToken();
    },

    // An order for exactly the server's quote. custom_id carries the booking
    // id and invoice_id is unique per payment row, so PayPal refuses to bill
    // the same invoice twice.
    createOrder: async ({ requestId, bookingId, invoiceId, amountMinor, currency, description }) => {
      const order = await jsonRequest(
        "POST",
        "/v2/checkout/orders",
        {
          intent: "CAPTURE",
          purchase_units: [
            {
              reference_id: `booking-${bookingId}`,
              custom_id: String(bookingId),
              invoice_id: invoiceId,
              description: description.slice(0, 127),
              amount: { currency_code: currency, value: formatMinorUnits(amountMinor, currency) },
            },
          ],
          // A villa stay ships nothing. Set here rather than in
          // payment_source.paypal, which names one way to pay and could hide
          // the card button of the PayPal window.
          application_context: { shipping_preference: "NO_SHIPPING" },
        },
        requestId,
      );
      if (typeof order?.id !== "string") throw new PaymentProviderError("PayPal returned no order id");
      return { orderId: order.id, status: order.status ?? null };
    },

    // Captures an approved order. The same requestId returns the first
    // result again, so a retry after a timeout cannot capture twice. Returns
    // the capture, or null if PayPal answered without one. When PayPal took
    // the capture but its answer had no capture and the order cannot be read
    // either, the error is "unknown" (money may have moved), whatever the
    // lookup's own status was (P6-1 review).
    captureOrder: async ({ orderId, requestId }) => {
      const order = await jsonRequest("POST", `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {}, requestId);
      const captured = captureFromOrder(order);
      if (captured) return captured;
      try {
        return captureFromOrder(await send("GET", `/v2/checkout/orders/${encodeURIComponent(orderId)}`));
      } catch (error) {
        if (!(error instanceof PaymentProviderError) || error.kind === "unknown") throw error;
        throw new PaymentProviderError(`PayPal took the capture, but the order could not be read: ${error.message}`, {
          status: error.status,
          issue: error.issue,
          debugId: error.debugId,
          kind: "unknown",
        });
      }
    },

    // The capture of an order captured before (ORDER_ALREADY_CAPTURED), or null.
    getOrderCapture: async (orderId) => captureFromOrder(await send("GET", `/v2/checkout/orders/${encodeURIComponent(orderId)}`)),

    // Refunds `amountMinor` of a capture. The refund row's id is the request
    // id, so retrying a refund never refunds twice.
    refundCapture: async ({ captureId, amountMinor, currency, requestId }) => {
      const refund = await jsonRequest(
        "POST",
        `/v2/payments/captures/${encodeURIComponent(captureId)}/refund`,
        { amount: { currency_code: currency, value: formatMinorUnits(amountMinor, currency) } },
        requestId,
      );
      const parsed = refundFromResource(refund);
      if (!parsed) throw new PaymentProviderError("PayPal returned no refund id");
      return parsed;
    },

    // A refund as PayPal has it now (Payments v2 "show refund details"), for
    // one still PENDING when no webhook came (PLAN P3-4).
    getRefund: async (refundId) => refundFromResource(await send("GET", `/v2/payments/refunds/${encodeURIComponent(refundId)}`)),

    // Asks PayPal whether a webhook came from PayPal. The event is passed on
    // byte for byte: re-serialised JSON could differ from what was signed.
    // `rawBody` must already have parsed as a JSON object.
    verifyWebhook: async ({ headers, rawBody }) => {
      if (!webhookId) throw new PaymentProviderError("PAYPAL_WEBHOOK_ID is not set");
      const fields = Object.entries(WEBHOOK_HEADERS).map(([field, header]) => [field, headers[header]]);
      if (fields.some(([, value]) => typeof value !== "string" || value === "")) return false;
      const head = [...fields, ["webhook_id", webhookId]].map(([field, value]) => `${JSON.stringify(field)}:${JSON.stringify(value)}`);
      const body = `{${head.join(",")},"webhook_event":${rawBody}}`;
      const json = await send("POST", "/v1/notifications/verify-webhook-signature", {
        body,
        headers: { "Content-Type": "application/json" },
      });
      return json?.verification_status === "SUCCESS";
    },

    describeEvent: describePayPalEvent,
  };
};

// The PayPal adapter the environment allows, or null (payments off).
export const paypalAdapterFromEnv = (env) => {
  const settings = paypalSettings(env);
  return settings.enabled ? createPayPalAdapter(settings) : null;
};
