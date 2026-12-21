import path from "node:path";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import dotenv from "dotenv";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import {
  getAllVillaConfigs,
  upsertVillaConfigs,
  getUserByEmail,
  getUserByGoogleId,
  linkGoogleAccount,
  createGoogleSignInCode,
  redeemGoogleSignInCode,
  getUserById,
  createUser,
  getBookingsByUserId,
  getAllBookings,
  createBookingHold,
  cancelBookingForHost,
  cancelPendingBooking,
  getBookingById,
  getBookingByNumber,
  getBookingForPage,
  getBookingMoney,
  findBookingByNumberAndEmail,
  createBookingAccessLink,
  findBookingAccessLink,
  useBookingAccessLink,
  getAllBlockedDates,
  getTakenRanges,
  createBlockUnlessBooked,
  unblockNights,
  getPropertyByVillaId,
  getPropertyPhotos,
  addPropertyPhoto,
  deletePropertyPhoto,
  reorderPropertyPhotos,
  setPropertyCover,
  getPropertySections,
  createPropertySection,
  deletePropertySection,
  reorderPropertySections,
  addSectionPhoto,
  deleteSectionPhoto,
  propertySectionExists,
  migrateVillaConfigsToNewTables,
  getDatePricingByVillaId,
  createPriceRules,
  updatePriceRule,
  deletePriceRule,
  getSeasonsByVillaId,
  createSeason,
  updateSeason,
  deleteSeason,
  getHostCalendarHolds,
  getVillaReviews,
  hasCompletedBooking,
  createVillaReview,
  updateVillaReview,
  deleteVillaReview,
  getSchemaStatus,
  getBookingForPayment,
  getPayingPayment,
  getPaymentAttention,
  getRefundHistory,
  getRefundById,
  lockBookingRow,
  queueCancellationRefund,
  withTransaction,
  ensureIcalExportToken,
  getIcalExportToken,
  replaceIcalExportToken,
  getExportRanges,
  listExternalCalendars,
  listAllExternalCalendars,
  getExternalCalendar,
  createExternalCalendar,
  deleteExternalCalendar,
  getImportConflicts,
  takeRateLimitSlot,
  releaseRateLimitSlot,
  createPasswordReset,
  passwordResetAccount,
  redeemPasswordReset,
  updatePropertyPricing,
  getVillaConfig,
  listCompetitorListings,
  createCompetitorListing,
  updateCompetitorListing,
  deleteCompetitorListing,
  createEmailVerification,
  redeemEmailVerification,
  confirmEmailOf,
  setEmailQueueOn,
  queueCancellationEmails,
  getEmailTexts,
  setEmailText,
  getEmailAttention,
  retryFailedEmail,
  addBookingMessage,
  getBookingMessages,
  markBookingMessagesRead,
  getMessageInbox,
  getMessageTemplates,
  addMessageTemplate,
  updateMessageTemplate,
  deleteMessageTemplate,
  getGuestDetails,
  getLatestGuestDetails,
  updateGuestDetails,
} from "./db.js";
import {
  listingFromRow,
  marketReport,
  MAX_COMPETITORS_PER_VILLA,
  ourMarketValues,
  STALE_AFTER_DAYS,
} from "./lib/marketComparison.js";
import { PRICE_ADVICE_PER_HOUR, priceAdviceRequest, readPriceAdvice } from "./lib/priceAdvice.js";
import {
  LISTING_EXTRACTS_PER_HOUR,
  LISTING_TEXT_MAX,
  listingExtractRequest,
  listingTextSchema,
  readListingExtract,
} from "./lib/listingExtract.js";
import { claudePriceAdvisorFromEnv, PriceAdvisorError } from "./lib/priceAdvisor/claude.js";
import { mailSettings } from "./lib/mailer/config.js";
import { mailerFromEnv } from "./lib/mailer/resend.js";
import { photoStorageSettings } from "./lib/photoStorage/config.js";
import { photoStorageFromEnv } from "./lib/photoStorage/cloudinary.js";
import { bookingAccessEmail, emailVerificationEmail, hostSignInAlertEmail, passwordResetEmail } from "./lib/mailer/templates.js";
import { HOST_PASSWORD_MIN, PASSWORD_MIN, passwordProblem } from "./lib/passwords.js";
import { DEFAULT_INTROS, EMAIL_INTRO_MAX, GUEST_EMAIL_KINDS, HOST_EMAIL_KINDS, readEmailIntro } from "./lib/mailer/bookingEmails.js";
import { deliverDueEmails } from "./lib/emailOutbox.js";
import {
  GUEST_MESSAGES_PER_HOUR,
  MESSAGE_EMAIL_DELAY_MINUTES,
  MESSAGE_MAX,
  SAVED_REPLIES_MAX,
  SAVED_REPLY_TITLE_MAX,
  messageSideOf,
  previewOf,
  readMessageBody,
  readMessageIds,
  readSavedReply,
} from "./lib/messages.js";
import { guestDetailsEditable, readGuestDetails } from "./lib/guestDetails.js";
import {
  googleSignInConfirms,
  VERIFY_EMAILS_ALL_PER_HOUR,
  VERIFY_EMAILS_PER_ACCOUNT_PER_DAY,
  VERIFY_EMAILS_PER_ACCOUNT_PER_HOUR,
  VERIFY_EMAILS_PER_ADDRESS_PER_HOUR,
  VERIFY_LINK_HOURS,
} from "./lib/emailVerification.js";
import {
  challengeOfState,
  GOOGLE_SIGN_IN_CODE_SECONDS,
  GOOGLE_STATE_COOKIE,
  GOOGLE_STATE_MINUTES,
  googleSignInDecision,
  googleStateCookieOptions,
  newGoogleState,
  newSecret,
  readCookie,
  sameState,
  sha256Hex,
} from "./lib/googleSignIn.js";
import { requireJwtSecret } from "./lib/secrets.js";
import {
  HOST_SIGN_IN_ALERT,
  HOST_SIGN_IN_ALERT_EMAIL,
  LIMITS,
  PASSWORD_RESET_ACCOUNT,
  PASSWORD_RESET_ACCOUNT_ADDRESS,
  PASSWORD_RESET_ALL,
  TOO_MANY_REQUESTS,
} from "./lib/rateLimits.js";
import { isAnswerError, unhandledErrorAnswer } from "./lib/httpErrors.js";
import { corsOriginsFrom } from "./lib/corsOrigins.js";
import { limitSubjectOf, trustProxyFromEnv } from "./lib/clientAddress.js";
import { describeSchemaProblems } from "./lib/migrations.js";
import { consecutiveRuns, eachNight, todayInVillaTz } from "./lib/dates.js";
import { calendarDays } from "./lib/availability.js";
import { firstNightCharge, nightlyRateDetail, stayQuote, villaFees, weekendPriceOf } from "./lib/pricing.js";
import { cancellationOutcome, cancellationPolicyFor, policyRefund, readCancellationPolicy } from "./lib/cancellation.js";
import { formatMinorUnits, toMinorUnits } from "./lib/payments/money.js";
import { refundCosts } from "./lib/payments/fees.js";
import { bookingWindowEnd, stayRuleError, stayRulesOf, stayRulesOn } from "./lib/stayRules.js";
import { minNightsOn, seasonDatesText } from "./lib/seasons.js";
import { hostCalendarDays } from "./lib/hostCalendar.js";
import { paypalAdapterFromEnv, PaymentProviderError } from "./lib/payments/paypal.js";
import {
  captureOrderForBooking,
  createOrderForBooking,
  handleWebhookEvent,
  REFUNDABLE_PROVIDERS,
  refusedOutright,
  retryRefund,
  retryUnsentRefunds,
  sendRefunds,
} from "./lib/payments/checkout.js";
import { buildCalendar, exportUid, icalTimestamp } from "./lib/ical.js";
import { checkFeedUrl, FeedError } from "./lib/icalFetch.js";
import { EMPTY_FEED_HELD, startCalendarSyncSchedule, SYNC_INTERVAL_MINUTES, syncExternalCalendar } from "./lib/channelSync.js";
import { startJobSchedule } from "./lib/jobs.js";
import { STAY_TIMES } from "./lib/site.js";
import { actorOf } from "./lib/bookingStatus.js";
import {
  availabilityQuerySchema,
  blockRequestSchema,
  bookingAccessSchema,
  bookingLookupSchema,
  bookingNumberParamSchema,
  bookingParamSchema,
  bookingRequestSchema,
  calendarParamSchema,
  calendarQuerySchema,
  calendarSyncSchema,
  cancelRequestSchema,
  refundRetrySchema,
  checkInput,
  competitorListingSchema,
  competitorParamSchema,
  emailVerificationSchema,
  passwordResetRequestSchema,
  passwordResetSchema,
  externalCalendarSchema,
  paypalCaptureSchema,
  registrationSchema,
  loginSchema,
  googleExchangeSchema,
  photoParamSchema,
  photoUploadSchema,
  photoOrderSchema,
  sectionParamSchema,
  sectionPhotoParamSchema,
  sectionPhotoUploadSchema,
  sectionSchema,
  sectionOrderSchema,
  reviewParamSchema,
  reviewSchema,
  priceDatesSchema,
  priceRuleEditSchema,
  priceRuleParamSchema,
  seasonSchema,
  seasonEditSchema,
  seasonParamSchema,
  priceRuleSchema,
  propertyPricingSchema,
  unblockQuerySchema,
  villaParamSchema,
  villaContentSchema,
  VILLA_CONFIG_PHOTO_KEYS,
  VILLA_CONTENT_KEYS,
} from "./lib/validation.js";

dotenv.config();

const app = express();
// req.ip is the guest's address behind TRUST_PROXY proxies (P1-8). Throws at
// import for a setting that would let guests choose their own address.
// A deployed site (https FRONTEND_ORIGIN) must set it, 0 for no proxy (P5-2).
app.set("trust proxy", trustProxyFromEnv(process.env));
const trustProxyGiven = String(process.env.TRUST_PROXY ?? "").trim() !== "";
// Behind a proxy without TRUST_PROXY every guest has the proxy's address and
// they all share every limit per address: said once in the log.
let proxyWarningLogged = false;
app.use((req, res, next) => {
  if (!proxyWarningLogged && req.headers["x-forwarded-for"] && !trustProxyGiven) {
    proxyWarningLogged = true;
    console.warn("[proxy] Requests arrive through a proxy (X-Forwarded-For) but TRUST_PROXY is not set: every guest shares the proxy's address. Set TRUST_PROXY (see .env.example).");
  }
  next();
});
const PORT = process.env.PORT || 4000;
// The sites whose pages may call the API (PLAN P5-2). Throws at import on a
// value that is not a list of origins, so the server never boots open to all.
const CORS_ORIGINS = corsOriginsFrom(process.env.CORS_ORIGIN);
const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN || "http://localhost:5173";
// Throws at import, so the server never boots without a real secret.
const JWT_SECRET = requireJwtSecret(process.env);
const SALT_ROUNDS = 10;
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
// Where Google sends the guest back: this server's /auth/google/callback, as
// registered with Google (PLAN P5-1).
const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || `http://localhost:${PORT}/auth/google/callback`;
const GOOGLE_STATE_COOKIE_OPTIONS = googleStateCookieOptions(GOOGLE_REDIRECT_URI);

// The payment provider (PLAN P3-3): PayPal when PAYPAL_ENV, PAYPAL_CLIENT_ID
// and PAYPAL_CLIENT_SECRET are set (lib/payments/config.js), otherwise none and
// online payment is off. `npm run dev:local` blanks these keys (#31).
let paymentAdapter = paypalAdapterFromEnv(process.env);

// Tests swap in lib/payments/fake.js; nothing else calls this.
export const setPaymentAdapter = (adapter) => {
  paymentAdapter = adapter;
};

// The price summary (PLAN P2-7): Claude when ANTHROPIC_API_KEY is set,
// otherwise none and the summary is off. `npm run dev:local` blanks the key.
let priceAdvisor = claudePriceAdvisorFromEnv(process.env);

// Tests swap in lib/priceAdvisor/fake.js; nothing else calls this.
export const setPriceAdvisor = (advisor) => {
  priceAdvisor = advisor;
};

// Email (PLAN P4-2): Resend when RESEND_API_KEY and MAIL_FROM are set
// (lib/mailer/config.js), otherwise none and nothing that needs an email is
// offered. `npm run dev:local` prints emails to its console instead.
let mailer = mailerFromEnv(process.env);
// Booking events queue emails only while there is a mailer (PLAN P4-3).
setEmailQueueOn(Boolean(mailer));

// Tests swap in lib/mailer/fake.js (or null: email off); nothing else calls this.
export const setMailer = (next) => {
  mailer = next;
  setEmailQueueOn(Boolean(next));
};

// Villa photos (PLAN P5-4): Cloudinary when CLOUDINARY_* are set
// (lib/photoStorage/config.js), otherwise none: new photos cannot be added,
// and the photos the site has still show.
let photoStorage = photoStorageFromEnv(process.env);

// Tests swap in the Cloudinary adapter on lib/photoStorage/fakeCloudinary.js
// (or null: storage off); nothing else calls this.
export const setPhotoStorage = (next) => {
  photoStorage = next;
};

// Work done after the request is answered (making and emailing a booking
// link), so a guest's request takes as long whether or not it finds anything:
// the booking lookup says nothing about whether it found a booking, not even
// by its timing. A failure is logged; the guest asks again.
const mailsInFlight = new Set();
const afterAnswering = (label, work) => {
  const running = Promise.resolve()
    .then(work)
    .catch((error) => console.error(`[after answering] ${label} failed:`, error.message))
    .finally(() => mailsInFlight.delete(running));
  mailsInFlight.add(running);
};

// Resolves once all such work started so far has finished. For tests.
export const mailSettled = () => Promise.all([...mailsInFlight]);

// Sends the booking emails waiting in the outbox (PLAN P4-3) after the answer:
// a payment, cancel or refund may have queued some. The email-delivery job
// sends whatever this does not. One run at a time on this server (a capture
// and its webhook arrive together): a call during a run makes it look again
// once it ends, so the provider is not sent two emails at once.
let deliveringEmails = false;
let deliverEmailsAgain = false;
const deliverEmailsSoon = () => {
  if (!mailer) return;
  if (deliveringEmails) {
    deliverEmailsAgain = true;
    return;
  }
  deliveringEmails = true;
  afterAnswering("booking emails", async () => {
    try {
      do {
        deliverEmailsAgain = false;
        if (mailer) await deliverDueEmails({ mailer, frontendOrigin: FRONTEND_ORIGIN });
      } while (deliverEmailsAgain);
    } finally {
      deliveringEmails = false;
    }
  });
};

// What is stored of an emailed link's token: its SHA-256, so the stored rows
// cannot be turned back into links.
const tokenHashOf = (token) => createHash("sha256").update(token, "utf8").digest("hex");

// Security headers (PLAN P5-2). No Cross-Origin-Opener-Policy: Google
// sign-in's popup passes through /auth/google, and that header on its way
// would cut the popup off from the tab that opened it (P5-1).
app.use(helmet({ crossOriginOpenerPolicy: false }));
// Only CORS_ORIGINS get the header that lets a page read the answer.
app.use(cors({ origin: CORS_ORIGINS }));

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
app.post("/api/webhooks/paypal", express.raw({ type: () => true, limit: "1mb" }), async (req, res) => {
  const adapter = paymentAdapter;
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
    console.error("[payments] PayPal webhook handling failed:", error);
    res.status(500).json({ error: "Webhook handling failed" });
  }
});

// JSON bodies up to 1 MB (PLAN P5-2), on every route: photos no longer come
// in a body, the host's browser uploads them to the photo storage (P5-4). A
// body over the limit is a 413.
app.use(express.json({ limit: "1mb" }));

// A 429 with Retry-After, in seconds.
const sendTooMany = (res, retryAfterSeconds, body) => {
  res.set("Retry-After", String(retryAfterSeconds));
  return res.status(429).json({ ...body, retryAfterSeconds });
};

// A request of this one's network address against a limit (lib/rateLimits.js,
// P1-8, P5-2): { allowed } or { allowed: false, retryAfterSeconds }.
let unknownAddressLogged = false;
const takeAddressSlot = (req, rule) => {
  const subject = limitSubjectOf(req.ip);
  if (subject === "unknown" && !unknownAddressLogged) {
    unknownAddressLogged = true;
    console.warn("[proxy] A guest's address could not be read; such guests share one limit. Check TRUST_PROXY and the proxy's X-Forwarded-For.");
  }
  return takeRateLimitSlot({ ...rule, subject });
};

// Middleware: past `rule`'s limit for this address, `refuse` answers (a 429
// in JSON unless the route is one a browser opens) with Retry-After set. The
// slot taken is kept in res.locals, for a route that gives it back.
const tooManyJson = (req, res, retryAfterSeconds) =>
  sendTooMany(res, retryAfterSeconds, { error: TOO_MANY_REQUESTS, code: "TOO_MANY_REQUESTS" });
const limitRequests = (rule, refuse = tooManyJson) => async (req, res, next) => {
  try {
    const slot = await takeAddressSlot(req, rule);
    if (slot.allowed) {
      res.locals.limitSlotId = slot.id;
      return next();
    }
    res.set("Retry-After", String(slot.retryAfterSeconds));
    return refuse(req, res, slot.retryAfterSeconds);
  } catch (error) {
    console.error(`[limits] ${rule.bucket} could not be counted:`, error.message);
    return res.status(503).json({ error: "The server is busy. Please try again in a moment." });
  }
};

// One account created from this request's address (P1-8). Taken just before
// the account is made, so a refused or mistaken sign-up uses no slot; null
// when allowed, else the seconds until it would be.
const signupRefusedFor = async (req) => {
  const slot = await takeAddressSlot(req, LIMITS.signup);
  return slot.allowed ? null : slot.retryAfterSeconds;
};
const TOO_MANY_SIGNUPS = "Too many accounts were created from your network in the last hour. Please try again later.";

// What a guest's own account looks like to the browser: never its password
// hash or Google id (PLAN P5-1).
const accountView = (user) => ({
  id: user.id,
  email: user.email,
  name: user.name,
  role: user.role,
  email_verified_at: user.email_verified_at ?? null,
});

// A sign-in token carries the account's token_version (PLAN P5-3): a new
// password adds one, and every token made before it stops working. Tokens
// made before versions existed have none and count as 0.
const createToken = (user) => {
  return jwt.sign({ userId: user.id, role: user.role, v: Number(user.token_version ?? 0) }, JWT_SECRET, {
    expiresIn: "7d",
  });
};
const tokenIsCurrent = (payload, user) => Number(payload.v ?? 0) === Number(user.token_version ?? 0);

const authenticate = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Authorization required" });
  }

  const token = authHeader.replace("Bearer ", "");
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = await getUserById(payload.userId);
    if (!user || !tokenIsCurrent(payload, user)) {
      return res.status(401).json({ error: "Invalid token" });
    }
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
};

// The signed-in user's id on a public route, or null. A missing, malformed or
// expired token makes an anonymous request, never an error: these routes
// answer everyone. Used to show a guest their own holds as open (PLAN P1-6).
const optionalViewerId = async (req) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  try {
    const payload = jwt.verify(authHeader.slice("Bearer ".length), JWT_SECRET);
    const user = await getUserById(payload.userId);
    return user && tokenIsCurrent(payload, user) ? user.id : null;
  } catch {
    return null;
  }
};

const requireRole = (...roles) => (req, res, next) => {
  if (!req.user || !roles.includes(req.user.role)) {
    return res.status(403).json({ error: "Host access required" });
  }
  next();
};

// Validates `input` with a schema from lib/validation.js (PLAN P1-5). Returns
// the parsed data, or answers 400 with the first problem and returns null.
const validInput = (res, schema, input) => {
  const { data, error } = checkInput(schema, input);
  if (error) {
    res.status(400).json({ error });
    return null;
  }
  return data;
};

// Every route with a :villaId checks its format first, so a malformed id (a
// NUL byte used to be a database error, #38) is a 400 and never reaches a query.
app.param("villaId", (req, res, next, villaId) => {
  if (validInput(res, villaParamSchema, { villaId })) next();
});

// A villa's stay rules, the price of each of its nights (date rules, seasons,
// weekend price, base price) and its fees and long-stay discounts, from its
// properties row, date rules and seasons (PLAN P2-1, P2-3, P2-5). Quotes,
// booking totals, the availability endpoint and the public calendar all use
// it, so the calendar and the quote show what a booking accepts and is
// charged (invariant 4). A season may set the minimum stay for stays checking
// in during it: stayRulesFor(checkIn).
const loadVilla = async (villaId) => {
  const property = await getPropertyByVillaId(villaId);
  if (!property) {
    throw Object.assign(new Error("Property not found"), { status: 404 });
  }
  const basePrice = Number(property.price_per_night) || 0;
  const weekendPrice = weekendPriceOf(property);
  const [pricingRules, seasons] = await Promise.all([getDatePricingByVillaId(villaId), getSeasonsByVillaId(villaId)]);
  const stayRules = stayRulesOf(property);
  return {
    stayRules,
    stayRulesFor: (checkIn) => stayRulesOn(stayRules, seasons, checkIn),
    minNightsOn: (checkIn) => minNightsOn(seasons, checkIn, stayRules.minNights),
    basePrice,
    rateFor: (night) => nightlyRateDetail(night, basePrice, pricingRules, weekendPrice, seasons).price,
    // The same price with where it comes from (the host calendar, P2-4).
    rateDetailFor: (night) => nightlyRateDetail(night, basePrice, pricingRules, weekendPrice, seasons),
    fees: villaFees(property),
    cancellationPolicy: property.cancellation_policy,
  };
};

// The price of a stay as a booking for it is charged: the villa's stay rules
// first (so a stay never has more than max_nights nights; 400), then each
// night's rate and the villa's fees. The quote API and booking creation both
// call this, so the quote a guest is shown is the amount held and charged
// (invariant 4). 404 for an unknown villa; 409 for one without a base price
// (a villa copied from a config that had none, or an impossible one, P2-1
// review), so it is never sold for its fees alone.
//
// Returns the quote and the villa's cancellation policy, which a booking keeps
// (invariant 5, P3-1). A stored policy that is not one is a 500, never a sale
// under no policy.
const quoteStay = async ({ villaId, checkInDate, checkOutDate, guests }) => {
  const { stayRulesFor, rateFor, fees, basePrice, cancellationPolicy } = await loadVilla(villaId);
  if (!(basePrice >= 1)) {
    throw Object.assign(new Error("This villa is not open for booking yet"), { status: 409 });
  }
  const ruleError = stayRuleError({
    checkIn: checkInDate,
    checkOut: checkOutDate,
    guests,
    today: todayInVillaTz(),
    rules: stayRulesFor(checkInDate),
  });
  if (ruleError) throw Object.assign(new Error(ruleError), { status: 400 });
  const quote = stayQuote(rateFor, checkInDate, checkOutDate, fees);
  // Nor for less than 1 USD of nights after any long-stay discount (P2-3
  // review). Date rules cost at least 1 USD (012, P2-8), but a season's
  // percentage may take a cheap villa's night below it (P2-5).
  // In cents: 1.13 − 0.13 is 0.9999999999999999 in floating point.
  if (!(Math.round(quote.nightlyTotal * 100) - Math.round((quote.discount?.amount ?? 0) * 100) >= 100)) {
    throw Object.assign(new Error("This villa is not open for booking yet"), { status: 409 });
  }
  return {
    quote,
    cancellationPolicy: readCancellationPolicy(cancellationPolicy),
    // What a tier that keeps the first night keeps (P3-6): shown with the
    // quote and stored with the hold, from the same quote.
    firstNightAmount: firstNightCharge(quote),
  };
};

const isHost = (user) => ["host", "admin"].includes(user.role);

// `part` of `total`, as the same part of `amount`, half a minor unit down
// (the guest's way, #35). BigInt: the product may pass 2^53.
const shareOf = (part, amount, total) =>
  total > 0 ? Number((2n * BigInt(part) * BigInt(amount) + BigInt(total) - 1n) / (2n * BigInt(total))) : 0;

// What a payment charged, in its own currency (invariant 8): { currency,
// amountMinor }, or null when it cannot be read (an old row's currency).
const chargedBy = (payment) => {
  const currency = String(payment.currency ?? "").toUpperCase();
  try {
    const amountMinor = payment.amount_minor != null ? Number(payment.amount_minor) : toMinorUnits(payment.amount, currency);
    return amountMinor > 0 ? { currency, amountMinor } : null;
  } catch {
    return null;
  }
};

// What the guest paid for the booking, and the first night's part of it, in
// the currency it was charged in, with what was refunded of it already
// (refundedMinor: refunds that succeeded or are under way, PLAN P3-2). The
// first night is kept with the booking in USD (P3-6) and becomes the same
// share of the charge: exactly itself for PayPal, which charges USD as is. A
// booking without a payment row (or with one that cannot be read) was charged
// its USD total.
const chargeOf = (booking, payment) => {
  const totalMinor = toMinorUnits(booking.total_amount, "USD");
  const firstNightMinor = booking.first_night_amount == null ? null : toMinorUnits(booking.first_night_amount, "USD");
  const refundedMinor = payment?.refunded_minor ?? 0;
  const charged = payment ? chargedBy(payment) : null;
  if (!charged) return { currency: "USD", amountMinor: totalMinor, firstNightMinor, refundedMinor };
  return {
    ...charged,
    firstNightMinor: firstNightMinor == null ? null : shareOf(firstNightMinor, charged.amountMinor, totalMinor),
    refundedMinor,
  };
};

// "$274.00" for USD, "4000000 IDR" otherwise.
const moneyText = (minor, currency) =>
  currency === "USD" ? `$${formatMinorUnits(minor, currency)}` : `${formatMinorUnits(minor, currency)} ${currency}`;

// A refund less what was refunded of the payment already.
const netOf = ({ refundRate, refundMinor, firstNightKeptMinor, reason }, { refundedMinor, currency }) => ({
  refundRate,
  refundMinor: Math.max(0, refundMinor - refundedMinor),
  ...(firstNightKeptMinor === undefined ? {} : { firstNightKeptMinor }),
  reason: refundedMinor > 0 ? `${reason} ${moneyText(refundedMinor, currency)} of the payment was refunded separately.` : reason,
});

// What cancelling `booking` as `user` does (PLAN P3-1, P3-2). The preview
// shows it and the cancel does it, so the two never disagree. Either
//   { refused: { status, error, code } }, or
//   { action, refundRate, refundMinor, currency, reason }, action being
//     "release"      a payment hold: no payment was completed;
//     "cancel"       a confirmed booking with nothing to refund: not paid, or
//                    its payment refunded already;
//     "refund"       paid through a payment provider: `payment` gives back
//                    refundMinor, in the currency it charged (invariant 8);
//     "paid_legacy"  marked paid with no payment row (seeded or old rows):
//                    nothing to send a refund through, so the host arranges
//                    it and the booking stays paid (#8).
// The refund follows the policy the booking was made under (invariant 5), of
// what the guest paid, less what was refunded of it already
// (alreadyRefundedMinor: e.g. in PayPal's dashboard; while such a refund is
// still pending at PayPal, the cancel waits for it). A guest cancels online
// and gets the policy's refund. The host refunds everything, or with
// `refundChoice` "policy" what the policy gives a guest who asked the host to
// cancel; the host's plan of a paid booking shows that as `policyRefund`.
// `db`: the transaction the cancel decides in.
const planCancellation = async (booking, user, { db, refundChoice } = {}) => {
  if (booking.booking_status === "cancelled") {
    return { refused: { status: 400, error: "Booking is already cancelled", code: "ALREADY_CANCELLED" } };
  }
  if (booking.booking_status === "completed") {
    return { refused: { status: 400, error: "Completed bookings cannot be cancelled", code: "COMPLETED" } };
  }
  if (booking.booking_status === "pending") {
    // PayPal may be capturing it right now; a capture that lands after the
    // release is refunded by the webhook (#50).
    return { action: "release", refundRate: 0, refundMinor: 0, currency: "USD", reason: "No payment has been completed for this booking." };
  }
  const by = isHost(user) ? "host" : "guest";
  const paid = ["paid", "partially_refunded"].includes(booking.payment_status);
  const payment = paid ? await getPayingPayment(booking.id, db) : null;
  const charge = chargeOf(booking, payment);
  const stay = {
    checkInDate: booking.check_in_date,
    checkOutDate: booking.check_out_date,
    today: todayInVillaTz(),
    amountMinor: paid ? charge.amountMinor : 0,
    // Kept with the booking (P3-6); null for bookings made before, whose
    // policies never keep it.
    firstNightMinor: charge.firstNightMinor,
    policy: readCancellationPolicy(booking.cancellation_policy, { legacy: true }),
    currency: charge.currency,
  };
  const outcome = cancellationOutcome({ ...stay, by });
  if (!outcome.allowed) return { refused: { status: 409, error: outcome.reason, code: outcome.code } };
  // A refund PayPal has not finished (one made in its dashboard) may still
  // give back money or fail: what is owed is decided once it has (P3-2 review).
  if (payment?.pending_refund_minor > 0) {
    return {
      refused: {
        status: 409,
        error: "PayPal is still processing a refund for this booking. Please try again once it has finished, or contact the host.",
        code: "REFUND_IN_PROGRESS",
      },
    };
  }
  if (!paid) {
    const reason = booking.payment_status === "refunded" ? "The payment for this booking was refunded already." : "Nothing was paid for this booking.";
    return { action: "cancel", refundRate: 0, refundMinor: 0, currency: "USD", reason };
  }
  const guestAsked = policyRefund(stay);
  return {
    action: payment ? "refund" : "paid_legacy",
    ...netOf(by === "host" && refundChoice === "policy" ? guestAsked : outcome, charge),
    currency: charge.currency,
    payment,
    ...(charge.refundedMinor > 0 ? { alreadyRefundedMinor: charge.refundedMinor } : {}),
    ...(by === "host" ? { policyRefund: netOf(guestAsked, charge) } : {}),
  };
};

const amountOf = (minor, currency) => Number(formatMinorUnits(minor, currency));

// The cancellation preview's body for a plan; also sent with a 409
// REFUND_CHANGED. `refundIssued` is false: a preview sends nothing.
// `firstNightKept`: the first night's charge a tier kept (P3-6).
const firstNightKeptOf = ({ firstNightKeptMinor }, currency) =>
  firstNightKeptMinor === undefined ? {} : { firstNightKept: amountOf(firstNightKeptMinor, currency) };
const cancellationPreviewOf = (plan) => {
  if (plan.refused) return { canCancel: false, code: plan.refused.code, reason: plan.refused.error };
  const { currency } = plan;
  return {
    canCancel: true,
    refundRate: plan.refundRate,
    refundAmount: amountOf(plan.refundMinor, currency),
    ...firstNightKeptOf(plan, currency),
    ...(plan.alreadyRefundedMinor ? { alreadyRefunded: amountOf(plan.alreadyRefundedMinor, currency) } : {}),
    currency,
    reason: plan.reason,
    refundIssued: false,
    ...(plan.policyRefund
      ? {
          policyRefund: {
            refundRate: plan.policyRefund.refundRate,
            refundAmount: amountOf(plan.policyRefund.refundMinor, currency),
            ...firstNightKeptOf(plan.policyRefund, currency),
            reason: plan.policyRefund.reason,
          },
        }
      : {}),
  };
};

// What the guest is told about their money after a cancel (English, shown to
// the guest; the host's screen shows its own words). Null when nothing is
// owed. Only what is true: the host sees refunds that did not go through in
// the dashboard's list (not by email: #91), and nothing for a booking with
// no payment row.
const refundMessageOf = (plan, refund) => {
  if (plan.refundMinor === 0) return null;
  const amount = moneyText(plan.refundMinor, plan.currency);
  if (!refund) {
    return plan.action === "paid_legacy" ? `Your refund of ${amount} could not be sent online. Please contact the host about it.` : null;
  }
  if (refund.status === "succeeded") return `Your refund of ${amount} has been sent to the account you paid with. It may take a few days to show.`;
  if (refund.status === "failed") return `Your refund of ${amount} could not be sent automatically. It is listed for the host, who will arrange it.`;
  if (refund.provider_refund_id) return `Your refund of ${amount} is being processed by PayPal. It may take a few days to show.`;
  return `Your refund of ${amount} is not confirmed yet. It is listed for the host, who will make sure it is sent.`;
};

const refundView = (refund) => ({
  id: refund.id,
  status: refund.status,
  amount: amountOf(Number(refund.amount_minor), refund.currency),
  currency: refund.currency,
});

// The booking a guest may see and cancel: their own, or any for the host.
// Answers 400/404/403 itself and returns null then.
const cancellableBookingFor = async (req, res) => {
  const bookingId = parseInt(req.params.id, 10);
  if (!bookingId) {
    res.status(400).json({ error: "Invalid booking id" });
    return null;
  }
  const booking = await getBookingById(bookingId);
  if (!booking) {
    res.status(404).json({ error: "Booking not found" });
    return null;
  }
  // Both come from BIGINT columns, which db.js parses as Numbers.
  if (booking.guest_id !== req.user.id && !["host", "admin"].includes(req.user.role)) {
    res.status(403).json({ error: "Not authorized to cancel this booking" });
    return null;
  }
  return booking;
};

app.get("/api/health", (req, res) => {
  res.json({ status: "ok" });
});

app.post("/api/auth/register", limitRequests(LIMITS.register), async (req, res) => {
  // The site emails this address (P4-7): one plain address only.
  const checked = validInput(res, registrationSchema, req.body);
  if (!checked) return;
  const weak = passwordProblem(checked.password, { email: checked.email });
  if (weak) return res.status(400).json({ error: weak, code: "WEAK_PASSWORD" });

  try {
    const existing = await getUserByEmail(checked.email);
    if (existing) {
      return res.status(409).json({ error: "Email already registered" });
    }
    const retryAfterSeconds = await signupRefusedFor(req);
    if (retryAfterSeconds) {
      return sendTooMany(res, retryAfterSeconds, { error: TOO_MANY_SIGNUPS, code: "TOO_MANY_SIGNUPS" });
    }

    const passwordHash = await bcrypt.hash(checked.password, SALT_ROUNDS);
    const user = await createUser({ name: checked.name, email: checked.email, password_hash: passwordHash });
    const token = createToken(user);
    // The link that confirms the address goes out after the answer (P4-7).
    const verificationEmailSent = await sendEmailConfirmation(user);
    res.json({ user: accountView(user), token, verificationEmailSent });
  } catch (error) {
    console.error("Registration failed:", error);
    res.status(500).json({ error: "Registration failed" });
  }
});

// A bcrypt hash of nothing anyone types: compared when there is no account or
// no password, so a wrong address takes as long as a wrong password.
let noAccountHash = null;
const noAccountHashOf = async () => (noAccountHash ??= await bcrypt.hash(randomBytes(24).toString("base64url"), SALT_ROUNDS));

// A wrong password for a host or admin account (PLAN P5-3, #97), counted after
// the answer, so a host's 401 takes as long as anyone's. Too many in an hour,
// from any addresses, email the host (and log it) once an hour; nobody is
// locked out.
const countHostSignInFailure = async (user) => {
  const counted = await takeRateLimitSlot({ ...HOST_SIGN_IN_ALERT, subject: String(user.id) });
  if (counted.allowed) return;
  const alert = await takeRateLimitSlot({ ...HOST_SIGN_IN_ALERT_EMAIL, subject: String(user.id) });
  if (!alert.allowed) return;
  console.warn(`[sign-in] more than ${HOST_SIGN_IN_ALERT.limit} wrong passwords for host account ${user.id} in ${HOST_SIGN_IN_ALERT.windowMinutes} minutes`);
  const send = mailer;
  if (!send) return;
  await send.send({
    to: user.email,
    ...hostSignInAlertEmail({
      attempts: HOST_SIGN_IN_ALERT.limit,
      minutes: HOST_SIGN_IN_ALERT.windowMinutes,
      resetLink: `${FRONTEND_ORIGIN}/reset-password`,
    }),
  });
};

// Every try takes one of the address's slots before the password is checked
// (P5-2), so tries sent all at once cannot pass together; a sign-in that works
// gives its slot back (P5-3, #97), so the limit counts wrong passwords only.
app.post("/api/auth/login", limitRequests(LIMITS.login), async (req, res) => {
  const input = validInput(res, loginSchema, req.body);
  if (!input) return;
  const { email, password } = input;

  try {
    const user = await getUserByEmail(email);
    // An account made with Google has no password: a wrong one, like no account.
    const passwordMatches = await bcrypt.compare(password, user?.password_hash || (await noAccountHashOf()));
    if (!user || !user.password_hash || !passwordMatches) {
      if (user && ["host", "admin"].includes(user.role)) {
        afterAnswering("counting a host's wrong password", () => countHostSignInFailure(user));
      }
      return res.status(401).json({ error: "Invalid email or password" });
    }

    try {
      await releaseRateLimitSlot(res.locals.limitSlotId);
    } catch (error) {
      console.error("[limits] a sign-in's slot could not be given back:", error.message);
    }
    const token = createToken(user);
    res.json({ user: accountView(user), token });
  } catch (error) {
    console.error("Login failed:", error);
    res.status(500).json({ error: "Login failed" });
  }
});

// ───────────── Signing in with Google (PLAN P5-1) ─────────────
// The browser opens /auth/google?challenge=<SHA-256 of a secret it keeps>.
// Google sends the guest back to the callback, which ends on the site at
// /signin/google#code=<one-time code> (or #error=<code>). The page trades the
// code, with its secret, for the sign-in token (POST /api/auth/google/exchange).
// The token never goes in an address. lib/googleSignIn.js says why each piece.

// Where a Google sign-in ends on the site: a one-time code or an error code,
// in the fragment (sent to no server, in no Referer).
const googleSignInEnded = (res, outcome) =>
  res.redirect(`${FRONTEND_ORIGIN}/signin/google#${new URLSearchParams(outcome).toString()}`);

// Google OAuth: send the guest to Google's consent screen.
// Past its limit, a sign-in ends on the site's page, which says why.
const googleSignInLimit = limitRequests(LIMITS.googleSignIn, (req, res) => googleSignInEnded(res, { error: "TOO_MANY_REQUESTS" }));

app.get("/auth/google", googleSignInLimit, (req, res) => {
  if (!GOOGLE_CLIENT_ID) return res.status(500).send("Google OAuth is not configured.");
  const state = newGoogleState(req.query.challenge);
  if (!state) return res.status(400).send("Please start Google sign-in from the site.");
  res.cookie(GOOGLE_STATE_COOKIE, state, { ...GOOGLE_STATE_COOKIE_OPTIONS, maxAge: GOOGLE_STATE_MINUTES * 60 * 1000 });
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: GOOGLE_REDIRECT_URI,
    response_type: "code",
    scope: "openid email profile",
    prompt: "select_account",
    state,
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});

// Google OAuth callback: only for the sign-in this browser started (state),
// then trade Google's code for an id token, ask Google what it says, find,
// link or make the account, and end on the site with a one-time code.
app.get("/auth/google/callback", googleSignInLimit, async (req, res) => {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return res.status(500).send("Google OAuth not configured");
  const { state, code } = req.query;
  // A link to here from elsewhere does not end a sign-in under way: the cookie
  // is used up only by this browser's own state.
  if (!sameState(state, readCookie(req.headers.cookie, GOOGLE_STATE_COOKIE))) return googleSignInEnded(res, { error: "GOOGLE_STATE" });
  res.clearCookie(GOOGLE_STATE_COOKIE, GOOGLE_STATE_COOKIE_OPTIONS);
  if (typeof code !== "string" || !code) {
    return googleSignInEnded(res, { error: req.query.error === "access_denied" ? "GOOGLE_CANCELLED" : "GOOGLE_FAILED" });
  }

  try {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: GOOGLE_REDIRECT_URI,
        grant_type: "authorization_code",
      }),
    });
    const tokenJson = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || typeof tokenJson.id_token !== "string") {
      // Only Google's error code: a successful answer carries tokens.
      console.error("Google sign-in: no id_token from Google:", tokenRes.status, tokenJson.error ?? "");
      return googleSignInEnded(res, { error: "GOOGLE_FAILED" });
    }

    // Google checks the id token's signature and expiry and says what it holds.
    const infoRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(tokenJson.id_token)}`);
    const claims = infoRes.ok ? await infoRes.json().catch(() => null) : null;

    const byGoogleId = typeof claims?.sub === "string" && claims.sub ? await getUserByGoogleId(claims.sub) : null;
    const byEmail = !byGoogleId && typeof claims?.email === "string" && claims.email ? await getUserByEmail(claims.email) : null;
    const decision = googleSignInDecision({ claims, clientId: GOOGLE_CLIENT_ID, byGoogleId, byEmail });
    if (decision.refused) {
      if (decision.refused === "GOOGLE_FAILED") console.error("Google sign-in: Google's answer about the id token was not usable");
      return googleSignInEnded(res, { error: decision.refused });
    }

    let user = decision.user;
    if (decision.link) {
      user = await linkGoogleAccount(user.id, claims.sub, user.email);
      if (!user) return googleSignInEnded(res, { error: "GOOGLE_FAILED" });
    }
    if (decision.create) {
      if (await signupRefusedFor(req)) return googleSignInEnded(res, { error: "TOO_MANY_SIGNUPS" });
      // Kept in lower case, as sign-up keeps addresses (P5-3, #90).
      user = await createUser({ name: claims.name || claims.email, email: claims.email.trim().toLowerCase(), google_id: claims.sub });
    }
    // An address Google says it verified needs no link (P4-7).
    if (googleSignInConfirms(claims, decision.user ?? user, { foundByGoogleId: Boolean(byGoogleId) })) {
      await confirmEmailOf(user.id, user.email);
    }

    const signInCode = newSecret();
    await createGoogleSignInCode({
      userId: user.id,
      codeHash: sha256Hex(signInCode),
      challenge: challengeOfState(state),
      seconds: GOOGLE_SIGN_IN_CODE_SECONDS,
    });
    return googleSignInEnded(res, { code: signInCode });
  } catch (error) {
    console.error("Google OAuth callback failed:", error.message);
    return googleSignInEnded(res, { error: "GOOGLE_FAILED" });
  }
});

const GOOGLE_CODE_GONE = "This sign-in has expired or was already used. Please sign in with Google again.";

// Trades the one-time code a Google sign-in ended with, and the secret of the
// browser that started it, for the sign-in token. A code works once.
app.post("/api/auth/google/exchange", limitRequests(LIMITS.googleExchange), async (req, res) => {
  const { data: input } = checkInput(googleExchangeSchema, req.body);
  if (!input) return res.status(400).json({ error: GOOGLE_CODE_GONE, code: "GOOGLE_CODE_INVALID" });
  const { code, verifier } = input;
  try {
    const user = await redeemGoogleSignInCode({ codeHash: sha256Hex(code), challenge: sha256Hex(verifier) });
    if (!user) return res.status(400).json({ error: GOOGLE_CODE_GONE, code: "GOOGLE_CODE_INVALID" });
    res.json({ user: accountView(user), token: createToken(user) });
  } catch (error) {
    console.error("Google sign-in exchange failed:", error.message);
    res.status(500).json({ error: "Google sign-in failed" });
  }
});

app.get("/api/auth/me", authenticate, async (req, res) => {
  res.json({ user: accountView(req.user) });
});

// ───────────── Confirming a guest's email address (PLAN P4-7, #87) ─────────────
// A guest confirms the address on their account by opening a link sent to
// it, before they can hold dates: their booking emails and the emailed
// booking link (P4-2) go to that address.

// Emails the account a link that confirms its address, after the answer.
// False when it is not sent: there is no email to send it with, or more
// confirmation emails went out in the last hour than sign-ups need (logged).
let confirmationsPausedLoggedAt = 0;
const sendEmailConfirmation = async (user) => {
  if (!mailer) return false;
  const send = mailer;
  try {
    const slot = await takeRateLimitSlot({ bucket: "verify-email-all", subject: "all", limit: VERIFY_EMAILS_ALL_PER_HOUR, windowMinutes: 60 });
    if (!slot.allowed) {
      if (Date.now() - confirmationsPausedLoggedAt > 10 * 60 * 1000) {
        confirmationsPausedLoggedAt = Date.now();
        console.warn(
          `[mail] email confirmations paused: ${VERIFY_EMAILS_ALL_PER_HOUR} went out in the last hour, more than sign-ups need. Someone may be using sign-up to send email.`,
        );
      }
      return false;
    }
  } catch (error) {
    console.error("[mail] an email confirmation link failed:", error.message);
    return false;
  }
  afterAnswering("an email confirmation link", async () => {
    // 256 random bits; the link carries it after "#", so it never reaches a
    // server log or another site's Referer.
    const token = randomBytes(32).toString("base64url");
    await createEmailVerification({ userId: user.id, email: user.email, tokenHash: tokenHashOf(token), hours: VERIFY_LINK_HOURS });
    const link = `${FRONTEND_ORIGIN}/verify-email#${token}`;
    await send.send({ to: user.email, ...emailVerificationEmail({ link, hours: VERIFY_LINK_HOURS }) });
  });
  return true;
};

// Opens a confirmation link: once, before it expires, and only for the
// address it was sent to. It does not sign in.
app.post("/api/auth/verify-email", limitRequests(LIMITS.verifyLink), async (req, res) => {
  const input = validInput(res, emailVerificationSchema, req.body);
  if (!input) return;
  try {
    const userId = await redeemEmailVerification(tokenHashOf(input.token));
    if (!userId) {
      return res.status(410).json({
        error: "This link has expired or has been used. Sign in to send yourself a new one.",
        code: "LINK_GONE",
      });
    }
    res.json({ verified: true });
  } catch (error) {
    console.error("Confirming an email address failed:", error);
    res.status(500).json({ error: "Your email address could not be confirmed. Please try again." });
  }
});

// A new confirmation link for the signed-in account: a few an hour.
app.post("/api/auth/resend-verification", authenticate, async (req, res) => {
  if (req.user.email_verified_at) return res.json({ alreadyVerified: true });
  if (!mailer) {
    return res.status(503).json({
      error: "We cannot send email right now. Please try again later or contact us.",
      code: "MAIL_OFF",
    });
  }
  try {
    // From this network address over all its accounts, then this account in
    // the hour and the day.
    const limits = [
      { bucket: "verify-email-ip", subject: limitSubjectOf(req.ip), limit: VERIFY_EMAILS_PER_ADDRESS_PER_HOUR, windowMinutes: 60 },
      { bucket: "verify-email-account", subject: String(req.user.id), limit: VERIFY_EMAILS_PER_ACCOUNT_PER_HOUR, windowMinutes: 60 },
      { bucket: "verify-email-account-day", subject: String(req.user.id), limit: VERIFY_EMAILS_PER_ACCOUNT_PER_DAY, windowMinutes: 24 * 60 },
    ];
    for (const limit of limits) {
      const slot = await takeRateLimitSlot(limit);
      if (!slot.allowed) {
        return sendTooMany(res, slot.retryAfterSeconds, {
          error: "We have already sent you several links. Please check your inbox and spam folder, or try again later.",
          code: "TOO_MANY_VERIFICATION_EMAILS",
        });
      }
    }
    if (!(await sendEmailConfirmation(req.user))) {
      return res.status(503).json({ error: "We cannot send email right now. Please try again later or contact us.", code: "MAIL_BUSY" });
    }
    res.status(202).json({
      message: `We are sending a new link to ${req.user.email}. It works once, for ${VERIFY_LINK_HOURS} hours. If it has not arrived in a few minutes, check your spam folder.`,
    });
  } catch (error) {
    console.error("Sending an email confirmation link failed:", error);
    res.status(500).json({ error: "The link could not be sent. Please try again." });
  }
});

// ───────────── A forgotten password (PLAN P5-3) ─────────────
// The guest asks for a link with their address; it goes only to the account
// that has that address, and the answer is the same whether there is one
// (it must not tell anyone who has an account). The link opens
// /reset-password#<token> on the site, where the guest chooses a new
// password. Like the confirmation link only the token's SHA-256 is kept.

const RESET_LINK_MINUTES = 30;
const RESET_REQUESTED = {
  message: `If an account uses that address, we are sending it a link to choose a new password. The link works once, for ${RESET_LINK_MINUTES} minutes. Nothing after a few minutes? Check your spam folder.`,
};
const RESET_LINK_GONE = {
  error: "This link has expired or has been used. Ask for a new one.",
  code: "LINK_GONE",
};

// Why a reset link was not sent, in the server log at most every 10 minutes
// for each reason (the guest hears the same as always).
const resetHeldBackLoggedAt = new Map();
const logResetHeldBack = (reason, message) => {
  if (Date.now() - (resetHeldBackLoggedAt.get(reason) ?? 0) < 10 * 60 * 1000) return;
  resetHeldBackLoggedAt.set(reason, Date.now());
  console.warn(`[mail] password reset link not sent: ${message}`);
};

// Emails the account at `email`, if there is one, a reset link. Run after the
// answer, so the answer takes as long whether or not there is an account.
// A few an hour to an account from one network address, more from all of
// them, and a ceiling for the whole site (lib/rateLimits.js).
const sendPasswordReset = async (send, email, from) => {
  const user = await getUserByEmail(email);
  if (!user) return;
  const account = String(user.id);
  const fromHere = await takeRateLimitSlot({ ...PASSWORD_RESET_ACCOUNT_ADDRESS, subject: `${account}:${from}` });
  if (!fromHere.allowed) {
    return logResetHeldBack("account-address", `${PASSWORD_RESET_ACCOUNT_ADDRESS.limit} were asked for account ${account} from one network address in the last hour.`);
  }
  const forAccount = await takeRateLimitSlot({ ...PASSWORD_RESET_ACCOUNT, subject: account });
  if (!forAccount.allowed) {
    return logResetHeldBack("account", `${PASSWORD_RESET_ACCOUNT.limit} went to account ${account} in the last hour.`);
  }
  const forSite = await takeRateLimitSlot({ ...PASSWORD_RESET_ALL, subject: "all" });
  if (!forSite.allowed) {
    return logResetHeldBack("site", `${PASSWORD_RESET_ALL.limit} went out in the last hour, more than forgotten passwords need.`);
  }
  // 256 random bits, after "#": never in a server log or another site's Referer.
  const token = randomBytes(32).toString("base64url");
  await createPasswordReset({ userId: user.id, email: user.email, tokenHash: tokenHashOf(token), minutes: RESET_LINK_MINUTES });
  const link = `${FRONTEND_ORIGIN}/reset-password#${token}`;
  await send.send({ to: user.email, ...passwordResetEmail({ link, minutes: RESET_LINK_MINUTES }) });
};

app.post("/api/auth/password-reset/request", limitRequests(LIMITS.passwordResetRequest), async (req, res) => {
  const input = validInput(res, passwordResetRequestSchema, req.body);
  if (!input) return;
  const send = mailer;
  if (!send) {
    return res.status(503).json({
      error: "We cannot send email right now. Please try again later or contact us.",
      code: "MAIL_OFF",
    });
  }
  const from = limitSubjectOf(req.ip);
  afterAnswering("a password reset link", () => sendPasswordReset(send, input.email, from));
  res.status(202).json(RESET_REQUESTED);
});

// Uses a reset link: the new password must meet the rules (lib/passwords.js;
// a host's at least 12 characters), and is set once. Every sign-in made before
// it ends, the address the link went to counts as confirmed, and this browser
// is signed in.
app.post("/api/auth/password-reset", limitRequests(LIMITS.resetLink), async (req, res) => {
  const input = validInput(res, passwordResetSchema, req.body);
  if (!input) return;
  try {
    const tokenHash = tokenHashOf(input.token);
    const account = await passwordResetAccount(tokenHash);
    if (!account) return res.status(410).json(RESET_LINK_GONE);
    const minLength = ["host", "admin"].includes(account.role) ? HOST_PASSWORD_MIN : PASSWORD_MIN;
    const weak = passwordProblem(input.password, { email: account.email, minLength });
    if (weak) return res.status(400).json({ error: weak, code: "WEAK_PASSWORD" });
    const passwordHash = await bcrypt.hash(input.password, SALT_ROUNDS);
    const user = await redeemPasswordReset({ tokenHash, passwordHash });
    if (!user) return res.status(410).json(RESET_LINK_GONE);
    res.json({ user: accountView(user), token: createToken(user) });
  } catch (error) {
    console.error("Resetting a password failed:", error);
    res.status(500).json({ error: "Your password could not be changed. Please try again." });
  }
});

// The villas' content as the pages use it (PLAN P5-4): only the fields the
// content page edits. Photos come from /api/properties; the old photo fields
// and fields earlier screens wrote stay in the database, unsent.
const villaContentOf = (config) =>
  Object.fromEntries(Object.entries(config ?? {}).filter(([key]) => VILLA_CONTENT_KEYS.includes(key)));

app.get("/api/villa-configs", async (req, res) => {
  try {
    const configs = await getAllVillaConfigs();
    res.json(Object.fromEntries(Object.entries(configs).map(([villaId, config]) => [villaId, villaContentOf(config)])));
  } catch (error) {
    console.error("[GET villa-configs] FAILED:", error.message);
    res.status(500).json({ error: "Failed to fetch villa configs" });
  }
});

const MAX_VILLAS_SAVED = 20;
app.put("/api/villa-configs", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { configs } = req.body || {};
  if (!configs || typeof configs !== "object" || Array.isArray(configs)) {
    return res.status(400).json({ error: "Invalid config payload" });
  }
  if (Object.keys(configs).length > MAX_VILLAS_SAVED) {
    return res.status(400).json({ error: `configs: at most ${MAX_VILLAS_SAVED} villas` });
  }
  // A villa is created here, so its id must be one the :villaId routes accept
  // (P1-5); otherwise its photos, calendar and bookings could never be reached.
  // Its content is checked field by field (P5-4, #99).
  const content = {};
  for (const [villaId, config] of Object.entries(configs)) {
    if (!validInput(res, villaParamSchema, { villaId })) return;
    // Would set the object's prototype below instead of saving a villa.
    if (villaId === "__proto__") return res.status(400).json({ error: "configs: __proto__ is not a villa id" });
    // A page opened before photos moved to storage still sends the old photo
    // fields: they are ignored (photos are added on the photo routes). An
    // empty field (null, as older screens stored some) is left out.
    const sent =
      config && typeof config === "object" && !Array.isArray(config)
        ? Object.fromEntries(Object.entries(config).filter(([key, value]) => !VILLA_CONFIG_PHOTO_KEYS.includes(key) && value !== null))
        : config;
    const checked = villaContentSchema.safeParse(sent);
    if (!checked.success) {
      const [issue] = checked.error.issues;
      const field = issue.path.join(".");
      return res.status(400).json({ error: `${villaId}${field ? `.${field}` : ""}: ${issue.message}` });
    }
    content[villaId] = checked.data;
  }

  try {
    // A price or guest limit edited here also goes to properties (P2-1).
    await upsertVillaConfigs(content);
    res.json({ success: true });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("[PUT villa-configs] FAILED:", error.message);
    res.status(500).json({ error: "Failed to save villa configs" });
  }
});

app.get("/api/properties", async (req, res) => {
  try {
    const configs = await getAllVillaConfigs();
    const properties = {};
    for (const villaId of Object.keys(configs)) {
      const property = await getPropertyByVillaId(villaId);
      if (property) {
        const photos = await getPropertyPhotos(villaId);
        properties[villaId] = { ...property, photos };
      }
    }
    res.json(properties);
  } catch (error) {
    console.error("[GET /api/properties] FAILED:", error.message);
    res.status(500).json({ error: "Failed to fetch properties" });
  }
});

// A villa's prices, guest limit and stay rules (PLAN P2-1): properties is
// where quotes and bookings read them. Bookings already made keep their
// amounts (invariant 5).
app.put("/api/properties/:villaId", authenticate, requireRole("host", "admin"), async (req, res) => {
  const fields = validInput(res, propertyPricingSchema, req.body);
  if (!fields) return;
  try {
    const property = await updatePropertyPricing(req.params.villaId, fields, { today: todayInVillaTz() });
    if (!property) return res.status(404).json({ error: "Property not found" });
    res.json({ property });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("[PUT /api/properties/:villaId] FAILED:", error.message);
    res.status(500).json({ error: "Failed to save prices" });
  }
});

app.get("/api/properties/:villaId/photos", async (req, res) => {
  try {
    const property = await getPropertyByVillaId(req.params.villaId);
    if (!property) {
      return res.status(404).json({ error: "Property not found" });
    }
    const photos = await getPropertyPhotos(req.params.villaId);
    res.json(photos);
  } catch (error) {
    console.error("[GET /api/properties/:villaId/photos] FAILED:", error.message);
    res.status(500).json({ error: "Failed to fetch photos" });
  }
});

// The villa in the path, or null after answering 404. Photo and section
// changes act only on it (#69).
const propertyFor = async (req, res) => {
  const property = await getPropertyByVillaId(req.params.villaId);
  if (!property) res.status(404).json({ error: "Property not found" });
  return property;
};

// ───────────── Villa photos in the photo storage (PLAN P5-4) ─────────────
// The host's browser asks for a signed upload form, uploads the photo straight
// to Cloudinary with it, and adds the photo here with what Cloudinary answered
// ({ upload }). Photos never pass through this server.

const STORAGE_OFF = {
  error: "Photo storage is not set up on the server (CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET).",
  code: "STORAGE_OFF",
};
const UPLOAD_NOT_OURS = {
  error: "upload: this is not a photo uploaded with this site's form. Upload it again.",
  code: "UPLOAD_NOT_OURS",
};
const PHOTO_ADDED_ALREADY = { error: "This photo has been added already.", code: "PHOTO_ADDED_ALREADY" };

// A signed form for uploading one photo (good for an hour).
app.post("/api/photo-uploads", authenticate, requireRole("host", "admin"), (req, res) => {
  if (!photoStorage) return res.status(503).json(STORAGE_OFF);
  res.json(photoStorage.uploadForm());
});

// The address and storage id of an uploaded photo, or null after answering:
// 503 without storage, 400 unless the storage's answer is genuine and the
// photo was uploaded with a form this server signed.
const storedPhotoOf = (res, upload) => {
  if (!photoStorage) {
    res.status(503).json(STORAGE_OFF);
    return null;
  }
  if (!photoStorage.isOwnUpload(upload)) {
    res.status(400).json(UPLOAD_NOT_OURS);
    return null;
  }
  return { imageUrl: photoStorage.photoUrl(upload), storageKey: upload.public_id };
};

// A removed photo goes from the storage too, after the answer. A failure is
// logged; the photo is off the site either way.
const removeFromStorage = (photo) => {
  const storage = photoStorage;
  if (!storage || !photo?.storage_key) return;
  afterAnswering("removing a photo from the photo storage", () => storage.destroy(photo.storage_key));
};

app.post("/api/properties/:villaId/photos", authenticate, requireRole("host", "admin"), async (req, res) => {
  const input = validInput(res, photoUploadSchema, req.body);
  if (!input) return;
  try {
    const property = await propertyFor(req, res);
    if (!property) return;
    if (input.section_id && !(await propertySectionExists(property.id, input.section_id))) {
      return res.status(400).json({ error: "section_id: must be a section of this villa" });
    }
    const stored = storedPhotoOf(res, input.upload);
    if (!stored) return;
    const photo = await addPropertyPhoto({
      propertyId: property.id,
      sectionId: input.section_id ?? null,
      imageUrl: stored.imageUrl,
      storageKey: stored.storageKey,
      isCover: input.is_cover ?? false,
    });
    res.status(201).json(photo);
  } catch (error) {
    if (error.code === "23505") return res.status(409).json(PHOTO_ADDED_ALREADY);
    console.error("[POST /api/properties/:villaId/photos] FAILED:", error.message);
    res.status(500).json({ error: "Failed to add photo" });
  }
});

app.delete("/api/properties/:villaId/photos/:photoId", authenticate, requireRole("host", "admin"), async (req, res) => {
  const params = validInput(res, photoParamSchema, req.params);
  if (!params) return;
  try {
    const property = await propertyFor(req, res);
    if (!property) return;
    const photo = await deletePropertyPhoto(property.id, params.photoId);
    if (!photo) {
      return res.status(404).json({ error: "Photo not found" });
    }
    res.json({ success: true, photo });
    removeFromStorage(photo);
  } catch (error) {
    console.error("[DELETE /api/properties/:villaId/photos/:photoId] FAILED:", error.message);
    res.status(500).json({ error: "Failed to delete photo" });
  }
});

app.post("/api/properties/:villaId/photos/:photoId/set-cover", authenticate, requireRole("host", "admin"), async (req, res) => {
  const params = validInput(res, photoParamSchema, req.params);
  if (!params) return;
  try {
    const property = await propertyFor(req, res);
    if (!property) return;
    const photo = await setPropertyCover(property.id, params.photoId);
    if (!photo) {
      return res.status(404).json({ error: "Photo not found" });
    }
    res.json({ success: true, photo });
  } catch (error) {
    console.error("[POST .../set-cover] FAILED:", error.message);
    res.status(500).json({ error: "Failed to set cover photo" });
  }
});

app.put("/api/properties/:villaId/photos/reorder", authenticate, requireRole("host", "admin"), async (req, res) => {
  const input = validInput(res, photoOrderSchema, req.body);
  if (!input) return;
  try {
    const property = await propertyFor(req, res);
    if (!property) return;
    if (!(await reorderPropertyPhotos(property.id, input.photo_ids))) {
      return res.status(400).json({ error: "photo_ids: must be this villa's photos" });
    }
    res.json({ success: true });
  } catch (error) {
    console.error("[PUT /api/properties/:villaId/photos/reorder] FAILED:", error.message);
    res.status(500).json({ error: "Failed to reorder photos" });
  }
});

app.get("/api/properties/:villaId/sections", async (req, res) => {
  try {
    const property = await getPropertyByVillaId(req.params.villaId);
    if (!property) {
      return res.status(404).json({ error: "Property not found" });
    }
    const sections = await getPropertySections(req.params.villaId);
    res.json(sections);
  } catch (error) {
    console.error("[GET /api/properties/:villaId/sections] FAILED:", error.message);
    res.status(500).json({ error: "Failed to fetch sections" });
  }
});

app.post("/api/properties/:villaId/sections", authenticate, requireRole("host", "admin"), async (req, res) => {
  const input = validInput(res, sectionSchema, req.body);
  if (!input) return;
  try {
    const property = await propertyFor(req, res);
    if (!property) return;
    const section = await createPropertySection({
      propertyId: property.id,
      sectionKey: input.section_key,
      sectionName: input.section_name,
    });
    res.status(201).json(section);
  } catch (error) {
    console.error("[POST /api/properties/:villaId/sections] FAILED:", error.message);
    res.status(500).json({ error: "Failed to create section" });
  }
});

app.delete("/api/properties/:villaId/sections/:sectionId", authenticate, requireRole("host", "admin"), async (req, res) => {
  const params = validInput(res, sectionParamSchema, req.params);
  if (!params) return;
  try {
    const property = await propertyFor(req, res);
    if (!property) return;
    const section = await deletePropertySection(property.id, params.sectionId);
    if (!section) {
      return res.status(404).json({ error: "Section not found" });
    }
    res.json({ success: true, section });
  } catch (error) {
    console.error("[DELETE /api/properties/:villaId/sections/:sectionId] FAILED:", error.message);
    res.status(500).json({ error: "Failed to delete section" });
  }
});

app.put("/api/properties/:villaId/sections/reorder", authenticate, requireRole("host", "admin"), async (req, res) => {
  const input = validInput(res, sectionOrderSchema, req.body);
  if (!input) return;
  try {
    const property = await propertyFor(req, res);
    if (!property) return;
    if (!(await reorderPropertySections(property.id, input.section_ids))) {
      return res.status(400).json({ error: "section_ids: must be this villa's sections" });
    }
    res.json({ success: true });
  } catch (error) {
    console.error("[PUT /api/properties/:villaId/sections/reorder] FAILED:", error.message);
    res.status(500).json({ error: "Failed to reorder sections" });
  }
});

app.post("/api/properties/:villaId/sections/:sectionId/photos", authenticate, requireRole("host", "admin"), async (req, res) => {
  const params = validInput(res, sectionParamSchema, req.params);
  if (!params) return;
  const input = validInput(res, sectionPhotoUploadSchema, req.body);
  if (!input) return;
  try {
    const property = await propertyFor(req, res);
    if (!property) return;
    if (!(await propertySectionExists(property.id, params.sectionId))) {
      return res.status(404).json({ error: "Section not found" });
    }
    const stored = storedPhotoOf(res, input.upload);
    if (!stored) return;
    const photo = await addSectionPhoto({
      propertyId: property.id,
      sectionId: params.sectionId,
      imageUrl: stored.imageUrl,
      storageKey: stored.storageKey,
    });
    res.status(201).json(photo);
  } catch (error) {
    if (error.code === "23505") return res.status(409).json(PHOTO_ADDED_ALREADY);
    console.error("[POST /api/properties/:villaId/sections/:sectionId/photos] FAILED:", error.message);
    res.status(500).json({ error: "Failed to add section photo" });
  }
});

app.delete("/api/properties/:villaId/sections/:sectionId/photos/:photoId", authenticate, requireRole("host", "admin"), async (req, res) => {
  const params = validInput(res, sectionPhotoParamSchema, req.params);
  if (!params) return;
  try {
    const property = await propertyFor(req, res);
    if (!property) return;
    const photo = await deleteSectionPhoto(property.id, params.sectionId, params.photoId);
    if (!photo) {
      return res.status(404).json({ error: "Photo not found" });
    }
    res.json({ success: true, photo });
    removeFromStorage(photo);
  } catch (error) {
    console.error("[DELETE .../photos/:photoId] FAILED:", error.message);
    res.status(500).json({ error: "Failed to delete section photo" });
  }
});

app.post("/api/admin/migrate", authenticate, requireRole("admin"), async (req, res) => {
  try {
    const result = await migrateVillaConfigsToNewTables();
    res.json(result);
  } catch (error) {
    console.error("[POST /api/admin/migrate] FAILED:", error.message);
    res.status(500).json({ error: "Migration failed" });
  }
});

app.get("/api/bookings/me", authenticate, async (req, res) => {
  try {
    const bookings = await getBookingsByUserId(req.user.id);
    res.json({ bookings });
  } catch (error) {
    console.error("Failed to fetch user bookings:", error);
    res.status(500).json({ error: "Failed to fetch bookings" });
  }
});

app.get("/api/bookings", authenticate, async (req, res) => {
  if (!["host", "admin"].includes(req.user.role)) {
    return res.status(403).json({ error: "Host access required" });
  }

  try {
    const bookings = await getAllBookings();
    res.json({ bookings });
  } catch (error) {
    console.error("Failed to fetch all bookings:", error);
    res.status(500).json({ error: "Failed to fetch bookings" });
  }
});

app.get("/api/blocked-dates", authenticate, async (req, res) => {
  if (!["host", "admin"].includes(req.user.role)) {
    return res.status(403).json({ error: "Host access required" });
  }

  try {
    const { blockedDates, importedDates } = await getAllBlockedDates();
    res.json({ blockedDates, importedDates });
  } catch (error) {
    console.error("Failed to fetch blocked dates:", error);
    res.status(500).json({ error: "Failed to fetch blocked dates" });
  }
});

// Host blocks cover the nights [startDate, endDate), like stays (PLAN P1-3).
// Dates are checked strictly: DATE columns are read back as YYYY-MM-DD only
// (lib/pgTypes.js), so one stored "0050-01-01" or "2031-07-08 BC" would make
// every later read of the blocks fail.
app.post("/api/properties/:villaId/blocks", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  const input = validInput(res, blockRequestSchema, req.body);
  if (!input) return;
  const { startDate, endDate, reason } = input;

  try {
    const property = await getPropertyByVillaId(villaId);
    if (!property) {
      return res.status(404).json({ error: "Property not found" });
    }
    // Checked and inserted under the villa lock that booking creation also
    // takes, so a booking and a block never land on the same night.
    const block = await createBlockUnlessBooked({ villaId, startDate, endDate, reason: reason?.trim() || null });
    if (!block) {
      return res.status(409).json({
        error: "These dates include a booking or a guest's payment hold and cannot be blocked",
      });
    }
    res.status(201).json({ block });
  } catch (error) {
    console.error("Failed to block dates:", error);
    res.status(500).json({ error: "Failed to block dates" });
  }
});

// Unblocks the nights [startDate, endDate) given in the query string. Parts of
// a longer block outside that range stay blocked, and so do nights imported
// from another channel (importedKept: true when one of them is in the range).
app.delete("/api/properties/:villaId/blocks", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  const input = validInput(res, unblockQuerySchema, req.query);
  if (!input) return;
  const { startDate, endDate } = input;

  try {
    const property = await getPropertyByVillaId(villaId);
    if (!property) {
      return res.status(404).json({ error: "Property not found" });
    }
    const { importedKept } = await unblockNights(villaId, startDate, endDate);
    res.json({ success: true, importedKept });
  } catch (error) {
    console.error("Failed to unblock dates:", error);
    res.status(500).json({ error: "Failed to unblock dates" });
  }
});

// ───────────── Channel calendars, iCal (PLAN P1-7) ─────────────

const EXPORT_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/;
const newExportToken = () => randomBytes(24).toString("base64url");
const exportPathOf = (villaId, token) => `/ical/${encodeURIComponent(villaId)}/${token}.ics`;
const sameToken = (expected, given) =>
  typeof expected === "string" &&
  expected.length === given.length &&
  timingSafeEqual(Buffer.from(expected), Buffer.from(given));

const notFoundText = (res) => res.status(404).type("text/plain").send("Not found");

// Public, for other channels to import: the villa's confirmed stays and the
// host's own blocks as all-day "Not available" events. Nothing about guests or
// bookings (invariant 10). The token is the only key; a wrong one is the same
// 404 as an unknown villa.
app.get(
  "/ical/:villaId/:token.ics",
  limitRequests(LIMITS.calendarExport, (req, res) => res.status(429).type("text/plain").send(TOO_MANY_REQUESTS)),
  async (req, res) => {
  const { villaId, token } = req.params;
  res.set("Cache-Control", "no-store");
  res.set("X-Robots-Tag", "noindex");
  if (!EXPORT_TOKEN_PATTERN.test(token)) return notFoundText(res);
  try {
    const stored = await getIcalExportToken(villaId);
    if (!sameToken(stored, token)) return notFoundText(res);
    const property = await getPropertyByVillaId(villaId);
    if (!property) return notFoundText(res);
    const ranges = (await getExportRanges(villaId, todayInVillaTz())).map((range) => ({
      uid: exportUid(token, range.kind, range.id),
      start: range.start_date,
      end: range.end_date,
    }));
    res
      .type("text/calendar; charset=utf-8")
      .send(buildCalendar({ name: `${property.title || villaId} - Sentilow`, ranges, stamp: icalTimestamp() }));
  } catch (error) {
    console.error("iCal export failed:", error.message);
    res.status(500).type("text/plain").send("Calendar unavailable");
  }
});

const calendarView = (calendar) => ({
  id: calendar.id,
  name: calendar.name,
  url: calendar.url,
  lastSyncedAt: calendar.last_synced_at,
  lastError: calendar.last_error,
  importedStays: calendar.imported_stays,
  // The last feed was empty and is held back until the host releases it.
  needsConfirmation: calendar.last_error === EMPTY_FEED_HELD,
});

const conflictView = (conflict) => ({
  bookingId: conflict.booking_id,
  bookingNumber: conflict.booking_number,
  villaId: conflict.villa_id,
  bookingStatus: conflict.booking_status,
  checkIn: conflict.check_in_date,
  checkOut: conflict.check_out_date,
  calendarId: conflict.calendar_id,
  channel: conflict.channel,
  overlapStart: conflict.start_date,
  overlapEnd: conflict.end_date,
});

// The villa's export path, its channel calendars and the direct bookings that
// clash with an imported one.
app.get("/api/properties/:villaId/ical", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  try {
    if (!(await getPropertyByVillaId(villaId))) return res.status(404).json({ error: "Property not found" });
    const token = await ensureIcalExportToken(villaId, newExportToken());
    const calendars = await listExternalCalendars(villaId);
    const conflicts = (await getImportConflicts(todayInVillaTz())).filter((c) => c.villa_id === villaId);
    res.json({
      exportPath: exportPathOf(villaId, token),
      syncIntervalMinutes: SYNC_INTERVAL_MINUTES,
      calendars: calendars.map(calendarView),
      conflicts: conflicts.map(conflictView),
    });
  } catch (error) {
    console.error("Failed to load channel calendars:", error.message);
    res.status(500).json({ error: "Failed to load channel calendars" });
  }
});

// Every villa's clashes and the channel calendars whose last sync failed (or
// is held back), for the dashboard's warning: a calendar that stopped syncing
// leaves its nights as they were, which the host must know about.
app.get("/api/ical/conflicts", authenticate, requireRole("host", "admin"), async (req, res) => {
  try {
    const conflicts = await getImportConflicts(todayInVillaTz());
    const failing = (await listAllExternalCalendars()).filter((c) => c.last_error);
    res.json({
      conflicts: conflicts.map(conflictView),
      failingCalendars: failing.map((c) => ({ villaId: c.villa_id, ...calendarView(c) })),
    });
  } catch (error) {
    console.error("Failed to load channel conflicts:", error.message);
    res.status(500).json({ error: "Failed to load channel conflicts" });
  }
});

// A new export URL; the old one stops working.
app.post("/api/properties/:villaId/ical/export-token", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  try {
    if (!(await getPropertyByVillaId(villaId))) return res.status(404).json({ error: "Property not found" });
    const token = await replaceIcalExportToken(villaId, newExportToken());
    res.json({ exportPath: exportPathOf(villaId, token) });
  } catch (error) {
    console.error("Failed to replace the export link:", error.message);
    res.status(500).json({ error: "Failed to replace the export link" });
  }
});

const syncOutcomeView = (outcome) =>
  outcome.ok
    ? { ok: true, result: outcome.result }
    : { ok: false, error: outcome.error, needsConfirmation: Boolean(outcome.needsConfirmation) };

// Adds a channel calendar and imports it once right away. The calendar is kept
// even if that first import fails (the error shows on it).
app.post("/api/properties/:villaId/ical/calendars", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  const input = validInput(res, externalCalendarSchema, req.body);
  if (!input) return;
  let url;
  try {
    url = checkFeedUrl(input.url).href;
  } catch (error) {
    return res.status(400).json({ error: `url: ${error instanceof FeedError ? error.message : "not a calendar address"}` });
  }
  try {
    if (!(await getPropertyByVillaId(villaId))) return res.status(404).json({ error: "Property not found" });
    const calendarId = await createExternalCalendar({ villaId, name: input.name, url });
    const sync = syncOutcomeView(await syncExternalCalendar(await getExternalCalendar(villaId, calendarId)));
    res.status(201).json({ calendar: calendarView(await getExternalCalendar(villaId, calendarId)), sync });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to add a channel calendar:", error.message);
    res.status(500).json({ error: "Failed to add the channel calendar" });
  }
});

app.delete("/api/properties/:villaId/ical/calendars/:calendarId", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  const input = validInput(res, calendarParamSchema, { calendarId: req.params.calendarId });
  if (!input) return;
  try {
    const removed = await deleteExternalCalendar(villaId, input.calendarId);
    if (!removed) return res.status(404).json({ error: "Channel calendar not found" });
    res.json({ success: true, removedStays: removed.removedStays });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to remove a channel calendar:", error.message);
    res.status(500).json({ error: "Failed to remove the channel calendar" });
  }
});

// "Sync now". A feed that cannot be fetched, read or saved is a 502 and
// changes nothing. An empty feed while the calendar still blocks nights is a
// 409 (needsConfirmation) and changes nothing, unless { releaseAll: true }.
app.post("/api/properties/:villaId/ical/calendars/:calendarId/sync", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  const input = validInput(res, calendarParamSchema, { calendarId: req.params.calendarId });
  if (!input) return;
  const options = validInput(res, calendarSyncSchema, req.body ?? {});
  if (!options) return;
  try {
    const calendar = await getExternalCalendar(villaId, input.calendarId);
    if (!calendar) return res.status(404).json({ error: "Channel calendar not found" });
    const outcome = syncOutcomeView(await syncExternalCalendar(calendar, { releaseAll: options.releaseAll === true }));
    const after = await getExternalCalendar(villaId, input.calendarId);
    const status = outcome.ok ? 200 : outcome.needsConfirmation ? 409 : 502;
    res.status(status).json({ ...outcome, calendar: after && calendarView(after) });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Channel calendar sync failed:", error.message);
    res.status(500).json({ error: "Failed to sync the channel calendar" });
  }
});

// Listings like the villa on other channels, with the prices the host read
// there, against the villa's own (PLAN P2-6, D13). The host types everything;
// the server never opens the links. Host and admin only: none of it is on a
// public route. Every answer is the whole report, so the screen redraws from it.
const PROPERTY_NOT_FOUND = { error: "Property not found" };
const LISTING_NOT_FOUND = { error: "Listing not found" };
// The report and the villa's specs it leaves out (for the price summary).
const loadCompetitorReport = async (villaId) => {
  const property = await getPropertyByVillaId(villaId);
  if (!property) throw Object.assign(new Error(PROPERTY_NOT_FOUND.error), { status: 404 });
  const config = await getVillaConfig(villaId);
  const report = marketReport({
    ours: ourMarketValues(property, config),
    listings: (await listCompetitorListings(villaId)).map(listingFromRow),
    today: todayInVillaTz(),
  });
  return {
    report: {
      ...report,
      maxListings: MAX_COMPETITORS_PER_VILLA,
      staleAfterDays: STALE_AFTER_DAYS,
      priceAdvice: { available: priceAdvisor !== null, perHour: PRICE_ADVICE_PER_HOUR },
      listingExtract: { available: priceAdvisor !== null, perHour: LISTING_EXTRACTS_PER_HOUR, maxLength: LISTING_TEXT_MAX },
    },
    villa: { maxGuests: property.capacity, baths: config?.baths ?? property.baths },
  };
};
const competitorReport = async (villaId) => (await loadCompetitorReport(villaId)).report;
const withListing = (report, listingId) => ({
  ...report,
  listing: report.listings.find((listing) => listing.id === listingId) ?? null,
});

app.get("/api/properties/:villaId/competitors", authenticate, requireRole("host", "admin"), async (req, res) => {
  try {
    res.json(await competitorReport(req.params.villaId));
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to load comparable listings:", error.message);
    res.status(500).json({ error: "Failed to load comparable listings" });
  }
});

app.post("/api/properties/:villaId/competitors", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  const fields = validInput(res, competitorListingSchema, req.body);
  if (!fields) return;
  try {
    if (!(await getPropertyByVillaId(villaId))) return res.status(404).json(PROPERTY_NOT_FOUND);
    const row = await createCompetitorListing(villaId, fields, MAX_COMPETITORS_PER_VILLA);
    res.status(201).json(withListing(await competitorReport(villaId), row.id));
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to add a comparable listing:", error.message);
    res.status(500).json({ error: "Failed to add the listing" });
  }
});

app.put("/api/properties/:villaId/competitors/:listingId", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  const param = validInput(res, competitorParamSchema, { listingId: req.params.listingId });
  if (!param) return;
  const fields = validInput(res, competitorListingSchema, req.body);
  if (!fields) return;
  try {
    const row = await updateCompetitorListing(villaId, param.listingId, fields);
    if (!row) return res.status(404).json(LISTING_NOT_FOUND);
    res.json(withListing(await competitorReport(villaId), row.id));
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to save a comparable listing:", error.message);
    res.status(500).json({ error: "Failed to save the listing" });
  }
});

app.delete("/api/properties/:villaId/competitors/:listingId", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  const param = validInput(res, competitorParamSchema, { listingId: req.params.listingId });
  if (!param) return;
  try {
    if (!(await deleteCompetitorListing(villaId, param.listingId))) return res.status(404).json(LISTING_NOT_FOUND);
    res.json(await competitorReport(villaId));
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to remove a comparable listing:", error.message);
    res.status(500).json({ error: "Failed to remove the listing" });
  }
});

// A summary in Korean and price suggestions from Claude for the villa's
// comparison (PLAN P2-7). Only on the host's click; each is a paid call, so one
// at a time per villa and at most PRICE_ADVICE_PER_HOUR an hour. Only the
// comparison is sent (lib/priceAdvice.js); a suggestion changes no price.
//   503  ANTHROPIC_API_KEY not set     404  no such villa
//   409  no listing with the villa's bedroom count, or a summary already running
//   429  the hour's summaries are used up    502  no usable answer from Claude
const ADVICE_OFF = { error: "The price summary is off: ANTHROPIC_API_KEY is not set on the server" };
const ADVICE_FAILED = {
  unavailable: "Claude could not be reached. Try again in a few minutes.",
  rejected: "The Claude API refused the request. Check ANTHROPIC_API_KEY and the account's credit.",
  refused: "Claude declined to write this summary. Try again later.",
  incomplete: "The summary came back incomplete. Try again.",
  invalid: "The summary could not be read. Try again.",
};
const adviceRunning = new Set(); // villa ids
app.post("/api/properties/:villaId/competitors/advice", authenticate, requireRole("host", "admin"), async (req, res) => {
  const advisor = priceAdvisor;
  if (!advisor) return res.status(503).json(ADVICE_OFF);
  const { villaId } = req.params;
  if (adviceRunning.has(villaId)) {
    return res.status(409).json({ error: "A summary for this villa is already being written. Wait for it to finish." });
  }
  adviceRunning.add(villaId);
  try {
    const { report, villa } = await loadCompetitorReport(villaId);
    if (report.comparison.similarCount === 0) {
      return res.status(409).json({ error: "Add a listing with the same number of bedrooms as the villa first." });
    }
    const slot = await takeRateLimitSlot({ bucket: "price-advice", subject: villaId, limit: PRICE_ADVICE_PER_HOUR, windowMinutes: 60 });
    if (!slot.allowed) {
      return sendTooMany(res, slot.retryAfterSeconds, {
        error: `At most ${PRICE_ADVICE_PER_HOUR} summaries per villa an hour. Try again later.`,
      });
    }
    let answer;
    try {
      answer = await advisor.advise(priceAdviceRequest(report, { today: todayInVillaTz(), villa }));
    } catch (error) {
      if (!(error instanceof PriceAdvisorError)) throw error;
      console.error(`[price-advice] ${villaId}: ${error.kind}${error.status ? ` (HTTP ${error.status})` : ""}: ${error.message}`);
      return res.status(502).json({ error: ADVICE_FAILED[error.kind] ?? ADVICE_FAILED.unavailable });
    }
    const advice = readPriceAdvice(answer.output, report.ours);
    if (!advice) {
      console.error(`[price-advice] ${villaId}: the answer has no summary`);
      return res.status(502).json({ error: ADVICE_FAILED.invalid });
    }
    res.json({
      ...advice,
      model: answer.model,
      basedOn: { similarCount: report.comparison.similarCount, staleCount: report.comparison.staleCount },
    });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Price summary failed:", error.message);
    res.status(500).json({ error: "Failed to write the price summary" });
  } finally {
    adviceRunning.delete(villaId);
  }
});

// The add form's fields read by Claude from the text of a listing page the
// host pasted (PLAN P2-10). The server opens no page (D13) and saves nothing:
// the host checks the values and saves them with the add form. Only the pasted
// text is sent (lib/listingExtract.js). Each is a paid call, so one at a time
// per villa and at most LISTING_EXTRACTS_PER_HOUR an hour. The pasted text is
// not logged.
//   503  ANTHROPIC_API_KEY not set     400  no text, or too short or long
//   404  no such villa      409  one already running for the villa
//   429  the hour's are used up        502  no usable answer from Claude
const EXTRACT_OFF = { error: "Reading listings with Claude is off: ANTHROPIC_API_KEY is not set on the server" };
const EXTRACT_FAILED = {
  unavailable: "Claude could not be reached. Try again in a few minutes.",
  rejected: "The Claude API refused the request. Check ANTHROPIC_API_KEY and the account's credit.",
  refused: "Claude declined to read this text. Fill in the form by hand.",
  incomplete: "The answer came back incomplete. Try again with less text.",
  invalid: "The answer could not be read. Try again.",
};
const extractRunning = new Set(); // villa ids
app.post("/api/properties/:villaId/competitors/extract", authenticate, requireRole("host", "admin"), async (req, res) => {
  const advisor = priceAdvisor;
  if (!advisor) return res.status(503).json(EXTRACT_OFF);
  const input = validInput(res, listingTextSchema, req.body);
  if (!input) return;
  const { villaId } = req.params;
  if (extractRunning.has(villaId)) {
    return res.status(409).json({ error: "Claude is already reading a listing for this villa. Wait for it to finish." });
  }
  extractRunning.add(villaId);
  try {
    if (!(await getPropertyByVillaId(villaId))) return res.status(404).json(PROPERTY_NOT_FOUND);
    const slot = await takeRateLimitSlot({ bucket: "listing-extract", subject: villaId, limit: LISTING_EXTRACTS_PER_HOUR, windowMinutes: 60 });
    if (!slot.allowed) {
      return sendTooMany(res, slot.retryAfterSeconds, {
        error: `At most ${LISTING_EXTRACTS_PER_HOUR} listings read per villa an hour. Try again later or fill in the form by hand.`,
      });
    }
    let answer;
    try {
      answer = await advisor.advise(listingExtractRequest(input.text, { today: todayInVillaTz() }));
    } catch (error) {
      if (!(error instanceof PriceAdvisorError)) throw error;
      console.error(`[listing-extract] ${villaId}: ${error.kind}${error.status ? ` (HTTP ${error.status})` : ""}: ${error.message}`);
      return res.status(502).json({ error: EXTRACT_FAILED[error.kind] ?? EXTRACT_FAILED.unavailable });
    }
    const extracted = readListingExtract(answer.output);
    if (!extracted) {
      console.error(`[listing-extract] ${villaId}: the answer is not an object`);
      return res.status(502).json({ error: EXTRACT_FAILED.invalid });
    }
    res.json({ ...extracted, model: answer.model });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Reading a listing failed:", error.message);
    res.status(500).json({ error: "Failed to read the listing" });
  } finally {
    extractRunning.delete(villaId);
  }
});

// Public: which nights of [from, to) can be booked, their price, and the
// villa's stay rules (P1-5). Says nothing about who booked or why a night is
// blocked (invariant 10). A signed-in guest's own holds count as open for
// them (P1-6); the answer then differs per user, hence Vary.
app.get("/api/properties/:villaId/calendar", async (req, res) => {
  const { villaId } = req.params;
  const input = validInput(res, calendarQuerySchema, req.query);
  if (!input) return;
  const { from, to } = input;
  res.vary("Authorization");

  try {
    const { stayRules, rateFor, minNightsOn: minNightsFrom } = await loadVilla(villaId);
    const takenRanges = await getTakenRanges(villaId, from, to, undefined, {
      openHoldsOf: await optionalViewerId(req),
    });
    const today = todayInVillaTz();
    const windowEnd = bookingWindowEnd(today, stayRules);
    res.json({
      villaId,
      from,
      to,
      stayRules: {
        minNights: stayRules.minNights,
        maxNights: stayRules.maxNights,
        maxGuests: stayRules.maxGuests,
        lastCheckOut: windowEnd,
      },
      // Each day's minNights: the fewest nights of a stay checking in that
      // day (a season's, else stayRules.minNights; P2-5).
      days: calendarDays({ from, to, today, windowEnd, takenRanges, rateFor }).map((day) => ({
        ...day,
        minNights: minNightsFrom(day.date),
      })),
    });
  } catch (error) {
    if (isAnswerError(error)) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error("Calendar failed:", error);
    res.status(500).json({ error: "Failed to load calendar" });
  }
});

// The host's price calendar (PLAN P2-4): for each night of [from, to) its price
// and where the price comes from (lib/pricing.js, as quotes charge it), the
// fewest nights of a stay checking in that day, and what holds the night; and
// the bookings holding nights with the amount each was booked for. A booking
// keeps that amount when prices change later (invariant 5): the calendar's
// prices are what a new booking would pay. Hosts and admins only, as it names
// bookings (invariant 10); it says nothing about who the guests are.
app.get("/api/properties/:villaId/host-calendar", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  const input = validInput(res, calendarQuerySchema, req.query);
  if (!input) return;
  const { from, to } = input;

  try {
    const { stayRules, rateDetailFor, minNightsOn: minNightsFrom } = await loadVilla(villaId);
    const { bookings, blocks } = await getHostCalendarHolds(villaId, from, to);
    const today = todayInVillaTz();
    res.json({
      villaId,
      from,
      to,
      today,
      stayRules: {
        minNights: stayRules.minNights,
        maxNights: stayRules.maxNights,
        maxGuests: stayRules.maxGuests,
        lastCheckOut: bookingWindowEnd(today, stayRules),
      },
      days: hostCalendarDays({ from, to, rateDetailFor, minNightsOn: minNightsFrom, blocks, bookings }),
      bookings: bookings.map((row) => ({
        id: row.id,
        bookingNumber: row.booking_number,
        checkInDate: row.check_in_date,
        checkOutDate: row.check_out_date,
        nights: row.nights,
        guests: row.guests,
        totalAmount: Number(row.total_amount),
        status: row.booking_status,
        paymentStatus: row.payment_status,
        holdExpiresAt: row.booking_status === "pending" ? row.hold_expires_at : null,
      })),
    });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Host calendar failed:", error.message);
    res.status(500).json({ error: "Failed to load the calendar" });
  }
});

app.get("/api/properties/:villaId/pricing", async (req, res) => {
  try {
    const pricing = await getDatePricingByVillaId(req.params.villaId);
    res.json(pricing);
  } catch (error) {
    console.error("Failed to fetch pricing:", error);
    res.status(500).json({ error: "Failed to fetch pricing" });
  }
});

// Price rules (PLAN P2-2). A rule prices every night from its start to its end
// day, both included; two rules of a villa never share a day, so a night has
// at most one rule price. Saving over a day that already has one is a 409
// naming those days: the host edits or removes that rule first.
const PRICE_RULE_NOT_FOUND = { error: "Price rule not found" };
const DATES_LISTED = 10;

// The 409 for a save whose days `wanted` (sorted) meet the `conflicts` rules.
const priceRuleConflict = (res, wanted, conflicts) => {
  const details = conflicts.map((rule) => ({
    id: rule.id,
    startDate: rule.start_date,
    endDate: rule.end_date,
    pricePerNight: Number(rule.price_per_night),
    dates: wanted.filter((date) => date >= rule.start_date && date <= rule.end_date),
  }));
  // Each day once: rules saved before P2-2 could overlap each other until
  // 012 required them not to (P2-8).
  const dates = [...new Set(details.flatMap((rule) => rule.dates))].sort();
  const listed = dates.slice(0, DATES_LISTED).join(", ") + (dates.length > DATES_LISTED ? ` and ${dates.length - DATES_LISTED} more` : "");
  const rules = details.map((rule) => `${rule.startDate} ~ ${rule.endDate} at $${rule.pricePerNight}`).join("; ");
  res.status(409).json({
    error: `These dates already have a price: ${listed} (set ${rules}). Edit or remove that price first.`,
    conflicts: details,
  });
};
// Every day from startDate to endDate, both included, without making the day
// after endDate (there is none after 9999-12-31).
const daysOfRange = (startDate, endDate) => [...eachNight(startDate, endDate), endDate];

// { startDate, endDate, pricePerNight, label } adds one rule (answering the
// row); { dates, pricePerNight, label } prices days picked one by one, as one
// rule per run of days in a row, all or none (answering { rules }).
app.post("/api/properties/:villaId/pricing", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  const byDates = Boolean(req.body) && Object.hasOwn(req.body, "dates");
  const fields = validInput(res, byDates ? priceDatesSchema : priceRuleSchema, req.body);
  if (!fields) return;
  const ranges = byDates ? consecutiveRuns(fields.dates) : [{ startDate: fields.startDate, endDate: fields.endDate }];
  try {
    if (!(await getPropertyByVillaId(villaId))) return res.status(404).json(PROPERTY_NOT_FOUND);
    const saved = await createPriceRules(villaId, ranges, fields);
    if (saved.conflicts) {
      return priceRuleConflict(res, byDates ? fields.dates : daysOfRange(fields.startDate, fields.endDate), saved.conflicts);
    }
    res.status(201).json(byDates ? { rules: saved.rules } : saved.rules[0]);
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to save a price rule:", error.message);
    res.status(500).json({ error: "Failed to save the price" });
  }
});

app.put("/api/properties/:villaId/pricing/:pricingId", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  const param = validInput(res, priceRuleParamSchema, { pricingId: req.params.pricingId });
  if (!param) return;
  const fields = validInput(res, priceRuleEditSchema, req.body);
  if (!fields) return;
  try {
    const saved = await updatePriceRule(villaId, param.pricingId, fields);
    if (saved.notFound) return res.status(404).json(PRICE_RULE_NOT_FOUND);
    if (saved.conflicts) return priceRuleConflict(res, daysOfRange(fields.startDate, fields.endDate), saved.conflicts);
    res.json(saved.rule);
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to edit a price rule:", error.message);
    res.status(500).json({ error: "Failed to save the price" });
  }
});

app.delete("/api/properties/:villaId/pricing/:pricingId", authenticate, requireRole("host", "admin"), async (req, res) => {
  const param = validInput(res, priceRuleParamSchema, { pricingId: req.params.pricingId });
  if (!param) return;
  try {
    if (!(await deletePriceRule(req.params.villaId, param.pricingId))) return res.status(404).json(PRICE_RULE_NOT_FOUND);
    res.json({ success: true });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to remove a price rule:", error.message);
    res.status(500).json({ error: "Failed to remove the price" });
  }
});

// Seasons (PLAN P2-5, lib/seasons.js). Prices are public, as quotes are, so
// anyone may read a villa's seasons; hosts and admins change them. Two seasons
// of one kind never share a night: saving over one is a 409 naming it.
const SEASON_NOT_FOUND = { error: "Season not found" };
// A season's minimum stay must fit the villa's longest stay, or no stay could
// check in during it (checked under the seasons' lock, #70).
const seasonTooLong = (res, villaMaxNights) =>
  res.status(400).json({ error: `minNights: must not be more than the villa's longest stay (${villaMaxNights} nights)` });
const seasonConflict = (res, conflicts) =>
  res.status(409).json({
    error: `These dates already have a season: ${conflicts
      .map((season) => `${season.name} (${seasonDatesText(season)})`)
      .join("; ")}. Edit or remove that season first.`,
    conflicts,
  });

app.get("/api/properties/:villaId/seasons", async (req, res) => {
  try {
    if (!(await getPropertyByVillaId(req.params.villaId))) return res.status(404).json(PROPERTY_NOT_FOUND);
    res.json(await getSeasonsByVillaId(req.params.villaId));
  } catch (error) {
    console.error("Failed to fetch seasons:", error.message);
    res.status(500).json({ error: "Failed to fetch seasons" });
  }
});

app.post("/api/properties/:villaId/seasons", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { villaId } = req.params;
  const fields = validInput(res, seasonSchema, req.body);
  if (!fields) return;
  try {
    if (!(await getPropertyByVillaId(villaId))) return res.status(404).json(PROPERTY_NOT_FOUND);
    const saved = await createSeason(villaId, fields);
    if (saved.villaMaxNights) return seasonTooLong(res, saved.villaMaxNights);
    if (saved.conflicts) return seasonConflict(res, saved.conflicts);
    res.status(201).json(saved.season);
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to save a season:", error.message);
    res.status(500).json({ error: "Failed to save the season" });
  }
});

app.put("/api/properties/:villaId/seasons/:seasonId", authenticate, requireRole("host", "admin"), async (req, res) => {
  const param = validInput(res, seasonParamSchema, { seasonId: req.params.seasonId });
  if (!param) return;
  const fields = validInput(res, seasonEditSchema, req.body);
  if (!fields) return;
  try {
    if (!(await getPropertyByVillaId(req.params.villaId))) return res.status(404).json(PROPERTY_NOT_FOUND);
    const saved = await updateSeason(req.params.villaId, param.seasonId, fields);
    if (saved.notFound) return res.status(404).json(SEASON_NOT_FOUND);
    if (saved.villaMaxNights) return seasonTooLong(res, saved.villaMaxNights);
    if (saved.conflicts) return seasonConflict(res, saved.conflicts);
    res.json(saved.season);
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to edit a season:", error.message);
    res.status(500).json({ error: "Failed to save the season" });
  }
});

app.delete("/api/properties/:villaId/seasons/:seasonId", authenticate, requireRole("host", "admin"), async (req, res) => {
  const param = validInput(res, seasonParamSchema, { seasonId: req.params.seasonId });
  if (!param) return;
  try {
    if (!(await deleteSeason(req.params.villaId, param.seasonId))) return res.status(404).json(SEASON_NOT_FOUND);
    res.json({ success: true });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to remove a season:", error.message);
    res.status(500).json({ error: "Failed to remove the season" });
  }
});

// The price of a stay before booking it (PLAN P2-1): each night's rate, the
// fees, the total and the cancellation policy that would apply. Same checks
// and the same function as POST /api/bookings, so the total shown is the
// amount held and charged (invariant 4); screens show this and compute no
// amounts themselves. Holds nothing, so anyone may ask.
app.post("/api/quotes", async (req, res) => {
  const input = validInput(res, bookingRequestSchema, req.body);
  if (!input) return;
  const { villaId, checkInDate, checkOutDate, guests } = input;
  try {
    const { quote, cancellationPolicy, firstNightAmount } = await quoteStay(input);
    res.json({
      quote: {
        villaId,
        checkInDate,
        checkOutDate,
        guests,
        ...quote,
        cancellationPolicy: cancellationPolicyFor(checkInDate, todayInVillaTz(), cancellationPolicy, firstNightAmount),
      },
    });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to quote:", error);
    res.status(500).json({ error: "Failed to quote" });
  }
});

app.post("/api/bookings", authenticate, async (req, res) => {
  // Only villaId, the dates and guests are read: a client-sent amount is
  // dropped here (invariant 4).
  const input = validInput(res, bookingRequestSchema, req.body);
  if (!input) return;
  // Who is coming (PLAN P4-5), when the payment page holds the stay again for
  // a guest who gave it: the new hold keeps it.
  let guestDetails = null;
  if (req.body.guestDetails !== undefined && req.body.guestDetails !== null) {
    const read = readGuestDetails(req.body.guestDetails);
    if (read.error) return res.status(400).json({ error: read.error, field: read.field });
    guestDetails = read.details;
  }
  // Booking emails go to the account's address, so it is confirmed first (P4-7).
  if (!req.user.email_verified_at) {
    return res.status(403).json({
      error: "Please confirm your email address before booking. Open the link we sent you, or send yourself a new one from the top of the page.",
      code: "EMAIL_NOT_VERIFIED",
    });
  }
  const { villaId, checkInDate, checkOutDate, guests } = input;

  try {
    const { quote: total, cancellationPolicy, firstNightAmount } = await quoteStay({ villaId, checkInDate, checkOutDate, guests });

    // A payment hold (P1-4): booked, held or blocked nights are a 409, checked
    // and inserted under the villa lock with the database constraint behind it.
    // Asking again for the same stay returns the same hold (200).
    const { booking: held, reused } = await createBookingHold({
      villaId,
      guestId: req.user.id,
      checkInDate,
      checkOutDate,
      guests,
      nights: total.nights,
      pricePerNight: Math.round(total.nightlyTotal / total.nights),
      totalAmount: total.totalAmount,
      firstNightAmount,
      cancellationPolicy,
      priceBreakdown: total,
      actor: actorOf(req.user),
      guestDetails,
    });

    // A hold asked for again comes with the breakdown it was made from (the
    // same total: the hold is reused only then), and every hold with the
    // cancellation policy it keeps (#71).
    const booking = { ...held };
    delete booking.price_breakdown;
    delete booking.cancellation_policy;
    res.status(reused ? 200 : 201).json({
      booking,
      priceBreakdown: (reused && held.price_breakdown) || total,
      cancellationPolicy: keptPolicyOf(held),
      cancellationTerms: keptTermsOf(held),
      guestDetails: await getGuestDetails(held.id),
    });
  } catch (error) {
    // 409 HOLD_ENDED and 429 TOO_MANY_HOLDS say when to try again (P1-8).
    if (error.retryAfterSeconds) res.set("Retry-After", String(error.retryAfterSeconds));
    if (isAnswerError(error)) {
      return res.status(error.status).json({
        error: error.message,
        ...(error.code ? { code: error.code } : {}),
        ...(error.retryAfterSeconds ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
      });
    }
    console.error("Failed to create booking:", error);
    res.status(500).json({ error: "Failed to create booking" });
  }
});

// What the browser needs to show the PayPal buttons, or paypal: null when
// online payment is off.
app.get("/api/payments/config", (req, res) => {
  res.json({ paypal: paymentAdapter ? paymentAdapter.publicConfig() : null });
});

// The cancellation policy a booking keeps (invariant 5), dated from today on,
// as a quote shows a villa's (cancellationPolicyFor). Null, and logged, when
// the stored policy cannot be read.
const keptPolicyOf = (booking) => {
  try {
    const policy = readCancellationPolicy(booking.cancellation_policy, { legacy: true });
    const firstNightAmount = booking.first_night_amount == null ? undefined : Number(booking.first_night_amount);
    return cancellationPolicyFor(booking.check_in_date, todayInVillaTz(), policy, firstNightAmount);
  } catch (error) {
    console.error(`[booking] the cancellation policy of booking ${booking.id} cannot be read:`, error.message);
    return null;
  }
};

// The cancellation terms a booking keeps, as stored: its policy and its first
// night's charge. Two holds with equal terms are cancelled alike; the payment
// page compares them (#71). Not dated, so they do not change overnight.
const keptTermsOf = (booking) => ({
  policy: booking.cancellation_policy ?? null,
  firstNightAmount: booking.first_night_amount == null ? null : Number(booking.first_night_amount),
});

// The fields of a booking its guest (or the host) is shown while paying, with
// the quote and the cancellation policy it keeps (P4-2, #71): the payment page
// shows the hold's own terms, not the villa's current ones.
const bookingForGuest = (booking) => ({
  id: booking.id,
  booking_number: booking.booking_number,
  villa_id: booking.villa_id,
  check_in_date: booking.check_in_date,
  check_out_date: booking.check_out_date,
  guests: booking.guests,
  nights: booking.nights,
  total_amount: booking.total_amount,
  payment_status: booking.payment_status,
  booking_status: booking.booking_status,
  hold_expires_at: booking.hold_expires_at,
  hold_seconds_left: booking.booking_status === "pending" ? Math.max(0, Math.floor(booking.hold_seconds_left ?? 0)) : null,
  price_breakdown: booking.price_breakdown ?? null,
  cancellation_policy: keptPolicyOf(booking),
  cancellation_terms: keptTermsOf(booking),
});

// The booking `id` from the path, after checking the caller may see it (its
// guest, or with hostToo the host). Answers 400/404/403 and returns null.
const bookingFor = async (req, res, { hostToo }) => {
  const params = validInput(res, bookingParamSchema, req.params);
  if (!params) return null;
  const booking = await getBookingForPayment(params.id);
  if (!booking) {
    res.status(404).json({ error: "Booking not found" });
    return null;
  }
  const isHost = ["host", "admin"].includes(req.user.role);
  if (booking.guest_id !== req.user.id && !(hostToo && isHost)) {
    res.status(403).json({ error: "Not your booking" });
    return null;
  }
  return booking;
};

app.get("/api/bookings/:id", authenticate, async (req, res) => {
  try {
    const booking = await bookingFor(req, res, { hostToo: true });
    if (booking) res.json({ booking: { ...bookingForGuest(booking), guest_details: await getGuestDetails(booking.id) } });
  } catch (error) {
    console.error("Failed to fetch booking:", error);
    res.status(500).json({ error: "Failed to fetch booking" });
  }
});

// ───────────── The booking page (PLAN P4-2) ─────────────


// An emailed booking link works once, for this long.
const ACCESS_LINK_MINUTES = 30;
// What opening it gives: the booking's page, for this long, on that browser.
const VIEW_TOKEN_LIFETIME = "1h";
const VIEW_TOKEN_SCOPE = "booking-view";
// Lookups ask for an email to be sent: a few an hour from one address, and
// for one booking number from anywhere.
const LOOKUPS_PER_ADDRESS_PER_HOUR = 5;
const LOOKUPS_PER_BOOKING_PER_HOUR = 3;
// View tokens have their own key, derived from JWT_SECRET: a sign-in token is
// never taken for a view token, nor a view token for a sign-in.
const VIEW_TOKEN_KEY = createHmac("sha256", JWT_SECRET).update("sentilow booking-view token").digest();

// A payment on the booking page: what it took, in the currency it charged.
const paymentView = (payment) => {
  const charged = chargedBy(payment);
  return {
    id: payment.id,
    provider: payment.provider,
    status: payment.status,
    amount: charged ? amountOf(charged.amountMinor, charged.currency) : Number(payment.amount),
    currency: charged ? charged.currency : String(payment.currency ?? "").toUpperCase(),
    createdAt: payment.created_at,
  };
};

// The policy the booking keeps, from today on, and what cancelling it today
// would give the guest back (the guest's own cancel; the host may give more).
// Null, and logged, if the booking's stored terms cannot be read: the rest of
// the page still shows.
// refundOnline: false when the booking was marked paid with no payment row
// (#8): its refund cannot be sent online and the host arranges it.
const cancellationTermsOf = async (booking) => {
  const cancellationPolicy = keptPolicyOf(booking);
  try {
    const plan = await planCancellation(booking, { role: "guest" });
    const cancellation = cancellationPreviewOf(plan);
    return {
      cancellationPolicy,
      cancellation: plan.refused ? cancellation : { ...cancellation, refundOnline: plan.action !== "paid_legacy" },
    };
  } catch (error) {
    console.error(`[booking-page] what cancelling booking ${booking.id} would refund:`, error.message);
    return { cancellationPolicy, cancellation: null };
  }
};

// What the booking page shows: the stay, what it cost (the quote the hold
// kept; null for bookings from before #62), its cancellation terms, its
// payments and refunds, and the check-in times. No guest contact details and
// no payment provider ids.
const bookingPageOf = async (booking) => {
  const [config, money, terms] = await Promise.all([
    getVillaConfig(booking.villa_id),
    getBookingMoney(booking.id),
    cancellationTermsOf(booking),
  ]);
  return {
    id: booking.id,
    bookingNumber: booking.booking_number,
    villaId: booking.villa_id,
    villaName: typeof config?.name === "string" && config.name ? config.name : booking.villa_id,
    villaLocation: typeof config?.location === "string" && config.location ? config.location : null,
    checkInDate: booking.check_in_date,
    checkOutDate: booking.check_out_date,
    nights: booking.nights,
    guests: booking.guests,
    bookingStatus: booking.booking_status,
    paymentStatus: booking.payment_status,
    holdSecondsLeft: booking.booking_status === "pending" ? Math.max(0, Math.floor(booking.hold_seconds_left ?? 0)) : null,
    totalAmount: Number(booking.total_amount),
    currency: "USD",
    priceBreakdown: booking.price_breakdown ?? null,
    ...terms,
    payments: money.payments.map(paymentView),
    refunds: money.refunds.map((refund) => ({ ...refundView(refund), kind: refund.kind, createdAt: refund.created_at })),
    stay: STAY_TIMES,
  };
};

// A signed-in guest's own booking, or any booking for the host. Anyone else
// is told there is no such booking, as for a number that does not exist.
// `yours`: the signed-in user is its guest (only they pay for it).
app.get("/api/bookings/by-number/:bookingNumber", authenticate, async (req, res) => {
  const params = validInput(res, bookingNumberParamSchema, req.params);
  if (!params) return;
  try {
    const booking = await getBookingByNumber(params.bookingNumber);
    const yours = booking?.guest_id === req.user.id;
    if (!booking || (!yours && !isHost(req.user))) {
      return res.status(404).json({ error: "Booking not found" });
    }
    // Who is coming (PLAN P4-5): for the signed-in guest and the hosts only,
    // not on a page opened from an emailed link.
    const [page, guestDetails] = await Promise.all([bookingPageOf(booking), getGuestDetails(booking.id)]);
    res.json({
      booking: { ...page, guestDetails, guestDetailsEditable: yours && guestDetailsEditable(booking, todayInVillaTz()) },
      yours,
    });
  } catch (error) {
    console.error("Failed to fetch booking page:", error);
    res.status(500).json({ error: "Failed to fetch booking" });
  }
});

const LOOKUP_ANSWER = {
  message: `If that booking number belongs to that email address, we have sent it a link to the booking. The link works once, for ${ACCESS_LINK_MINUTES} minutes.`,
};
const TOO_MANY_LOOKUPS = "Too many booking lookups. Please try again later, or sign in to see your bookings.";

// Finding a booking without signing in: its number and the guest's email.
// When both match, a link to the booking is emailed to the guest; the answer
// is the same either way, so this never tells whether a booking or an address
// exists. Without email (no provider set) it is off for everyone: 503.
app.post("/api/booking-lookup", async (req, res) => {
  const input = validInput(res, bookingLookupSchema, req.body);
  if (!input) return;
  if (!mailer) {
    return res.status(503).json({
      error: "Finding a booking by email is not available right now. Please sign in to see your bookings.",
      code: "MAIL_OFF",
    });
  }
  try {
    const byAddress = await takeRateLimitSlot({
      bucket: "booking-lookup-ip",
      subject: limitSubjectOf(req.ip),
      limit: LOOKUPS_PER_ADDRESS_PER_HOUR,
      windowMinutes: 60,
    });
    if (!byAddress.allowed) return sendTooMany(res, byAddress.retryAfterSeconds, { error: TOO_MANY_LOOKUPS, code: "TOO_MANY_LOOKUPS" });
    // Per booking number and email together, so someone who knows a number
    // cannot use up its guest's lookups with other addresses.
    const byNumber = await takeRateLimitSlot({
      bucket: "booking-lookup-number",
      subject: `${input.bookingNumber.toUpperCase()}:${tokenHashOf(input.email.toLowerCase()).slice(0, 32)}`,
      limit: LOOKUPS_PER_BOOKING_PER_HOUR,
      windowMinutes: 60,
    });
    if (!byNumber.allowed) return sendTooMany(res, byNumber.retryAfterSeconds, { error: TOO_MANY_LOOKUPS, code: "TOO_MANY_LOOKUPS" });

    const found = await findBookingByNumberAndEmail(input.bookingNumber, input.email);
    if (found) {
      const send = mailer;
      afterAnswering("a booking link", async () => {
        // 256 random bits; the link carries it after "#", so it never reaches
        // a server log or another site's Referer.
        const token = randomBytes(32).toString("base64url");
        await createBookingAccessLink({ bookingId: found.id, tokenHash: tokenHashOf(token), minutes: ACCESS_LINK_MINUTES });
        const link = `${FRONTEND_ORIGIN}/bookings/access#${token}`;
        await send.send({ to: found.email, ...bookingAccessEmail({ bookingNumber: found.booking_number, link, minutes: ACCESS_LINK_MINUTES }) });
      });
    }
    res.status(202).json(LOOKUP_ANSWER);
  } catch (error) {
    console.error("Booking lookup failed:", error);
    res.status(500).json({ error: "Could not look up the booking. Please try again." });
  }
});

const viewTokenFor = (bookingId) =>
  jwt.sign({ scope: VIEW_TOKEN_SCOPE, bookingId }, VIEW_TOKEN_KEY, { algorithm: "HS256", expiresIn: VIEW_TOKEN_LIFETIME });

// The booking id a view token gives, or null.
const bookingIdOfViewToken = (req) => {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return null;
  try {
    const payload = jwt.verify(header.slice("Bearer ".length), VIEW_TOKEN_KEY, { algorithms: ["HS256"] });
    return payload.scope === VIEW_TOKEN_SCOPE && Number.isSafeInteger(payload.bookingId) && payload.bookingId > 0 ? payload.bookingId : null;
  } catch {
    return null;
  }
};

// Opens an emailed link: once, before it expires. Gives the booking's page
// and a view token that shows it again for an hour (GET /api/booking-view);
// it does not sign in, so paying or cancelling still needs the guest's account.
app.post("/api/booking-access", limitRequests(LIMITS.bookingLink), async (req, res) => {
  const input = validInput(res, bookingAccessSchema, req.body);
  if (!input) return;
  const gone = () =>
    res.status(410).json({ error: "This link has expired or has been used. Please ask for a new one.", code: "LINK_GONE" });
  try {
    // The page is made before the link is used, so a failure on the way does
    // not spend it. Using it is one statement: of two requests with the same
    // link, one gets the page.
    const tokenHash = tokenHashOf(input.token);
    const bookingId = await findBookingAccessLink(tokenHash);
    const booking = bookingId ? await getBookingForPage(bookingId) : null;
    if (!booking) return gone();
    const page = await bookingPageOf(booking);
    if ((await useBookingAccessLink(tokenHash)) !== booking.id) return gone();
    res.json({ booking: page, viewToken: viewTokenFor(booking.id) });
  } catch (error) {
    console.error("Opening a booking link failed:", error);
    res.status(500).json({ error: "Could not open the booking. Please try again." });
  }
});

app.get("/api/booking-view", async (req, res) => {
  const bookingId = bookingIdOfViewToken(req);
  if (!bookingId) {
    return res.status(401).json({ error: "This page has expired. Please ask for a new link to your booking.", code: "VIEW_EXPIRED" });
  }
  try {
    const booking = await getBookingForPage(bookingId);
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    res.json({ booking: await bookingPageOf(booking) });
  } catch (error) {
    console.error("Failed to fetch booking page:", error);
    res.status(500).json({ error: "Failed to fetch booking" });
  }
});

const PAYMENTS_OFF = { error: "Online payment is not available yet", code: "PAYMENTS_OFF" };
const PAYMENT_IN_PROGRESS = {
  error: "PayPal is still processing an earlier payment for this booking. Please wait a few minutes instead of paying again.",
  code: "PAYMENT_IN_PROGRESS",
};
const PROVIDER_UNREACHABLE = {
  error: "We could not get an answer from PayPal. Please try again in a moment; you will not be charged twice.",
  code: "PAYMENT_PROVIDER_ERROR",
};
// PayPal said a definite no (refusedOutright), so nothing was taken. Never
// PayPal's own words or status (P5-2). A capture refusal is a 4xx, so the
// payment page does not tell the guest to check for a charge that never
// happened and resend the same refused capture (P5-2 review).
const ORDER_REFUSED = {
  error: "PayPal could not start this payment, and you have not been charged. Please try again later or contact the host.",
  code: "PAYMENT_NOT_STARTED",
};
const CAPTURE_REFUSED = {
  error: "PayPal did not take this payment, so you have not been charged. Please go back to the calendar and try again.",
  code: "PAYMENT_NOT_COMPLETED",
};

// Creates a PayPal order for the booking's stored total (PLAN P3-3). Only its
// guest may pay; anything the client sends about amounts is ignored
// (invariant 4). 409 when it is not a hold with enough time left to pay.
app.post("/api/bookings/:id/paypal-order", authenticate, async (req, res) => {
  if (!paymentAdapter) return res.status(503).json(PAYMENTS_OFF);
  try {
    const booking = await bookingFor(req, res, { hostToo: false });
    if (!booking) return;
    const result = await createOrderForBooking(paymentAdapter, booking.id);
    if (result.outcome === "not_payable") {
      return res.status(409).json({ error: "This booking is not waiting for payment.", code: "NOT_PAYABLE" });
    }
    if (result.outcome === "payment_in_progress") return res.status(409).json(PAYMENT_IN_PROGRESS);
    if (result.outcome === "hold_ending") {
      return res.status(409).json({
        error: "Your hold on these dates is about to end. Please start the booking again.",
        code: "HOLD_ENDING",
      });
    }
    res.status(201).json({ orderId: result.orderId });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    if (error instanceof PaymentProviderError) {
      console.error("[payments] PayPal order failed:", error.message, error.debugId ?? "");
      if (refusedOutright(error)) return res.status(422).json(ORDER_REFUSED);
      return res.status(502).json(PROVIDER_UNREACHABLE);
    }
    console.error("Failed to create PayPal order:", error);
    res.status(500).json({ error: "Failed to start the payment" });
  }
});

// Captures the PayPal order the guest approved and confirms the booking
// (PLAN P3-3). Never captures for a booking that is paid already, cancelled,
// or whose hold ended (see lib/payments/checkout.js).
const CAPTURE_ANSWERS = {
  confirmed: [200, {}],
  capture_pending: [202, { message: "PayPal is still processing this payment. Your booking is confirmed as soon as it completes." }],
  refunding: [409, { error: "We could not confirm the booking with this payment, so it is being refunded in full.", code: "NOT_CONFIRMED" }],
  payment_not_found: [404, { error: "Payment not found" }],
  already_paid: [409, { error: "This booking is already paid. This payment was not taken.", code: "ALREADY_PAID" }],
  hold_expired: [409, { error: "Your hold on these dates ended before the payment went through. You have not been charged.", code: "HOLD_EXPIRED" }],
  dates_taken: [409, { error: "These dates were just booked on another channel. You have not been charged.", code: "DATES_TAKEN" }],
  restart: [422, { error: "PayPal could not use that payment method. Please choose another one.", code: "PAYMENT_METHOD_DECLINED" }],
  declined: [422, { error: "PayPal declined this payment. You have not been charged.", code: "PAYMENT_DECLINED" }],
  not_approved: [409, { error: "The payment has not been approved in PayPal yet.", code: "ORDER_NOT_APPROVED" }],
  payment_in_progress: [409, PAYMENT_IN_PROGRESS],
  review: [202, { message: "We are checking this payment with PayPal. The host will contact you about this booking.", code: "UNDER_REVIEW" }],
};

app.post("/api/bookings/:id/paypal-capture", authenticate, async (req, res) => {
  if (!paymentAdapter) return res.status(503).json(PAYMENTS_OFF);
  const input = validInput(res, paypalCaptureSchema, req.body);
  if (!input) return;
  try {
    const booking = await bookingFor(req, res, { hostToo: false });
    if (!booking) return;
    const result = await captureOrderForBooking(paymentAdapter, booking.id, input.orderId);
    const [status, body] = CAPTURE_ANSWERS[result.outcome];
    const current = bookingForGuest(await getBookingForPayment(booking.id));
    res.status(status).json({ outcome: result.outcome, booking: current, ...body });
    deliverEmailsSoon();
  } catch (error) {
    // 503 when the villa's locks were busy: nothing was captured, try again.
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    if (error instanceof PaymentProviderError) {
      if (refusedOutright(error)) {
        console.error("[payments] PayPal refused the capture:", error.message, error.debugId ?? "");
        return res.status(422).json(CAPTURE_REFUSED);
      }
      console.error("[payments] PayPal capture got no answer:", error.message, error.debugId ?? "");
      return res.status(502).json(PROVIDER_UNREACHABLE);
    }
    console.error("Failed to capture PayPal order:", error);
    res.status(500).json({ error: "Failed to complete the payment" });
  }
});

// What cancelling would do, before doing it (PLAN P3-1): whether it may be
// cancelled and, if so, the refund the booking's policy gives. Same decision
// as the cancel below.
app.get("/api/bookings/:id/cancellation-preview", authenticate, async (req, res) => {
  try {
    const booking = await cancellableBookingFor(req, res);
    if (!booking) return;
    res.json(cancellationPreviewOf(await planCancellation(booking, req.user)));
  } catch (error) {
    console.error("Failed to preview a cancellation:", error);
    res.status(500).json({ error: "Failed to preview the cancellation" });
  }
});

// Cancels the booking as planCancellation says, and refunds what it gives
// back (PLAN P3-2):
//   1. the plan is made as the preview makes it, and the cancel goes ahead
//      only for the refund the client showed (`expectedRefundAmount`, else a
//      409 REFUND_CHANGED with the new preview);
//   2. in one transaction under the booking's row lock it is planned again,
//      and if anything changed meanwhile (another cancel, a payment, a refund
//      made in PayPal) nothing is done: 409, or 400 when it is cancelled;
//      otherwise the booking is cancelled and the refund queued, pending;
//   3. after commit the refund is sent (issueRefund), and recorded succeeded
//      only when PayPal says it is done.
// Two cancels of one booking therefore make one refund, sent once (#27). A
// refund that failed or got no answer stays for the host's retry; one through
// a provider the server has no adapter for is recorded failed for the host
// and never sent elsewhere. The host's `refund` choice: see cancelRequestSchema.
app.post("/api/bookings/:id/cancel", authenticate, async (req, res) => {
  const input = validInput(res, cancelRequestSchema, req.body ?? {});
  if (!input) return;
  try {
    const booking = await cancellableBookingFor(req, res);
    if (!booking) return;
    if (input.refund !== undefined && !isHost(req.user)) {
      return res.status(400).json({ error: "Only the host chooses the refund" });
    }
    const options = { refundChoice: input.refund };
    const shown = await planCancellation(booking, req.user, options);
    if (shown.refused) {
      const { status, error, code } = shown.refused;
      return res.status(status).json({ error, ...(code ? { code } : {}) });
    }
    if (input.expectedRefundAmount !== undefined && toMinorUnits(input.expectedRefundAmount, shown.currency) !== shown.refundMinor) {
      return res.status(409).json({
        error: "The refund for this cancellation has changed. Please check it and try again.",
        code: "REFUND_CHANGED",
        preview: cancellationPreviewOf(shown),
      });
    }

    const done = await withTransaction(async (client) => {
      const locked = await lockBookingRow(client, booking.id);
      const plan = await planCancellation(locked, req.user, { ...options, db: client });
      if (plan.refused) return { refused: plan.refused };
      if (plan.action !== shown.action || plan.refundMinor !== shown.refundMinor || plan.currency !== shown.currency) return { changed: true };
      const actor = actorOf(req.user);
      const cancelled =
        plan.action === "release" ? await cancelPendingBooking(booking.id, client, actor) : await cancelBookingForHost(booking.id, client, actor);
      if (!cancelled) return { changed: true };
      let refundId = null;
      // What the guest's email says of the money (PLAN P4-3).
      let refundHow = plan.refundMinor > 0 ? "host" : "none";
      if (plan.action === "refund" && plan.refundMinor > 0) {
        const { payment } = plan;
        const refundable = REFUNDABLE_PROVIDERS.includes(payment.provider);
        refundId = await queueCancellationRefund(client, {
          bookingId: booking.id,
          paymentId: payment.id,
          provider: payment.provider,
          amountMinor: plan.refundMinor,
          currency: plan.currency,
          ...(refundable ? {} : { status: "failed", error: `The server cannot refund ${payment.provider} payments: refund it in ${payment.provider}` }),
        });
        if (refundable) refundHow = "online";
      }
      // A released payment hold was never confirmed: no email.
      if (plan.action !== "release") {
        await queueCancellationEmails(client, {
          bookingId: booking.id,
          by: isHost(req.user) ? "host" : "guest",
          refundMinor: plan.refundMinor,
          currency: plan.currency,
          refundHow,
          refundId,
        });
      }
      return { plan, refundId };
    });
    if (done.refused) {
      const { status, error, code } = done.refused;
      return res.status(status).json({ error, ...(code ? { code } : {}) });
    }
    if (done.changed) {
      return res.status(409).json({ error: "This booking has just changed. Please reload it and try again." });
    }

    const { plan, refundId } = done;
    if (refundId && paymentAdapter) await sendRefunds(paymentAdapter, [refundId]);
    const refund = refundId ? await getRefundById(refundId) : null;
    if (refund && refund.status !== "succeeded") {
      console.warn(`[payments] booking ${booking.id} was cancelled; refund ${refund.id} is ${refund.status}: the host should check it`);
    }
    if (plan.action === "paid_legacy" && plan.refundMinor > 0) {
      console.warn(`[payments] booking ${booking.id} was cancelled with no payment row; the host refunds ${moneyText(plan.refundMinor, plan.currency)}`);
    }
    res.json({
      booking: await getBookingById(booking.id),
      refundAmount: amountOf(plan.refundMinor, plan.currency),
      refundRate: plan.refundRate,
      currency: plan.currency,
      reason: plan.reason,
      refundIssued: refund?.status === "succeeded",
      refund: refund ? refundView(refund) : null,
      refundMessage: refundMessageOf(plan, refund),
    });
    deliverEmailsSoon();
  } catch (error) {
    // 503 when the booking stayed locked too long (a slow capture): nothing changed.
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to cancel booking:", error);
    res.status(500).json({ error: "Failed to cancel booking" });
  }
});

// What needs the host (PLAN P3-2, #46): refunds still pending or failed, with
// whether the retry below can send them, and payment events filed for a
// person in the last 90 days. Booking numbers only, no guest details.
app.get("/api/payments/attention", authenticate, requireRole("host", "admin"), async (req, res) => {
  try {
    const { refunds, events } = await getPaymentAttention();
    res.json({
      refunds: refunds.map((refund) => ({
        id: refund.id,
        bookingId: refund.booking_id,
        bookingNumber: refund.booking_number,
        villaId: refund.villa_id,
        kind: refund.kind,
        provider: refund.provider,
        // What a retry sends: a failed refund less what was refunded at
        // PayPal since (retryRefund).
        amount: amountOf(Number(refund.still_owed_minor), refund.currency),
        currency: refund.currency,
        status: refund.status,
        attempt: refund.attempt,
        providerRefundId: refund.provider_refund_id,
        lastError: refund.last_error,
        // PayPal is still processing a refund of this payment made in its
        // dashboard: a retry waits for it (it may yet fail).
        externalPending: refund.status === "failed" && Number(refund.external_pending_minor) > 0,
        // PayPal is still processing one it has: its webhook finishes it.
        canRetry:
          paymentAdapter?.provider === refund.provider &&
          !(refund.status === "pending" && refund.provider_refund_id) &&
          !(refund.status === "failed" && Number(refund.external_pending_minor) > 0),
        createdAt: refund.created_at,
        updatedAt: refund.updated_at,
      })),
      events: events.map((event) => ({
        id: event.id,
        type: event.event_type,
        outcome: event.outcome,
        bookingId: event.booking_id,
        bookingNumber: event.booking_number,
        receivedAt: event.received_at,
      })),
    });
  } catch (error) {
    console.error("Failed to list payments needing attention:", error);
    res.status(500).json({ error: "Failed to list payments needing attention" });
  }
});

// The host's refund history (PLAN P3-7): payments with a refund that finished
// in the last `days` days (1–365, default 90). For each, what the guest got
// back and what the host lost: PayPal's fee less what PayPal gave back with
// the refunds. A fee PayPal did not report is null (unknown), never 0. The
// newest REFUND_HISTORY_LIMIT payments only; `truncated` says there were more
// (the totals then cover those shown).
const REFUND_HISTORY_LIMIT = 200;
app.get("/api/payments/refunds", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { days: daysText = "90" } = req.query;
  if (typeof daysText !== "string" || !/^\d{1,3}$/.test(daysText) || Number(daysText) < 1 || Number(daysText) > 365) {
    return res.status(400).json({ error: "days must be a whole number from 1 to 365" });
  }
  const days = Number(daysText);
  try {
    const found = await getRefundHistory(days, REFUND_HISTORY_LIMIT + 1);
    const truncated = found.length > REFUND_HISTORY_LIMIT;
    const rows = found.slice(0, REFUND_HISTORY_LIMIT);
    const orNull = (minor, currency) => (minor === null ? null : amountOf(minor, currency));
    // Sums per currency, in minor units: what guests got back, and what the
    // host lost (null while any payment's is unknown).
    const sums = new Map();
    const entries = rows.map((row) => {
      const refunds = row.refunds.map((refund) => ({
        id: Number(refund.id),
        kind: refund.kind,
        amountMinor: Number(refund.amount_minor),
        feeReturnedMinor: refund.fee_returned_minor === null ? null : Number(refund.fee_returned_minor),
        refundedAt: refund.refunded_at,
      }));
      const costs = refundCosts({ feeMinor: row.provider_fee_minor === null ? null : Number(row.provider_fee_minor), refunds });
      const sum = sums.get(row.currency) ?? { refundedMinor: 0, feeKeptMinor: 0 };
      sum.refundedMinor += costs.refundedMinor;
      sum.feeKeptMinor = sum.feeKeptMinor === null || costs.feeKeptMinor === null ? null : sum.feeKeptMinor + costs.feeKeptMinor;
      sums.set(row.currency, sum);
      return { row, refunds, costs };
    });
    res.json({
      days,
      truncated,
      totals: [...sums].map(([currency, sum]) => ({
        currency,
        refunded: amountOf(sum.refundedMinor, currency),
        feeKept: orNull(sum.feeKeptMinor, currency),
      })),
      payments: entries.map(({ row, refunds, costs }) => {
        const { currency } = row;
        return {
          paymentId: row.payment_id,
          bookingId: row.booking_id,
          bookingNumber: row.booking_number,
          currency,
          charged: amountOf(Number(row.amount_minor), currency),
          fee: orNull(costs.feeMinor, currency),
          refunded: amountOf(costs.refundedMinor, currency),
          feeReturned: orNull(costs.feeReturnedMinor, currency),
          feeKept: orNull(costs.feeKeptMinor, currency),
          refunds: refunds.map((refund) => ({
            id: refund.id,
            kind: refund.kind,
            amount: amountOf(refund.amountMinor, currency),
            feeReturned: orNull(refund.feeReturnedMinor, currency),
            refundedAt: refund.refundedAt,
          })),
        };
      }),
    });
  } catch (error) {
    console.error("Failed to list refund history:", error);
    res.status(500).json({ error: "Failed to list refund history" });
  }
});

const REFUND_RETRY_REFUSED = {
  already_refunded: "This refund has already gone through.",
  external: "This refund was made in PayPal, not by this site.",
  processing: "PayPal is still processing this refund. It finishes on its own.",
  external_pending:
    "PayPal is still processing a refund of this payment made in PayPal. Try again once it has finished, so the right amount is sent.",
  refunded_elsewhere: "This refund has since been made in PayPal, so nothing is left to send.",
};

// The host sends a refund again (PLAN P3-2): one that failed, with a new
// request id, for what is still owed; or one that got no answer, with the
// same (retryRefund). `expectedAmount`: the amount the host was shown; if it
// is no longer that, nothing is sent (409 AMOUNT_CHANGED with the new one).
app.post("/api/refunds/:id/retry", authenticate, requireRole("host", "admin"), async (req, res) => {
  const refundId = /^\d{1,15}$/.test(req.params.id) ? Number(req.params.id) : 0;
  if (!refundId) return res.status(400).json({ error: "Invalid refund id" });
  const input = validInput(res, refundRetrySchema, req.body ?? {});
  if (!input) return;
  try {
    const current = input.expectedAmount === undefined ? null : await getRefundById(refundId);
    const expectedAmountMinor = current ? toMinorUnits(input.expectedAmount, current.currency) : undefined;
    const result = await retryRefund(paymentAdapter, refundId, { expectedAmountMinor });
    if (result.outcome === "not_found") return res.status(404).json({ error: "Refund not found" });
    if (result.outcome === "no_adapter") {
      const { provider } = result.refund;
      const error = paymentAdapter
        ? `Refunds of ${provider} payments cannot be sent from this site. Refund it in ${provider}.`
        : "Online payments are off, so the refund cannot be sent now. It is sent when the server starts with PayPal.";
      return res.status(409).json({ error, code: "NO_ADAPTER" });
    }
    if (result.outcome === "amount_changed") {
      return res.status(409).json({
        error: "What is left to refund has changed. Please check it and try again.",
        code: "AMOUNT_CHANGED",
        amount: amountOf(result.amountMinor, result.refund.currency),
      });
    }
    if (result.outcome !== "sent") {
      return res.status(409).json({ error: REFUND_RETRY_REFUSED[result.outcome], code: result.outcome.toUpperCase() });
    }
    res.json({ refund: refundView(result.refund) });
    deliverEmailsSoon();
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to retry a refund:", error);
    res.status(500).json({ error: "Failed to retry the refund" });
  }
});

// ───────────── Booking emails (PLAN P4-3, #88) ─────────────

const emailItemOf = (row) => ({
  id: row.id,
  kind: row.kind,
  toHost: HOST_EMAIL_KINDS.includes(row.kind),
  bookingId: row.booking_id,
  bookingNumber: row.booking_number,
  bookingStatus: row.booking_status,
  recipient: row.recipient,
  status: row.status,
  attempts: row.attempts,
  lastError: row.last_error,
  createdAt: row.created_at,
  nextAttemptAt: row.status === "pending" ? row.next_attempt_at : null,
});

const emailTextItems = (custom) =>
  GUEST_EMAIL_KINDS.map((kind) => ({
    kind,
    intro: custom[kind] ?? DEFAULT_INTROS[kind],
    defaultIntro: DEFAULT_INTROS[kind],
    custom: custom[kind] !== undefined,
  }));

// The opening paragraph of each guest email, as the host wrote it or the
// default. The rest of each email (dates, prices, policy, address) is the
// booking's own and is not edited.
app.get("/api/email-texts", authenticate, requireRole("host", "admin"), async (req, res) => {
  try {
    res.json({ texts: emailTextItems(await getEmailTexts()), maxLength: EMAIL_INTRO_MAX, mailOn: Boolean(mailer) });
  } catch (error) {
    console.error("Failed to read email texts:", error);
    res.status(500).json({ error: "Failed to read the email texts" });
  }
});

// { intro: text } sets it; { intro: null } goes back to the default.
app.put("/api/email-texts/:kind", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { kind } = req.params;
  if (!GUEST_EMAIL_KINDS.includes(kind)) return res.status(400).json({ error: "There is no such guest email" });
  const raw = req.body?.intro;
  const intro = raw === null ? null : readEmailIntro(raw);
  if (raw !== null && intro === null) {
    return res.status(400).json({ error: `The opening paragraph must be 1 to ${EMAIL_INTRO_MAX} characters` });
  }
  try {
    await setEmailText(kind, intro);
    const text = emailTextItems(await getEmailTexts()).find((item) => item.kind === kind);
    res.json({ text });
  } catch (error) {
    console.error("Failed to save an email text:", error);
    res.status(500).json({ error: "Failed to save the email text" });
  }
});

// Emails that failed for good, and ones that failed and will be tried again,
// for the host (#88). `mailOn`: false when the server has no mail provider
// (nothing is queued then).
app.get("/api/email-outbox/attention", authenticate, requireRole("host", "admin"), async (req, res) => {
  try {
    res.json({ emails: (await getEmailAttention()).map(emailItemOf), mailOn: Boolean(mailer) });
  } catch (error) {
    console.error("Failed to read the email outbox:", error);
    res.status(500).json({ error: "Failed to read the emails" });
  }
});

// The host's retry of a failed email: sent again now, with all its tries.
app.post("/api/email-outbox/:id/retry", authenticate, requireRole("host", "admin"), async (req, res) => {
  const id = /^\d{1,15}$/.test(req.params.id) ? Number(req.params.id) : 0;
  if (!id) return res.status(400).json({ error: "Invalid email id" });
  if (!mailer) return res.status(503).json({ error: "Email is off on this server, so nothing can be sent." });
  try {
    const row = await retryFailedEmail(id);
    if (!row) return res.status(404).json({ error: "There is no failed email with that id" });
    res.json({ email: { id: row.id, kind: row.kind, status: row.status } });
    deliverEmailsSoon();
  } catch (error) {
    console.error("Failed to retry an email:", error);
    res.status(500).json({ error: "Failed to retry the email" });
  }
});

// ───────────── Guest details (PLAN P4-5) ─────────────

// The booking's own guest gives or changes who is coming (lib/guestDetails.js):
// while its hold lasts, and once confirmed until the stay is over. The hosts
// read it (the booking list and page) but do not change it. Nothing of it is
// logged.
app.put("/api/bookings/:id/guest-details", authenticate, async (req, res) => {
  try {
    const booking = await bookingFor(req, res, { hostToo: false });
    if (!booking) return;
    const read = readGuestDetails(req.body?.guestDetails);
    if (read.error) return res.status(400).json({ error: read.error, field: read.field });
    if (!guestDetailsEditable(booking, todayInVillaTz())) {
      // An unpaid hold whose time is up, or that was let go (another hold
      // replaced it): the payment page holds the dates again with the details.
      const holdEnded =
        booking.booking_status === "pending" || (booking.booking_status === "cancelled" && booking.payment_status === "pending");
      return res.status(409).json(
        holdEnded
          ? { error: "Your hold on these dates has ended.", code: "HOLD_NOT_LIVE" }
          : { error: "The details of this booking can no longer be changed here. Please message your host instead.", code: "DETAILS_CLOSED" },
      );
    }
    res.json({ guestDetails: await updateGuestDetails(booking.id, read.details) });
  } catch (error) {
    console.error("[guest details] could not save:", error.message);
    res.status(500).json({ error: "Your details could not be saved. Please try again." });
  }
});

// The details the signed-in guest gave last, so a new booking's form starts
// from them (null if none). Only their own.
app.get("/api/account/guest-details", authenticate, async (req, res) => {
  try {
    res.json({ guestDetails: await getLatestGuestDetails(req.user.id) });
  } catch (error) {
    console.error("[guest details] could not read:", error.message);
    res.status(500).json({ error: "Could not load your details" });
  }
});

// ───────────── Booking messages (PLAN P4-4) ─────────────

const messageView = (row) => ({ id: row.id, from: row.sender, body: row.body, createdAt: row.created_at, readAt: row.read_at });

// The booking `id` from the path and the side the caller writes as in its
// conversation ("guest" for its guest, "host" for a host or admin account).
// Anyone else is answered 403, as for the booking itself (bookingFor).
// Returns { booking, side }, or null after answering.
const conversationFor = async (req, res) => {
  const booking = await bookingFor(req, res, { hostToo: true });
  return booking ? { booking, side: messageSideOf(req.user, booking) } : null;
};

// A message's email is due MESSAGE_EMAIL_DELAY_MINUTES after it: look then
// (the email-delivery job sends it otherwise, if this server stops first).
const deliverEmailsLater = () => {
  const timer = setTimeout(deliverEmailsSoon, MESSAGE_EMAIL_DELAY_MINUTES * 60_000 + 5_000);
  timer.unref?.();
};

// The booking's conversation, oldest first. `you`: the caller's side.
app.get("/api/bookings/:id/messages", authenticate, async (req, res) => {
  try {
    const conversation = await conversationFor(req, res);
    if (!conversation) return;
    const messages = await getBookingMessages(conversation.booking.id);
    res.json({ messages: messages.map(messageView), you: conversation.side, maxLength: MESSAGE_MAX });
  } catch (error) {
    console.error("Failed to read messages:", error);
    res.status(500).json({ error: "Failed to load the messages" });
  }
});

// { body } adds a message from the caller's side. The other side is emailed
// a few minutes later unless they read it first (lib/emailOutbox.js).
app.post("/api/bookings/:id/messages", authenticate, async (req, res) => {
  try {
    const conversation = await conversationFor(req, res);
    if (!conversation) return;
    const body = readMessageBody(req.body?.body);
    if (body === null) return res.status(400).json({ error: `A message must be 1 to ${MESSAGE_MAX} characters` });
    if (conversation.side === "guest") {
      const slot = await takeRateLimitSlot({
        bucket: "message-guest",
        subject: String(req.user.id),
        limit: GUEST_MESSAGES_PER_HOUR,
        windowMinutes: 60,
      });
      if (!slot.allowed) {
        return sendTooMany(res, slot.retryAfterSeconds, {
          error: "You have sent too many messages in the last hour. Please try again later.",
          code: "TOO_MANY_MESSAGES",
        });
      }
    }
    const message = await addBookingMessage({
      bookingId: conversation.booking.id,
      sender: conversation.side,
      senderId: req.user.id,
      body,
      emailInMinutes: MESSAGE_EMAIL_DELAY_MINUTES,
    });
    res.status(201).json({ message: messageView(message) });
    if (mailer) deliverEmailsLater();
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to send a message:", error);
    res.status(500).json({ error: "Failed to send the message" });
  }
});

// { ids }: the messages the caller was shown on screen; those the other side
// wrote are read (and their email is not needed).
app.post("/api/bookings/:id/messages/read", authenticate, async (req, res) => {
  try {
    const conversation = await conversationFor(req, res);
    if (!conversation) return;
    const ids = readMessageIds(req.body?.ids);
    if (!ids) return res.status(400).json({ error: "ids must be a list of message ids" });
    res.json({ marked: await markBookingMessagesRead(conversation.booking.id, conversation.side, ids) });
  } catch (error) {
    console.error("Failed to mark messages read:", error);
    res.status(500).json({ error: "Failed to mark the messages read" });
  }
});

// The host's inbox: each booking with messages, unread guest messages first.
// The guest's name and address are shown to the host only (invariant 10).
app.get("/api/messages/inbox", authenticate, requireRole("host", "admin"), async (req, res) => {
  try {
    const rows = await getMessageInbox();
    const villaNames = {};
    for (const villaId of new Set(rows.map((row) => row.villa_id))) {
      const config = await getVillaConfig(villaId);
      villaNames[villaId] = typeof config?.name === "string" && config.name.trim() ? config.name.trim() : villaId;
    }
    const conversations = rows.map((row) => ({
      bookingId: row.booking_id,
      bookingNumber: row.booking_number,
      villaId: row.villa_id,
      villaName: villaNames[row.villa_id],
      checkInDate: row.check_in_date,
      checkOutDate: row.check_out_date,
      bookingStatus: row.booking_status,
      guestName: row.guest_name,
      guestEmail: row.guest_email,
      lastMessage: { from: row.last_sender, body: previewOf(row.last_body), createdAt: row.last_at },
      unread: row.unread,
      total: row.total,
    }));
    res.json({ conversations, unread: conversations.reduce((sum, c) => sum + c.unread, 0) });
  } catch (error) {
    console.error("Failed to read the inbox:", error);
    res.status(500).json({ error: "Failed to load the messages" });
  }
});

// The host's saved replies (check-in, Wi-Fi, airport pickup, ...): put into
// a reply on the booking page and edited before sending.
const savedReplyView = (row) => ({ id: row.id, title: row.title, body: row.body, updatedAt: row.updated_at });
const savedReplyIdOf = (req) => (/^\d{1,15}$/.test(req.params.id) ? Number(req.params.id) : 0);
const SAVED_REPLY_INVALID = `A saved reply needs a title of 1 to ${SAVED_REPLY_TITLE_MAX} characters on one line and a message of 1 to ${MESSAGE_MAX} characters`;

app.get("/api/message-templates", authenticate, requireRole("host", "admin"), async (req, res) => {
  try {
    res.json({
      templates: (await getMessageTemplates()).map(savedReplyView),
      titleMax: SAVED_REPLY_TITLE_MAX,
      bodyMax: MESSAGE_MAX,
      max: SAVED_REPLIES_MAX,
    });
  } catch (error) {
    console.error("Failed to read saved replies:", error);
    res.status(500).json({ error: "Failed to load the saved replies" });
  }
});

app.post("/api/message-templates", authenticate, requireRole("host", "admin"), async (req, res) => {
  const reply = readSavedReply(req.body);
  if (!reply) return res.status(400).json({ error: SAVED_REPLY_INVALID });
  try {
    const saved = await addMessageTemplate(reply, SAVED_REPLIES_MAX);
    if (!saved) return res.status(409).json({ error: `You can keep up to ${SAVED_REPLIES_MAX} saved replies. Delete one first.` });
    res.status(201).json({ template: savedReplyView(saved) });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to add a saved reply:", error);
    res.status(500).json({ error: "Failed to save the reply" });
  }
});

app.put("/api/message-templates/:id", authenticate, requireRole("host", "admin"), async (req, res) => {
  const id = savedReplyIdOf(req);
  if (!id) return res.status(400).json({ error: "Invalid saved reply id" });
  const reply = readSavedReply(req.body);
  if (!reply) return res.status(400).json({ error: SAVED_REPLY_INVALID });
  try {
    const saved = await updateMessageTemplate(id, reply);
    if (!saved) return res.status(404).json({ error: "There is no saved reply with that id" });
    res.json({ template: savedReplyView(saved) });
  } catch (error) {
    console.error("Failed to change a saved reply:", error);
    res.status(500).json({ error: "Failed to save the reply" });
  }
});

app.delete("/api/message-templates/:id", authenticate, requireRole("host", "admin"), async (req, res) => {
  const id = savedReplyIdOf(req);
  if (!id) return res.status(400).json({ error: "Invalid saved reply id" });
  try {
    if (!(await deleteMessageTemplate(id))) return res.status(404).json({ error: "There is no saved reply with that id" });
    res.json({ deleted: true });
  } catch (error) {
    console.error("Failed to delete a saved reply:", error);
    res.status(500).json({ error: "Failed to delete the reply" });
  }
});

// Whether the stay [checkInDate, checkOutDate) can be booked: the same stay
// rules and taken nights as booking creation (guests are not asked for). A stay
// that cannot be booked comes with a reason for the guest. An inverted or
// malformed range is a 400, not an answer (#24).
app.get("/api/properties/:villaId/availability", async (req, res) => {
  const { villaId } = req.params;
  const input = validInput(res, availabilityQuerySchema, req.query);
  if (!input) return;
  const { checkInDate, checkOutDate } = input;
  // A signed-in guest's own holds count as open for them, as in the calendar.
  res.vary("Authorization");

  try {
    const property = await getPropertyByVillaId(villaId);
    if (!property) {
      return res.status(404).json({ error: "Property not found" });
    }
    const reason = stayRuleError({
      checkIn: checkInDate,
      checkOut: checkOutDate,
      today: todayInVillaTz(),
      rules: stayRulesOn(stayRulesOf(property), await getSeasonsByVillaId(villaId), checkInDate),
    });
    if (reason) {
      return res.json({ available: false, reason });
    }
    const taken = await getTakenRanges(villaId, checkInDate, checkOutDate, undefined, {
      openHoldsOf: await optionalViewerId(req),
    });
    if (taken.length > 0) {
      return res.json({ available: false, reason: "Some of these nights are not available" });
    }
    res.json({ available: true });
  } catch (error) {
    console.error("Availability check failed:", error);
    res.status(500).json({ error: "Failed to check availability" });
  }
});

app.get("/api/properties/:villaId/reviews", async (req, res) => {
  try {
    const reviews = await getVillaReviews(req.params.villaId);
    res.json({ reviews });
  } catch (error) {
    console.error("Failed to fetch reviews:", error);
    res.status(500).json({ error: "Failed to fetch reviews" });
  }
});

app.post("/api/properties/:villaId/reviews", authenticate, async (req, res) => {
  const input = validInput(res, reviewSchema, req.body);
  if (!input) return;
  try {
    const stayed = await hasCompletedBooking(req.params.villaId, req.user.id);
    if (!stayed) {
      return res.status(403).json({ error: "Only guests who completed a stay can review" });
    }
    const review = await createVillaReview({
      villaId: req.params.villaId,
      guestId: req.user.id,
      guestName: req.user.name,
      rating: input.rating,
      comment: input.comment,
    });
    res.status(201).json({ review });
  } catch (error) {
    console.error("Failed to create review:", error);
    res.status(500).json({ error: "Failed to create review" });
  }
});

app.put("/api/reviews/:reviewId", authenticate, async (req, res) => {
  const params = validInput(res, reviewParamSchema, req.params);
  if (!params) return;
  const input = validInput(res, reviewSchema, req.body);
  if (!input) return;
  try {
    const review = await updateVillaReview(params.reviewId, req.user.id, input);
    if (!review) {
      return res.status(404).json({ error: "Review not found or not yours to edit" });
    }
    res.json({ review });
  } catch (error) {
    console.error("Failed to update review:", error);
    res.status(500).json({ error: "Failed to update review" });
  }
});

app.delete("/api/reviews/:reviewId", authenticate, async (req, res) => {
  const params = validInput(res, reviewParamSchema, req.params);
  if (!params) return;
  try {
    const review = await deleteVillaReview(params.reviewId, req.user.id);
    if (!review) {
      return res.status(404).json({ error: "Review not found or not yours to delete" });
    }
    res.json({ success: true });
  } catch (error) {
    console.error("Failed to delete review:", error);
    res.status(500).json({ error: "Failed to delete review" });
  }
});

// Express error middleware requires the 4-arity signature; _next is intentionally unused.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  // Express and its body parser mark bad requests with a 4xx status: a path
  // whose percent-encoding cannot be decoded, a body that is not JSON. They
  // are the client's mistake, not a server error (P1-5).
  // A server error tells the guest nothing of its cause; the log has it (P5-2).
  const { status, body } = unhandledErrorAnswer(err);
  if (status >= 500) console.error("Unhandled error:", err);
  res.status(status).json(body);
});

// Checks that the database schema matches sql/migrations (read-only: booting
// never changes the schema, `npm run migrate` does), runs the boot-time data
// jobs, then listens. Exported so scripts/harness/dev-local.mjs can boot the same
// server against a local embedded database.
export const startServer = async (port = PORT) => {
  let schemaProblems;
  try {
    schemaProblems = describeSchemaProblems(await getSchemaStatus());
    if (!schemaProblems) {
      await migrateVillaConfigsToNewTables();
      // Refunds queued before a restart that never reached PayPal (P3-3).
      if (paymentAdapter) await retryUnsentRefunds(paymentAdapter);
      // Ended stays are completed by the stay-completion job, first run 10
      // seconds after boot (P3-4): a busy row then delays it, not the boot.
    }
  } catch (error) {
    console.error("Failed to initialize database:", error);
    process.exit(1);
  }
  if (schemaProblems) {
    console.error(`Refusing to start:\n${schemaProblems}`);
    process.exit(1);
  }
  const payments = paymentAdapter
    ? `PayPal ${paymentAdapter.mode}${paymentAdapter.canVerifyWebhooks ? "" : " (webhooks off: PAYPAL_WEBHOOK_ID is not set)"}`
    : "off";
  console.log(`[payments] ${payments}`);
  console.log(`[price-advice] ${priceAdvisor ? `on (${priceAdvisor.model})` : "off: ANTHROPIC_API_KEY is not set"}`);
  console.log(
    `[mail] ${mailer ? mailer.provider : `off: ${mailSettings(process.env).problem}; guests cannot find a booking by email, and new guests cannot confirm their email address, so they cannot book`}`,
  );
  console.log(
    `[photos] ${photoStorage ? `Cloudinary, folder ${photoStorage.folder}` : `uploads off: ${photoStorageSettings(process.env).problem}`}`,
  );
  const server = app.listen(port, () => {
    console.log(`Server listening on http://localhost:${server.address().port}`);
  });
  // Other channels' calendars, every SYNC_INTERVAL_MINUTES (PLAN P1-7).
  startCalendarSyncSchedule();
  // Hold expiry, stay completion, refund resends and PayPal checks (PLAN P3-4).
  startJobSchedule({ getAdapter: () => paymentAdapter, getMailer: () => mailer, frontendOrigin: FRONTEND_ORIGIN });
  return server;
};

export { app };

// Start only when run directly (`node server.js`). Tests import `app` and bind
// it to an ephemeral port against an embedded test database.
const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  startServer();
}
