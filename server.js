// The API server (PLAN P6-1): builds the Express app from the routers in
// routes/ (shared helpers in services/, pure rules in lib/, queries in db.js)
// and starts it. Tests import `app` and the setters below;
// scripts/harness/dev-local.mjs calls startServer, and `node server.js`
// runServer (startServer, plus stopping cleanly on SIGTERM, PLAN #122).
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import { CORS_ORIGINS, FRONTEND_ORIGIN, PORT } from "./services/config.js";
import { providers } from "./services/providers.js";
import { closePool, getSchemaStatus, migrateVillaConfigsToNewTables, pingDatabase } from "./db.js";
import { trustProxyFromEnv } from "./lib/clientAddress.js";
import { makeHealthCheck } from "./lib/healthCheck.js";
import { jsonLine, requestLog } from "./lib/requestLog.js";
import { unhandledErrorAnswer } from "./lib/httpErrors.js";
import { mailSettings } from "./lib/mailer/config.js";
import { describeSchemaProblems } from "./lib/migrations.js";
import { retryUnsentRefunds } from "./lib/payments/checkout.js";
import { photoStorageSettings } from "./lib/photoStorage/config.js";
import { startCalendarSyncSchedule } from "./lib/channelSync.js";
import { startJobSchedule } from "./lib/jobs.js";
import { makeShutdown } from "./lib/shutdown.js";
import { allFinished } from "./services/inFlight.js";
import { beginStopping } from "./services/stopping.js";
import paymentWebhookRoutes from "./routes/paymentWebhook.js";
import authRoutes from "./routes/auth.js";
import villaRoutes from "./routes/villas.js";
import bookingRoutes from "./routes/bookings.js";
import calendarRoutes from "./routes/calendar.js";
import competitorRoutes from "./routes/competitors.js";
import pricingRoutes from "./routes/pricing.js";
import paymentRoutes from "./routes/payments.js";
import cancellationRoutes from "./routes/cancellations.js";
import emailRoutes from "./routes/emails.js";
import messageRoutes from "./routes/messages.js";
import reviewRoutes from "./routes/reviews.js";
import hostCheckRoutes from "./routes/hostChecks.js";
import siteRoutes from "./routes/site.js";
import reportRoutes from "./routes/reports.js";
import exchangeRateRoutes from "./routes/exchangeRates.js";

export { setExchangeRates, setMailer, setPaymentAdapter, setPhotoStorage, setPriceAdvisor } from "./services/providers.js";
export { mailSettled } from "./services/afterAnswering.js";

const app = express();
// An X-Request-Id on every answer; in production a JSON line per request too
// (PLAN P6-3). Render asks /api/health every few seconds: only a failing
// answer is worth a line.
app.use(
  requestLog({
    write: process.env.NODE_ENV === "production" ? (line) => console.log(line) : null,
    skip: ({ route, status }) => route === "/api/health" && status < 500,
  }),
);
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

// Security headers (PLAN P5-2). No Cross-Origin-Opener-Policy: Google
// sign-in's popup passes through /auth/google, and that header on its way
// would cut the popup off from the tab that opened it (P5-1).
app.use(helmet({ crossOriginOpenerPolicy: false }));
// Only CORS_ORIGINS get the header that lets a page read the answer.
app.use(cors({ origin: CORS_ORIGINS }));

// PayPal webhooks read their raw body (the signature covers it), so they come
// before the JSON parser. Express matches the path in any letter case and with
// a trailing slash, and every variant arrives there: no path comparison
// decides whether a body is verified (#29).
app.use(paymentWebhookRoutes);

// JSON bodies up to 1 MB (PLAN P5-2), on every route: photos no longer come
// in a body, the host's browser uploads them to the photo storage (P5-4). A
// body over the limit is a 413.
app.use(express.json({ limit: "1mb" }));

// Render's health check (PLAN P6-3): the process answers. It asks every few
// seconds, so this does not touch the database (that would keep the Neon
// compute awake for good). A new version reaches this only after startServer
// has read the database and found every migration applied, so a version
// without its database never gets traffic.
app.get("/api/health", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ status: "ok" });
});
// Whether the database answers, for a person or an uptime monitor: asked at
// most every 5 seconds, 503 after 3 seconds without an answer.
const databaseAnswers = makeHealthCheck({
  ping: pingDatabase,
  onChange: ({ ok, problem }) =>
    ok
      ? console.log(jsonLine("info", "health", { database: "answers again" }))
      : console.error(jsonLine("error", "health", { database: "does not answer", problem })),
});
app.get("/api/health/db", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (await databaseAnswers()) return res.json({ status: "ok" });
  res.status(503).json({ status: "unavailable" });
});

// Each router checks a :villaId in its paths first (services/requests.js
// villaIdParam). GET /api/bookings/me comes before /api/bookings/:id, in the
// bookings router.
for (const routes of [
  authRoutes,
  villaRoutes,
  bookingRoutes,
  calendarRoutes,
  competitorRoutes,
  pricingRoutes,
  paymentRoutes,
  cancellationRoutes,
  emailRoutes,
  messageRoutes,
  reviewRoutes,
  hostCheckRoutes,
  siteRoutes,
  reportRoutes,
  exchangeRateRoutes,
]) {
  app.use(routes);
}

// Express error middleware requires the 4-arity signature; _next is intentionally unused.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  // Express and its body parser mark bad requests with a 4xx status: a path
  // whose percent-encoding cannot be decoded, a body that is not JSON. They
  // are the client's mistake, not a server error (P1-5).
  // A server error tells the guest nothing of its cause; the log has it (P5-2).
  const { status, body } = unhandledErrorAnswer(err);
  if (status >= 500) {
    const error = err instanceof Error ? err.stack || err.message : String(err);
    // Fields that name the failure and carry nothing about the guest: a
    // database error's code and constraint, PayPal's status, issue and debug
    // id (lib/payments/paypal.js). Not pg's `detail`, which quotes row values.
    const known = Object.fromEntries(
      ["code", "constraint", "status", "issue", "debugId"]
        .map((key) => [key, err?.[key]])
        .filter(([, value]) => typeof value === "string" || typeof value === "number"),
    );
    console.error(jsonLine("error", "unhandled-error", { requestId: res.locals.requestId, ...known, error }));
  }
  res.status(status).json(body);
});

// Checks that the database schema matches sql/migrations (read-only: booting
// never changes the schema, `npm run migrate` does), runs the boot-time data
// jobs, then listens. Exported so scripts/harness/dev-local.mjs can boot the same
// server against a local embedded database.
let stopSchedules = async () => {};
export const startServer = async (port = PORT) => {
  const { paymentAdapter, priceAdvisor, mailer, photoStorage, exchangeRates } = providers;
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
  console.log(
    `[exchange-rates] ${exchangeRates ? `${exchangeRates.provider} (approximate prices next to USD)` : "off: FX_RATES=off; guests see USD prices only"}`,
  );
  const server = app.listen(port, () => {
    console.log(`Server listening on http://localhost:${server.address().port}`);
  });
  // Other channels' calendars, every SYNC_INTERVAL_MINUTES (PLAN P1-7).
  const stopSync = startCalendarSyncSchedule();
  // Hold expiry, stay completion, refund resends and PayPal checks (PLAN
  // P3-4), and the rest of lib/jobs.js JOB_SCHEDULE.
  const stopJobs = startJobSchedule({
    getAdapter: () => providers.paymentAdapter,
    getMailer: () => providers.mailer,
    getPhotoStorage: () => providers.photoStorage,
    getExchangeRates: () => providers.exchangeRates,
    frontendOrigin: FRONTEND_ORIGIN,
  });
  stopSchedules = () => Promise.all([stopSync(), stopJobs()]);
  return server;
};

// `node server.js`: starts the server, and on SIGTERM (Render, on every
// deploy and restart) or SIGINT stops it without cutting off the requests,
// money handlers, emails and job runs in progress (lib/shutdown.js,
// services/inFlight.js, PLAN #122). A second SIGINT ends the process at once.
export const runServer = async (port = PORT) => {
  const server = await startServer(port);
  const shutdown = makeShutdown({
    server,
    beginStopping,
    stopSchedules: () => stopSchedules(),
    afterRequests: allFinished,
    closePool,
  });
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
  return server;
};

export { app };

// Start only when run directly (`node server.js`). Tests import `app` and bind
// it to an ephemeral port against an embedded test database.
const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  runServer();
}
