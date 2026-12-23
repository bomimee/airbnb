// A stand-in for lib/payments/paypal.js in tests (PLAN P3-3): the same
// methods, kept in memory, no network. It behaves like PayPal where the server
// relies on it: one capture per order, the same request id returns the same
// result, refunds never exceed the capture. Tests steer it with the
// `next*` hooks and read what was asked of it in `calls`.
import { randomUUID } from "node:crypto";
import { PaymentProviderError, describePayPalEvent } from "./paypal.js";
import { formatMinorUnits } from "./money.js";

export const FAKE_VALID_SIGNATURE = "fake-valid-signature";

// The fee the fake reports on a capture (P3-7), made up after PayPal's kind
// (4.4% + 0.30): 12.36 on 274.00 USD. Refunds give none of it back unless a
// test says so.
export const fakeCaptureFee = (amountMinor) => Math.round(amountMinor * 0.044) + 30;

export const createFakePayPal = ({ webhooks = true } = {}) => {
  const orders = new Map(); // id → { amountMinor, currency, customId, invoiceId, capture, captureRequestId }
  const refunds = new Map(); // requestId → refund
  // A definite refusal is answered again for the same request id, as PayPal's
  // idempotency may do, so the server must use a new id for the next try.
  const refusedCaptures = new Map(); // requestId → error
  // PayPal keeps its answer to a request id: a declined capture comes back
  // for the same id (#161).
  const declinedCaptures = new Map(); // requestId → capture
  const refusedRefunds = new Map(); // requestId → error
  const calls = [];
  const plans = { capture: [], refund: [], createOrder: [], getRefund: [], getOrderCapture: [], warmUp: [] };
  let sequence = 0;
  // Ids are unique across fakes too, as PayPal's are (payments rows outlive a test).
  const tag = randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
  const nextId = (prefix) => `${prefix}${tag}${String(++sequence).padStart(4, "0")}`;
  const take = (queue) => (queue.length > 0 ? queue.shift() : null);
  const fail = (plan) => {
    throw new PaymentProviderError(`fake PayPal: ${plan.issue ?? "no answer"}`, {
      status: plan.status ?? null,
      issue: plan.issue ?? null,
      kind: plan.kind ?? (plan.status ? "rejected" : "unknown"),
    });
  };

  const adapter = {
    provider: "paypal",
    mode: "sandbox",
    canVerifyWebhooks: webhooks,
    calls,
    orders,
    // What PayPal refunded, by request id: what the guest got back.
    refunds,
    publicConfig: () => ({ provider: "paypal", clientId: "fake-client-id", currency: "USD" }),
    // Fetches the access token before a capture takes its locks.
    warmUp: async () => {
      const plan = take(plans.warmUp);
      if (plan?.error) fail(plan.error);
    },

    // Hooks for the next call of each kind (first in, first used):
    //   { error: { issue, status, kind } }            the call fails
    //   { error: {...}, afterEffect: true }           fails, but PayPal did the work
    //                                                 (a timeout after capturing or
    //                                                 refunding)
    //   { status: "PENDING" | "DECLINED" }            capture/refund status
    //   { amountMinor, currency }                     capture takes another amount
    //   { feeMinor }                                  the capture's fee (null: not reported)
    //   { feeReturnedMinor }                          the fee a refund gives back (null: not reported)
    //   { delayMs }                                   PayPal answers slowly
    //   { onStart }                                   called when the capture reaches
    //                                                 the fake (the server holds its
    //                                                 locks by then), before any delay
    nextCapture: (plan) => plans.capture.push(plan),
    nextRefund: (plan) => plans.refund.push(plan),
    nextCreateOrder: (plan) => plans.createOrder.push(plan),
    // { error: {...} }: the next refund lookup fails (PayPal down, timeout).
    nextGetRefund: (plan) => plans.getRefund.push(plan),
    // The next order lookup (getOrderCapture): { error: {...} } fails (PayPal
    // down, timeout); { delayMs, onStart } answers slowly (onStart is
    // awaited, so a test can settle the payment while PayPal is asked).
    nextGetOrderCapture: (plan) => plans.getOrderCapture.push(plan),
    // { error: {...} }: the next access token fetch (warmUp) fails.
    nextWarmUp: (plan) => plans.warmUp.push(plan),

    createOrder: async (input) => {
      calls.push({ method: "createOrder", ...input });
      const plan = take(plans.createOrder);
      if (plan?.error) fail(plan.error);
      const orderId = nextId("FAKEORDER");
      orders.set(orderId, {
        amountMinor: input.amountMinor,
        currency: input.currency,
        customId: String(input.bookingId),
        invoiceId: input.invoiceId,
        capture: null,
        captureRequestId: null,
      });
      return { orderId, status: "CREATED" };
    },

    captureOrder: async ({ orderId, requestId }) => {
      calls.push({ method: "captureOrder", orderId, requestId });
      const order = orders.get(orderId);
      if (!order) fail({ status: 404, issue: "RESOURCE_NOT_FOUND" });
      if (order.capture) {
        if (order.captureRequestId === requestId) return { ...order.capture };
        fail({ status: 422, issue: "ORDER_ALREADY_CAPTURED" });
      }
      if (refusedCaptures.has(requestId)) fail(refusedCaptures.get(requestId));
      if (declinedCaptures.has(requestId)) return { ...declinedCaptures.get(requestId) };
      const plan = take(plans.capture);
      plan?.onStart?.();
      if (plan?.delayMs) await new Promise((resolve) => setTimeout(resolve, plan.delayMs));
      if (plan?.error?.status && plan.error.status < 500 && !plan.afterEffect) refusedCaptures.set(requestId, plan.error);
      const capture = {
        id: nextId("FAKECAPTURE"),
        status: plan?.status ?? "COMPLETED",
        amountMinor: plan?.amountMinor ?? order.amountMinor,
        currency: plan?.currency ?? order.currency,
        orderId,
        invoiceId: order.invoiceId,
        customId: order.customId,
      };
      capture.feeMinor = plan && "feeMinor" in plan ? plan.feeMinor : fakeCaptureFee(capture.amountMinor);
      if (plan?.error && !plan.afterEffect) fail(plan.error);
      if (capture.status !== "DECLINED") {
        order.capture = capture;
        order.captureRequestId = requestId;
      } else {
        declinedCaptures.set(requestId, capture);
        order.declinedCapture = capture;
      }
      if (plan?.error) fail(plan.error);
      return { ...capture };
    },

    getOrderCapture: async (orderId) => {
      calls.push({ method: "getOrderCapture", orderId });
      const plan = take(plans.getOrderCapture);
      await plan?.onStart?.();
      if (plan?.delayMs) await new Promise((resolve) => setTimeout(resolve, plan.delayMs));
      if (plan?.error) fail(plan.error);
      // The order's capture, else the last one PayPal declined (#161 review).
      const order = orders.get(orderId);
      const capture = order?.capture ?? order?.declinedCapture;
      return capture ? { ...capture } : null;
    },

    refundCapture: async ({ captureId, amountMinor, currency, requestId }) => {
      calls.push({ method: "refundCapture", captureId, amountMinor, currency, requestId });
      if (refunds.has(requestId)) return { ...refunds.get(requestId) };
      if (refusedRefunds.has(requestId)) fail(refusedRefunds.get(requestId));
      const plan = take(plans.refund);
      if (plan?.error && !plan.afterEffect) {
        if (plan.error.status && plan.error.status < 500) refusedRefunds.set(requestId, plan.error);
        fail(plan.error);
      }
      const order = [...orders.values()].find((o) => o.capture?.id === captureId);
      if (!order) fail({ status: 404, issue: "RESOURCE_NOT_FOUND" });
      // A test may mark a refund FAILED, as PayPal does: it gave nothing back.
      const refunded = [...refunds.values()]
        .filter((r) => r.captureId === captureId && !["FAILED", "CANCELLED"].includes(r.status))
        .reduce((sum, r) => sum + r.amountMinor, 0);
      if (currency !== order.capture.currency || refunded + amountMinor > order.capture.amountMinor) {
        fail({ status: 422, issue: "REFUND_AMOUNT_EXCEEDED" });
      }
      const refund = {
        id: nextId("FAKEREFUND"),
        status: plan?.status ?? "COMPLETED",
        amountMinor,
        currency,
        captureId,
        feeReturnedMinor: plan && "feeReturnedMinor" in plan ? plan.feeReturnedMinor : 0,
      };
      refunds.set(requestId, refund);
      if (plan?.error) fail(plan.error);
      return { ...refund };
    },

    getRefund: async (refundId) => {
      calls.push({ method: "getRefund", refundId });
      const plan = take(plans.getRefund);
      if (plan?.error) fail(plan.error);
      const refund = [...refunds.values()].find((r) => r.id === refundId);
      if (!refund) fail({ status: 404, issue: "RESOURCE_NOT_FOUND" });
      return { ...refund };
    },

    verifyWebhook: async ({ headers }) => {
      calls.push({ method: "verifyWebhook" });
      if (!webhooks) throw new PaymentProviderError("PAYPAL_WEBHOOK_ID is not set");
      return headers["paypal-transmission-sig"] === FAKE_VALID_SIGNATURE;
    },

    describeEvent: describePayPalEvent,

    // A PayPal-shaped webhook event about an order's capture, as JSON text.
    captureEvent: (orderId, { type = "PAYMENT.CAPTURE.COMPLETED", eventId = nextId("WH-"), ...overrides } = {}) => {
      const order = orders.get(orderId);
      const capture = order?.capture ?? { id: nextId("FAKECAPTURE"), amountMinor: order.amountMinor, currency: order.currency, feeMinor: null };
      const amountMinor = overrides.amountMinor ?? capture.amountMinor;
      const currency = overrides.currency ?? capture.currency;
      const feeMinor = "feeMinor" in overrides ? overrides.feeMinor : capture.feeMinor;
      return JSON.stringify({
        id: eventId,
        event_type: type,
        resource_type: "capture",
        resource: {
          id: overrides.captureId ?? capture.id,
          status: overrides.status ?? type.split(".").pop(),
          amount: { currency_code: currency, value: formatMinorUnits(amountMinor, currency) },
          invoice_id: order.invoiceId,
          custom_id: order.customId,
          supplementary_data: { related_ids: { order_id: orderId } },
          ...(feeMinor === null || feeMinor === undefined
            ? {}
            : {
                seller_receivable_breakdown: {
                  gross_amount: { currency_code: currency, value: formatMinorUnits(amountMinor, currency) },
                  paypal_fee: { currency_code: currency, value: formatMinorUnits(feeMinor, currency) },
                  net_amount: { currency_code: currency, value: formatMinorUnits(Math.max(0, amountMinor - feeMinor), currency) },
                },
              }),
        },
      });
    },

    // Marks an order captured without the server asking, as if the capture
    // call timed out after PayPal took the money. Returns the capture.
    captureBehindTheScenes: (orderId) => {
      const order = orders.get(orderId);
      order.capture = {
        id: nextId("FAKECAPTURE"),
        status: "COMPLETED",
        amountMinor: order.amountMinor,
        currency: order.currency,
        orderId,
        invoiceId: order.invoiceId,
        customId: order.customId,
        feeMinor: fakeCaptureFee(order.amountMinor),
      };
      order.captureRequestId = "behind-the-scenes";
      return { ...order.capture };
    },
  };
  return adapter;
};

// Headers that make the fake accept a webhook as signed by PayPal.
export const fakeWebhookHeaders = (signature = FAKE_VALID_SIGNATURE) => ({
  "paypal-auth-algo": "SHA256withRSA",
  "paypal-cert-url": "https://api-m.sandbox.paypal.com/v1/notifications/certs/CERT-fake",
  "paypal-transmission-id": "fake-transmission",
  "paypal-transmission-sig": signature,
  "paypal-transmission-time": new Date().toISOString(),
});
