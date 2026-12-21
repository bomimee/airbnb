// A villa's prices and stay rules, and the price of a stay (PLAN P2-1, P2-3,
// P2-5): quotes, booking totals, the availability endpoint and the public
// calendar all use these, so a quote is what a booking is charged (invariant 4).
import { getDatePricingByVillaId, getPropertyByVillaId, getSeasonsByVillaId } from "../db.js";
import { readCancellationPolicy } from "../lib/cancellation.js";
import { todayInVillaTz } from "../lib/dates.js";
import { firstNightCharge, nightlyRateDetail, stayQuote, villaFees, weekendPriceOf } from "../lib/pricing.js";
import { minNightsOn } from "../lib/seasons.js";
import { stayRuleError, stayRulesOf, stayRulesOn } from "../lib/stayRules.js";

// A villa's stay rules, the price of each of its nights (date rules, seasons,
// weekend price, base price) and its fees and long-stay discounts, from its
// properties row, date rules and seasons (PLAN P2-1, P2-3, P2-5). Quotes,
// booking totals, the availability endpoint and the public calendar all use
// it, so the calendar and the quote show what a booking accepts and is
// charged (invariant 4). A season may set the minimum stay for stays checking
// in during it: stayRulesFor(checkIn).
export const loadVilla = async (villaId) => {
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
export const quoteStay = async ({ villaId, checkInDate, checkOutDate, guests }) => {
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

export const PROPERTY_NOT_FOUND = { error: "Property not found" };
