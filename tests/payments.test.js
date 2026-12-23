// PLAN P3-3: the pure parts of payments, and the PayPal adapter's requests
// against a fake fetch (no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatMinorUnits, toMinorUnits } from "../lib/payments/money.js";
import { decideCapture } from "../lib/payments/settle.js";
import {
  captureFromOrder,
  createPayPalAdapter,
  describePayPalEvent,
  PaymentProviderError,
  refundFromResource,
} from "../lib/payments/paypal.js";

test("amounts convert to and from minor units exactly", () => {
  assert.equal(toMinorUnits("274.00", "USD"), 27400);
  assert.equal(toMinorUnits("274.5", "USD"), 27450);
  assert.equal(toMinorUnits("0.07", "USD"), 7);
  assert.equal(toMinorUnits(274, "USD"), 27400);
  assert.equal(toMinorUnits(0.1 + 0.2, "USD"), 30);
  assert.equal(toMinorUnits("1500000", "IDR"), 1500000);
  for (const bad of ["", "-1", "1.234", "abc", "1e3", " ", null, undefined, Number.NaN]) {
    assert.equal(toMinorUnits(bad, "USD"), null, String(bad));
  }
  assert.equal(toMinorUnits("1.230", "USD"), 123, "trailing zeros beyond the decimals are fine");
  assert.equal(formatMinorUnits(27450, "USD"), "274.50");
  assert.equal(formatMinorUnits(7, "USD"), "0.07");
  assert.equal(formatMinorUnits(0, "USD"), "0.00");
  assert.equal(formatMinorUnits(1500000, "IDR"), "1500000");
  assert.throws(() => formatMinorUnits(1.5, "USD"));
  assert.throws(() => toMinorUnits("1", "KRW"), /Unsupported currency/);
});

const payment = { status: "pending", provider_capture_id: null, amount_minor: 27400, currency: "USD" };
const completed = { id: "CAP1", status: "COMPLETED", amountMinor: 27400, currency: "USD" };
const live = { booking_status: "pending", hold_live: true };

test("a capture confirms a live hold once; anything else that took money is refunded", () => {
  assert.deepEqual(decideCapture({ booking: live, payment, capture: completed }), { action: "confirm", outcome: "confirmed" });
  // Recorded already (capture call then webhook, or a redelivery): nothing.
  const recorded = { ...payment, status: "succeeded", provider_capture_id: "CAP1" };
  assert.equal(decideCapture({ booking: { booking_status: "confirmed" }, payment: recorded, capture: completed }).action, "none");
  assert.equal(decideCapture({ booking: { booking_status: "cancelled" }, payment: { ...recorded, status: "refunded" }, capture: completed }).action, "none");

  const refund = (booking, capture = completed, p = payment) => decideCapture({ booking, payment: p, capture });
  assert.deepEqual(refund({ booking_status: "pending", hold_live: false }), { action: "refund", outcome: "booking_not_live" });
  assert.deepEqual(refund({ booking_status: "cancelled", hold_live: false }), { action: "refund", outcome: "booking_not_live" });
  assert.deepEqual(refund({ booking_status: "completed", hold_live: false }), { action: "refund", outcome: "booking_not_live" });
  assert.deepEqual(refund({ booking_status: "confirmed", hold_live: false }), { action: "refund", outcome: "booking_already_paid" });
  assert.deepEqual(refund(live, { ...completed, amountMinor: 27399 }), { action: "refund", outcome: "amount_mismatch" });
  assert.deepEqual(refund(live, { ...completed, currency: "EUR" }), { action: "refund", outcome: "amount_mismatch" });
  assert.deepEqual(refund(live, { ...completed, amountMinor: null }), { action: "needs_attention", outcome: "capture_amount_unreadable" });
  assert.equal(refund(live, completed, { ...payment, amount_minor: "27400" }).action, "confirm", "BIGINT may arrive as text");

  // The capture path checked the hold under the same locks before capturing.
  assert.equal(decideCapture({ booking: { booking_status: "pending", hold_live: false }, payment, capture: completed, holdVerified: true }).action, "confirm");
  // ...but never confirms a cancelled booking.
  assert.equal(decideCapture({ booking: { booking_status: "cancelled", hold_live: false }, payment, capture: completed, holdVerified: true }).action, "refund");

  assert.equal(decideCapture({ booking: live, payment, capture: { ...completed, status: "PENDING" } }).action, "record_pending");
  assert.equal(decideCapture({ booking: live, payment, capture: { ...completed, status: "DECLINED" } }).action, "record_failed");
  // A declined capture recorded already changes nothing (#161); another one does.
  const declinedBefore = { ...payment, metadata: { declined_capture_ids: ["CAP0"] } };
  assert.deepEqual(decideCapture({ booking: live, payment: declinedBefore, capture: { ...completed, id: "CAP0", status: "DECLINED" } }), {
    action: "none",
    outcome: "capture_declined",
  });
  assert.equal(decideCapture({ booking: live, payment: declinedBefore, capture: { ...completed, id: "CAP2", status: "DECLINED" } }).action, "record_failed");
  assert.equal(decideCapture({ booking: live, payment, capture: { ...completed, status: "REFUNDED" } }).action, "needs_attention");
  // A capture still pending at PayPal that later completes confirms then.
  const pendingRecorded = { ...payment, provider_capture_id: "CAP1" };
  assert.equal(decideCapture({ booking: live, payment: pendingRecorded, capture: completed }).action, "confirm");
});

test("PayPal captures, refunds and webhook events are read defensively", () => {
  const order = {
    id: "ORDER1",
    status: "COMPLETED",
    purchase_units: [
      {
        payments: {
          captures: [
            {
              id: "CAP1",
              status: "COMPLETED",
              amount: { currency_code: "USD", value: "274.00" },
              invoice_id: "BK-1-5",
              custom_id: "12",
              supplementary_data: { related_ids: { order_id: "ORDER1" } },
            },
          ],
        },
      },
    ],
  };
  assert.deepEqual(captureFromOrder(order), {
    id: "CAP1",
    status: "COMPLETED",
    amountMinor: 27400,
    currency: "USD",
    orderId: "ORDER1",
    invoiceId: "BK-1-5",
    customId: "12",
    // No seller_receivable_breakdown: PayPal's fee is not known (P3-7).
    feeMinor: null,
  });
  assert.equal(captureFromOrder({ id: "ORDER1", status: "COMPLETED" }), null, "a minimal response has no capture");
  assert.equal(captureFromOrder(null), null);
  const odd = captureFromOrder({ id: "O", purchase_units: [{ payments: { captures: [{ id: "C", amount: { currency_code: "JPY", value: "100" } }] } }] });
  assert.equal(odd.amountMinor, null, "an unknown currency never matches an expected amount");

  assert.deepEqual(
    refundFromResource({
      id: "REF1",
      status: "COMPLETED",
      amount: { currency_code: "USD", value: "274.00" },
      links: [{ rel: "self", href: "https://api-m.paypal.com/v2/payments/refunds/REF1" }, { rel: "up", href: "https://api-m.paypal.com/v2/payments/captures/CAP1" }],
    }),
    { id: "REF1", status: "COMPLETED", amountMinor: 27400, currency: "USD", captureId: "CAP1", feeReturnedMinor: null },
  );

  const event = (type, resource) => describePayPalEvent({ id: "WH-1", event_type: type, resource });
  assert.equal(event("PAYMENT.CAPTURE.COMPLETED", order.purchase_units[0].payments.captures[0]).capture.orderId, "ORDER1");
  assert.equal(event("PAYMENT.CAPTURE.DENIED", { id: "CAP1", status: "DENIED" }).capture.status, "DECLINED");
  assert.equal(event("PAYMENT.CAPTURE.PENDING", { id: "CAP1" }).capture.status, "PENDING");
  assert.equal(event("PAYMENT.CAPTURE.COMPLETED", null).capture, null);
  assert.equal(event("PAYMENT.CAPTURE.REFUNDED", { id: "REF1", status: "COMPLETED" }).kind, "refund");
  assert.equal(event("CUSTOMER.DISPUTE.CREATED", {}).kind, "alert");
  assert.equal(event("PAYMENT.CAPTURE.REVERSED", { id: "CAP1" }).kind, "alert");
  assert.equal(event("CHECKOUT.ORDER.APPROVED", {}).kind, "other");
  assert.equal(describePayPalEvent({ event_type: "PAYMENT.CAPTURE.COMPLETED" }).eventId, null);
});

// A fetch that answers from `routes` ("METHOD /path" → [status, json]) and records requests.
const fakeFetch = (routes) => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    const { pathname } = new URL(url);
    const key = `${init.method} ${pathname}`;
    requests.push({ key, headers: init.headers, body: init.body });
    const answer = typeof routes[key] === "function" ? routes[key](init) : routes[key];
    if (!answer) throw new TypeError("fetch failed");
    const [status, json] = answer;
    return new Response(json === undefined ? "" : JSON.stringify(json), { status, headers: { "paypal-debug-id": "dbg" } });
  };
  return { fetchImpl, requests };
};

const settings = { mode: "sandbox", clientId: "cid", clientSecret: "secret", webhookId: "WH-ID" };
const TOKEN = ["POST /v1/oauth2/token", [200, { access_token: "tok", expires_in: 32400 }]];

test("the PayPal adapter sends the server's amount, idempotency ids and the raw webhook body", async () => {
  const captured = { ...{ id: "CAP1", status: "COMPLETED", amount: { currency_code: "USD", value: "274.00" } } };
  const { fetchImpl, requests } = fakeFetch(Object.fromEntries([
    TOKEN,
    ["POST /v2/checkout/orders", [201, { id: "ORDER1", status: "CREATED" }]],
    ["POST /v2/checkout/orders/ORDER1/capture", [201, { id: "ORDER1", status: "COMPLETED", purchase_units: [{ payments: { captures: [captured] } }] }]],
    ["POST /v2/payments/captures/CAP1/refund", [201, { id: "REF1", status: "COMPLETED", amount: { currency_code: "USD", value: "274.00" } }]],
    ["POST /v1/notifications/verify-webhook-signature", [200, { verification_status: "SUCCESS" }]],
  ]));
  const paypal = createPayPalAdapter({ ...settings, fetchImpl });

  assert.deepEqual(
    await paypal.createOrder({ requestId: "order-5", bookingId: 12, invoiceId: "BK-1-5", amountMinor: 27400, currency: "USD", description: "x" }),
    { orderId: "ORDER1", status: "CREATED" },
  );
  const [tokenRequest, orderRequest] = requests;
  assert.equal(tokenRequest.key, "POST /v1/oauth2/token");
  assert.equal(tokenRequest.headers.Authorization, `Basic ${Buffer.from("cid:secret").toString("base64")}`);
  assert.equal(orderRequest.headers.Authorization, "Bearer tok");
  assert.equal(orderRequest.headers["PayPal-Request-Id"], "order-5");
  const body = JSON.parse(orderRequest.body);
  assert.equal(body.intent, "CAPTURE");
  assert.deepEqual(body.purchase_units[0].amount, { currency_code: "USD", value: "274.00" });
  assert.equal(body.purchase_units[0].custom_id, "12");
  assert.equal(body.purchase_units[0].invoice_id, "BK-1-5");

  const capture = await paypal.captureOrder({ orderId: "ORDER1", requestId: "capture-5" });
  assert.equal(capture.id, "CAP1");
  assert.equal(capture.amountMinor, 27400);
  const captureRequest = requests.at(-1);
  assert.equal(captureRequest.headers["PayPal-Request-Id"], "capture-5");
  assert.equal(captureRequest.headers.Prefer, "return=representation", "the default minimal response has no capture");
  assert.equal(requests.filter((r) => r.key === "POST /v1/oauth2/token").length, 1, "the token is reused");

  const refund = await paypal.refundCapture({ captureId: "CAP1", amountMinor: 27400, currency: "USD", requestId: "refund-3" });
  assert.equal(refund.status, "COMPLETED");
  assert.equal(requests.at(-1).headers["PayPal-Request-Id"], "refund-3");
  assert.deepEqual(JSON.parse(requests.at(-1).body), { amount: { currency_code: "USD", value: "274.00" } });

  // The event goes to PayPal byte for byte, inside the verification request.
  const rawBody = '{"id":"WH-1","event_type":"PAYMENT.CAPTURE.COMPLETED","resource":{"amount":{"value":"274.00"},"note":"caf\\u00e9 1.10"}}';
  const headers = {
    "paypal-auth-algo": "SHA256withRSA",
    "paypal-cert-url": "https://api-m.sandbox.paypal.com/certs/1",
    "paypal-transmission-id": "t1",
    "paypal-transmission-sig": "sig",
    "paypal-transmission-time": "2026-12-11T00:00:00Z",
  };
  assert.equal(await paypal.verifyWebhook({ headers, rawBody }), true);
  const verify = requests.at(-1);
  assert.ok(verify.body.endsWith(`"webhook_event":${rawBody}}`), verify.body);
  const sent = JSON.parse(verify.body);
  assert.equal(sent.webhook_id, "WH-ID");
  assert.equal(sent.transmission_sig, "sig");
  assert.equal(sent.cert_url, headers["paypal-cert-url"]);

  // Missing headers: not from PayPal, and PayPal is not asked.
  const before = requests.length;
  assert.equal(await paypal.verifyWebhook({ headers: { ...headers, "paypal-transmission-sig": undefined }, rawBody }), false);
  assert.equal(requests.length, before);
});

test("a capture PayPal took, whose order then cannot be read, is an unknown outcome (P6-1 review)", async () => {
  const { fetchImpl } = fakeFetch({
    [TOKEN[0]]: TOKEN[1],
    "POST /v2/checkout/orders/ORDER1/capture": [201, { id: "ORDER1", status: "COMPLETED" }],
    "GET /v2/checkout/orders/ORDER1": [401, { name: "AUTHENTICATION_FAILURE", details: [{ issue: "AUTHENTICATION_FAILURE" }] }],
  });
  const paypal = createPayPalAdapter({ ...settings, fetchImpl });
  await assert.rejects(paypal.captureOrder({ orderId: "ORDER1", requestId: "capture-9" }), (error) => error.kind === "unknown");
});

test("PayPal errors say whether money may have moved", async () => {
  const declined = (issue, status = 422) => [status, { name: "UNPROCESSABLE_ENTITY", details: [{ issue }], debug_id: "d1" }];
  const answers = [declined("INSTRUMENT_DECLINED"), declined("PAYMENT_DENIED"), declined("ORDER_ALREADY_CAPTURED"), [500, { name: "INTERNAL_SERVER_ERROR" }], null];
  const { fetchImpl } = fakeFetch({
    [TOKEN[0]]: TOKEN[1],
    "POST /v2/checkout/orders/ORDER1/capture": () => answers.shift(),
  });
  const paypal = createPayPalAdapter({ ...settings, fetchImpl });
  const kindOf = async () => {
    try {
      await paypal.captureOrder({ orderId: "ORDER1", requestId: "capture-1" });
      return "no error";
    } catch (error) {
      assert.ok(error instanceof PaymentProviderError);
      return `${error.kind}:${error.issue}`;
    }
  };
  assert.equal(await kindOf(), "restart:INSTRUMENT_DECLINED");
  assert.equal(await kindOf(), "declined:PAYMENT_DENIED");
  assert.equal(await kindOf(), "rejected:ORDER_ALREADY_CAPTURED");
  assert.equal(await kindOf(), "unknown:INTERNAL_SERVER_ERROR");
  assert.equal(await kindOf(), "unknown:null", "no answer at all");

  const noWebhookId = createPayPalAdapter({ ...settings, webhookId: null, fetchImpl });
  assert.equal(noWebhookId.canVerifyWebhooks, false);
  await assert.rejects(noWebhookId.verifyWebhook({ headers: {}, rawBody: "{}" }), /PAYPAL_WEBHOOK_ID/);
  assert.throws(() => createPayPalAdapter({ ...settings, mode: "production" }), /sandbox or live/);
});
