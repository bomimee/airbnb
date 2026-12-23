// Date prices, seasons and quotes (PLAN P2-2, P2-5).
import express from "express";
import {
  createPriceRules,
  createSeason,
  deletePriceRule,
  deleteSeason,
  getDatePricingByVillaId,
  getPropertyByVillaId,
  getSeasonsByVillaId,
  updatePriceRule,
  updateSeason,
} from "../db.js";
import { cancellationPolicyFor } from "../lib/cancellation.js";
import { consecutiveRuns, eachNight, todayInVillaTz } from "../lib/dates.js";
import { isAnswerError } from "../lib/httpErrors.js";
import { errorForLog } from "../lib/redact.js";
import { seasonDatesText } from "../lib/seasons.js";
import {
  bookingRequestSchema,
  priceDatesSchema,
  priceRuleEditSchema,
  priceRuleParamSchema,
  priceRuleSchema,
  seasonEditSchema,
  seasonParamSchema,
  seasonSchema,
} from "../lib/validation.js";
import { authenticate, requireRole } from "../services/auth.js";
import { validInput, villaIdParam } from "../services/requests.js";
import { PROPERTY_NOT_FOUND, quoteStay } from "../services/villas.js";

const router = express.Router();
router.param("villaId", villaIdParam);

router.get("/api/properties/:villaId/pricing", async (req, res) => {
  try {
    const pricing = await getDatePricingByVillaId(req.params.villaId);
    res.json(pricing);
  } catch (error) {
    console.error("Failed to fetch pricing:", errorForLog(error));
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
router.post("/api/properties/:villaId/pricing", authenticate, requireRole("host", "admin"), async (req, res) => {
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

router.put("/api/properties/:villaId/pricing/:pricingId", authenticate, requireRole("host", "admin"), async (req, res) => {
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

router.delete("/api/properties/:villaId/pricing/:pricingId", authenticate, requireRole("host", "admin"), async (req, res) => {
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

router.get("/api/properties/:villaId/seasons", async (req, res) => {
  try {
    if (!(await getPropertyByVillaId(req.params.villaId))) return res.status(404).json(PROPERTY_NOT_FOUND);
    res.json(await getSeasonsByVillaId(req.params.villaId));
  } catch (error) {
    console.error("Failed to fetch seasons:", error.message);
    res.status(500).json({ error: "Failed to fetch seasons" });
  }
});

router.post("/api/properties/:villaId/seasons", authenticate, requireRole("host", "admin"), async (req, res) => {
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

router.put("/api/properties/:villaId/seasons/:seasonId", authenticate, requireRole("host", "admin"), async (req, res) => {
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

router.delete("/api/properties/:villaId/seasons/:seasonId", authenticate, requireRole("host", "admin"), async (req, res) => {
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
router.post("/api/quotes", async (req, res) => {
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
    console.error("Failed to quote:", errorForLog(error));
    res.status(500).json({ error: "Failed to quote" });
  }
});

export default router;
