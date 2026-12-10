// Nightly rates. The public calendar and the booking total both take each
// night's price from here, so what a guest sees is what they are charged
// (CLAUDE.md invariant 4). P2-3 adds seasons, weekend rates and their order.

// The date rule covering `night` (start_date .. end_date, both included), else
// the base price. pg returns NUMERIC as a string, hence Number().
export const nightlyRate = (night, basePrice, rules) => {
  const rule = rules.find((r) => r.start_date <= night && night <= r.end_date);
  return rule ? Number(rule.price_per_night) : basePrice;
};
