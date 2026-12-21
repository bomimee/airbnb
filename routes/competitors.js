// Comparable listings on other channels and the price summary (PLAN P2-6,
// P2-7, P2-10).
import express from "express";
import {
  createCompetitorListing,
  deleteCompetitorListing,
  getPropertyByVillaId,
  getVillaConfig,
  listCompetitorListings,
  takeRateLimitSlot,
  updateCompetitorListing,
} from "../db.js";
import { todayInVillaTz } from "../lib/dates.js";
import { isAnswerError } from "../lib/httpErrors.js";
import {
  LISTING_EXTRACTS_PER_HOUR,
  LISTING_TEXT_MAX,
  listingExtractRequest,
  listingTextSchema,
  readListingExtract,
} from "../lib/listingExtract.js";
import {
  listingFromRow,
  marketReport,
  MAX_COMPETITORS_PER_VILLA,
  ourMarketValues,
  STALE_AFTER_DAYS,
} from "../lib/marketComparison.js";
import { PRICE_ADVICE_PER_HOUR, priceAdviceRequest, readPriceAdvice } from "../lib/priceAdvice.js";
import { PriceAdvisorError } from "../lib/priceAdvisor/claude.js";
import { competitorListingSchema, competitorParamSchema } from "../lib/validation.js";
import { authenticate, requireRole } from "../services/auth.js";
import { providers } from "../services/providers.js";
import { sendTooMany, validInput, villaIdParam } from "../services/requests.js";
import { PROPERTY_NOT_FOUND } from "../services/villas.js";

const router = express.Router();
router.param("villaId", villaIdParam);

// Listings like the villa on other channels, with the prices the host read
// there, against the villa's own (PLAN P2-6, D13). The host types everything;
// the server never opens the links. Host and admin only: none of it is on a
// public route. Every answer is the whole report, so the screen redraws from it.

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
      priceAdvice: { available: providers.priceAdvisor !== null, perHour: PRICE_ADVICE_PER_HOUR },
      listingExtract: { available: providers.priceAdvisor !== null, perHour: LISTING_EXTRACTS_PER_HOUR, maxLength: LISTING_TEXT_MAX },
    },
    villa: { maxGuests: property.capacity, baths: config?.baths ?? property.baths },
  };
};
const competitorReport = async (villaId) => (await loadCompetitorReport(villaId)).report;
const withListing = (report, listingId) => ({
  ...report,
  listing: report.listings.find((listing) => listing.id === listingId) ?? null,
});

router.get("/api/properties/:villaId/competitors", authenticate, requireRole("host", "admin"), async (req, res) => {
  try {
    res.json(await competitorReport(req.params.villaId));
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("Failed to load comparable listings:", error.message);
    res.status(500).json({ error: "Failed to load comparable listings" });
  }
});

router.post("/api/properties/:villaId/competitors", authenticate, requireRole("host", "admin"), async (req, res) => {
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

router.put("/api/properties/:villaId/competitors/:listingId", authenticate, requireRole("host", "admin"), async (req, res) => {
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

router.delete("/api/properties/:villaId/competitors/:listingId", authenticate, requireRole("host", "admin"), async (req, res) => {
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
router.post("/api/properties/:villaId/competitors/advice", authenticate, requireRole("host", "admin"), async (req, res) => {
  const advisor = providers.priceAdvisor;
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
router.post("/api/properties/:villaId/competitors/extract", authenticate, requireRole("host", "admin"), async (req, res) => {
  const advisor = providers.priceAdvisor;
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

export default router;
