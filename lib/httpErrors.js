// How an error is answered (PLAN P5-2). An error the app throws on purpose
// carries an HTTP status and a sentence for the guest (lib/pricing.js badStay,
// db.js conflict and busy, Express's and the body parser's 4xx): it is
// answered as it is. Anything else is a server error: the guest gets a plain
// sentence and the log gets the details. Errors from a provider (PayPal,
// Claude) carry the provider's HTTP status and message, never an answer.
import { PaymentProviderError } from "./payments/paypal.js";
import { PriceAdvisorError } from "./priceAdvisor/claude.js";

export const SERVER_ERROR = "Internal server error";

export const isAnswerError = (error) =>
  Boolean(error) &&
  Number.isInteger(error.status) &&
  error.status >= 400 &&
  error.status <= 599 &&
  !(error instanceof PaymentProviderError) &&
  !(error instanceof PriceAdvisorError);

// The status and body for an error no route answered itself.
export const unhandledErrorAnswer = (error) => {
  if (!isAnswerError(error)) return { status: 500, body: { error: SERVER_ERROR } };
  // http-errors marks one whose message is not for the client. Express's
  // URIError for a badly encoded path repeats the raw path (P5-2 review).
  if (error.expose === false || error instanceof URIError) {
    return { status: error.status, body: { error: error.status < 500 ? "Invalid request" : SERVER_ERROR } };
  }
  return {
    status: error.status,
    body: { error: error.message, ...(typeof error.code === "string" && /^[A-Z_]+$/.test(error.code) ? { code: error.code } : {}) },
  };
};
