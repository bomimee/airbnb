// The outside services the server talks to, chosen from the environment when
// it loads. Routes read them here at the time of each request, so tests can
// swap in fakes (server.js setPaymentAdapter and the others).
//   paymentAdapter  PayPal when PAYPAL_ENV, PAYPAL_CLIENT_ID and
//                   PAYPAL_CLIENT_SECRET are set (lib/payments/config.js),
//                   otherwise none and online payment is off (PLAN P3-3).
//                   `npm run dev:local` blanks these keys (#31).
//   priceAdvisor    Claude when ANTHROPIC_API_KEY is set, otherwise none and
//                   the price summary is off (P2-7).
//   mailer          Resend when RESEND_API_KEY and MAIL_FROM are set
//                   (lib/mailer/config.js), otherwise none and nothing that
//                   needs an email is offered (P4-2). `npm run dev:local`
//                   prints emails to its console instead.
//   photoStorage    Cloudinary when CLOUDINARY_* are set
//                   (lib/photoStorage/config.js), otherwise none: new photos
//                   cannot be added, and the photos the site has still show
//                   (P5-4).
//   exchangeRates   Frankfurter (no key) unless FX_RATES=off
//                   (lib/exchangeRates/frankfurter.js); with none, no rates
//                   are fetched and guests see USD prices only (P7-3).
import "./config.js";
import { setEmailQueueOn } from "../db.js";
import { exchangeRatesFromEnv } from "../lib/exchangeRates/frankfurter.js";
import { mailerFromEnv } from "../lib/mailer/resend.js";
import { paypalAdapterFromEnv } from "../lib/payments/paypal.js";
import { photoStorageFromEnv } from "../lib/photoStorage/cloudinary.js";
import { claudePriceAdvisorFromEnv } from "../lib/priceAdvisor/claude.js";

export const providers = {
  paymentAdapter: paypalAdapterFromEnv(process.env),
  priceAdvisor: claudePriceAdvisorFromEnv(process.env),
  mailer: mailerFromEnv(process.env),
  photoStorage: photoStorageFromEnv(process.env),
  exchangeRates: exchangeRatesFromEnv(process.env),
};

// Booking events queue emails only while there is a mailer (PLAN P4-3).
setEmailQueueOn(Boolean(providers.mailer));

// Tests swap in fakes (lib/payments/fake.js, lib/priceAdvisor/fake.js,
// lib/mailer/fake.js, lib/photoStorage/fakeCloudinary.js,
// lib/exchangeRates/fake.js) or null; nothing else calls these, apart from
// `npm run e2e` (scripts/harness/dev-local.mjs).
export const setPaymentAdapter = (adapter) => {
  providers.paymentAdapter = adapter;
};
export const setPriceAdvisor = (advisor) => {
  providers.priceAdvisor = advisor;
};
export const setMailer = (next) => {
  providers.mailer = next;
  setEmailQueueOn(Boolean(next));
};
export const setPhotoStorage = (next) => {
  providers.photoStorage = next;
};
export const setExchangeRates = (next) => {
  providers.exchangeRates = next;
};
